/**
 * Independent small-case differential testing and adversarial full-case validation, and the selection of the final
 * cases (review Part III, W05): which challenges each case rejects, as far as they were run on it; extra counterexamples
 * searched for whenever a case could be replaced, placed only where every target keeps a rejecting case.
 */
import crypto from "crypto";

import { AI_MALFORMED_OUTPUT, searchSchedule, searchBudget, type AiCheckBasis } from "@libreoj/judge-protocol";

import { developmentChecks, developmentRuns, inParallelGroup, type DevelopmentCheck } from "./aiBatch";
import { timed, startTiming } from "./aiTelemetry";
import { describe, detailsOf, FailureDetails, reclassify, within } from "./aiFailure";

export interface QualityCase {
  subtask: number;
  seed: number;
}

interface DifferentialInput extends QualityCase {
  caseIndex: number;
  subject: string;
  details: FailureDetails;
  input: Buffer;
}

export interface QualityRequest {
  version: 1;
  smallGeneratorSearch?: 1;
  searchBatches?: 1;
  oracleDomain?: { maxBytes: number; method: string; description: string };
  fuzzCases: QualityCase[];
  smallMakeCode: string;
  oracleCode: string;
  alternatives: { id: string; code: string }[];
  challenges: { id: string; code: string; kind: "wrong" | "slow"; subtasks: number[]; reason: string }[];
  extraAttempts: number;
}

export type QualityVerdict = "WA" | "RE" | "TLE" | "MLE";
export type QualityData = Buffer | { path: string };

export interface QualityResult {
  version: 1;
  fuzzPassed: number;
  // Distinct inputs among the differential cases (by SHA-256): repeats aren't more coverage
  fuzzDistinct: number;
  alternativeCount: number;
  alternativesPassed: number;
  challengeCount: number;
  challengesKilled: number;
  // `tested`: the final cases it was run on; `kills`: how many of them rejected it
  challengeResults: {
    id: string;
    kind: "wrong" | "slow";
    killedBy: number;
    verdict: QualityVerdict;
    tested: number;
    kills: number;
  }[];
  extraAttemptsUsed: number;
  // Final cases that were replaced (1-based), by what, the targets the new case rejects, and the targets whose
  // rejecting case it was before
  replacements: QualityReplacement[];
  search: { attempts: number; budget: number; found: number; unplaced: number; promoted: number };
  // Which challenges each final case was run against, and which it rejected; a challenge isn't run on the cases after
  // the first one that rejects it, so those cells are unknown
  matrix: { case: number; killed: string[]; passed: string[] }[];
}

export interface QualityReplacement {
  case: number;
  source: "search" | "small_counterexample";
  generator?: "make" | "quality-small-make";
  kills: string[];
  moved: string[];
}

/** The challenges a case was run against: those that failed it, and those that passed. */
export interface QualityRow {
  killed: { index: number; verdict: QualityVerdict }[];
  passed: number[];
}

/** A fresh search draw, or a small counterexample on the original unseeded contract. */
export interface QualityCandidate extends QualityCase {
  generator?: "make" | "quality-small-make";
  target?: number;
  // A small counterexample's bytes, and the challenge it was kept for
  input?: Buffer;
  promoted?: number;
}

// A small counterexample is kept up to this size: it's evidence, never an exported case
const MAX_COUNTEREXAMPLE = 1024 * 1024;
const bounded = (data: Buffer) => (data.length > MAX_COUNTEREXAMPLE ? data.subarray(0, MAX_COUNTEREXAMPLE) : data);
const sha256 = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");

export interface QualityEnvironment {
  execute: (name: string, input: QualityData, parameters?: string[]) => Promise<Buffer>;
  validate: (input: QualityData, subtask: number, seed: number, label: string) => Promise<void>;
  compare: (
    input: QualityData,
    actual: QualityData,
    expected: QualityData,
    label: string,
    role: string,
    basis: AiCheckBasis
  ) => Promise<void>;
  checkCanceled: () => void;
  progress: (phase: string, completed: number, total: number) => void;
  customChecker: boolean;
  confirmResource?: boolean;
  resourceTrials?: 2 | 3;
  confirmation?: (work: () => Promise<void>, trial: number) => Promise<void>;
  developmentSlots?: number;
  developmentCases?: number;
  independent?: boolean;
  separateCandidates?: boolean;
  disjoint?: boolean;
  seeded?: boolean;
  smallFailures?: number[];
  exhaustive?: ReadonlySet<number>;
  singletons?: ReadonlySet<number>;
  verifySample?: (name: string, input: QualityData, expected: QualityData, label: string) => Promise<void>;
}

export function qualitySources(quality: QualityRequest): [string, string][] {
  return [
    ["quality-small-make", quality.smallMakeCode],
    ["quality-oracle", quality.oracleCode],
    ...quality.alternatives.map((alternative, index): [string, string] => [`quality-alt-${index}`, alternative.code]),
    ...quality.challenges.map((challenge, index): [string, string] => [`quality-challenge-${index}`, challenge.code])
  ];
}

export function validateQuality(
  quality: QualityRequest,
  cases: QualityCase[],
  stdCode: string,
  preflight = false,
  exhaustive = new Set<number>()
) {
  if (!quality || quality.version !== 1) throw new Error("Traditional generation requires quality verification v1");
  const subtasks = new Set(cases.map(testcase => testcase.subtask));
  if (
    !Array.isArray(quality.fuzzCases) ||
    (subtasks.size === exhaustive.size ? quality.fuzzCases.length !== 0 : quality.fuzzCases.length < 64) ||
    quality.fuzzCases.length > 1000
  )
    throw new Error("Quality verification requires 64–1000 small differential cases");
  const fuzzSubtasks = new Set<number>();
  const fuzzKeys = new Set<string>();
  for (const testcase of quality.fuzzCases) {
    if (
      !testcase ||
      !Number.isSafeInteger(testcase.subtask) ||
      !subtasks.has(testcase.subtask) ||
      exhaustive.has(testcase.subtask) ||
      !Number.isSafeInteger(testcase.seed) ||
      testcase.seed < 0 ||
      testcase.seed > 2147483647
    )
      throw new Error("Invalid quality differential subtask or seed");
    const key = `${testcase.subtask}:${testcase.seed}`;
    if (fuzzKeys.has(key)) throw new Error("Quality differential case seeds must be distinct in each subtask");
    fuzzKeys.add(key);
    fuzzSubtasks.add(testcase.subtask);
  }
  if ([...subtasks].some(subtask => !exhaustive.has(subtask) && !fuzzSubtasks.has(subtask)))
    throw new Error("Small differential cases must cover every subtask");
  if (!Array.isArray(quality.alternatives) || quality.alternatives.length < 1 || quality.alternatives.length > 3)
    throw new Error("Quality verification requires 1–3 alternative correct solutions");
  if (!Array.isArray(quality.challenges) || quality.challenges.length < 1 || quality.challenges.length > 4)
    throw new Error("Quality verification requires 1–4 executable challenges");
  const ids = new Set<string>();
  for (const candidate of [...quality.alternatives, ...quality.challenges]) {
    if (!candidate || typeof candidate.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(candidate.id))
      throw new Error("Invalid quality candidate ID");
    if (ids.has(candidate.id)) throw new Error("Quality candidate IDs must be distinct");
    ids.add(candidate.id);
  }
  for (const challenge of quality.challenges) {
    if (
      !["wrong", "slow"].includes(challenge.kind) ||
      !Array.isArray(challenge.subtasks) ||
      !challenge.subtasks.length ||
      new Set(challenge.subtasks).size !== challenge.subtasks.length ||
      challenge.subtasks.some(subtask => !subtasks.has(subtask)) ||
      typeof challenge.reason !== "string" ||
      !challenge.reason.trim() ||
      challenge.reason.length > 2000
    )
      throw new Error("Invalid quality challenge metadata");
  }
  if (!preflight && !quality.challenges.some(challenge => challenge.kind === "wrong"))
    throw new Error("Quality verification requires at least one incorrect-solution challenge");
  if (quality.searchBatches !== undefined) {
    if (
      quality.searchBatches !== 1 ||
      quality.smallGeneratorSearch !== 1 ||
      preflight ||
      quality.extraAttempts !== searchBudget(quality.challenges)
    )
      throw new Error("Invalid generator search policy");
  } else if (!Number.isSafeInteger(quality.extraAttempts) || quality.extraAttempts < 0 || quality.extraAttempts > 32)
    throw new Error("Quality adversarial search is limited to 32 additional attempts");
  const independent = new Set([stdCode.trim()]);
  for (const [name, source] of qualitySources(quality)) {
    if (typeof source !== "string" || !source.trim() || Buffer.byteLength(source) > 256 * 1024)
      throw new Error(`Invalid ${name} source code size`);
    if (name !== "quality-small-make") {
      if (independent.has(source.trim())) throw new Error("Quality solutions must have independently written sources");
      independent.add(source.trim());
    }
  }
}

/**
 * The largest input the differential test gives the oracle. Differential inputs are small cases for an exhaustive or
 * direct exact method, never full-size data (make.cpp's job, which the oracle never sees); the oracle's own limits
 * (5 s, 512 MiB) are the other bound.
 */
export const DIFFERENTIAL_INPUT_BYTES = 1024 * 1024;

/**
 * A differential input outside the oracle's domain: an invalid test configuration made by the small-case generator,
 * not a wrong or slow solution. Nothing is judged on it.
 */
function outsideOracleDomain(message: string, cause: unknown, subtask: number, seed: number, input: Buffer) {
  return reclassify(new Error(message), cause, {
    kind: "oracle_domain_exceeded",
    role: "quality-small-make",
    phase: "quality-differential",
    subject: `differential input of subtask ${subtask}, case index ${seed} (${input.length} bytes)`,
    subtask,
    scenarioIndex: seed,
    data: { input }
  });
}

function verdictOf(error: unknown): QualityVerdict | null {
  const verdict = (error as { qualityVerdict?: QualityVerdict })?.qualityVerdict;
  return ["WA", "RE", "TLE", "MLE"].includes(verdict) ? verdict : null;
}

export class AiQuality {
  fuzzPassed = 0;

  private readonly fuzzInputs = new Set<string>();

  private alternativesPassed = 0;

  private extraAttemptsUsed = 0;

  // Each witness is an actual exported full-case index, so an extra case cannot erase prior evidence.
  private readonly killed = new Map<number, { killedBy: number; verdict: QualityVerdict }>();

  // Each final case's tested outcomes, by case index
  private readonly rows = new Map<number, QualityRow>();

  // Final cases replaced by a candidate: never boundary cases again, whatever their new case index
  private readonly replacedCases = new Set<number>();

  private readonly replacements: QualityReplacement[] = [];

  private readonly samplePassed = new Set<number>();

  private readonly smallPassed = new Map<number, Set<number>>();

  private readonly searchedSeeds = new Set<string>();

  private readonly searches = new Map<number, number>();

  private assignments?: QualityCandidate[][];

  // Why the extra search stopped, if it did before every challenge was rejected
  private searchStoppedBy: "budget" | "capacity" = null;

  // Candidates that rejected a surviving challenge, and those that couldn't be placed (and the challenges they rejected)
  private found = 0;

  private unplaced = 0;

  private readonly unplacedTargets = new Set<number>();

  // A wrong challenge's first small failure, by challenge: not an exported witness, but evidence when it survives
  private readonly smallCounterexamples = new Map<number, FailureDetails>();

  // Its whole input (when it was small enough to keep whole), and whether it was tried as a final case
  private readonly promotable = new Map<number, { input: Buffer; subtask: number; seed: number }>();

  private readonly promotionsTried = new Set<number>();

  private promoted = 0;

  constructor(
    private readonly request: QualityRequest,
    private readonly environment: QualityEnvironment
  ) {}

  readonly rejected = new Set<string>();

  readonly baselines: {
    id: string;
    sample: number;
    corpus: "public_example" | "author_validation" | "protected_holdout";
    verdict: QualityVerdict;
  }[] = [];

  private async confirmResource(verdict: QualityVerdict, candidate: string, rerun: () => Promise<void>) {
    if (!this.environment.confirmResource || (verdict !== "TLE" && verdict !== "MLE")) return;
    this.environment.checkCanceled();
    const repeat = () => this.repeatResource(verdict, candidate, rerun);
    for (let trial = 1; trial < (this.environment.resourceTrials || 2); trial++) {
      this.environment.checkCanceled();
      await timed("confirmation", () =>
        this.environment.confirmation ? this.environment.confirmation(repeat, trial) : repeat()
      );
    }
  }

  private async repeatResource(verdict: QualityVerdict, candidate: string, rerun: () => Promise<void>) {
    try {
      await rerun();
    } catch (error) {
      if (verdictOf(error) === verdict) return;
      if (!verdictOf(error)) throw error;
    }
    throw describe(new Error(`Resource verdict for ${candidate} did not repeat on the same input`), {
      kind: "invalid_challenge",
      candidate
    });
  }

  async checkSample(
    input: QualityData,
    expected: QualityData,
    number: number,
    corpus: "public_example" | "author_validation" | "protected_holdout" = "public_example",
    preflight = false
  ) {
    const verify = async (name: string, label: string, candidate: string) =>
      await within(
        { role: name, candidate, expectedBasis: "official_sample", subject: `sample ${number}` },
        async () => {
          if (this.environment.verifySample) await this.environment.verifySample(name, input, expected, label);
          else {
            const actual = await this.environment.execute(name, input);
            await this.environment.compare(input, actual, expected, label, name, "official_sample");
          }
        }
      );
    for (const [index, alternative] of this.request.alternatives.entries()) {
      this.environment.checkCanceled();
      await verify(`quality-alt-${index}`, `alternative ${alternative.id} sample ${number}`, alternative.id);
    }
    for (const [index, challenge] of this.request.challenges.entries()) {
      this.environment.checkCanceled();
      if (this.environment.separateCandidates && this.baselines.some(b => b.id === challenge.id)) continue;
      const run = async () =>
        await verify(`quality-challenge-${index}`, `challenge ${challenge.id} sample ${number}`, challenge.id);
      try {
        await run();
        this.samplePassed.add(index);
      } catch (error) {
        if (!verdictOf(error)) throw error;
        if (preflight) {
          await this.confirmResource(verdictOf(error), challenge.id, run);
          this.baselines.push({ id: challenge.id, sample: number, corpus, verdict: verdictOf(error) });
          continue;
        }
        throw reclassify(
          new Error(`Challenge ${challenge.id} failed official sample ${number}; it is not a valid challenge`),
          error,
          { kind: "invalid_challenge" }
        );
      }
    }
  }

  reserveWidth?: number;

  async runDifferential(baselines: ReadonlySet<string> = new Set()) {
    const checkedCheckerSubtasks = new Set<number>();
    const { developmentCases } = this.environment;
    const minimum = developmentCases
      ? Math.max(developmentCases, 2 * new Set(this.request.fuzzCases.map(c => c.subtask)).size)
      : this.request.fuzzCases.length;
    for (let caseIndex = 0; caseIndex < this.request.fuzzCases.length; caseIndex++) {
      this.environment.checkCanceled();
      const reserve = !!developmentCases && caseIndex >= Math.max(minimum, 64) && this.request.fuzzCases.length === 256;
      // All rows in the mandatory prefix need validation and agreement. A
      // later optional draw depends on earlier passes, so never speculate past it.
      const development = developmentCases && this.environment.disjoint && caseIndex < minimum;
      const independent =
        this.environment.independent &&
        this.request.challenges.every(
          (c, index) =>
            c.kind !== "wrong" ||
            c.subtasks.every(id => this.environment.exhaustive?.has(id) || this.smallPassed.get(index)?.has(id))
        );
      const fixed = !this.environment.customChecker && (development || independent || reserve);
      const width = fixed ? Math.max(1, Math.min(4, this.environment.developmentSlots || 1)) : 1;
      const end = Math.min(development ? minimum : this.request.fuzzCases.length, caseIndex + width);
      if (reserve) this.reserveWidth = width;
      const inputs: DifferentialInput[] = [];
      const omitted: Set<string>[] = [];
      const timings: ReturnType<typeof startTiming>[] = [];
      let failed = true;
      try {
        // Membership, collision handling, redraws and reproduction decisions
        // use the original draw order. No speculative generator launches.
        for (let i = caseIndex; i < end; i++) {
          // Decide the whole bounded wave from the preceding wave's passes.
          const { subtask } = this.request.fuzzCases[i];
          const skip = new Set(baselines);
          if (i >= minimum) {
            for (const [index, challenge] of this.request.challenges.entries())
              if (
                challenge.kind !== "wrong" ||
                !challenge.subtasks.includes(subtask) ||
                this.rejected.has(challenge.id) ||
                this.smallPassed.get(index)?.has(subtask)
              )
                skip.add(challenge.id);
            if (skip.size === this.request.challenges.length) continue;
          }
          omitted.push(skip);
          timings.push(startTiming("differential"));
          try {
            inputs.push(await this.differentialInput(i));
          } catch (error) {
            // A later draw cannot preempt any check on the inputs already drawn.
            if (inputs.length) await this.differentialGroup(inputs, checkedCheckerSubtasks, omitted, reserve);
            throw error;
          }
        }
        if (inputs.length) await this.differentialGroup(inputs, checkedCheckerSubtasks, omitted, reserve);
        failed = false;
      } finally {
        for (const stop of timings) stop(failed);
      }
      caseIndex = end - 1;
      for (let i = 0; i < inputs.length; i++) {
        this.fuzzPassed++;
        this.environment.progress("quality-differential", this.fuzzPassed, Math.max(minimum, this.fuzzPassed));
      }
    }
    for (const [index, challenge] of this.request.challenges.entries()) {
      if (baselines.has(challenge.id)) continue;
      const missing = challenge.subtasks.filter(
        subtask => !this.environment.exhaustive?.has(subtask) && !this.smallPassed.get(index)?.has(subtask)
      );
      if (
        missing.length &&
        (this.environment.separateCandidates || (this.reserveWidth && challenge.kind === "wrong"))
      ) {
        this.rejected.add(challenge.id);
        continue;
      }
      if (missing.length)
        throw describe(
          new Error(`Challenge ${challenge.id} has no passing small case in subtasks ${missing.join(", ")}`),
          {
            kind: "invalid_challenge",
            caseOrigin: "protected_holdout",
            phase: "quality-differential",
            role: `quality-challenge-${index}`,
            candidate: challenge.id
          }
        );
    }
  }

  private async differentialInput(caseIndex: number): Promise<DifferentialInput> {
    this.environment.checkCanceled();
    const { subtask, seed } = this.request.fuzzCases[caseIndex];
    const subject = `differential case ${caseIndex + 1}`;
    const details: FailureDetails = {
      phase: "quality-differential",
      subject,
      subtask,
      scenarioIndex: seed,
      caseOrigin: "protected_holdout",
      classification: "hidden-test"
    };
    return await within(details, async () => {
      const input = await this.environment.execute("quality-small-make", Buffer.from(`${subtask} ${seed}\n`), [
        String(subtask),
        String(seed)
      ]);
      // Small cases only: an input too large for an exact brute force is refused before anything runs on it
      const domainBytes = Math.min(
        DIFFERENTIAL_INPUT_BYTES,
        this.request.oracleDomain?.maxBytes || DIFFERENTIAL_INPUT_BYTES
      );
      if (input.length > domainBytes)
        throw outsideOracleDomain(
          `small-make.cpp wrote a differential input of ${input.length} bytes, more than the ${domainBytes} bytes the declared small domain allows`,
          null,
          subtask,
          seed,
          input
        );
      return { caseIndex, subtask, seed, subject, details, input };
    });
  }

  private async differentialGroup(
    inputs: DifferentialInput[],
    checkedCheckerSubtasks: Set<number>,
    omitted: ReadonlySet<string>[],
    reserve: boolean
  ) {
    const capacity = this.environment.developmentSlots || 1;
    this.environment.checkCanceled();
    // After each barrier continue every remaining check of the successful
    // prefix. Only a failure on an earlier row can supersede the pending one.
    let failure: { error: unknown };
    const failed = (index: number, error: unknown) => {
      inputs.length = index;
      failure = { error };
    };
    await developmentRuns(
      inputs.map(
        ({ details, input, subtask, seed, subject }) =>
          () =>
            within(details, () => this.environment.validate(input, subtask, seed, subject))
      ),
      capacity,
      failed
    );
    for (const { input } of inputs) {
      const digest = sha256(input);
      if (!this.fuzzInputs.has(digest)) startTiming("distinctInput")();
      this.fuzzInputs.add(digest);
    }
    this.environment.checkCanceled();
    const expected = await developmentRuns(
      inputs.map(
        ({ details, input }) =>
          () =>
            within({ ...details, role: "quality-oracle", expectedBasis: "candidate_oracle", data: { input } }, () =>
              this.environment.execute("quality-oracle", input)
            )
      ),
      capacity,
      failed
    );
    const references: DevelopmentCheck[] = [];
    const referenceRows: number[] = [];
    const candidates: (() => DevelopmentCheck[])[] = [];
    for (const [i, entry] of inputs.entries()) {
      const { caseIndex, subtask, input, details } = entry;
      const output = expected[i];
      await within(
        { ...details, role: "quality-oracle", expectedBasis: "candidate_oracle", data: { input } },
        async () => {
          await this.environment.compare(
            input,
            output,
            output,
            `oracle differential case ${caseIndex + 1}`,
            "quality-oracle",
            "candidate_oracle"
          );
          await this.probeChecker(input, output, subtask, checkedCheckerSubtasks);
        }
      ).catch(error => failed(i, error));
      if (i >= inputs.length) break;
      const bound =
        (work: DevelopmentCheck): DevelopmentCheck =>
        async () => {
          const compare = await within(details, work);
          return () => within(details, compare);
        };
      // Reserve rows only establish a missing pass against the exact small
      // oracle. They cannot replace a differential agreement or a final witness.
      if (!reserve)
        for (const check of this.referenceChecks(entry, output)) {
          references.push(bound(check));
          referenceRows.push(i);
        }
      candidates.push(() => this.candidateChecks(entry, output, omitted[i]).map(bound));
    }
    await developmentChecks(references, capacity, (index, error) => failed(referenceRows[index], error));
    candidates.length = inputs.length;
    // Eligibility can change after each candidate result. Keep the first
    // counterexample and the decision to stop in the original input order.
    if (reserve || this.environment.independent)
      await developmentChecks(
        candidates.flatMap(row => row()),
        capacity
      );
    else for (const row of candidates) await developmentChecks(row(), capacity);
    if (failure) throw failure.error;
  }

  private referenceChecks({ input, caseIndex }: DifferentialInput, expected: Buffer): DevelopmentCheck[] {
    const references = [
      { role: "std", label: `standard differential case ${caseIndex + 1}`, candidate: undefined },
      ...this.request.alternatives.map((alternative, index) => ({
        role: `quality-alt-${index}`,
        label: `alternative ${alternative.id} differential case ${caseIndex + 1}`,
        candidate: alternative.id
      }))
    ];
    return references.map(({ role, label, candidate }) => async () => {
      this.environment.checkCanceled();
      const info: FailureDetails = { role, candidate, expectedBasis: "candidate_oracle", data: { input, expected } };
      const actual = await within(info, () => this.environment.execute(role, input));
      return () =>
        within(info, () => this.environment.compare(input, actual, expected, label, role, "candidate_oracle"));
    });
  }

  private candidateChecks(
    { input, caseIndex, subtask, subject, seed }: DifferentialInput,
    expected: Buffer,
    baselines: ReadonlySet<string>
  ) {
    const candidates: DevelopmentCheck[] = [];
    for (const [index, challenge] of this.request.challenges.entries()) {
      // A wrong challenge runs until it passed a small case of the subtask and failed one (the counterexample that
      // may be promoted, see nextCandidate); small cases are cheap
      if (
        baselines.has(challenge.id) ||
        this.rejected.has(challenge.id) ||
        !challenge.subtasks.includes(subtask) ||
        (this.environment.resourceTrials !== 3 &&
          this.environment.independent &&
          challenge.kind === "wrong" &&
          this.smallPassed.get(index)?.has(subtask)) ||
        (this.environment.resourceTrials !== 3 &&
          !this.environment.disjoint &&
          challenge.kind === "wrong" &&
          this.smallPassed.get(index)?.has(subtask) &&
          this.smallCounterexamples.has(index))
      )
        continue;
      this.environment.checkCanceled();
      const role = `quality-challenge-${index}`;
      candidates.push(async () => {
        this.environment.checkCanceled();
        let actual: Buffer;
        let failure: unknown;
        try {
          actual = await this.environment.execute(role, input);
        } catch (error) {
          if (!verdictOf(error) || (inParallelGroup() && ["TLE", "MLE"].includes(verdictOf(error)))) throw error;
          failure = error;
        }
        return async () => {
          try {
            if (failure) throw failure;
            await this.environment.compare(
              input,
              actual,
              expected,
              `challenge ${challenge.id} differential preflight`,
              role,
              "candidate_oracle"
            );
            if (!this.smallPassed.has(index)) this.smallPassed.set(index, new Set());
            this.smallPassed.get(index).add(subtask);
          } catch (error) {
            // Small-case failures establish no exported adversarial evidence; infrastructure failure remains fatal.
            if (!verdictOf(error)) throw error;
            if (challenge.kind === "slow" && this.environment.separateCandidates) {
              this.rejected.add(challenge.id);
              return;
            }
            if (challenge.kind === "slow")
              throw reclassify(
                new Error(`Slow challenge ${challenge.id} failed small differential case ${caseIndex + 1}`),
                error,
                { kind: "invalid_challenge", role, candidate: challenge.id, data: { input, expected } }
              );
            // Kept as evidence in case it survives the exported cases, and to try as a final case then: it's legal for this
            // subtask, and the reference solution and every alternative agreed with the oracle on it
            if (!this.smallCounterexamples.has(index)) {
              if (!this.environment.disjoint && !this.environment.seeded && input.length <= MAX_COUNTEREXAMPLE)
                this.promotable.set(index, { input, subtask, seed });
              const details = detailsOf(error) || {};
              this.smallCounterexamples.set(index, {
                ...details,
                kind: details.kind || "solver_disagreement",
                relation: "small_counterexample",
                phase: "quality-differential",
                role,
                candidate: challenge.id,
                subject,
                subtask,
                scenarioIndex: seed,
                verdict: verdictOf(error),
                expectedBasis: "candidate_oracle",
                caseOrigin: "protected_holdout",
                classification: "hidden-test",
                data: {
                  ...details.data,
                  input: bounded(input),
                  expected: bounded(expected),
                  ...(actual ? { actual: bounded(actual) } : {})
                }
              });
            }
          }
        };
      });
    }
    return candidates;
  }

  private async probeChecker(input: Buffer, expected: Buffer, subtask: number, checkedCheckerSubtasks: Set<number>) {
    if (this.environment.customChecker && !checkedCheckerSubtasks.has(subtask)) {
      const malformed = Buffer.from(AI_MALFORMED_OUTPUT);
      try {
        await this.environment.compare(
          input,
          malformed,
          expected,
          `malformed checker probe for subtask ${subtask}`,
          "checker",
          "checker_probe"
        );
        throw describe(new Error(`Checker accepted malformed output for subtask ${subtask}`), {
          kind: "checker_failure",
          role: "checker",
          data: { input, actual: malformed, expected }
        });
      } catch (error) {
        if (verdictOf(error) !== "WA") throw describe(error, { role: "checker" });
      }
      checkedCheckerSubtasks.add(subtask);
    }
  }

  private readonly enumerated = new Set<number>();

  async checkEnumeration(input: Buffer, answer: Buffer, subtask: number, seed: number) {
    return await within({ role: "quality-oracle", expectedBasis: "candidate_oracle", data: { input } }, async () => {
      const oracle = await this.environment.execute("quality-oracle", input);
      await this.environment.compare(
        input,
        oracle,
        oracle,
        `oracle enumeration ${seed}`,
        "quality-oracle",
        "candidate_oracle"
      );
      await this.probeChecker(input, oracle, subtask, this.enumerated);
      await within({ role: "std", data: { input, expected: oracle } }, async () => {
        await this.environment.compare(
          input,
          answer,
          oracle,
          `standard enumeration ${seed}`,
          "std",
          "candidate_oracle"
        );
      });
      return oracle;
    });
  }

  async checkCorrect(input: QualityData, answer: QualityData, subtask: number, label: string, oracle?: Buffer) {
    await this.checkCorrectRows([{ input, answer, subtask, label, oracle }], 1);
  }

  private async checkCorrectRows(
    rows: {
      input: QualityData;
      answer: QualityData;
      subtask: number;
      label: string;
      oracle?: Buffer;
      details?: FailureDetails;
    }[],
    slots: number,
    reject?: (index: number, error: unknown) => void
  ) {
    const failed = (index: number, error: unknown) => {
      if (!reject) throw error;
      rows.length = index;
      reject(index, error);
    };
    const standard = await Promise.allSettled(
      rows.map(({ input, answer, label, details }) =>
        within({ ...details, role: "std", expectedBasis: "reference_output" }, async () => {
          this.environment.checkCanceled();
          await this.environment.compare(input, answer, answer, `${label} standard output`, "std", "reference_output");
        })
      )
    );
    for (const [index, result] of standard.entries())
      if (result.status === "rejected") {
        failed(index, result.reason);
        break;
      }
    for (const [index, alternative] of this.request.alternatives.entries()) {
      const role = `quality-alt-${index}`;
      // Retry a contended execution alone, never its comparisons or an
      // already successful alternative on the same input.
      await developmentChecks(
        rows.map(({ input, answer, subtask, label, oracle, details }) => async () => {
          this.environment.checkCanceled();
          const info: FailureDetails = {
            ...details,
            role,
            candidate: alternative.id,
            expectedBasis: "reference_output",
            data: { input, expected: answer }
          };
          const actual = await within(info, () => this.environment.execute(role, input));
          return () =>
            within(info, async () => {
              if (oracle)
                await this.environment.compare(
                  input,
                  actual,
                  oracle,
                  `${label} alternative ${alternative.id}`,
                  role,
                  "candidate_oracle"
                );
              await this.environment.compare(
                input,
                actual,
                answer,
                `${label} alternative ${alternative.id} (subtask ${subtask})`,
                role,
                "reference_output"
              );
            });
        }),
        slots,
        failed
      );
    }
  }

  /**
   * Runs the challenges that apply to a case's subtask on it. `all`: every one of them (a candidate's whole row);
   * otherwise only those no final case has rejected yet.
   */
  async findKills(
    input: QualityData,
    answer: QualityData,
    subtask: number,
    all = false,
    only?: number,
    row: QualityRow = { killed: [], passed: [] }
  ): Promise<QualityRow> {
    // Evaluate survivors first. If the input becomes a witness, finish its
    // entire applicable row, including targets already caught elsewhere.
    const applicable = this.request.challenges
      .map((_, index) => index)
      .filter(index => this.request.challenges[index].subtasks.includes(subtask));
    const pending = applicable.filter(index => !this.killed.has(index));
    const prior = applicable.filter(index => this.killed.has(index));
    for (const index of [...pending, ...prior]) {
      if (
        (only !== undefined && index !== only) ||
        row.killed.some(k => k.index === index) ||
        row.passed.includes(index)
      )
        continue;
      if (!all && !this.environment.exhaustive?.has(subtask) && !row.killed.length && this.killed.has(index)) break;
      const challenge = this.request.challenges[index];
      this.environment.checkCanceled();
      const run = async () => {
        const actual = await this.environment.execute(`quality-challenge-${index}`, input);
        await this.environment.compare(
          input,
          actual,
          answer,
          `challenge ${challenge.id}`,
          `quality-challenge-${index}`,
          "reference_output"
        );
      };
      try {
        await run();
        row.passed.push(index);
        if (this.environment.exhaustive?.has(subtask)) {
          if (!this.smallPassed.has(index)) this.smallPassed.set(index, new Set());
          this.smallPassed.get(index).add(subtask);
        }
      } catch (error) {
        const verdict = verdictOf(error);
        if (!verdict) throw error;
        if (inParallelGroup() && (verdict === "TLE" || verdict === "MLE")) throw error;
        if (this.environment.resourceTrials === 3 && challenge.kind === "wrong" && verdict !== "WA")
          throw reclassify(new Error("Incorrect-solution challenge needs a wrong answer on legal input"), error, {
            kind: "invalid_challenge",
            role: `quality-challenge-${index}`,
            candidate: challenge.id
          });
        if (challenge.kind === "slow" && this.environment.exhaustive?.has(subtask))
          throw reclassify(
            new Error(`Slow challenge ${challenge.id} failed a small enumerated case (${verdict})`),
            error,
            {
              kind: "invalid_challenge",
              role: `quality-challenge-${index}`,
              candidate: challenge.id,
              expectedBasis: "reference_output",
              data: { input, expected: answer }
            }
          );
        if (challenge.kind === "slow" && verdict !== "TLE" && verdict !== "MLE")
          throw reclassify(
            new Error(`Slow challenge ${challenge.id} is incorrect on a full case (${verdict}); expected TLE or MLE`),
            error,
            {
              kind: "invalid_challenge",
              role: `quality-challenge-${index}`,
              candidate: challenge.id,
              expectedBasis: "reference_output",
              data: { input, expected: answer }
            }
          );
        await this.confirmResource(verdict, challenge.id, run);
        row.killed.push({ index, verdict });
      }
    }
    row.killed.sort((a, b) => a.index - b.index);
    row.passed.sort((a, b) => a - b);
    return row;
  }

  recordCase(index: number, row: QualityRow) {
    this.rows.set(index, row);
    for (const kill of row.killed)
      if (!this.killed.has(kill.index)) this.killed.set(kill.index, { killedBy: index + 1, verdict: kill.verdict });
    this.alternativesPassed += this.request.alternatives.length;
    this.environment.progress("quality-adversarial", this.killed.size, this.request.challenges.length);
  }

  // The minimum and maximum cases (case indices 1 and 2) are never replaced
  private replaceable(cases: QualityCase[], index: number, subtask: number) {
    return (
      !this.environment.exhaustive?.has(subtask) &&
      cases[index].subtask === subtask &&
      (cases[index].seed > 2 || this.replacedCases.has(index))
    );
  }

  // The challenges a final case is the rejecting case of
  private witnessed(index: number) {
    return [...this.killed.entries()].filter(([, witness]) => witness.killedBy === index + 1).map(([target]) => target);
  }

  /**
   * Where a candidate that rejects a surviving challenge goes: a replaceable case of its subtask that rejects nothing
   * no other case rejects, or else one whose challenges the candidate rejects too (they move to it). Null if neither:
   * every challenge must keep a rejecting case.
   */
  placeCandidate(cases: QualityCase[], subtask: number, row: QualityRow): { index: number; moved: number[] } | null {
    const kills = new Set(row.killed.map(kill => kill.index));
    if (!this.newWitness(row)) return null;
    let covered: { index: number; moved: number[] } = null;
    for (let index = 0; index < cases.length; index++) {
      if (!this.replaceable(cases, index, subtask)) continue;
      const witnessed = this.witnessed(index);
      if (!witnessed.length) return { index, moved: [] };
      if (!covered && witnessed.every(target => kills.has(target))) covered = { index, moved: witnessed };
    }
    return covered;
  }

  newWitness(row: QualityRow) {
    return row.killed.some(kill => !this.killed.has(kill.index));
  }

  async searchRows(
    draws: { candidate: QualityCandidate; input: Buffer; details: FailureDetails }[],
    slots: number,
    finish?: (index: number, row: QualityRow, answer: Buffer) => Promise<void>
  ) {
    // A later failure must leave earlier rows eligible for every remaining
    // check, including completion of a possible replacement.
    let failure: { error: unknown };
    const failed = (index: number, error: unknown) => {
      draws.length = index;
      failure = { error };
    };
    const group = <T>(work: (input: Buffer, candidate: QualityCandidate, label: string) => Promise<T>) =>
      developmentRuns(
        draws.map(
          ({ input, candidate, details }) =>
            () =>
              within(details, () => work(input, candidate, details.subject))
        ),
        slots,
        failed
      );
    await group((input, { subtask, seed }, label) => this.environment.validate(input, subtask, seed, label));
    const answers = await group(input => this.environment.execute("std", input));
    // Complete agreement even on a miss. A resource retry of one candidate
    // must never rerun the validator or another challenge's observation.
    await this.checkCorrectRows(
      draws.map(({ input, candidate, details }, i) => ({
        input,
        answer: answers[i],
        subtask: candidate.subtask,
        label: details.subject,
        details
      })),
      slots,
      failed
    );
    const rows = await developmentRuns(
      draws.map(({ input, candidate, details }, i) => async () => ({
        answer: answers[i],
        row: await within(details, () => this.findKills(input, answers[i], candidate.subtask, true, candidate.target))
      })),
      slots,
      failed
    );
    if (finish) for (const [index, { row, answer }] of rows.entries()) await finish(index, row, answer);
    if (failure) throw failure.error;
    return rows;
  }

  private nextAssigned(cases: QualityCase[]): QualityCandidate | null {
    this.assignments ??= searchSchedule(
      cases,
      this.request.challenges,
      new Set(this.environment.exhaustive),
      this.environment.smallFailures,
      new Set(this.smallCounterexamples.keys())
    );
    const pending = this.request.challenges.map((_, i) => i).filter(i => !this.killed.has(i));
    const open = pending.filter(i => this.assignments[i].length);
    const target = open.find(i => this.assignments[i].length > (this.searches.get(i) || 0));
    if (target === undefined) {
      this.searchStoppedBy = open.length ? "budget" : "capacity";
      return null;
    }
    const turn = this.searches.get(target) || 0;
    this.searches.set(target, turn + 1);
    this.extraAttemptsUsed++;
    return this.assignments[target][turn];
  }

  nextBatch(cases: QualityCase[], slots: number): QualityCandidate[] {
    const batch: QualityCandidate[] = [];
    const width = this.request.searchBatches ? Math.max(1, Math.min(4, slots)) : 1;
    while (batch.length < width) {
      const candidate = this.nextCandidate(cases);
      if (!candidate) break;
      batch.push(candidate);
    }
    if (batch.length && this.request.searchBatches)
      this.environment.progress("quality-search", this.extraAttemptsUsed, this.request.extraAttempts);
    return batch;
  }

  /** A small failure guides the search, but never supplies bytes to a seeded final case. */
  nextCandidate(cases: QualityCase[]): QualityCandidate | null {
    if (this.killed.size === this.request.challenges.length) return null;
    if (this.request.searchBatches) return this.nextAssigned(cases);
    const open = (subtask: number) => cases.some((_, index) => this.replaceable(cases, index, subtask));
    for (const [index, counterexample] of this.promotable) {
      if (this.killed.has(index) || this.promotionsTried.has(index) || !open(counterexample.subtask)) continue;
      this.promotionsTried.add(index);
      return {
        subtask: counterexample.subtask,
        seed: counterexample.seed,
        input: counterexample.input,
        promoted: index
      };
    }
    const pending = this.request.challenges.flatMap((challenge, index) =>
      this.killed.has(index) ? [] : [{ ...challenge, index }]
    );
    const known = new Set<number>();
    const mixed = this.request.smallGeneratorSearch === 1 && this.environment.seeded;
    if (mixed)
      for (const { index, kind, subtasks } of pending) {
        if (kind !== "wrong") continue;
        const subtask = this.smallCounterexamples.get(index)?.subtask || this.environment.smallFailures?.[index];
        if (subtasks.includes(subtask)) known.add(subtask);
      }
    const available = [...new Set([...known, ...pending.flatMap(challenge => challenge.subtasks)])].filter(open);
    if (!available.length) {
      // No exported case could be replaced: the search didn't fail, it couldn't run
      this.searchStoppedBy = "capacity";
      return null;
    }
    if (this.extraAttemptsUsed >= this.request.extraAttempts) {
      this.searchStoppedBy = "budget";
      return null;
    }
    const subtask = available[this.extraAttemptsUsed % available.length];
    const turn = this.searches.get(subtask) || 0;
    this.searches.set(subtask, turn + 1);
    const applicable = pending.filter(c => c.subtasks.includes(subtask));
    // Mix per subtask. A known defect gets three small attempts per four,
    // or every second attempt when a slow target also needs full-size draws.
    const interval = applicable.some(c => c.kind === "slow") ? 2 : 4;
    const small =
      mixed &&
      applicable.some(c => c.kind === "wrong") &&
      (known.has(subtask) ? turn % interval !== 1 : turn % 2 === 1);
    // Additional case indices outside the original range; saved exported inputs reproduce witnesses.
    let seed = 1000000000 + this.extraAttemptsUsed;
    if (!this.extraAttemptsUsed) for (const item of cases) this.searchedSeeds.add(`${item.subtask}:${item.seed}`);
    while (this.searchedSeeds.has(`${subtask}:${seed}`)) seed++;
    this.searchedSeeds.add(`${subtask}:${seed}`);
    this.extraAttemptsUsed++;
    this.environment.progress("quality-search", this.extraAttemptsUsed, this.request.extraAttempts);
    return { subtask, seed, ...(mixed && { generator: small ? "quality-small-make" : "make" }) };
  }

  /**
   * Places a candidate's evaluated row (see placeCandidate): returns the final case it replaces, or -1 if it can't be
   * placed. The caller replaces the case's files.
   */
  placement(cases: QualityCase[], candidate: QualityCandidate, row: QualityRow): number {
    const surviving = row.killed.filter(kill => !this.killed.has(kill.index));
    if (!surviving.length) return -1;
    if (
      candidate.generator === "quality-small-make" &&
      row.killed.some(kill => this.request.challenges[kill.index].kind === "slow")
    )
      return -1;
    if (
      candidate.generator === "quality-small-make" &&
      !surviving.some(kill => this.request.challenges[kill.index].kind === "wrong")
    )
      return -1;
    this.found++;
    const place = this.placeCandidate(cases, candidate.subtask, row);
    if (!place) {
      this.unplaced++;
      for (const kill of surviving) this.unplacedTargets.add(kill.index);
      return -1;
    }
    return place.index;
  }

  /** Records the candidate that replaced final case `index` (see placement). */
  recordReplacement(index: number, candidate: QualityCandidate, row: QualityRow) {
    const moved = this.witnessed(index);
    const verdicts = new Map(row.killed.map(kill => [kill.index, kill.verdict]));
    // Replacement preserves the number of verified exported cases; the replaced case's witnesses move to the new one,
    // which rejects them too (placeCandidate)
    for (const target of moved) this.killed.set(target, { killedBy: index + 1, verdict: verdicts.get(target) });
    for (const kill of row.killed)
      if (!this.killed.has(kill.index)) this.killed.set(kill.index, { killedBy: index + 1, verdict: kill.verdict });
    this.rows.set(index, row);
    this.replacedCases.add(index);
    if (candidate.promoted != null) this.promoted++;
    const id = (target: number) => this.request.challenges[target].id;
    this.replacements.push({
      case: index + 1,
      source: candidate.promoted != null ? "small_counterexample" : "search",
      ...(candidate.generator && { generator: candidate.generator }),
      kills: row.killed.map(kill => id(kill.index)),
      moved: moved.map(id)
    });
    this.environment.progress("quality-adversarial", this.killed.size, this.request.challenges.length);
  }

  result(): QualityResult {
    for (const [index, challenge] of this.request.challenges.entries())
      if (
        challenge.subtasks.some(
          subtask =>
            this.environment.exhaustive?.has(subtask) &&
            !this.smallPassed.get(index)?.has(subtask) &&
            // A singleton cannot both kill and accept a wrong candidate. It still
            // needs an actual pass elsewhere and a witnessed exported failure.
            !(
              challenge.kind === "wrong" &&
              this.environment.singletons?.has(subtask) &&
              (this.samplePassed.has(index) || this.smallPassed.get(index)?.size)
            )
        )
      )
        throw describe(new Error("Challenge has no passing case in the complete domain"), {
          kind: "invalid_challenge",
          candidate: challenge.id,
          role: `quality-challenge-${index}`
        });
    const surviving = this.request.challenges.flatMap((challenge, index) => (this.killed.has(index) ? [] : [index]));
    if (surviving.length)
      throw describe(
        new Error(
          `Data quality insufficient: challenges survived (${surviving
            .map(index => this.request.challenges[index].id)
            .join(", ")})`
        ),
        {
          kind: "challenge_survived",
          caseOrigin: "protected_holdout",
          phase: "quality-adversarial",
          ...(surviving.length === 1
            ? { role: `quality-challenge-${surviving[0]}`, candidate: this.request.challenges[surviving[0]].id }
            : {}),
          search: {
            attempts: this.extraAttemptsUsed,
            budget: this.request.extraAttempts,
            // Counterexamples were found for every survivor but couldn't be placed: that's capacity too
            stoppedBy:
              this.searchStoppedBy === "capacity" || surviving.every(index => this.unplacedTargets.has(index))
                ? "capacity"
                : "budget"
          },
          related: surviving.flatMap(index =>
            this.smallCounterexamples.has(index) ? [this.smallCounterexamples.get(index)] : []
          )
        }
      );
    const rows = [...this.rows.entries()].sort(([a], [b]) => a - b);
    const id = (index: number) => this.request.challenges[index].id;
    return {
      version: 1,
      fuzzPassed: this.fuzzPassed,
      fuzzDistinct: this.fuzzInputs.size,
      alternativeCount: this.request.alternatives.length,
      alternativesPassed: this.alternativesPassed,
      challengeCount: this.request.challenges.length,
      challengesKilled: this.killed.size,
      challengeResults: this.request.challenges.map((challenge, index) => ({
        id: challenge.id,
        kind: challenge.kind,
        ...this.killed.get(index),
        tested: rows.filter(([, row]) => [...row.passed, ...row.killed.map(kill => kill.index)].includes(index)).length,
        kills: rows.filter(([, row]) => row.killed.some(kill => kill.index === index)).length
      })),
      extraAttemptsUsed: this.extraAttemptsUsed,
      replacements: this.replacements,
      search: {
        attempts: this.extraAttemptsUsed,
        budget: this.request.extraAttempts,
        found: this.found,
        unplaced: this.unplaced,
        promoted: this.promoted
      },
      matrix: rows
        .filter(([, row]) => row.killed.length || row.passed.length)
        .map(([index, row]) => ({
          case: index + 1,
          killed: row.killed.map(kill => id(kill.index)),
          passed: row.passed.map(id)
        }))
    };
  }
}
