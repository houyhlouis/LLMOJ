interface Weighted {
  points?: number | null;
}

// Checker output and saved weights cross the protocol as numbers. Use each finite number's shortest
// round-tripping decimal (at most 17 significant digits and 324 decimal places), including scientific
// notation. Never build a BigInt from a raw, potentially unbounded checker token.
const zero = BigInt(0);
const one = BigInt(1);
const hundred = BigInt(100);

/** A pair of base-16 integers, produced from the bounded inputs of a completed grade. */
export type PointRatio = readonly [string, string];

export class Points {
  constructor(
    readonly numerator: bigint,
    readonly denominator = one
  ) {}

  static from(value: number) {
    if (!Number.isFinite(value) || value < 0) throw new RangeError("Invalid points");
    if (Number.isInteger(value)) return new Points(BigInt(value));
    const [mantissa, exponent = "0"] = String(value).split("e");
    const [integer, fraction = ""] = mantissa.split(".");
    const places = fraction.length - Number(exponent);
    return new Points(BigInt(integer + fraction), BigInt(10) ** BigInt(places));
  }

  static fromRatio([n, d]: PointRatio) {
    return new Points(BigInt(`0x${n}`), BigInt(`0x${d}`));
  }

  ratio(): PointRatio {
    if (!this.numerator) return ["0", "1"];
    return [this.numerator.toString(16), this.denominator.toString(16)];
  }

  compare(other: Points) {
    const difference = this.numerator * other.denominator - other.numerator * this.denominator;
    return difference > zero ? 1 : difference < zero ? -1 : 0;
  }

  add(other: Points): Points {
    if (!this.numerator) return other;
    if (!other.numerator) return this;
    // Use the least common denominator so equal shares don't grow with the number of cases.
    let a = this.denominator;
    let b = other.denominator;
    while (b) [a, b] = [b, a % b];
    const factor = other.denominator / a;
    return new Points(this.numerator * factor + other.numerator * (this.denominator / a), this.denominator * factor);
  }

  percentOf(weight: Points) {
    if (this.numerator === hundred * this.denominator) return weight;
    return new Points(this.numerator * weight.numerator, hundred * this.denominator * weight.denominator);
  }

  get half() {
    return (this.numerator % this.denominator) * BigInt(2) === this.denominator;
  }

  // Nonnegative points round half up. Only the final integer (or an explicit display value) is rounded.
  round(places = 0) {
    if (!Number.isInteger(places) || places < 0 || places > 324) throw new RangeError("Invalid decimal places");
    const scaled = this.numerator * BigInt(10) ** BigInt(places);
    return Number(`${(scaled + this.denominator / BigInt(2)) / this.denominator}e-${places}`);
  }

  // Convert only for the numeric wire fields. Products can overflow Number on both sides of the
  // fraction, so round the significand directly to binary64 (nearest, ties to even).
  toNumber() {
    const { numerator: n, denominator: d } = this;
    if (!n || (n <= Number.MAX_SAFE_INTEGER && d <= Number.MAX_SAFE_INTEGER)) return Number(n) / Number(d);
    let shift = Math.min(1074, 52 + d.toString(2).length - n.toString(2).length);
    // eslint-disable-next-line no-bitwise -- Compare the exact binary exponents before rounding.
    if (shift < 1074 && n << BigInt(shift) < d << BigInt(52)) shift++;
    // eslint-disable-next-line no-bitwise -- Scale a BigInt mantissa, including negative shifts.
    const scaled = n << BigInt(shift);
    let bits = scaled / d;
    const remainder = (scaled % d) * BigInt(2);
    if (remainder > d || (remainder === d && bits % BigInt(2))) bits++;
    return Number(bits) * 2 ** -shift;
  }
}

const empty = new Points(zero);
const full = new Points(hundred);
const sum = (items: readonly Points[]) => items.reduce((total, item) => total.add(item), empty);

/** Display a decimal score without rerounding an intermediate binary product. */
export function roundPoints(points: number, places = 0) {
  return Points.from(points).round(places);
}

/** Running progress contains already weighted scores. Use the judge's final integer once available. */
export function roundedScore(scores: readonly (number | null | undefined)[]) {
  return Math.min(100, sum(scores.map(score => Points.from(score ?? 0))).round());
}

// Each missing weight gets an exact fraction of the remaining points, even for thirds.
function allocation(items: readonly Weighted[]) {
  const weights = items.map(item => (item.points == null ? null : Points.from(item.points)));
  const specified = weights.filter((value): value is Points => value !== null);
  const omitted = weights.length - specified.length;
  if (!omitted) return specified;
  const total = sum(specified);
  const left = hundred * total.denominator - total.numerator;
  const share = left > zero ? new Points(left, total.denominator * BigInt(omitted)) : empty;
  return weights.map(weight => weight ?? share);
}

/** The shares the judge assigns, distributing the remainder equally among omitted weights. */
export function allocatedPoints(items: readonly Weighted[]): number[] {
  return allocation(items).map(value => value.toNumber());
}

export interface ScoringSubtask extends Weighted {
  testcases: readonly Weighted[];
  scoringType?: "Sum" | "GroupMin" | "GroupMul";
  dependencies?: readonly number[];
  allOrNothing?: boolean;
}

export type AllocationError = { kind: "under" | "over"; sum: number } | { kind: "invalid"; index: number; sum: number };

/** Compare the exact decimal percentages supplied by the editor, including numbers written in scientific notation. */
export function allocationError(items: readonly Weighted[]): AllocationError | null {
  let total = empty;
  let omitted = false;
  for (const [index, { points }] of items.entries()) {
    if (points == null) {
      omitted = true;
      continue;
    }
    if (!Number.isFinite(points) || points < 0 || points > 100) return { kind: "invalid", index, sum: points };
    total = total.add(Points.from(points));
  }
  const limit = hundred * total.denominator;
  if (total.numerator > limit) return { kind: "over", sum: total.toNumber() };
  if (items.length && !omitted && total.numerator < limit) return { kind: "under", sum: total.toNumber() };
  return null;
}

/** A legacy worker only needs to determine which cases to execute. The backend
 * grades those cases with the original settings. A minimum has the same zero
 * predicate as a product without underflowing. For Sum prerequisites, preserve
 * the positive weights even if floating subtraction loses a small remainder. */
export function legacyExecutionGroups(groups: readonly ScoringSubtask[]) {
  const prerequisites = new Set(groups.flatMap(group => group.dependencies ?? []));
  return groups.map((group, i) => {
    if (group.scoringType === "GroupMul") return { ...group, scoringType: "GroupMin" as const };
    if (
      prerequisites.has(i) &&
      (group.scoringType ?? "Sum") === "Sum" &&
      group.testcases?.length &&
      !allocationError(group.testcases)
    ) {
      const weights = allocation(group.testcases);
      return {
        ...group,
        testcases: group.testcases.map((testcase, j) => ({ ...testcase, points: weights[j].numerator ? undefined : 0 }))
      };
    }
    return group;
  });
}

interface CaseVerdict {
  score: number;
  status: string;
}

/** A checker or reference must earn all 100 points, even if a partial verdict would round to 100. */
export function fullCaseCredit(score: number, accepted = true) {
  return accepted && score === 100;
}

/** Minimum and product groups can stop only on a real zero. An all-or-nothing group needs every AC/100. */
export function stopsGroup(subtask: ScoringSubtask, verdict: CaseVerdict) {
  return subtask.allOrNothing ? !fullCaseCredit(verdict.score, verdict.status === "Accepted") : verdict.score === 0;
}

function checkerPoints(score: number) {
  if (score > 100) throw new RangeError("Checker score exceeds 100");
  return Points.from(score);
}

function groupScore(subtask: ScoringSubtask, verdicts: readonly CaseVerdict[]) {
  const kind = subtask.scoringType ?? "Sum";
  const weights = kind === "Sum" ? allocation(subtask.testcases) : undefined;
  let earned = weights ? empty : full;
  // Sum uses the original testcase order. Minimum and product ignore case weights. Keep products
  // as fractions of 100, including positive results too small for the numeric progress fields.
  for (const i of subtask.testcases.keys()) {
    const verdict = verdicts[i];
    if (!verdict) throw new Error("Missing required testcase verdict");
    const score = checkerPoints(verdict.score);
    if (weights) earned = earned.add(score.percentOf(weights[i]));
    else if (stopsGroup(subtask, verdict)) return empty;
    else if (kind === "GroupMin") {
      if (score.numerator * earned.denominator < earned.numerator * score.denominator) earned = score;
    } else earned = score.percentOf(earned);
  }
  return earned;
}

function totalScore(weighted: readonly Points[]) {
  const total = sum(weighted);
  return { score: Math.min(100, total.round()), half: total.half, positive: total.numerator > zero };
}

/** Complete subtasks in dependency order, supplying each one's verdicts in testcase order, or null if skipped. */
export function submissionScorer(subtasks: readonly ScoringSubtask[]) {
  const weights = allocation(subtasks);
  const weighted: Points[] = [];
  const positive: boolean[] = [];
  // Dependencies test the unweighted, unrounded percentage > 0. A zero-point group can still unlock another.
  function enabled(index: number) {
    return !subtasks[index].dependencies?.some(i => !positive[i]);
  }
  return {
    fullScores: weights.map(weight => weight.toNumber()),
    enabled,
    record(index: number, verdicts: readonly CaseVerdict[] | null) {
      const percentage = verdicts && enabled(index) ? groupScore(subtasks[index], verdicts) : empty;
      positive[index] = percentage.numerator > zero;
      const earned = percentage.percentOf(weights[index]);
      weighted[index] = earned;
      return { score: earned.toNumber(), half: earned.half };
    },
    evidence(index: number) {
      return { earned: weighted[index].ratio(), weight: weights[index].ratio() };
    },
    finish() {
      if (weights.some((_, index) => !weighted[index])) throw new Error("Incomplete submission");
      return totalScore(weighted);
    }
  };
}

/** Fixed predictions use only the chosen cases. Rescale their original shares to 100, equally if all are zero. */
export function scorePrediction(subtasks: readonly Weighted[], cases: readonly { subtask: number; score: number }[]) {
  const weights = allocation(subtasks);
  const selected = cases.map(testcase => weights[testcase.subtask - 1]);
  const total = sum(selected);
  const shares = selected.map(weight =>
    total.numerator
      ? new Points(hundred * weight.numerator * total.denominator, weight.denominator * total.numerator)
      : new Points(hundred, BigInt(selected.length))
  );
  const weighted = shares.map((weight, index) => checkerPoints(cases[index].score).percentOf(weight));
  return {
    ...totalScore(weighted),
    subtasks: weighted.map((score, index) => ({ score: score.toNumber(), fullScore: shares[index].toNumber() }))
  };
}

/** The editor/API error tuple for an explicit allocation, with one-based subtask and testcase numbers. */
export function judgeInfoAllocationError(
  subtasks: readonly (Weighted & { testcases: readonly Weighted[] })[]
): (string | number)[] | null {
  for (const [index, subtask] of subtasks.entries()) {
    const error = allocationError(subtask.testcases || []);
    if (error?.kind === "invalid") return ["INVALID_POINTS_TESTCASE", index + 1, error.index + 1, error.sum];
    if (error?.kind === "under") return ["POINTS_SUM_UP_TO_LESS_THAN_100_TESTCASES", index + 1, error.sum];
    if (error?.kind === "over") return ["POINTS_SUM_UP_TO_LARGER_THAN_100_TESTCASES", index + 1, error.sum];
  }
  const error = allocationError(subtasks);
  if (error?.kind === "invalid") return ["INVALID_POINTS_SUBTASK", error.index + 1, error.sum];
  if (error?.kind === "under") return ["POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS", error.sum];
  if (error?.kind === "over") return ["POINTS_SUM_UP_TO_LARGER_THAN_100_SUBTASKS", error.sum];
  return null;
}
