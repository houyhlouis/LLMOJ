import { createHash } from "crypto";

import {
  AI_MALFORMED_OUTPUT,
  aiContractDigest,
  aiProfileRole,
  executable,
  checkSubject,
  closureProbes,
  permitsReuse,
  searchSchedule,
  validGeneratorDraw,
  validVerificationPolicy,
  type AiCheck,
  type AiDevelopmentInput,
  type AiCheckRequest,
  type AiFailureObservation,
  type AiExecutionRecord,
  type AiCorpusCase,
  type AiHoldoutExclusion,
  type AiReplayRequest,
  type AiSampleSnapshot
} from "@libreoj/judge-protocol";
import { EntityManager, In } from "typeorm";

import { AiVerificationReceiptEntity, type CheckSummary } from "./ai-verification-receipt.entity";
import { drawGaps, exhaustedSequence, type RestoredDraws } from "./ai-dataset";
import { selectionRows, type Selection, type Target } from "./verification/selection";
import { protectedInputs } from "./ai-sample-origin";
import { AiError } from "./ai.types";

type Scenario = { subtask: number; seed: number };
interface Request extends AiCheckRequest {
  confirmedDraws?: string[];
  jobId: string;
  operation?: string;
  replay?: AiReplayRequest;
  checkerCode?: string;
  validatorCode?: string;
  cases?: Scenario[];
  boundaryCases?: Scenario[];
  holdoutExclusion?: AiHoldoutExclusion;
  samples?: { input: string; output: string }[];
  sampleFiles?: { inputFile: string; outputFile: string }[];
  sampleSnapshot?: AiSampleSnapshot;
  quality?: {
    smallGeneratorSearch?: 1;
    searchBatches?: 1;
    smallMakeCode?: string;
    oracleCode?: string;
    extraAttempts?: number;
    fuzzCases?: Scenario[];
    alternatives: { code: string }[];
    challenges: { id?: string; kind?: string; code: string; subtasks?: number[] }[];
  };
}
export interface VerificationResult {
  corpus?: AiCorpusCase[];
  finalCases?: Scenario[];
  replay?: { runs?: unknown };
  qualification?: {
    baselines?: { id: string; sample: number; verdict: string }[];
    rejected?: string[];
    fuzzPassed?: number;
    reserveWidth?: number;
  };
  validation?: {
    quality?: {
      extraAttemptsUsed?: number;
      fuzzPassed?: number;
      fuzzDistinct?: number;
      search?: { attempts: number; budget: number; found: number; unplaced: number; promoted: number };
      replacements?: { case: number; source: string; generator?: string; kills: string[]; moved: string[] }[];
      challengeResults?: { id: string; verdict: string; killedBy: number; tested: number; kills: number }[];
      matrix?: { case: number; passed: string[]; killed: string[] }[];
    };
  };
}

const invalid = () => new AiError("INVALID_SANDBOX_RESPONSE");
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const generator = (role: string) => role === "make" || role === "quality-small-make";

function domainDraws(checks: AiCheck[], subtask: number) {
  return checks.filter(item => !item.draw?.repeat && generator(item.role) && item.args[0] === String(subtask));
}

function developmentSource(request: Request) {
  return aiContractDigest({
    task: request.verification.task,
    ...(request.dataset && { dataset: request.dataset }),
    validator: request.validatorCode,
    generator: request.quality?.smallMakeCode
  });
}

function developmentHistory(request: Request, subtask: number) {
  return (
    request.verification.development?.filter(
      member => member.subtask === subtask && !request.holdoutExclusion?.retired?.includes(sha(member.input))
    ) || []
  );
}

/** Build a repair example independently of private evidence. Only the
 * admitted public examples and a fixed set of generic tiny inputs can
 * appear in a prompt, even if a worker supplies an arbitrary diagnostic. */
export function generatorFeedback(request: Request, execution: AiExecutionRecord, failure: AiFailureObservation) {
  if (!request.verification || !execution?.verification || failure?.kind !== "generator_too_narrow") return undefined;
  const { subtask, role } = failure;
  if (!generator(role) || !request.cases?.some(c => c.subtask === subtask)) return undefined;
  const { checks } = execution.verification;
  const generated = domainDraws(checks, subtask);
  if (generated.length < 8 || !generated.some(c => c.role === role)) return undefined;
  const probes = checks.filter(c => c.phase === "domain" && c.role === "validator" && c.args[0] === String(subtask));
  const accepted = new Set(probes.filter(c => c.outcome === "pass").map(c => c.input));
  const outputs = new Set(generated.map(c => c.output));
  const counts = /^Subtask (\d+), (\d+) distinct inputs in (\d+) draws$/.exec(failure.subject);
  if (!counts || Number(counts[1]) !== subtask) return undefined;
  const distinct = Number(counts[2]);
  const draws = Number(counts[3]);
  if (
    draws < generated.length + developmentHistory(request, subtask).length ||
    draws > generated.length + developmentHistory(request, subtask).length + execution.reuse.inputs ||
    distinct < outputs.size ||
    distinct > draws ||
    distinct >= accepted.size
  )
    return undefined;
  const forbidden = new Set([...(request.verification.exclude || []), ...(request.holdoutExclusion?.retired || [])]);
  for (const digest of Object.values(request.sampleSnapshot?.hashes || {})) forbidden.add(digest);
  // The initial members include generator checkpoints, which carry no new launch.
  for (const probe of probes.slice(0, distinct)) forbidden.add(probe.input);
  for (const c of checks) {
    if (generator(c.role)) forbidden.add(c.output);
    else if (!["domain", "sample"].includes(c.phase)) forbidden.add(c.input);
  }
  const examples = request.samples?.map(sample => sample.input).filter(text => Buffer.byteLength(text) <= 512) || [];
  for (let n = -32; n <= 128; n++) examples.push(String(n), `${n}\n`);
  for (let code = 33; code <= 126; code++) {
    const word = String.fromCharCode(code);
    examples.push(word, `${word}\n`);
  }
  for (let n = 1; n <= 4; n++)
    for (let i = 0; i < 2 ** n; i++) {
      const bits = i.toString(2).padStart(n, "0");
      examples.push(`${bits}\n`, `${n}\n${bits.split("").join(" ")}\n`, `${n} ${bits.split("").join(" ")}\n`);
    }
  const input = examples.find(text => accepted.has(sha(text)) && !forbidden.has(sha(text)));
  const detail = input == null ? "" : ` One legal input never generated was ${JSON.stringify(input)}.`;
  return `Generator too narrow for subtask ${subtask}. It made ${distinct} distinct inputs in ${draws} draws.${detail} Cover the missing legal families without hardcoding an example.`;
}

// A filtered independent run can stop at the first pass. Preserve a hint
// from qualification for the same program without transferring its witness.
function searchProgram(request: Request, source: string, code: string) {
  return aiContractDigest([source, request.quality.oracleCode, request.checkerCode || request.checker, code]);
}

function smallFailures(request: Request, checks: AiCheck[]) {
  const source = developmentSource(request);
  const failures = request.quality.challenges.flatMap(({ code, kind }, i) => {
    if (kind !== "wrong") return [];
    const role = `quality-challenge-${request.buildReceipts.challenges?.[i] ?? i}`;
    const failure = checks.find(
      item =>
        item.phase === "differential" &&
        item.role === role &&
        ((item.outcome === "WA" && item.basis === "candidate_oracle") ||
          (!item.basis && ["RE", "TLE", "MLE"].includes(item.outcome)))
    );
    if (!failure) return [];
    const subtask = Number(
      checks.find(
        item =>
          item.phase === "differential" &&
          item.role === "validator" &&
          item.input === failure.input &&
          item.outcome === "pass"
      )?.args[0]
    );
    return subtask ? [{ program: searchProgram(request, source, code), subtask }] : [];
  });
  return failures.length ? failures : undefined;
}

/** Only a database-confirmed observation is a possible cache source. This list
 * is a transport hint, excluded from operation identity. Input exclusions are
 * part of the logical request and follow the job across workers. */
export async function verificationContext(manager: EntityManager, request: Request) {
  if (!request.verification) return {};
  if (!request.buildReceipts || !validVerificationPolicy(request.verification)) throw invalid();
  const excluded = new Set<string>(request.verification.official ? request.verification.exclude : []);
  let development: AiDevelopmentInput[];
  const source = developmentSource(request);
  const confirmedAttempts: string[] = [];
  const confirmedDraws = new Set<string>();
  const failures = new Map<string, number>();
  // Every summary can include a private development cohort. Never load the
  // entire history into memory in a single query.
  const pageSize = 16;
  for (let skip = 0; ; skip += pageSize) {
    // eslint-disable-next-line no-await-in-loop -- Read and release one bounded page at a time.
    const prior = await manager.find(AiVerificationReceiptEntity, {
      select: { attemptId: true, summary: true },
      where: { jobId: request.jobId, kind: "operation" },
      order: { createdAt: "DESC", id: "DESC" },
      skip,
      take: pageSize
    });
    if (skip + prior.length > 4096) throw invalid();
    for (const { attemptId, summary } of prior) {
      if (summary.kind !== "operation") continue;
      if (!summary.capability.verificationReceipts) continue;
      if (!!request.verification.official === !!summary.capability.semanticControls) confirmedAttempts.push(attemptId);
      if (summary.operation === "qualify")
        for (const { program, subtask } of summary.smallFailures || [])
          if (!failures.has(program)) failures.set(program, subtask);
      if (summary.operation === (request.operation || "generate"))
        for (const id of summary.draws || []) {
          if (confirmedDraws.size >= 12000) break;
          confirmedDraws.add(id);
        }
      if (
        !development &&
        summary.operation === "qualify" &&
        summary.development?.source === source &&
        summary.development.inputs.length
      )
        development = summary.development.inputs;
      if (["qualify", "replay", "validate-reference"].includes(summary.operation))
        for (const digest of summary.inputs || []) excluded.add(digest);
      if (excluded.size > 100000) throw invalid();
    }
    if (prior.length < pageSize) break;
  }
  const hints =
    failures.size && request.dataset && request.quality?.smallGeneratorSearch === 1
      ? request.quality?.challenges.map(c => failures.get(searchProgram(request, source, c.code)) || 0)
      : undefined;
  return {
    confirmedAttempts,
    confirmedDraws: [...confirmedDraws],
    verification: {
      ...request.verification,
      ...((request.operation || "generate") === "generate" && {
        exclude: [...excluded].sort(),
        ...(hints?.some(Boolean) && { smallFailures: hints }),
        ...(development && { development })
      })
    }
  };
}

export function observationReference(jobId: string, attempt: string, ordinal: number) {
  const key = aiContractDigest({ jobId, attempt, ordinal, kind: "check" });
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-8${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

type TargetCheck = Pick<AiCheck, "input" | "output" | "answerDigest" | "outcome" | "expected" | "expectedMeaning">;
export class RejectedTarget extends AiError {
  constructor(
    readonly role: string,
    readonly reason: string
  ) {
    super("AI_TARGET_REJECTED", `${role}: ${reason}`);
  }
}

// Keep malformed evidence separate from a valid observation of a poor target.
function targetIssue(checks: TargetCheck[], slow = false) {
  const inputs = new Set<string>();
  const counts = new Map<string, number>();
  const meanings = new Map<string, string>();
  const passed = new Set<string>();
  const answers = new Set<string>();
  const canonical = new Map<string, string>();
  let executionFailure = false;
  for (const item of checks) {
    if (!slow && ["RE", "TLE", "MLE"].includes(item.outcome)) {
      if (inputs.has(item.input)) return "invalid";
      inputs.add(item.input);
      executionFailure = true;
      continue;
    }
    if (!item.output || !item.answerDigest || inputs.has(item.input)) return "invalid";
    if (meanings.has(item.output) && meanings.get(item.output) !== item.answerDigest) return "invalid";
    meanings.set(item.output, item.answerDigest);
    inputs.add(item.input);
    counts.set(item.answerDigest, (counts.get(item.answerDigest) || 0) + 1);
    if (item.outcome === "pass") {
      const meaning = item.expectedMeaning ?? item.answerDigest;
      if (item.expected) {
        if (canonical.has(item.expected) && canonical.get(item.expected) !== meaning) return "invalid";
        canonical.set(item.expected, meaning);
      }
      answers.add(meaning);
      passed.add(item.answerDigest);
    } else if (item.outcome !== "WA" || slow) return "invalid";
  }
  if (!inputs.size) return "invalid";
  if (slow) return null;
  if (executionFailure) return "small-case-execution-failed";
  if ([...counts.values()].some(n => n * 10 > inputs.size * 9)) return "near-constant-output";
  return passed.size < 2 || answers.size < 2 ? "two-distinct-correct-answers-required" : null;
}

export function credibleTarget(checks: TargetCheck[], slow = false) {
  return !targetIssue(checks, slow);
}

type SearchDraw = { role: string; output: string; ordinal: number; repeated: boolean };

function initialExclusions(request: Request) {
  const seen = new Set([...(request.holdoutExclusion?.retired || []), ...(request.verification.exclude || [])]);
  for (const domain of request.verification.exhaustive || []) for (const input of domain.inputs) seen.add(sha(input));
  return seen;
}

// Only used coordinates participate. A target caught before search, or in
// an earlier wave, need not consume the rest of its assignment.
function searchOrder(request: Request, checks: AiCheck[], keys: Iterable<string>) {
  const used = new Set(keys);
  const order = new Map<string, number>();
  if (!used.size) return order;
  if (!request.quality.searchBatches) {
    // Single-probe requests increment the scenario number on each attempt.
    const seed = (key: string) => Number(key.split(":")[1]);
    for (const key of [...used].sort((a, b) => seed(a) - seed(b) || a.localeCompare(b))) order.set(key, -1);
    return order;
  }
  const failed = new Set<string>();
  for (const c of checks)
    if (
      c.phase === "independent" &&
      ((c.basis === "candidate_oracle" && c.outcome === "WA") || (!c.basis && ["RE", "TLE", "MLE"].includes(c.outcome)))
    )
      failed.add(c.role);
  const observed = new Set<number>();
  const targets = request.quality.challenges.map(({ kind, subtasks }, i) => {
    if (failed.has(`quality-challenge-${request.buildReceipts.challenges?.[i] ?? i}`)) observed.add(i);
    return { kind, subtasks };
  });
  const plans = searchSchedule(
    request.cases,
    targets,
    new Set(request.verification.exhaustive?.map(d => d.subtask)),
    request.verification.smallFailures,
    observed
  );
  for (const plan of plans)
    for (const { subtask, seed, target } of plan) {
      const key = `${subtask}:${seed}`;
      if (used.has(key)) order.set(key, target);
    }
  if (order.size !== used.size) throw invalid();
  return order;
}

function exclusionsBefore(request: Request, checks: AiCheck[], phase: string, coordinate: string) {
  const seen = phase === "differential" ? new Set<string>() : initialExclusions(request);
  const accepted = new Map<string, string>();
  const searches = new Set<string>();
  for (const c of checks) {
    if (c.phase === "search" && c.draw) searches.add(c.args.join(":"));
    if (c.role !== "validator" || c.outcome !== "pass" || c.phase === "domain") continue;
    if (c.args[0] === "0" && phase !== "differential" && ["sample", "independent"].includes(c.phase)) seen.add(c.input);
    const key = [c.phase, ...c.args].join(":");
    if (accepted.has(key)) throw invalid();
    accepted.set(key, c.input);
  }
  const visit = (kind: string, key: string) => {
    if (kind === phase && key === coordinate) return true;
    const input = accepted.get(`${kind}:${key}`);
    if (input) seen.add(input);
    return false;
  };
  const small = phase === "differential" ? "differential" : "independent";
  for (const { subtask, seed } of request.quality.fuzzCases) if (visit(small, `${subtask}:${seed}`)) return seen;
  const official = new Set(request.cases.map(c => `${c.subtask}:${c.seed}`));
  for (const { subtask, seed } of request.boundaryCases || [])
    if (!official.has(`${subtask}:${seed}`)) visit("boundary", `${subtask}:${seed}`);
  for (const { subtask, seed } of request.cases) if (visit("holdout", `${subtask}:${seed}`)) return seen;
  for (const key of searchOrder(request, checks, searches).keys()) if (visit("search", key)) return seen;
  throw invalid();
}

function validateCoverage(
  request: Request,
  result: VerificationResult,
  checks: AiCheck[],
  groups: Map<string, AiCheck[]>,
  searches: Map<string, SearchDraw>,
  outputs: Map<string, string[]>
) {
  const strict = request.verification.official === 1;
  const preflight = request.operation === "qualify";
  const retired = new Set(request.holdoutExclusion?.retired);
  const seen = initialExclusions(request);
  const validating = request.operation === "validate-reference";
  const quality: Request["quality"] = validating
    ? { fuzzCases: [], challenges: [], alternatives: [] }
    : request.quality;
  if (!quality || !Array.isArray(quality.fuzzCases)) throw invalid();
  const alternatives = quality.alternatives.map((_, i) => `quality-alt-${i}`);
  const cases = new Map<string, AiCheck[]>();
  for (const group of groups.values()) {
    for (const check of group) {
      if (check.draw && !check.draw.repeat) {
        const key = [check.phase, ...check.args].join(":");
        if (!outputs.has(key)) outputs.set(key, []);
        outputs.get(key)[check.draw.ordinal] = check.output;
      }
      if (check.role === "validator" && !check.basis && check.outcome === "pass") {
        const key = [check.phase, ...check.args].join(":");
        if (cases.has(key)) throw invalid();
        cases.set(key, group);
      }
    }
  }
  // Replay fresh and restored outputs together against this attempt's exclusions.
  const checkDraws = (key: string, accepted: string | undefined, excluded: Set<string>) => {
    const draws = outputs.get(key);
    if (!draws) return;
    for (const [index, output] of draws.entries()) {
      if (index === draws.length - 1 && output === accepted) continue;
      if (!retired.has(output) && !excluded.has(output)) throw invalid();
    }
    outputs.delete(key);
  };
  const row = (phase: string, subtask: number, seed: number) => {
    const group = cases.get(`${phase}:${subtask}:${seed}`);
    if (!group) throw invalid();
    return group;
  };
  const requireAgreement = (group: AiCheck[], basis: AiCheck["basis"], expected?: string, oracleOnly = false) => {
    const wantsOracle = basis === "candidate_oracle";
    const reference = wantsOracle ? "quality-oracle" : "std";
    const answer =
      expected || group.find(item => item.role === reference && !item.basis && item.outcome === "pass")?.output;
    if (
      !answer ||
      group.some(check => check.basis === basis && check.expected !== answer && basis !== "official_sample")
    )
      throw invalid();
    for (const name of oracleOnly ? [reference] : ["std", ...alternatives, ...(wantsOracle ? [reference] : [])])
      if (
        !group.some(
          item => item.role === name && item.basis === basis && item.outcome === "pass" && item.expected === answer
        )
      )
        throw invalid();
  };
  const samples = (request.samples || []).map(({ input, output }) => ({
    input: sha(input),
    output: sha(output),
    phase: "sample"
  }));
  const hidden = new Set(protectedInputs(request.sampleSnapshot));
  for (const pair of request.sampleFiles || []) {
    const { hashes } = request.sampleSnapshot || {};
    samples.push({
      input: hashes?.[pair.inputFile],
      output: hashes?.[pair.outputFile],
      phase: hidden.has(pair.inputFile) ? "independent" : "sample"
    });
  }
  const challenges = quality.challenges.map(({ id, kind, subtasks }, i) => ({
    kind,
    id,
    subtasks,
    role: `quality-challenge-${request.buildReceipts.challenges?.[i] ?? i}`
  }));
  for (const failure of result.qualification?.baselines || []) {
    const sample = samples[failure.sample - 1];
    const target = challenges.find(c => c.id === failure.id);
    if (
      !sample ||
      !target ||
      !row(sample.phase, 0, failure.sample).some(
        item =>
          item.role === target.role &&
          item.outcome === failure.verdict &&
          (failure.verdict === "WA"
            ? item.basis === "official_sample" && item.expected === sample.output
            : !item.basis) &&
          (!["TLE", "MLE"].includes(failure.verdict) ||
            groups
              .get(`confirmation:${sample.input}`)
              ?.some(c => c.role === target.role && !c.basis && c.outcome === failure.verdict))
      )
    )
      throw invalid();
  }
  const baseline = new Set(result.qualification?.baselines?.map(b => b.id));
  const rejected = new Set(result.qualification?.rejected);
  for (const [index, sample] of samples.entries()) {
    const group =
      validating && !request.validatorCode
        ? groups.get(`${sample.phase}:${sample.input}`)
        : row(sample.phase, 0, index + 1);
    if (!group || sample.input !== group[0].input || !sample.output) throw invalid();
    seen.add(sample.input);
    requireAgreement(group, "official_sample", sample.output);
    for (const { id, role } of challenges)
      if (
        !baseline.has(id) &&
        !group.some(
          c => c.role === role && c.basis === "official_sample" && c.expected === sample.output && c.outcome === "pass"
        )
      )
        throw invalid();
  }
  if (validating) return undefined;
  const validatedChecker = new Set<number>();
  const probe = (group: AiCheck[], subtask: number) => {
    if (!request.checkerCode || validatedChecker.has(subtask)) return;
    const oracle = group.find(item => item.role === "quality-oracle" && !item.basis && item.outcome === "pass");
    if (
      !oracle ||
      !group.some(
        item =>
          item.basis === "checker_probe" &&
          item.outcome === "WA" &&
          item.role === "checker" &&
          item.expected === oracle.output &&
          item.output === sha(AI_MALFORMED_OUTPUT)
      )
    )
      throw invalid();
    validatedChecker.add(subtask);
  };
  const unique = new Set<string>();
  const phase = preflight ? "differential" : "independent";
  const fuzz =
    preflight &&
    request.buildReceipts.challenges &&
    baseline.size === challenges.length &&
    result.qualification?.fuzzPassed === 0
      ? []
      : quality.fuzzCases;
  const adaptive = request.verification.developmentCases;
  const minimum = preflight && adaptive ? Math.max(adaptive, 2 * new Set(fuzz.map(c => c.subtask)).size) : fuzz.length;
  const passed = new Set<string>();
  if (strict) {
    const ordinary = new Set(
      request.cases
        .filter(c => !request.verification.exhaustive?.some(d => d.subtask === c.subtask))
        .map(c => c.subtask)
    );
    if (
      preflight ||
      !request.dataset ||
      !alternatives.length ||
      !challenges.some(c => c.kind === "wrong") ||
      (ordinary.size && fuzz.length < 64) ||
      new Set(fuzz.map(c => c.subtask)).size !== ordinary.size ||
      fuzz.some(c => !ordinary.has(c.subtask)) ||
      [...ordinary].some(id => !fuzz.some(c => c.subtask === id))
    )
      throw invalid();
  }
  const credibility = new Map<string, AiCheck[]>();
  const observe = (role: string, group: AiCheck[], basis: string) => {
    const runs = group.filter(c => c.role === role && !c.basis);
    const comparisons = group.filter(c => c.role === role && c.basis === basis);
    if (runs.length !== 1 || comparisons.length > 1) throw invalid();
    const [run] = runs;
    const [comparison] = comparisons;
    const list = credibility.get(role) || [];
    if (!comparison && basis === "candidate_oracle" && !run.origin && ["RE", "TLE", "MLE"].includes(run.outcome)) {
      list.push(run);
      credibility.set(role, list);
      return;
    }
    const referenceMeaning = request.verification.targetMeanings === 1;
    if (
      !comparison?.output ||
      !!comparison.expectedMeaning !== (comparison.outcome === "pass" && referenceMeaning) ||
      !["pass", "WA"].includes(comparison.outcome) ||
      (request.checkerCode && comparison.outcome === "WA" && comparison.score !== 0)
    )
      throw invalid();
    // An older custom or floating checker could accept different answers
    // for the same reference without reporting their shared meaning.
    const prior =
      !referenceMeaning && (request.checkerCode || (request.checker as { type?: string })?.type === "floats");
    list.push(prior ? { ...comparison, expected: undefined } : comparison);
    credibility.set(role, list);
  };
  // Older workers attest full agreement on every draw. A reserve wave
  // relaxes only the extra rows after all ordinary agreement obligations.
  const width = result.qualification?.reserveWidth;
  const limit = Math.max(minimum, 64);
  if (
    width !== undefined &&
    (!preflight ||
      strict ||
      !adaptive ||
      fuzz.length !== 256 ||
      !Number.isSafeInteger(width) ||
      width < 1 ||
      width > (request.checkerCode ? 1 : 4))
  )
    throw invalid();
  let wave = passed;
  const failedSlow = new Set<string>();
  let covered = 0;
  for (const [index, { subtask, seed }] of fuzz.entries()) {
    const reserve = !!width && index >= limit;
    if (reserve && (index - limit) % width === 0) wave = new Set(passed);
    const previous = wave;
    const needed = challenges.filter(
      ({ role, kind, id, subtasks }) =>
        subtasks.includes(subtask) &&
        !baseline.has(id) &&
        !failedSlow.has(id) &&
        (strict ||
          !adaptive ||
          (preflight && index < minimum) ||
          (!preflight && kind !== "wrong") ||
          (kind === "wrong" && !previous.has(`${role}:${subtask}`)))
    );
    if (index >= minimum && !needed.length) {
      if (reserve && cases.has(`${phase}:${subtask}:${seed}`)) throw invalid();
      continue;
    }
    covered++;
    const group = row(phase, subtask, seed);
    const { input } = group[0];
    checkDraws(`${phase}:${subtask}:${seed}`, input, preflight ? unique : seen);
    if (unique.has(input) || (!preflight && seen.has(input)) || retired.has(input)) throw invalid();
    if (strict && group[0].size > 1048576) throw invalid();
    unique.add(input);
    seen.add(input);
    if (
      reserve &&
      group.some(
        item =>
          !["validator", "quality-oracle"].includes(item.role) && !needed.some(target => target.role === item.role)
      )
    )
      throw invalid();
    requireAgreement(group, "candidate_oracle", undefined, reserve);
    probe(group, subtask);
    for (const { role, id, kind } of needed) {
      const outcome = group.find(
        c =>
          c.role === role && (c.basis === "candidate_oracle" || (!c.basis && ["RE", "TLE", "MLE"].includes(c.outcome)))
      )?.outcome;
      if (strict) observe(role, group, "candidate_oracle");
      if (outcome === "pass") passed.add(`${role}:${subtask}`);
      else if (!["WA", "RE", "TLE", "MLE"].includes(outcome)) throw invalid();
      else if (kind === "slow") {
        if (!preflight || !rejected.has(id)) throw invalid();
        failedSlow.add(id);
      }
    }
  }
  for (const { role, id, subtasks } of challenges) {
    const missing = subtasks.some(s => fuzz.some(c => c.subtask === s) && !passed.has(`${role}:${s}`));
    if (!baseline.has(id) && (missing || failedSlow.has(id)) !== rejected.has(id)) throw invalid();
  }
  if (preflight) {
    if (result.qualification?.fuzzPassed !== covered || outputs.size) throw invalid();
    return undefined;
  }
  const ordinary = new Set(request.cases.map(c => `${c.subtask}:${c.seed}`));
  for (const { subtask, seed } of request.boundaryCases || []) {
    if (ordinary.has(`${subtask}:${seed}`)) continue;
    const boundary = row("boundary", subtask, seed);
    checkDraws(`boundary:${subtask}:${seed}`, boundary[0].input, retired);
    if (retired.has(boundary[0].input)) throw invalid();
    requireAgreement(boundary, "reference_output");
    seen.add(boundary[0].input);
  }
  // Collisions are decided in request order across all subtasks. A parallel
  // worker can report a later row first, but cannot use it to skip a draw.
  const domains = new Map(request.verification.exhaustive?.map(d => [d.subtask, d.inputs]));
  for (const { subtask, seed } of request.cases) {
    if (domains.has(subtask)) continue;
    const group = row("holdout", subtask, seed);
    requireAgreement(group, "reference_output");
    checkDraws(`holdout:${subtask}:${seed}`, group[0].input, seen);
    if (seen.has(group[0].input)) throw invalid();
    seen.add(group[0].input);
  }
  const unseededSearch = new Set<string>();
  for (const [key, group] of cases) {
    if (group[0].phase === "holdout" && !ordinary.has(key.slice("holdout:".length))) throw invalid();
    if (group[0].phase !== "search") continue;
    requireAgreement(group, "reference_output");
    if (!request.dataset) {
      if (seen.has(group[0].input) || unseededSearch.has(group[0].input)) throw invalid();
      unseededSearch.add(group[0].input);
    }
  }
  if (
    !Array.isArray(result.corpus) ||
    result.corpus.length !== request.cases.length ||
    new Set(result.corpus.filter(item => !domains.has(item.subtask)).map(item => item.input.sha256)).size !==
      result.corpus.filter(item => !domains.has(item.subtask)).length
  )
    throw invalid();
  const report = result.validation?.quality;
  if (
    !Array.isArray(report?.matrix) ||
    !Array.isArray(report.challengeResults) ||
    report.fuzzPassed !== covered ||
    report.fuzzDistinct !== unique.size ||
    new Set(report.matrix.map(entry => entry.case)).size !== report.matrix.length
  )
    throw invalid();
  const confirmResource = (run: AiCheck) => {
    if (!["TLE", "MLE"].includes(run.outcome)) return;
    const repeats = groups.get(`confirmation:${run.input}`)?.filter(c => c.role === run.role) || [];
    if (
      run.origin ||
      (strict ? repeats.length !== 2 || repeats.some((r, i) => r.trial !== i + 1) : !repeats.length) ||
      repeats.some(c => c.origin || c.outcome !== run.outcome || c.size !== run.size)
    )
      throw invalid();
  };
  if (request.dataset) {
    const { search, replacements } = report;
    if (
      !Array.isArray(replacements) ||
      search?.attempts !== searches.size ||
      report.extraAttemptsUsed !== searches.size ||
      search.budget !== quality.extraAttempts ||
      searches.size > search.budget ||
      search.promoted !== 0 ||
      search.found > searches.size ||
      search.found !== replacements.length + search.unplaced ||
      replacements.some(item => item.source !== "search" || !!item.generator !== !!quality.smallGeneratorSearch)
    )
      throw invalid();
    for (const [key, targetIndex] of searchOrder(request, checks, searches.keys())) {
      const draw = searches.get(key);
      const [subtask, seed] = key.split(":").map(Number);
      const group = cases.get(`search:${key}`);
      checkDraws(`search:${key}`, group?.[0].input, seen);
      if (
        seed < 1000000000 ||
        ordinary.has(key) ||
        domains.has(subtask) ||
        !request.cases.some(c => c.subtask === subtask && c.seed > 2) ||
        !challenges.some(c => c.subtasks.includes(subtask) && (draw.role === "make" || c.kind === "wrong")) ||
        // Only a fully excluded small family may consume an attempt without a validated row.
        (group
          ? group[0].input !== draw.output || seen.has(draw.output)
          : draw.role !== "quality-small-make" || draw.ordinal !== 7)
      )
        throw invalid();
      if (group) seen.add(draw.output);
      if (!quality.searchBatches) continue;
      const target = challenges[targetIndex];
      if (!target || (target.kind === "slow" && draw.role !== "make")) throw invalid();
      if (!group) continue;
      // Even a discarded draw consumed this target's search budget. A
      // successful launch alone is not a verdict against the reference.
      const runs = group.filter(c => c.role === target.role && !c.basis);
      const comparisons = group.filter(c => c.role === target.role && c.basis);
      if (runs.length !== 1) throw invalid();
      const [run] = runs;
      if (run.outcome === "pass") {
        const [comparison] = comparisons;
        if (
          comparisons.length !== 1 ||
          comparison.basis !== "reference_output" ||
          (comparison.outcome !== "pass" && (comparison.outcome !== "WA" || target.kind === "slow")) ||
          (strict && request.checkerCode && comparison.outcome === "WA" && comparison.score !== 0)
        )
          throw invalid();
      } else {
        if (
          comparisons.length ||
          run.origin ||
          (strict && target.kind === "wrong") ||
          (!["TLE", "MLE"].includes(run.outcome) && !(target.kind === "wrong" && run.outcome === "RE"))
        )
          throw invalid();
        confirmResource(run);
      }
    }
  }
  if (outputs.size) throw invalid();
  if (strict) selectionRows(report as Selection, challenges as Target[], request.cases, true);
  const replaced = new Map(report.replacements?.map(r => [r.case, r]));
  const enumeratedPasses = new Set<string>();
  for (const { id } of challenges) {
    const witness = report.challengeResults.find(item => item.id === id);
    const kills = report.matrix.filter(entry => entry.killed.includes(id));
    if (
      !witness ||
      !kills.some(entry => entry.case === witness.killedBy) ||
      witness.kills !== kills.length ||
      witness.tested !== kills.length + report.matrix.filter(entry => entry.passed.includes(id)).length
    )
      throw invalid();
  }
  for (const [index, { subtask, seed }] of request.cases.entries()) {
    const final = result.corpus[index];
    const domain = domains.get(subtask);
    const original = row(domain ? "exhaustive" : "holdout", subtask, seed);
    const replacement = replaced.get(index + 1);
    const adversarial = final.origin === "adversarial";
    const group = adversarial ? row("search", subtask, final.scenarioIndex) : original;
    const draw = searches.get(`${subtask}:${final.scenarioIndex}`);
    if (
      final.index !== index + 1 ||
      final.subtask !== subtask ||
      (final.caseOrigin !== undefined && final.caseOrigin !== "protected_holdout") ||
      (result.finalCases &&
        (result.finalCases[index]?.seed !== final.scenarioIndex || result.finalCases[index]?.subtask !== subtask)) ||
      adversarial !== !!replacement ||
      (!adversarial && (final.origin !== "generated" || final.generator !== undefined)) ||
      (adversarial && (seed <= 2 || final.generator !== replacement.generator)) ||
      (request.dataset &&
        adversarial &&
        (!draw?.repeated || draw.output !== final.input.sha256 || draw.role !== (final.generator ?? "make"))) ||
      final.input.sha256 !== group[0].input ||
      !group.some(item => item.role === "std" && !item.basis && item.output === final.output.sha256)
    )
      throw invalid();
    if (domain) {
      if (
        final.origin !== "generated" ||
        sha(domain[seed - 1]) !== final.input.sha256 ||
        request.holdoutExclusion?.retired.includes(final.input.sha256)
      )
        throw invalid();
      requireAgreement(group, "candidate_oracle");
      probe(group, subtask);
      requireAgreement(group, "reference_output");
    }
    const matrix = result.validation?.quality?.matrix?.find(entry => entry.case === index + 1);
    if (final.origin === "generated" && final.scenarioIndex !== seed) throw invalid();
    if (
      adversarial &&
      (!matrix?.killed.length ||
        matrix.killed.length !== replacement.kills.length ||
        matrix.killed.some(id => !replacement.kills.includes(id)))
    )
      throw invalid();
    for (const { id, role, kind, subtasks } of challenges) {
      if (strict || adversarial) {
        const claimed = !!(matrix?.killed.includes(id) || matrix?.passed.includes(id));
        const evaluated = group.filter(c => c.role === role && !c.basis);
        if (
          evaluated.length !== Number(claimed) ||
          (claimed && !subtasks.includes(subtask)) ||
          (adversarial && claimed !== subtasks.includes(subtask))
        )
          throw invalid();
      }
      if (
        domain &&
        subtasks.includes(subtask) &&
        (kind === "slow"
          ? !matrix?.passed.includes(id) ||
            matrix?.killed.includes(id) ||
            group.some(c => c.role === role && c.outcome !== "pass")
          : !matrix?.passed.includes(id) && !matrix?.killed.includes(id))
      )
        throw invalid();
      if (strict && domain && subtasks.includes(subtask)) observe(role, group, "reference_output");
      if (domain && matrix?.passed.includes(id)) enumeratedPasses.add(`${role}:${subtask}`);
      if (
        matrix?.passed.includes(id) &&
        !group.some(c => c.role === role && c.basis === "reference_output" && c.outcome === "pass")
      )
        throw invalid();
      if (matrix?.killed.includes(id)) {
        if (quality.searchBatches && final.generator === "quality-small-make" && kind === "slow") throw invalid();
        const killed = group.find(
          c =>
            c.role === role &&
            (c.basis ? c.basis === "reference_output" && c.outcome === "WA" : ["RE", "TLE", "MLE"].includes(c.outcome))
        );
        const witness = report.challengeResults.find(item => item.id === id);
        if (strict && (kind === "slow" ? !["TLE", "MLE"].includes(killed?.outcome) : killed?.outcome !== "WA"))
          throw invalid();
        if (strict && request.checkerCode && kind === "wrong" && killed?.score !== 0) throw invalid();
        if (!killed || (witness.killedBy === index + 1 && witness.verdict !== killed.outcome)) throw invalid();
        confirmResource(killed);
      }
    }
  }
  let rejection: RejectedTarget;
  if (strict)
    for (const { role, subtasks, kind } of challenges) {
      if (subtasks.some(s => domains.has(s) && !enumeratedPasses.has(`${role}:${s}`))) throw invalid();
      const issue = targetIssue(credibility.get(role) ?? [], kind === "slow");
      if (issue === "invalid") throw invalid();
      if (issue) rejection ??= new RejectedTarget(role, issue);
    }
  return rejection;
}

function validDraw(checks: AiCheck[], index: number, partial: boolean) {
  const first = checks[index];
  const expected = {
    differential: "development",
    independent: "holdout",
    holdout: "final",
    boundary: "qualification",
    search: "search"
  }[first.phase];
  const other =
    first.draw.repeat && first.phase === "search"
      ? checks.find(c => c.input === first.input && c.draw?.repeat === 0)
      : checks[index + (first.draw.repeat ? -1 : 1)];
  return (
    expected === first.draw.purpose &&
    ((!first.draw.repeat && !other?.draw?.repeat && (partial || first.outcome === "pass")) ||
      (other?.role === first.role &&
        other.phase === first.phase &&
        other.draw?.ordinal === first.draw.ordinal &&
        other.draw.repeat !== first.draw.repeat &&
        other.input === first.input &&
        other.args.join() === first.args.join() &&
        (partial || (other.output === first.output && first.outcome === "pass"))))
  );
}

export function checkEvidence(
  request: Request,
  execution: AiExecutionRecord,
  result: VerificationResult,
  incomplete: boolean,
  cached?: RestoredDraws
) {
  const discovery = execution.verification?.discovery;
  const checks = execution.verification?.checks;
  if (!checks || !request.verification || execution.receipts?.reusedTiming !== 0) throw invalid();
  const builds = new Map(execution.builds.items.filter(item => !item.selfEval).map(item => [item.role, item]));
  const allowed = new Set(request.confirmedAttempts);
  const rows: {
    subjectDigest: string;
    id: string;
    item: AiCheck;
    observation: string;
    credit: string | null;
    profileHash: string;
  }[] = [];
  const inputs = new Set<string>();
  const credits = new Set<string>();
  const exported = new Set(
    !incomplete && Array.isArray(result.corpus) ? result.corpus.map(row => row?.input?.sha256) : []
  );
  const groups = new Map<string, AiCheck[]>();
  const confirmedDraws = new Set(request.confirmedDraws);
  const freshDraws = new Set<string>();
  const transientDraws = new Set<string>();
  const searches = new Map<string, SearchDraw>();
  let restored = 0;
  const drawId = (role: string, phase: string, args: string[], output: string) =>
    aiContractDigest([executable(builds.get(role)), request.dataset?.id || "", phase, ...args, output]);
  const counters = {
    programLaunches: 0,
    comparisons: 0,
    isolatedComparisons: 0,
    generatedWitnesses: 0,
    reproductions: 0,
    reusedRuns: 0,
    reusedComparisons: 0,
    confirmations: 0
  };
  const replay = request.operation === "replay";
  const closing = discovery && request.dataset ? exhaustedSequence(request, checks) : undefined;
  const recovered = new Map<string, string[]>();
  if (request.dataset && !replay)
    for (const { item, ordinal, accepted } of drawGaps(
      checks,
      Math.min(execution.reuse.inputs, cached?.size || 0),
      closing
    )) {
      const key = [item.phase, ...item.args].join(":");
      const program = builds.get(item.role);
      if (!program?.binary || request.holdoutExclusion?.retired.length) throw invalid();
      const binary = executable(program);
      if (!recovered.has(key)) recovered.set(key, []);
      for (let i = ordinal; ; i++) {
        const output = cached?.get(`${key}:${i}`)?.get(binary);
        if (
          !output ||
          !confirmedDraws.has(drawId(item.role, item.phase, item.args, output)) ||
          ++restored > execution.reuse.inputs
        )
          throw invalid();
        recovered.get(key)[i] = output;
        if (!accepted || output === accepted) break;
      }
    }
  const preflight = request.operation === "qualify";
  const ordinaryPhases = preflight
    ? ["sample", "independent", "differential", "confirmation"]
    : ["sample", "independent", "boundary", "holdout", "exhaustive", "search", "confirmation"];
  if (incomplete && !replay) ordinaryPhases.push("domain");
  ordinaryPhases.push("contention");
  const { development } = execution.verification;
  if (development) {
    const legal = new Set(
      checks
        .filter(c => c.phase === "differential" && c.role === "validator" && c.outcome === "pass" && !c.basis)
        .map(c => `${c.args[0]}:${c.input}`)
    );
    if (!preflight || incomplete || development.some(member => !legal.has(`${member.subtask}:${sha(member.input)}`)))
      throw invalid();
  }
  if (discovery) {
    const { inputs: members, subtask, proof } = discovery;
    const previous = developmentHistory(request, subtask);
    if (
      !incomplete ||
      !request.quality ||
      !request.cases?.some(c => c.subtask === subtask) ||
      request.verification.exhaustive?.some(domain => domain.subtask === subtask) ||
      members.some(text => request.holdoutExclusion?.retired.includes(sha(text)))
    )
      throw invalid();
    const probes = checks.filter(item => item.phase === "domain");
    const index = probes[0]?.args[1];
    let cursor = 0;
    const expect = (text: string, outcome: "pass" | "RE") => {
      const item = probes[cursor++];
      if (
        item?.input !== sha(text) ||
        item.size !== Buffer.byteLength(text) ||
        item.outcome !== outcome ||
        item.args[0] !== String(subtask) ||
        item.args[1] !== index
      )
        throw invalid();
    };
    for (const text of members) expect(text, "pass");
    const frontier = closureProbes(members);
    for (;;) {
      const step = frontier.next();
      if (step.done === true) {
        if (!step.value) throw invalid();
        break;
      }
      expect(step.value, "RE");
    }
    const draws: Pick<AiCheck, "phase" | "role" | "args" | "draw" | "output">[] = domainDraws(checks, subtask);
    const fresh = draws.length;
    if (closing)
      for (let ordinal = 0; ordinal < 8; ordinal++) {
        const output = recovered.get([closing.phase, ...closing.args].join(":"))?.[ordinal];
        if (output) draws.push({ phase: closing.phase, role: closing.role, args: closing.args, output });
      }
    // Other members of the same search wave may have drawn after the
    // exhausted scenario. All their outputs still count toward closure.
    const exhausted = request.dataset
      ? draws.filter(item => item.phase === (closing?.phase ?? "search") && item.args[1] === index)
      : draws.slice(-8);
    const hashes = new Set(members.map(sha));
    if (
      cursor !== probes.length ||
      proof.neighbours + members.length !== cursor ||
      previous.some((member, i) => member.input !== members[i]) ||
      proof.draws < previous.length + draws.length ||
      proof.draws > previous.length + fresh + execution.reuse.inputs ||
      draws.some(item => !hashes.has(item.output)) ||
      new Set(draws.map(item => item.output)).size + proof.draws - draws.length < members.length ||
      exhausted.length !== 8 ||
      exhausted.some(item => item.args[1] !== index || item.role !== exhausted[0].role) ||
      (request.dataset &&
        exhausted[0].phase === "search" &&
        exhausted.some((item, i) => item.role !== "make" || item.draw?.ordinal !== i))
    )
      throw invalid();
    // A closure proof covers the entire domain, including later siblings.
    // Only earlier inputs can explain the eight collisions that triggered it.
    if (request.dataset) {
      const { phase } = exhausted[0];
      const seen = exclusionsBefore(request, checks, phase, `${subtask}:${index}`);
      if (phase === "boundary" || exhausted.some(item => !seen.has(item.output))) throw invalid();
    }
  }
  const groupLimits = request.profiles?.subtaskLimits;
  const validatorGroups = new Map(
    checks.filter(c => c.role === "validator" && !c.basis && c.args?.length).map(c => [c.input, Number(c.args[0])])
  );
  const phases = replay ? [request.verification.repair ? "repair" : "diagnostic"] : ordinaryPhases;
  for (const [ordinal, item] of checks.entries()) {
    const { role, origin, phase, basis, input, outcome } = item;
    if (
      !phases.includes(phase) ||
      (item.subtask !== undefined && !groupLimits?.[item.subtask - 1]) ||
      (groupLimits &&
        !incomplete &&
        !replay &&
        ["independent", "differential", "holdout", "boundary", "exhaustive", "search"].includes(phase) &&
        /^(?:std|quality-(?:alt|challenge)-\d+)$/.test(role) &&
        !basis &&
        (!item.subtask || validatorGroups.get(input) !== item.subtask)) ||
      (phase === "search" && role === "quality-small-make" && request.quality?.smallGeneratorSearch !== 1) ||
      (item.expectedMeaning !== undefined && request.verification.targetMeanings !== 1) ||
      (request.verification.official === 1 && phase === "confirmation") !== (item.trial !== undefined) ||
      !!item.draw !== (!!request.dataset && generator(role) && !replay) ||
      (item.draw &&
        (origin ||
          basis ||
          !validGeneratorDraw(
            {
              dataset: request.dataset,
              purpose: item.draw.purpose,
              ordinal: item.draw.ordinal
            },
            role
          ) ||
          !validDraw(checks, ordinal, incomplete))) ||
      (phase === "contention" &&
        (origin ||
          basis ||
          !["TLE", "MLE"].includes(outcome) ||
          !/^(?:std|validator|quality-oracle|quality-(alt|challenge)-[0-9]+)$/.test(role))) ||
      (phase === "domain" && (role !== "validator" || basis || origin)) ||
      (!incomplete && outcome === "unknown") ||
      (!origin &&
        outcome !== "unknown" &&
        (!basis || builds.has("checker")) &&
        (item.timeMs == null || item.memoryBytes == null)) ||
      (item.inProcess && builds.has("checker")) ||
      (item.basis === "checker_probe" && !builds.has("checker")) ||
      !builds.get(role)?.binary ||
      (origin && (!permitsReuse(item) || (origin.attempt !== execution.attemptId && !allowed.has(origin.attempt)))) ||
      (phase === "confirmation" &&
        (!role.startsWith("quality-challenge-") || (!incomplete && (basis || !["TLE", "MLE"].includes(outcome))))) ||
      (basis &&
        basis !== "checker_probe" &&
        !replay &&
        !groups
          .get(`${phase}:${input}`)
          ?.some(run => !run.basis && run.role === role && run.output === item.output && run.outcome === "pass")) ||
      (!basis && !generator(role) && role !== "validator" && item.args.length) ||
      (!basis &&
        (generator(role) || role === "validator") &&
        (item.args.length !== 2 || item.args.some(arg => !/^\d{1,10}$/.test(arg)))) ||
      (basis && !builds.has("checker") && item.args.length) ||
      (basis &&
        builds.has("checker") &&
        (item.args.length !== 3 ||
          item.args.some(
            (arg, i) => !["working", "source"].some(dir => arg === `${dir}/${["input", "actual", "expected"][i]}`)
          )))
    )
      throw invalid();
    if (item.draw && phase === "search") {
      const key = item.args.join(":");
      const previous = searches.get(key);
      if (item.draw.repeat) {
        if (!previous || previous.repeated || previous.ordinal !== item.draw.ordinal || previous.role !== role)
          throw invalid();
        previous.repeated = true;
      } else {
        if (item.draw.ordinal !== (previous?.ordinal ?? -1) + 1 || (previous && previous.role !== role))
          throw invalid();
        searches.set(key, { role, output: item.output, ordinal: item.draw.ordinal, repeated: false });
      }
    }
    if (!replay && generator(role) && !item.draw?.repeat && outcome === "pass") {
      const small = phase === "independent" || phase === "differential";
      if (
        (!(item.draw && phase === "search") && (small ? role !== "quality-small-make" : role !== "make")) ||
        !["independent", "differential", "search", "holdout", "boundary"].includes(phase)
      )
        throw invalid();
      const pair = checks[ordinal + 1];
      if (
        !incomplete ||
        !request.dataset ||
        (pair && (!pair.draw?.repeat || (pair.output === item.output && pair.outcome === "pass")))
      )
        (request.quality?.searchBatches && phase === "search" ? transientDraws : freshDraws).add(
          drawId(role, phase, item.args, item.output)
        );
    }
    if (
      !replay &&
      role === "validator" &&
      outcome === "pass" &&
      item.args[0] !== "0" &&
      ["independent", "differential", "search", "holdout", "boundary"].includes(phase)
    ) {
      const search = phase === "search" && request.dataset;
      const source = search
        ? searches.get(item.args.join(":"))?.role
        : phase === "independent" || phase === "differential"
          ? "quality-small-make"
          : "make";
      if (!source) throw invalid();
      const digest = drawId(source, phase, item.args, input);
      if (!freshDraws.has(digest) && !transientDraws.has(digest)) {
        const cachedOutputs = recovered.get([phase, ...item.args].join(":"));
        if (
          search ||
          !confirmedDraws.has(digest) ||
          (request.dataset
            ? !cachedOutputs || cachedOutputs[cachedOutputs.length - 1] !== input
            : ++restored > execution.reuse.inputs)
        )
          throw invalid();
      }
    }
    const key = `${phase}:${input}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
    if (phase !== "domain" && !generator(role)) inputs.add(input);
    else if (generator(role) && item.output && outcome === "pass") inputs.add(item.output);
    const subjectDigest = aiContractDigest(checkSubject(request, builds, item));
    const id = observationReference(request.jobId, execution.attemptId, ordinal);
    const observation = origin ? observationReference(request.jobId, origin.attempt, origin.ordinal) : id;
    if (origin?.attempt === execution.attemptId) {
      const physical = rows[origin.ordinal];
      if (
        !physical ||
        physical.item.origin ||
        physical.item.outcome !== "pass" ||
        physical.subjectDigest !== subjectDigest ||
        physical.item.output !== item.output ||
        !permitsReuse(physical.item)
      )
        throw invalid();
    }
    if (origin) counters[basis ? "reusedComparisons" : "reusedRuns"]++;
    else if (outcome !== "unknown") {
      counters[basis ? "comparisons" : "programLaunches"]++;
      if (basis && !item.inProcess) counters.isolatedComparisons++;
      if (item.draw?.repeat) counters.reproductions++;
      else if (generator(role)) counters.generatedWitnesses++;
      if (phase === "confirmation") counters.confirmations++;
    }
    // Credit is a set of (obligation, original observation). Timing is never
    // copied, and a diagnostic or failed replay can never grant acceptance.
    const eligible =
      !origin &&
      !generator(role) &&
      phase !== "diagnostic" &&
      phase !== "contention" &&
      phase !== "domain" &&
      (!["holdout", "search", "exhaustive"].includes(phase) || exported.has(input)) &&
      !(phase === "repair" && incomplete) &&
      (outcome === "pass" ||
        (phase !== "repair" && role.startsWith("quality-challenge-") && ["WA", "RE", "TLE", "MLE"].includes(outcome)));
    const obligation = aiContractDigest({ phase, subjectDigest, ...(item.trial && { trial: item.trial }) });
    const credit = eligible && !credits.has(obligation) ? aiContractDigest({ observation, obligation }) : null;
    if (credit) credits.add(obligation);
    const profile = basis && builds.has("checker") ? "checker" : aiProfileRole(role);
    const profileHash = aiContractDigest(
      item.subtask && ["std", "challenge", "alternative"].includes(profile)
        ? { ...request.profiles.roles[profile], ...groupLimits[item.subtask - 1] }
        : request.profiles.roles[profile]
    );
    rows.push({ subjectDigest, id, item, observation, credit, profileHash });
  }
  if (!incomplete && counters.generatedWitnesses !== execution.work.freshSeeds) throw invalid();
  const rejection =
    !incomplete && !replay ? validateCoverage(request, result, checks, groups, searches, recovered) : undefined;
  if (rejection) for (const row of rows) row.credit = null;
  if (!incomplete && replay && request.replay.check !== "compile" && checks.length < request.replay.repeat)
    throw invalid();
  if (!incomplete && replay && request.verification.repair) {
    const { files } = request.verification;
    const runs = result.replay?.runs;
    if (
      !Array.isArray(runs) ||
      runs.length !== 1 ||
      !checks.length ||
      checks.some(item => item.input !== files?.input) ||
      (runs[0].outcome === "passed" &&
        (checks.some(item => item.outcome !== "pass") ||
          !checks.some(item => item.role === request.replay.role && !item.basis) ||
          (request.replay.check === "compare" &&
            !checks.some(
              item =>
                item.role === request.replay.role && item.basis && (!files.expected || item.expected === files.expected)
            ))))
    )
      throw invalid();
    if (runs[0].outcome !== "passed") for (const row of rows) row.credit = null;
  }
  // Unselected draws cannot grant credit or be reused. Bind the validated
  // observations in one operation receipt, keeping exported witnesses individual.
  const unused: AiCheck[] = [];
  const witnesses = new Map<string, string>();
  if (!incomplete && request.quality?.searchBatches)
    for (const c of result.corpus)
      if (c.origin === "adversarial") witnesses.set(`${c.subtask}:${c.scenarioIndex}`, c.input.sha256);
  const retained = request.quality?.searchBatches
    ? rows.filter(({ item }) => {
        if (item.phase !== "search") return true;
        if (item.draw ? item.output && witnesses.get(item.args.join(":")) === item.output : exported.has(item.input))
          return true;
        unused.push(item);
        return false;
      })
    : rows;
  return {
    rejection,
    rows: retained,
    ...(unused.length && {
      unusedSearch: {
        count: unused.length,
        digest: aiContractDigest(unused),
        cpuMs: unused.reduce((sum, item) => sum + (item.timeMs ?? 0), 0)
      }
    }),
    counters,
    ...(freshDraws.size && { draws: [...freshDraws].slice(0, 12000) }),
    ...(development && { development: { source: developmentSource(request), inputs: development } }),
    ...(preflight && request.dataset && !incomplete && { smallFailures: smallFailures(request, checks) }),
    inputs:
      preflight || request.operation === "validate-reference" || request.verification.repair
        ? [...inputs].sort()
        : undefined
  };
}

export async function verifyOrigins(manager: EntityManager, rows: AiVerificationReceiptEntity[]) {
  const uses = rows
    .filter(row => !row.fresh && ["run", "comparison"].includes(row.kind))
    .map(row => row.summary as CheckSummary);
  const local = new Set(rows.map(row => row.id));
  const ids = [...new Set(uses.map(item => item.observation).filter(id => !local.has(id)))];
  for (let offset = 0; offset < ids.length; offset += 500) {
    const batch = ids.slice(offset, offset + 500);
    // eslint-disable-next-line no-await-in-loop -- Bounded reads of immutable prior observations.
    const previous = await manager.findBy(AiVerificationReceiptEntity, { jobId: rows[0].jobId, id: In(batch) });
    const saved = new Map(previous.map(row => [row.id, row]));
    const subset = new Set(batch);
    for (const use of uses.filter(item => subset.has(item.observation))) {
      const source = saved.get(use.observation);
      if (
        !source ||
        (source.expiresAt && source.expiresAt.getTime() <= Date.now()) ||
        !source.fresh ||
        source.outcome !== "pass" ||
        source.runtimeHash !== rows[0].runtimeHash ||
        source.policyHash !== rows[0].policyHash ||
        source.subjectDigest !== use.subjectDigest ||
        source.summary.kind !== use.kind ||
        source.summary.item.output !== use.item.output ||
        !permitsReuse(source.summary.item)
      )
        throw invalid();
    }
  }
}
