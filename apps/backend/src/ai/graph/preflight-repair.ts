import type { AiReplayRun } from "@libreoj/judge-protocol";

import type { AiJobEntity } from "../ai.entity";
import type { AiObservationEntity } from "../ai-observation.entity";
import { aiWrittenProgram, sha256Of } from "../ai-repair";
import { jobProgram } from "../ai-replay";
import { AiError } from "../ai.types";

// Admission has a typed replay and an attempt identity, but no failed input to store or replay.
export type Rejection = Pick<AiObservationEntity, "id" | "observation"> & { admission: true };
export class CompilerRejection extends AiError {
  constructor(readonly row: Rejection) {
    super("AI_ARTIFACT_COMPILE_FAILED", row.observation.role);
  }
}

export function compileError(job: AiJobEntity, role: string, code: string, run: AiReplayRun, id: string) {
  const { execution } = run;
  if (
    run.kind !== "compile_error" ||
    execution?.termination !== "exited" ||
    !(execution.exitCode > 0) ||
    !["OK", "RuntimeError"].includes(execution.status) ||
    (role === "std" && job.state.graderCode) ||
    job.input?.verification ||
    job.input?.protocol ||
    !aiWrittenProgram(job.state, role)
  )
    return new AiError("AI_ARTIFACT_COMPILE_FAILED", role);
  const source = sha256Of(code);
  job.state.rejectedPrograms ||= {};
  job.state.rejectedPrograms[role] ||= [];
  const hashes = job.state.rejectedPrograms[role];
  if (!hashes.includes(source)) hashes.push(source);
  return new CompilerRejection({
    id,
    admission: true,
    observation: {
      attemptId: id,
      origin: "backend",
      operation: "generate",
      caseOrigin: "program_source",
      kind: "compile_error",
      phase: `compile-${role}`,
      role,
      helperChecked: true,
      fatal: true,
      sourceHashes: { [role]: source },
      execution,
      summary: run.summary,
      artifacts: []
    }
  });
}

export const missingPass =
  "This attempted solution passed no legal small input in at least one applicable subtask. Replace it with a realistic attempt that can pass small inputs in every applicable subtask and still has the assigned defect.";

export function challengeRejection(role: string, candidate: string, code: string, id: string): Rejection {
  return {
    id,
    admission: true,
    observation: {
      attemptId: id,
      origin: "backend",
      operation: "generate",
      caseOrigin: "protected_holdout",
      kind: "invalid_challenge",
      phase: "quality-differential",
      candidate,
      role,
      fatal: true,
      sourceHashes: { [role]: sha256Of(code) },
      summary: missingPass,
      artifacts: []
    }
  };
}

export function rejectedRoles(job: AiJobEntity) {
  const { state } = job;
  if (job.input?.engine !== "graph" || !job.error?.startsWith("AI_ARTIFACT_COMPILE_FAILED")) return [];
  return Object.keys(state.rejectedPrograms || {}).filter(role => {
    if (role === "std" && state.pinnedReference) return false;
    const source = jobProgram(state, role);
    const hash = source ? sha256Of(source) : state.graphLinks?.[`src.${role}`]?.ref.digest;
    return hash && state.rejectedPrograms[role].includes(hash);
  });
}

/** Rotate only the failed authors. Changed source refs invalidate the checks which actually use them. */
export function regenerateRejected(job: AiJobEntity, state: AiJobEntity["state"]) {
  const roles = rejectedRoles(job);
  if (!roles.length) return false;
  state.graphLinks = { ...state.graphLinks };
  state.graphTurnRevisions = { ...state.graphTurnRevisions };
  state.qualityArtifacts = structuredClone(state.qualityArtifacts);
  for (const role of roles) {
    state.graphTurnRevisions[role] = state.graphLinks[`turn.${role}`]?.ref.id ?? job.revision;
    for (const prefix of ["turn", "src", "build"]) delete state.graphLinks[`${prefix}.${role}`];
    if (role === "quality-small-make") delete state.qualityArtifacts.smallMakeCode;
    else if (role === "quality-oracle") delete state.qualityArtifacts.oracleCode;
    else if (role === "quality-alt-0") state.qualityArtifacts.alternatives = [];
    else if (role.startsWith("quality-challenge-"))
      delete state.qualityArtifacts.challenges[Number(role.split("-")[2])];
    else delete state[`${role}Code`];
    if (role === "std") {
      delete state.referenceSource;
      delete state.stdFileIo;
    }
  }
  delete state.compileFailure;
  delete state.qualityValidation;
  delete state.generated;
  return true;
}
