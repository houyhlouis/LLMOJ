import { URL } from "url";
import { Readable, Transform, Writable } from "stream";
import fs from "fs";
import { createHash, Hash } from "crypto";
import { pipeline } from "stream/promises";

import { BadRequestException, Injectable, OnModuleInit, OnModuleDestroy } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";

import { generatedFileLimit } from "@libreoj/judge-protocol";

import {
  Repository,
  EntityManager,
  In,
  IsNull,
  MoreThan,
  LessThanOrEqual,
  InsertEvent,
  TransactionCommitEvent,
  TransactionRollbackEvent
} from "typeorm";
import { v4 as UUID } from "uuid";
import { Client as MinioClient, ClientOptions, CopyDestinationOptions, CopySourceOptions } from "minio";

import { isAiManifestObject } from "./ai-manifest-object";
import { FileEntity } from "./file.entity";
import { archiveUploadPrefix, archiveUploadPartName, uploadPartCount, uploadPartSize } from "./multipart-upload";

import { ObjectDeletionQueue, requestDeletion, RemovalResult } from "./object-deletion";
import { FilePinEntity, ObjectDeletionEntity } from "./object-deletion.entity";

import { FileUploadInfoDto, SignedFileUploadRequestDto } from "./dto";

import { aiSite } from "../ai/configuration/site";

import { DeferredFileDeletionEntity } from "../problem/deferred-file-deletion.entity";
import { deferTestDataDeletion } from "../problem/deferred-file-deletion";
import { sqlIdEquals, sqlTextId } from "../database/database.utils";
import { storageLeg, measure } from "../ai/observability/trace";
import { AiManifestFileEntity } from "../ai/ai-testdata-manifest.entity";
import { TeamFileUploadEntity } from "../team/team.entity";
import { ProblemArchiveUploadEntity } from "../problem/problem-archive-upload.entity";
import { logger } from "../logger";
import { ConfigService } from "../config/config.service";
import { assertLockLeasesCurrent, assertLockLeasesHeld, LockLeaseLostError } from "../redis/lock-lease";

// 10 minutes upload expire time
const FILE_UPLOAD_EXPIRE_TIME = 10 * 60;
// Uploads are written to staging/<upload UUID>, which a signed form can rewrite until it expires. A file is sealed
// from there: copied to an object of its own that no form can write, and checked there (review N03).
const STAGING_PREFIX = "staging/";
// Forms signed before sealing wrote the object at the upload's own UUID; such an upload may be completed this long
const LEGACY_UPLOAD_WINDOW = 2 * FILE_UPLOAD_EXPIRE_TIME;
// A sealed object is registered right after it is made; maintenance leaves an unregistered one alone this long
const UNREGISTERED_OBJECT_GRACE = 60 * 60;
// Stored objects checked by one query of maintenance
const MAINTENANCE_BATCH_SIZE = 500;
// Default download links last 20 hours; private team files explicitly request 60 seconds.
const FILE_DOWNLOAD_EXPIRE_TIME = 20 * 60 * 60;
// Judge clients download a task's files as soon as they receive it; allow for slow links to large test data.
export const JUDGE_FILE_DOWNLOAD_EXPIRE_TIME = 6 * 60 * 60;
// Temporary objects of other services under this prefix (e.g. AI runs on judges), which delete them themselves.
// Maintenance leaves them alone.
export const TEMPORARY_OBJECT_PREFIX = "temporary/";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isMissingObject = (error: { code?: string; message?: string }) =>
  error?.code === "NoSuchKey" || error?.code === "NotFound" || error?.message === "The specified key does not exist.";
// The object changed after it was measured (a conditional copy's If-Match failed)
const isChangedObject = (error: { code?: string }) => error?.code === "PreconditionFailed";
const isDuplicateEntry = (error: unknown) =>
  (error as { code?: string })?.code === "ER_DUP_ENTRY" ||
  (error as { driverError?: { code?: string } })?.driverError?.code === "ER_DUP_ENTRY";

/** Recheck remote ownership and the local deadline immediately before dispatch to object storage. */
async function writeWithCurrentLease<T>(write: () => Promise<T>): Promise<T> {
  await assertLockLeasesCurrent();
  assertLockLeasesHeld();
  return await write();
}

/** Where an upload's form writes. */
export const stagingObject = (uploadUuid: string) => STAGING_PREFIX + uploadUuid;

const aiPreviewPin = (uuid: string) => ({
  uuid,
  kind: "ai-upload",
  holderHash: createHash("sha256").update(`preview/${uuid}`).digest("hex")
});

/**
 * An upload copied to an object of its own and checked there, not registered yet (see `FileService.sealUpload`).
 * `uuid` is the new object; nothing but the backend writes it.
 */
export interface SealedUpload {
  uploadUuid: string;
  uuid: string;
  size: number;
  sha256: string;
}

type UploadResponse<E extends string> = SignedFileUploadRequestDto | E | "FILE_UUID_EXISTS" | "FILE_NOT_UPLOADED";
export type RegisterUpload<E extends string> = (manager: EntityManager) => Promise<FileEntity | UploadResponse<E>>;

// Passes a stream through, updating `hash` with its content
const hashing = (hash: Hash, receive?: (bytes: number) => void) =>
  new Transform({
    transform(chunk: Buffer, encoding, callback) {
      hash.update(chunk);
      receive?.(chunk.length);
      callback(null, chunk);
    }
  });

export async function hashLocalFile(path: string, receive?: (bytes: number) => void): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(
    fs.createReadStream(path),
    hashing(hash, receive),
    new Writable({ write: (chunk, encoding, done) => done() })
  );
  return hash.digest("hex");
}

// https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/encodeURIComponent
function encodeRFC5987ValueChars(str: string) {
  return (
    encodeURIComponent(str)
      // Note that although RFC3986 reserves "!", RFC5987 does not,
      // so we do not need to escape it
      .replace(/['()]/g, escape) // i.e., %27 %28 %29
      .replace(/\*/g, "%2A")
      // The following are not required for percent-encoding per RFC5987,
      // so we can allow for a little better readability over the wire: |`^
      .replace(/%(?:7C|60|5E)/g, unescape)
  );
}

interface MinioEndpointConfig {
  endPoint: string;
  port: number;
  useSSL: boolean;
}

function parseMainEndpointUrl(endpoint: string): MinioEndpointConfig {
  const url = new URL(endpoint);
  const result: Partial<MinioEndpointConfig> = {};

  if (url.pathname !== "/") throw new Error("Main MinIO endpoint URL of a sub-directory is not supported.");
  if (url.username || url.password || url.hash || url.search)
    throw new Error("Authorization, search parameters and hash are not supported for main MinIO endpoint URL.");

  if (url.protocol === "http:") result.useSSL = false;
  else if (url.protocol === "https:") result.useSSL = true;
  else
    throw new Error(
      `Invalid protocol "${url.protocol}" for main MinIO endpoint URL. Only HTTP and HTTPS are supported.`
    );

  result.endPoint = url.hostname;
  result.port = url.port ? Number(url.port) : result.useSSL ? 443 : 80;

  return result as MinioEndpointConfig;
}

function parseSignEndpointUrl(endpoint: string): (originalUrl: string) => string {
  if (!endpoint) return originalUrl => originalUrl;

  const url = new URL(endpoint);
  if (url.hash || url.search)
    throw new Error("Search parameters and hash are not supported for MinIO sign endpoint URL.");
  if (!url.pathname.endsWith("/")) throw new Error("MinIO sign endpoint URL's pathname must ends with '/'.");

  return originalUrl => {
    const parsedOriginUrl = new URL(originalUrl);
    return new URL(parsedOriginUrl.pathname.slice(1) + parsedOriginUrl.search + parsedOriginUrl.hash, url).toString();
  };
}

export enum MinioSignFor {
  UserUpload = "UserUpload",
  UserDownload = "UserDownload",
  Judge = "Judge"
}

export async function readContentHashes(
  uuids: string[],
  repository: Repository<FileEntity>,
  includeUnhashed = false
): Promise<Record<string, string>> {
  const unique = [...new Set(uuids.filter(uuid => typeof uuid === "string"))];
  if (unique.length === 0) return {};
  const files = await repository.find({ select: ["uuid", "sha256"], where: { uuid: In(unique) } });
  const entries = files.map(({ uuid, sha256 }) => [uuid, SHA256_PATTERN.test(sha256 ?? "") ? sha256 : null]);
  return Object.fromEntries(includeUnhashed ? entries : entries.filter(([, hash]) => hash !== null));
}

@Injectable()
export class FileService implements OnModuleInit, OnModuleDestroy {
  private deletionTimer: ReturnType<typeof setInterval>;
  private draining = false;

  listenTo() {
    return FileEntity;
  }

  // Batch registrations for a whole archive. The transaction already owns
  // these file rows, which the worker must lock before deleting the bytes.
  private readonly registrations = new WeakMap<EntityManager, Set<string>>();

  afterInsert({ manager, entity }: InsertEvent<FileEntity>) {
    if (!entity?.uuid || !manager.queryRunner?.isTransactionActive) return;
    if (!this.registrations.has(manager)) this.registrations.set(manager, new Set());
    this.registrations.get(manager).add(entity.uuid);
  }

  async beforeTransactionCommit({ manager, queryRunner }: TransactionCommitEvent) {
    if ((queryRunner as typeof queryRunner & { transactionDepth: number }).transactionDepth > 1) return;
    const ids = [...(this.registrations.get(manager) ?? [])];
    this.registrations.delete(manager);
    for (let start = 0; start < ids.length; start += 1000) {
      // eslint-disable-next-line no-await-in-loop -- One bounded locking read at a time.
      const rows = await manager.find(ObjectDeletionEntity, {
        select: ["completedAt", "attempt", "leaseUntil", "errorCode"],
        where: { storage: "minio", uuid: In(ids.slice(start, start + 1000)) },
        lock: { mode: "pessimistic_read" }
      });
      // An interrupted acknowledgement may mean that the bytes are gone.
      if (rows.some(row => row.completedAt || row.leaseUntil || (row.attempt > 0 && row.errorCode !== "Retained")))
        throw new Error("Stored file was already removed or its deletion is unconfirmed");
    }
  }

  afterTransactionRollback({ manager, queryRunner }: TransactionRollbackEvent) {
    if (!queryRunner.isTransactionActive) this.registrations.delete(manager);
  }

  // A repeated preview shares the same pin and cannot extend the signed deadline.
  async previewAiUpload(uuid: string, expires: number) {
    await this.fileRepository.manager.upsert(
      FilePinEntity,
      { ...aiPreviewPin(uuid), createdAt: new Date(), expiresAt: new Date(expires) },
      ["uuid", "kind", "holderHash"]
    );
  }

  // Uploads have no file registration yet. Insert the hold before the final
  // read. Maintenance takes a locking read of these same pin keys, including
  // the gap for a missing key. Hold either an attachment and its archive or
  // all the sealed roots of a job before uploading the first one.
  async holdAiUpload(uuid: string | string[]) {
    const { manager } = this.fileRepository;
    const holderHash = createHash("sha256").update(UUID()).digest("hex");
    const archive = UUID();
    const names = Array.isArray(uuid) ? uuid : [uuid, archive];
    const where = { kind: "ai-upload", holderHash };
    const createdAt = new Date();
    const expiresAt = new Date(+createdAt + 86400000);
    await manager.insert(
      FilePinEntity,
      names.map(id => ({ ...where, uuid: id, createdAt, expiresAt }))
    );
    return {
      archive,
      async transfer(tx: EntityManager) {
        const pins = await tx.find(FilePinEntity, { where, lock: { mode: "pessimistic_write" } });
        if (pins.length !== names.length || pins.some(pin => +pin.expiresAt <= Date.now()))
          throw new Error("AI upload hold expired");
        await tx.delete(FilePinEntity, where);
        // Only an attachment has been previewed. The sealed roots of a job have not.
        if (!Array.isArray(uuid)) await tx.delete(FilePinEntity, aiPreviewPin(uuid));
      },
      release: () => manager.delete(FilePinEntity, where)
    };
  }

  private get deletions() {
    return new ObjectDeletionQueue(
      this.fileRepository.manager,
      (manager, names) => this.retainedObjects(manager, names, true),
      names => this.minioClient.removeObjects(this.bucket, names)
    );
  }

  async drainDeletions(now = new Date()) {
    if (this.draining) return { requested: 0, deleted: 0 };
    this.draining = true;
    try {
      const queue = this.deletions;
      const result = await queue.drain(undefined, now);
      await queue.prune(now);
      await this.fileRepository.manager.delete(FilePinEntity, { kind: "ai-upload", expiresAt: LessThanOrEqual(now) });
      return result;
    } finally {
      this.draining = false;
    }
  }

  onModuleDestroy() {
    clearInterval(this.deletionTimer);
    const { subscribers } = this.fileRepository.manager.connection;
    const index = subscribers.indexOf(this);
    if (index >= 0) subscribers.splice(index, 1);
  }

  private readonly minioClient: MinioClient;

  private readonly bucket: string;

  private readonly minioSigner: Record<
    MinioSignFor,
    {
      client: MinioClient;
      replaceUrl: (originalUrl: string) => string;
    }
  >;

  constructor(
    @InjectRepository(FileEntity)
    private readonly fileRepository: Repository<FileEntity>,
    private readonly configService: ConfigService
  ) {
    const config = this.configService.config.services.minio;
    const commonOptions: Pick<ClientOptions, "accessKey" | "secretKey" | "region"> = {
      accessKey: config.accessKey,
      secretKey: config.secretKey,
      region: "us-east-1"
    };

    this.minioClient = new MinioClient({
      ...parseMainEndpointUrl(config.default.endpoint),
      ...commonOptions
    });
    this.bucket = config.bucket;
    this.minioSigner = {
      [MinioSignFor.UserUpload]: {
        client: new MinioClient({
          ...parseMainEndpointUrl(config?.forUserUpload?.endpoint || config.default.endpoint),
          ...commonOptions
        }),
        replaceUrl: parseSignEndpointUrl(config?.forUserUpload?.urlEndpoint || config.default.urlEndpoint)
      },
      [MinioSignFor.UserDownload]: {
        client: new MinioClient({
          ...parseMainEndpointUrl(config?.forUserDownload?.endpoint || config.default.endpoint),
          ...commonOptions
        }),
        replaceUrl: parseSignEndpointUrl(config?.forUserDownload?.urlEndpoint || config.default.urlEndpoint)
      },
      [MinioSignFor.Judge]: {
        client: new MinioClient({
          ...parseMainEndpointUrl(config?.forJudge?.endpoint || config.default.endpoint),
          ...commonOptions
        }),
        replaceUrl: parseSignEndpointUrl(config?.forJudge?.urlEndpoint || config.default.urlEndpoint)
      }
    };
  }

  fileExistsInMinio(uuid: string): Promise<boolean> {
    return new Promise(resolve =>
      this.minioClient
        .statObject(this.bucket, uuid)
        .then(() => resolve(true))
        .catch(() => resolve(false))
    );
  }

  /**
   * Stores an object from the backend itself.
   *
   * @return The SHA-256 of what was stored.
   */
  async uploadFile(uuid: string, streamOrBufferOrFile: string | Buffer | Readable, retryCount = 10): Promise<string> {
    for (let i = 0; i < retryCount; i++) {
      assertLockLeasesHeld();
      try {
        /* eslint-disable no-await-in-loop */
        if (typeof streamOrBufferOrFile === "string") {
          let size = 0;
          const sha256 = await hashLocalFile(streamOrBufferOrFile, bytes => {
            size += bytes;
          });
          await storageLeg(
            "upload",
            uuid,
            () => writeWithCurrentLease(() => this.minioClient.fPutObject(this.bucket, uuid, streamOrBufferOrFile, {})),
            size,
            i + 1
          );
          return sha256;
        }
        if (Buffer.isBuffer(streamOrBufferOrFile)) {
          await storageLeg(
            "upload",
            uuid,
            () => writeWithCurrentLease(() => this.minioClient.putObject(this.bucket, uuid, streamOrBufferOrFile)),
            streamOrBufferOrFile.length,
            i + 1
          );
          return createHash("sha256").update(streamOrBufferOrFile).digest("hex");
        }
        const hash = createHash("sha256");
        let size = 0;
        await storageLeg(
          "upload",
          uuid,
          () =>
            writeWithCurrentLease(() =>
              this.minioClient.putObject(
                this.bucket,
                uuid,
                streamOrBufferOrFile.pipe(
                  hashing(hash, bytes => {
                    size += bytes;
                  })
                )
              )
            ),
          () => size,
          i + 1
        );
        return hash.digest("hex");
        /* eslint-enable no-await-in-loop */
      } catch (e) {
        if (i === retryCount - 1 || e instanceof LockLeaseLostError) throw e;
        else {
          // eslint-disable-next-line no-await-in-loop
          await measure("backoff", { cause: "storage" }, () => new Promise(resolve => setTimeout(resolve, 1000)));
          continue;
        }
      }
    }
    throw new Error("No attempt to store the file was made");
  }

  /** Reads a stored object to compute its SHA-256. */
  async hashStoredObject(uuid: string, maximumBytes = Infinity): Promise<{ sha256: string; size: number }> {
    return await storageLeg(
      "readback",
      uuid,
      async () => await this.readDigest(await this.minioClient.getObject(this.bucket, uuid), maximumBytes),
      result => result.size
    );
  }

  private async readDigest(source: Readable, maximumBytes: number): Promise<{ sha256: string; size: number }> {
    const hash = createHash("sha256");
    let size = 0;
    await pipeline(
      source,
      new Writable({
        write(chunk: Buffer, encoding, callback) {
          size += chunk.length;
          if (size > maximumBytes) {
            callback(new Error("FILE_SIZE_LIMIT"));
            return;
          }
          hash.update(chunk);
          callback();
        }
      })
    );
    return { sha256: hash.digest("hex"), size };
  }

  /** Include null for registered files awaiting hash backfill only when checking file availability. */
  async getContentHashes(
    uuids: string[],
    manager?: EntityManager,
    includeUnhashed = false
  ): Promise<Record<string, string>> {
    return await readContentHashes(
      uuids,
      manager ? manager.getRepository(FileEntity) : this.fileRepository,
      includeUnhashed
    );
  }

  /**
   * Computes the content hashes that aren't recorded yet (files from before content hashes, or added another way),
   * in the order the files were added, from the file after `afterId`. A file whose object is missing, or whose size
   * isn't the recorded one, is left without.
   *
   * @return The ID of the last file looked at (`null` when there were no more), and how many hashes were recorded.
   */
  async recordMissingContentHashes(
    afterId: number,
    maximumFiles: number,
    maximumBytes: number
  ): Promise<{ lastId: number; recorded: number; skipped: number }> {
    const files = await this.fileRepository.find({
      select: ["id", "uuid", "size"],
      where: { sha256: IsNull(), id: MoreThan(afterId) },
      order: { id: "ASC" },
      take: maximumFiles
    });
    let lastId: number = null;
    let recorded = 0;
    let skipped = 0;
    let bytes = 0;
    for (const file of files) {
      if (lastId !== null && bytes + file.size > maximumBytes) break;
      lastId = file.id;
      bytes += file.size;
      let content: { sha256: string; size: number };
      try {
        // eslint-disable-next-line no-await-in-loop -- One file at a time
        content = await this.hashStoredObject(file.uuid);
      } catch (e) {
        if (!isMissingObject(e)) throw e;
        skipped++;
        continue;
      }
      if (content.size !== file.size) {
        logger.error(
          `Stored file ${file.uuid} has ${content.size} bytes, but ${file.size} were recorded; its content hash is not recorded`
        );
        skipped++;
        continue;
      }
      // eslint-disable-next-line no-await-in-loop -- One file at a time
      await this.fileRepository.update({ id: file.id, sha256: IsNull() }, { sha256: content.sha256 });
      recorded++;
    }
    return { lastId, recorded, skipped };
  }

  async downloadFileToPath(uuid: string, destination: string, maximumBytes: number): Promise<number> {
    return await storageLeg(
      "download",
      uuid,
      () => this.downloadObject(uuid, destination, maximumBytes),
      result => result
    );
  }

  private async downloadObject(uuid: string, destination: string, maximumBytes: number): Promise<number> {
    const meta = await this.minioClient.statObject(this.bucket, uuid);
    if (!Number.isSafeInteger(meta.size) || meta.size < 0 || meta.size > maximumBytes)
      throw new Error("FILE_SIZE_LIMIT");
    let received = 0;
    const source = await this.minioClient.getObject(this.bucket, uuid);
    let file: fs.promises.FileHandle;
    try {
      assertLockLeasesHeld();
      file = await fs.promises.open(destination, "wx", 0o600);
      await pipeline(
        source,
        new Transform({
          transform(chunk: Buffer, encoding, callback) {
            received += chunk.length;
            callback(received > maximumBytes || received > meta.size ? new Error("FILE_SIZE_LIMIT") : null, chunk);
          }
        }),
        file.createWriteStream()
      );
      if (received !== meta.size) throw new Error("FILE_SIZE_MISMATCH");
      return received;
    } catch (error) {
      source.destroy();
      if (file) {
        await file.close();
        await fs.promises.unlink(destination).catch(() => undefined);
      }
      throw error;
    }
  }

  async onModuleInit(): Promise<void> {
    let bucketExists: boolean;
    try {
      bucketExists = await this.minioClient.bucketExists(this.bucket);
    } catch (e) {
      throw new Error(
        `Error initializing the MinIO client. Please check your configuration file and MinIO server. ${e}`
      );
    }

    if (!bucketExists)
      throw new Error(
        `MinIO bucket ${this.bucket} doesn't exist. Please check your configuration file and MinIO server.`
      );
    this.fileRepository.manager.connection.subscribers.push(this);
    this.deletionTimer = setInterval(() => {
      this.drainDeletions().catch(() => logger.warn("Storage cleanup deferred"));
    }, 30000);
    this.deletionTimer.unref();
  }

  /** Whether object storage answers and has the site's bucket. */
  async storageAvailable(): Promise<boolean> {
    return await this.minioClient.bucketExists(this.bucket);
  }

  /**
   * Process the client's request about uploading a file.
   *
   * * If the user has not uploaded the file, return a signed upload info object.
   * * If the user has uploaded the file, check its size and limits, seal it (see `sealUpload`) and register the
   *   sealed copy. The returned file's UUID is that copy's, not the upload's.
   *
   * @note
   * The `checkLimit` function may return different result for each call with the same upload info.
   *
   * e.g. When a user uploaded other files before upload this file, the quota is enough before uploading but
   *      not enough after uploading.
   *
   * Rejected uploads are left for maintenance cleanup. A caller-supplied UUID must
   * never cause another registered or concurrently accepted object to be deleted.
   *
   * An upload is registered at most once, also by simultaneous requests: the file records it (`uploadUuid`, unique).
   * If the caller's transaction doesn't commit, nothing is registered, and the file must be uploaded again.
   *
   * @return A `SignedFileUploadRequestDto` to return to the client if the file is not uploaded.
   * @return `string` error message if client says the file is uploaded but we do not accept it according to some errors.
   * @return A `FileEntity` if the file is uploaded successfully and saved to the database.
   */
  async processUploadRequest<LimitCheckErrorType extends string>(
    uploadInfo: FileUploadInfoDto,
    checkLimit: (size: number) => Promise<LimitCheckErrorType> | LimitCheckErrorType,
    transactionalEntityManager: EntityManager,
    recordContentHash = true,
    expectedSha256?: string
  ): Promise<FileEntity | SignedFileUploadRequestDto | LimitCheckErrorType | "FILE_UUID_EXISTS" | "FILE_NOT_UPLOADED"> {
    const prepared = await this.prepareUploadForRegistration(uploadInfo, checkLimit, transactionalEntityManager, {
      recordContentHash,
      expectedSha256
    });
    if ("response" in prepared) return prepared.response;
    const { sealed } = prepared;
    const file = await this.registerSealedUpload(sealed, transactionalEntityManager);
    if (file === "FILE_UUID_EXISTS") await this.discardSealedUpload(sealed);
    else await this.discardUploads([uploadInfo.uuid]).catch(e => logger.error(`Failed to delete upload: ${e}`));
    return file;
  }

  /** Seal before taking SQL locks. The caller registers the copy after admission and returns only after commit. */
  async withPreparedUpload<E extends string, T>(
    uploadInfo: FileUploadInfoDto,
    checkLimit: (size: number) => E,
    transact: (register: RegisterUpload<E>, observedAt?: number) => Promise<T>,
    purpose: "answer" | "attachment" = "attachment"
  ): Promise<T> {
    const prepared = await this.prepareUploadForRegistration(uploadInfo, checkLimit, this.fileRepository.manager, {
      purpose
    }).catch((error: unknown) => ({ error }));
    // Surface storage errors only after the caller's admission and duplicate checks, just as for a missing upload.
    if ("error" in prepared)
      return await transact(async () => {
        throw prepared.error;
      });
    if ("response" in prepared) return await transact(async () => prepared.response);
    const { sealed } = prepared;
    let registered = false;
    try {
      const result = await transact(async manager => {
        const file = await this.registerSealedUpload(sealed, manager);
        registered = file instanceof FileEntity;
        return file;
      }, prepared.observedAt);
      if (registered)
        await this.discardUploads([sealed.uploadUuid]).catch(e => logger.error(`Failed to delete upload: ${e}`));
      else await this.discardSealedUpload(sealed);
      return result;
    } catch (error) {
      // This also checks for a commit whose acknowledgement was lost.
      await this.discardSealedUpload(sealed);
      throw error;
    }
  }

  private async prepareUploadForRegistration<E extends string>(
    uploadInfo: FileUploadInfoDto,
    checkLimit: (size: number) => Promise<E> | E,
    manager: EntityManager,
    {
      recordContentHash = true,
      expectedSha256,
      purpose
    }: {
      recordContentHash?: boolean;
      expectedSha256?: string;
      purpose?: "answer" | "attachment";
    }
  ): Promise<{ sealed: SealedUpload; observedAt?: number } | { response: UploadResponse<E> }> {
    if (!uploadInfo.uuid) return { response: await this.prepareUploadRequest(uploadInfo.size, checkLimit) };

    if (await this.isUploadRegistered(uploadInfo.uuid, manager)) return { response: "FILE_UUID_EXISTS" };

    const upload = await this.findUpload(uploadInfo.uuid);
    if (!upload) return { response: "FILE_NOT_UPLOADED" };
    if (!Number.isSafeInteger(upload.size) || upload.size < 0 || upload.size !== uploadInfo.size)
      throw new BadRequestException("FILE_SIZE_MISMATCH");
    const limitCheckError = await checkLimit(upload.size);
    if (limitCheckError) return { response: limitCheckError };

    let observedAt: number;
    if (purpose === "answer") {
      // A signed form can still replace staging. GET fixes one response body even on
      // unversioned buckets. Timestamp it after the response opens and verify the
      // sealed copy against those bytes, independently of the store's ETag.
      const source = await this.minioClient.getObject(this.bucket, upload.name);
      observedAt = Date.now();
      const content = await this.readDigest(source, upload.size);
      if (content.size !== upload.size) throw new BadRequestException("FILE_SIZE_MISMATCH");
      expectedSha256 = content.sha256;
    }

    // A file judges don't use may leave its hash to the background (FileContentHashService), so that a large one
    // isn't read while the caller holds its locks. Its sealed copy can't change meanwhile.
    const sealed = await this.sealObjects(uploadInfo.uuid, upload.size, [upload], recordContentHash);
    if (expectedSha256 && sealed.sha256 !== expectedSha256) {
      await this.discardSealedUpload(sealed);
      throw new BadRequestException("FILE_HASH_MISMATCH");
    }
    return { sealed, observedAt };
  }

  /** Whether the upload was registered as a file: sealed (Part 25), or under its own UUID before that. */
  async isUploadRegistered(uploadUuid: string, manager: EntityManager): Promise<boolean> {
    if (typeof uploadUuid !== "string" || !UUID_PATTERN.test(uploadUuid)) return false;
    return (await manager.countBy(FileEntity, [{ uploadUuid }, { uuid: uploadUuid }])) !== 0;
  }

  /**
   * The object an upload's form wrote: its staging object, or for a form signed before sealing, the object at the
   * upload's own UUID while such a form may still be completing (or, with `recordedUpload`, for an upload the caller
   * has a record of, at any age). Only the backend issues upload UUIDs.
   */
  private async findUpload(
    uploadUuid: string,
    recordedUpload = false
  ): Promise<{ name: string; size: number; etag: string }> {
    if (typeof uploadUuid !== "string" || !UUID_PATTERN.test(uploadUuid) || isAiManifestObject(uploadUuid)) return null;
    for (const [name, legacy] of [
      [stagingObject(uploadUuid), false],
      [uploadUuid, true]
    ] as const) {
      let stored: Awaited<ReturnType<MinioClient["statObject"]>>;
      try {
        // eslint-disable-next-line no-await-in-loop -- The legacy place is only looked at if the staging one is empty
        stored = await this.minioClient.statObject(this.bucket, name);
      } catch (e) {
        if (isMissingObject(e)) continue;
        throw e;
      }
      if (legacy && !recordedUpload && !(+stored.lastModified > Date.now() - LEGACY_UPLOAD_WINDOW * 1000)) return null;
      return { name, size: stored.size, etag: stored.etag };
    }
    return null;
  }

  /**
   * Seals an upload (review N03): copies what its form wrote (or, for a team upload in parts, the parts in order) to a
   * new object no form can write, and checks the copy's size, and its content hash unless `recordContentHash` is
   * false. Whatever the form writes afterwards stays in staging. The copy isn't registered: see
   * `registerSealedUpload`, and `discardSealedUpload` if it won't be. A team upload's record names its parts, which
   * are found where their forms wrote them however long ago that was.
   */
  async sealUpload(
    uploadUuid: string,
    size: number,
    parts: { uuid: string; size: number }[] = [],
    recordContentHash = true,
    recordedUpload = false
  ): Promise<SealedUpload | "FILE_NOT_UPLOADED"> {
    const sources = parts.length ? parts : [{ uuid: uploadUuid, size }];
    const found = await Promise.all(sources.map(source => this.findUpload(source.uuid, recordedUpload)));
    if (found.some(source => !source)) return "FILE_NOT_UPLOADED";
    if (found.some((source, i) => source.size !== sources[i].size)) throw new BadRequestException("FILE_SIZE_MISMATCH");
    return await this.sealObjects(uploadUuid, size, found, recordContentHash);
  }

  /** Copy a judge's still-rewritable form target to a reserved private manifest UUID. Only the
   * immutable destination is hashed. No form, including the judge's old one, can write it. */
  async sealAiGeneration(taskId: string, filename: string, uuid: string, size: number) {
    if (
      !UUID_PATTERN.test(taskId) ||
      !/^[1-9]\d{0,3}\.(in|out)$/.test(filename) ||
      !isAiManifestObject(uuid) ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > generatedFileLimit(filename)
    )
      throw new BadRequestException("INVALID_SANDBOX_FILE");
    const name = `${TEMPORARY_OBJECT_PREFIX}ai-execution/${taskId}/files/${filename}`;
    const source = await this.minioClient.statObject(this.bucket, name);
    if (!source.etag || source.size !== size) throw new BadRequestException("FILE_SIZE_MISMATCH");
    try {
      return await this.sealObjects(taskId, size, [{ name, etag: source.etag }], true, uuid);
    } catch (error) {
      // Some compatible stores explicitly lack server-side copy. A failed
      // precondition, missing bytes or failed readback never permits a retry here.
      if (!["NotImplemented", "UnsupportedOperation"].includes(error?.code)) throw error;
      const data = await this.readObject(name, size);
      if (data.length !== size) throw new BadRequestException("FILE_SIZE_MISMATCH");
      const digest = await this.uploadFile(uuid, data, 1);
      const readback = await this.hashStoredObject(uuid, size);
      if (readback.size !== size || readback.sha256 !== digest) throw new BadRequestException("FILE_HASH_MISMATCH");
      return { uuid, uploadUuid: taskId, ...readback };
    }
  }

  private async sealObjects(
    uploadUuid: string,
    size: number,
    sources: { name: string; etag: string }[],
    recordContentHash: boolean,
    uuid = UUID()
  ): Promise<SealedUpload> {
    assertLockLeasesHeld();
    try {
      // A single source is copied only if it's still what was measured (If-Match). minio-js composes several
      // sources with the versions it measures itself. Either way, what's checked below is the copy.
      await storageLeg(
        "copy",
        uuid,
        () =>
          writeWithCurrentLease(() =>
            this.minioClient.composeObject(
              new CopyDestinationOptions({ Bucket: this.bucket, Object: uuid }),
              sources.map(
                source => new CopySourceOptions({ Bucket: this.bucket, Object: source.name, MatchETag: source.etag })
              )
            )
          ),
        size
      );
      if ((await this.minioClient.statObject(this.bucket, uuid)).size !== size)
        throw new BadRequestException("FILE_SIZE_MISMATCH");
      const content = recordContentHash ? await this.hashStoredObject(uuid, size) : null;
      if (content && content.size !== size) throw new BadRequestException("FILE_SIZE_MISMATCH");
      return { uploadUuid, uuid, size, sha256: content?.sha256 ?? null };
    } catch (e) {
      await this.discardSealedUpload({ uuid });
      if (isChangedObject(e)) throw new BadRequestException("FILE_CHANGED_DURING_UPLOAD");
      if (isMissingObject(e)) throw new BadRequestException("FILE_NOT_UPLOADED");
      throw e;
    }
  }

  /**
   * Registers a sealed upload as a file, in the caller's transaction. "FILE_UUID_EXISTS" if the upload was already
   * registered (by a simultaneous request too); then nothing refers to the sealed copy, and the caller discards it.
   */
  async registerSealedUpload(
    sealed: SealedUpload,
    transactionalEntityManager: EntityManager
  ): Promise<FileEntity | "FILE_UUID_EXISTS"> {
    const file = new FileEntity();
    file.uuid = sealed.uuid;
    file.uploadUuid = sealed.uploadUuid;
    file.size = sealed.size;
    file.uploadTime = new Date();
    file.sha256 = sealed.sha256;
    try {
      await transactionalEntityManager.insert(FileEntity, file);
    } catch (e) {
      if (isDuplicateEntry(e)) return "FILE_UUID_EXISTS";
      throw e;
    }
    return file;
  }

  /** Remove a batch of private, server-generated objects after their owning attempt has irreversibly closed. */
  async discardUnregisteredObjects(uuids: string[]) {
    if (!uuids.length) return;
    const registered = new Set(
      (await this.fileRepository.find({ select: ["uuid"], where: { uuid: In(uuids) } })).map(file => file.uuid)
    );
    const unused = uuids.filter(uuid => !registered.has(uuid));
    if (!unused.length) return;
    const errors = await writeWithCurrentLease(() => this.minioClient.removeObjects(this.bucket, unused));
    if (errors?.length) throw new Error("Could not remove abandoned private objects");
  }

  /** Deletes a sealed copy that wasn't registered. One that was (its transaction committed after all) stays. */
  async discardSealedUpload(sealed: Pick<SealedUpload, "uuid">): Promise<void> {
    try {
      if (await this.fileRepository.countBy({ uuid: sealed.uuid })) return;
      await this.minioClient.removeObject(this.bucket, sealed.uuid);
    } catch (e) {
      if (!isMissingObject(e)) logger.error(`Failed to delete unregistered sealed upload ${sealed.uuid}: ${e}`);
    }
  }

  async prepareUploadRequest<LimitCheckErrorType extends string>(
    size: number,
    checkLimit: (size: number) => Promise<LimitCheckErrorType> | LimitCheckErrorType
  ): Promise<SignedFileUploadRequestDto | LimitCheckErrorType> {
    const limitCheckError = await checkLimit(size);
    if (limitCheckError) return limitCheckError;
    return await this.signUploadRequest(size, size);
  }

  /**
   * Sign a upload request for given size. The alternative MinIO endpoint for user will be used in the POST URL.
   * A user's form writes the upload's staging object; the returned `uuid` is the upload's (see `sealUpload`).
   */
  private async signUploadRequest(
    minSize?: number,
    maxSize?: number,
    uploadUuid = UUID(),
    expiresAt = new Date(Date.now() + FILE_UPLOAD_EXPIRE_TIME * 1000),
    signFor = MinioSignFor.UserUpload,
    objectName = stagingObject(uploadUuid),
    formId?: string
  ): Promise<SignedFileUploadRequestDto> {
    const signer = this.minioSigner[signFor];
    const uuid = uploadUuid;
    const policy = signer.client.newPostPolicy();
    policy.setBucket(this.bucket);
    policy.setKey(objectName);
    policy.setExpires(expiresAt);
    if (formId) policy.setUserMetaData({ "form-id": formId });
    if (minSize != null || maxSize != null) {
      policy.setContentLengthRange(minSize || 0, maxSize || 0);
    }
    const policyResult = await signer.client.presignedPostPolicy(policy);

    assertLockLeasesHeld();
    return {
      uuid,
      method: "POST",
      url: signer.replaceUrl(policyResult.postURL),
      extraFormData: policyResult.formData,
      fileFieldName: "file"
    };
  }

  /** A form for a judge client to upload exactly `size` bytes as the temporary object `name`. */
  async signJudgeUpload(name: string, size: number): Promise<SignedFileUploadRequestDto> {
    if (!name.startsWith(TEMPORARY_OBJECT_PREFIX)) throw new Error("Judges only upload temporary objects");
    return await this.signUploadRequest(
      size,
      size,
      name,
      new Date(Date.now() + JUDGE_FILE_DOWNLOAD_EXPIRE_TIME * 1000),
      MinioSignFor.Judge,
      name
    );
  }

  /**
   * Stores content of the backend's own (a buffer, or the path of a local file) as an upload, to register like a
   * user's (e.g. with `addProblemFile`).
   *
   * @return The upload to complete.
   */
  async storeUpload(data: Buffer | string): Promise<{ uuid: string; size: number }> {
    const uuid = UUID();
    const size = typeof data === "string" ? (await fs.promises.stat(data)).size : data.length;
    await this.uploadFile(stagingObject(uuid), data);
    return { uuid, size };
  }

  /** Downloads what an upload's form wrote, without registering it (e.g. an archive the backend imports at once). */
  async downloadUploadToPath(uploadUuid: string, destination: string, maximumBytes: number): Promise<number> {
    const upload = await this.findUpload(uploadUuid);
    if (!upload) throw new Error("FILE_NOT_UPLOADED");
    return await this.downloadFileToPath(upload.name, destination, maximumBytes);
  }

  /** Stores a temporary object; see `TEMPORARY_OBJECT_PREFIX`. */
  async putTemporaryObject(name: string, data: Buffer): Promise<void> {
    if (!name.startsWith(TEMPORARY_OBJECT_PREFIX)) throw new Error("Not a temporary object");
    await storageLeg(
      "upload",
      name,
      () => this.minioClient.putObject(this.bucket, name, data, data.length),
      data.length
    );
  }

  /** Reads a stored object of at most `maximumBytes`. */
  async readObject(name: string, maximumBytes: number): Promise<Buffer> {
    return await storageLeg(
      "download",
      name,
      () => this.readBuffer(name, maximumBytes),
      result => result.length
    );
  }

  private async readBuffer(name: string, maximumBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of await this.minioClient.getObject(this.bucket, name)) {
      size += chunk.length;
      if (size > maximumBytes) throw new Error("FILE_SIZE_LIMIT");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /** Reads `length` bytes of a temporary object from `offset`. */
  async readObjectRange(name: string, offset: number, length: number): Promise<Buffer> {
    return await storageLeg(
      "download",
      name,
      () => this.readRange(name, offset, length),
      result => result.length
    );
  }

  private async readRange(name: string, offset: number, length: number): Promise<Buffer> {
    if (!name.startsWith(TEMPORARY_OBJECT_PREFIX)) throw new Error("Not a temporary object");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of await this.minioClient.getPartialObject(this.bucket, name, offset, length)) {
      size += chunk.length;
      if (size > length) throw new Error("FILE_SIZE_LIMIT");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /** The temporary objects under `prefix`. */
  async listTemporaryObjects(prefix: string): Promise<{ name: string; lastModified: Date }[]> {
    return await storageLeg("listing", prefix, () => this.listObjects(prefix), undefined);
  }

  private async listObjects(prefix: string): Promise<{ name: string; lastModified: Date }[]> {
    if (!prefix.startsWith(TEMPORARY_OBJECT_PREFIX)) throw new Error("Not a temporary prefix");
    const objects: { name: string; lastModified: Date }[] = [];
    for await (const object of this.minioClient.listObjectsV2(this.bucket, prefix, true) as AsyncIterable<{
      name?: string;
      lastModified: Date;
    }>)
      if (object.name) objects.push({ name: object.name, lastModified: object.lastModified });
    return objects;
  }

  async removeTemporaryObjects(names: string[]): Promise<void> {
    if (names.some(name => !name.startsWith(TEMPORARY_OBJECT_PREFIX))) throw new Error("Not a temporary object");
    for (let i = 0; i < names.length; i += 1000) {
      // eslint-disable-next-line no-await-in-loop -- One batch at a time
      const errors = await writeWithCurrentLease(() =>
        this.minioClient.removeObjects(this.bucket, names.slice(i, i + 1000))
      );
      if (errors?.length) throw new Error("Temporary object cleanup incomplete");
    }
  }

  async signUploadPart(
    uuid: string,
    size: number,
    expiresAt: Date,
    objectName?: string
  ): Promise<SignedFileUploadRequestDto> {
    return await this.signUploadRequest(
      size,
      size,
      uuid,
      new Date(Math.min(+expiresAt, Date.now() + FILE_UPLOAD_EXPIRE_TIME * 1000)),
      MinioSignFor.UserUpload,
      objectName,
      objectName ? UUID() : undefined
    );
  }

  async signTeamUploadPart(uuid: string, size: number, expiresAt: Date): Promise<SignedFileUploadRequestDto> {
    return await this.signUploadPart(uuid, size, expiresAt);
  }

  /** List only this reservation's signed keys. A browser never chooses a source or destination key. */
  async uploadedArchiveParts(uuid: string, size: number): Promise<{ part: number; name: string; etag: string }[]> {
    const prefix = archiveUploadPrefix(uuid);
    const count = uploadPartCount(size) || 1;
    const parts: { part: number; name: string; etag: string }[] = [];
    for await (const item of this.minioClient.listObjectsV2(this.bucket, prefix, true)) {
      if (!item.name) continue;
      const part = Number(item.name.slice(prefix.length));
      if (!Number.isInteger(part) || part < 1 || part > count || item.name !== archiveUploadPartName(uuid, part))
        continue;
      if (item.size !== uploadPartSize(size, part)) throw new BadRequestException("FILE_SIZE_MISMATCH");
      parts.push({ part, name: item.name, etag: item.etag });
    }
    return parts.sort((a, b) => a.part - b.part);
  }

  async sealArchiveUpload(
    uuid: string,
    size: number,
    destinationUuid: string
  ): Promise<SealedUpload | "FILE_NOT_UPLOADED"> {
    const parts = await this.uploadedArchiveParts(uuid, size);
    if (parts.length !== (uploadPartCount(size) || 1)) return "FILE_NOT_UPLOADED";
    return await this.sealObjects(uuid, size, parts, true, destinationUuid);
  }

  async archiveObjectSize(uuid: string): Promise<number | null> {
    try {
      return (await this.minioClient.statObject(this.bucket, uuid)).size;
    } catch (error) {
      if (isMissingObject(error)) return null;
      throw error;
    }
  }

  async discardArchiveParts(uuid: string, size: number): Promise<void> {
    const names = Array.from({ length: uploadPartCount(size) || 1 }, (_, i) => archiveUploadPartName(uuid, i + 1));
    const errors = await writeWithCurrentLease(() => this.minioClient.removeObjects(this.bucket, names));
    if (errors?.length) throw new Error("Failed to remove archive upload parts");
  }

  /** A crashed compose may have left an S3 multipart upload at its private, server-assigned destination. */
  async discardArchiveCandidate(uuid: string): Promise<void> {
    if (await this.fileRepository.countBy({ uuid })) return;
    const uploadId = await this.minioClient.findUploadId(this.bucket, uuid);
    if (uploadId) await writeWithCurrentLease(() => this.minioClient.abortMultipartUpload(this.bucket, uuid, uploadId));
    await writeWithCurrentLease(() => this.minioClient.removeObject(this.bucket, uuid));
  }

  /**
   * Deletes what uploads' forms wrote (their staging objects, and the objects of forms signed before sealing), once
   * the uploads are completed, cancelled or expired. Never a registered file.
   */
  async discardUploads(uploadUuids: string[]): Promise<void> {
    const uuids = uploadUuids.filter(
      uuid => typeof uuid === "string" && UUID_PATTERN.test(uuid) && !isAiManifestObject(uuid)
    );
    if (!uuids.length) return;
    const registered = await this.fileRepository.findBy({ uuid: In(uuids) });
    const retained = new Set(registered.map(file => file.uuid));
    const errors = await writeWithCurrentLease(() =>
      this.minioClient.removeObjects(this.bucket, [
        ...uuids.map(stagingObject),
        ...uuids.filter(uuid => !retained.has(uuid))
      ])
    );
    if (errors?.length) throw new Error("Upload cleanup incomplete");
  }

  /** Enqueue with the ownership change. The callback is only a post-commit acceleration. */
  async deleteFile(uuid: string | string[], manager: EntityManager, durable?: boolean): Promise<() => Promise<void>>;
  async deleteFile(uuid: string | string[], manager: EntityManager): Promise<() => Promise<void>> {
    const ids = [...new Set(typeof uuid === "string" ? [uuid] : uuid)];
    if (!ids.length) return () => Promise.resolve();
    const files = await manager.find(FileEntity, {
      select: ["uuid", "sha256"],
      where: { uuid: In(ids) },
      order: { uuid: "ASC" },
      lock: { mode: "pessimistic_write" }
    });
    const pins = await manager.find(FilePinEntity, {
      select: ["uuid"],
      where: { uuid: In(ids) },
      lock: { mode: "pessimistic_read" }
    });
    const retained = new Set(pins.map(pin => pin.uuid));
    if (retained.size) await deferTestDataDeletion([...retained], manager);
    const removing = files.filter(file => !retained.has(file.uuid));
    const names = removing.map(file => file.uuid);
    if (names.length) {
      await requestDeletion(manager, removing);
      await manager.delete(FileEntity, { uuid: In(names) });
    }
    return async () => {
      await this.deletions.drain(names);
    };
  }

  /**
   * Delete an object the backend stored itself (`uploadFile`) and didn't register after all
   */
  deleteUnfinishedUploadedFile(uuid: string): void {
    // A lost commit acknowledgement can look like a registration failure to the caller.
    this.discardSealedUpload({ uuid }).catch(e => logger.error(`Failed to discard unfinished upload ${uuid}: ${e}`));
  }

  async getFileSizes(
    uuids: string[],
    transcationalEntityManager: EntityManager = this.fileRepository.manager
  ): Promise<number[]> {
    if (uuids.length === 0) return [];
    const uniqueUuids = Array.from(new Set(uuids));
    const files = await transcationalEntityManager.findBy(FileEntity, {
      uuid: In(uniqueUuids)
    });
    const map = Object.fromEntries(files.map(file => [file.uuid, file]));
    return uuids.map(uuid => map[uuid].size);
  }

  async signDownloadLink({
    uuid,
    downloadFilename,
    signFor,
    expiresSeconds
  }: {
    uuid: string;
    downloadFilename?: string;
    signFor?: MinioSignFor;
    expiresSeconds?: number;
  }): Promise<string> {
    if (
      expiresSeconds !== undefined &&
      (!Number.isSafeInteger(expiresSeconds) || expiresSeconds < 1 || expiresSeconds > 604800)
    )
      throw new BadRequestException("Invalid download expiry");
    const client = signFor ? this.minioSigner[signFor].client : this.minioClient;
    const url = await client.presignedGetObject(
      this.bucket,
      uuid,
      // The maximum expire time is 7 days
      expiresSeconds ?? FILE_DOWNLOAD_EXPIRE_TIME,
      !downloadFilename
        ? {}
        : {
            "response-content-disposition": `attachment; filename="${encodeRFC5987ValueChars(downloadFilename)}"`
          }
    );

    if (signFor) return this.minioSigner[signFor].replaceUrl(url);
    else return url;
  }

  /**
   * Deletes stored objects that no file refers to, except recent uploads and the parts of active team uploads.
   * Staging objects go once their forms and any preview holds expire. A sealed copy is registered right
   * after it's made; one that isn't (its transaction failed) goes after an hour.
   * Objects are checked in batches, one batch at a time, so a large bucket never means many
   * concurrent queries.
   *
   * @return How many objects were checked and how many deleted.
   */
  async runMaintainceTasks(batchSize = MAINTENANCE_BATCH_SIZE): Promise<RemovalResult & { checked: number }> {
    const activeUploads = await this.fileRepository.manager.findBy(TeamFileUploadEntity, {
      expiresAt: MoreThan(new Date())
    });
    const pendingTeamObjects = new Set(
      activeUploads.flatMap(upload => [upload.uuid, ...upload.parts]).flatMap(uuid => [uuid, stagingObject(uuid)])
    );
    let checked = 0;
    let requested = 0;
    let deleted = 0;
    let batch: string[] = [];
    const deleteUnused = async () => {
      const names = batch;
      batch = [];
      if (!names.length) return;
      const used = await this.retainedObjects(this.fileRepository.manager, names, false);
      const unused = names.filter(name => !used.has(name));
      if (!unused.length) return;
      await assertLockLeasesCurrent();
      assertLockLeasesHeld();
      await requestDeletion(
        this.fileRepository.manager,
        unused.map(uuid => ({ uuid }))
      );
      const result = await this.deletions.drain(unused);
      requested += result.requested;
      deleted += result.deleted;
    };
    // The listing waits while a batch is checked.
    for await (const object of this.minioClient.listObjectsV2(this.bucket, "", true) as AsyncIterable<{
      name?: string;
      lastModified: Date;
    }>) {
      if (!object.name) continue;
      checked++;
      // Keep active team chunks and recent signed uploads while their policies can still be used, and sealed copies
      // while they may still be registered. Expired or cancelled chunks are collected.
      const keepFor = object.name.startsWith(STAGING_PREFIX) ? FILE_UPLOAD_EXPIRE_TIME : UNREGISTERED_OBJECT_GRACE;
      if (
        pendingTeamObjects.has(object.name) ||
        object.name.startsWith(TEMPORARY_OBJECT_PREFIX) ||
        +object.lastModified > Date.now() - keepFor * 1000
      )
        continue;
      batch.push(object.name);
      // eslint-disable-next-line no-await-in-loop -- One batch at a time
      if (batch.length >= batchSize) await deleteUnused();
    }
    await deleteUnused();
    return { checked, requested, deleted };
  }

  private async retainedObjects(manager: EntityManager, names: string[], locked: boolean) {
    if (!names.length) return new Set<string>();
    const used = new Set(
      (
        await manager.getRepository(FileEntity).find({
          select: ["uuid"],
          where: { uuid: In(names) },
          ...(locked && { lock: { mode: "pessimistic_read" as const } })
        })
      ).map(file => file.uuid)
    );
    // An archive may take days, while each form lasts ten minutes. Recheck the sessions for this
    // batch immediately before deleting old parts. The immutable destination is protected while sealing.
    const archivePart = /^staging\/archive\/([0-9a-f-]{36})\/\d+$/i;
    const owners = names.flatMap(name => archivePart.exec(name)?.[1] ?? []);
    const candidates = names.filter(name => !used.has(name) && UUID_PATTERN.test(name));
    if (owners.length || candidates.length) {
      const until = MoreThan(new Date());
      const rows = await manager.find(ProblemArchiveUploadEntity, {
        select: ["uuid", "sealedUuid"],
        where: [
          ...(owners.length ? [{ uuid: In(owners), state: "uploading" as const, expiresAt: until }] : []),
          ...(candidates.length ? [{ sealedUuid: In(candidates) }] : [])
        ]
      });
      const active = new Set(rows.map(row => row.uuid));
      for (const row of rows) if (row.sealedUuid) used.add(row.sealedUuid);
      for (const name of names) if (active.has(archivePart.exec(name)?.[1])) used.add(name);
    }
    const manifestObjects = locked ? candidates : candidates.filter(isAiManifestObject);
    if (!aiSite().manifest) {
      for (const uuid of manifestObjects.filter(isAiManifestObject)) used.add(uuid);
    } else if (manifestObjects.length) {
      const staged = await manager.find(AiManifestFileEntity, {
        select: ["uuid"],
        where: { uuid: In(manifestObjects) }
      });
      for (const file of staged) used.add(file.uuid);
      // A reviewed manifest may have been installed and retired between the two ownership reads.
      const remaining = locked ? [] : manifestObjects.filter(uuid => !used.has(uuid));
      if (remaining.length)
        for (const file of await this.fileRepository.find({ select: ["uuid"], where: { uuid: In(remaining) } }))
          used.add(file.uuid);
    }
    if (locked) {
      // A reviewed import can outlive the upload form. The signed identifier
      // is stored only in the job until its attachment has been installed.
      if (names.some(name => name.startsWith(STAGING_PREFIX) && UUID_PATTERN.test(name.slice(STAGING_PREFIX.length)))) {
        const imports: { ticket: string }[] = await manager.query(
          "SELECT JSON_VALUE(input,'$.attachmentToken') AS ticket FROM ai_job " +
            "WHERE action='import' AND status IN ('queued','running','failed') " +
            "AND COALESCE(JSON_VALUE(state,'$.attachmentInstalled'),'false') NOT IN ('1','true') " +
            "AND JSON_VALUE(input,'$.attachmentToken') IS NOT NULL AND JSON_VALUE(input,'$.attachmentArchive') IS NULL"
        );
        for (const item of imports) {
          const { uuid } = JSON.parse(Buffer.from(item.ticket.split(".")[0], "base64url").toString());
          if (UUID_PATTERN.test(uuid)) used.add(stagingObject(uuid));
        }
      }
      const uploads = names.map(name => name.replace(/^staging\//, ""));
      const rows: { uuid: string }[] = await manager.query(
        `SELECT ${sqlTextId("u.uuid")} AS uuid FROM team_file_upload u WHERE u.expiresAt>NOW() AND u.uuid IN (?) ` +
          `UNION SELECT ${sqlTextId("p.uuid")} FROM team_file_upload u, JSON_TABLE(u.parts,'$[*]' COLUMNS(uuid CHAR(36) PATH '$')) p ` +
          "WHERE u.expiresAt>NOW() AND p.uuid IN (?)",
        [uploads, uploads]
      );
      for (const row of rows) {
        used.add(row.uuid);
        used.add(stagingObject(row.uuid));
      }
      const sources = [
        "SELECT uuid FROM problem_file WHERE uuid IN (?)",
        "SELECT uuid FROM team_file WHERE uuid IN (?)",
        "SELECT fileUuid AS uuid FROM submission_detail WHERE fileUuid IN (?)",
        `SELECT ${sqlTextId("f.uuid")} FROM contest_problem p, JSON_TABLE(p.attachments, '$[*]' COLUMNS(uuid CHAR(36) PATH '$.uuid')) f WHERE f.uuid IN (?)`,
        ...["hack", "self_eval", "self_eval_set"].map(
          table =>
            `SELECT a.uuid FROM active_task_file a JOIN ${table} t ON ${sqlIdEquals("t.taskId", "a.taskId")} WHERE a.uuid IN (?)`
        )
      ];
      if (manager.connection.hasMetadata("ai_artifact"))
        sources.push("SELECT objectUuid AS uuid FROM ai_artifact WHERE objectUuid IN (?)");
      const references = await manager.query(
        sources.join(" UNION "),
        sources.map(() => names)
      );
      for (const row of references) used.add(row.uuid);
      for (const entity of [FilePinEntity, DeferredFileDeletionEntity]) {
        const checked = entity === FilePinEntity ? [...names, ...uploads] : names;
        // eslint-disable-next-line no-await-in-loop -- These are indexed reads on one transaction.
        const holders = await manager
          .createQueryBuilder(entity, "owner")
          .select("owner.uuid", "uuid")
          .where("owner.uuid IN (:...names)", { names: checked })
          .setLock("pessimistic_read")
          .getRawMany<{ uuid: string }>();
        for (const row of holders) {
          used.add(row.uuid);
          if (entity === FilePinEntity) used.add(stagingObject(row.uuid));
        }
      }
    }
    return used;
  }
}
