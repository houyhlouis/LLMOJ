// Loaded only by the disposable backend. Keep observations independent of product telemetry.
import fs from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { createRequire } from "node:module";
import { channel } from "node:diagnostics_channel";
import { executionCounts } from "../../dev/judge-sampler.mjs";
import { queueClock } from "../queue-clock.mjs";
import { draftPolicy, draftSetup } from "./fixtures/draft.mjs";

const uuid = v => typeof v === "string" && /^[a-f0-9-]{36}$/.test(v);

export function observeStorage(request, response, port, promotion, sizes = new Map()) {
  if (request.getHeader("host") !== "127.0.0.1:" + port || response.statusCode < 200 || response.statusCode >= 300)
    return null;
  const target = new URL(request.path, "http://127.0.0.1");
  const name = target.pathname.slice("/llmoj-dev-files/".length);
  const temporary = name.startsWith("temporary/ai-execution/");
  const manifest = uuid(name) && name.startsWith("a1f1");
  if (!target.pathname.startsWith("/llmoj-dev-files/") || (!temporary && !manifest)) return null;
  const size = Number(
    request.method === "PUT" ? request.getHeader("content-length") : response.headers["content-length"]
  );
  const bytes = Number.isSafeInteger(size) && size >= 0 ? size : null;
  if (request.method === "HEAD" && temporary && bytes != null) sizes.set(target.pathname, bytes);
  if (request.method === "GET") {
    const digestRead =
      manifest || (promotion && /\/files\//.test(name) && !/\/(?:\d+\.(?:in|out)|results-v1\.bundle)$/.test(name));
    return { leg: digestRead ? "readback" : "download", bytes };
  }
  if (request.method === "PUT") {
    const copied = request.getHeader("x-amz-copy-source");
    if (!copied) return { leg: "upload", bytes };
    const source = "/" + String(copied).replaceAll(/%2F/gi, "/").replace(/^\//, "").split("?")[0];
    return { leg: "copy", bytes: sizes.get(source) ?? null };
  }
  return null;
}

// Attribute SQL rows to the HTTP request that issued the query, even on a shared database socket.
export function statusMeter(record) {
  const scope = new AsyncLocalStorage();
  const reads = new WeakMap();
  return {
    request({ request, response }) {
      if (request.method !== "GET" || !/^\/api\/ai\/v2\/jobs\/[a-f0-9-]{36}(?:\?|$)/.test(request.url)) return;
      const poll = { statusPoll: true, selects: 0, bytes: 0 };
      scope.enterWith(poll);
      response.once("finish", () => {
        if (response.statusCode === 200) record({ ...poll, bytes: poll.selects ? poll.bytes : null });
      });
    },
    beforeQuery({ query, queryRunner }) {
      const poll = scope.getStore();
      if (poll && queryRunner && /^\s*SELECT\b/i.test(query)) reads.set(queryRunner, poll);
    },
    afterQuery({ queryRunner, rawResults }) {
      const poll = reads.get(queryRunner);
      if (!poll) return;
      reads.delete(queryRunner);
      poll.selects++;
      if (!Array.isArray(rawResults)) poll.bytes = null;
      else if (poll.bytes !== null) poll.bytes += Buffer.byteLength(JSON.stringify(rawResults));
    }
  };
}

export function subscriber(record, stop, sampleFile) {
  const solution = proof => {
    const event = { solutionAt: Date.now(), proof };
    if (sampleFile) {
      try {
        event.compilerCount = executionCounts(sampleFile).compilers;
      } catch {
        // A missing sampler leaves this milestone unmeasured.
        event.compilerCount = null;
      }
    }
    record(event);
  };
  const completed = new WeakMap();
  const pending = new WeakMap();
  const qualified = new WeakSet();
  function changed({ metadata, entity: row, queryRunner: runner }) {
    if (!row) return;
    const table = metadata.tableName;
    const pauseAt = phase => {
      if (runner.isTransactionActive) pending.set(runner, phase);
      else return stop(phase);
    };
    if (table === "ai_execution" && uuid(row.taskId)) {
      record({
        taskId: row.taskId,
        operation: ["qualify", "generate", "validate-reference", "replay"].includes(row.operation)
          ? row.operation
          : null
      });
    }
    if (table === "ai_execution" && row.result?.finished) {
      const files = row.result.files ?? [];
      const attemptId = row.result.result?.execution?.attemptId;
      record({
        completed: true,
        completedTaskId: completed.get(runner) ?? null,
        attemptId: uuid(attemptId) ? attemptId : null,
        uploadCount: row.result.storage?.upload?.requests ?? files.length,
        uploadBytes: row.result.storage?.upload?.bytes ?? files.reduce((total, f) => total + Number(f.size), 0)
      });
    }
    if (table === "ai_response_checkpoint" && row.lifecycle === "pending") return pauseAt("model");
    if (table === "ai_job") {
      // Earliest durable solution evidence. Package completion is a different event.
      if (
        row.step === "testdata.candidate-qualified" &&
        row.state?.workflow?.candidates?.some(c => c.role === "novel" && c.status === "qualified")
      )
        solution("qualified");
      const passed = row.state?.solutionResult;
      if (
        passed?.verdict === "passed" &&
        passed.samples > 0 &&
        (passed.assurance === "independent-small" || passed.assurance === "protocol")
      )
        solution("solution");
      if (["testdata.quality-differential", "testdata.generate"].includes(row.step)) return pauseAt("judge");
      if (row.step === "testdata.upload" && !row.state) return pauseAt("transfer");
      if (row.step === "testdata.upload" && row.state?.testdataManifestId) return pauseAt("sealed");
    }
    if (table === "ai_testdata_manifest" && row.state === "approved" && row.installed) return pauseAt("publication");
  }
  return {
    // AfterUpdate still references the mutable workflow. Another model call can
    // finish while the database is accepting the earlier, already bound string.
    beforeQuery({ query, parameters, queryRunner }) {
      if (queryRunner && /^UPDATE `ai_execution` SET .*?`result` = \?/i.test(query)) {
        const taskId = parameters.find(uuid);
        if (taskId) completed.set(queryRunner, taskId);
      }
      const fields = /^UPDATE `ai_job` SET (.+?) WHERE /i.exec(query)?.[1];
      if (!fields || !fields.includes("`projection` = ?") || fields.includes("`status` = ?")) return;
      const position = fields.indexOf("`state` = ?");
      if (position < 0) return;
      const index = fields.slice(0, position).split("?").length - 1;
      const state = parameters?.[index];
      record({ checkpoint: true, stateBytes: typeof state === "string" ? Buffer.byteLength(state) : null });
    },
    afterInsert(event) {
      const { metadata, entity: row, queryRunner } = event;
      if (metadata.tableName === "ai_verification_receipt" && row?.kind === "proof.qualification") {
        // Only acceptQualification produces this proof, after validating the
        // samples and excluding baseline and rejected targets. A worker reply
        // precedes that decision. The operation fence can still roll back.
        const proof = row.summary?.receipt;
        const cases = proof?.counters?.cases;
        if (
          row.outcome === "pass" &&
          row.summary?.kind === "proof" &&
          proof?.kind === "qualification" &&
          proof.outcome === "pass" &&
          proof.operationId === row.operationId &&
          proof.attemptId === row.attemptId &&
          Number.isSafeInteger(cases) &&
          cases > 0 &&
          proof.counters.passed === cases &&
          queryRunner?.isTransactionActive
        )
          qualified.add(queryRunner);
        return;
      }
      return changed(event);
    },
    afterUpdate: changed,
    afterTransactionRollback({ queryRunner }) {
      qualified.delete(queryRunner);
      pending.delete(queryRunner);
    },
    afterTransactionCommit({ queryRunner }) {
      if (queryRunner.isTransactionActive) return;
      if (qualified.delete(queryRunner)) solution("qualified");
      if (!pending.has(queryRunner)) return;
      const point = pending.get(queryRunner);
      pending.delete(queryRunner);
      return stop(point);
    }
  };
}

function install() {
  const dir = process.env.HOME;
  const config = process.env.LIBREOJ_CONFIG_FILE;
  if (
    !dir ||
    config !== path.join(dir, "benchmark-backend.yaml") ||
    fs.realpathSync(dir) !== dir ||
    fs.statSync(dir).uid !== process.getuid() ||
    process.getuid() === 0
  )
    throw new Error("Expected a private benchmark backend");
  const port = process.env.LLMOJ_AI_BENCHMARK_PORT;
  const interrupt = process.env.LLMOJ_AI_BENCHMARK_INTERRUPT;
  const marker = path.join(dir, "interrupted");
  const fd = fs.openSync(
    path.join(dir, "observations.ndjson"),
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
    0o600
  );
  const record = event => fs.writeSync(fd, JSON.stringify(event) + "\n");
  // Suspend the operation after the selected effect. The parent owns and restarts only this child.
  const stop = point => {
    if (interrupt !== point || fs.existsSync(marker)) return;
    fs.writeFileSync(marker, point, { flag: "wx", mode: 0o600 });
    return new Promise(() => {});
  };
  const sizes = new Map();
  channel("http.client.response.finish").subscribe(({ request, response }) => {
    const leg = observeStorage(request, response, port, process.env.LLMOJ_AI_REMOTE_PROMOTION === "1", sizes);
    if (leg) record(leg);
  });
  const require = createRequire(path.join(process.cwd(), "package.json"));
  const { DataSource } = require("typeorm");
  const meter = statusMeter(record);
  channel("http.server.request.start").subscribe(meter.request);
  const initialize = DataSource.prototype.initialize;
  DataSource.prototype.initialize = async function (...args) {
    const source = await initialize.apply(this, args);
    if (source.options.database === "llmoj_dev") {
      if (process.env.LLMOJ_AI_BENCHMARK_DRAFT === draftPolicy) source.subscribers.push(draftSetup());
      if (process.env.LLMOJ_AI_BENCHMARK_QUEUE === "1") source.subscribers.push(queueClock(record));
      source.subscribers.push(subscriber(record, stop, path.join(dir, "judge-output", "scheduler")), meter);
      record({ observer: 1 });
    }
    return source;
  };
}

if (process.env.LLMOJ_AI_BENCHMARK_PORT) install();
