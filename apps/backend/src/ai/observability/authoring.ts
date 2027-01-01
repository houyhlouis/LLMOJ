import { importSnapshot } from "./imports";

import type { AiJobEntity } from "../ai.entity";
import { sharedReading, type MetricsService } from "../../metrics/metrics.service";

const engines = ["legacy", "graph"] as const;
const workflows = ["default", "qualify_first", "metadata_only", "draft_only"] as const;
const dimensions = [
  "admitted",
  "attempts",
  "draft",
  "metadata",
  "initial_plan",
  "quality_plan",
  "program",
  "compiled",
  "evaluated",
  "baseline",
  "public_baseline",
  "private_baseline",
  "novel",
  "validated",
  "review",
  "installed",
  "initial_rejected",
  "quality_rejected",
  "program_rejected",
  "generations",
  "unreported",
  "complete_usage_datasets"
] as const;

/** Small numeric projection for site-wide measurements. Do not scan saved source or runner bodies at scrape time. */
export function authoringSnapshot(job: Pick<AiJobEntity, "input" | "state" | "status">) {
  const { input, state } = job;
  if (input?.authoring !== 1 || !engines.includes(input.engine) || input.verification || input.protocol)
    return undefined;
  const completed = Array.isArray(state.completed) ? state.completed : [];
  const selected = input.metadataSteps || ["source", "translate", "tags", "difficulty"];
  const checks = state.authoringChecks;
  return {
    ...importSnapshot(job),
    engine: input.engine,
    workflow: workflows.includes(input.workflow) ? input.workflow : "default",
    draft: Number(completed.includes("import")),
    metadata: Number(!!selected.length && selected.every(step => completed.includes(step))),
    initial_plan: Number(!!state.plan?.subtasks),
    quality_plan: Number(!!state.qualityPlan),
    program: Number(!!state.sourceAdmitted),
    compiled: Number(!!state.compilationPassed),
    evaluated: checks?.count || 0,
    baseline: checks?.baseline || 0,
    novel: checks?.novel || 0,
    public_baseline: checks?.public || 0,
    private_baseline: checks?.private || 0,
    validated: Number(!!state.generated?.count),
    initial_rejected: state.authoringValidation?.initialRejected || 0,
    quality_rejected: state.planRejections || 0,
    program_rejected: state.authoringValidation?.programsRejected || 0
  };
}

const projected = dimensions.filter(
  k =>
    !["admitted", "attempts", "review", "installed", "generations", "unreported", "complete_usage_datasets"].includes(k)
);
/** Every job appears once. Every reported generation contributes once, regardless of poll/retry count. */
export const authoringQuery = `WITH cohort AS (
  SELECT j.id,j.ownerId,j.attempt,j.createdAt,j.projection,
     JSON_VALUE(j.projection,'$.authoring.engine') AS engine,
     JSON_VALUE(j.projection,'$.authoring.workflow') AS workflow
  FROM ai_job j WHERE j.createdAt >= NOW() - INTERVAL 1 DAY AND j.action IN ('import','all','testdata')
), generation AS (
  SELECT u.jobId,u.generationId,MAX(IF(u.usageReported AND u.inputTokens IS NOT NULL AND u.outputTokens IS NOT NULL,
    u.inputTokens+u.outputTokens,NULL)) AS tokens
  FROM cohort c JOIN ai_usage u ON u.ownerId=c.ownerId AND c.id=u.jobId
  WHERE u.target='llm' AND u.operation IN ('generate','responses.poll') AND u.generationId IS NOT NULL
  GROUP BY u.jobId,u.generationId
), usageTotals AS (
  SELECT jobId,COUNT(*) AS generations,SUM(tokens IS NULL) AS unreported,SUM(tokens) AS tokens FROM generation GROUP BY jobId
), manifests AS (
  SELECT m.jobId,MAX(m.review AND m.state <> 'staging') AS reviewed,MIN(IF(m.installed,m.createdAt,NULL)) AS staged
  FROM cohort c JOIN ai_testdata_manifest m ON c.id=m.jobId GROUP BY m.jobId
)
SELECT c.engine,c.workflow,COUNT(*) AS admitted,SUM(c.attempt) AS attempts,
  ${projected.map(k => `SUM(COALESCE(JSON_VALUE(c.projection,'$.authoring.${k}'),0)) AS \`${k}\``).join(",\n  ")},
  SUM(COALESCE(m.reviewed,0)) AS review,SUM(m.staged IS NOT NULL) AS installed,
  SUM(COALESCE(u.generations,0)) AS generations,SUM(COALESCE(u.unreported,0)) AS unreported,
  AVG(IF(m.staged IS NOT NULL,TIMESTAMPDIFF(MICROSECOND,c.createdAt,m.staged)/1000000,NULL)) AS seconds,
  SUM(IF(m.staged IS NOT NULL AND u.unreported=0,1,0)) AS complete_usage_datasets,
  AVG(IF(m.staged IS NOT NULL AND u.unreported=0,u.tokens,NULL)) AS tokens
FROM cohort c LEFT JOIN manifests m ON m.jobId=c.id LEFT JOIN usageTotals u ON u.jobId=c.id
WHERE c.engine IS NOT NULL GROUP BY c.engine,c.workflow`;

export const transportQuery = `SELECT IF(operation='responses.poll','poll','search') AS operation,
  CASE WHEN JSON_VALUE(diagnostics,'$.httpStatus') BETWEEN 400 AND 499 THEN '4xx'
       WHEN JSON_VALUE(diagnostics,'$.httpStatus') BETWEEN 500 AND 599 THEN '5xx'
       ELSE 'other' END AS category,COUNT(*) AS total
  FROM ai_usage WHERE createdAt >= NOW() - INTERVAL 1 DAY AND success=0 AND
    (operation='responses.poll' OR target='search') GROUP BY 1,2`;

export function registerAuthoringMetrics(
  metrics: MetricsService,
  query: (sql: string) => Promise<Record<string, string | number>[]>
) {
  const rows = sharedReading(
    async () =>
      (await query(authoringQuery)).filter(
        r => engines.some(e => e === r.engine) && workflows.some(w => w === r.workflow)
      ),
    60000
  );
  metrics.gauge("libreoj_ai_authoring_last_day", ["engine", "workflow", "stage"], async gauge => {
    for (const row of await rows())
      for (const stage of dimensions)
        gauge.set({ engine: String(row.engine), workflow: String(row.workflow), stage }, Number(row[stage] || 0));
  });
  for (const unit of ["seconds", "tokens"] as const)
    metrics.gauge(`libreoj_ai_installed_mean_${unit}_last_day`, ["engine", "workflow"], async gauge => {
      for (const row of await rows())
        if (row[unit] != null)
          gauge.set({ engine: String(row.engine), workflow: String(row.workflow) }, Number(row[unit]));
    });
  metrics.gauge("libreoj_ai_authoring_ratio_last_day", ["engine", "workflow", "measure"], async gauge => {
    for (const row of await rows())
      for (const [measure, n, d] of [
        ["baseline", "baseline", "evaluated"],
        ["missing_usage", "unreported", "generations"]
      ])
        if (Number(row[d]) > 0)
          gauge.set(
            { engine: String(row.engine), workflow: String(row.workflow), measure },
            Number(row[n]) / Number(row[d])
          );
  });
  const errors = sharedReading(() => query(transportQuery), 60000);
  metrics.gauge("libreoj_ai_transport_errors_last_day", ["operation", "category"], async gauge => {
    for (const row of await errors()) {
      const operation = String(row.operation);
      const category = String(row.category);
      if (["search", "poll"].includes(operation) && ["4xx", "5xx", "other"].includes(category))
        gauge.set({ operation, category }, Number(row.total));
    }
  });
}
