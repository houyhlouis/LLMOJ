/** Public task semantics, independent of a generated simulator or private test data. */
export type AiTaskMode = "batch" | "interactive_stdio" | "sequential_communication" | "persistent_duplex";
export interface AiTaskInterface {
  headers: { name: string; identity: string }[];
  functions: { name: string; signature: string; owner: "contestant" | "grader"; role: string }[];
}
export interface LinkedInteraction {
  version: 1;
  style: "linked_cpp";
  entryPoint: string;
  callbacks: string[];
  result: "binary" | "score";
  /** A scored bridge must have a tested, closed reduction rule. */
  cost?: {
    metric: "vector_elements";
    reset: "invocation";
    maximum: number;
    invocations: number;
    aggregate: "group_max";
    curve: "apio-2025-hack-v1";
  };
}
export type AiTaskContract = {
  linked?: LinkedInteraction;
  version: 1;
  interface: AiTaskInterface;
  roles: { name: string; permittedInformation: string[] }[];
  framing: string;
  scoring: { scope: "case" | "subtask"; reduction: "binary" | "sum" | "min" | "max"; metric: string };
} & (
  | { mode: "batch"; lifetime: "single_process" }
  | { mode: "interactive_stdio"; lifetime: "single_session" }
  | { mode: "sequential_communication"; lifetime: "two_fresh_processes" }
  | { mode: "persistent_duplex"; lifetime: "two_live_isolated_roles" }
);
export interface AiRunnerCapabilities {
  version: 1;
  modes: AiTaskMode[];
  lifetimes: AiTaskContract["lifetime"][];
  scoring: string[];
  compileLink: boolean;
  qualification: boolean;
  buildReceipts?: 1;
  verificationReceipts?: 1;
  datasetSeeds?: 1;
  smallGeneratorSearch?: 1;
  searchBatches?: 1;
  generatorReplay?: 1;
  wholeProgram?: 1;
  selfEvalProbe?: 1;
  resultBundle?: 1;
  filteredQualification?: 1;
  sharedQualification?: 1;
  compoundExecution?: 1;
  semanticControls?: 1;
  verifiedTargets?: 1;
  targetMeanings?: 1;
  protocolExecution?: 1;
  linkedCpp?: 1;
  groupCost?: 1;
  groupLimits?: 1;
  protocolDefaults?: 1;
  holdoutExclusion?: 1;
  protectedSamples?: 1;
  receipts: boolean;
}
/** No persistent duplex or cross-case communication-length reducer is implemented. */
export const AI_RUNNER_CAPABILITIES: AiRunnerCapabilities = {
  version: 1,
  modes: ["batch", "interactive_stdio", "sequential_communication"],
  lifetimes: ["single_process", "single_session", "two_fresh_processes"],
  scoring: ["case:binary", "subtask:min"],
  compileLink: true,
  qualification: true,
  buildReceipts: 1,
  verificationReceipts: 1,
  datasetSeeds: 1,
  smallGeneratorSearch: 1,
  searchBatches: 1,
  generatorReplay: 1,
  wholeProgram: 1,
  selfEvalProbe: 1,
  resultBundle: 1,
  filteredQualification: 1,
  sharedQualification: 1,
  compoundExecution: 1,
  semanticControls: 1,
  verifiedTargets: 1,
  targetMeanings: 1,
  protocolExecution: 1,
  linkedCpp: 1,
  groupCost: 1,
  groupLimits: 1,
  protocolDefaults: 1,
  holdoutExclusion: 1,
  protectedSamples: 1,
  receipts: true
};
/** Only a single-role function task can share one contestant process with a callback bridge. */
export function linkedContractValid(c: AiTaskContract) {
  const link = c.linked;
  if (!link) return false;
  const functions = c.interface?.functions;
  if (!Array.isArray(functions) || !Array.isArray(link.callbacks)) return false;
  const entries = functions.filter(f => f.owner === "contestant");
  const callbacks = functions.filter(f => f.owner === "grader");
  const cost = link.cost;
  return (
    c.mode === "interactive_stdio" &&
    c.lifetime === "single_session" &&
    c.roles?.length === 1 &&
    link.version === 1 &&
    link.style === "linked_cpp" &&
    entries.length === 1 &&
    entries[0].name === link.entryPoint &&
    c.interface.headers?.length >= 1 &&
    functions.every(f => f.role === c.roles[0].name && f.name !== "main") &&
    new Set(functions.map(f => f.name)).size === functions.length &&
    callbacks.length === link.callbacks.length &&
    callbacks.every(f => link.callbacks.includes(f.name)) &&
    (link.result === "binary"
      ? !cost && c.scoring.scope === "case" && c.scoring.reduction === "binary"
      : link.result === "score" &&
        c.scoring.scope === "subtask" &&
        c.scoring.reduction === "min" &&
        cost?.curve === "apio-2025-hack-v1" &&
        cost.metric === "vector_elements" &&
        cost.reset === "invocation" &&
        cost.maximum === 1000000 &&
        cost.invocations === 10 &&
        cost.aggregate === "group_max" &&
        link.entryPoint === "hack" &&
        link.callbacks.length === 1 &&
        link.callbacks[0] === "collisions" &&
        entries[0].signature.replace(/\s+|;/g, "") === "inthack()" &&
        /^longlongcollisions\((?:std::)?vector<longlong>(?:\w+)?\)$/.test(callbacks[0].signature.replace(/\s+|;/g, "")))
  );
}
export function taskCapabilityGaps(contract: AiTaskContract, available?: AiRunnerCapabilities): string[] {
  const missing: string[] = [];
  if (available?.version !== 1) return ["runner_capabilities_v1"];
  if (!available.modes?.includes(contract.mode)) missing.push(`mode:${contract.mode}`);
  if (!available.lifetimes?.includes(contract.lifetime)) missing.push(`lifetime:${contract.lifetime}`);
  const scoring = `${contract.scoring.scope}:${contract.scoring.reduction}`;
  const linked = contract.mode === "interactive_stdio" && !!contract.interface?.functions?.length;
  if (contract.linked && !linkedContractValid(contract)) missing.push("linked_interface");
  if (
    linked &&
    (available.linkedCpp !== 1 ||
      contract.roles?.length !== 1 ||
      !contract.interface.headers?.length ||
      contract.interface.functions.filter(f => f.owner === "contestant").length !== 1)
  )
    missing.push("linked_cpp");
  if (
    !available.scoring?.includes(scoring) ||
    (scoring === "subtask:min" &&
      (available.groupCost !== 1 || !contract.linked?.cost || !linkedContractValid(contract)))
  )
    missing.push(`scoring:${scoring}`);
  for (const feature of ["compileLink", "qualification", "receipts"] as const)
    if (available[feature] !== true) missing.push(feature);
  return missing;
}

export function currentRunnerCapabilities(value: unknown): value is AiRunnerCapabilities {
  const c = value as AiRunnerCapabilities;
  return (
    c?.version === 1 &&
    c.compileLink === true &&
    c.qualification === true &&
    c.receipts === true &&
    Array.isArray(c.modes) &&
    AI_RUNNER_CAPABILITIES.modes.every(mode => c.modes.includes(mode)) &&
    Array.isArray(c.lifetimes) &&
    AI_RUNNER_CAPABILITIES.lifetimes.every(mode => c.lifetimes.includes(mode)) &&
    Array.isArray(c.scoring) &&
    c.scoring.includes("case:binary")
  );
}
