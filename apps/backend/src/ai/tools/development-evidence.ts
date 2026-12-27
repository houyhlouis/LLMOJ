import { AI_EXECUTION_STATUSES, type AiExecutionMeasure, type DevelopmentReport } from "@libreoj/judge-protocol";

export type CompilerExit = Pick<AiExecutionMeasure, "status" | "termination" | "exitCode">;

export function compilerExit(value?: CompilerExit): CompilerExit | undefined {
  if (!value || !AI_EXECUTION_STATUSES.includes(value.status)) return undefined;
  return {
    status: value.status,
    ...(Number.isSafeInteger(value.exitCode) && { exitCode: value.exitCode }),
    ...((value.termination === "exited" || value.termination === "signaled") && { termination: value.termination })
  };
}

export function interrupted(report: DevelopmentReport, compiler?: CompilerExit) {
  return (
    report?.failure?.verdict === "compile" &&
    !(
      report.status === "failed" &&
      compiler?.termination === "exited" &&
      compiler.exitCode > 0 &&
      ["OK", "RuntimeError"].includes(compiler.status)
    )
  );
}

// Older workers counted different encodings of the same input. They cannot prove diversity.
export function covered(report: DevelopmentReport, requested: number, tokenIdentity?: boolean) {
  const { counts } = report;
  return (
    tokenIdentity === true &&
    report.status === "ok" &&
    !report.truncated &&
    counts.cases === requested &&
    counts.comparisons === requested &&
    counts.passed === requested &&
    counts.distinct >= Math.max(8, Math.ceil(requested / 2))
  );
}
