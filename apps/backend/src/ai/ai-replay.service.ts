import { Injectable } from "@nestjs/common";

import { aiContractDigest, parseAiReplayRuns } from "@libreoj/judge-protocol";

import { AI_JOB_ACTION_TTL } from "./ai-job-action.entity";
import { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import { AiEvidenceService, AiObservationView, evidenceObject } from "./ai-evidence.service";
import { evidenceOrigin, protectedOrigin } from "./ai-evidence-policy";
import { AiExecutionService, AiReplayTransfer } from "./ai-execution.service";
import { AiJobCoordinator } from "./ai-job-coordinator.service";
import { projectJob } from "./ai-job-view";
import { recordExecutionWork, recordObjectBytes } from "./ai-job-metrics";
import { currentExecution } from "./ai-operation";
import {
  AiReplayPlan,
  AiReplayRecord,
  AiReplayUnsupported,
  jobProgram,
  replayPlan,
  replayRevision,
  replayStatus
} from "./ai-replay";
import { AiWorkflowService } from "./ai-workflow.service";
import { AiObservationEntity } from "./ai-observation.entity";

import { logger } from "../logger";
import { ProblemEntity, ProblemType } from "../problem/problem.entity";
import { UserEntity } from "../user/user.entity";

/** Whether a failure can be replayed now, and why not. */
export type AiReplayAvailability =
  { available: true } | { available: false; reason: AiReplayUnsupported | "JOB_ACTIVE" | "NO_PROBLEM" };

/**
 * Replays of kept failures (review Part III, H01/W03), for the job's owner: the failure's exact kept bytes, run again
 * with the same check where the job's programs run (the local AI runner or a judge machine), a few times. Each replay
 * is kept with its failure: whether it reproduced, with the programs (and profiles) as they were or as they are now.
 * A replay changes nothing of the job or the problem.
 */
@Injectable()
export class AiReplayService {
  constructor(
    private readonly coordinator: AiJobCoordinator,
    private readonly evidence: AiEvidenceService,
    private readonly execution: AiExecutionService,
    private readonly workflow: AiWorkflowService
  ) {}

  private plan(
    job: AiJobEntity,
    problemType: string,
    observation: AiObservationView | AiObservationEntity["observation"]
  ) {
    return replayPlan(observation, {
      seeded: !!job.state.dataset || !!job.state.datasetRevision,
      customChecker: !!job.state.plan?.needsSpj,
      protocol: problemType === ProblemType.Interaction || problemType === ProblemType.Communication
    });
  }

  /** The failures with their replays as the owner sees them, and whether each can be replayed now. */
  annotate(job: AiJobEntity, problemType: string | null, failures: AiObservationView[]) {
    const now = Date.now();
    return failures.map(failure => {
      if (failure.protected) return { ...failure, replay: { available: false, reason: "EVIDENCE_MISSING" } as const };
      let replay: AiReplayAvailability;
      const planned = problemType ? this.plan(job, problemType, failure) : null;
      if (!planned) replay = { available: false, reason: "NO_PROBLEM" };
      else if ("unsupported" in planned) replay = { available: false, reason: planned.unsupported };
      else if (planned.plan.artifacts.length && (failure.evidence === "expired" || +failure.expiresAt <= now))
        replay = { available: false, reason: "EVIDENCE_MISSING" };
      else if (!job.state.plan || planned.plan.programs.some(role => !jobProgram(job.state, role)))
        replay = { available: false, reason: "PROGRAM_MISSING" };
      else if (job.status === "queued" || job.status === "running") replay = { available: false, reason: "JOB_ACTIVE" };
      else replay = { available: true };
      return {
        ...failure,
        // One its backend stopped running (e.g. it restarted) is shown as such
        replays: (failure.replays || []).map(record =>
          record.status === "running" && now - Date.parse(record.startedAt) > AI_JOB_ACTION_TTL
            ? { ...record, status: "failed" as const, error: "REPLAY_INTERRUPTED" }
            : record
        ),
        replay
      };
    });
  }

  /** Starts a replay of the job's failure `id`; it runs in the background and is kept with the failure. */
  async start(user: UserEntity, job: AiJobEntity, problem: ProblemEntity, id: string): Promise<AiReplayRecord> {
    if (job.status === "queued" || job.status === "running") throw new AiError("AI_JOB_ACTIVE");
    if ((await this.coordinator.policy()).paused) throw new AiError("AI_PAUSED");
    if (!problem) throw new AiError("AI_REPLAY_UNSUPPORTED", "NO_PROBLEM");
    const admitted = await this.coordinator.admitJobAction(
      user,
      job,
      "replay",
      async (manager, current, currentProblem, token) => {
        if (!currentProblem) throw new AiError("AI_REPLAY_UNSUPPORTED", "NO_PROBLEM");
        const row = await this.evidence.observation(current, id, manager);
        if (protectedOrigin(evidenceOrigin(row.observation))) throw new AiError("EVIDENCE_UNAVAILABLE");
        const planned = this.plan(current, currentProblem.type, row.observation);
        if ("unsupported" in planned) throw new AiError("AI_REPLAY_UNSUPPORTED", planned.unsupported);
        const { plan } = planned;
        if (plan.artifacts.length && (row.evidence === "expired" || row.expiresAt <= new Date()))
          throw new AiError("AI_REPLAY_UNSUPPORTED", "EVIDENCE_MISSING");
        const { request, programs, profiles } = await this.workflow.replayRequest(
          current,
          currentProblem,
          plan,
          row.observation.profile?.executionProfiles,
          manager
        );
        const record: AiReplayRecord = {
          id: token,
          caseOrigin: evidenceOrigin(row.observation),
          status: "running",
          startedAt: new Date().toISOString(),
          userId: user.id,
          check: plan.check,
          revision: replayRevision(row.observation, programs),
          profiles
        };
        await this.evidence.addReplay(row.id, record, manager);
        await this.coordinator.recordAiAudit(
          user,
          "evidence.replay",
          job,
          {
            observationId: row.id,
            replayId: record.id,
            check: plan.check
          },
          manager
        );
        return { row, plan, request, record, admittedJob: current };
      }
    );
    const { row, plan, request, record, admittedJob } = admitted;
    this.run(admittedJob, row, plan, request, record.id).catch(() =>
      logger.error(`AI replay ${record.id} of job ${job.id} couldn't be recorded`)
    );
    return record;
  }

  private async run(
    job: AiJobEntity,
    row: AiObservationEntity,
    plan: AiReplayPlan,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- The versioned runner wire payload
    request: any,
    replayId: string
  ) {
    let changes: Partial<AiReplayRecord>;
    let measured: ReturnType<typeof currentExecution>;
    const initialBytes = job.state.measuredWork?.objectBytes || 0;
    try {
      // The exact bytes kept with the failure, checked against their hashes where they're run
      const transfers: AiReplayTransfer[] = plan.artifacts.map(role => {
        const artifact = row.observation.artifacts.find(item => item.role === role);
        return {
          name: `replay.${role}`,
          object: evidenceObject(row.id, role),
          size: artifact.size,
          sha256: artifact.sha256
        };
      });
      const message = await this.execution.replay(job, request, transfers);
      const execution = currentExecution(message);
      const runs = parseAiReplayRuns(
        message?.replay?.runs,
        plan.repeat,
        plan.check === "compile"
          ? { ...request, privateProgram: job.state.problemHelpers?.includes(plan.role) }
          : undefined
      );
      if (message?.validation?.profiles !== aiContractDigest(request.profiles) || !execution || !runs)
        throw new AiError("INVALID_SANDBOX_RESPONSE");
      measured = execution;
      changes = {
        status: replayStatus(row.observation.kind, runs),
        runs,
        origin: message.operation?.origin === "judge" ? "judge" : "local",
        runtime: execution.runtime
      };
    } catch (error) {
      logger.error(`AI replay ${replayId} of job ${job.id} failed`);
      changes = { status: "failed", error: error instanceof AiError ? error.code : "INTERNAL_ERROR" };
    }
    await this.coordinator.finishReplay(job.id, replayId, async (manager, current) => {
      await this.evidence.updateReplay(row.id, replayId, { ...changes, finishedAt: new Date().toISOString() }, manager);
      if (current?.input?.features?.dispatch === 1 && measured) {
        recordExecutionWork(current, measured);
        const transferred = (job.state.measuredWork?.objectBytes || 0) - initialBytes;
        if (transferred > 0) recordObjectBytes(current, transferred);
        await manager.update(
          AiJobEntity,
          { id: current.id },
          { state: current.state, projection: projectJob(current) }
        );
      }
    });
  }
}
