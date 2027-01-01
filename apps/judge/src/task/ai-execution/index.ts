import fs from "fs";
import path from "path";

import { AI_INPUT_BYTES, parseAiExecutionRecord, parseAiReceiptCounts } from "@libreoj/judge-protocol";

import winston from "winston";
import type { AiExecutionProgress, AiRunFailure } from "@libreoj/judge-protocol";

import { Task } from "..";

import { uploadResults } from "../../aiBundle";
import { withTransfers, transfers as storage } from "../../aiStorage";
import { traceInvocation, judgeTelemetry, timed } from "../../aiTelemetry";
import config from "../../config";
import rpc from "../../rpc";
import { CanceledError } from "../../error";
import { ensureFiles, getFile, hashFileAtPath } from "../../file";
import { Request, runGeneration, validate } from "../../aiRunner";
import { runnerDiagnostic } from "../../aiFailure";
import { download, safelyJoinPath, uploadWithForm } from "../../utils";

export interface AiExecutionExtraInfo {
  // As the local AI runner gets it
  request: Request;
  resultBundle?: 1;
  // The stored files the request's sample files are, by name
  sampleFiles?: { name: string; uuid: string }[];
  // Each replay file's task-signed download URL, expected size and content hash
  transfers?: { name: string; url: string; size: number; sha256: string }[];
}

// What a generation writes, as the AI runner names its files: the test data (1.in, 1.out, …) and the sources it
// checked (make.cpp, std.cpp, …). Not its own result.json.
const isGeneratedFile = (name: unknown) =>
  typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name) && name !== "result.json";
const UPLOAD_CONCURRENCY = 2;
const MAX_TRANSFER = 16 * 1024 * 1024;

/**
 * Uploads a failed run's evidence (see aiEvidence.ts) to where the server says, before the failure is reported and
 * the workspace removed. The failure is reported without its evidence when that can't be done.
 */
async function uploadEvidence(
  task: Task<AiExecutionExtraInfo, AiExecutionProgress>,
  failure: AiRunFailure,
  directory: string
) {
  const artifacts = failure.observations.flatMap(observation => observation.artifacts);
  if (!artifacts.length) return failure;
  try {
    rpc.ensureNotCanceled(task.taskId);
    const targets = await rpc.requestUploads({
      taskId: task.taskId,
      files: artifacts.map(({ name, size }) => ({ name, size })),
      evidence: true
    });
    if (
      !Array.isArray(targets) ||
      targets.length !== artifacts.length ||
      targets.some((target, i) => target?.name !== artifacts[i].name)
    )
      throw new Error("The server refused to take the evidence");
    for (const target of targets) {
      rpc.ensureNotCanceled(task.taskId);
      // eslint-disable-next-line no-await-in-loop -- One at a time; at most 64 MiB together
      const data = await fs.promises.readFile(path.join(directory, target.name), {
        // eslint-disable-next-line no-bitwise
        flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
      });
      // eslint-disable-next-line no-await-in-loop -- One at a time
      await timed("upload", () => uploadWithForm(target, data, `evidence ${target.name}`), data.length);
    }
    return failure;
  } catch (error) {
    if (error instanceof CanceledError) throw error;
    const reason = "The evidence couldn't be uploaded";
    winston.warn(`AI execution task ${task.taskId}: ${reason}`);
    return {
      ...failure,
      observations: failure.observations.map(observation => ({
        ...observation,
        artifacts: [],
        ...(observation.artifacts.length ? { evidenceError: reason } : {})
      }))
    };
  }
}

/**
 * Runs an AI job's programs like the local AI runner does, in this judge's sandbox and execution slots, and uploads
 * the files they generated to where the server says. The server then checks and publishes them.
 */
export default async function onAiExecution(task: Task<AiExecutionExtraInfo, AiExecutionProgress>) {
  return await withTransfers(() => traceInvocation(() => executeTask(task)));
}

async function executeTask(task: Task<AiExecutionExtraInfo, AiExecutionProgress>) {
  let work: string;
  let evidence: string;
  let complete: Record<string, unknown> = null;
  try {
    const { request, sampleFiles = [] } = task.extraInfo;
    validate(request);
    if (request.operation === "cleanup") throw new Error("Unsupported AI runner operation");
    // A reconnect can reassign this task while the interrupted handler is still unwinding.
    // Each invocation cleans up only its own files, even when both have the same task ID.
    const root = safelyJoinPath(config.dataStore, "ai-work");
    await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
    work = await fs.promises.mkdtemp(safelyJoinPath(root, `${task.taskId}-`));
    const samples = path.join(work, "samples");
    const output = path.join(work, "output");
    evidence = path.join(work, "evidence");
    await fs.promises.mkdir(samples, { recursive: true, mode: 0o700 });
    await fs.promises.mkdir(output, { mode: 0o700 });

    // The sample files, from the stored files they are (checked against their content hashes)
    const stored = new Map(sampleFiles.map(file => [file.name, file.uuid]));
    const names = [...new Set((request.sampleFiles || []).flatMap(sample => [sample.inputFile, sample.outputFile]))];
    if (names.some(name => !stored.has(name))) throw new Error("A sample file of the request wasn't sent");
    const hashes = { ...task.fileHashes };
    if (request.sampleSnapshot) {
      for (const name of names) {
        const uuid = stored.get(name);
        const expected = request.sampleSnapshot.hashes[name];
        if (!expected || (hashes[uuid] && hashes[uuid] !== expected)) throw new Error("Sample digest mismatch");
        hashes[uuid] = expected;
      }
    }
    const resolveSampleFiles = async () => {
      rpc.ensureNotCanceled(task.taskId);
      await ensureFiles(
        names.map(name => stored.get(name)),
        request.sampleSnapshot ? hashes : task.fileHashes
      );
      if (storage().download.requests)
        task.reportProgressRaw({ finished: false, telemetry: judgeTelemetry(), storage: structuredClone(storage()) });
      return new Map(names.map(name => [name, getFile(stored.get(name))]));
    };
    if (!request.sampleSnapshot) {
      const sources = await resolveSampleFiles();
      for (const [name, file] of sources) {
        rpc.ensureNotCanceled(task.taskId);
        // eslint-disable-next-line no-await-in-loop -- One at a time
        await fs.promises.copyFile(file, path.join(samples, name));
      }
    }

    // A replay's kept files, each checked against its size and SHA-256
    const transfers = task.extraInfo.transfers || [];
    const kept = request.operation === "replay" ? Object.values(request.replay.files) : [];
    if (kept.length !== transfers.length || kept.some(name => !transfers.some(transfer => transfer?.name === name)))
      throw new Error("The replay's kept files weren't sent");
    for (const transfer of transfers) {
      if (
        !kept.includes(transfer.name) ||
        !Number.isSafeInteger(transfer.size) ||
        transfer.size < 0 ||
        transfer.size > (transfer.name === request.replay.files.input ? AI_INPUT_BYTES : MAX_TRANSFER) ||
        typeof transfer.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(transfer.sha256) ||
        typeof transfer.url !== "string"
      )
        throw new Error("Invalid kept file");
      rpc.ensureNotCanceled(task.taskId);
      const target = path.join(samples, transfer.name);
      // eslint-disable-next-line no-await-in-loop -- One at a time
      await timed("download", () => download(transfer.url, target, `kept file ${transfer.name}`), transfer.size);
      // eslint-disable-next-line no-await-in-loop -- One at a time
      const stat = await fs.promises.lstat(target);
      // eslint-disable-next-line no-await-in-loop -- One at a time
      if (!stat.isFile() || stat.size !== transfer.size || (await hashFileAtPath(target)) !== transfer.sha256)
        throw new Error(`The kept file ${transfer.name} isn't what the server recorded`);
    }

    if (transfers.length && storage().download.requests)
      task.reportProgressRaw({ finished: false, telemetry: judgeTelemetry(), storage: structuredClone(storage()) });
    await runGeneration(
      request,
      event => {
        if (event.type === "complete") complete = event;
        else if (event.type === "progress")
          task.reportProgressRaw({
            finished: false,
            phase: String(event.phase),
            ...(parseAiReceiptCounts(event.receipts) ? { receipts: parseAiReceiptCounts(event.receipts) } : {}),
            completed: Number(event.completed) || 0,
            total: Number(event.total) || 0
          });
      },
      // The task's cancellation stops the program running at that moment (review Part III, H09)
      { isCanceled: () => rpc.isCanceled(task.taskId), onCancel: callback => rpc.onCancel(task.taskId, callback) },
      {
        sampleDirectory: samples,
        ...(request.sampleSnapshot ? { resolveSampleFiles, snapshotRoot: config.dataStore } : {}),
        outputRoot: output,
        evidenceDirectory: evidence,
        attemptId: task.taskId
      },
      task.taskId
    );
    if (!complete) throw new Error("The AI runner finished without a result");
    // The result as the local runner sends it, without its local directory and file names
    const result: Record<string, unknown> = { ...complete };
    const directory = String(result.directory);
    const generated = Array.isArray(result.files) ? (result.files as unknown[]) : [];
    delete result.telemetry;
    delete result.type;
    delete result.directory;
    delete result.files;

    if (generated.length && task.extraInfo.resultBundle === 1) {
      if (!generated.every(isGeneratedFile)) throw new Error("Unexpected generated file");
      const attemptId = parseAiExecutionRecord(result.execution)?.attemptId;
      if (!attemptId || !request.operationKey) throw new Error("Invalid assignment");
      const packed = await uploadResults(
        { taskId: task.taskId, jobId: request.jobId, operationKey: request.operationKey, attemptId },
        directory,
        generated as string[],
        async files => {
          rpc.ensureNotCanceled(task.taskId);
          const targets = await rpc.requestUploads({ taskId: task.taskId, files });
          if (
            !Array.isArray(targets) ||
            targets.length !== files.length ||
            targets.some((target, i) => target?.name !== files[i].name)
          )
            throw new Error("The server refused to take the generated files");
          const byName = new Map(targets.map(target => [target.name, target]));
          return async (data, name) => {
            rpc.ensureNotCanceled(task.taskId);
            await timed("upload", () => uploadWithForm(byName.get(name), data, "generated result"), data.length);
            if (storage().upload.requests % 32 === 0 && storage().upload.requests)
              task.reportProgressRaw({
                finished: false,
                telemetry: judgeTelemetry(),
                storage: structuredClone(storage())
              });
          };
        },
        () => rpc.ensureNotCanceled(task.taskId)
      );
      rpc.ensureNotCanceled(task.taskId);
      if (storage().upload.requests)
        task.reportProgressRaw({ finished: false, telemetry: judgeTelemetry(), storage: structuredClone(storage()) });
      task.reportProgressRaw({
        finished: true,
        status: "Complete",
        telemetry: judgeTelemetry(),
        storage: storage(),
        result,
        ...packed
      });
      return;
    }
    const files: AiExecutionProgress["files"] = [];
    for (const name of generated) {
      if (!isGeneratedFile(name)) throw new Error("Unexpected generated file");
      const filename = path.join(directory, name as string);
      // eslint-disable-next-line no-await-in-loop -- One at a time
      const stat = await fs.promises.lstat(filename);
      if (!stat.isFile()) throw new Error("Unexpected generated file");
      // eslint-disable-next-line no-await-in-loop -- One at a time
      files.push({ name: name as string, size: stat.size, sha256: await hashFileAtPath(filename) });
    }
    if (files.length) {
      rpc.ensureNotCanceled(task.taskId);
      const targets = await rpc.requestUploads({
        taskId: task.taskId,
        files: files.map(({ name, size }) => ({ name, size }))
      });
      if (
        !Array.isArray(targets) ||
        targets.length !== files.length ||
        targets.some((t, i) => t?.name !== files[i].name)
      )
        throw new Error("The server refused to take the generated files");
      const pending = [...targets];
      await Promise.all(
        Array.from({ length: UPLOAD_CONCURRENCY }, async () => {
          for (let target = pending.shift(); target; target = pending.shift()) {
            rpc.ensureNotCanceled(task.taskId);
            // eslint-disable-next-line no-await-in-loop -- Bounded by UPLOAD_CONCURRENCY
            const data = await fs.promises.readFile(path.join(directory, target.name));
            // eslint-disable-next-line no-await-in-loop -- Bounded by UPLOAD_CONCURRENCY
            await timed("upload", () => uploadWithForm(target, data, `generated file ${target.name}`), data.length);
          }
        })
      );
    }
    rpc.ensureNotCanceled(task.taskId);
    task.reportProgressRaw({
      finished: true,
      telemetry: judgeTelemetry(),
      storage: storage(),
      status: "Complete",
      result,
      files
    });
  } catch (error) {
    if (error instanceof CanceledError || rpc.isCanceled(task.taskId)) throw new CanceledError();
    // Only static transport refusal messages can leave the evidence channel.
    const message = [
      "Unsupported AI runner operation",
      "A sample file of the request wasn't sent",
      "Invalid job UUID",
      "Sample digest mismatch",
      "The replay's kept files weren't sent",
      "Invalid kept file",
      "The kept file replay.input isn't what the server recorded",
      "Unexpected generated file",
      "The server refused to take the generated files"
    ].includes(error?.message)
      ? error.message
      : "AI execution failed";
    const reason = message === "AI execution failed" ? runnerDiagnostic(error) : message;
    winston.error(`AI execution task ${task.taskId} failed: ${reason}`);
    const failure: AiRunFailure = error?.failure ? await uploadEvidence(task, error.failure, evidence) : null;
    // A transfer can also fail after the runner has finished its programs.
    const partialExecution = parseAiExecutionRecord(error?.partialExecution || complete?.execution);
    task.reportProgressRaw({
      finished: true,
      status: "Failed",
      storage: storage(),
      ...(partialExecution?.builds && { partialExecution }),
      telemetry: judgeTelemetry(),
      message,
      candidateFailure: task.extraInfo?.request?.operation === "validate-reference" && error?.candidateFailure === true,
      ...(failure ? { failure } : {})
    });
  } finally {
    if (work) await fs.promises.rm(work, { recursive: true, force: true });
  }
}
