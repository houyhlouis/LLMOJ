import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { aiContractDigest } from "@libreoj/judge-protocol";
import { DataSource, EntityManager, MoreThan } from "typeorm";

import { AiJobReader, jobScope, optionsFor, reservations } from "./read";
import { cancelResult, retryPreview, retryResult, type RetryChoice, type RetryRequest } from "./views";

import { reviewBeforeInstall, mayAddReview } from "../ai-candidate-comparisons";
import { AiJobCoordinator } from "../ai-job-coordinator.service";
import { AiWorkflowService } from "../ai-workflow.service";
import { AiResponseCheckpointEntity } from "../ai-usage.entity";
import { AiOperationEntity } from "../operation/operation.entity";
import { AiJobEventEntity } from "../observability/ai-job-event.entity";
import { stepObligation } from "../events/phase";
import type { RetryReceipt } from "../events/lifecycle";
import { AiError } from "../ai.types";
import type { Publication } from "../ai-publication";
import type { AiJobEntity } from "../ai.entity";
import { UserPrivilegeType } from "../../user/user-privilege.service";
import type { UserEntity } from "../../user/user.entity";
import type { ProblemEntity } from "../../problem/problem.entity";

type Plan = Awaited<ReturnType<AiWorkflowService["planRetry"]>>;
export class JobFinished extends AiError {
  constructor(readonly publication: Publication) {
    super("JOB_FINISHED");
  }
}

export function previewFor(
  job: AiJobEntity,
  choice: RetryChoice,
  plan: Plan,
  journal: Pick<AiResponseCheckpointEntity, "requestHash" | "lifecycle" | "terminalStatus" | "generationId">[],
  blocked: string[],
  heldTokens: number
) {
  const { preview, basis } = plan;
  const obligations = (steps: { step: string }[]) => [
    ...new Set(steps.map(s => stepObligation(s.step)).filter(Boolean))
  ];
  const repeat = obligations(preview.repeats);
  const keep = obligations(preview.reuses).filter(o => !repeat.includes(o));
  const uncertain = new Set([
    ...blocked,
    ...journal.filter(c => c.lifecycle === "dispatching" || c.terminalStatus === "expired").map(c => c.requestHash)
  ]).size;
  const resumable = journal.filter(c => c.lifecycle === "pending").length;
  const estimate = preview.newGenerations;
  const paid = {
    minimum: resumable ? 0 : estimate.ordinary.min,
    ordinary: estimate.ordinary.max,
    maximum: Math.max(estimate.maximum, uncertain),
    uncertain,
    resumable,
    heldTokens
  };
  const review = choice.mode === "replace-scoring" ? job.state.scoringReview : null;
  if (
    choice.mode === "replace-scoring" &&
    (!review ||
      review.proposedDigest !== aiContractDigest(review.proposed) ||
      review.currentDigest !== aiContractDigest(review.current))
  )
    throw new AiError("RETRY_PREVIEW_CHANGED");
  const base = {
    version: 1,
    id: job.id,
    revision: job.revision,
    choice,
    attemptSeconds: preview.attemptSeconds ?? null,
    keep,
    repeat,
    ...(preview.requestMatch && { requestMatch: preview.requestMatch }),
    ...(["import", "all", "testdata"].includes(job.action) && {
      approval: reviewBeforeInstall(job) || choice.review === "required" ? "review" : "automatic",
      ...(mayAddReview(job) && { canAddReview: true })
    }),
    paid,
    ...(review && { proposedDigest: review.proposedDigest })
  };
  return retryPreview.parse({
    ...base,
    previewDigest: aiContractDigest({ base, ownerId: job.ownerId, basis, preview, journal, blocked })
  });
}

@Injectable()
export class AiJobActions {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly reader: AiJobReader,
    private readonly coordinator: AiJobCoordinator,
    private readonly workflow: AiWorkflowService
  ) {}

  private async plan(
    job: AiJobEntity,
    problem: ProblemEntity,
    manager: EntityManager,
    user: UserEntity,
    choice: RetryChoice
  ) {
    await this.coordinator.requirePrivilege(user, UserPrivilegeType.ViewSite, manager);
    await this.coordinator.assertJobAccess(user, job, manager, problem);
    await this.coordinator.assertEvidenceRead(user, manager);
    if ((await this.coordinator.policy(manager)).paused) throw new AiError("AI_PAUSED");
    if (!optionsFor(job, this.workflow).some(c => c.mode === choice.mode && c.role === choice.role))
      throw new AiError("INVALID_RETRY_MODE");
    if (choice.review && !mayAddReview(job)) throw new AiError("INVALID_RETRY_MODE");
    const scope = jobScope(job);
    const plan = await this.workflow.planRetry(
      job,
      problem,
      manager,
      choice.mode === "continue" ? undefined : choice.mode,
      choice.role,
      true
    );
    if (choice.review === "required") plan.state.reviewBeforeInstall = true;
    const journal = await manager.find(AiResponseCheckpointEntity, {
      where: scope,
      select: ["requestHash", "lifecycle", "terminalStatus", "generationId"],
      order: { requestHash: "ASC" }
    });
    const blocked = await manager.find(AiOperationEntity, {
      where: { ...scope, status: "blocked", outcome: "uncertain" },
      select: ["logicalKey"],
      order: { logicalKey: "ASC" }
    });
    const { heldTokens } = await reservations(manager, scope);
    return {
      state: plan.state,
      preview: previewFor(
        job,
        choice,
        plan,
        journal,
        blocked.map(o => o.logicalKey),
        heldTokens
      )
    };
  }

  async preview(user: UserEntity, id: string, choice: RetryChoice) {
    const head = await this.reader.head(user, id);
    if (head.status !== "failed") throw new AiError("JOB_NOT_FAILED");
    const job = await this.reader.job(head);
    return await this.coordinator.previewRequeue(
      user,
      job,
      async (current, problem, manager, owner) => (await this.plan(current, problem, manager, owner, choice)).preview
    );
  }

  private async replay(id: string, request: RetryRequest) {
    const row = await this.db
      .createQueryBuilder(AiJobEventEntity<RetryReceipt>, "e")
      .where({ jobId: id, kind: "retry", expiresAt: MoreThan(new Date()) })
      .andWhere("JSON_VALUE(e.payload,'$.previewDigest')=:digest", { digest: request.previewDigest })
      .getOne();
    const receipt = row?.payload;
    if (
      !receipt ||
      receipt.expectedRevision !== request.expectedRevision ||
      receipt.mode !== request.mode ||
      receipt.role !== request.role
    )
      return null;
    return retryResult.parse({
      version: 1,
      id,
      revision: receipt.revision,
      queued: true,
      previewDigest: request.previewDigest
    });
  }

  async retry(user: UserEntity, id: string, request: RetryRequest) {
    const head = await this.reader.head(user, id);
    const { expectedRevision, previewDigest, ...choice } = request;
    if (head.revision !== expectedRevision) {
      const prior = await this.replay(id, request);
      if (prior) return prior;
      throw new AiError("STALE_REVISION");
    }
    const job = await this.reader.job(head);
    try {
      await this.coordinator.requeue(
        user,
        job,
        async (current, problem, manager, owner) => {
          if (current.revision !== expectedRevision) throw new AiError("STALE_REVISION");
          const { state, preview } = await this.plan(current, problem, manager, owner, choice);
          if (preview.previewDigest !== previewDigest) throw new AiError("RETRY_PREVIEW_CHANGED");
          const review = choice.mode === "replace-scoring" ? current.state.scoringReview : null;
          await this.coordinator.recordAiAudit(
            owner,
            "job.retry",
            current,
            {
              retryFrom: choice.mode,
              ...(choice.review && { review: choice.review }),
              previewDigest,
              ...(choice.role ? { role: choice.role } : {}),
              ...(review ? { scoringFrom: review.currentDigest, scoringTo: review.proposedDigest } : {})
            },
            manager
          );
          return state;
        },
        ["failed"],
        request
      );
    } catch (error) {
      const latest = await this.reader.head(user, id);
      const prior = await this.replay(id, request);
      if (prior) return prior;
      if (latest.revision !== expectedRevision) throw new AiError("STALE_REVISION");
      throw error;
    }
    this.coordinator.wake();
    return retryResult.parse({ version: 1, id, revision: expectedRevision + 1, queued: true, previewDigest });
  }

  async cancel(user: UserEntity, id: string, expectedRevision: number, attempt?: number) {
    await this.reader.head(user, id);
    try {
      await this.coordinator.cancel(user, id, expectedRevision, attempt);
    } catch (error) {
      if (!(error instanceof AiError && error.code === "JOB_FINISHED")) throw error;
      throw new JobFinished((await this.reader.stopReceipt(user, id)).publication);
    }
    return cancelResult.parse({ version: 1, id, ...(await this.reader.stopReceipt(user, id)) });
  }
}
