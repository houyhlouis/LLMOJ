import { createHmac } from "crypto";

export type AiDataset = { id: string; version: 1 };
export type AiPurpose = "development" | "qualification" | "final" | "holdout" | "search";
export type AiScenario = { subtask: number; seed: number };
export type AiCaseValues = Record<string, string[]>;

/** Private replay coordinates. The dataset UUID identifies an immutable revision. */
export type AiGeneratorDraw = { dataset: AiDataset; purpose: AiPurpose; ordinal: number };

export function validGeneratorDraw(value: unknown, role: unknown): value is AiGeneratorDraw {
  const draw = value as AiGeneratorDraw;
  return (
    !!draw &&
    Object.keys(draw).length === 3 &&
    draw.dataset?.version === 1 &&
    Object.keys(draw.dataset).length === 2 &&
    typeof draw.dataset.id === "string" &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(draw.dataset.id) &&
    Number.isInteger(draw.ordinal) &&
    draw.ordinal >= 0 &&
    draw.ordinal < 8 &&
    (role === "make"
      ? ["qualification", "final", "search"].includes(draw.purpose)
      : role === "quality-small-make" && ["development", "holdout", "search"].includes(draw.purpose))
  );
}

export function caseStdin(subtask: number, scenario: number, value: string, ordinal: number) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("Missing private case assignment");
  return `${subtask} ${scenario} ${value} ${ordinal}\n`;
}

export function containsCaseValue(output: Buffer, value: string) {
  return output.includes(value) || output.includes(value.toUpperCase()) || output.includes(Buffer.from(value, "hex"));
}

/** Count fresh draws separately for each generator and subtask within an
 * assignment. The first nibble of each private HMAC gives a stable 1/16 sample. */
export function drawSampler() {
  const counts = new Map<string, number>();
  return (generator: string, subtask: number, purpose: AiPurpose, value: string) => {
    const key = `${generator}:${subtask}`;
    const count = (counts.get(key) || 0) + 1;
    counts.set(key, count);
    return count <= 2 || purpose === "final" || value[0] === "0";
  };
}

export function caseCoordinate(purpose: AiPurpose, subtask: number, scenario: number) {
  return [purpose, subtask, scenario].join(":");
}

// For independent draws with at least a 3% hit rate, (1 - p)^n < 0.001.
// Keep the original full-size probes as well, even for a known small defect.
export const AI_SEARCH_DRAWS = Math.ceil(Math.log(0.001) / Math.log(0.97));
export const AI_FULL_PROBES = 16;

// Earlier searches used 1,000,000,000 plus at most 1,000 collisions and 32
// attempts. A separate range keeps old and new replay coordinates unambiguous.
export const AI_SEARCH_START = 1300000000;
export function searchValue(key: string, scenario: number, ordinal: number) {
  return createHmac("sha256", Buffer.from(key, "hex")).update(`${scenario}:${ordinal}`).digest("hex");
}
type Target = { kind?: string; subtasks: number[] };
export function searchBudget(targets: Target[]) {
  return targets.reduce((sum, t) => sum + AI_SEARCH_DRAWS + (t.kind === "wrong" ? AI_FULL_PROBES : 0), 0);
}

/** Allocate once per target, not once per subtask. Coordinates never depend
 * on worker timing, earlier replacements or which other targets survive. */
export function searchAssignments(cases: AiScenario[], targets: Target[], covered: Set<number>, hints?: number[]) {
  const open = new Set(cases.filter(c => c.seed > 2 && !covered.has(c.subtask)).map(c => c.subtask));
  const used = new Set(cases.map(c => c.seed));
  let seed = AI_SEARCH_START;
  return targets.map((target, i) => {
    const tasks = target.subtasks.filter(s => open.has(s));
    if (!tasks.length) return [];
    const hint = hints?.[i];
    if (hint !== undefined && tasks.includes(hint)) tasks.unshift(...tasks.splice(tasks.indexOf(hint), 1));
    return Array.from({ length: searchBudget([target]) }, (_, n) => {
      while (used.has(seed)) seed++;
      return { subtask: tasks[n % tasks.length], seed: seed++ };
    });
  });
}

/** The runner and receipt reader must interleave the two generators in
 * the same order, including when a subtask has its own rotation. */
export function searchSchedule(
  cases: AiScenario[],
  targets: Target[],
  covered: Set<number>,
  hints: number[] | undefined,
  observed: ReadonlySet<number>
) {
  return searchAssignments(cases, targets, covered, hints).map((plan, target) => {
    const known = observed.has(target) || hints?.[target];
    const slow = targets[target].kind === "slow";
    // Split a multi-subtask rotation into contiguous runs for each
    // generator. Interleaving the runs cannot skip a subtask in either.
    const split = !slow && plan[0]?.subtask !== plan[1]?.subtask;
    let nextFull = known ? AI_SEARCH_DRAWS : 0;
    let nextSmall = known ? 0 : AI_FULL_PROBES;
    const period = known ? 8 : 2;
    return plan.map((scenario, turn) => {
      const full = slow || (turn < AI_FULL_PROBES * period && turn % period === (known ? period - 1 : 0));
      const row = split ? plan[full ? nextFull++ : nextSmall++] : scenario;
      return { ...row, target, generator: full ? "make" : "quality-small-make" } as const;
    });
  });
}

/** Only values for this assignment. Each restart enumerates the same coordinates.
 * Boundary families coalesced with an official case use its final value. */
export function* caseCoordinates(request: {
  operation?: string;
  verification?: { exhaustive?: { subtask: number }[]; smallFailures?: number[] };
  cases: AiScenario[];
  boundaryCases?: AiScenario[];
  quality?: { fuzzCases: AiScenario[]; extraAttempts: number; challenges: Target[]; searchBatches?: 1 };
}) {
  const preflight = request.operation === "qualify";
  for (const c of request.quality?.fuzzCases || [])
    yield { purpose: (preflight ? "development" : "holdout") as AiPurpose, ...c };
  if (preflight) return;
  const covered = new Set(request.verification?.exhaustive?.map(d => d.subtask));
  const official = new Set<string>();
  for (const c of request.cases) {
    official.add(`${c.subtask}:${c.seed}`);
    if (!covered.has(c.subtask)) yield { purpose: "final" as const, ...c };
  }
  for (const c of request.boundaryCases || [])
    if (!official.has(`${c.subtask}:${c.seed}`) && !covered.has(c.subtask))
      yield { purpose: "qualification" as const, ...c };
  if (!request.quality) return;
  if (request.quality.searchBatches === 1) {
    const plans = searchAssignments(
      request.cases,
      request.quality.challenges,
      covered,
      request.verification?.smallFailures
    );
    for (const plan of plans) for (const row of plan) yield { purpose: "search" as const, ...row };
    return;
  }
  const targets = new Set(request.quality.challenges.flatMap(c => c.subtasks));
  // Only these subtasks have a replaceable original case. The first two
  // cases and exhaustive domains are never candidates for replacement.
  const open = new Set(request.cases.filter(c => c.seed > 2 && !covered.has(c.subtask)).map(c => c.subtask));
  for (const subtask of targets) {
    if (!open.has(subtask)) continue;
    let seed = 1000000000;
    for (let n = 0; n < request.quality.extraAttempts; n++, seed++) {
      while (official.has(`${subtask}:${seed}`)) seed++;
      yield { purpose: "search" as const, subtask, seed };
    }
  }
}
