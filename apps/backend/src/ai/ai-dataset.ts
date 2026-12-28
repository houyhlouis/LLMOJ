import { createHash, createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "crypto";

import {
  caseCoordinate,
  caseCoordinates,
  caseStdin,
  validGeneratorDraw,
  type AiReplayRequest,
  drawSampler,
  type AiCaseValues,
  type AiPurpose,
  type AiDataset,
  type AiCheck
} from "@libreoj/judge-protocol";
import { LessThanOrEqual, IsNull, type DataSource, type EntityManager } from "typeorm";

import { AiDatasetSeedEntity } from "./ai-dataset-seed.entity";
import { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import { lockRun } from "./operation/job-lock";

import { afterPrimary } from "../database/primary-key";

import { transactionWithRetry } from "../database/transaction-retry";

import { loadServiceKey } from "../common/service-key";

const unavailable = () => new AiError("AI_DATASET_UNAVAILABLE");
function fields(...values: (string | number)[]) {
  return Buffer.concat(
    values.map(value => {
      const bytes = Buffer.from(String(value), "utf8");
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      return Buffer.concat([length, bytes]);
    })
  );
}

export function deriveCase(root: Buffer, purpose: AiPurpose, subtask: number, scenario: number, ordinal: number) {
  return createHmac("sha256", root)
    .update(fields("llmoj.dataset", 1, purpose, subtask, scenario, ordinal))
    .digest("hex");
}

function associated(row: AiDatasetSeedEntity) {
  return fields("llmoj.root", row.keyVersion, row.ownerId, row.jobId, row.datasetRevision, row.id, row.policyVersion);
}
async function serviceKey(manager: EntityManager, existing: boolean) {
  try {
    return await loadServiceKey(
      process.env.HYHOJ_AI_STATE_DIR || "/opt/LLMOJ/data/ai",
      "dataset-v1.key",
      "Dataset key",
      existing || (await manager.exists(AiDatasetSeedEntity))
    );
  } catch {
    throw unavailable();
  }
}

function openRoot(row: AiDatasetSeedEntity, key: Buffer) {
  if (row.policyVersion !== 1 || row.keyVersion !== 1 || row.retiredAt || row.ciphertext?.length !== 60)
    throw unavailable();
  const bytes = row.ciphertext;
  try {
    const decoder = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decoder.setAAD(associated(row));
    decoder.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decoder.update(bytes.subarray(28)), decoder.final()]);
  } catch {
    throw unavailable();
  }
}

/** The row and its non-secret job pointer commit under the same ownership fence. */
export async function admitDataset(
  db: DataSource,
  job: AiJobEntity,
  assertOwner: (manager: EntityManager) => Promise<{ id: number }>
) {
  if (job.input?.features?.datasetSeeds !== 1 || job.state.dataset === null) return;
  const workers = job.state.workflow?.contract?.available;
  if (!workers?.length || !workers.some(worker => worker.datasetSeeds === 1)) {
    if (workers?.length || job.state.dataset || job.state.datasetRevision)
      throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    return;
  }
  const datasetRevision = job.state.datasetRevision || 1;
  const pointer = await transactionWithRetry(db, "READ COMMITTED", async manager => {
    const owner = await assertOwner(manager);
    if (!job.runToken || owner.id !== job.ownerId) throw new AiError("JOB_LEASE_LOST");
    const where = { jobId: job.id, datasetRevision };
    const previous = await manager.findOneBy(AiDatasetSeedEntity, where);
    if (job.state.dataset && (previous?.id !== job.state.dataset.id || job.state.dataset.version !== 1))
      throw unavailable();
    const key = await serviceKey(manager, !!previous);
    try {
      if (previous) {
        if (previous.ownerId !== owner.id) throw unavailable();
        openRoot(previous, key).fill(0);
        return { id: previous.id, version: 1 };
      }
      const row: AiDatasetSeedEntity = {
        ...where,
        id: randomUUID(),
        ownerId: owner.id,
        policyVersion: 1,
        keyVersion: 1,
        createdAt: new Date(),
        retiredAt: null,
        expiresAt: null,
        ciphertext: null
      };
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(associated(row));
      const root = randomBytes(32);
      try {
        const encrypted = Buffer.concat([cipher.update(root), cipher.final()]);
        row.ciphertext = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
      } finally {
        root.fill(0);
      }
      if (datasetRevision > 1)
        await manager.update(
          AiDatasetSeedEntity,
          { jobId: job.id, datasetRevision: datasetRevision - 1, retiredAt: IsNull(), expiresAt: IsNull() },
          { expiresAt: new Date(Date.now() + 90 * 86400000) }
        );
      await manager.insert(AiDatasetSeedEntity, row);
      const dataset = { id: row.id, version: 1 };
      const state: AiJobEntity["state"] = { ...job.state, datasetRevision, dataset };
      if (job.input.engine === "graph") {
        const { head } = await lockRun(manager, { jobId: job.id, ownerId: job.ownerId, runToken: job.runToken });
        if (head) state.workspace = head;
        else delete state.workspace;
      }
      const updated = await manager.update(
        AiJobEntity,
        { id: job.id, runToken: job.runToken, ...afterPrimary(manager, { status: "running" }) },
        { state }
      );
      if (updated.affected !== 1) throw new AiError("JOB_LEASE_LOST");
      return dataset;
    } finally {
      key.fill(0);
    }
  });
  job.state.dataset = pointer;
  job.state.datasetRevision = datasetRevision;
}

type DrawRequest = Parameters<typeof caseCoordinates>[0] & {
  dataset: AiDataset;
  jobId: string;
  replay?: AiReplayRequest;
};
export async function deriveValues(root: Buffer, request: Parameters<typeof caseCoordinates>[0]) {
  const values: AiCaseValues = {};
  let count = 0;
  for (const { purpose, subtask, seed } of caseCoordinates(request)) {
    if (++count > 20000 || ![seed, subtask].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2147483647))
      throw unavailable();
    // Keep the backend responsive for jobs with thousands of scenarios.
    // eslint-disable-next-line no-await-in-loop -- Yield after a bounded batch of HMACs.
    if (count % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    values[caseCoordinate(purpose, subtask, seed)] = Array.from({ length: request.verification ? 8 : 3 }, (_, i) =>
      deriveCase(root, purpose, subtask, seed, i)
    );
  }
  return values;
}

/** Resolve at delivery. Neither the durable request object nor an operation receipt contains case values. */
export async function drawValues(manager: EntityManager, request: DrawRequest) {
  if (!request.dataset) return {};
  if (
    request.dataset.version !== 1 ||
    typeof request.dataset.id !== "string" ||
    !["generate", "qualify", "replay"].includes(request.operation || "generate")
  )
    throw unavailable();
  const row = await manager.findOneBy(AiDatasetSeedEntity, { jobId: request.jobId, id: request.dataset.id });
  if (!row) throw unavailable();
  const key = await serviceKey(manager, true);
  try {
    const root = openRoot(row, key);
    try {
      if (request.operation === "replay") {
        const { check, generatorDraw, role, subtask, caseIndex } = request.replay || ({} as AiReplayRequest);
        if (
          check !== "generate" ||
          !validGeneratorDraw(generatorDraw, role) ||
          generatorDraw.dataset.id !== row.id ||
          !Number.isSafeInteger(subtask) ||
          subtask < 1 ||
          subtask > 1000 ||
          !Number.isSafeInteger(caseIndex) ||
          caseIndex < 0 ||
          caseIndex > 2147483647
        )
          throw unavailable();
        const { purpose, ordinal } = generatorDraw;
        const values: string[] = [];
        values[ordinal] = deriveCase(root, purpose, subtask, caseIndex, ordinal);
        return { caseValues: { [caseCoordinate(purpose, subtask, caseIndex)]: values } };
      }
      return { caseValues: await deriveValues(root, request) };
    } finally {
      root.fill(0);
    }
  } finally {
    key.fill(0);
  }
}

// Only superseded, unpublished revisions are scheduled. A retained job
// pointer and the current installed revision are never silently expired.
export async function sweepDatasets(db: DataSource, now = new Date()) {
  const expired = await db.manager.find(AiDatasetSeedEntity, {
    where: { expiresAt: LessThanOrEqual(now), retiredAt: IsNull() },
    select: ["jobId", "id"],
    order: { expiresAt: "ASC" },
    take: 32
  });
  for (const { jobId, id } of expired) {
    // eslint-disable-next-line no-await-in-loop -- Keep each job's lock interval short.
    await db.transaction("READ COMMITTED", async manager => {
      const lock = { mode: "pessimistic_write" as const };
      const job = await manager.findOne(AiJobEntity, { where: { id: jobId }, select: ["id", "status", "state"], lock });
      const row = await manager.findOne(AiDatasetSeedEntity, { where: { id, jobId }, lock });
      if (!row?.expiresAt || row.expiresAt > now || row.retiredAt) return;
      const pinned =
        job?.state.dataset?.id === id ||
        ["queued", "running"].includes(job?.status) ||
        (
          await manager.query(
            "SELECT 1 FROM ai_execution WHERE jobId=? UNION ALL " +
              "SELECT 1 FROM ai_testdata_manifest WHERE jobId=? UNION ALL " +
              "SELECT 1 FROM ai_observation WHERE jobId=? LIMIT 1",
            [jobId, jobId, jobId]
          )
        ).length;
      await manager.update(
        AiDatasetSeedEntity,
        id,
        pinned ? { expiresAt: new Date(+now + 86400000) } : { ciphertext: null, retiredAt: now, expiresAt: null }
      );
    });
  }
}

/** Bind a worker's draw proof to the actual stdin, without retaining that
 * stdin in its operation, program arguments, diagnostic or SQL summary. */
export async function verifyDrawInputs(
  manager: EntityManager,
  request: DrawRequest,
  checks: AiCheck[],
  partial = false
) {
  if (request.operation === "replay") {
    const { role, subtask, caseIndex, generatorDraw, repeat } = request.replay;
    const { caseValues } = await drawValues(manager, request);
    const { purpose, ordinal } = generatorDraw;
    const value = caseValues[caseCoordinate(purpose, subtask, caseIndex)][ordinal];
    const bytes = Buffer.from(caseStdin(subtask, caseIndex, value, ordinal));
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (
      (!partial && checks.length !== repeat) ||
      checks.some(
        c =>
          c.role !== role ||
          c.origin ||
          c.basis ||
          c.input !== digest ||
          c.size !== bytes.length ||
          c.args.length !== 2 ||
          c.args[0] !== String(subtask) ||
          c.args[1] !== String(caseIndex)
      )
    )
      throw new AiError("INVALID_SANDBOX_RESPONSE");
    return;
  }
  if (!checks.some(c => c.draw)) return;
  const { caseValues } = await drawValues(manager, request);
  const seen = new Set<string>();
  const reproduce = drawSampler();
  for (const [index, { draw, input, size, args, role }] of checks.entries()) {
    if (!draw) continue;
    const { purpose, ordinal, repeat } = draw;
    const [subtask, scenario] = args;
    const coordinate = caseCoordinate(purpose, Number(subtask), Number(scenario));
    const value = caseValues[coordinate]?.[ordinal];
    if (!value) throw new AiError("INVALID_SANDBOX_RESPONSE");
    const data = caseStdin(Number(subtask), Number(scenario), value, ordinal);
    const event = `${coordinate}:${ordinal}:${repeat}`;
    if (
      seen.has(event) ||
      (!repeat &&
        reproduce(role, Number(subtask), purpose, value) &&
        !checks[index + 1]?.draw?.repeat &&
        !(partial && index + 1 === checks.length)) ||
      Buffer.byteLength(data) !== size ||
      createHash("sha256").update(data).digest("hex") !== input
    )
      throw new AiError("INVALID_SANDBOX_RESPONSE");
    seen.add(event);
  }
}
