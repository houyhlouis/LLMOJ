import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const observationFile = dir => path.join(dir, "observations.ndjson");
const uuid = value => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);
const json = value => (typeof value === "string" ? JSON.parse(value) : value);

export function observationStart(dir) {
  return fs.statSync(observationFile(dir), { throwIfNoEntry: false })?.size || 0;
}

export function readObservations(dir, offset) {
  if (!observationStart(dir)) return [];
  const records = fs.readFileSync(observationFile(dir)).subarray(offset).toString("utf8").trim();
  return records ? records.split("\n").map(line => JSON.parse(line)) : [];
}

export function storageTotals(events) {
  if (!events.some(e => e.leg)) return null;
  const backend = {};
  for (const [leg, plural] of [
    ["upload", "uploads"],
    ["download", "downloads"],
    ["copy", "copies"],
    ["readback", "readbacks"]
  ]) {
    const rows = events.filter(e => e.leg === leg);
    backend[plural] = rows.length;
    backend[leg + "Bytes"] = rows.every(item => Number.isSafeInteger(item.bytes))
      ? rows.reduce((total, item) => total + item.bytes, 0)
      : null;
  }
  const completed = events.filter(e => e.completed);
  const judge = {
    uploads: completed.reduce((sum, row) => sum + row.uploadCount, 0),
    uploadBytes: completed.reduce((sum, row) => sum + row.uploadBytes, 0)
  };
  return {
    ...backend,
    uploads: backend.uploads + judge.uploads,
    uploadBytes:
      backend.uploadBytes == null || !Number.isSafeInteger(judge.uploadBytes)
        ? null
        : backend.uploadBytes + judge.uploadBytes,
    backend,
    judge,
    coverage: "backend HTTP responses and acknowledged judge files"
  };
}

export function remoteOperations(events, attempts) {
  // A task may finish after any number of younger siblings.
  const tasks = [];
  for (const event of events) {
    if (event.taskId) {
      const task = attempts
        .filter(a => a.taskId === event.taskId)
        .map(row => ({
          ...row,
          leaseId: createHash("sha256")
            .update("judge-lease/" + row.taskId + "/" + row.fence)
            .digest("hex")
        }));
      const { taskId, operation } = event;
      const leaseTask = createHash("sha256")
        .update("judge-task/" + taskId)
        .digest("hex");
      tasks.push({ taskId, operation, leaseTask, attempts: task, state: task.at(-1)?.outcome ?? null });
    }
    if (event.completed) {
      const pending = tasks.filter(t => !t.completed);
      const match = event.completedTaskId
        ? pending.find(t => t.taskId === event.completedTaskId)
        : pending.length === 1
          ? pending[0]
          : null;
      if (match) Object.assign(match, event);
    }
  }
  return tasks;
}

export function leaseWait(attempts) {
  const prior = new Map();
  return attempts.map(row => {
    const start = prior.has(row.taskId) ? prior.get(row.taskId) : row.queuedAt;
    const ms = start && row.startedAt ? +new Date(row.startedAt) - new Date(start) : null;
    prior.set(row.taskId, row.endedAt);
    return { ...row, queueMs: Number.isFinite(ms) && ms >= 0 ? ms : null };
  });
}

export async function collect(stack, id, execution, offset) {
  const events = readObservations(stack.dir, offset);
  const solution = events.find(e => Number.isFinite(e.solutionAt));
  const stateWrites = events.filter(e => e.checkpoint);
  const [job] = await stack.query(
    "SELECT attempt, JSON_EXTRACT(state, '$.measuredWork.attempts') AS ids FROM ai_job WHERE id=?",
    [id]
  );
  const [active] = await stack.query(
    "SELECT COUNT(*) AS installs FROM ai_testdata_manifest WHERE jobId=? AND state='approved'",
    [id]
  );
  const [files] = await stack.query(
    "SELECT COUNT(*) AS total, SUM(f.size) AS bytes, " +
      "SUM(IF(f.filename LIKE '%.in', f.size, 0)) AS inputBytes, SUM(IF(f.filename LIKE '%.out', f.size, 0)) AS outputBytes" +
      " FROM ai_manifest_file f JOIN ai_testdata_manifest m ON f.manifestId=m.id" +
      " WHERE m.jobId=? AND m.installed=1 AND f.filename REGEXP '^ai-managed-[a-f0-9-]{36}-[0-9]+[.](in|out)$'",
    [id]
  );
  const [usage] = await stack.query(
    "SELECT COUNT(*) AS requests, SUM(operation='generate') AS posts, SUM(operation='responses.poll') AS polls," +
      " SUM(target='search' AND operation IN ('search', 'tools/call')) AS searches," +
      " SUM(success=0) AS failures FROM ai_usage WHERE jobId=?",
    [id]
  );
  let judgeOperations;
  if (execution === "local") {
    const ids = json(job?.ids);
    judgeOperations = Array.isArray(ids)
      ? ids.filter(uuid).map(attemptId => ({
          attemptId,
          attempts: [{ id: attemptId }]
        }))
      : null;
  } else {
    const ids = events.filter(e => e.taskId).map(e => e.taskId);
    const attempts = !ids.length
      ? []
      : await stack.query(
          "SELECT a.id, a.taskId, a.fence, a.judgeClientId, a.judgeRuntimeId, a.startedAt, a.endedAt, a.outcome, j.createdAt AS queuedAt" +
            " FROM judge_job_attempt a LEFT JOIN judge_job j ON j.taskId=a.taskId WHERE a.taskId IN (" +
            ids.map(() => "?").join(",") +
            ") ORDER BY a.id",
          ids
        );
    judgeOperations = ids.length ? remoteOperations(events, leaseWait(attempts)) : null;
  }
  return {
    solutionAt: solution?.solutionAt ?? null,
    solutionCompilerCount: solution?.compilerCount ?? null,
    attempts: Number(job.attempt),
    activations: Number(active.installs),
    corpus: !Number(files.total)
      ? null
      : {
          retained: "private stack object store",
          files: Number(files.total),
          bytes: Number(files.bytes),
          inputBytes: Number(files.inputBytes),
          outputBytes: Number(files.outputBytes)
        },
    usageRows: Object.fromEntries(
      Object.entries(usage).map(([key, value]) => [key, value == null ? null : Number(value)])
    ),
    storage: storageTotals(events),
    statusPolls: events.filter(e => e.statusPoll).map(e => e.bytes),
    judgeOperations,
    observedCheckpoints: !stateWrites.length
      ? null
      : {
          count: stateWrites.length,
          stateBytes: stateWrites.every(row => Number.isSafeInteger(row.stateBytes))
            ? stateWrites.reduce((sum, row) => sum + row.stateBytes, 0)
            : null
        }
  };
}

// Extract numeric counters only. Keep all source, sample and private input
// material in the disposable database, including on a failed measurement.
export async function receiptTotals(stack, id) {
  const [schema] = await stack.query(
    "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='ai_verification_receipt'"
  );
  if (!Number(schema.n)) return null;
  const rows = await stack.query(
    "SELECT kind, JSON_EXTRACT(summary,'$.counts') AS legs, JSON_EXTRACT(summary,'$.counters') AS work FROM ai_verification_receipt WHERE jobId=? AND kind IN ('operation','storage')",
    [id]
  );
  const storage = Object.fromEntries(
    ["upload", "download", "copy", "readback"].map(leg => [leg, { requests: 0, bytes: 0 }])
  );
  const work = {
    freshBuilds: 0,
    compilerSteps: 0,
    programLaunches: 0,
    isolatedComparisons: 0,
    comparisons: 0,
    generatedWitnesses: 0,
    reproductions: 0
  };
  const add = (total, counts) => {
    for (const k of Object.keys(total)) {
      const n = counts?.[k] ?? 0;
      if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(total[k] + n))
        throw new Error("BAD_RECEIPT_COUNT");
      total[k] += n;
    }
  };
  let operations = 0;
  for (const row of rows) {
    if (row.kind === "storage") {
      const counts = json(row.legs);
      for (const leg of Object.keys(storage)) add(storage[leg], counts[leg]);
    } else {
      operations++;
      add(work, json(row.work));
    }
  }
  return { operations, work, storage };
}
