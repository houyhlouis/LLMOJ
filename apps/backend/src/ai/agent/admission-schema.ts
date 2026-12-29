import { developmentDataBytes } from "@libreoj/judge-protocol";
import { isUUID } from "class-validator";

import { uncheckedProtocol } from "../protocol/schema";
import { limits, obligation, statementRevision } from "../v2/contracts";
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
const problem = {
  problemId: positive,
  expectedOwnerId: positive,
  expectedRevision: statementRevision
};
const solve = {
  ...problem,
  goal: choice("solve"),
  independent: optional(flag),
  reading: optional(refine(string(512), s => !!s.trim() && !s.includes("\0") && Buffer.from(s).toString() === s)),
  limits: optional(options)
};
const verify = {
  ...problem,
  goal: choice("verify"),
  independent: optional(confirmed),
  source: string(developmentDataBytes),
  limits: optional(options)
};
const data = {
  ...problem,
  goal: choice("data"),
  fromSolution: object({ id: uuid, revision: positive, digest }),
  count: integer(5, 1000)
};
const confirmation = { optIn: confirmed, clientOperationId: refine(uuid, value => isUUID(value)), scopeDigest: digest };
export const solutionEstimates = { solve: object(solve), verify: object(verify), data: object(data) };
export const solutionStarts = {
  solve: object({ ...solve, ...confirmation }),
  verify: object({ ...verify, ...confirmation }),
  data: object({ ...data, ...confirmation })
};
export type Selection = Parsed<(typeof solutionEstimates)[keyof typeof solutionEstimates]>;
export type Confirmation = Parsed<(typeof solutionStarts)[keyof typeof solutionStarts]>;
const model = object({
  role: choice(
    "source",
    "contract",
    "solver",
    "verifier",
    "data",
    "solution",
    "oracle",
    "alternative",
    "validator",
    "checker"
  ),
  model: string(512),
  mode: choice("action", "native", "graph"),
  reasoning: nullable(string(100)),
  retention: nullable(choice(...retentionModes)),
  outputTokens: integer()
});
export type EstimateModel = Parsed<typeof model>;
export const estimateView = object({
  version,
  goal: choice("solve", "verify", "data", "strengthen", "validator", "checker", "repair", "helper"),
  baseline: optional(nullable(digest)),
  existingHelper: optional(flag),
  unchecked: optional(uncheckedProtocol),
  reviewedSubtasks: optional(list(positive, 1000)),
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
  assurance: choice("samples", "independent-small", "official-candidate", "controls", "protocol"),
  models: list(model, 5),
  context: nullable(integer()),
  retentionDays: positive,
  execution: choice("local", "judges"),
  requires: list(
    choice(
      "compoundExecution",
      "wholeProgram",
      "buildReceipts",
      "semanticControls",
      "datasetSeeds",
      "smallGeneratorSearch",
      "searchBatches",
      "verificationReceipts",
      "protectedSamples",
      "sharedQualification",
      "filteredQualification",
      "selfEvalProbe",
      "holdoutExclusion",
      "protocolExecution",
      "protocolDefaults",
      "verifiedTargets",
      "targetMeanings"
    ),
    16
  ),
  generations: object({ minimum: integer(), ordinary: integer(), maximum: integer() }),
  budget: limits,
  price: nullable(object({ currency: string(3, /^[A-Z]{3}$/), date: string(10), maximumMicros: integer() }))
});
export const admittedView = object({ version, id: uuid, revision: positive });
export const AiEstimateViewV2Dto = dto("AiEstimateViewV2Dto", estimateView);
export const AiAdmittedV2Dto = dto("AiAdmittedV2Dto", admittedView);
