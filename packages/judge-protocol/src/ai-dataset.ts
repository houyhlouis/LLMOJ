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

/** Only values for this assignment. Each restart enumerates the same coordinates.
 * Boundary families coalesced with an official case use its final value. */
export function* caseCoordinates(request: {
  operation?: string;
  verification?: { exhaustive?: { subtask: number }[] };
  cases: AiScenario[];
  boundaryCases?: AiScenario[];
  quality?: { fuzzCases: AiScenario[]; extraAttempts: number; challenges: { subtasks: number[] }[] };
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
