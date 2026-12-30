import { randomUUID, createHash } from "crypto";

import { aiContractDigest } from "@libreoj/judge-protocol";

import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import { type AiPlanIssue, type AiPlanProposal } from "./ai-testdata-quality";
import { qualityPlanSchema } from "./ai-plan-definition";

export const AI_PLAN_SCHEMA_VERSION = 2;
export { qualityPlanSchema } from "./ai-plan-definition";
export function qualityPlanInstructions(subtasks: { id: number }[], includeSchema = true) {
  return `${includeSchema ? `Use this JSON Schema exactly: ${JSON.stringify(qualityPlanSchema(subtasks))}.` : "Follow the supplied response schema."} The backend assigns opaque target ids and the version. Include at least one wrong target; correct methods must be distinct. A structurally independent implementation of the same algorithm is allowed when it is the only feasible algorithm: document the relationship and independent invariants in correctAlgorithms. Preserve all legal bounds and target obligations. Never claim to have seen private fixtures.`;
}
// Even a rejected candidate can be retained for a field repair. Never keep
// an arbitrary object embedded where the schema calls for a primitive.
export function checkProposalShape(value: unknown): asserts value is Record<string, unknown> {
  const schema = qualityPlanSchema([]).properties;
  const scalar = (v: unknown) => v === null || typeof v !== "object";
  const fields = (row: unknown, allowed: object, list: string, targets = false) =>
    !!row &&
    typeof row === "object" &&
    !Array.isArray(row) &&
    Object.entries(row).every(
      ([key, item]) =>
        Object.prototype.hasOwnProperty.call(allowed, key) &&
        (scalar(item) ||
          (Array.isArray(item) &&
            ((key === list && item.every(scalar)) ||
              (targets &&
                key === "targets" &&
                item.every(target => fields(target, schema.targets.items.properties, "subtasks"))))))
    );
  if (!fields(value, schema, "correctAlgorithms", true)) throw new AiError("INVALID_AI_QUALITY_PLAN");
}

export function preparePlanProposal(value: unknown): unknown {
  checkProposalShape(value);
  const normalized = structuredClone(value);
  normalized.version = 1;
  if (Array.isArray(normalized.targets))
    for (const target of normalized.targets) target.id = `t_${randomUUID().replace(/-/g, "")}`;
  return normalized;
}
export interface AiPlanRepair {
  schemaVersion: number;
  spent: number;
  limit: 1;
  status: "pending" | "repairing" | "accepted" | "exhausted" | "review";
  proposalHash?: string;
  rejectedFields: number;
  acceptedRevision?: string;
  generationId?: string;
  repairGenerationId?: string;
  structuredOutput: "json_schema" | "prompt_fallback";
}
/** A saved proposal and all of its derivatives share a single disclosure decision. */
export function developmentProposal(state: AiJobEntity["state"]): AiPlanProposal | undefined {
  return state.planProposal?.caseOrigin === "development" ? state.planProposal : undefined;
}

export function retainedFieldRepair(state: AiJobEntity["state"]): string | undefined {
  const proposal = developmentProposal(state);
  const budget = state.planRepair as AiPlanRepair;
  return !state.planNewMethod &&
    proposal?.candidate !== undefined &&
    budget?.status === "repairing" &&
    budget.proposalHash === proposal.hash
    ? budget.repairGenerationId
    : undefined;
}

export function repairablePlanIssues(issues: AiPlanIssue[]): boolean {
  return (
    issues.length > 0 &&
    issues.every(
      i =>
        i.repairClass !== "content" &&
        !["minItems", "maxItems", "wrongTarget"].includes(i.rule) &&
        i.path !== "" &&
        !["targets", "correctAlgorithms"].includes(i.path)
    )
  );
}
export function fieldRepairPrompt(proposal: AiPlanProposal) {
  if (proposal?.caseOrigin !== "development") throw new AiError("INVALID_AI_PLAN_FIELD_REPAIR");
  return `Repair only the listed invalid fields of this proposal, preserving all accepted fields and the mathematical method. Return JSON {"hash":"${proposal.hash}","replacements":[{"path":"one listed path","value":"replacement value"}]}. Exactly one replacement per listed path. Never remove targets, alter bounds, weaken obligations, or change other fields. Do not solve the problem again. Issues: ${JSON.stringify(proposal.issues)}. Proposal: ${JSON.stringify(proposal.candidate)}`;
}
export function applyPlanFieldRepair(proposal: AiPlanProposal, patch: unknown): unknown {
  const p = patch as { hash?: string; replacements?: { path: string; value: unknown }[] };
  const allowed = new Set(proposal.issues.map(i => i.path));
  if (
    proposal?.caseOrigin !== "development" ||
    !repairablePlanIssues(proposal.issues) ||
    !proposal.candidate ||
    p?.hash !== proposal.hash ||
    Object.keys(p).some(key => key !== "hash" && key !== "replacements") ||
    createHash("sha256").update(JSON.stringify(proposal.candidate)).digest("hex").slice(0, 32) !== proposal.hash ||
    !Array.isArray(p.replacements) ||
    p.replacements.length !== allowed.size ||
    new Set(p.replacements.map(r => r?.path)).size !== allowed.size ||
    p.replacements.some(
      r =>
        !r ||
        !allowed.has(r.path) ||
        Object.keys(r).some(key => key !== "path" && key !== "value") ||
        !(
          typeof r.value === "string" ||
          Number.isInteger(r.value) ||
          (Array.isArray(r.value) && r.value.every(Number.isInteger))
        )
    )
  )
    throw new AiError("INVALID_AI_PLAN_FIELD_REPAIR");
  const result = JSON.parse(JSON.stringify(proposal.candidate));
  for (const r of p.replacements) {
    if (
      !/^(?:correctAlgorithms\[\d+\]|oracleMethod|smallInputStrategy|targets\[\d+\]\.(?:kind|algorithm|reason|construction|subtasks(?:\[\d+\])?))$/.test(
        r.path
      )
    )
      throw new AiError("INVALID_AI_PLAN_FIELD_REPAIR");
    const keys = r.path.replace(/\[(\d+)\]/g, ".$1").split(".");
    let target = result;
    for (const key of keys.slice(0, -1)) {
      if (!target || typeof target !== "object" || !Object.prototype.hasOwnProperty.call(target, key))
        throw new AiError("INVALID_AI_PLAN_FIELD_REPAIR");
      target = target[key];
    }
    // A reference list may be corrected, never emptied or shortened to erase an obligation.
    const previous = target[keys[keys.length - 1]];
    if (Array.isArray(previous) && (!Array.isArray(r.value) || r.value.length < previous.length))
      throw new AiError("INVALID_AI_PLAN_FIELD_REPAIR");
    target[keys[keys.length - 1]] = r.value;
  }
  return result;
}
export const acceptedPlanRevision = (value: unknown) =>
  aiContractDigest({ schemaVersion: AI_PLAN_SCHEMA_VERSION, value });
