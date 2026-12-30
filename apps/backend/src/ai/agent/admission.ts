import { randomInt, randomUUID } from "crypto";

import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { aiContractDigest } from "@libreoj/judge-protocol";
import { DataSource, In, type EntityManager } from "typeorm";

import { admittedView, type Selection, type Confirmation } from "./admission-schema";
import { estimateSolution } from "./estimate";
import { estimateData } from "./handoff";
import { captureSolution } from "./policy";
import { SolutionResult } from "./result";

import { workflowBudget } from "../configuration/budget";
import { captureSettings } from "../configuration/site";
import { selectRoute, confirmRoute } from "../rollout/policy";
import { isVerificationChoice, type GoalChoice, type goalStart } from "../verification/goals-schema";
import { prepareGoal, saveGoal } from "../verification/goals-plan";
import type { Parsed } from "../v2/schema";
import { AiAdmissionService } from "../ai-admission.service";
import { AiArtifactPublisher } from "../ai-artifact-publisher.service";
import { AiConfigurationService } from "../ai-configuration.service";
import { AiExecutionService } from "../ai-execution.service";
import { AiJobCoordinator } from "../ai-job-coordinator.service";
import { projectJob, queueStage } from "../ai-job-view";
import { AiJobEntity } from "../ai.entity";
import { AiError } from "../ai.types";
import { AiArtifactStore } from "../artifact/artifact-store";
import { AiJobLifecycle } from "../events/lifecycle";
import { captureTask } from "../graph/admission";
import { beginCreate } from "../../common/create-operation";
import { afterPrimary } from "../../database/primary-key";
import { FileService } from "../../file/file.service";
import { lockProblemRow } from "../../problem/problem-row-lock";
import { AiEndpointPolicyService } from "../../settings/ai-endpoint-policy.service";
import { UserPrivilegeType } from "../../user/user-privilege.service";
import { UserEntity } from "../../user/user.entity";

import { prepareProtocolGoal, saveProtocolGoal } from "../protocol/admission";
import { protocolEstimate, protocolChoice, type ProtocolChoice, type protocolStart } from "../protocol/schema";

type Choice = Selection | GoalChoice | ProtocolChoice;
const active = In(["queued", "running"] as const);
const receipt = (id: string) => admittedView.parse({ version: 1, id, revision: 1 });

@Injectable()
export class SolutionAdmission {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly coordinator: AiJobCoordinator,
    private readonly publisher: AiArtifactPublisher,
    private readonly configuration: AiConfigurationService,
    private readonly execution: AiExecutionService,
    private readonly admission: AiAdmissionService,
    private readonly endpoints: AiEndpointPolicyService,
    private readonly files: FileService,
    private readonly lifecycle: AiJobLifecycle
  ) {}

  async estimate(user: UserEntity, choice: Choice) {
    const preview = await this.prepare(user, choice);
    return preview.view;
  }
  async start(user: UserEntity, body: Confirmation | Parsed<typeof goalStart> | Parsed<typeof protocolStart>) {
    const { optIn, scopeDigest, clientOperationId, ...choice } = body;
    if (optIn !== true) throw new AiError("INVALID_AI_CONTRACT");
    const confirmation = {
      request: { ...choice, scopeDigest, optIn, operationId: clientOperationId },
      legacyDigest: aiContractDigest([1, body])
    };
    const preview = await this.prepare(user, choice, confirmation);
    if (preview.existing) return receipt(preview.existing);
    const cleanup: string[] = [];
    const { plan, snapshot, site } = preview.prepared;
    const store = new AiArtifactStore(this.db, this.files, plan.view.budget.storedBytes);
    try {
      const scope = { ownerId: user.id, jobId: randomUUID() };
      let input: AiJobEntity["input"];
      let state: AiJobEntity["state"] = { completed: [] };
      if ("protocolPlan" in plan) {
        ({ input, state } = saveProtocolGoal(store, scope, snapshot, plan));
      } else if ("officialPlan" in plan) {
        ({ input, state } = saveGoal(store, scope, snapshot, plan));
        state.sharedQualificationOffset = randomInt(4096, 1073741824);
      } else if ("input" in plan) {
        input = plan.input;
        input.task = captureTask(store, scope, input, snapshot, plan.config, site);
        input.policy = input.task.policy;
        const reference = store.stageRoot(scope, "solution", plan.source.toString());
        state = {
          ...plan.state,
          graphLinks: { "src.std": { ref: reference } },
          sharedQualificationOffset: randomInt(4096, 1073741824)
        };
      } else input = captureSolution(store, scope, snapshot, plan.plan, "source" in choice ? choice.source : undefined);
      input.settings = captureSettings(preview.prepared.route, site);
      if ("workflowBudget" in plan) input.settings.workflowBudget = plan.workflowBudget;
      else if ("input" in plan) workflowBudget(input.settings, "testdata", true, site, plan.config.workflowLimits);
      await store.uploadRoots(cleanup);
      const saved = await this.db.transaction("READ COMMITTED", async manager => {
        const prepared = await this.locked(
          manager,
          user,
          choice,
          confirmation,
          false,
          preview.reads,
          preview.prepared.route
        );
        if ("existing" in prepared) return { id: prepared.existing, created: false };
        if ("read" in prepared || prepared.plan.view.scopeDigest !== plan.view.scopeDigest)
          throw new AiError("AI_SCOPE_CHANGED");
        const { owner, problem, operation } = prepared;
        await store.registerRoots(manager);
        await confirmRoute(manager, owner, input.settings);
        const job = await manager.save(AiJobEntity, {
          id: scope.jobId,
          ownerId: owner.id,
          problemId: problem.id,
          action: prepared.action,
          clientOperationId,
          requestDigest: operation.digest,
          status: "queued",
          step: "queued",
          progress: 0,
          revision: 1,
          ...queueStage({ attempt: 0, timeline: { entries: [], omitted: 0, legacyHistoryUnavailable: false } }),
          input,
          state,
          projection: projectJob({ input, state, status: "queued" }),
          error: null
        });
        await operation.save(job.id);
        await this.lifecycle.admit(manager, job);
        await this.coordinator.recordAiAudit(owner, "job.queue", job, {}, manager);
        return { id: job.id, created: true };
      });
      if (saved.created) this.coordinator.wake();
      else await Promise.allSettled(cleanup.map(uuid => this.files.discardSealedUpload({ uuid })));
      return receipt(saved.id);
    } catch (error) {
      await Promise.allSettled(cleanup.map(uuid => this.files.discardSealedUpload({ uuid })));
      throw error;
    } finally {
      await store.releaseRootHold();
    }
  }

  // Do not wait for the fleet with the quota or problem locked. A replay needs no workers or model.
  private async prepare(user: UserEntity, choice: Choice, confirmation?: Identity) {
    if (!user || user.id !== choice.expectedOwnerId) throw new AiError("PERMISSION_DENIED");
    let reads: Map<string, Buffer>;
    const load = () =>
      this.db.transaction("READ COMMITTED", manager => this.locked(manager, user, choice, confirmation, true, reads));
    let prepared = await load();
    if ("read" in prepared) {
      reads = await prepared.read();
      prepared = await load();
    }
    if ("read" in prepared) throw new AiError("SOLUTION_UNAVAILABLE");
    if ("existing" in prepared) return { existing: prepared.existing, view: null, prepared: null, reads };
    const { view } = prepared.plan;
    const workers = await this.execution.admissionCapabilities();
    if (!workers.some(worker => view.requires.every(k => worker[k] === 1)))
      throw new AiError("AI_CAPABILITY_UNSUPPORTED");
    return { existing: null, view, prepared, reads };
  }

  private async locked(
    manager: EntityManager,
    user: UserEntity,
    choice: Choice,
    confirmation?: Identity,
    preview = false,
    reads?: Map<string, Buffer>,
    selected?: Awaited<ReturnType<typeof selectRoute>>
  ) {
    const { problemId, goal } = choice;
    const action = goal === "solve" || goal === "verify" ? goal : "testdata";
    const problem = await lockProblemRow(manager, problemId, preview ? "pessimistic_read" : "pessimistic_write");
    if (!problem) throw new AiError("NO_SUCH_PROBLEM");
    // Lock the existing solution before beginCreate locks its owner. Validate it after checking for a replay.
    const parent =
      "fromSolution" in choice
        ? await manager.findOne(AiJobEntity, {
            where: { id: choice.fromSolution.id, ...afterPrimary(manager, { ownerId: user.id, problemId }) },
            lock: { mode: "pessimistic_read" }
          })
        : null;
    const operation = confirmation ? await beginCreate(manager, user, "ai", confirmation.request) : null;
    const owner =
      operation?.actor ??
      (await manager.findOne(UserEntity, {
        where: { id: user.id },
        lock: { mode: preview ? "pessimistic_read" : "pessimistic_write" }
      }));
    if (!owner || owner.id !== choice.expectedOwnerId) throw new AiError("PERMISSION_DENIED");
    await this.coordinator.requirePrivilege(owner, UserPrivilegeType.ViewSite, manager);
    await this.coordinator.assertJobAccess(owner, { id: "", action, ownerId: owner.id, problemId }, manager, problem);
    await this.coordinator.assertEvidenceRead(owner, manager);
    if (confirmation) {
      const previous = await manager.findOne(AiJobEntity, {
        where: { ownerId: owner.id, clientOperationId: operation.operationId },
        select: ["id", "requestDigest", "problemId", "action"]
      });
      if (previous) {
        if (
          (previous.requestDigest !== operation.digest && previous.requestDigest !== confirmation.legacyDigest) ||
          (operation.recordId && previous.id !== operation.recordId) ||
          previous.problemId !== problemId ||
          previous.action !== action
        )
          throw new AiError("AI_OPERATION_CONFLICT");
        return { existing: previous.id } as const;
      }
      if (operation.recordId) throw new AiError("NO_SUCH_JOB");
    }
    const route = selected ?? (await selectRoute(manager, owner, action, problem.type, true));
    if (await manager.existsBy(AiJobEntity, { problemId, status: active })) throw new AiError("PROBLEM_AI_BUSY");
    if ((await manager.countBy(AiJobEntity, { ownerId: user.id, status: active })) >= 100)
      throw new AiError("TOO_MANY_ACTIVE_JOBS");
    const site = await this.coordinator.policy(manager);
    if (site.paused) throw new AiError("AI_PAUSED");
    const snapshot = await this.publisher.snapshot(problem, manager);
    if (String(snapshot.statementRevision) !== choice.expectedRevision) throw new AiError("STALE_REVISION");
    const policy = { site, endpoints: await this.endpoints.get(manager), administrator: !!owner.isAdmin };
    if ("fromSolution" in choice) {
      if (!parent) throw new AiError("NO_SUCH_JOB");
      if (
        choice.fromSolution.revision !== parent.revision ||
        parent.input.task?.snapshot !== aiContractDigest(snapshot)
      )
        throw new AiError("STALE_REVISION");
      if (!reads)
        return {
          read: async () => {
            const result = new SolutionResult(this.db, this.files, parent);
            await result.accepted(choice.fromSolution.digest);
            return result.reads;
          }
        } as const;
    }
    const plan =
      protocolChoice(choice) || snapshot.type === "Interaction" || snapshot.type === "Communication"
        ? await prepareProtocolGoal(
            manager,
            protocolEstimate.parse(choice),
            snapshot,
            problem,
            this.configuration,
            policy,
            this.files,
            reads
          )
        : isVerificationChoice(choice)
          ? await prepareGoal(manager, choice, snapshot, problem, this.configuration, policy, this.files, reads)
          : choice.goal === "data"
            ? await this.data(manager, choice, snapshot, policy, parent, reads)
            : await estimateSolution(choice, snapshot, this.configuration, policy, manager);
    if ("read" in plan) return { read: plan.read } as const;
    plan.view.scopeDigest = aiContractDigest([plan.view.scopeDigest, route]);
    if (confirmation && plan.view.scopeDigest !== confirmation.request.scopeDigest)
      throw new AiError("AI_SCOPE_CHANGED");
    if (plan.view.generations.minimum > plan.view.budget.modelTurns) throw new AiError("AI_BUDGET_EXCEEDED");
    if (site.userDailyRequests || site.userDailyTokens) {
      const used = await this.admission.usage(owner.id, manager);
      if (
        (site.userDailyRequests && used.requests + plan.view.generations.minimum > site.userDailyRequests) ||
        (site.userDailyTokens && used.tokens + plan.firstTokens > site.userDailyTokens)
      )
        throw new AiError("AI_BUDGET_EXCEEDED");
    }
    return { plan, site, snapshot, owner, problem, action, operation, route } as const;
  }

  private async data(
    manager: EntityManager,
    choice: Extract<Selection, { goal: "data" }>,
    snapshot: Parameters<typeof estimateData>[1],
    policy: Parameters<typeof estimateData>[3],
    job: AiJobEntity,
    reads: Map<string, Buffer>
  ) {
    const source = await new SolutionResult(this.db, this.files, job, manager, reads).accepted(
      choice.fromSolution.digest
    );
    const config = await this.configuration.config(job.ownerId, manager, true);
    return { ...estimateData(choice, snapshot, config, policy, source), source, config };
  }
}
interface Identity {
  request: Choice & { operationId: string; optIn: true; scopeDigest: string };
  legacyDigest: string;
}
