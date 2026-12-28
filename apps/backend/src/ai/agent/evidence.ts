import { In, type DataSource } from "typeorm";

import { SolutionResult, type SolutionReport } from "./result";
import type { RecordOfCheck } from "./checks";
import { progressView, resourceView, resultView } from "./views";

import { jobErrorCode } from "../ai-error-code";
import { unifiedDiff } from "../ai-session";
import type { AiJobEntity } from "../ai.entity";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import { sameRef } from "../artifact/artifact-store";
import { AiOperationEntity, AiSessionEntity } from "../operation/operation.entity";
import { jobAccount } from "../graph/accounting";
import { readProof } from "../operation/receipts";
import { reviewRequest } from "../tools/registry";
import { AiVerificationReceiptEntity } from "../ai-verification-receipt.entity";
import { check, type Parsed } from "../v2/schema";
import type { FileService } from "../../file/file.service";

export const standalone = (job: Pick<AiJobEntity, "action">) => job.action === "solve" || job.action === "verify";
const scope = (job: AiJobEntity) => ({ jobId: job.id, ownerId: job.ownerId });

async function rows(db: DataSource, job: AiJobEntity) {
  return await db.manager.find(AiOperationEntity, { where: scope(job), select: ["status", "kind", "budget", "id"] });
}

export async function progress(db: DataSource, job: AiJobEntity) {
  const operations = await rows(db, job);
  const done = operations.filter(o => o.status === "completed");
  const checks = done.filter(o => o.kind === "judge" && o.budget.node.startsWith("check."));
  const summary = job.state.solutionResult;
  const spent = job.state.account;
  const proofs = checks.length
    ? await db.manager.find(AiVerificationReceiptEntity, {
        where: {
          jobId: job.id,
          operationId: In(checks.map(o => o.id)),
          kind: In(["proof.build", "proof.samples", "proof.agreement"])
        },
        order: { createdAt: "ASC", id: "ASC" }
      })
    : [];
  const solutions = proofs.length
    ? await db.manager.find(AiArtifactEntity, {
        where: { ...scope(job), role: "solution" },
        select: ["id"]
      })
    : [];
  const checked = proofs.map(readProof).filter(proof => solutions.some(s => s.id === proof.subject.id));
  const latest = checked[checked.length - 1]?.subject.id;
  const passed = checked.filter(r => r.subject.id === latest && r.outcome === "pass");
  const count = (kind: string) => passed.find(r => r.kind === kind)?.counters.passed ?? 0;
  return progressView.parse({
    turns: spent?.turns ?? done.filter(o => o.kind === "model").length,
    sessions: spent?.sessions ?? (await db.manager.countBy(AiSessionEntity, scope(job))),
    tools: spent?.calls ?? done.filter(o => /^(tool|repair)\./.test(o.budget.node)).length,
    operations: spent?.tools ?? operations.filter(o => ["tool", "judge", "verify"].includes(o.kind)).length,
    maxOperations: job.input.task.budget.tools,
    checks: summary?.checks ?? checks.length,
    repairs: summary?.repairs ?? done.filter(o => o.budget.node.startsWith("repair.")).length,
    plannedCases: job.input.count,
    compiled: summary?.compiled ?? passed.some(r => r.kind === "build"),
    samples: summary?.samples ?? count("samples"),
    differential: summary?.compared ?? count("agreement"),
    error: jobErrorCode(job.error),
    result: summary ? { verdict: summary.verdict, assurance: summary.assurance } : null
  });
}

export async function resources(db: DataSource, job: AiJobEntity) {
  const saved = job.state.account;
  const totals = saved ?? (await jobAccount(db.manager, scope(job)));
  const { provider } = totals;
  const judges = saved ? [] : (await rows(db, job)).filter(o => o.kind === "judge");
  const sum = (key: "cpuMs" | "cases" | "bytes" | "comparisons" | "launches") =>
    judges.every(o => !!o.budget.development?.settled)
      ? judges.reduce((n, o) => n + o.budget.development.settled.usage[key], 0)
      : null;
  const execution = saved?.execution ?? {
    assignments: judges.length,
    cpuMs: sum("cpuMs"),
    cases: sum("cases"),
    bytes: sum("bytes"),
    comparisons: sum("comparisons"),
    launches: sum("launches")
  };
  const cost = provider.cost === null ? null : Math.round(provider.cost * 1e6);
  return resourceView.parse({
    wallMs: saved?.wallMs ?? null,
    artifacts: totals.artifacts,
    storedBytes: totals.storedBytes,
    costMicros: Number.isSafeInteger(cost) ? cost : null,
    currency: provider.currency,
    ...execution
  });
}

type Entry = SolutionReport["checks"][number];
async function failure(result: SolutionResult, item: Entry, solution: boolean) {
  if (item.receipt.outcome === "pass") return null;
  const { info, bytes } = await result.store.read(result.scope, item.report, "verifier");
  check(info.role === "report" && info.origin === "judge" && info.visibility === "holdout");
  const { report }: RecordOfCheck = JSON.parse(bytes.toString());
  const f = report.failure;
  if (!f) return null;
  const visible = solution && ["time", "memory", "runtime", "mismatch"].includes(f.verdict);
  const compile = solution && f.verdict === "compile";
  let { truncated } = report;
  const preview = (value: string) => {
    if (!value) return null;
    if (value.length > 4096) truncated = true;
    return value.slice(0, 4096);
  };
  return {
    verdict: f.verdict,
    input: visible ? preview(f.input) : null,
    expected: visible ? preview(f.expected) : null,
    actual: visible ? preview(f.actual) : null,
    diagnostic: compile ? preview(f.diagnostic) : null,
    truncated,
    withheld: !visible && !compile
  };
}

async function decision(result: SolutionResult, outcome: SolutionReport["outcome"]) {
  if (outcome.verdict !== "review" || outcome.reason !== "request" || !outcome.failure) return null;
  const { info, bytes } = await result.store.read(result.scope, outcome.failure, "verifier");
  check(info.role === "proposal" && info.visibility === "holdout" && info.origin === "model");
  const saved = JSON.parse(bytes.toString());
  check(saved.version === 1 && saved.name === "request_review");
  // Only the two fields addressed to the owner. Evidence and session context stay sealed.
  const { ambiguity, alternatives } = reviewRequest.parse(saved.args);
  return { question: ambiguity, alternatives };
}

export async function evidence(db: DataSource, files: FileService, job: AiJobEntity) {
  if (job.state.graphRetired || !job.state.solutionResult) return null;
  const result = new SolutionResult(db, files, job);
  const report = await result.report();
  const { outcome, candidate, accepted } = report;
  const sources = [...report.files, ...report.repairs.flatMap(p => [p.before, p.after])];
  const checks: Parsed<typeof resultView>["checks"] = [];
  for (const item of report.checks) {
    const { receipt, subject, kind, phase, requested } = item;
    const role =
      candidate && sameRef(candidate, subject) ? "solution" : sources.find(s => sameRef(s.ref, subject))?.role;
    check(role && receipt.evidence && sameRef(receipt.evidence, item.report));
    const { cases, passed, comparisons } = receipt.counters;
    checks.push({
      phase,
      kind,
      subject: role,
      current: !!candidate && sameRef(subject, candidate),
      requested,
      cases,
      passed,
      comparisons,
      outcome: receipt.outcome,
      // eslint-disable-next-line no-await-in-loop -- Read bounded failure previews serially.
      failure: await failure(result, item, role === "solution")
    });
  }
  const repairs: Parsed<typeof resultView>["repairs"] = [];
  for (const { before, after, failure: why } of report.repairs) {
    if (
      before.role !== "solution" ||
      before.author !== "solver" ||
      after.role !== "solution" ||
      after.author !== "solver"
    )
      continue;
    // eslint-disable-next-line no-await-in-loop -- Keep only one pair of revisions resident.
    const [a, b] = await Promise.all([result.source(before.ref), result.source(after.ref)]);
    const { added, removed, truncated, text } = unifiedDiff(a.toString(), b.toString());
    repairs.push({
      before: before.ref.digest,
      after: after.ref.digest,
      check: report.checks.findIndex(item => sameRef(item.report, why)),
      added,
      removed,
      truncated,
      diff: text || null
    });
  }
  return resultView.parse({
    ...(report.protocol && job.input.protocol && { protocol: report.protocol }),
    verdict: outcome.verdict,
    reading: report.reading ?? null,
    decision: await decision(result, outcome),
    reason: outcome.verdict === "review" ? outcome.reason : null,
    assurance: report.assurance,
    digest: job.status === "completed" ? (accepted?.digest ?? null) : null,
    samples: report.samples,
    confirmations: report.confirmations,
    differential: report.differential,
    explanation: report.explanation ?? null,
    complexity: report.complexity ?? null,
    explanationCurrent: !!report.explanationBasis && !!candidate && sameRef(report.explanationBasis, candidate),
    checks,
    repairs
  });
}
