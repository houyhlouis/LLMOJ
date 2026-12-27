import { developmentDataBytes } from "@libreoj/judge-protocol";

import { limits, obligation, statementRevision } from "../v2/contracts";
import {
  choice,
  digest,
  dto,
  flag,
  integer,
  list,
  literal,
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
import { retentionModes } from "../model/retention";

const cap = optional(integer(0, 1e9));
const options = object({
  turns: cap,
  toolCalls: cap,
  sessions: cap,
  wallSeconds: cap,
  tokens: cap,
  outputTokens: cap,
  reasoningTokens: cap,
  costMicros: optional(integer(0, 1e15))
});
const goal = choice("solve", "verify", "data");
const fields = {
  goal,
  problemId: positive,
  expectedOwnerId: positive,
  expectedRevision: statementRevision,
  independent: optional(flag),
  reading: optional(refine(string(512), s => !!s.trim() && !s.includes("\0") && Buffer.from(s).toString() === s)),
  source: optional(string(developmentDataBytes)),
  limits: optional(options),
  fromSolution: optional(object({ id: uuid, revision: positive, digest })),
  count: optional(integer(5, 1000))
};
const selection = object(fields);
function valid(v: Parsed<typeof selection>) {
  if (v.reading !== undefined && v.goal !== "solve") return false;
  return v.goal === "data"
    ? !!v.fromSolution && v.count !== undefined && v.source === undefined && v.independent === undefined && !v.limits
    : !v.fromSolution &&
        v.count === undefined &&
        (v.goal === "solve" ? v.source === undefined : !!v.source && v.independent !== false);
}
export const estimateRequest = refine(selection, valid);
export const startRequest = refine(
  object({ ...fields, optIn: literal(true), clientOperationId: uuid, scopeDigest: digest }),
  v => valid(v)
);
export type Selection = Parsed<typeof estimateRequest>;
export type Confirmation = Parsed<typeof startRequest>;
const model = object({
  role: choice("solver", "verifier", "data"),
  model: string(512),
  mode: choice("action", "native", "graph"),
  reasoning: nullable(string(100)),
  retention: nullable(choice(...retentionModes)),
  outputTokens: integer()
});
export type EstimateModel = Parsed<typeof model>;
export const estimateView = object({
  version,
  goal,
  scopeDigest: digest,
  problemId: positive,
  expectedOwnerId: positive,
  expectedRevision: statementRevision,
  engine: choice("hybrid", "graph"),
  review: choice("private", "candidate"),
  permissions: list(choice("site", "ai", "modify", "readEvidence", "generate", "editData"), 6),
  obligations: list(obligation, 32),
  samples: integer(),
  cases: integer(),
  assurance: choice("samples", "independent-small", "official-candidate"),
  models: list(model, 2),
  context: nullable(integer()),
  retentionDays: positive,
  execution: choice("local", "judges"),
  requires: list(choice("compoundExecution", "wholeProgram", "buildReceipts"), 3),
  generations: object({ minimum: integer(), ordinary: integer(), maximum: integer() }),
  budget: limits,
  price: nullable(object({ currency: string(3, /^[A-Z]{3}$/), date: string(10), maximumMicros: integer() }))
});
export const admittedView = object({ version, id: uuid, revision: positive });
export const AiEstimateV2Dto = dto("AiEstimateV2Dto", estimateRequest);
export const AiStartV2Dto = dto("AiStartV2Dto", startRequest);
export const AiEstimateViewV2Dto = dto("AiEstimateViewV2Dto", estimateView);
export const AiAdmittedV2Dto = dto("AiAdmittedV2Dto", admittedView);
