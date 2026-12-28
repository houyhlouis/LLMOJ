import {
  aiContractDigest,
  protocolLimits,
  protocolFaults,
  type ProtocolStep,
  type AiTaskContract,
  type ProtocolStage
} from "@libreoj/judge-protocol";

import type { Declaration, Omitted, ProtocolChoice } from "./schema";

import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import { ProtocolProblem } from "../ai-protocol-execution";
import { AiError } from "../ai.types";

export function template(type: "Interaction" | "Communication", names: string[], c: Declaration = {}) {
  const interaction = type === "Interaction";
  const roles = interaction ? ["contestant"] : ["sender", "receiver"];
  const provided = c.interface?.functions.filter(f => f.owner === "contestant").map(f => f.role);
  const extract = !c.framing || !c.scoring || !c.roles || !c.interface;
  return {
    extract,
    value: {
      version: 1,
      mode: interaction ? "interactive_stdio" : "sequential_communication",
      lifetime: interaction ? "single_session" : "two_fresh_processes",
      roles: roles.map((role, i) => ({
        name: provided?.[i] || role,
        permittedInformation: ["Only the public messages defined for this role."]
      })),
      interface: { headers: names.map(name => ({ name, identity: name })), functions: [] },
      scoring: { scope: "case", reduction: "binary", metric: "Acceptance on this case." },
      framing: "Standard streams, as specified by the statement.",
      ...c
    }
  };
}

// Never let inference grant extra visibility, supply missing files or change an owner's API.
export function resolveExtracted(base: AiTaskContract, provided: Declaration, extracted: AiTaskContract) {
  const names = (c: AiTaskContract) => c.interface.headers.map(h => h.name).sort();
  const signature = (c: AiTaskContract) =>
    c.interface.functions.map(f => [f.name, f.owner, f.role, f.signature.replace(/[\s;]+/g, "")]).sort();
  if (
    !extracted ||
    extracted.mode !== base.mode ||
    extracted.lifetime !== base.lifetime ||
    extracted.scoring.scope !== "case" ||
    extracted.scoring.reduction !== "binary" ||
    extracted.roles.length !== base.roles.length ||
    aiContractDigest(names(extracted)) !== aiContractDigest(names(base)) ||
    (provided.roles && provided.roles.some((r, i) => r.name !== extracted.roles[i].name)) ||
    (provided.interface && aiContractDigest(signature(base)) !== aiContractDigest(signature(extracted)))
  )
    throw new AiError("AI_REVIEW_REQUIRED");
  return {
    ...extracted,
    ...provided,
    interface: {
      headers: base.interface.headers,
      functions: provided.interface?.functions ?? extracted.interface.functions
    }
  } as AiTaskContract;
}

// Keep one complete fault set per distinct direction and policy. Reserve a
// link and all simulations for each simulator within the 231-receipt gate.
export function malformedPlan(examples: { stages: ProtocolStage[] }[]) {
  const seen = new Set<string>();
  const skipped: string[] = [];
  let remaining = 114 - examples.length;
  const calls = examples.flatMap(({ stages }, index) =>
    stages.flatMap((s, i) => {
      const key = aiContractDigest([i, s]);
      if (seen.has(key)) return [];
      seen.add(key);
      const faults = protocolFaults.filter(f => s.integer || !["out_of_range", "non_numeric"].includes(f));
      if (faults.length > remaining) {
        skipped.push(["malformed", index + 1, i + 1].join("."));
        return [];
      }
      remaining -= faults.length;
      return faults.map(fault => ({ index, mutation: { stage: (i + 1) as ProtocolStep, fault } }));
    })
  );
  return { calls, skipped };
}

export function protocolExamples(snapshot: AiProblemSnapshot, protocol: ProtocolChoice["protocol"], count: number) {
  const skipped = new Set<Omitted>();
  const examples: { sample?: number; input: string; stages: ProtocolStage[] }[] = [];
  const selected: ProtocolChoice["protocol"]["examples"] = protocol.examples?.length
    ? protocol.examples
    : snapshot.samples.map((_, i) => ({ sample: i + 1 }));
  if (!selected.length) {
    skipped.add("framing");
    skipped.add("simulation");
    skipped.add("independence");
  }
  if (selected.length > 100 || (protocol.stages?.length ?? 0) > count)
    throw new ProtocolProblem("Choose at most 100 public simulator examples, with one stage for each role.");
  let bytes = 0;
  for (const [index, e] of selected.entries()) {
    const sample = e.sample ?? (e.input === undefined ? index + 1 : undefined);
    const input = sample ? snapshot.samples[sample - 1]?.inputData : e.input;
    if (typeof input !== "string" || (e.stages?.length ?? 0) > count)
      throw new ProtocolProblem("Select a public example with the correct number of roles.");
    const stages: ProtocolStage[] = Array.from({ length: count }, (_, i) => {
      const shared = protocol.stages?.[i];
      const own = e.stages?.[i];
      const { framing = "line", payloadBytes = protocolLimits.payloadBytes, incoming } = { ...shared, ...own };
      const { min, max } = { ...shared?.integer, ...own?.integer };
      const range =
        min !== undefined || max !== undefined
          ? { min: min ?? Number.MIN_SAFE_INTEGER, max: max ?? Number.MAX_SAFE_INTEGER }
          : undefined;
      const query =
        shared?.queries || own?.queries
          ? { command: "?", answer: "!", ...shared?.queries, ...own?.queries }
          : undefined;
      if (!incoming) skipped.add("information_flow");
      if (snapshot.type === "Interaction" || query) {
        if (query?.max === undefined) skipped.add("excess_queries");
        if (!range || !query) skipped.add("illegal_query");
      }
      if (!range) {
        skipped.add("non_numeric");
        skipped.add("out_of_range");
      }
      return {
        framing,
        payloadBytes,
        incoming:
          incoming?.map(r =>
            r.oneOf ? { oneOf: r.oneOf } : { forward: true as const, prefix: r.prefix ?? "", suffix: r.suffix ?? "" }
          ) ?? [],
        ...(!incoming && { deferIncoming: true as const }),
        ...(range && { integer: range }),
        ...(query && { queries: query }),
        ...(!query && !range && { multiple: true as const })
      };
    });
    bytes += Buffer.byteLength(input);
    if (bytes > 1048576) throw new ProtocolProblem("Choose a smaller set of public inputs, up to one MiB in total.");
    examples.push({ sample, input, stages });
  }
  return { examples, unchecked: [...skipped, ...malformedPlan(examples).skipped] };
}
