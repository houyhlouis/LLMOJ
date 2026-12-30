import path from "path";

import type { DataSource } from "typeorm";

import { currentNode } from "./context";

import { AiExecutionEntity, AiExecutionState } from "../ai-execution.entity";
import type { AiExecutionService } from "../ai-execution.service";
import { AiError } from "../ai.types";
import type { AiJobEntity } from "../ai.entity";
import { bindRunnerKey, currentExecution } from "../ai-operation";

type Run = AiExecutionService["run"];

function localOperation(service: AiExecutionService, job: AiJobEntity, id: string) {
  if (job.state.graphLocal !== 1) return service;
  const directory = path.join(service.outputDirectory(job.id), id);
  return Object.create(service, {
    localOperationId: { value: id },
    outputDirectory: { value: () => directory }
  }) as AiExecutionService;
}

/**
 * Keep the legacy transport and its queue, cancellation and validation. Give each graph call a read-only
 * view of its own physical attempts. The original service still sees every key at job acknowledgement.
 */
export function runOperation(execution: AiExecutionService, db: DataSource, ...args: Parameters<Run>): ReturnType<Run> {
  const [job, request, progress, check] = args;
  const node = currentNode();
  if (!node || job.input?.engine !== "graph") return execution.run(...args);
  const { lease } = node;
  if (job.id !== lease.jobId || request.jobId !== job.id || job.runToken !== lease.runToken)
    throw new AiError("JOB_LEASE_LOST");
  if (job.input.policy.execution === "local") return localOperation(execution, job, node.operation.id).run(...args);
  const operation = request.operation || "generate";
  const directory = path.join(execution.outputDirectory(job.id), node.operation.id);
  const key = bindRunnerKey(job.id);
  const workflowRuns: AiExecutionService["workflowRuns"] = (jobId: string) => {
    if (jobId !== job.id || !key.value) throw new AiError("OPERATION_DEPENDENCY_CONFLICT");
    return db.manager.find(AiExecutionEntity, {
      where: { jobId, operation, operationKey: key.value },
      order: { createdAt: "DESC" }
    });
  };
  const view: AiExecutionService = Object.create(execution, {
    workflowRuns: { value: workflowRuns },
    outputDirectory: { value: () => directory }
  });
  return view.run(job, key.request(request), progress, check);
}

export function finalDirectory(job: AiJobEntity, execution: AiExecutionService) {
  const directory = execution.outputDirectory(job.id);
  if (job.input?.engine !== "graph") return directory;
  if (job.input.policy.execution === "judges") return path.join(directory, job.state.graphLinks.final.operationId);
  return job.state.graphLocal === 1 ? path.join(directory, job.state.graphLinks.final.operationId, job.id) : directory;
}

type ReplayHooks = {
  dispatch: AiExecutionService["dispatch"];
  removeExecution: AiExecutionService["removeExecution"];
};

/** A graph replay owns the original transfer list and key. Keep its result until the proof transaction commits. */
export function replayOperation(
  execution: AiExecutionService,
  db: DataSource,
  ...args: Parameters<AiExecutionService["replay"]>
) {
  const [job] = args;
  const node = currentNode();
  if (!node || job.input?.engine !== "graph") return execution.replay(...args);
  if (job.id !== node.lease.jobId || job.runToken !== node.lease.runToken) throw new AiError("JOB_LEASE_LOST");
  if (job.input.policy.execution === "local") return localOperation(execution, job, node.operation.id).replay(...args);
  const hooks = execution as unknown as ReplayHooks;
  let attached: string;
  const dispatch: ReplayHooks["dispatch"] = async (...params) => {
    const [jobId, operationKey, operation] = params;
    if (jobId !== node.lease.jobId || job.runToken !== node.lease.runToken || operation !== "replay")
      throw new AiError("JOB_LEASE_LOST");
    const attempts = await db.manager.find(AiExecutionEntity, {
      where: { jobId, operationKey, operation },
      order: { createdAt: "DESC" }
    });
    const complete = attempts.find(
      row => row.state === AiExecutionState.Complete && (row.result?.payload || currentExecution(row.result?.result))
    );
    const active = attempts.find(row => [AiExecutionState.Queued, AiExecutionState.Running].includes(row.state));
    attached = (complete || active)?.taskId || (await hooks.dispatch(...params));
    return attached;
  };
  const removeExecution: ReplayHooks["removeExecution"] = async taskId => {
    if (!attached || taskId !== attached) throw new AiError("OPERATION_DEPENDENCY_CONFLICT");
    node.acknowledge = () => hooks.removeExecution(taskId);
  };
  const view: AiExecutionService = Object.create(execution, {
    dispatch: { value: dispatch },
    removeExecution: { value: removeExecution }
  });
  return view.replay(...args);
}
