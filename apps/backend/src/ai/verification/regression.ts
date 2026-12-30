import {
  aiContractDigest,
  aiReplayRequestError,
  parseAiReplayRuns,
  selfEvalProfiles,
  type AiReplayRequest,
  type AiVerificationPolicy
} from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { confirmedAttempt, unproven } from "./evidence";
import type { FinalRequest } from "./engine";

import { aiOperationKey, currentExecution } from "../ai-operation";

type Replay = Parameters<typeof confirmedAttempt>[1] & {
  operation: "replay";
  replay: AiReplayRequest;
  verification: AiVerificationPolicy;
};
type File = { name: string; sha256: string };
export interface Regression {
  request: Replay;
  files: File[];
  result: Parameters<typeof confirmedAttempt>[2];
}

// Match AiExecutionService.replay's logical key. Object URLs, case values
// and bearer handles never enter the plan.
function normalize(request: Replay, files: File[]) {
  const { replay } = request;
  if (
    request.operation !== "replay" ||
    !request.verification ||
    aiReplayRequestError(replay) ||
    replay.repeat !== 3 ||
    files.length !== Object.keys(replay.files).length
  )
    throw unproven();
  const hashes = Object.fromEntries(
    Object.entries(replay.files).map(([key, name]) => {
      const file = files.find(f => f.name === name);
      if (!file || !/^[0-9a-f]{64}$/.test(file.sha256)) throw unproven();
      return [key, file.sha256];
    })
  );
  return {
    ...request,
    verification: { ...request.verification, files: hashes },
    transfers: files.map(({ name, sha256 }) => ({ name, sha256 }))
  };
}

export function regressionKey(request: Replay, files: File[]) {
  return aiOperationKey(request.jobId, normalize(request, files));
}

export async function verifiedRegression(
  db: EntityManager,
  key: string,
  value: Regression,
  final: FinalRequest,
  role: string
) {
  const { request, files, result } = value;
  const { replay } = request;
  const expected = role === "std" ? final.stdCode : role === "make" ? final.makeCode : null;
  const runs = parseAiReplayRuns(result.replay?.runs, 3);
  const checks = currentExecution(result)?.verification?.checks;
  const profiles = aiContractDigest(request.profiles);
  if (
    !expected ||
    replay.role !== role ||
    replay.programs[role] !== expected ||
    request.jobId !== final.jobId ||
    key !== regressionKey(request, files) ||
    !runs ||
    runs.some(r => r.outcome !== "passed") ||
    (profiles !== aiContractDigest(final.profiles) &&
      !(
        role === "make" &&
        replay.check === "compile" &&
        profiles === aiContractDigest(selfEvalProfiles(final.profiles))
      )) ||
    (replay.check !== "compile" &&
      (!checks ||
        checks.some(c => c.origin || c.outcome !== "pass" || c.phase !== "diagnostic") ||
        checks.filter(c => !c.basis && c.role === role).length !== 3)) ||
    (role === "make" && replay.check !== "compile" && (replay.check !== "generate" || !replay.generatorDraw)) ||
    (role === "std" && !["compile", "run", "compare"].includes(replay.check))
  )
    throw unproven();
  const proof = await confirmedAttempt(db, normalize(request, files), result);
  return proof.id;
}
