import { createHash } from "crypto";

import type { AiTestdataManifestEntity } from "./ai-testdata-manifest.entity";
import { AiError } from "./ai.types";

import { canonicalJson } from "../problem/canonical-json";
import type { ProblemDataVersionEntity } from "../problem/problem-data-version.entity";
import { dataVersionDigest } from "../problem/problem-data-version.service";
import type { ProblemJudgeInfoTraditional } from "../problem-type/types/traditional/problem-judge-info.interface";

export interface ReviewDecision {
  problemId: number;
  jobId: string;
  original: string;
  proposed: string;
  statementRevision: string;
  change: "group-min" | "boundary";
}

export interface ReferenceReplay {
  dataVersion: string;
  source: string;
  status: string;
  score: number;
  acceptedCases: number;
  acceptedSamples: number;
}

export interface ReviewedInstallation extends ReviewDecision {
  version: 1;
  actorId: number;
  at: string;
  manifestId: string;
  digest: string;
  reference: string;
  alternative: string;
  count: number;
  samples: number;
  receipt: string;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const valid = (s: string) => /^[0-9a-f]{64}$/.test(s);
const refuse = (): never => {
  throw new AiError("CANDIDATE_DIGEST_MISMATCH");
};

/** A review may certify one named correction, never replace or reinterpret an installation. */
export function reviewScope(
  decision: ReviewDecision,
  manifest: AiTestdataManifestEntity,
  before: ProblemDataVersionEntity,
  after: ProblemDataVersionEntity,
  hashes: Record<string, string>,
  alternatives: { code: string }[]
) {
  const { installation: proof, referenceAgreement } = manifest.evidence;
  if (
    !proof ||
    manifest.state !== "approved" ||
    !manifest.installed ||
    manifest.evidence.reviewedInstallation ||
    proof.jobId !== decision.jobId ||
    proof.jobId !== manifest.jobId ||
    proof.manifestId !== manifest.id ||
    proof.digest !== manifest.digest ||
    proof.problemId !== manifest.problemId ||
    manifest.problemId !== decision.problemId ||
    !valid(proof.reference) ||
    referenceAgreement?.agreed !== proof.count ||
    referenceAgreement.total !== proof.count ||
    proof.count < 1 ||
    proof.dataVersion !== decision.original ||
    before?.digest !== decision.original ||
    after?.digest !== decision.proposed ||
    after.version <= before.version ||
    [before, after].some(
      v =>
        v.problemId !== decision.problemId ||
        v.problemType !== "Traditional" ||
        dataVersionDigest(v) !== v.digest ||
        v.testData.some(f => !valid(f.sha256) || hashes[f.uuid] !== f.sha256)
    ) ||
    canonicalJson(before.samples) !== canonicalJson(after.samples) ||
    before.testData.find(f => f.filename === "std.cpp")?.sha256 !== proof.reference
  )
    return refuse();
  const original = before.judgeInfo as ProblemJudgeInfoTraditional;
  if (
    !["tokens", "integers", "binary"].includes(original.checker?.type) ||
    !original.subtasks?.length ||
    original.subtasks.some(
      group => group.scoringType !== "Sum" || !group.testcases?.length || group.testcases.some(c => c.points != null)
    ) ||
    original.subtasks.flatMap(group => group.testcases).length !== proof.count
  )
    return refuse();
  const expected = structuredClone(original);
  const files = [...before.testData];
  if (decision.change === "group-min") {
    for (const group of expected.subtasks) group.scoringType = "GroupMin";
  } else if (decision.change === "boundary" && expected.subtasks.length === 1) {
    const names = new Set(files.map(f => f.filename));
    const added = after.testData.filter(f => !names.has(f.filename));
    const input = added.find(f => f.filename.endsWith(".in"));
    const output = added.find(f => f.filename.endsWith(".out"));
    if (
      added.length !== 2 ||
      !input ||
      !output ||
      input.filename.slice(0, -3) !== output.filename.slice(0, -4) ||
      files.some(f => f.sha256 === input.sha256)
    )
      return refuse();
    files.push(input, output);
    files.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
    expected.subtasks[0].testcases.push({ inputFile: input.filename, outputFile: output.filename });
  } else return refuse();
  if (
    canonicalJson(expected) !== canonicalJson(after.judgeInfo) ||
    canonicalJson(files) !== canonicalJson(after.testData)
  )
    return refuse();
  const alternative = alternatives?.find(
    c => typeof c.code === "string" && c.code.trim() && hash(c.code) !== proof.reference
  );
  if (!alternative) return refuse();
  return {
    alternative: alternative.code,
    scope: {
      ...decision,
      manifestId: manifest.id,
      digest: manifest.digest,
      reference: proof.reference,
      alternative: hash(alternative.code),
      count: proof.count + Number(decision.change === "boundary"),
      samples: Array.isArray(after.samples) ? after.samples.length : 0
    }
  };
}

export function verifiedRevision(
  scope: ReturnType<typeof reviewScope>["scope"],
  actorId: number,
  replays: ReferenceReplay[]
): ReviewedInstallation {
  if (
    replays.length !== 2 ||
    [scope.reference, scope.alternative].some((source, index) => {
      const run = replays[index];
      return (
        run?.source !== source ||
        run.dataVersion !== scope.proposed ||
        run.status !== "Accepted" ||
        run.score !== 100 ||
        run.acceptedCases !== scope.count ||
        run.acceptedSamples !== scope.samples
      );
    })
  )
    return refuse();
  const body = { ...scope, version: 1 as const, actorId, at: new Date().toISOString() };
  return { ...body, receipt: hash(canonicalJson(body)) };
}

export function reviewedCount(manifest: AiTestdataManifestEntity, dataVersion: string) {
  const record = manifest.evidence.reviewedInstallation;
  const proof = manifest.evidence.installation;
  if (
    !record ||
    record.version !== 1 ||
    !proof ||
    !valid(record.receipt) ||
    !valid(record.alternative) ||
    record.alternative === proof.reference ||
    !Number.isSafeInteger(record.actorId) ||
    record.actorId < 1 ||
    record.original !== proof.dataVersion ||
    record.proposed !== dataVersion ||
    !valid(dataVersion) ||
    record.jobId !== manifest.jobId ||
    record.manifestId !== manifest.id ||
    record.digest !== manifest.digest ||
    record.problemId !== manifest.problemId ||
    record.reference !== proof.reference ||
    !["group-min", "boundary"].includes(record.change) ||
    record.count !== proof.count + Number(record.change === "boundary")
  )
    return null;
  const { receipt, ...body } = record;
  return hash(canonicalJson(body)) === receipt ? record.count : null;
}
