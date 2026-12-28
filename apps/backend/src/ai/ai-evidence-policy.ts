import { createHash } from "crypto";

import {
  AI_FAILURE_KINDS,
  AI_PROGRAM_ROLE,
  type AiCaseOrigin,
  type AiFailureObservation,
  type AiRunFailure
} from "@libreoj/judge-protocol";

import { sampleOrigin } from "./ai-sample-origin";
import type { AiObservationEntity } from "./ai-observation.entity";

// Only backend-generated status strings can supplement an execution error.
export function runnerStatus(message: unknown) {
  return message === "The judge machine sent an invalid result" || message === "Judging was interrupted 5 times"
    ? message
    : "";
}

export type EvidenceRequest = {
  operation?: string;
  samples?: { input: string; output: string }[];
  protocolSamples?: { input: string }[];
  sampleSnapshot?: { id: string; hashes: Record<string, string> };
  sampleFiles?: { inputFile: string; outputFile: string }[];
  sources?: Record<string, string>;
  extraSourceFiles?: Record<string, string>;
  graderCode?: string;
};

const samples = ["validate-samples", "validate-sample-inputs", "validate-protocol-samples"];
const independent = [
  "quality-alternatives",
  "quality-differential",
  "quality-adversarial",
  "quality-search",
  "qualify-boundaries",
  "generate",
  "validate-inputs",
  "quality-correct",
  "quality-challenges"
];
export const safeRole = (role?: string) => (role && AI_PROGRAM_ROLE.test(role) ? role : undefined);
export const safeKind = (kind: string) => AI_FAILURE_KINDS.find(value => value === kind) ?? "unclassified";
export const safeRepairResult = (result?: string) => (result === "passed" || !result ? result : safeKind(result));
export function safePhase({ phase, role }: Pick<AiFailureObservation, "phase" | "role">) {
  return samples.includes(phase) ||
    phase === "development" ||
    independent.includes(phase) ||
    (safeRole(role) && phase === `compile-${role}`)
    ? phase
    : "execution";
}

const helperRole = (role?: string) => ["checker", "interactor", "manager", "grader"].includes(role);

type Observed = Pick<AiFailureObservation, "phase" | "caseOrigin" | "role" | "kind" | "artifacts" | "difference"> & {
  validationChecked?: true;
  helperChecked?: true;
};

/** The observation is one disclosure unit. A single contradictory derivative closes the entire unit. */
export function evidenceOrigin(observation: Observed): AiCaseOrigin {
  const { caseOrigin, artifacts, phase, difference, role, kind } = observation;
  if (caseOrigin === "shadow") return "shadow";
  if (!Array.isArray(artifacts) || artifacts.some(a => !a || typeof a !== "object")) return "unknown";
  if (
    caseOrigin === "protected_holdout" ||
    independent.includes(phase) ||
    artifacts?.some(a => a.classification === "hidden-test" || a.caseOrigin === "protected_holdout")
  )
    return "protected_holdout";
  if (
    (difference?.caseOrigin && difference.caseOrigin !== caseOrigin) ||
    artifacts.some(a => a.caseOrigin && a.caseOrigin !== caseOrigin)
  )
    return "unknown";
  if (
    caseOrigin === "program_source" &&
    (!helperRole(role) || observation.helperChecked) &&
    kind === "compile_error" &&
    safeRole(role) &&
    phase === `compile-${role}` &&
    !difference &&
    artifacts.every(a => a.role === "diagnostics" && a.classification === "author-private")
  )
    return caseOrigin;
  if (caseOrigin === "development" && phase === "development") return caseOrigin;
  if (!samples.includes(phase) || !artifacts.some(a => a.role === "input")) return "unknown";
  if (caseOrigin === "public_example" && artifacts.every(a => a.classification === "public")) return caseOrigin;
  if (
    caseOrigin === "author_validation" &&
    observation.validationChecked === true &&
    artifacts.every(a => a.classification === "author-private")
  )
    return caseOrigin;
  return "unknown";
}

export const protectedOrigin = (origin?: AiCaseOrigin) =>
  !origin || !["public_example", "author_validation", "development", "program_source"].includes(origin);

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/** Establish origin from the backend's admitted request, never from a worker's positive assertion alone. */
export function bindOrigin(
  observation: AiFailureObservation,
  run: AiRunFailure,
  request?: EvidenceRequest,
  problemHelpers?: string[]
): AiCaseOrigin {
  // Older judges have no origin extension. Only a compile authenticated against this request can
  // be established without an input. Previously stored rows have no such request and stay closed.
  const origin = evidenceOrigin({
    ...observation,
    validationChecked: true,
    helperChecked: Array.isArray(problemHelpers) && !problemHelpers.includes(observation.role) ? true : undefined,
    caseOrigin: observation.caseOrigin ?? (observation.kind === "compile_error" ? "program_source" : undefined)
  });
  if (protectedOrigin(origin)) return origin;
  if (!request || (request.operation === "validate-reference" ? "validate-reference" : "generate") !== run.operation)
    return "unknown";
  const { role, artifacts } = observation;
  if (origin === "program_source")
    return request.sources?.[role] &&
      request.sources[role] === run.sourceHashes[role] &&
      !(role === "std" && request.graderCode) &&
      !Object.keys(request.extraSourceFiles || {}).length
      ? origin
      : "unknown";
  const input = artifacts.find(a => a.role === "input");
  const expected = artifacts.find(a => a.role === "expected");
  if (!input || input.size !== input.originalSize || (expected && expected.size !== expected.originalSize))
    return "unknown";
  if (origin === "public_example") {
    const examples = observation.phase === "validate-protocol-samples" ? request.protocolSamples : request.samples;
    if (
      examples?.some(
        example =>
          typeof example.input === "string" &&
          hash(example.input) === input.sha256 &&
          (!expected ||
            ("output" in example && typeof example.output === "string" && hash(example.output) === expected.sha256))
      )
    )
      return origin;
  }
  if (origin === "author_validation" && request.sampleSnapshot) {
    const snapshot = request.sampleSnapshot;
    const canonical = (name: string) =>
      name.startsWith(`s-${snapshot.id}-`) ? name.slice(snapshot.id.length + 3) : name;
    const matching = request.sampleFiles?.filter(
      pair =>
        snapshot.hashes[canonical(pair.inputFile)] === input.sha256 &&
        (!expected || snapshot.hashes[canonical(pair.outputFile)] === expected.sha256)
    );
    if (matching?.length) {
      const origins = matching.map(pair => sampleOrigin(snapshot, canonical(pair.inputFile)));
      if (origins.includes("protected_holdout")) return "protected_holdout";
      if (origins.every(value => value === "author_validation")) return origin;
    }
  }
  return "unknown";
}

export function protectedStatus(row: AiObservationEntity) {
  const { observation } = row;
  return {
    id: row.id,
    protected: true as const,
    caseOrigin: evidenceOrigin(observation),
    kind: safeKind(row.kind),
    phase: safePhase(observation),
    role: safeRole(observation.role),
    fatal: row.fatal,
    summary: "Evidence withheld",
    evidence: "unavailable" as const,
    artifacts: [],
    createdAt: row.createdAt,
    expiresAt: row.expiresAt
  };
}

/** The typed routing data stays internal. No runner message, previews or excerpts travel with an exception. */
export function routingFailure(observation: AiFailureObservation): AiFailureObservation {
  const { kind, fatal, subtask, scenarioIndex, expectedBasis, verdict, execution, search } = observation;
  return {
    caseOrigin: evidenceOrigin(observation),
    kind: safeKind(kind),
    fatal,
    role: safeRole(observation.role),
    phase: safePhase(observation),
    subtask,
    scenarioIndex,
    ...(observation.generator && { generator: observation.generator }),
    expectedBasis,
    verdict,
    ...(execution && kind === "compile_error"
      ? { execution: { status: execution.status, termination: execution.termination } }
      : {}),
    ...(search ? { search: { attempts: 0, budget: 0, stoppedBy: search.stoppedBy } } : {}),
    ...(kind === "insufficient_case_capacity" &&
      /^Subtask \d+, \d+ distinct inputs in \d+ draws$/.test(observation.subject) && {
        subject: "Validator exploration reached its bound"
      }),
    summary: "AI execution failed",
    artifacts: []
  };
}
