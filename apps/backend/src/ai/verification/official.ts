/* eslint-disable no-await-in-loop -- Keep controls and private package reads bounded. */
import { aiContractDigest, CONTROL_BYTES, CONTROL_ITEMS, parseAiCorpus } from "@libreoj/judge-protocol";

import { families } from "./policy";
import { familyControl, referenceMutants } from "./mutants";
import {
  controlParent,
  recheckControls,
  readControls,
  controlNode,
  type ControlScope,
  type Batch,
  type ControlEvidence
} from "./controls";
import { packageCase, inspectPackage, packageChanges, type PackageReview, type Defect } from "./coverage";
import {
  decide,
  assignment,
  officialPolicy,
  verificationNode,
  type FinalRequest,
  type FinalResult,
  type Plan,
  type Evidence
} from "./engine";
import { unproven } from "./evidence";
import { policyFor, type GoalSettings } from "./goals-plan";
import { artifact } from "./goals-schema";
import { examples, basis, publicDomains } from "./examples";
import { origin, type Draft } from "./authors";
import { inspectVersion } from "./manual";
import { pinProof } from "./package-proof";
import { verificationView } from "./projection";
import { regressionKey, type Regression } from "./regression";
import type { Origin } from "./authorship";

import { ProblemDataVersionEntity } from "../../problem/problem-data-version.entity";
import { dataVersionDigest } from "../../problem/problem-data-version.service";
import { ProblemFileEntity, ProblemFileType } from "../../problem/problem-file.entity";
import type { FileService } from "../../file/file.service";
import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import { aiRunProfiles } from "../ai-run-profiles";
import { resolveTestPlan, runnerChecker } from "../ai-test-plan";
import { exclusionRequest } from "../ai-holdout";
import { AiError } from "../ai.types";
import { use } from "../graph/dependencies";
import type { GraphRun } from "../graph/engine";
import { drain } from "../graph/programs";
import { judgeNode } from "../graph/judges";
import { replayOperation } from "../graph/execution-port";
import type { Use } from "../graph/runner";

type Result = Awaited<ReturnType<typeof decide>>;
export class Rejected extends AiError {
  constructor(readonly report: Result) {
    super("AI_REVIEW_REQUIRED");
  }
}
export interface Context {
  graph: GraphRun;
  settings: GoalSettings;
  snapshot: AiProblemSnapshot;
  files: FileService;
  origins: Origin[];
  families: Defect["family"][];
  drafts?: Record<string, Draft>;
  supportValidator?: string;
  step?: (step: string) => Promise<unknown>;
  pending?: {
    digest: string;
    result: ReturnType<typeof helperEvidence>;
    existing?: { digest: string; result: ReturnType<typeof baseline> };
  };
}
export async function helperEvidence(ctx: Context, scope: ControlScope, parents: Use[]) {
  const { settings, graph } = ctx;
  const { choice } = settings;
  await ctx.step("controls");
  const primary = ctx.drafts.solution || ctx.drafts[artifact(choice)];
  const verifier = ctx.drafts.oracle;
  if (verifier && (verifier.session === primary?.session || verifier.session === ctx.drafts.alternative?.session))
    throw unproven();
  const n =
    settings.subtasks ||
    primary?.proposal.subtasks?.length ||
    verifier?.proposal.cases?.length ||
    choice.controls?.length ||
    1;
  const subtasks = Array.from({ length: n }, (_, i) => i + 1);
  const claims = examples({
    choice,
    subtasks,
    scope,
    samples: ctx.snapshot.samples,
    independent: verifier?.proposal.cases,
    labels: ctx.drafts.alternative?.proposal.labels,
    domain: settings.parallel ? publicDomains(ctx.snapshot, n) : undefined,
    alternative: ctx.drafts.alternative?.proposal.files.find(f => f.name === "quality-alt-0")?.code,
    std: primary?.proposal.files.find(f => f.name === "std")?.code,
    oracle: verifier?.proposal.files.find(f => f.name === "quality-oracle")?.code
  });
  const { fixtures, corroboration } = claims;
  const plan: Plan = {
    goal: choice.goal,
    options: {
      review: graph.runner.job.input.candidatePreview,
      restoring: choice.restoring,
      ...(choice.repair && { artifact: choice.repair.artifact })
    },
    scope,
    subtasks,
    fixtures,
    ...(corroboration && { corroboration })
  };
  const observations = async (purpose: Batch["purpose"]) => {
    const replies: ControlEvidence[] = [];
    let chunk: typeof fixtures = [];
    let size = 0;
    const flush = async () => {
      const batch = { scope, purpose, programs: [], fixtures: chunk };
      replies.push(await controlNode(graph.runner, graph.execution, batch, parents));
      chunk = [];
      size = 0;
    };
    for (const f of fixtures) {
      const bytes = Buffer.byteLength(JSON.stringify(f.item)) + 1;
      if (chunk.length >= CONTROL_ITEMS || size + bytes > CONTROL_BYTES - 1024) await flush();
      size += bytes;
      chunk.push(f);
    }
    if (chunk.length) await flush();
    return replies;
  };
  const agreement = async () => {
    if (!corroboration) return undefined;
    const programs = corroboration.solutions.map(s => ({ ...s, subtasks: corroboration.subtasks }));
    const verified: ControlEvidence[] = [];
    for (let i = 0; i < claims.controlCases.length; i += 16) {
      const chunk = claims.controlCases.slice(i, i + 16);
      const rows = programs.map(p => ({ ...p, subtasks: [...new Set(chunk.map(c => c.item.subtask))] }));
      verified.push(
        await controlNode(
          graph.runner,
          graph.execution,
          { purpose: "proposed", scope, fixtures: chunk, programs: rows },
          parents
        )
      );
    }
    return verified;
  };
  const regression = choice.repair && !graph.runner.job.input.candidatePreview;
  if (corroboration) await ctx.step("agreement");
  const [observed, agreed, replayed] = await Promise.allSettled([
    observations("fixtures"),
    agreement(),
    regression ? observations("regression") : undefined
  ]);
  if (observed.status === "rejected") throw observed.reason;
  if (agreed.status === "rejected") throw agreed.reason;
  if (replayed.status === "rejected") throw replayed.reason;
  const evidence: Evidence = { fixtures: observed.value };
  if (agreed.value) evidence.corroboration = agreed.value;
  if (replayed.value) {
    plan.regressions = fixtures;
    evidence.regression = replayed.value;
  }
  return {
    plan,
    evidence,
    parents,
    sources: claims.sources,
    comparison: claims.comparison,
    controlCases: claims.controlCases
  };
}
async function baseline(
  ctx: Context,
  scope: ControlScope,
  existing: Omit<PackageReview, "cases" | "subtasks">,
  parents: Use[]
) {
  const { graph, settings, snapshot, files } = ctx;
  const { db, job, authorize } = graph.runner;
  const { problemId } = job;
  const pin = settings.active;
  const version = pin
    ? await db.manager.findOneBy(ProblemDataVersionEntity, { problemId, id: pin.id, digest: pin.digest })
    : null;
  if (pin && !version) throw unproven();
  // Older manually installed packages may not have a materialized version yet.
  const raw = version ?? {
    problemId,
    id: 0,
    problemType: snapshot.type,
    judgeInfo: snapshot.judgeInfo as ProblemDataVersionEntity["judgeInfo"],
    samples: snapshot.samples,
    testData: (await db.manager.findBy(ProblemFileEntity, { problemId, type: ProblemFileType.TestData }))
      .map(({ filename, uuid }) => ({ filename, uuid }))
      .sort((a, b) => a.filename.localeCompare(b.filename))
  };
  const identity = { id: raw.id, problemId, digest: pin?.digest ?? dataVersionDigest(raw) };
  const { members, batches } = await inspectVersion({ ...raw, ...identity }, identity, files, authorize);
  const programs = [
    ...existing.solutions.map(solution => ({ ...solution, subtasks: members.subtasks })),
    ...existing.targets.map(({ role, source, subtasks }) => ({ role, source, subtasks }))
  ];
  const observed: ControlEvidence[] = [];
  for await (const batch of batches(scope, programs))
    observed.push(await controlNode(graph.runner, graph.execution, batch, parents));
  return { pack: { ...existing, ...members }, observed };
}

async function repeatCompile(ctx: Context, request: FinalRequest): Promise<Regression> {
  const { graph, settings } = ctx;
  const { job, db } = graph.runner;
  const role = settings.original.role === "generator" ? "make" : "std";
  const program = role === "make" ? request.makeCode : request.stdCode;
  const logical: Regression["request"] & { cases: never[]; taskContract: typeof job.input.task.contract } = {
    jobId: job.id,
    operation: "replay",
    problemType: "Traditional",
    cases: [],
    buildReceipts: { version: 1 },
    profiles: request.profiles,
    taskContract: job.input.task.contract,
    verification: request.verification,
    replay: { role, programs: { [role]: program }, check: "compile", files: {}, repeat: 3 }
  };
  const files = [];
  const key = regressionKey(logical, files);
  const result = await judgeNode(logical, () => replayOperation(graph.execution, db, job, logical, files), key);
  return { request: logical, files, result };
}

function subjectPanel(
  ctx: Context,
  source: string,
  quality: Pick<FinalRequest["quality"], "alternatives" | "challenges">
) {
  return {
    targets: quality.challenges.map((c, i) => ({
      role: `quality-challenge-${i}`,
      kind: c.kind,
      source: c.code,
      subtasks: c.subtasks,
      family: ctx.families[i]
    })),
    solutions: [
      { role: "std", source },
      { role: "quality-alt-0", source: quality.alternatives[0].code }
    ]
  };
}

// These checks depend on immutable proposals, not on qualification or the
// private dataset. The final request must still match the entire checking scope.
export function startControls(ctx: Context) {
  const { snapshot, graph, settings } = ctx;
  const { job } = graph.runner;
  if (!settings.parallel || job.state.workflow?.contract?.status !== "verified") return;
  const plan = resolveTestPlan(job, snapshot, job.state.plan, {
    resumed: true,
    fileIo: job.state.plan.fileIo,
    problemType: snapshot.type,
    communicationMode: "run-twice"
  });
  const { profiles } = aiRunProfiles(snapshot.type, snapshot.judgeInfo, plan, null, job.state.wholeProgram === 1);
  const scope: ControlScope = {
    jobId: job.id,
    revision: settings.revision,
    policy: policyFor(settings.choice).digest,
    profiles,
    validatorCode: job.state.validatorCode,
    ...(plan.needsSpj ? { checkerCode: job.state.checkerCode } : { checker: runnerChecker(job, snapshot, plan) })
  };
  const parents = [
    use(graph.settings, "settings"),
    use(graph.source, "sample"),
    ...["validator", "checker", "std", "quality-oracle", "quality-alt-0"].flatMap(k => {
      const out = graph.links[`src.${k}`];
      return out ? [use(out, "source")] : [];
    })
  ];
  const result = helperEvidence({ ...ctx, step: async () => undefined }, scope, parents);
  result.catch(() => undefined);
  ctx.pending = { digest: aiContractDigest(scope), result };
  if (settings.choice.goal === "strengthen" || settings.choice.restoring === "strengthen") {
    const panel = subjectPanel(ctx, job.state.stdCode, job.state.qualityArtifacts);
    const inputs = [...parents, ...panel.targets.map(t => use(graph.links[`src.${t.role}`], "source"))];
    const inspect = baseline(ctx, scope, panel, inputs);
    inspect.catch(() => undefined);
    ctx.pending.existing = { digest: aiContractDigest(panel), result: inspect };
  }
}

export async function prepareOfficial(ctx: Context, request: FinalRequest) {
  const { graph, settings } = ctx;
  const { job } = graph.runner;
  if (!request.verification || !request.buildReceipts || !job.state.dataset) throw unproven();
  request.dataset = job.state.dataset;
  const retired = exclusionRequest(job);
  if (retired) request.holdoutExclusion = retired;
  const scope: ControlScope = {
    jobId: job.id,
    revision: settings.revision,
    policy: policyFor(settings.choice).digest,
    profiles: request.profiles,
    validatorCode: request.validatorCode,
    ...(request.checkerCode ? { checkerCode: request.checkerCode } : { checker: request.checker })
  };
  const parents = [
    use(graph.settings, "settings"),
    use(graph.links.plan, "plan"),
    use(graph.links["quality-plan"], "plan"),
    ...Object.entries(graph.links)
      .filter(([k]) => k.startsWith("src."))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, v]) => use(v, "source"))
  ];
  if (ctx.pending) await ctx.step("agreement");
  const early = ctx.pending?.digest === aiContractDigest(scope) ? ctx.pending : undefined;
  const panel = subjectPanel(ctx, request.stdCode, request.quality);
  const { targets } = panel;
  const controls = early?.result ?? helperEvidence(ctx, scope, parents);
  const existing = settings.choice.goal === "strengthen" || settings.choice.restoring === "strengthen";
  const previous = existing
    ? early?.existing?.digest === aiContractDigest(panel)
      ? early.existing.result
      : baseline(ctx, scope, panel, parents)
    : undefined;
  const regression = settings.original ? repeatCompile(ctx, request) : undefined;
  const [checked, covered, repeated] = await Promise.allSettled([controls, previous, regression]);
  if (checked.status === "rejected") throw checked.reason;
  if (covered.status === "rejected") throw covered.reason;
  if (repeated.status === "rejected") throw repeated.reason;
  const state = { ...checked.value, parents };
  const { plan, evidence } = state;
  const official: Plan["official"] = {
    assignment: assignment(request),
    targets,
    origins: ctx.origins,
    challenges: targets.map(t => origin("challenge", ctx.drafts.oracle, t.role)),
    development: [],
    approvedDomains: request.verification.exhaustive ?? []
  };
  if (covered.value) {
    await ctx.step("coverage");
    official.existing = covered.value.pack;
    evidence.existing = covered.value.observed;
  }
  if (repeated.value) {
    const replay = repeated.value;
    plan.replayKeys = [regressionKey(replay.request, replay.files)];
    evidence.replays = [replay];
    parents.push(use(graph.links.replay, "evidence"));
  }
  plan.official = official;
  request.verification = officialPolicy(plan, request.verification);
  if (job.input.features?.targetMeanings === 1 && (request.checkerCode || request.checker?.type === "floats"))
    request.verification.targetMeanings = 1;
  return { request, ...state };
}

export async function finish(
  ctx: Context,
  state: Awaited<ReturnType<typeof helperEvidence>>,
  final?: { request: FinalRequest; result: FinalResult }
) {
  const { graph } = ctx;
  const { runner } = graph;
  const { plan, evidence, parents } = state;
  if (final) {
    evidence.final = final;
    parents.push(use(graph.links.final, "evidence"));
  }
  const report = await decide(runner.db.manager, plan, evidence);
  const proposal = final ? parseAiCorpus(final.result.corpus, final.request.cases.length) : [];
  const coverage = final
    ? plan.subtasks.map(id => {
        const cases = proposal.filter(c => c.subtask === id);
        return { id, cases: cases.length, distinct: new Set(cases.map(c => c.input.sha256)).size };
      })
    : [];
  const targets = (report.targets || []).map(({ applicable, tested, unknown, kills }, i) => ({
    family: ctx.families[i],
    familyVerified: false,
    kind: plan.official.targets[i].kind,
    applicable,
    tested,
    unknown,
    kills
  }));
  let changes = null;
  if (plan.official?.existing) {
    const old = plan.official.existing;
    const before = inspectPackage(plan.scope, old, evidence.existing);
    const after = report.targets.map(t => ({ ...t, invalid: 0, detected: t.witnesses }));
    changes = {
      ...packageChanges(old.cases, proposal, before.targets, after),
      surviving: after.flatMap((r, i) => (r.detected.length || r.unknown ? [] : [i + 1])),
      unknown: [...before.targets, ...after].reduce((n, t) => n + t.unknown, 0)
    };
  }
  const helper = final ? null : artifact(ctx.settings.choice);
  runner.job.state.verificationReport = {
    ...verificationView(report, { kind: "view" }),
    coverage,
    targets,
    changes,
    obligations: report.obligations
      .filter(o => !["seal", "review", "publication"].includes(o.id))
      .map(({ id, outcome }) => ({
        id,
        outcome,
        evidence: basis(id, state.sources, state.comparison),
        ...(outcome === "inconclusive" && { missing: id })
      })),
    helper: helper && !ctx.settings.helper[helper] ? { role: helper, ref: graph.links[`src.${helper}`].ref } : null
  };
  const uncovered = () =>
    families.filter(
      f => f !== "protocol" && !targets.some(t => t.family === f && t.familyVerified && t.kills > 0 && !t.unknown)
    );
  if (final) runner.job.state.verificationReport.uncoveredFamilies = uncovered();
  if (report.outcome !== "pass") throw new Rejected(report);
  // These probes are diagnostics on corroborated controls only. They cannot
  // satisfy the independently authored, final-cohort target obligations.
  const attribution: ControlEvidence[] = [];
  if (final && state.controlCases.length) {
    const candidates = referenceMutants(final.request.stdCode, plan.subtasks);
    const fixtures = state.controlCases.slice(0, 8);
    if (plan.subtasks.length === 1) {
      for (const sample of final.request.samples || []) {
        if (fixtures.length >= 8) break;
        if (Buffer.byteLength(sample.input) + Buffer.byteLength(sample.output) > 131072) continue;
        const item = packageCase(plan.subtasks[0], Buffer.from(sample.input), Buffer.from(sample.output));
        if (!fixtures.some(f => f.item.input === item.item.input)) fixtures.push(item);
      }
    }
    const subtasks = [...new Set(fixtures.map(c => c.item.subtask))];
    if (candidates.length) {
      const programs = [
        { role: "std", source: final.request.stdCode, subtasks },
        ...candidates.map(({ role, source }) => ({ role, source, subtasks }))
      ];
      const subjects = plan.official.targets.filter(
        t => candidates.some(m => m.family === t.family) && t.subtasks.some(s => subtasks.includes(s))
      );
      const panel = (selected: Batch["programs"]) =>
        controlNode(
          runner,
          graph.execution,
          { purpose: "proposed", scope: plan.scope, fixtures, programs: selected },
          parents
        );
      const targetsToCheck = [
        programs[0],
        ...subjects.map(({ role, source, subtasks: applies }) => ({ role, source, subtasks: applies }))
      ];
      const trials = [panel(programs)];
      if (subjects.length && aiContractDigest(programs) !== aiContractDigest(targetsToCheck))
        trials.push(panel(targetsToCheck));
      await drain(trials);
      const [trial, test = trial] = await Promise.all(trials);
      const { rows } = readControls(trial, plan.scope, "proposed");
      if (subjects.length) {
        attribution.push(trial);
        if (test.receipt !== trial.receipt) attribution.push(test);
        const observed = readControls(test, plan.scope, "proposed");
        for (const target of subjects) {
          const i = plan.official.targets.indexOf(target);
          targets[i].familyVerified = familyControl(
            target,
            candidates.find(m => m.family === target.family),
            fixtures.map(f => f.item),
            rows,
            observed.rows
          );
        }
      }
      runner.job.state.verificationReport.mutations = candidates.map(({ role, family }) => {
        const tested = rows.flatMap(row => row.runs.filter(r => r.role === role && r.verdict === "score"));
        return {
          family,
          tested: tested.length,
          rejected: tested.filter(r => r.verdict === "score" && r.score === 0).length,
          unknown: rows.length - tested.length
        };
      });
    }
  }
  if (final) {
    // Only a confirmed limit failure at the protected maximum can be a
    // complexity control. All applicable small runs must already have passed.
    for (const [i, t] of targets.entries()) {
      if (t.kind === "slow")
        t.familyVerified = report.targets[i].witnesses.some(
          index => final.request.cases[index - 1].seed === 2 && proposal[index - 1].origin === "generated"
        );
    }
    runner.job.state.verificationReport.uncoveredFamilies = uncovered();
  }
  await recheckControls(runner.db.manager, attribution);
  const proof = await verificationNode(runner, plan, evidence, [...parents, ...attribution.map(controlParent)]);
  graph.links.verified = proof.input;
  if (final)
    await pinProof(runner.db.manager, runner.job, proof.input, [...report.proofs, ...attribution.map(x => x.receipt)]);
  else {
    const bytes = Buffer.from(
      JSON.stringify({ version: 1, verified: proof.input.ref, source: graph.links[`src.${helper}`].ref })
    );
    const sealed = await runner.execute(
      {
        name: "verification.helper",
        kind: "seal",
        role: "manifest",
        parents: [proof, ...parents],
        basis: aiContractDigest(report)
      },
      async () => ({ bytes })
    );
    if (!bytes.equals(sealed.bytes)) throw unproven();
    graph.links.seal = { ref: sealed.ref, operationId: sealed.operationId };
  }
}
