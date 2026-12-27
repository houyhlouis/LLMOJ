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
  // A disposable run has one job. Workflow execution calls on that job are serial.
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
    if (event.completed && tasks.length && !tasks.at(-1).completed) Object.assign(tasks.at(-1), event);
  }
  return tasks;
}

export async function collect(stack, id, execution, offset) {
  const events = readObservations(stack.dir, offset);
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
          "SELECT id, taskId, fence, judgeClientId, judgeRuntimeId, startedAt, endedAt, outcome" +
            " FROM judge_job_attempt WHERE taskId IN (" +
            ids.map(() => "?").join(",") +
            ") ORDER BY id",
          ids
        );
    judgeOperations = ids.length ? remoteOperations(events, attempts) : null;
  }
  return {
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
