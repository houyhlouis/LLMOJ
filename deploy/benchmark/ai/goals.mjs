import { randomUUID } from "node:crypto";
import { declaration, submittedSource } from "./protocol.mjs";
import { digest } from "./arms.mjs";

export async function beginGoal(api, { problemId, count }, plan, fixture) {
  const { userMeta } = await api("auth/getSessionInfo", {}, { method: "GET" });
  const { statementRevision } = await api("problem/getProblem", { id: problemId, localizedContentsOfAllLocales: true });
  const goal = plan.track === "T2" ? "solve" : plan.track === "T6" ? "strengthen" : "data";
  const input = {
    goal,
    expectedOwnerId: userMeta.id,
    expectedRevision: statementRevision,
    problemId,
    ...(fixture?.contract && { protocol: declaration(fixture) }),
    ...(goal === "solve" ? {} : { count })
  };
  const preview = await api("ai/v2/estimate", input);
  if (preview.engine !== "hybrid" || preview.goal !== goal || !preview.scopeDigest) throw new Error("INVALID_PREVIEW");
  const { id } = await api("ai/v2/jobs", {
    ...input,
    scopeDigest: preview.scopeDigest,
    optIn: true,
    clientOperationId: randomUUID()
  });
  if (!id) throw new Error("JOB_NOT_CREATED");
  return id;
}
export async function finishGoal(api, fixture, job, plan, result) {
  const base = "ai/v2/jobs/" + job.id + "/";
  const get = key => api(base + key, {}, { method: "GET" });
  if (plan.track === "T2") {
    const { solution } = await get("verification");
    if (
      !solution ||
      solution.digest !== digest(submittedSource(fixture)) ||
      (fixture.contract
        ? solution.protocol?.agreement !== "agree" || solution.protocol.assurance !== "independent"
        : solution.assurance !== "independent-small" || !(solution.differential?.compared >= 16))
    )
      throw new Error("MISSING_SOLUTION_PROOF");
    return;
  }
  const { report } = await get("verification-report");
  if (
    report?.state !== "pass" ||
    (fixture.contract
      ? report.protocol?.assurance !== "independent" || report.protocol.agreement !== "agree"
      : !report.targets?.length || report.targets.some(t => !t.kills))
  )
    throw new Error("MISSING_FINAL_PROOF");
  const { candidate } = await get("review");
  if (candidate?.state !== "pending" || !candidate.digest) throw new Error("MISSING_CANDIDATE");
  result.changes = report.changes;
  result.reviewed = true;
  const installed = await api(base + "approve", { digest: candidate.digest });
  if (installed.candidate?.state !== "approved") throw new Error("NOT_APPROVED");
}
