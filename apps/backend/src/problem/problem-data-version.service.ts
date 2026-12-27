import { createHash } from "crypto";

import { Injectable, Inject, forwardRef } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";

import {
  EntityManager,
  In,
  Repository,
  TransactionCommitEvent,
  TransactionRollbackEvent,
  EntitySubscriberInterface
} from "typeorm";

import { DataPin, lockForRepair, readActiveData, readGuardSignature, writeActiveData } from "./problem-active-data";
import { lockRetainedFiles } from "./active-task-file";
import { takePublications } from "./problem-publication";
import { lockProblemRow } from "./problem-row-lock";
import { canonicalJson } from "./canonical-json";

import { ProblemDataVersionEntity, ProblemDataVersionFile } from "./problem-data-version.entity";
import { ProblemEntity } from "./problem.entity";
import { ProblemService } from "./problem.service";

import { transactionWithRetry } from "../database/transaction-retry";
import { logger } from "../logger";
import { MetricsService } from "../metrics/metrics.service";
import { assertLockLeasesCurrent } from "../redis/lock-lease";
import { ConfigService } from "../config/config.service";
import { FileService } from "../file/file.service";

export { canonicalJson } from "./canonical-json";

export type ProblemDataVersionContent = Pick<
  ProblemDataVersionEntity,
  "problemType" | "judgeInfo" | "testData" | "samples"
>;

export function dataVersionDigest(content: ProblemDataVersionContent): string {
  const testData = content.testData.map(({ filename, uuid }) => ({ filename, uuid }));
  return createHash("sha256")
    .update(canonicalJson([content.problemType, content.judgeInfo, testData, content.samples]))
    .digest("hex");
}

function consistent(version: ProblemDataVersionEntity) {
  try {
    return !!version && dataVersionDigest(version) === version.digest;
  } catch {
    return false;
  }
}

// Old snapshots can predate the hash backfill. A recorded hash, however,
// must agree with the immutable UUID in the registry.
function recordedHashStatus(version: ProblemDataVersionEntity, hashes: Record<string, string>) {
  let expired = false;
  for (const { uuid, sha256 } of version.testData) {
    // Cleanup can retire a file without retiring the version's metadata.
    if (hashes[uuid] === undefined) expired = true;
    // A file that is registered without a hash is there, and can't contradict a recorded one.
    else if (sha256 !== undefined && hashes[uuid] !== null && hashes[uuid] !== sha256) return "conflict";
  }
  return expired ? "expired" : "match";
}

function reconstructedHashes(content: ProblemDataVersionContent) {
  return Object.fromEntries(content.testData.map(file => [file.uuid, file.sha256 ?? null]));
}

async function readRetained(
  repository: Repository<ProblemDataVersionEntity>,
  where: { problemId: number; digest: string } | { problemId: number; id: number }
) {
  const lock = { mode: "pessimistic_read" as const };
  try {
    return await repository.findOne({ where, lock });
  } catch (error) {
    // A broken JSON column cannot be hydrated. Keep enough identity to quarantine it.
    if (!(error instanceof SyntaxError)) throw error;
    return await repository.findOne({ where, lock, select: ["id", "digest", "problemId"] });
  }
}

const isDuplicateEntry = (error: unknown) =>
  (error as { code?: string })?.code === "ER_DUP_ENTRY" ||
  (error as { driverError?: { code?: string } })?.driverError?.code === "ER_DUP_ENTRY";

const GUARD_REFRESH_MS = 30_000;

@Injectable()
export class ProblemDataVersionService implements EntitySubscriberInterface {
  private guardSignature: string | null = null;
  private guardsValidUntil = 0;
  private guardTimer?: ReturnType<typeof setInterval>;
  private checkingGuards = false;
  private admissions = 0;
  private lastCheck = -Infinity;
  private readonly checks = this.metrics?.counter("libreoj_problem_active_data_total", ["result"]);

  constructor(
    @InjectRepository(ProblemDataVersionEntity)
    private readonly problemDataVersionRepository: Repository<ProblemDataVersionEntity>,
    @Inject(forwardRef(() => ProblemService))
    private readonly problemService: ProblemService,
    private readonly fileService: FileService,
    private readonly configService: ConfigService,
    private readonly metrics: MetricsService
  ) {}

  async onModuleInit() {
    const db = this.problemDataVersionRepository.manager.connection;
    db.subscribers.push(this);
    await this.refreshGuards();
    this.guardTimer = setInterval(() => this.refreshGuards(), GUARD_REFRESH_MS);
    this.guardTimer.unref();
  }

  // Never reach for a second connection during admission. A delayed or failed
  // metadata query must not extend trust in a previously observed signature.
  async refreshGuards() {
    if (this.checkingGuards) return;
    this.checkingGuards = true;
    const expires = performance.now() + GUARD_REFRESH_MS;
    try {
      const signature = await readGuardSignature(this.problemDataVersionRepository.manager);
      if (!signature && (this.guardSignature || !this.guardsValidUntil))
        logger.warn("Judging data invalidation unavailable, reconstructing at admission");
      this.guardSignature = signature;
      this.guardsValidUntil = expires;
    } catch {
      this.guardSignature = null;
      logger.warn("Judging guard metadata unavailable, reconstructing at admission");
    } finally {
      this.checkingGuards = false;
    }
  }

  private get guards() {
    return performance.now() < this.guardsValidUntil ? this.guardSignature : null;
  }

  onModuleDestroy() {
    clearInterval(this.guardTimer);
    const { subscribers } = this.problemDataVersionRepository.manager.connection;
    const index = subscribers.indexOf(this);
    if (index >= 0) subscribers.splice(index, 1);
  }

  async beforeTransactionCommit({ manager, queryRunner }: TransactionCommitEvent) {
    if ((queryRunner as typeof queryRunner & { transactionDepth: number }).transactionDepth > 1) return;
    const ids = takePublications(manager);
    if (!ids) return;
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop -- Use the caller's locked transaction, in problem order.
      await this.publish(manager, id);
    }
    await assertLockLeasesCurrent();
  }

  afterTransactionRollback({ manager, queryRunner }: TransactionRollbackEvent) {
    if (!queryRunner.isTransactionActive) takePublications(manager);
  }

  private get sampleLimit() {
    return this.configService.config.resourceLimit.problemSamplesToRun;
  }

  async publish(manager: EntityManager, id: number) {
    const { guards } = this;
    const version = await this.current(manager.create(ProblemEntity, { id }), manager);
    await writeActiveData(manager, version, this.sampleLimit, guards);
    return version;
  }

  // At most one full comparison per 256 warm pins and per second per process.
  private sample() {
    if (++this.admissions % 256 || performance.now() - this.lastCheck < 1000) return false;
    this.lastCheck = performance.now();
    return true;
  }

  /** The same comparison powers online sampling and the read-only maintenance scan. */
  async check(manager: EntityManager, problemId: number, repair = false, admission = false) {
    const problem = await lockProblemRow(
      manager,
      problemId,
      repair && !admission ? "pessimistic_write" : "pessimistic_read"
    );
    if (!problem) throw new Error("Problem no longer exists");
    const { guards } = this;
    let active = await readActiveData(manager, problem, this.sampleLimit, guards, admission);
    const sampled = admission && guards && active.status === "valid" && this.sample();
    const canHit = () => admission && guards && guards === this.guards && active.status === "valid" && !sampled;
    let hit = canHit();
    if (admission && repair && !hit) {
      await lockForRepair(manager, problemId);
      active = await readActiveData(manager, problem, this.sampleLimit, guards);
      hit = canHit();
    }
    if (hit) {
      this.checks?.inc({ result: "hit" });
      return { result: "hit", pin: active.pin };
    }
    const content = await this.currentContent(problem, manager);
    if (!content) {
      this.checks?.inc({ result: "expired" });
      return { result: "expired", pin: null };
    }
    const digest = dataVersionDigest(content);
    const retained = active.pin
      ? await readRetained(manager.getRepository(ProblemDataVersionEntity), { problemId, id: active.pin.id })
      : null;
    const valid = consistent(retained);
    const status =
      valid &&
      (retained.digest === digest
        ? recordedHashStatus(retained, reconstructedHashes(content))
        : await this.verifyRecordedHashes(retained, manager));
    if (status === "expired" && retained.digest === digest) {
      this.checks?.inc({ result: "expired" });
      return { result: "expired", pin: null };
    }
    const damaged = retained && (!valid || status === "conflict");
    const result = damaged
      ? "mismatch"
      : active.status !== "valid"
        ? active.status
        : retained && active.pin.digest === digest
          ? "match"
          : "mismatch";
    this.checks?.inc({ result });
    if (result === "mismatch" || result === "stale") logger.warn(`Problem ${problemId} active judging data ${result}`);
    if (result === "match") return { result, pin: active.pin };
    if (!repair) return { result, pin: null };
    if (damaged) await this.quarantine(manager, retained);
    const pin = await this.retain(manager, problem.id, content, digest);
    await writeActiveData(manager, pin, this.sampleLimit, guards);
    return { result, pin };
  }

  /** What the problem is judged with now, consistently with the file set the judge info was preprocessed against. */
  private async currentContent(problem: ProblemEntity, manager: EntityManager): Promise<ProblemDataVersionContent> {
    const { problemType, judgeInfo, files, samples } = await this.problemService.readJudgingInputs(problem.id, manager);
    const hashes = await this.fileService.getContentHashes(
      files.map(file => file.uuid),
      manager,
      true
    );
    if (files.some(file => hashes[file.uuid] === undefined)) return null;
    const testData: ProblemDataVersionFile[] = files
      .map(({ filename, uuid }) => (hashes[uuid] ? { filename, uuid, sha256: hashes[uuid] } : { filename, uuid }))
      .sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
    return {
      problemType,
      judgeInfo,
      testData,
      samples: samples?.slice(0, this.configService.config.resourceLimit.problemSamplesToRun) ?? null
    };
  }

  async current(
    problem: ProblemEntity,
    manager: EntityManager,
    mode: "pin" | { rejudgeFrom: number | null }
  ): Promise<DataPin>;
  async current(problem: ProblemEntity, manager?: EntityManager): Promise<ProblemDataVersionEntity>;
  async current(
    problem: ProblemEntity,
    manager?: EntityManager,
    mode?: "pin" | { rejudgeFrom: number | null }
  ): Promise<DataPin> {
    if (!manager)
      return await transactionWithRetry(this.problemDataVersionRepository.manager, "READ COMMITTED", tx =>
        this.current(problem, tx)
      );
    if (mode) {
      const { pin } = await this.check(manager, problem.id, true, true);
      if (mode === "pin" || !pin) return pin;
      // Rejudging publishes both a new pin and an earlier result. A historical
      // version already missing a file does not prevent judging with live data.
      const versions = await manager.find(ProblemDataVersionEntity, {
        where: { id: In([...new Set([pin.id, mode.rejudgeFrom].filter(Boolean))]) },
        select: ["id", "testData"]
      });
      const current = versions.find(v => v.id === pin.id);
      if (!current) return null;
      const files = (version: ProblemDataVersionEntity) => [...new Set(version.testData.map(file => file.uuid))];
      const prior = versions.find(v => v.id !== pin.id);
      if (prior) await lockRetainedFiles(manager, files(prior));
      return (await lockRetainedFiles(manager, files(current))) ? pin : null;
    }
    const content = await this.currentContent(problem, manager);
    if (!content) throw new Error("Current judging files are unavailable");
    return await this.retain(manager, problem.id, content, dataVersionDigest(content));
  }

  private async retain(manager: EntityManager, problemId: number, content: ProblemDataVersionContent, digest: string) {
    const repository = manager.getRepository(ProblemDataVersionEntity);
    for (let attempt = 1; ; attempt++) {
      // eslint-disable-next-line no-await-in-loop -- Retried after a concurrent insert.
      const existing = await readRetained(repository, { problemId, digest });
      if (existing) {
        if (consistent(existing)) {
          const status = recordedHashStatus(existing, reconstructedHashes(content));
          if (status === "match") return existing;
          if (status === "expired") throw new Error("Retained judging files are unavailable");
        }
        // eslint-disable-next-line no-await-in-loop -- Free the unique digest in this same transaction.
        await this.quarantine(manager, existing);
      }
      // eslint-disable-next-line no-await-in-loop -- Retried after a concurrent insert.
      const latest: { version: string } = await repository
        .createQueryBuilder()
        .select("MAX(version)", "version")
        .where({ problemId })
        .getRawOne();
      const version = repository.create({
        problemId,
        version: Number(latest?.version || 0) + 1,
        digest,
        ...content,
        createdAt: new Date()
      });
      try {
        // eslint-disable-next-line no-await-in-loop -- A concurrent submitter may insert the same digest/number.
        await repository.insert(version);
        return version;
      } catch (e) {
        if (attempt >= 5 || !isDuplicateEntry(e)) throw e;
      }
    }
  }

  private async quarantine(manager: EntityManager, { id, digest, problemId }: ProblemDataVersionEntity) {
    // Preserve the damaged snapshot and historical ID for diagnosis.
    logger.warn(`Problem ${problemId} retained judging data mismatch`);
    await manager.getRepository(ProblemDataVersionEntity).update({ id, digest }, { digest: `invalid-${id}` });
  }

  private async verifyRecordedHashes(version: ProblemDataVersionEntity, manager?: EntityManager) {
    const uuids = version.testData.map(file => file.uuid);
    return uuids.length
      ? recordedHashStatus(version, await this.fileService.getContentHashes(uuids, manager, true))
      : "match";
  }

  async findById(id: number, mode?: "dispatch"): Promise<ProblemDataVersionEntity> {
    const version = id ? await this.problemDataVersionRepository.findOneBy({ id }) : null;
    if (!consistent(version)) return null;
    if (mode !== "dispatch") return version;
    const status = await this.verifyRecordedHashes(version);
    if (status === "conflict") {
      await transactionWithRetry(this.problemDataVersionRepository.manager, "READ COMMITTED", async manager => {
        await lockProblemRow(manager, version.problemId, "pessimistic_write");
        await this.quarantine(manager, version);
      });
    }
    return status === "match" ? version : null;
  }

  async findByNumber(problemId: number, version: number): Promise<ProblemDataVersionEntity> {
    return await this.problemDataVersionRepository.findOneBy({ problemId, version });
  }

  async findVersionNumbers(ids: number[]): Promise<Map<number, number>> {
    const unique = [...new Set(ids.filter(id => id))];
    if (unique.length === 0) return new Map();
    const versions = await this.problemDataVersionRepository.find({
      where: { id: In(unique) },
      select: ["id", "version"]
    });
    return new Map(versions.map(({ id, version }) => [id, version]));
  }

  /** Whether the version still has the problem's current content (also after edits nobody submitted since). */
  async isCurrent(
    problem: ProblemEntity,
    version: ProblemDataVersionEntity,
    manager?: EntityManager
  ): Promise<boolean> {
    if (!consistent(version)) return false;
    if (manager) {
      const current = await this.currentContent(problem, manager);
      return (
        !!current &&
        dataVersionDigest(current) === version.digest &&
        recordedHashStatus(version, reconstructedHashes(current)) === "match"
      );
    }
    return await transactionWithRetry(this.problemDataVersionRepository.manager, "READ COMMITTED", tx =>
      this.isCurrent(problem, version, tx)
    );
  }
}
