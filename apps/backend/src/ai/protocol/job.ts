/* eslint-disable no-await-in-loop -- The next probe or edit depends on the preceding verdict. */
import { AsyncLocalStorage } from "async_hooks";

import { aiContractDigest, parseAiCorpus, type ProtocolHelper } from "@libreoj/judge-protocol";

import { resolveExtracted, malformedPlan } from "./defaults";
import { author, type Draft } from "./author";
import { ProtocolChecks, type ProbeResult } from "./operations";
import { protocolView, type CheckView, type ProtocolView, type ProtocolChoice } from "./schema";
import type { ProtocolSettings } from "./admission";
import type { OfficialRun, ProtocolDecision } from "./assessment";

import { authorWave } from "../model/author-wave";
import { drain } from "../graph/programs";
import { buildDraft } from "../graph/proposal-build";

import type { GraphRun } from "../graph/engine";
import { use } from "../graph/dependencies";
import { outputOf, stableSnapshot } from "../graph/state";
import type { Output } from "../graph/runner";
import { runOperation } from "../graph/execution-port";
import type { FileService } from "../../file/file.service";
import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import type { AiConfigurationService } from "../ai-configuration.service";
import type { AiJobCoordinator } from "../ai-job-coordinator.service";
import { workflowState } from "../ai-workflow-state";
import { AiError } from "../ai.types";
import { aiRunProfiles } from "../ai-run-profiles";
import { exclusionRequest } from "../ai-holdout";
import { milestone } from "../observability/trace";
import { check } from "../v2/schema";
import type { Ref } from "../v2/contracts";
import { verificationPolicy } from "../verification/policy";
import { requireVerified } from "../verification/engine";
import { controlParent, controlNode } from "../verification/controls";
import { Missing } from "../verification/examples";
import { validatorFixtures, whitespaceVariant } from "../verification/fixtures";
import { pinProof } from "../verification/package-proof";
import { checkActive } from "../verification/goals-plan";
import { unproven } from "../verification/evidence";

type Programs = { solution?: Draft; oracle?: Draft; alternative?: Draft };
type Context = {
  graph: GraphRun;
  plan: ProtocolDecision;
  view: ProtocolView;
  official?: Omit<ProtocolDecision["official"], "pair">;
};
const active = new AsyncLocalStorage<Context>();
const text = (draft: Draft, key: string) => draft?.proposal.files.find(f => f.name === key)?.code;
const digest = aiContractDigest;
const empty = (view: ProtocolView) => ({
  state: "inconclusive",
  similar: false,
  coverage: [],
  targets: [],
  changes: null,
  helper: null,
  protocol: view,
  obligations: []
});
const failure = (view: CheckView) => view.status === "failed";
const responsible = (c: CheckView) => c.diagnosis?.role;
const referee = (c: CheckView) => ["interactor", "manager"].includes(responsible(c));
export function attribute(checks: CheckView[], helper: ProtocolHelper) {
  const failed = checks.filter(failure);
  const bad = failed.find(
    c => referee(c) || ["helper_failure", "information_flow", "accepted_malformed"].includes(c.diagnosis?.cause)
  );
  if (bad)
    return {
      at: bad,
      file: bad.simulator === "author" ? null : helper,
      writer: bad.simulator === "independent" ? ("oracle" as const) : ("solution" as const)
    };
  const shared = failed.find(c => ["both", "interface", "grader"].includes(responsible(c)));
  const disagreement = failed.find(
    c =>
      c.kind === "simulate" &&
      checks.some(
        other =>
          other.kind === "simulate" && other.example === c.example && other.simulator !== c.simulator && !failure(other)
      )
  );
  if (shared || disagreement)
    return { at: shared || disagreement, file: null, writer: null, disagreement: !!disagreement };
  const at = failed[0];
  if (!at) return null;
  return { at, file: responsible(at) === "std" ? "std" : null, writer: "solution" as const };
}
const questions = (draft: Draft) =>
  (draft?.proposal.controls ?? [])
    .flatMap(c =>
      [c.input, c.illegal, whitespaceVariant(c.input)].map(input => ({
        id: digest([c.subtask, input]),
        subtask: c.subtask,
        input
      }))
    )
    .sort((a, b) => a.id.localeCompare(b.id));

async function certify(ctx: Context) {
  const { plan, graph, view } = ctx;
  const { job, db } = graph.runner;
  const report = await requireVerified(db.manager, plan, { fixtures: [] });
  const outputs = new Map<string, Output>();
  const add = (item: Output) => outputs.set(item.ref.id, item);
  add(graph.settings);
  for (const f of plan.probes) add(f.output);
  if (plan.official) {
    add(graph.links.final);
    add(graph.links["protocol.second"]);
    for (const c of plan.official.controls) add(controlParent(c).input);
  }
  const record = Buffer.from(JSON.stringify(report));
  const verified = await graph.runner.execute(
    {
      name: "protocol.verification",
      kind: "verify",
      role: "report",
      parents: [...outputs.values()].map(o => use(o, "evidence")),
      basis: report.basis
    },
    async () => ({ bytes: record })
  );
  check(verified.bytes.equals(record));
  graph.links.verified = outputOf(verified);
  if (plan.goal === "data") await pinProof(db.manager, job, graph.links.verified, report.proofs);
  view.assurance = "independent";
  view.agreement = "agree";
  if (job.input.verification) {
    const parsed = plan.official
      ? parseAiCorpus(plan.official.pair[0].result.corpus, plan.official.pair[0].request.cases.length)
      : [];
    job.state.verificationReport = {
      ...empty(view),
      state: "pass",
      coverage:
        plan.official?.subtasks.map(id => {
          const cases = parsed.filter(c => c.subtask === id).length;
          return { id, cases, distinct: cases };
        }) ?? [],
      obligations: report.obligations
        .filter(o => !["seal", "review"].includes(o.id))
        .map(({ id, outcome }) => ({
          id,
          outcome,
          evidence: ["simulation", "validatorControls", "samples"].includes(id) ? ["independent"] : ["derived"]
        })),
      helper:
        plan.goal === "helper" && !job.input.protocol.helper
          ? { role: plan.type === "Interaction" ? "interactor" : "manager", ref: plan.primary }
          : null
    };
  }
}
export async function finishProtocolData(request: OfficialRun["request"], result: OfficialRun["result"]) {
  const ctx = active.getStore();
  if (!ctx?.official) throw unproven();
  const { graph, plan } = ctx;
  const { job, db, authorize, artifacts, run } = graph.runner;
  const { bytes } = await artifacts.read(run, plan.independent, "verifier");
  const key = plan.type === "Interaction" ? "interactorCode" : "managerCode";
  const retired = exclusionRequest(job);
  const first = { ...request, dataset: job.state.dataset, ...(retired && { holdoutExclusion: retired }) };
  const other = { ...first, [key]: bytes.toString() };
  // The second pass consumes only the same sealed drawing policy, never a
  // model-visible case or a result from a different simulator.
  const checked = await graph.runner.execute(
    {
      name: "protocol.second",
      kind: "judge",
      origin: "judge",
      role: "report",
      parents: [use(graph.links.final, "evidence"), use({ ref: plan.independent }, "source")],
      basis: digest(other)
    },
    async () => {
      const answer = await runOperation(graph.execution, db, job, other, async () => undefined, authorize);
      const { execution, operation, validation, corpus } = answer;
      return {
        bytes: Buffer.from(JSON.stringify({ execution, operation, validation, corpus })),
        executionId: operation.task || execution.attemptId
      };
    }
  );
  graph.links["protocol.second"] = outputOf(checked);
  plan.official = {
    ...ctx.official,
    pair: [
      { request: first, result },
      { request: other, result: JSON.parse(checked.bytes.toString()) }
    ]
  };
  await certify(ctx);
}

async function inputControls(
  graph: GraphRun,
  drafts: Programs,
  settings: ProtocolSettings,
  snapshot: AiProblemSnapshot
) {
  const { job, run, artifacts } = graph.runner;
  const { solution, oracle, alternative } = drafts;
  const { subtasks } = solution.proposal;
  const labels = alternative?.proposal.labels;
  if (!subtasks?.length || !labels) throw new AiError("AI_REVIEW_REQUIRED");
  const source = settings.validator ? { ref: settings.validator } : solution.files.validator;
  const validatorCode = (await artifacts.read(run, source.ref, "verifier")).bytes.toString();
  const { profiles } = aiRunProfiles(
    snapshot.type,
    snapshot.judgeInfo,
    settings.snapshot,
    null,
    !!job.input.features.wholeProgram
  );
  const scope = {
    jobId: job.id,
    policy: job.input.task.policy.verifier,
    revision: job.input.task.snapshot,
    profiles,
    validatorCode
  };
  const fixtures = subtasks.flatMap(({ id }) => {
    const rows = oracle.proposal.controls?.filter(c => c.subtask === id);
    const row = rows?.[0];
    const agreed = (input: string, value: string) => {
      const key = digest([id, input]);
      const votes = labels.filter(l => l.id === key);
      return votes.length === 1 && votes[0].accepted === value && !!votes[0].reason.trim();
    };
    if (
      rows?.length !== 1 ||
      !row.reason.trim() ||
      !agreed(row.input, "yes") ||
      !agreed(row.illegal, "no") ||
      row.input === row.illegal
    )
      throw new AiError("AI_REVIEW_REQUIRED");
    if (!agreed(whitespaceVariant(row.input), row.whitespace === "tokens" ? "yes" : "no"))
      throw new Missing("validatorControls", `subtask-${id}-whitespace`);
    return validatorFixtures({
      subtask: id,
      valid: row.input,
      boundaries: [row.input],
      mutations: [{ label: "semantic", input: row.illegal }],
      whitespace: row.whitespace
    });
  });
  const parents = [use(graph.settings, "settings"), use(source, "validator")];
  const controls = [];
  for (let i = 0; i < fixtures.length; i += 16)
    controls.push(
      await controlNode(
        graph.runner,
        graph.execution,
        { scope, fixtures: fixtures.slice(i, i + 16), purpose: "fixtures", programs: [] },
        parents
      )
    );
  return { scope, fixtures, controls, subtasks: subtasks.map(s => s.id) };
}
async function data(
  ctx: Context,
  drafts: Programs,
  settings: ProtocolSettings,
  snapshot: AiProblemSnapshot,
  work: () => Promise<void>,
  pending: ReturnType<typeof inputControls>
) {
  const { graph, plan } = ctx;
  const { job, artifacts, run } = graph.runner;
  const { state } = job;
  const { solution, alternative } = drafts;
  const read = async (ref: Ref) => (await artifacts.read(run, ref, "verifier")).bytes.toString();
  const helper = plan.type === "Interaction" ? "interactor" : "manager";
  const { contract, grader, timeLimitMs, memoryLimitMiB } = settings.snapshot;
  const { subtasks, inputFormat } = solution.proposal;
  const labels = alternative?.proposal.labels;
  if (
    !subtasks?.length ||
    (settings.subtasks && settings.subtasks !== subtasks.length) ||
    subtasks.some((v, i) => v.id !== i + 1) ||
    !inputFormat?.trim() ||
    !labels
  )
    throw new AiError("AI_REVIEW_REQUIRED");
  state.plan = {
    subtasks,
    needsSpj: false,
    outputComparison: "tokens",
    caseSensitive: true,
    fileIo: null,
    timeLimitMs,
    memoryLimitMiB,
    protocolInputFormat: inputFormat,
    protocolDescription: contract.framing,
    ...(plan.type === "Communication" && { communicationMode: job.input.communicationMode }),
    ...(grader && { publicInterface: JSON.stringify(contract.interface.functions) })
  };
  state.protocolSamples = [];
  for (const e of settings.examples) state.protocolSamples.push({ input: await read(e.ref) });
  state.stdCode = await read(plan.candidate);
  state.stdFileIo = null;
  state.makeCode = text(solution, "make");
  state.validatorCode = settings.validator ? await read(settings.validator) : text(solution, "validator");
  state[`${helper}Code`] = await read(plan.primary);
  if (grader) state.graderCode = await read(grader);
  for (const [key, o] of Object.entries(solution.files)) graph.links[`src.${key}`] = o;
  if (settings.validator) graph.links["src.validator"] = { ref: settings.validator };
  graph.links[`src.${helper}`] = { ref: plan.primary };
  ctx.official = await pending;
  if (
    !ctx.official ||
    ctx.official.scope.validatorCode !== state.validatorCode ||
    ctx.official.scope.policy !== plan.policy
  )
    throw unproven();
  await active.run(ctx, work);
}

async function privateResult(
  graph: GraphRun,
  view: ProtocolView,
  candidate: Ref,
  solution: Draft,
  probes: ProbeResult[],
  rejected: boolean,
  edits: number
) {
  const { job } = graph.runner;
  const { task } = job.input;
  const passed = view.assurance === "independent";
  const head = job.state.graphBase;
  const report = {
    version: 1,
    goal: task.goal,
    head,
    protocol: view,
    outcome: passed
      ? { verdict: "passed" }
      : rejected
        ? { verdict: "rejected" }
        : { verdict: "review", reason: "inconclusive" },
    accepted: passed ? candidate : null,
    candidate: candidate ?? null,
    assurance: passed ? "protocol" : "none",
    samples: passed ? job.input.count : 0,
    confirmations: 0,
    differential: null,
    explanation: solution?.proposal.explanation,
    complexity: solution?.proposal.complexity,
    explanationBasis: solution && candidate,
    checks: [],
    repairs: [],
    files: [],
    proposals: []
  };
  const parents = new Map<string, Output>();
  for (const output of [
    graph.settings,
    graph.source,
    graph.links.verified,
    ...probes.map(p => p.output),
    candidate && { ref: candidate }
  ])
    if (output) parents.set(output.ref.id, output);
  const bytes = Buffer.from(JSON.stringify(report));
  const saved = await graph.runner.execute(
    {
      name: "solution.result",
      role: "manifest",
      head,
      kind: "seal",
      parents: [...parents.values()].map(o => use(o, "evidence")),
      basis: digest([task, JSON.parse(bytes.toString())])
    },
    async () => ({ bytes })
  );
  check(saved.bytes.equals(bytes));
  job.state.solutionResult = {
    version: 1,
    ref: saved.ref,
    verdict: report.outcome.verdict,
    assurance: report.assurance,
    checks: view.checks.length,
    repairs: edits,
    compiled: probes.some(p => p.view.kind === "link" && !failure(p.view)),
    samples: report.samples,
    compared: 0
  };
}

export async function runProtocol(
  graph: GraphRun,
  files: FileService,
  configuration: AiConfigurationService,
  coordinator: AiJobCoordinator,
  snapshot: AiProblemSnapshot,
  work: () => Promise<void>,
  extract?: (
    headers: Record<string, string>,
    declared: ProtocolSettings["declared"],
    requires: ProtocolSettings["requires"]
  ) => Promise<void>
) {
  const { runner } = graph;
  const { job, run, artifacts, db, signal } = runner;
  const { task, protocol } = job.input;
  const goal = task.goal as ProtocolChoice["goal"];
  const { state } = job;
  if (
    !protocol ||
    protocol.version !== 1 ||
    task.snapshot !== digest(snapshot) ||
    stableSnapshot(snapshot) !== stableSnapshot(graph.original)
  )
    throw unproven();
  const settings: ProtocolSettings = JSON.parse(
    (await artifacts.read(run, task.settings, "verifier")).bytes.toString()
  ).protocol;
  const { type } = settings.snapshot;
  const policy = verificationPolicy(goal, type, { review: goal === "data" });
  if (
    policy.digest !== task.policy.verifier ||
    digest(task.contract) !== digest(settings.snapshot.contract) ||
    type !== snapshot.type ||
    settings.version !== 1
  )
    throw unproven();
  const step = async (name: string) => {
    signal.throwIfAborted();
    await coordinator.checkpoint(job, `verification.${name}`, job.progress);
  };
  await runner.authorize();
  await checkActive(db.manager, job);
  if (state.testdataManifestId) {
    await work();
    return;
  }
  const available = await graph.execution.availableCapabilities(job, settings.snapshot.contract, settings.requires);
  const worker = available.find(c => settings.requires.every(k => c[k] === 1));
  if (!worker) throw new AiError("AI_CAPABILITY_UNSUPPORTED");
  if (task.policy.execution === "local") {
    state.graphLocal = "operationWorkspace" in worker && worker.operationWorkspace === 1 ? 1 : 0;
    if (goal === "data" && !state.graphLocal) throw new AiError("AI_CAPABILITY_UNSUPPORTED");
  }
  const headers: Record<string, string> = {};
  for (const [key, ref] of Object.entries(settings.snapshot.headers))
    headers[key] = (await artifacts.read(run, ref, "public")).bytes.toString();
  if (protocol.extract) {
    if (!extract) throw unproven();
    try {
      await extract(headers, settings.declared, settings.requires);
    } catch (error) {
      if (
        error instanceof AiError &&
        ["INVALID_AI_TASK_CONTRACT", "UNSUPPORTED_AI_TASK_CONTRACT", "INVALID_AI_PROTOCOL"].includes(error.code)
      )
        throw new AiError("AI_REVIEW_REQUIRED");
      throw error;
    }
    const inferred = workflowState(state).contract;
    if (inferred?.status !== "verified") throw new AiError("AI_REVIEW_REQUIRED");
    settings.snapshot.contract = resolveExtracted(task.contract, settings.declared, inferred.value);
    if (!!settings.snapshot.grader !== !!settings.snapshot.contract.interface.functions.length)
      throw new AiError("AI_REVIEW_REQUIRED");
    inferred.value = settings.snapshot.contract;
  } else
    workflowState(state).contract = {
      value: task.contract,
      snapshot: task.snapshot,
      available,
      status: "verified",
      checkedAt: new Date().toISOString()
    };
  const helper = type === "Interaction" ? "interactor" : "manager";
  const checks = new ProtocolChecks(graph, settings);
  await step("compile");
  const inspected = await checks.inspect();
  const history: CheckView[] = [];
  const drafts: Programs = {};
  let changed = 0;
  if (goal === "data") state.protocolExtraSourceFiles = headers;
  const linked = new Map<string, Promise<ProbeResult[]>>();
  const primaryTarget = settings.snapshot.helper ? ("author" as const) : ("draft" as const);
  function link(target: CheckView["simulator"], solution?: Ref, simulator?: Ref) {
    const key = digest([target, solution, simulator]);
    if (!linked.has(key)) {
      const pending = checks.execute([{ target, solution, simulator, kind: "link" }], `${target}-link`);
      pending.catch(() => undefined);
      linked.set(key, pending);
    }
    return linked.get(key);
  }
  const preliminary: Promise<unknown>[] = [];
  let controls: ReturnType<typeof inputControls>;
  if (!failure(inspected.view)) {
    const initial = settings.models.map(m => m.name).filter(n => n !== "alternative");
    if (initial.length) await step(initial[0]);
    const stop = new AbortController();
    const drafting = AbortSignal.any([signal, stop.signal]);
    try {
      const results = await authorWave(runner.run, drafting, initial, async (name, wave) => {
        const draft = await author(checks, files, configuration, name, headers, 0, undefined, undefined, wave);
        if (!draft && initial.length > 1) throw new AiError("AI_REVIEW_REQUIRED");
        if (draft) {
          drafts[name] = draft;
          const solution = settings.source || drafts.solution?.files.std?.ref;
          if (solution) {
            if (name === "solution")
              link(primaryTarget, solution, settings.snapshot.helper ? undefined : draft.files[helper]?.ref);
            if (drafts.oracle) link("independent", solution, drafts.oracle.files[helper]?.ref);
          }
          if (goal === "data" && name === "solution") {
            const pending = buildDraft(graph, snapshot, draft, settings.snapshot, wave.signal);
            pending.catch(() => undefined);
            preliminary.push(pending);
          }
        }
        return draft;
      });
      await runner.syncWorkspace();
      if (
        results.every(Boolean) &&
        settings.models.some(m => m.name === "alternative") &&
        questions(drafts.oracle).length
      ) {
        await step("alternative");
        const draft = await author(
          checks,
          files,
          configuration,
          "alternative",
          headers,
          0,
          undefined,
          questions(drafts.oracle)
        );
        if (!draft) throw new AiError("AI_REVIEW_REQUIRED");
        drafts.alternative = draft;
        controls = inputControls(graph, drafts, settings, snapshot);
        preliminary.push(controls.catch(() => undefined));
      }
    } catch (error) {
      stop.abort(new AiError("JOB_CANCELLED"));
      await Promise.allSettled([...preliminary, ...linked.values()]);
      throw error;
    }
  }
  const attempts = new Map<string, number>();
  for (;;) {
    const current = [inspected];
    const candidate = settings.source || drafts.solution?.files.std?.ref;
    const primary = settings.snapshot.helper || drafts.solution?.files[helper]?.ref;
    const independent = drafts.oracle?.files[helper]?.ref;
    const assess = async () => {
      signal.throwIfAborted();
      await runner.authorize();
      if (failure(inspected.view) || !primary) return;
      const simulators = [
        { target: primaryTarget, simulator: settings.snapshot.helper ? undefined : primary },
        ...(independent ? [{ target: "independent" as const, simulator: independent }] : [])
      ];
      const links = simulators.map(({ target, simulator }) => link(target, candidate, simulator));
      await drain(links);
      const eligible =
        (await Promise.all(links)).some(([compiled]) => !failure(compiled.view)) && settings.examples.length;
      if (eligible && candidate) await step("agreement");
      if (eligible) await step("controls");
      const tests = simulators.map(async ({ target, simulator }, position) => {
        const [compiled] = await links[position];
        if (failure(compiled.view) || !settings.examples.length) return [compiled];
        const samples = async () => {
          const out: ProbeResult[] = [];
          if (candidate)
            for (let start = 0; start < settings.examples.length; start += 14) {
              out.push(
                ...(await checks.execute(
                  settings.examples.slice(start, start + 14).map((_, i) => ({
                    target,
                    simulator,
                    solution: candidate,
                    kind: "simulate",
                    example: start + i + 1
                  })),
                  `${target}-simulate`
                ))
              );
            }
          return out;
        };
        const malformed = async () => {
          const out: ProbeResult[] = [];
          const probes = malformedPlan(settings.examples).calls.filter(m => candidate || m.mutation.stage === 1);
          for (let start = 0; start < probes.length; start += 14)
            out.push(
              ...(await checks.execute(
                probes.slice(start, start + 14).map(({ index, mutation }) => ({
                  target,
                  simulator,
                  kind: "malformed",
                  example: index + 1,
                  mutation,
                  ...(mutation.stage === 2 && { solution: candidate })
                })),
                `${target}-malformed`
              ))
            );
          return out;
        };
        const pair = [samples(), malformed()];
        await drain(pair);
        return [compiled, ...(await Promise.all(pair)).flat()];
      });
      await drain(tests);
      current.push(...(await Promise.all(tests)).flat());
    };
    await drain([...preliminary, ...linked.values(), assess()]);
    preliminary.length = 0;
    const rows = current.map(r => r.view);
    const issue = attribute(rows, helper);
    history.push(...rows);
    const view = protocolView.parse({
      version: 1,
      pin: checks.pin,
      roles: settings.snapshot.contract.roles.map(r => r.name),
      unchecked: settings.unchecked,
      declared: settings.fields,
      agreement: issue?.disagreement ? "disagree" : "unknown",
      assurance:
        !issue && settings.examples.length && candidate && settings.snapshot.helper && !independent
          ? "author-only"
          : "none",
      checks: history.slice(-48),
      omitted: Math.max(0, history.length - 48)
    });
    state.verificationReport = empty(view);
    if (!issue && candidate && primary && independent && settings.examples.length) {
      const plan: ProtocolDecision = {
        protocol: true,
        jobId: job.id,
        goal,
        type,
        policy: policy.digest,
        candidate,
        primary,
        independent,
        examples: settings.examples,
        probes: current
      };
      const ctx = { plan, graph, view };
      if (goal === "data") {
        try {
          await data(ctx, drafts, settings, snapshot, work, controls);
        } catch (error) {
          if (
            error instanceof AiError &&
            ["AI_REVIEW_REQUIRED", "OPERATION_DEPENDENCY_CONFLICT", "TESTDATA_QUALITY_GATE_FAILED"].includes(
              error.code
            ) &&
            !state.testdataManifestId
          ) {
            state.verificationReport = empty(view);
            state.verificationReport.obligations = [
              {
                id: error instanceof Missing ? error.obligation : "final",
                outcome: "inconclusive",
                evidence: [],
                missing: error instanceof Missing ? error.missing : "independent-verification"
              }
            ];
            throw new AiError("AI_REVIEW_REQUIRED");
          }
          throw error;
        }
        return;
      }
      try {
        await certify(ctx);
      } catch (error) {
        if (!(error instanceof AiError) || error.code !== "OPERATION_DEPENDENCY_CONFLICT") throw error;
      }
      if (view.assurance === "independent") {
        milestone("sampleTested");
        milestone("independentlyVerified");
        if (goal === "helper") {
          const sealed = await runner.execute(
            {
              name: "protocol.helper",
              kind: "seal",
              role: "manifest",
              parents: [use(graph.links.verified, "evidence")],
              basis: digest([view.pin, primary])
            },
            async () => ({ bytes: Buffer.from(JSON.stringify({ version: 1, primary, proof: graph.links.verified })) })
          );
          graph.links.seal = outputOf(sealed);
          await step("sealed");
          return;
        }
      }
    }
    const writer = issue?.writer;
    const file = issue?.file;
    const draft = writer && drafts[writer];
    const key = digest([writer, file, issue?.at.diagnosis]);
    if (
      file &&
      draft?.files[file] &&
      changed < task.budget.repairs &&
      (attempts.get(key) ?? 0) < task.budget.repeatedFailures
    ) {
      attempts.set(key, (attempts.get(key) ?? 0) + 1);
      await step("repair");
      const { diagnosis, stage, fault } = issue.at;
      const revised = await author(checks, files, configuration, writer, headers, ++changed, {
        replaceOnly: file,
        diagnosis,
        stage,
        fault,
        source: text(draft, file)
      });
      await runner.syncWorkspace();
      if (revised && revised.files[file].ref.digest !== draft.files[file].ref.digest) {
        draft.proposal.files = draft.proposal.files.map(f => (f.name === file ? revised.proposal.files[0] : f));
        draft.files[file] = revised.files[file];
        if (file === "std") {
          draft.proposal.explanation = revised.proposal.explanation;
          draft.proposal.complexity = revised.proposal.complexity;
        }
        continue;
      }
    }
    if (goal === "solve" || goal === "verify") {
      const rejected =
        !!independent &&
        file === "std" &&
        ["author", "draft", "independent"].filter(t => rows.some(r => r.simulator === t && r.diagnosis?.role === "std"))
          .length === 2;
      await privateResult(graph, view, candidate, drafts.solution, current, rejected, changed);
      delete state.verificationReport;
      await step("sealed");
      return;
    }
    state.verificationReport.obligations = [
      {
        id:
          issue?.at.kind === "malformed"
            ? "framing"
            : issue?.at.kind === "link" || issue?.at.kind === "inspect"
              ? "abi"
              : "simulation",
        outcome: "inconclusive",
        evidence: [],
        missing: "independent-verification"
      }
    ];
    if (goal === "helper" && !settings.snapshot.helper && primary)
      state.verificationReport.helper = { role: helper, ref: primary };
    await coordinator.saveGraph(job);
    throw new AiError("AI_REVIEW_REQUIRED");
  }
}
