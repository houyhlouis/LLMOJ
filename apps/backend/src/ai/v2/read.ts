import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, In } from "typeorm";

import { authorizedHead, hasJobActions, unchangedProgress, type Head } from "./access";
import { statusView, unchangedView, artifactView, verificationView, type RetryChoice, type JobView } from "./views";
import { ref, eventPayload, obligation, type EventPayload, type JobScope } from "./contracts";

import { visibleValidation } from "../ai-authoring-validation";
import { AiJobEntity } from "../ai.entity";
import { AiJobCoordinator } from "../ai-job-coordinator.service";
import { AiWorkflowService } from "../ai-workflow.service";
import { AiUsageService } from "../ai-usage.service";
import { AiReservationEntity } from "../ai-reservation.entity";
import { AiJobEventEntity } from "../observability/ai-job-event.entity";
import { AiEventLog } from "../events/event-log";
import { phaseOf } from "../events/phase";
import { StopRow } from "../events/stopping";
import { AiOperationEntity } from "../operation/operation.entity";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import { sourceRole } from "../graph/state";
import { sameRef, toArtifact, visible } from "../artifact/artifact-store";
import { AiVerificationReceiptEntity } from "../ai-verification-receipt.entity";
import { AiObservationEntity } from "../ai-observation.entity";
import { unverifiedPublication } from "../ai-publication";
import { AiError } from "../ai.types";
import { safeRole } from "../ai-evidence-policy";
import { FileService } from "../../file/file.service";
import { evidence, progress as solutionProgress, resources, standalone } from "../agent/evidence";
import { SolutionResult } from "../agent/result";
import type { UserEntity } from "../../user/user.entity";

export function jobScope(head: Head): JobScope {
  return { jobId: head.id, ownerId: head.ownerId };
}
const identity = ({ id, revision }: Head) => ({ version: 1, id, revision });
const count = (n: unknown) => (n != null && Number.isSafeInteger(Number(n)) && Number(n) >= 0 ? Number(n) : null);
/** What the generation step saved when it ended. The cases made so far are progress and install nothing. */
const generationResult = "JSON_VALUE(j.state,'$.generated.count')";
const generatedCount = `COALESCE(${generationResult},JSON_VALUE(j.projection,'$.generated'),JSON_VALUE(j.state,'$.caseProgress.generated'))`;

export async function reservations(db: Pick<DataSource, "createQueryBuilder">, scope: JobScope) {
  const row = await db
    .createQueryBuilder(AiReservationEntity, "r")
    .select("COALESCE(SUM(r.tokens),0)", "heldTokens")
    .addSelect("COALESCE(SUM(r.settledAt IS NULL),0)", "outstanding")
    .where({ ...scope })
    .getRawOne();
  return { heldTokens: Number(row.heldTokens), outstanding: Number(row.outstanding) };
}

export function optionsFor(job: AiJobEntity, workflow: Pick<AiWorkflowService, "retryOptions" | "repairRoles">) {
  if (job.action === "solve" || job.action === "verify") return [];
  if (job.status !== "failed" || job.error?.startsWith("AI_ALLOCATION_REVIEW_REQUIRED")) return [];
  const options: RetryChoice[] = [];
  if (!/^(CANDIDATE_REGENERATION_REQUIRED|AI_SCORING_REVIEW_REQUIRED|AI_REPAIR_REVIEW_REQUIRED)/.test(job.error || ""))
    options.push({ mode: "continue" });
  for (const mode of workflow.retryOptions(job)) {
    if (mode !== "repair") options.push({ mode });
    else for (const role of workflow.repairRoles(job)) if (safeRole(role)) options.push({ mode, role });
  }
  return options.slice(0, 64);
}

export function summarizeStop(result: JobView["cancellation"], head: Head): JobView["cancellation"] {
  if (head.status !== "cancelled") return null;
  return (
    result ?? {
      state: "unknown",
      facts: [],
      fence: null,
      provider: "unknown",
      remote: "unknown",
      cleanup: false,
      settled: false
    }
  );
}

export function summaryPhase(
  head: Head,
  step: string,
  error: string,
  publication: JobView["publication"],
  paused: boolean,
  models: number,
  judges: number
) {
  const phase = phaseOf(head.status, step, error);
  if (publication.state === "pending" && head.status === "completed")
    return { phase: "review", obligation: "review", blocker: "review" };
  if (head.status === "queued" && paused) return { ...phase, blocker: "configuration" };
  if (head.status === "running" && judges && (head.action === "solve" || head.action === "verify"))
    return { ...phase, phase: "wait-tool", blocker: "judge" };
  if (head.status === "running" && models && !judges && ["prepare", "develop"].includes(phase.phase))
    return { ...phase, phase: "wait-model", blocker: "provider" };
  return phase;
}

@Injectable()
export class AiJobReader {
  readonly log: AiEventLog;
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly coordinator: AiJobCoordinator,
    private readonly workflow: AiWorkflowService,
    private readonly usage: AiUsageService,
    private readonly files: FileService
  ) {
    this.log = new AiEventLog(db);
  }

  head(user: UserEntity, id: string, purpose?: "progress") {
    return authorizedHead(this.db, this.coordinator, user, id, false, purpose);
  }

  async read(user: UserEntity, id: string, revision?: number) {
    const readOnce = async () => {
      const head = await this.head(user, id, "progress");
      if (unchangedProgress(head, revision)) return unchangedView.parse({ ...identity(head), unchanged: true });
      const snapshot = await this.snapshot(head);
      const fresh = await this.head(user, id, "progress");
      if (fresh.progressOnly !== head.progressOnly) throw new AiError("STALE_REVISION");
      return snapshot;
    };
    for (let retry = 0; ; retry++) {
      try {
        // eslint-disable-next-line no-await-in-loop -- A moving head needs a fresh authorized read.
        return await readOnce();
      } catch (error) {
        if (retry >= 2 || !(error instanceof AiError && error.code === "STALE_REVISION")) throw error;
      }
    }
  }

  private async publication(head: Head, row: { manifest?: string; result?: string }) {
    const state = { testdataManifestId: row.manifest, generated: row.result != null };
    const proof =
      (row.manifest ? (await this.workflow.publications([{ ...head, state }])).get(head.id) : null) ??
      unverifiedPublication(state);
    return proof.publication;
  }

  /** Cleanup and metering can advance the revision immediately after the fence commits.
   * Read the revision and stop receipt together, without a second revision precondition. */
  async stopReceipt(user: UserEntity, id: string) {
    const head = await this.head(user, id);
    const row = await this.db
      .createQueryBuilder(AiJobEntity, "j")
      .leftJoin(StopRow, "s", "s.jobId=j.id AND s.kind='stop'")
      .select("j.revision", "revision")
      .addSelect("j.status", "status")
      .addSelect("JSON_VALUE(j.state,'$.testdataManifestId')", "manifest")
      .addSelect(generationResult, "result")
      .addSelect("COALESCE(JSON_EXTRACT(s.payload,'$.result'),JSON_EXTRACT(j.state,'$.stop'))", "receipt")
      .where({ id, ownerId: head.ownerId })
      .getRawOne();
    if (!row) throw new AiError("NO_SUCH_JOB");
    const { revision, status, receipt } = row;
    return {
      revision,
      status,
      cancellation: summarizeStop(typeof receipt === "string" ? JSON.parse(receipt) : receipt, head),
      publication: await this.publication(head, row)
    };
  }

  private async material(head: Head) {
    const row = await this.db
      .createQueryBuilder(AiJobEntity, "j")
      .select("j.step", "step")
      .addSelect("LEFT(j.error,96)", "error")
      .addSelect("j.createdAt", "createdAt")
      .addSelect("j.updatedAt", "updatedAt")
      .addSelect("JSON_VALUE(j.input,'$.task.goal')", "goal")
      .addSelect("JSON_VALUE(j.input,'$.engine')", "engine")
      .addSelect("JSON_VALUE(j.input,'$.verification.goal')", "verificationGoal")
      .addSelect(
        "COALESCE(JSON_VALUE(j.input,'$.task.budget.modelTurns'),JSON_VALUE(j.input,'$.settings.workflowBudget.limits.turns'))",
        "turns"
      )
      .addSelect(
        "COALESCE(JSON_VALUE(j.input,'$.settings.attemptSeconds')*1000,JSON_VALUE(j.input,'$.task.budget.wallMs'),JSON_VALUE(j.input,'$.settings.workflowBudget.limits.wallSeconds')*1000)",
        "wall"
      )
      .addSelect("JSON_VALUE(j.state,'$.testdataManifestId')", "manifest")
      .addSelect("JSON_EXTRACT(j.state,'$.authoringValidation')", "validation")
      .addSelect("JSON_EXTRACT(j.state,'$.completed')", "completed")
      .addSelect("JSON_VALUE(j.input,'$.workflow')", "workflow")
      .addSelect("JSON_VALUE(j.input,'$.authoring')", "authoring")
      .addSelect("JSON_VALUE(j.input,'$.skipTutorial')", "skipTutorial")
      .addSelect(
        "COALESCE(JSON_VALUE(j.state,'$.reviewBeforeInstall'),JSON_VALUE(j.input,'$.candidatePreview'))",
        "review"
      )
      .addSelect("JSON_VALUE(j.state,'$.caseAllocation.count')", "planned")
      .addSelect(generatedCount, "generated")
      .addSelect(generationResult, "result")
      .addSelect(
        "COALESCE(JSON_VALUE(j.state,'$.generated.count'),JSON_VALUE(j.projection,'$.qualified'),JSON_VALUE(j.state,'$.caseProgress.qualified'))",
        "qualified"
      )
      .where({ id: head.id, ownerId: head.ownerId, revision: head.revision })
      .getRawOne();
    if (!row) throw new AiError("STALE_REVISION");
    return { ...row, publication: await this.publication(head, row) };
  }

  async job(head: Head) {
    const job = await this.db.manager.findOneBy(AiJobEntity, {
      id: head.id,
      ownerId: head.ownerId,
      revision: head.revision
    });
    if (!job) throw new AiError("STALE_REVISION");
    return job;
  }

  private async milestones(head: Head) {
    const rows = await this.db
      .createQueryBuilder(AiJobEventEntity<EventPayload>, "e")
      .select("JSON_VALUE(e.payload,'$.phase')", "phase")
      .addSelect("MIN(e.createdAt)", "at")
      .where({ jobId: head.id, kind: "phase" })
      .andWhere("e.expiresAt>CURRENT_TIMESTAMP(3)")
      .andWhere(
        "(JSON_VALUE(e.payload,'$.attempt')=:attempt OR (JSON_VALUE(e.payload,'$.phase')='admitted' AND JSON_VALUE(e.payload,'$.attempt')=:queued))",
        { attempt: head.attempt, queued: head.attempt - 1 }
      )
      .groupBy("JSON_VALUE(e.payload,'$.phase')")
      .orderBy("MIN(e.id)", "ASC")
      .limit(16)
      .getRawMany();
    return rows.map(({ phase, at }) => ({ phase, at: new Date(at).toISOString() }));
  }

  async snapshot(head: Head): Promise<JobView> {
    const scope = jobScope(head);
    const cursor = await this.log.latest(scope);
    const row = await this.material(head);
    const { paused } = await this.coordinator.policy();
    const totals = (await this.usage.jobTotals(head.ownerId, [head.id])).get(head.id);
    const held = await reservations(this.db, scope);
    const resume =
      !head.progressOnly && head.status === "failed" ? optionsFor(await this.job(head), this.workflow) : [];
    const ops =
      row.engine === "graph" && head.status === "running"
        ? await this.db.manager.find(AiOperationEntity, {
            where: { ...scope, status: In(["running", "claimed", "ready"]) },
            select: ["kind", "status"]
          })
        : [];
    const models = ops.filter(r => r.kind === "model").length;
    const judges = ops.filter(r => r.kind === "judge").length;
    const stop =
      head.status === "cancelled" ? await this.db.manager.findOneBy(StopRow, { jobId: head.id, kind: "stop" }) : null;
    const savedStop = head.status === "cancelled" && !stop ? (await this.job(head)).state.stop : null;
    const current = summaryPhase(
      head,
      row.manifest && row.step === "testdata.upload" ? "testdata.sealed" : row.step,
      row.error,
      row.publication,
      paused,
      models,
      judges
    );
    const progress =
      head.status === "running"
        ? await this.db.manager.findOne(AiJobEventEntity<EventPayload>, {
            where: { jobId: head.id, kind: "progress" },
            order: { id: "DESC" }
          })
        : null;
    const event = progress ? eventPayload.parse(progress.payload) : null;
    const generated =
      event?.kind === "progress" && event.attempt === head.attempt && event.obligation === "final"
        ? event.count
        : count(row.generated);
    const readJson = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value);
    const completed = readJson(row.completed);
    const dataWork =
      !head.progressOnly &&
      ["import", "all", "testdata"].includes(head.action) &&
      !["metadata_only", "draft_only"].includes(row.workflow) &&
      Number(row.authoring) === 1 &&
      Array.isArray(completed);
    return statusView.parse({
      ...(!head.progressOnly &&
        row.validation && {
          authoringValidation: visibleValidation({ authoringValidation: readJson(row.validation) })
        }),
      ...(dataWork && {
        dataWork: {
          metadata: ["source", "translate", "tags", "difficulty"].filter(key => completed.includes(key)),
          tutorialWaiting:
            head.action !== "testdata" &&
            !["1", "true"].includes(String(row.skipTutorial)) &&
            !completed.includes("tutorial") &&
            !completed.includes("testdata"),
          approval: ["1", "true"].includes(String(row.review)) ? "review" : "automatic"
        }
      }),
      ...identity(head),
      ...(standalone(head) && { solution: await solutionProgress(this.db, await this.job(head)) }),
      unchanged: false,
      cursor,
      problemId: head.problemId,
      status: head.status,
      attempt: head.attempt,
      action: head.action,
      goal:
        row.goal ??
        (head.action === "testdata"
          ? (row.verificationGoal ?? "data")
          : head.action === "all"
            ? "complete"
            : ["import", "tutorial", "solve", "verify"].includes(head.action)
              ? head.action
              : "metadata"),
      engine: row.verificationGoal || ["solve", "verify"].includes(head.action) ? "hybrid" : (row.engine ?? "legacy"),
      phase: current.phase,
      blocker: current.blocker ?? null,
      obligation: current.obligation ?? null,
      milestones: await this.milestones(head),
      publication: row.publication,
      paused,
      counters: { planned: count(row.planned), qualified: count(row.qualified), generated, models, judges },
      budget: {
        generations: totals?.generations ?? null,
        polls: totals?.polls ?? null,
        inputTokens: totals?.inputTokensReported ? totals.inputTokens : null,
        outputTokens: totals?.outputTokensReported ? totals.outputTokens : null,
        unreported: totals?.unreported ?? null,
        ...held,
        maxTurns: count(row.turns),
        maxWallMs: count(row.wall)
      },
      cancellation: summarizeStop(stop?.payload.result ?? savedStop, head),
      canCancel: !head.progressOnly && hasJobActions(head),
      resume,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString()
    });
  }

  async artifacts(user: UserEntity, id: string) {
    const head = await this.head(user, id);
    const scope = jobScope(head);
    const job = await this.job(head);
    const rows = await this.db.manager.find(AiArtifactEntity, {
      where: { ...scope, visibility: In(["author", "development", "public"]) },
      take: 129,
      order: { createdAt: "DESC", id: "DESC" }
    });
    const artifacts: Array<{ role: string; ref: unknown; bytes: number; availability: string; expiresAt: string }> =
      rows
        .filter(r => visible(r, "author"))
        .map(row => {
          const info = toArtifact(row);
          return {
            role: info.role,
            ref: info.ref,
            bytes: info.size,
            availability: row.expiresAt && +row.expiresAt <= Date.now() ? "expired" : "retained",
            expiresAt: info.expiresAt
          };
        });
    const inventory = (role: string, availability: string) =>
      artifacts.push({ role, ref: null, bytes: null, availability, expiresAt: null });
    if (job.input.engine === "graph") {
      // A protected program contributes only an availability flag for its already-known role.
      const links = job.state.graphLinks ?? {};
      const current = Object.keys(links)
        .filter(
          name =>
            name.startsWith("src.") && !["src.manager", "src.interactor"].includes(name) && safeRole(name.slice(4))
        )
        .map(name => ({ role: sourceRole(name.slice(4)), handle: ref.parse(links[name].ref) }));
      const sources = current.length
        ? await this.db.manager.find(AiArtifactEntity, { where: { ...scope, id: In(current.map(c => c.handle.id)) } })
        : [];
      for (const { role, handle } of current) {
        const row = sources.find(r => r.id === handle.id && r.role === role && sameRef(r, handle));
        if (row && visible(row, "author")) continue;
        inventory(role, !row ? "missing" : row.expiresAt && +row.expiresAt <= Date.now() ? "expired" : "retained");
      }
    } else {
      for (const key of ["std", "make", "checker", "validator", "grader", "interactor", "manager"])
        if (job.state?.[`${key}Code`])
          inventory(key === "std" ? "solution" : key === "make" ? "generator" : key, "legacy");
      const quality = job.state?.qualityArtifacts;
      if (quality?.oracleCode) inventory("oracle", "legacy");
      if (quality?.smallMakeCode) inventory("small-generator", "legacy");
      for (const item of quality?.alternatives ?? []) if (item?.code) inventory("alternative", "legacy");
      for (const item of quality?.challenges ?? []) if (item?.code) inventory("challenge", "legacy");
    }
    await this.head(user, id);
    return artifactView.parse({
      ...identity(head),
      expired: !!job.state?.graphRetired,
      artifacts: artifacts.slice(0, 128),
      truncated: artifacts.length > 128
    });
  }

  async solution(user: UserEntity, id: string, digest: string) {
    const head = await this.head(user, id);
    const job = await this.job(head);
    const data = await new SolutionResult(this.db, this.files, job).accepted(digest);
    if ((await this.head(user, id)).revision !== head.revision) throw new AiError("STALE_REVISION");
    return data;
  }

  async verification(user: UserEntity, id: string) {
    const head = await this.head(user, id);
    const row = await this.material(head);
    const job = await this.job(head);
    const quality = job.state?.generated?.qualityValidation ?? job.state?.qualityValidation;
    const kinds = ["build", "run", "comparison", "operation", "storage", "proof.qualification", "proof.final"];
    const receipts = await this.db
      .createQueryBuilder(AiVerificationReceiptEntity, "r")
      .select("r.kind", "kind")
      .addSelect("SUM(r.outcome='pass')", "passed")
      .addSelect("SUM(r.outcome='fail')", "failed")
      .addSelect("SUM(r.outcome='inconclusive')", "inconclusive")
      .addSelect("SUM(r.fresh=1)", "fresh")
      .where({ jobId: id, kind: In(kinds) })
      .groupBy("r.kind")
      .orderBy("r.kind")
      .getRawMany();
    const observations = await this.db
      .createQueryBuilder(AiObservationEntity, "o")
      .select("COUNT(*)", "total")
      .addSelect("SUM(o.evidence='expired' OR o.expiresAt<=CURRENT_TIMESTAMP(3))", "expired")
      .where({ jobId: id })
      .getRawOne();
    const legacy = ["testdata", "all", "import"].includes(head.action)
      ? ["plan", "generator", "solution", "samples", "qualification", "publication"]
      : head.action === "tutorial"
        ? ["tutorial"]
        : ["metadata"];
    const solution = standalone(head) ? await evidence(this.db, this.files, job) : null;
    const differential = count(solution?.differential?.compared ?? quality?.fuzzPassed);
    const result = verificationView.parse({
      ...identity(head),
      ...(standalone(head) && { solution, resources: await resources(this.db, job) }),
      publication: row.publication,
      expired: !!job.state?.graphRetired,
      obligations: (job.input.task?.obligations ?? legacy).map(o => obligation.parse(o)),
      coverage: {
        planned: count(row.planned),
        generated: count(row.generated),
        qualified: count(row.qualified),
        differential,
        targets: count(quality?.challengeCount),
        detected: count(quality?.challengesKilled)
      },
      agreement:
        solution?.assurance === "protocol" ||
        solution?.assurance === "independent-small" ||
        (differential > 0 && job.state?.generated?.qualityValidation?.alternativeCount > 0)
          ? "passed"
          : /^AI_.*DISAGREEMENT/.test(row.error)
            ? "failed"
            : "unknown",
      receipts: receipts.map(r => ({
        kind: r.kind.replace(/^proof\./, ""),
        passed: Number(r.passed),
        failed: Number(r.failed),
        inconclusive: Number(r.inconclusive),
        fresh: Number(r.fresh)
      })),
      evidence: {
        retained: Number(observations.total) - Number(observations.expired),
        expired: Number(observations.expired)
      }
    });
    await this.head(user, id);
    return result;
  }
}
