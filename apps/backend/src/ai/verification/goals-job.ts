/* eslint-disable no-await-in-loop -- Each revision depends on the preceding proof and author session. */
import { AsyncLocalStorage } from "async_hooks";

import { writer, type Part } from "./prompt";
import { GoalAuthors, origin, proposalId, type Draft } from "./authors";
import { artifact, controlDigest, standalone } from "./goals-schema";
import { checkActive, policyFor, type GoalSettings, type Selected } from "./goals-plan";
import { finish, helperEvidence, Rejected, type Context } from "./official";
import { verificationView } from "./projection";
import { Missing, labelQuestions, publicDomains } from "./examples";
import { unproven } from "./evidence";
import type { Author, Obligation } from "./policy";

import { RejectedTarget } from "../ai-check-receipts";
import type { AiConfigurationService } from "../ai-configuration.service";
import { resolveAiFileIo } from "../ai-file-io";
import { redrawAfterSearch } from "../ai-dataset";
import { routeAiFailure, routedFailure } from "../ai-repair";
import { aiRunProfiles } from "../ai-run-profiles";
import { currentAiRuntime } from "../ai-runtime";
import { normalizeAiQualityPlan } from "../ai-testdata-quality";
import { AiError } from "../ai.types";
import { AiJobEntity } from "../ai.entity";
import { use } from "../graph/dependencies";
import { buildDraft } from "../graph/proposal-build";
import { drain } from "../graph/programs";
import { authorWave } from "../model/author-wave";
import { stableSnapshot, hashBytes, sourceRole } from "../graph/state";
import { check } from "../v2/schema";
import { ProblemType } from "../../problem/problem.entity";
import type { AiJobCoordinator } from "../ai-job-coordinator.service";

const active = new AsyncLocalStorage<Context>();
export const currentVerification = () => active.getStore();
type Role = Selected["name"];
type Drafts = Partial<Record<Role, Draft>>;
const text = (draft: Draft, key: string) => draft.proposal.files.find(f => f.name === key)?.code;
const fileOwner = (file: string): Role =>
  file === "quality-oracle" || file === "quality-small-make" || file.startsWith("quality-challenge-")
    ? "oracle"
    : file === "quality-alt-0"
      ? "alternative"
      : "solution";
const repairRole = (file: string): Author =>
  file === "make" || file === "quality-small-make"
    ? "generator"
    : file === "validator" || file === "checker"
      ? file
      : file.startsWith("quality-challenge-")
        ? "challenge"
        : fileOwner(file);
const nameFor = (role: string) => ({ solution: "std", generator: "make" })[role] ?? role;

export function applyDrafts(ctx: Context, drafts: Drafts, authored: Record<string, string>) {
  const { graph, snapshot, settings } = ctx;
  const { job } = graph.runner;
  const { state } = job;
  const { solution: main, oracle, alternative } = drafts;
  ctx.drafts = drafts;
  check(
    !!drafts.oracle.session &&
      drafts.oracle.session !== drafts.solution.session &&
      drafts.oracle.session !== drafts.alternative.session
  );
  const info = snapshot.judgeInfo;
  const { subtasks } = main.proposal;
  const { targets } = oracle.proposal;
  check(targets.length >= 1 && (!settings.subtasks || subtasks.length === settings.subtasks));
  const code = (key: string) => text(drafts[fileOwner(key)], key);
  state.plan = {
    subtasks,
    needsSpj: !!authored.checker,
    caseSensitive: true,
    outputComparison: "tokens",
    fileIo: resolveAiFileIo(info) ?? null,
    timeLimitMs: info.timeLimit || 1000,
    memoryLimitMiB: info.memoryLimit || 256
  };
  state.stdCode = code("std");
  // The published contestant interface can use named files. The generated reference always uses streams.
  state.stdFileIo = null;
  state.makeCode = code("make");
  state.validatorCode = authored.validator || code("validator");
  if (authored.checker) state.checkerCode = authored.checker;
  state.qualityPlan = normalizeAiQualityPlan(
    {
      version: 1,
      correctAlgorithms: [main.proposal.algorithm, alternative.proposal.algorithm],
      oracleMethod: oracle.proposal.algorithm,
      smallInputStrategy: oracle.proposal.smallInputStrategy,
      targets: targets.map(({ family, ...target }, i) => ({
        ...target,
        id: `target-${i}`,
        kind: family === "complexity" ? "slow" : "wrong"
      }))
    },
    subtasks
  );
  state.qualityArtifacts = {
    version: 1,
    smallMakeCode: code("quality-small-make"),
    oracleCode: code("quality-oracle"),
    alternatives: [{ id: "independent", code: code("quality-alt-0") }],
    challenges: state.qualityPlan.targets.map(({ id, kind, subtasks: applies, reason }, i) => ({
      id,
      kind,
      subtasks: applies,
      reason,
      code: code(`quality-challenge-${i}`)
    }))
  };
  ctx.families = targets.map(t => t.family);
  ctx.origins = [
    origin("solution", main, "std"),
    origin("oracle", oracle, "quality-oracle"),
    origin("alternative", alternative, "quality-alt-0")
  ];
  for (const draft of [main, oracle, alternative]) {
    for (const [key, out] of Object.entries(draft.files)) {
      check(hashBytes(code(key)) === out.ref.digest);
      graph.links[`src.${key}`] = out;
    }
  }
}

async function helper(ctx: Context, role: "validator" | "checker", source: string, draft?: Draft) {
  const { graph, snapshot, settings } = ctx;
  const { job } = graph.runner;
  const key = `src.${role}`;
  if (draft?.files[role]) graph.links[key] = draft.files[role];
  else await graph.value(key, role, Buffer.from(source), [use(graph.settings, "settings")], "snapshot");
  const parents = [use(graph.settings, "settings"), use(graph.links[key], role)];
  const { judgeInfo: info } = snapshot;
  const { profiles } = aiRunProfiles(
    ProblemType.Traditional,
    info,
    { timeLimitMs: info.timeLimit || 1000, memoryLimitMiB: info.memoryLimit || 256, needsSpj: role === "checker" },
    null,
    !!job.input.features.wholeProgram
  );
  const companion = ctx.supportValidator || (draft && text(draft, "validator"));
  const scope = {
    jobId: job.id,
    profiles,
    policy: policyFor(settings.choice).digest,
    revision: settings.revision,
    ...(role === "validator"
      ? { validatorCode: source, checker: { type: "tokens" as const, caseSensitive: true } }
      : { checkerCode: source, ...(companion && { validatorCode: companion }) })
  };
  const result = await helperEvidence(ctx, scope, parents);
  await finish(ctx, result);
}

type Correction = {
  file: string;
  obligation: Obligation;
  kind: string;
  early?: true;
  generationId?: string;
  redraw?: true;
};
export function route(error: unknown, ctx: Context, drafts: Drafts): Correction | null {
  const { job } = ctx.graph.runner;
  if (error instanceof RejectedTarget) return { file: error.role, obligation: "challenge", kind: error.reason };
  if (error instanceof Rejected) {
    const failed = error.report.obligations.find(
      o => o.outcome === "fail" && ["validator", "checker", "generator"].includes(o.route)
    );
    return failed ? { file: nameFor(failed.route), obligation: failed.id, kind: "controls" } : null;
  }
  if (error instanceof AiError && error.code === "AI_ARTIFACT_COMPILE_FAILED" && job.state.compileFailure)
    return { file: job.state.compileFailure.role, obligation: "compile", kind: "compile" };
  const failure = routedFailure(error);
  // Shared qualification returns one checked receipt with rejected IDs. The
  // graph resolves those IDs to the original file ordinal before throwing.
  const blocked = job.state.workflow?.blocking;
  if (
    error instanceof AiError &&
    error.code === "TESTDATA_QUALITY_GATE_FAILED" &&
    blocked?.kind === "qualification_failed" &&
    blocked.failureKind === "invalid_challenge" &&
    /^quality-challenge-[0-3]$/.test(blocked.role)
  ) {
    const slow = job.state.qualityArtifacts?.challenges[Number(blocked.role.slice(-1))]?.kind === "slow";
    return { file: blocked.role, obligation: "challenge", kind: slow ? "failed-small-case" : "missing-small-pass" };
  }
  if (error instanceof AiError && error.code === "AI_NOVEL_TARGET_REQUIRED" && blocked?.kind === "candidate_baseline") {
    const i = job.state.qualityArtifacts?.challenges.findIndex(c => c?.id === blocked.candidate);
    if (i >= 0) return { file: `quality-challenge-${i}`, obligation: "challenge", kind: "failed-sample" };
  }
  if (!failure) return null;
  if (failure.kind === "invalid_challenge" && /^quality-challenge-[0-3]$/.test(failure.role))
    return {
      file: failure.role,
      obligation: "challenge",
      kind: failure.expectedBasis === "official_sample" ? "failed-sample" : "invalid-challenge"
    };
  const owned = (k: string) => Object.values(drafts).find(d => d.files[k])?.files[k]?.ref.digest;
  const result = routeAiFailure(failure, {
    aiWritten: k => !!owned(k),
    programHash: owned,
    tutorialReference: false,
    customChecker: !!job.state.plan?.needsSpj
  });
  if (result.action !== "repair" || result.confirm) return null;
  return {
    file: result.role,
    obligation:
      failure.kind === "compile_error" ? "compile" : failure.kind === "validator_rejection" ? "legality" : "coverage",
    kind: failure.kind
  };
}

function change(draft: Draft, file: string, edit: Draft, redraw = false) {
  const prior = draft.proposal.files.find(f => f.name === file);
  if (!prior || (!redraw && prior.code === text(edit, file))) throw new AiError("AI_NO_PROGRESS");
  draft.reads ??= {};
  draft.reads[file] = [
    ...(draft.reads[file] || []),
    { author: repairRole(file), digest: draft.files[file].ref.digest }
  ];
  prior.code = text(edit, file);
  draft.files[file] = edit.files[file];
  if (draft.retained) delete draft.retained[file];
  draft.session = edit.session;
  if (["std", "quality-oracle", "quality-alt-0"].includes(file)) {
    draft.proposal.algorithm = edit.proposal.algorithm;
    draft.proposal.invariants = edit.proposal.invariants;
  }
}
async function recover(ctx: Context, authors: GoalAuthors, drafts: Drafts) {
  const { settings, graph } = ctx;
  const { job, artifacts, db } = graph.runner;
  const { original } = settings;
  const prior = await db.manager.findOneBy(AiJobEntity, {
    ownerId: job.ownerId,
    problemId: job.problemId,
    id: original.id
  });
  if (!prior || prior.revision !== original.revision || prior.state.verificationFailure?.source !== original.source)
    throw unproven();
  const { bytes, info } = await artifacts.read(
    { ownerId: job.ownerId, jobId: prior.id },
    prior.state.verificationInputs,
    "verifier"
  );
  check(info.role === "plan" && info.visibility === "holdout");
  const priorDrafts: Drafts = JSON.parse(bytes.toString());
  const key = nameFor(original.role);
  const isHelper = standalone(settings.choice);
  const owner = isHelper ? (original.role as Role) : fileOwner(key);
  const previous = priorDrafts[owner];
  check(previous.files[key].ref.digest === original.source && hashBytes(text(previous, key)) === original.source);
  const changed = await authors.request(owner, 0, {
    file: key,
    notice: { repair: [original.failure === "compile" ? "compile" : `${original.role}Controls`] },
    old: text(previous, key)
  });

  for (const [role, draft] of Object.entries(priorDrafts)) {
    for (const file of draft.proposal.files) {
      if (file.name === key) continue;
      const link = await graph.value(
        `src.${file.name}`,
        sourceRole(file.name),
        Buffer.from(file.code),
        [use(graph.settings, "settings")],
        "snapshot"
      );
      check(link.ref.digest === draft.files[file.name].ref.digest);
      draft.retained ??= {};
      draft.retained[file.name] = {
        jobId: prior.id,
        artifactId: draft.files[file.name].ref.id,
        session: draft.session
      };
      draft.files[file.name] = link;
    }
    drafts[role] = draft;
  }
  change(drafts[owner], key, changed);
}

export async function runVerified(
  data: Omit<Context, "settings" | "origins" | "families">,
  configuration: AiConfigurationService,
  coordinator: AiJobCoordinator,
  run: () => Promise<void>
) {
  const { graph, files, snapshot } = data;
  const { runner } = graph;
  const { db, job } = runner;
  const { bytes } = await runner.artifacts.read(runner.run, graph.settings.ref, "verifier");
  const settings: GoalSettings = JSON.parse(bytes.toString()).verification;
  const { choice } = settings;
  if (
    !settings ||
    settings.version !== 1 ||
    choice.goal !== job.input.task.goal ||
    settings.baseline !== job.input.verification.baseline ||
    controlDigest(choice) !== job.input.verification.controlDigest ||
    policyFor(choice).digest !== job.input.task.policy.verifier ||
    stableSnapshot(snapshot) !== stableSnapshot(graph.original)
  )
    throw unproven();
  const ctx: Context = { ...data, settings, origins: [], families: [] };
  const deadline =
    (job.input.settings?.attemptAt ?? settings.models[0]?.policy.startedAt ?? Date.now()) +
    job.input.task.budget.wallMs;
  const signal = AbortSignal.any(
    [currentAiRuntime()?.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))].filter(Boolean)
  );
  const authorize = async () => {
    signal.throwIfAborted();
    await runner.authorize();
    await checkActive(db.manager, job);
  };
  await authorize();
  if (job.state.testdataManifestId) {
    await active.run(ctx, run);
    return;
  }
  const authored: Record<string, string> = {};
  for (const [k, id] of Object.entries(settings.helper)) {
    const raw = await files.readObject(id, 262144);
    if (!raw.length || !Buffer.from(raw.toString()).equals(raw)) throw new AiError("AI_PROTOCOL_HELPER_UNSUPPORTED");
    authored[k] = raw.toString();
  }
  const authors = new GoalAuthors(
    {
      job,
      db,
      files,
      operations: runner.operations,
      artifacts: runner.artifacts,
      workspace: runner.workspace,
      execution: graph.execution,
      authorize
    },
    configuration,
    settings,
    signal
  );
  const builds: Promise<void>[] = [];
  const drafts: Drafts = {};
  const corrections: Correction[] = job.state.verificationCorrections ?? [];
  const restored = corrections.length;
  const max = job.input.task.budget.repairs;
  // The blind turn may precede the plan. A partially reviewed package can
  // have just one unreviewed example in a higher numbered subtask.
  const subtaskCount = () =>
    settings.subtasks ||
    drafts.solution?.proposal.subtasks?.length ||
    Math.max(
      1,
      ...(drafts.oracle?.proposal.cases ?? []).map(c => c.subtask),
      ...(choice.controls ?? []).map(c => c.subtask)
    );
  const classify = () =>
    labelQuestions(
      drafts.oracle?.proposal.cases,
      choice,
      subtaskCount() === 1 ? snapshot.samples[0]?.inputData : undefined
    ).map(x => x.question);
  if (settings.original) {
    await coordinator.checkpoint(job, "verification.repair", job.progress);
    await recover(ctx, authors, drafts);
  } else if (settings.parallel) {
    const names: Part[] = settings.models.map(m => m.name).filter(n => n !== "alternative" || !standalone(choice));
    if (settings.split) names.push("generator", "targets");
    if (names.length) await coordinator.checkpoint(job, `verification.${names[0]}`, job.progress);

    const stop = new AbortController();
    const drafting = AbortSignal.any([signal, stop.signal]);
    let checkpoint = Promise.resolve();
    try {
      const plan = {
        timeLimitMs: snapshot.judgeInfo.timeLimit || 1000,
        memoryLimitMiB: snapshot.judgeInfo.memoryLimit || 256,
        needsSpj: standalone(choice) ? artifact(choice) === "checker" : !!authored.checker
      };
      let votes: Draft;
      const label = async () => {
        const domains = publicDomains(snapshot, subtaskCount());
        const questions = classify().filter(q =>
          q.output !== undefined
            ? (!standalone(choice) && !!settings.helper.checker) || artifact(choice) === "checker"
            : !domains.has(q.subtask)
        );
        if (questions.length) {
          await runner.syncWorkspace();
          await coordinator.checkpoint(job, "verification.alternative", job.progress);
          votes = await authors.request("alternative", 0, undefined, questions);
        }
      };
      const completed = await authorWave(runner.run, drafting, names, async (part, wave) => {
        const draft = await authors.request(part, 0, undefined, undefined, wave);
        if (part === "oracle") drafts.oracle = draft;
        if (names.length === 1) return draft;
        // A definitive, receipted rejection can be corrected while unrelated
        // authors are still writing. Each first edit has a stable per-file ID.
        const correct = async (file: string) => {
          const { budget } = job.input.task;
          if (
            corrections.length >= max ||
            Math.min(budget.modelTurns, budget.tools) <= names.length + 1 + corrections.length
          )
            return;
          // Claim the slot synchronously. Serialize fenced saves so a slower
          // checkpoint cannot erase a peer's reservation after dispatch.
          const generationId = proposalId(draft.session, 1, file);
          corrections.push({ file, kind: "compile", obligation: "compile", early: true, generationId });
          job.state.verificationCorrections = corrections;
          checkpoint = checkpoint.then(() => coordinator.saveGraph(job));
          await checkpoint;
          wave.signal.throwIfAborted();
          const edit = await authors.request(writer(part), 1, {
            file,
            generationId,
            notice: { repair: ["compile"] },
            old: text(draft, file)
          });
          change(draft, file, edit);
          await buildDraft(graph, snapshot, edit, plan, wave.signal);
        };
        // On recovery apply the recorded edits first, before considering
        // any new rejection of the original programs.
        const work = restored
          ? Promise.resolve()
          : buildDraft(graph, snapshot, draft, plan, wave.signal, settings.split ? correct : undefined);
        work.catch(() => undefined);
        builds.push(work);
        if (settings.split) {
          // The oracle supplies the unlabelled questions. No other author
          // needs to finish before the independent vote can start.
          if (part === "oracle") {
            const voting = label();
            builds.push(voting);
            await Promise.all([work, voting]);
          } else await work;
        }
        return draft;
      });
      names.forEach((part, i) => {
        const draft = completed[i];
        const name = writer(part);
        if (part === name) drafts[name] = draft;
        else {
          const primary = drafts[name];
          check(primary.session === draft.session);
          primary.proposal.files.push(...draft.proposal.files);
          Object.assign(primary.files, draft.files);
          if (draft.reads) primary.reads = { ...primary.reads, ...draft.reads };
          if (part === "targets") primary.proposal.targets = draft.proposal.targets;
        }
      });
      if (!settings.split) await label();
      if (votes) {
        if (drafts.alternative) {
          check(drafts.alternative.session === votes.session);
          drafts.alternative.proposal.labels = votes.proposal.labels;
        } else drafts.alternative = votes;
      }
    } catch (error) {
      // A later request for blind labels can also decline the proposal.
      stop.abort(new AiError("JOB_CANCELLED"));
      await Promise.allSettled(builds);
      throw error;
    }
  } else
    for (const model of settings.models) {
      await coordinator.checkpoint(job, `verification.${model.name}`, job.progress);
      drafts[model.name] = await authors.request(
        model.name,
        0,
        undefined,
        model.name === "alternative" ? classify() : undefined
      );
    }
  ctx.drafts = drafts;
  ctx.supportValidator = authored.validator;
  ctx.step = async step => await coordinator.checkpoint(job, `verification.${step}`, job.progress);
  const solo = standalone(choice);
  if (corrections.length || solo) await drain(builds.splice(0));
  for (let i = 0; i < restored; i++) {
    const repair = corrections[i];
    const owner = solo ? (artifact(choice) as Role) : fileOwner(repair.file);
    const edit = await authors.request(owner, repair.early ? 1 : i + 1, {
      file: repair.file,
      generationId: repair.generationId,
      notice: { repair: [repair.obligation], ...(repair.obligation === "challenge" && { reason: repair.kind }) },
      old: text(drafts[owner], repair.file)
    });
    change(drafts[owner], repair.file, edit, !!repair.redraw);
  }
  for (;;) {
    const { state } = job;
    try {
      await authorize();
      await runner.syncWorkspace();
      state.verificationInputs = (
        await graph.value("verification.inputs", "plan", Buffer.from(JSON.stringify(drafts)), [
          use(graph.settings, "settings")
        ])
      ).ref;
    } catch (error) {
      await Promise.allSettled(builds);
      throw error;
    }
    delete state.verificationProof;
    delete state.verificationFailure;
    delete state.compileFailure;
    delete state.verificationReport;
    try {
      if (solo) {
        const role = artifact(choice) as "validator" | "checker";
        await helper(ctx, role, authored[role] || text(drafts[role], role), drafts[role]);
        await ctx.step("sealed");
      } else {
        applyDrafts(ctx, drafts, authored);
        try {
          await drain(builds.splice(0));
          await active.run(ctx, run);
        } finally {
          if (ctx.pending) await Promise.allSettled([ctx.pending.result, ctx.pending.existing?.result]);
          delete ctx.pending;
        }
      }
      return;
    } catch (error) {
      await Promise.allSettled(builds.splice(0));
      signal.throwIfAborted();
      if (
        !(error instanceof AiError) ||
        [
          "JOB_CANCELLED",
          "JOB_LEASE_LOST",
          "OPERATION_LEASE_LOST",
          "AI_SCORING_REVIEW_REQUIRED",
          "AI_ALLOCATION_REVIEW_REQUIRED",
          "PERMISSION_DENIED",
          "PROBLEM_CHANGED_DURING_AI",
          "OPERATION_DEPENDENCY_CONFLICT"
        ].includes(error.code) ||
        state.testdataManifestId
      )
        throw error;
      if (error instanceof Missing) {
        state.verificationReport = {
          state: "inconclusive",
          similar: false,
          coverage: [],
          targets: [],
          changes: null,
          helper: null,
          obligations: [{ id: error.obligation, outcome: "inconclusive", evidence: [], missing: error.missing }]
        };
        await coordinator.saveGraph(job);
        throw error;
      }
      const next = route(error, ctx, drafts);
      const owner = solo ? (artifact(choice) as Role) : next ? fileOwner(next.file) : null;
      const draft = drafts[owner];
      const source = draft?.files[next?.file]?.ref.digest;
      const target = next?.obligation === "challenge";
      const blocked =
        !source ||
        corrections.length >= max ||
        corrections.filter(r => r.file === next.file && r.obligation === next.obligation).length >=
          (target || next.kind === "controls" ? 1 : job.input.task.budget.repeatedFailures) ||
        (choice.repair && next.file !== nameFor(choice.repair.artifact));
      if (blocked || target) {
        if (source)
          state.verificationFailure = { role: repairRole(next.file), file: next.file, owner, source, kind: next.kind };
        state.verificationReport ??= {
          state: "inconclusive",
          similar: false,
          coverage: [],
          targets: [],
          changes: null,
          helper: null,
          obligations: next
            ? [
                {
                  id: next.obligation,
                  outcome: "fail",
                  evidence: ["derived"],
                  ...(target && { missing: `${next.file}-${next.kind}` })
                }
              ]
            : []
        };
      }
      const review = async (): Promise<never> => {
        await coordinator.saveGraph(job);
        throw new AiError("AI_REVIEW_REQUIRED");
      };
      if (blocked) await review();
      await ctx.step("repair");
      const notice =
        error instanceof Rejected
          ? verificationView(error.report, { kind: "prompt", author: repairRole(next.file) })
          : { repair: [next.obligation], ...(target && { reason: next.kind }) };
      const edit = await authors.request(owner, corrections.length + 1, {
        file: next.file,
        notice,
        old: text(draft, next.file)
      });
      if (target && text(draft, next.file) === text(edit, next.file)) await review();
      if (redrawAfterSearch(job, next.file, next.kind)) next.redraw = true;
      change(draft, next.file, edit, next.redraw);
      if (target && state.workflow) delete state.workflow.blocking;
      corrections.push(next);
      state.verificationCorrections = corrections;
      // The graph fingerprints each target with all shared builds. Replacing
      // one challenge invalidates only its own qualification, new draws all.
      if (next.redraw) {
        delete state.graphShared;
        graph.qualified.clear();
      }
      await coordinator.saveGraph(job);
    }
  }
}
