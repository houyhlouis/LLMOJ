import type { AiExecutionProfiles } from "@libreoj/judge-protocol";
import type { DataSource } from "typeorm";

import { currentGraph } from "./context";
import { use } from "./dependencies";

import { checkerBatch, checkExampleScores } from "../ai-checker-example";
import type { AiExecutionService } from "../ai-execution.service";
import type { CheckerMode } from "../ai-initial-plan";
import type { AiJobEntity } from "../ai.entity";
import { controlRequest, controlNode, confirmControls, readControls } from "../verification/controls";

/** Only fresh, authenticated completions for these exact programs can pass.
 * A repair that changes either source changes the execution and proof keys. */
export async function verifyCheckerExamples(
  job: AiJobEntity,
  mode: CheckerMode,
  run: {
    profiles: AiExecutionProfiles;
    checkerCode?: string;
    checker?: import("@libreoj/judge-protocol").AiOutputComparison;
    validatorCode: string;
  },
  service: AiExecutionService,
  db: DataSource,
  authorize: () => Promise<unknown>
) {
  const batch = checkerBatch(job.id, mode, job.state.checkerExample, run);
  const graph = currentGraph();
  const evidence = graph
    ? await controlNode(graph.runner, service, batch, [
        use(graph.links.plan, "plan"),
        ...(run.checkerCode ? [use(graph.links["build.checker"], "build")] : []),
        use(graph.links["build.validator"], "build")
      ])
    : await confirmControls(
        db.manager,
        batch,
        await service.run(job, controlRequest(batch), async () => undefined, authorize)
      );
  const { rows } = readControls(evidence, batch.scope, "fixtures");
  checkExampleScores(batch.fixtures, rows);
  job.state.checkerTest = {
    version: 1,
    mode,
    count: rows.length,
    receipt: evidence.receipt,
    revision: batch.scope.revision
  };
}
