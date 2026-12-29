import { aiContractDigest } from "@libreoj/judge-protocol";
import { In, type DataSource } from "typeorm";

import { Authors } from "./author";
import { Checks } from "./checks";
import type { Author } from "./contract";
import { Development } from "./loop";
import { mandatoryWork, samplesOf, validateJob, type Settings } from "./policy";

import { milestone } from "../observability/trace";

import type { FileService } from "../../file/file.service";
import { transactionWithRetry } from "../../database/transaction-retry";
import type { AiArtifactPublisher, AiProblemSnapshot } from "../ai-artifact-publisher.service";
import type { AiConfigurationService } from "../ai-configuration.service";
import type { AiExecutionService } from "../ai-execution.service";
import type { AiJobCoordinator } from "../ai-job-coordinator.service";
import { openSession, type ModelServices, type ModelSession } from "../ai-model-session";
import { providerBindingHash } from "../ai-responses";
import { aiCancellationError, currentAiRuntime } from "../ai-runtime";
import { AiError } from "../ai.types";
import { AiVerificationReceiptEntity } from "../ai-verification-receipt.entity";
import { AiJobEntity } from "../ai.entity";
import { artifactRows } from "../artifact/artifact-store";
import { jobAccount } from "../graph/accounting";
import { workspaceQuota } from "../graph/admission";
import { NodeRunner, type Use } from "../graph/runner";
import { EMPTY_HEAD, identity, lockRun } from "../operation/job-lock";
import { AiOperationEntity, AiSessionEntity } from "../operation/operation.entity";
import { readProof } from "../operation/receipts";
import { compoundAvailable } from "../tools/execution";
import { ref, type Ref } from "../v2/contracts";
import { check } from "../v2/schema";

interface Dependencies {
  db: DataSource;
  files: FileService;
  configuration: AiConfigurationService;
  coordinator: AiJobCoordinator;
  execution: AiExecutionService;
  publisher: AiArtifactPublisher;
}

type Report = Awaited<ReturnType<Development["run"]>>;

async function seal(runner: NodeRunner, report: Report, signal: AbortSignal) {
  const { task } = runner.job.input;
  const refs = new Map<string, Use>();
  const add = (file: Ref, purpose: Use["purpose"], operationId?: string) => {
    if (file) refs.set(file.id, { input: { ref: file, operationId }, purpose });
  };
  add(task.source, "source");
  add(task.settings, "settings");
  add(report.candidate, "source");
  for (const file of report.files) add(file.ref, "source");
  for (const proposal of report.proposals) add(proposal, "plan");
  if (report.outcome.verdict !== "passed") add(report.outcome.failure, "evidence");
  for (const evidence of report.checks) add(evidence.report, "evidence", evidence.receipt.operationId);
  const promote = !!report.accepted && report.repairs.length > 0;
  const head =
    report.outcome.verdict === "review"
      ? (await runner.workspace.snapshot(runner.run, "verifier")).digest
      : report.head;
  const sealed = { ...report, head };
  const bytes = Buffer.from(JSON.stringify(sealed));
  const value = await runner.execute(
    {
      name: "solution.result",
      kind: "seal",
      role: "manifest",
      head,
      basis: aiContractDigest([task, sealed]),
      parents: [...refs.values()]
    },
    async () => {
      signal.throwIfAborted();
      return { bytes };
    },
    promote
      ? async lease => {
          const snapshot = await runner.workspace.snapshot(lease, "verifier");
          if (snapshot.digest !== head) throw new AiError("WORKSPACE_CONFLICT");
          const entries = snapshot.entries
            .map(item => report.files.find(f => f.name === item.name) ?? item)
            .map(item => ({ name: item.name, ref: item.ref }));
          check(report.files.every(f => entries.some(e => e.name === f.name && e.ref.id === f.ref.id)));
          await runner.authorize();
          signal.throwIfAborted();
          return await runner.workspace.prepare(lease, head, entries);
        }
      : undefined
  );
  check(bytes.equals(value.bytes));
  return { report: sealed, ref: value.ref };
}

async function restoreSeal(runner: NodeRunner) {
  const { db, run, job } = runner;
  const op = await db.manager.findOneBy(AiOperationEntity, { ...identity(run), kind: "seal", status: "completed" });
  if (!op) return null;
  const manifest = await runner.artifacts.get(run, op.outputArtifactId, op.id);
  check(manifest.role === "manifest" && manifest.visibility === "holdout" && manifest.origin === "verifier");
  const { bytes } = await runner.artifacts.read(run, manifest.ref, "verifier");
  const report: Report = JSON.parse(bytes.toString());
  const basis = aiContractDigest([job.input.task, report]);
  check(
    op.budget.node === "solution.result" &&
      op.policyHash === aiContractDigest([1, "seal", "hybrid", basis]) &&
      op.workspaceHead === report.head &&
      report.goal === job.action
  );
  return { report, ref: manifest.ref };
}

async function account(runner: NodeRunner, startedAt: number) {
  const { manager } = runner.db;
  const rows = await manager.findBy(AiOperationEntity, identity(runner.run));
  const judges = rows.filter(row => row.kind === "judge");
  const total = (key: "cpuMs" | "cases" | "bytes" | "comparisons" | "launches") =>
    judges.every(row => row.budget.development?.settled)
      ? judges.reduce((n, row) => n + row.budget.development.settled.usage[key], 0)
      : null;
  return {
    ...(await jobAccount(manager, runner.run)),
    wallMs: Date.now() - startedAt,
    turns: rows.filter(row => row.kind === "model" && row.status === "completed").length,
    sessions: await manager.countBy(AiSessionEntity, identity(runner.run)),
    calls: rows.filter(row => row.status === "completed" && /^(tool|repair)\./.test(row.budget.node)).length,
    tools: rows.filter(row => ["tool", "judge", "verify"].includes(row.kind)).length,
    execution: {
      assignments: judges.length,
      cpuMs: total("cpuMs"),
      cases: total("cases"),
      bytes: total("bytes"),
      comparisons: total("comparisons"),
      launches: total("launches")
    }
  };
}

async function install(
  deps: Dependencies,
  runner: NodeRunner,
  snapshot: AiProblemSnapshot,
  result: Report,
  handle: Ref,
  startedAt: number,
  signal: AbortSignal
) {
  const { db, publisher, coordinator } = deps;
  const { job } = runner;
  const spent = await account(runner, startedAt);
  await transactionWithRetry(db, undefined, async (manager, afterCommit) => {
    const { user } = await publisher.lockProblemCommit(job, snapshot, manager);
    await coordinator.assertEvidenceRead(user, manager);
    if ((await coordinator.policy(manager)).paused) throw new AiError("AI_PAUSED");
    const locked = await lockRun(manager, runner.run);
    const row = await manager.findOneByOrFail(AiJobEntity, { id: job.id });
    if (row.state.solutionResult) {
      check(row.state.solutionResult.ref.id === handle.id);
      return;
    }
    const required = [handle, ...result.checks.map(r => r.report), ...(result.candidate ? [result.candidate] : [])];
    const [manifest] = await artifactRows(manager, runner.run, required);
    const sealed = await manager.findOneBy(AiOperationEntity, {
      ...identity(runner.run),
      id: manifest.operationId,
      outputArtifactId: handle.id,
      kind: "seal",
      status: "completed"
    });
    check(!!sealed && manifest.role === "manifest" && manifest.origin === "verifier");
    if (result.checks.length) {
      const stored = await manager.findBy(AiVerificationReceiptEntity, {
        jobId: job.id,
        operationId: In(result.checks.map(r => r.receipt.operationId))
      });
      const byId = new Map(stored.map(r => [r.operationId, r]));
      for (const item of result.checks) {
        const proof = byId.get(item.receipt.operationId);
        if (
          !proof ||
          (proof.expiresAt && proof.expiresAt.getTime() <= Date.now()) ||
          aiContractDigest(readProof(proof)) !== aiContractDigest(item.receipt)
        )
          throw new AiError("OPERATION_DEPENDENCY_CONFLICT");
      }
    }
    if (result.accepted && result.repairs.length) {
      if (!locked.head) throw new AiError("WORKSPACE_CONFLICT");
      const [workspace] = await artifactRows(manager, runner.run, [locked.head]);
      if (
        workspace.operationId !== sealed.id ||
        !result.files.every(source =>
          workspace.parentIds.refs.some(item => item.id === source.ref.id && item.digest === source.ref.digest)
        )
      )
        throw new AiError("WORKSPACE_CONFLICT");
    } else if ((locked.head?.digest ?? EMPTY_HEAD) !== sealed.workspaceHead) throw new AiError("WORKSPACE_CONFLICT");
    signal.throwIfAborted();
    const state = {
      ...row.state,
      account: spent,
      solutionResult: {
        version: 1,
        ref: handle,
        workspace: locked.head?.digest ?? EMPTY_HEAD,
        verdict: result.outcome.verdict,
        checks: result.checks.length,
        repairs: result.repairs.length,
        compiled: result.checks.some(
          c => c.kind === "compile" && c.receipt.outcome === "pass" && c.subject.id === result.candidate?.id
        ),
        samples: result.samples,
        compared: result.differential?.compared ?? 0,
        assurance: result.assurance
      }
    };
    await coordinator.saveInTransaction(manager, job, { state });
    afterCommit(() => {
      job.state = state;
    });
  });
}

/** Restore from committed operations in dependency order. The final pointer is the sole accepted result. */
export async function runSolution(job: AiJobEntity, deps: Dependencies) {
  const { db, files, configuration, coordinator, execution, publisher } = deps;
  const { task } = job.input;
  const runtime = currentAiRuntime();
  check(runtime && runtime.jobId === job.id && runtime.ownerId === job.ownerId && !!task && !!job.runToken);
  const base = runtime.signal ?? new AbortController().signal;
  const authorize = async () => {
    base.throwIfAborted();
    const user = await coordinator.assertJob(job);
    await coordinator.assertEvidenceRead(user);
    if ((await coordinator.policy()).paused) throw new AiError("AI_PAUSED");
  };
  await authorize();
  const quota = Math.min(workspaceQuota(), task.budget.storedBytes);
  const runner = new NodeRunner(db, files, job, quota, authorize);
  const scope = runner.run;
  const read = async (handle: Ref, role: string) => {
    const { bytes, info } = await runner.artifacts.read(scope, handle, "verifier");
    check(info.role === role && info.visibility === "holdout" && info.origin === "snapshot");
    return JSON.parse(bytes.toString());
  };
  const snapshot: AiProblemSnapshot = await read(task.source, "statement");
  const settings: Settings = await read(task.settings, "settings");
  const goal = validateJob(job, snapshot, settings);
  const { startedAt } = settings.models[0].policy;
  const deadline = startedAt + task.budget.wallMs;
  job.state.graphDeadline = new Date(deadline).toISOString();
  job.state.wholeProgram = !!job.input.features.wholeProgram;
  const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
  const signal = AbortSignal.any([base, timeout]);
  const ready = async () => {
    await authorize();
    if (Date.now() >= deadline) throw new AiError("AI_BUDGET_EXCEEDED");
    await publisher.assertSnapshot(job, snapshot);
    signal.throwIfAborted();
  };
  const services: ModelServices = {
    job,
    db,
    files,
    execution,
    reading: settings.reading,
    mandatory: {
      ...mandatoryWork(snapshot.samples.length, settings),
      // Required runs are sequential. Protect a full job wall-time of CPU and respect a tightened site quota.
      cpuMs: task.budget.wallMs,
      quota
    },
    authorize: ready,
    beforeGeneration: async () => {
      if (execution.mode(job.id) !== task.policy.execution || !(await compoundAvailable({ job, execution })))
        throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    },
    operations: runner.operations,
    artifacts: runner.artifacts,
    workspace: runner.workspace
  };
  const progress = async (step: string, count?: { completed: number; total: number }) => {
    base.throwIfAborted();
    await coordinator.progress(job, step, job.progress, count);
    base.throwIfAborted();
  };
  const sessions = new Map<Author, ModelSession>();
  const authors = new Authors(async role => {
    await ready();
    const selection = settings.models.find(m => m.role === role);
    check(!!selection);
    const { model, policy: live } = await configuration.selectModel(job.ownerId, goal, role);
    if (live.binding !== selection.policy.binding) throw new AiError("RESPONSE_PROVIDER_BINDING_CHANGED");
    let session = sessions.get(role);
    if (!session) {
      session = await openSession(services, selection.policy, providerBindingHash(model), model.model, 1);
      sessions.set(role, session);
    }
    return {
      session,
      model,
      step: {
        policy: selection.policy,
        outputLimit: selection.outputLimit,
        signal,
        encryptionKey: await configuration.loadKey(),
        contextLimit: settings.context
      }
    };
  }, progress);
  const checks = new Checks(services, runner, snapshot, progress);
  const loop = new Development(
    {
      goal,
      reading: settings.reading,
      samples: samplesOf(snapshot),
      existing: settings.existing,
      independent: settings.independent,
      cases: settings.cases,
      profile: task.policy.profiles,
      repairs: task.budget.repairs,
      equivalent: task.budget.repeatedFailures
    },
    {
      author: role => authors.run(role),
      repair: fault => authors.run(fault.source.author as Author, fault),
      test: (head, plan) => checks.test(head, plan),
      active: ready
    }
  );
  try {
    if (!job.state.solutionResult) {
      let saved = await restoreSeal(runner);
      if (!saved) {
        await ready();
        if (settings.parallel) await authors.startPair(runner.run, signal);
        const result = await loop.run();
        if (result.outcome.verdict === "passed" && result.samples > 0 && result.assurance === "independent-small") {
          milestone("sampleTested");
          milestone("independentlyVerified");
        }
        await progress("seal");
        saved = await seal(runner, result, signal);
      }
      await install(deps, runner, snapshot, saved.report, saved.ref, startedAt, base);
    }
    const summary = job.state.solutionResult;
    const stored = await runner.artifacts.read(scope, ref.parse(summary.ref), "verifier");
    check(
      stored.info.role === "manifest" &&
        stored.info.origin === "verifier" &&
        JSON.parse(stored.bytes.toString()).outcome.verdict === summary.verdict
    );
    // The terminal lifecycle transaction closes all sessions and expires their continuations.
    await authorize();
    // The independent execution sweep retries orphaned objects and expired runs.
    if (execution.mode(job.id) === task.policy.execution) await execution.acknowledge(job.id).catch(() => undefined);
    if (summary.verdict === "review") throw new AiError("AI_REVIEW_REQUIRED");
    await progress("sealed");
  } catch (error) {
    if (base.aborted) throw aiCancellationError(base);
    if (timeout.aborted && !base.aborted && !job.state.solutionResult) throw new AiError("AI_BUDGET_EXCEEDED");
    if (error instanceof AiError) throw new AiError(error.code);
    throw new AiError("AI_DEVELOPMENT_FAILED");
  }
}
