import { createHash, createHmac, randomUUID, timingSafeEqual } from "crypto";

import type { EntityManager } from "typeorm";

import type { AiJobEntity } from "./ai.entity";
import type { StartAiJobDto } from "./ai.dto";
import { AiError } from "./ai.types";
import { checkedSnapshot } from "./ai-url-material";
import type { UrlMaterial } from "./url-import/types";

import { type FileService, stagingObject } from "../file/file.service";

import { FileEntity } from "../file/file.entity";
import { recordCleanup } from "../problem/problem-cleanup.entity";

// Each archive has a fresh private UUID. Enqueue deletion atomically with installation
// or final cancellation. A failed job still has the right to resume installation.
export async function retireArchive(manager: EntityManager, job: AiJobEntity) {
  const uuid = job.input?.attachmentArchive;
  if (!uuid) return;
  const result = await manager.delete(FileEntity, { uuid });
  if (result.affected) await recordCleanup(manager, "file", [uuid]);
}

type Material = Pick<StartAiJobDto, "markdown" | "image" | "attachmentToken"> & { urlMaterial?: UrlMaterial };
type Payload = Material & { review?: string };

function checkedPayload(value: Payload): Payload {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AiError("INVALID_IMPORT_MATERIAL");
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === "urlMaterial") return { urlMaterial: checkedSnapshot(value.urlMaterial) };
  if (
    keys.some(key => !["markdown", "image", "attachmentToken", "review"].includes(key)) ||
    Object.values(value).some(field => field != null && typeof field !== "string") ||
    !(value.markdown?.trim() || value.image || value.attachmentToken)
  )
    throw new AiError("INVALID_IMPORT_MATERIAL");
  return value;
}
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const mac = (key: Buffer, body: string) => createHmac("sha256", key).update(`import-material-v1/${body}`).digest();
const location = (key: Buffer, id: string) => stagingObject(mac(key, `object/${id}`).toString("hex"));
const limit = 19 * 1024 * 1024;

// Server-only staging location, independent of the public handle. The normal upload sweep collects it.
export async function stageMaterial(
  files: FileService,
  key: Buffer,
  ownerId: number,
  { markdown, image, attachmentToken, urlMaterial }: Material,
  review?: string
) {
  const bytes = Buffer.from(JSON.stringify({ markdown, image, attachmentToken, review, urlMaterial }));
  if (bytes.length > limit) throw new AiError("INVALID_IMPORT_MATERIAL");
  if (urlMaterial !== undefined) checkedPayload(JSON.parse(bytes.toString()));
  const id = randomUUID();
  const expires = Date.now() + 9 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({ id, ownerId, expires, digest: hash(bytes) })).toString("base64url");
  await files.uploadFile(location(key, id), bytes);
  return {
    materialHandle: `${payload}.${mac(key, payload).toString("base64url")}`,
    materialExpiresAt: new Date(expires).toISOString()
  };
}

export async function openMaterial(files: FileService, key: Buffer, ownerId: number, handle: string): Promise<Payload> {
  try {
    const [body, signature, ...rest] = handle.split(".");
    const expected = mac(key, body).toString("base64url");
    if (rest.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw new Error();
    const value = JSON.parse(Buffer.from(body, "base64url").toString());
    if (value.ownerId !== ownerId || !Number.isSafeInteger(value.expires) || value.expires <= Date.now())
      throw new Error();
    const bytes = await files.readObject(location(key, value.id), limit);
    if (hash(bytes) !== value.digest) throw new Error();
    return checkedPayload(JSON.parse(bytes.toString()));
  } catch {
    throw new AiError("INVALID_IMPORT_MATERIAL");
  }
}
