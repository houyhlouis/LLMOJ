import { aiContractDigest } from "@libreoj/judge-protocol";

import { obligationNames, families } from "./policy";
import { checkerFixtures, validatorFixtures, type Fixture } from "./fixtures";

import { AiError } from "../ai.types";
import { statementRevision } from "../v2/contracts";
import {
  choice,
  flag,
  nullable,
  version,
  digest,
  dto,
  integer,
  list,
  confirmed,
  object,
  optional,
  positive,
  refine,
  string,
  uuid,
  type Parsed
} from "../v2/schema";
import { protocolView } from "../protocol/schema";

const bytes = refine(string(65536), s => Buffer.byteLength(s) <= 65536 && Buffer.from(s).toString() === s);
const negative = refine(
  string(65536, undefined, undefined, 0),
  s => Buffer.byteLength(s) <= 65536 && Buffer.from(s).toString() === s
);
const example = object({
  subtask: integer(1, 1000),
  input: bytes,
  boundary: optional(bytes),
  whitespace: optional(choice("tokens", "strict")),
  invalidInput: optional(negative),
  answer: optional(bytes),
  alternative: optional(bytes),
  invalidOutput: optional(negative),
  bounds: optional(list(object({ index: integer(0, 65535), min: string(51), max: string(51) }), 32)),
  edges: optional(list(object({ label: choice("absolute", "relative"), inside: bytes, outside: bytes }), 8)),
  partial: optional(object({ actual: bytes, score: integer(1, 99) }))
});
const fields = {
  goal: choice("data", "strengthen", "validator", "checker", "repair"),
  problemId: positive,
  expectedOwnerId: positive,
  expectedRevision: statementRevision,
  count: optional(integer(5, 1000)),
  candidateSubmissionIds: optional(list(positive, 10, 1)),
  repair: optional(
    object({ id: uuid, revision: positive, artifact: choice("validator", "checker", "generator", "solution") })
  ),
  controls: optional(list(example, 1000))
};
const selection = object(fields);
export type GoalChoice = Parsed<typeof selection> & { restoring?: "data" | "strengthen" | "validator" | "checker" };
export type Goal = GoalChoice["goal"];
export const artifact = (s: GoalChoice) => s.repair?.artifact ?? s.goal;
export const standalone = (s: GoalChoice) => ["validator", "checker"].includes(artifact(s));
function valid(s: GoalChoice) {
  const ids = s.candidateSubmissionIds || [];
  return (
    (s.goal === "repair") === !!s.repair &&
    (!s.repair || (s.controls === undefined && s.count === undefined && s.candidateSubmissionIds === undefined)) &&
    (!standalone(s) || (!s.count && !ids.length)) &&
    ids.length === new Set(ids).size &&
    new Set((s.controls ?? []).map(c => c.subtask)).size === (s.controls?.length ?? 0) &&
    Buffer.byteLength(JSON.stringify(s.controls ?? [])) <= 1024 * 1024
  );
}
export const goalEstimate = refine(selection, valid);
export const goalStart = refine(
  object({ ...fields, optIn: confirmed, clientOperationId: uuid, scopeDigest: digest }),
  s => valid(s)
);
export const AiVerificationEstimateDto = dto("AiVerificationEstimateDto", goalEstimate);
export const AiVerificationStartDto = dto("AiVerificationStartDto", goalStart);
export const approval = object({ digest, waiver: optional(object({ digest, reason: string(1000) })) });
export const AiVerificationApprovalDto = dto("AiVerificationApprovalDto", approval);

export function isVerificationChoice(value: unknown): value is GoalChoice {
  if (!value || typeof value !== "object" || !("goal" in value)) return false;
  return (
    (value.goal === "data" && !("fromSolution" in value)) ||
    ["strengthen", "validator", "checker", "repair"].some(g => value.goal === g)
  );
}

// Only a maintainer can label a fixture. Neither authored code nor model text supplies an expected verdict.
export function reviewedControls(s: GoalChoice, comparison?: string, precision?: number) {
  const fixtures: Fixture[] = [];
  const invalid = () => {
    throw new AiError("INVALID_AI_CONTRACT");
  };
  let total = 0;
  for (const row of s.controls ?? []) {
    const {
      subtask,
      input,
      boundary,
      invalidInput,
      whitespace,
      answer,
      alternative,
      invalidOutput,
      bounds,
      edges,
      partial
    } = row;
    const part: Fixture[] = [];
    if (artifact(s) !== "checker") {
      if (!boundary || invalidInput === undefined || !whitespace) invalid();
      part.push(
        ...validatorFixtures({
          subtask,
          valid: input,
          boundaries: [boundary],
          bounds,
          whitespace,
          mutations: [{ label: "semantic", input: invalidInput }]
        })
      );
    }
    if (artifact(s) !== "validator") {
      const binary = comparison === "binary" && artifact(s) !== "checker";
      if (!answer || (!binary && !alternative) || invalidOutput === undefined) invalid();
      part.push(
        ...checkerFixtures({
          subtask,
          input,
          answer,
          alternatives: alternative ? [alternative] : [],
          exactBinary: binary,
          numeric: comparison === "integers" || comparison === "floats",
          edges,
          ...(comparison === "floats" && { precision }),
          invalid: [
            { label: "semantic", actual: invalidOutput },
            ...(partial ? [{ label: "partial" as const, ...partial }] : [])
          ]
        })
      );
    }
    total += Buffer.byteLength(JSON.stringify(part));
    if (total > 8 * 1024 * 1024 || fixtures.length + part.length > 16000) invalid();
    fixtures.push(...part);
  }
  return fixtures;
}

export function controlDigest(selectionInput: GoalChoice) {
  return aiContractDigest([
    selectionInput.controls ?? [],
    selectionInput.count ?? 20,
    selectionInput.problemId,
    selectionInput.expectedOwnerId,
    selectionInput.expectedRevision
  ]);
}
const outcome = choice("pass", "fail", "inconclusive");
const slots = list(positive, 1000);
export const reportResponse = object({
  version,
  id: uuid,
  revision: positive,
  goal: choice(...(fields.goal.spec.enum as Goal[]), "helper"),
  repairs: list(choice("validator", "checker", "generator", "solution"), 4),
  report: nullable(
    object({
      protocol: optional(protocolView),
      state: outcome,
      similar: flag,
      obligations: list(
        object({
          id: choice(...obligationNames),
          outcome,
          evidence: list(choice("samples", "derived", "independent", "reviewed"), 4),
          missing: optional(string(96, /^[a-zA-Z0-9-]+$/))
        }),
        32
      ),
      coverage: list(object({ id: positive, cases: integer(), distinct: integer() }), 1000),
      uncoveredFamilies: optional(list(choice(...families), 10)),
      mutations: optional(
        list(object({ family: choice(...families), tested: integer(), rejected: integer(), unknown: integer() }), 4)
      ),
      targets: list(
        object({
          family: choice(...families),
          familyVerified: optional(flag),
          kind: choice("wrong", "slow"),
          applicable: integer(),
          tested: integer(),
          unknown: integer(),
          kills: integer()
        }),
        4
      ),
      changes: nullable(
        object({
          added: slots,
          removed: slots,
          replaced: slots,
          newlyDetected: slots,
          surviving: slots,
          lost: slots,
          unknown: integer()
        })
      ),
      helper: nullable(
        object({ role: choice("validator", "checker", "interactor", "manager"), source: string(262144) })
      )
    })
  )
});
export const AiVerificationReportDto = dto("AiVerificationReportDto", reportResponse);
