import { createHash } from "crypto";

import {
  AI_MALFORMED_OUTPUT,
  aiContractDigest,
  aiProfileRole,
  executable,
  checkSubject,
  closureProbes,
  permitsReuse,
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
    smallMakeCode?: string;
    fuzzCases?: Scenario[];
    alternatives: { code: string }[];
    challenges: { id?: string; kind?: string; code: string; subtasks?: number[] }[];
  };
}
export interface VerificationResult {
  corpus?: AiCorpusCase[];
  replay?: { runs?: unknown };
  qualification?: {
    baselines?: { id: string; sample: number; verdict: string }[];
    rejected?: string[];
    fuzzPassed?: number;
  };
  validation?: {
    quality?: {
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

/** Only a database-confirmed observation is a possible cache source. This list
 * is a transport hint, excluded from operation identity. Input exclusions are
 * part of the logical request and follow the job across workers. */
export async function verificationContext(manager: EntityManager, request: Request) {
  if (!request.verification) return {};
  if (!request.buildReceipts || !validVerificationPolicy(request.verification)) throw invalid();
  const excluded = new Set<string>();
  let development: AiDevelopmentInput[];
  const source = developmentSource(request);
  const confirmedAttempts: string[] = [];
  const confirmedDraws = new Set<string>();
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
      if (summary.kind !== "operation" || !summary.capability.verificationReceipts) continue;
      confirmedAttempts.push(attemptId);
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
  return {
    confirmedAttempts,
    confirmedDraws: [...confirmedDraws],
    verification: {
      ...request.verification,
      ...((request.operation || "generate") === "generate" && {
        exclude: [...excluded].sort(),
        ...(development && { development })
      })
    }
  };
}

export function observationReference(jobId: string, attempt: string, ordinal: number) {
  const key = aiContractDigest({ jobId, attempt, ordinal, kind: "check" });
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-8${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

function validateCoverage(
  request: Request,
  result: VerificationResult,
  groups: Map<string, AiCheck[]>,
  repeated: Set<string>
) {
  const preflight = request.operation === "qualify";
  const seen = new Set([...(request.holdoutExclusion?.retired || []), ...(request.verification.exclude || [])]);
  const validating = request.operation === "validate-reference";
  const quality: Request["quality"] = validating
    ? { fuzzCases: [], challenges: [], alternatives: [] }
    : request.quality;
  if (!quality || !Array.isArray(quality.fuzzCases)) throw invalid();
  const alternatives = quality.alternatives.map((_, i) => `quality-alt-${i}`);
  const cases = new Map<string, AiCheck[]>();
  for (const group of groups.values()) {
    for (const check of group)
      if (check.role === "validator" && !check.basis && check.outcome === "pass") {
        const key = [check.phase, ...check.args].join(":");
        if (cases.has(key) && check.phase !== "search") throw invalid();
        cases.set(key, group);
      }
  }
  const row = (phase: string, subtask: number, seed: number) => {
    const group = cases.get(`${phase}:${subtask}:${seed}`);
    if (!group) throw invalid();
    return group;
  };
  const requireAgreement = (group: AiCheck[], basis: AiCheck["basis"], expected?: string) => {
    const wantsOracle = basis === "candidate_oracle";
    const reference = wantsOracle ? "quality-oracle" : "std";
    const answer =
      expected || group.find(item => item.role === reference && !item.basis && item.outcome === "pass")?.output;
    if (
      !answer ||
      group.some(check => check.basis === basis && check.expected !== answer && basis !== "official_sample")
    )
      throw invalid();
    for (const name of ["std", ...alternatives, ...(wantsOracle ? [reference] : [])])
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
  if (validating) return;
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
  const failedSlow = new Set<string>();
  let covered = 0;
  for (const [index, { subtask, seed }] of fuzz.entries()) {
    const needed = challenges.filter(
      ({ role, kind, id, subtasks }) =>
        subtasks.includes(subtask) &&
        !baseline.has(id) &&
        !failedSlow.has(id) &&
        (!adaptive ||
          (preflight && index < minimum) ||
          (!preflight && kind !== "wrong") ||
          (kind === "wrong" && !passed.has(`${role}:${subtask}`)))
    );
    if (index >= minimum && !needed.length) continue;
    covered++;
    const group = row(phase, subtask, seed);
    const { input } = group[0];
    if (unique.has(input) || (!preflight && seen.has(input)) || request.holdoutExclusion?.retired.includes(input))
      throw invalid();
    unique.add(input);
    seen.add(input);
    requireAgreement(group, "candidate_oracle");
    probe(group, subtask);
    for (const { role, id, kind } of needed) {
      const outcome = group.find(
        c =>
          c.role === role && (c.basis === "candidate_oracle" || (!c.basis && ["RE", "TLE", "MLE"].includes(c.outcome)))
      )?.outcome;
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
    if (result.qualification?.fuzzPassed !== covered) throw invalid();
    return;
  }
  const ordinary = new Set(request.cases.map(c => `${c.subtask}:${c.seed}`));
  for (const { subtask, seed } of request.boundaryCases || []) {
    if (ordinary.has(`${subtask}:${seed}`)) continue;
    const boundary = row("boundary", subtask, seed);
    requireAgreement(boundary, "reference_output");
    seen.add(boundary[0].input);
  }
  // Include the original cases, and even unused search draws, before checking
  // exported replacements. A replaced witness cannot silently re-enter.
  for (const group of cases.values()) {
    const first = group[0];
    if (!["holdout", "search"].includes(first.phase)) continue;
    if (seen.has(first.input)) throw invalid();
    seen.add(first.input);
    requireAgreement(group, "reference_output");
  }
  const domains = new Map(request.verification.exhaustive?.map(d => [d.subtask, d.inputs]));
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
    new Set(report.matrix.map(entry => entry.case)).size !== report.matrix.length
  )
    throw invalid();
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
    const group = final.origin === "adversarial" ? row("search", subtask, final.scenarioIndex) : original;
    if (
      final.subtask !== subtask ||
      (request.dataset && final.origin === "adversarial" && !repeated.has(final.input.sha256)) ||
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
    for (const { id, role, kind, subtasks } of challenges) {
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
      if (
        matrix?.passed.includes(id) &&
        !group.some(c => c.role === role && c.basis === "reference_output" && c.outcome === "pass")
      )
        throw invalid();
      if (matrix?.killed.includes(id)) {
        const killed = group.find(
          c =>
            c.role === role &&
            (c.basis ? c.basis === "reference_output" && c.outcome === "WA" : ["RE", "TLE", "MLE"].includes(c.outcome))
        );
        const witness = report.challengeResults.find(item => item.id === id);
        if (!killed || (witness.killedBy === index + 1 && witness.verdict !== killed.outcome)) throw invalid();
        if (
          ["TLE", "MLE"].includes(killed.outcome) &&
          !groups
            .get(`confirmation:${final.input.sha256}`)
            ?.some(c => c.role === role && !c.origin && c.outcome === killed.outcome)
        )
          throw invalid();
      }
    }
  }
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
  incomplete: boolean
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
    const draws = domainDraws(checks, subtask);
    const hashes = new Set(members.map(sha));
    if (
      cursor !== probes.length ||
      proof.neighbours + members.length !== cursor ||
      previous.some((member, i) => member.input !== members[i]) ||
      proof.draws < previous.length + draws.length ||
      proof.draws > previous.length + draws.length + execution.reuse.inputs ||
      draws.some(item => !hashes.has(item.output)) ||
      new Set(draws.map(item => item.output)).size + proof.draws - draws.length < members.length ||
      draws.length < 8 ||
      draws.slice(-8).some(item => item.args[1] !== index || item.role !== draws[draws.length - 1].role)
    )
      throw invalid();
  }
  const phases = replay ? [request.verification.repair ? "repair" : "diagnostic"] : ordinaryPhases;
  for (const [ordinal, item] of checks.entries()) {
    const { role, origin, phase, basis, input, outcome } = item;
    if (
      !phases.includes(phase) ||
      !!item.draw !== (!!request.dataset && generator(role) && !replay) ||
      (item.draw && (origin || basis || !validDraw(checks, ordinal, incomplete))) ||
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
    if (!replay && generator(role) && !item.draw?.repeat && outcome === "pass") {
      const small = phase === "independent" || phase === "differential";
      if (
        (small ? role !== "quality-small-make" : role !== "make") ||
        !["independent", "differential", "search", "holdout", "boundary"].includes(phase)
      )
        throw invalid();
      const pair = checks[ordinal + 1];
      if (
        !incomplete ||
        !request.dataset ||
        (pair && (!pair.draw?.repeat || (pair.output === item.output && pair.outcome === "pass")))
      )
        freshDraws.add(drawId(role, phase, item.args, item.output));
    }
    if (
      !replay &&
      role === "validator" &&
      outcome === "pass" &&
      item.args[0] !== "0" &&
      ["independent", "differential", "search", "holdout", "boundary"].includes(phase)
    ) {
      const source = phase === "independent" || phase === "differential" ? "quality-small-make" : "make";
      const digest = drawId(source, phase, item.args, input);
      if (!freshDraws.has(digest)) {
        if (!confirmedDraws.has(digest) || ++restored > execution.reuse.inputs) throw invalid();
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
    const obligation = aiContractDigest({ phase, subjectDigest });
    const credit = eligible && !credits.has(obligation) ? aiContractDigest({ observation, obligation }) : null;
    if (credit) credits.add(obligation);
    const profile = basis && builds.has("checker") ? "checker" : aiProfileRole(role);
    const profileHash = aiContractDigest(request.profiles.roles[profile]);
    rows.push({ subjectDigest, id, item, observation, credit, profileHash });
  }
  if (!incomplete && counters.generatedWitnesses !== execution.work.freshSeeds) throw invalid();
  if (!incomplete && !replay)
    validateCoverage(
      request,
      result,
      groups,
      new Set(checks.filter(item => item.phase === "search" && item.draw?.repeat).map(item => item.output))
    );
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
  return {
    rows,
    counters,
    ...(freshDraws.size && { draws: [...freshDraws].slice(0, 12000) }),
    ...(development && { development: { source: developmentSource(request), inputs: development } }),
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
