import { protocolFaults } from "@libreoj/judge-protocol";

import { contractFields, statementRevision } from "../v2/contracts";
import {
  choice,
  digest,
  dto,
  flag,
  integer,
  list,
  confirmed,
  nullable,
  object,
  optional,
  positive,
  refine,
  string,
  uuid,
  version,
  type Parsed
} from "../v2/schema";

const number = integer(Number.MIN_SAFE_INTEGER);
const incoming = refine(
  object({
    oneOf: optional(list(string(16384), 16, 1)),
    forward: optional(confirmed),
    prefix: optional(string(256, undefined, undefined, 0)),
    suffix: optional(string(256, undefined, undefined, 0))
  }),
  v => (v.oneOf ? v.forward === undefined && v.prefix === undefined && v.suffix === undefined : !!v.forward)
);
const stage = object({
  incoming: optional(list(incoming, 512)),
  framing: optional(choice("line", "length")),
  payloadBytes: optional(integer(1, 16384)),
  integer: optional(object({ min: optional(number), max: optional(number) })),
  queries: optional(
    object({
      max: optional(integer(0, 240)),
      command: optional(string(16)),
      answer: optional(string(16)),
      opening: optional(integer(0, 512))
    })
  )
});
const example = refine(
  object({ sample: optional(positive), input: optional(string(65536)), stages: optional(list(stage, 2)) }),
  e => e.input === undefined || e.sample === undefined
);
const contract = object({
  version: optional(version),
  mode: optional(contractFields.mode),
  lifetime: optional(contractFields.lifetime),
  roles: optional(contractFields.roles),
  framing: optional(contractFields.framing),
  scoring: optional(contractFields.scoring),
  interface: optional(contractFields.interface)
});
export type Declaration = Parsed<typeof contract>;
export const uncheckedProtocol = list(
  string(
    32,
    /^(?:information_flow|illegal_query|excess_queries|non_numeric|out_of_range|simulation|independence|framing|malformed\.(?:[1-9]\d?|100)\.[12])$/
  ),
  208
);
export type Omitted = Parsed<typeof uncheckedProtocol>[number];
export const code = refine(
  string(262144),
  s => !!s.trim() && !s.includes("\0") && Buffer.byteLength(s) <= 262144 && Buffer.from(s).toString() === s
);
const fields = {
  goal: choice("solve", "verify", "helper", "data"),
  problemId: positive,
  expectedOwnerId: positive,
  expectedRevision: statementRevision,
  source: optional(code),
  count: optional(integer(5, 1000)),
  protocol: optional(
    object({ contract: optional(contract), stages: optional(list(stage, 2)), examples: optional(list(example, 100)) })
  )
};
const selection = object(fields);
export type ProtocolChoice = Parsed<typeof selection>;
const valid = (v: ProtocolChoice) =>
  (v.goal === "verify") === (v.source !== undefined) &&
  (!v.count || v.goal === "data") &&
  Buffer.byteLength(JSON.stringify(v.protocol ?? {})) <= 1048576;
export const protocolEstimate = refine(selection, valid);
export const protocolStart = refine(
  object({ ...fields, scopeDigest: digest, optIn: confirmed, clientOperationId: uuid }),
  v => valid(v)
);
export const AiProtocolEstimateDto = dto("AiProtocolEstimateDto", protocolEstimate);
export const AiProtocolStartDto = dto("AiProtocolStartDto", protocolStart);
export function protocolChoice(v: unknown): v is ProtocolChoice {
  return !!v && typeof v === "object" && ("protocol" in v || ("goal" in v && v.goal === "helper"));
}
// An integer range preserves the numeric wire type in the generated client.
const step = { ...choice(1, 2), spec: integer(1, 2).spec };
const diagnosis = object({
  role: choice("std", "interface", "grader", "interactor", "manager", "both"),
  cause: choice(
    "compile_error",
    "missing_symbol",
    "extra_symbol",
    "wrong_signature",
    "own_main",
    "missing_callback",
    "wrong_owner",
    "bad_framing",
    "wrong_length",
    "no_flush",
    "deadlock",
    "livelock",
    "excess_queries",
    "illegal_query",
    "information_flow",
    "early_exit",
    "helper_failure",
    "accepted_malformed",
    "rejected",
    "resource_limit"
  ),
  declaration: optional(integer(0, 63))
});
export const checkView = object({
  kind: choice("inspect", "link", "simulate", "malformed"),
  simulator: choice("author", "draft", "independent", "none"),
  example: nullable(positive),
  fault: nullable(choice(...protocolFaults)),
  stage: nullable(step),
  status: choice("passed", "failed"),
  diagnosis: nullable(diagnosis),
  truncated: flag,
  transcript: list(
    object({
      stage: step,
      direction: choice("to_solution", "to_helper"),
      atMs: integer(),
      bytes: integer(),
      frame: choice("message", "query", "answer", "invalid")
    }),
    64
  )
});
export const protocolView = object({
  version,
  pin: digest,
  unchecked: uncheckedProtocol,
  declared: list(choice("contract", "examples", "framing", "payloadBytes", "integer", "queries", "incoming"), 7),
  roles: list(string(80), 2, 1),
  assurance: choice("independent", "author-only", "none"),
  agreement: choice("agree", "disagree", "unknown"),
  checks: list(checkView, 48),
  omitted: integer()
});
export type ProtocolView = Parsed<typeof protocolView>;
export type CheckView = Parsed<typeof checkView>;
