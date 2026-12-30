import type { DataSource } from "typeorm";

import { parseAiJudgeTelemetry, type AiExecutionProgress } from "@libreoj/judge-protocol";

import { withJobEvents } from "./events";
import { currentSpan, judgeSeries, logicalId, measure, wallWait } from "./trace";

import type { JudgeTaskObservation } from "../../judge/judge-task-service.interface";
import type { AiExecutionEntity } from "../ai-execution.entity";
import { currentExecution } from "../ai-operation";

const lease = (taskId: string, fence: number) => ({
  leaseId: logicalId(`judge-lease/${taskId}/${fence}`),
  leaseTask: logicalId(`judge-task/${taskId}`),
  leaseFence: fence
});

/** Retain only the server's assignment identity. A new lease gets its own callbacks,
 * even if the logical operation and serialized request are exactly the same. */
export function observeAssignment(
  db: DataSource,
  observation: JudgeTaskObservation,
  { jobId, taskId, operationKey, operation }: AiExecutionEntity
) {
  const binding = lease(taskId, observation.fence);
  const data = { ...binding, logicalId: operationKey || taskId, role: operation };
  let delivered = false;
  let reported = false;
  observation.delivered = () => {
    if (delivered) return;
    delivered = true;
    withJobEvents(
      db,
      { id: jobId },
      async () => {
        const span = currentSpan();
        if (span) Object.assign(span, data);
        if (observation.queuedAt) wallWait("remoteQueue", observation.queuedAt);
      },
      "external"
    ).catch(() => undefined);
  };
  observation.report = (progress: AiExecutionProgress) => {
    if (!delivered || reported || progress.finished !== true) return;
    const telemetry = parseAiJudgeTelemetry(progress.telemetry);
    if (!telemetry?.series.length) return;
    reported = true;
    withJobEvents(
      db,
      { id: jobId },
      () =>
        measure("judgeReport", data, async () => {
          judgeSeries(telemetry, "judge", currentExecution(progress.result)?.runtime.judgeProgram);
        }),
      "external"
    ).catch(() => undefined);
  };
}

/** The durable winning result may be collected by a different backend after a restart. */
export function collectedSeries({ taskId, result }: AiExecutionEntity) {
  judgeSeries(
    result?.telemetry,
    "judge",
    currentExecution(result?.result)?.runtime.judgeProgram,
    Number.isSafeInteger(result?.fence) ? { ...lease(taskId, result.fence), leaseCount: result.leaseCount } : undefined
  );
}
