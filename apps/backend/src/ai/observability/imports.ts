import { jobErrorCode } from "../ai-error-code";
import type { AiJobEntity } from "../ai.entity";
import { sharedReading, type MetricsService } from "../../metrics/metrics.service";

const routes = ["luogu", "atcoder", "codeforces", "uoj", "qoj", "package", "image", "text", "attachment"];
const modes = ["linked_cpp", "stdio", "grader", "run-twice", "batch", "special", "unknown"];
const known = (value: unknown, values: string[]) =>
  typeof value === "string" && values.includes(value) ? value : "unknown";

export function importRoute(input: {
  urlMaterial?: { judge: string };
  nativeStatement?: unknown;
  image?: unknown;
  markdown?: string;
  attachmentToken?: string;
}) {
  if (input.urlMaterial) return known(input.urlMaterial.judge, routes);
  if (input.nativeStatement) return "package";
  if (input.image) return "image";
  if (input.markdown) return "text";
  return input.attachmentToken ? "attachment" : "unknown";
}
export function importMode(type: unknown, adapter: unknown, custom: boolean) {
  if (type === "Traditional") return custom ? "special" : "batch";
  if (type === "Interaction")
    return adapter === "stdio"
      ? "stdio"
      : ["apio-hack", "linked", "linked-cpp", "linked_cpp"].includes(String(adapter))
        ? "linked_cpp"
        : "unknown";
  return type === "Communication" && (adapter === "grader" || adapter === "run-twice") ? adapter : "unknown";
}
export function importSnapshot({ input, state }: Pick<AiJobEntity, "input" | "state">) {
  const contract = state.workflow?.contract?.value;
  const type =
    contract?.mode === "batch"
      ? "Traditional"
      : contract?.mode === "interactive_stdio"
        ? "Interaction"
        : contract?.mode === "sequential_communication"
          ? "Communication"
          : input.problemType;
  const adapter =
    state.technical?.protocolMode ||
    (contract?.linked
      ? "linked_cpp"
      : state.communicationMode || input.communicationMode || (type === "Interaction" ? "stdio" : undefined));
  return {
    route: known(state.importRoute || state.importOrigin?.judge, routes),
    mode: importMode(type, adapter, !!state.plan?.needsSpj || !!state.checkerCode),
    tutorial: Number(!!state.discussionIds?.zh_CN && !!state.discussionIds?.en_US),
    reason: state.repair?.review?.kind === "invalid_challenge" ? "invalid_challenge" : undefined
  };
}

// A job and every logical generation are counted once. Polls recover the original
// charge. Omitted usage or different currencies never become a fabricated price.
export const importQuery = `WITH jobs AS (
 SELECT id,ownerId,attempt,status,LEFT(error,128) AS failure,JSON_QUERY(projection,'$.authoring') AS authoring
 FROM ai_job WHERE createdAt >= NOW() - INTERVAL 1 DAY AND action='import'
), generations AS (
 SELECT u.jobId,u.generationId,MAX(IF(u.usageReported,u.inputTokens+u.outputTokens,NULL)) AS tokens,
   MAX(JSON_VALUE(u.accounting,'$.cost')+0) AS price,MAX(JSON_VALUE(u.accounting,'$.currency')) AS currency
 FROM jobs j JOIN ai_usage u ON j.ownerId=u.ownerId AND j.id=u.jobId
 WHERE u.target='llm' AND u.operation IN ('generate','responses.poll') AND u.generationId IS NOT NULL
 GROUP BY u.jobId,u.generationId
), totals AS (
 SELECT jobId,COUNT(*) AS generations,SUM(tokens) AS tokens, SUM(tokens IS NULL) AS unreported,
   IF(COUNT(price)=COUNT(*) AND COUNT(currency)=COUNT(*) AND MIN(currency)=MAX(currency),SUM(price),NULL) AS price,
   MIN(currency) AS currency FROM generations GROUP BY jobId
)
SELECT j.attempt,j.status,j.failure,JSON_VALUE(j.authoring,'$.route') AS route,JSON_VALUE(j.authoring,'$.mode') AS mode,
  JSON_VALUE(j.authoring,'$.reason') AS reason,JSON_VALUE(j.authoring,'$.draft') AS draft,
  JSON_VALUE(j.authoring,'$.validated') AS qualified,JSON_VALUE(j.authoring,'$.tutorial') AS tutorial,
  EXISTS(SELECT 1 FROM ai_testdata_manifest m WHERE m.jobId=j.id AND m.installed) AS installed,
  t.generations,t.tokens,t.unreported,t.price,t.currency
FROM jobs j LEFT JOIN totals t ON t.jobId=j.id`;
type Row = Record<string, string | number>;
export function importCounts(rows: Row[]) {
  const values = new Map<string, { route: string; mode: string; measure: string; value: number }>();
  for (const row of rows) {
    const route = known(row.route, routes);
    const mode = known(row.mode, modes);
    const add = (measure: string, delta = 1) => {
      if (!Number.isFinite(delta) || delta < 0) return;
      const key = `${route}.${mode}.${measure}`;
      values.set(key, { route, mode, measure, value: (values.get(key)?.value || 0) + delta });
    };
    add("admitted");
    const attempts = Number(row.attempt);
    add("attempts", attempts);
    add("retries", Math.max(0, attempts - 1));
    for (const field of ["draft", "qualified", "installed", "tutorial", "generations", "tokens", "unreported"])
      add(field, Number(row[field] || 0));
    if (row.status === "completed") add(attempts === 1 ? "first_pass" : "after_retry");
    if (row.status === "failed") {
      const code = jobErrorCode(String(row.failure || "")) || "UNCLASSIFIED_ERROR";
      add(
        code === "TESTDATA_QUALITY_GATE_FAILED" && row.reason === "invalid_challenge"
          ? "rejected_invalid_challenge"
          : `rejected_${code}`
      );
    }
    if (row.price != null && ["USD", "CNY", "EUR", "GBP", "JPY"].includes(String(row.currency)))
      add(`llm_cost_${row.currency}`, Number(row.price));
    else if (Number(row.generations) > 0) add("unpriced_jobs");
  }
  return [...values.values()];
}

export function registerImportMetrics(metrics: MetricsService, query: (sql: string) => Promise<Row[]>) {
  const read = sharedReading(async () => importCounts(await query(importQuery)), 60000);
  metrics.gauge("libreoj_ai_import_last_day", ["route", "mode", "measure"], async gauge => {
    for (const { value, ...labels } of await read()) gauge.set(labels, value);
  });
  const previews = metrics.counter("libreoj_ai_import_previews_total", ["route", "mode", "kind", "result"]);
  return (route: string, mode: string, reopened: boolean, gap?: string) =>
    previews.inc({
      route: known(route, routes),
      mode: known(mode, modes),
      kind: reopened ? "revision" : "initial",
      result: gap ? jobErrorCode(gap) || "UNCLASSIFIED_ERROR" : "ready"
    });
}
