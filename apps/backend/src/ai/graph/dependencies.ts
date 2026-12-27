import { aiContractDigest } from "@libreoj/judge-protocol";

import type { Output, Use } from "./runner";

import { AiError } from "../ai.types";
import type { Dependency } from "../v2/contracts";

export type Links = Record<string, Output>;
export function use(input: Output, purpose: Dependency["purpose"]): Use {
  if (!input?.ref) throw new AiError("OPERATION_DEPENDENCY_CONFLICT");
  return { input, purpose };
}

export function rolePurpose(role: string): Dependency["purpose"] {
  if (role === "make" || role === "quality-small-make") return "generator";
  if (role === "validator" || role === "checker") return role;
  return "source";
}

/** Only the candidate at its original ordinal participates in its own preflight. */
export function prerequisites(links: Links, roles: string[], final: boolean) {
  const parents = roles.flatMap(role => [
    use(links[`src.${role}`], rolePurpose(role)),
    use(links[`build.${role}`], "build")
  ]);
  if (final)
    for (const role of roles.filter(key => key.startsWith("quality-challenge-")))
      parents.push(use(links[`qualified.${role}`], "comparison"));
  return parents;
}

export function buildBasis(builds: Record<string, string>, roles: string[]) {
  return aiContractDigest(roles.map(role => [role, builds[role]]));
}

/** Compiler and role ABI belong to builds. Comparator, samples and cohort belong to checks. */
export function buildIdentity(
  request: {
    replay: { role: string };
    profiles: unknown;
    extraSourceFiles?: unknown;
    taskContract?: unknown;
    buildReceipts?: unknown;
  },
  policy: string
) {
  return aiContractDigest([
    request.replay.role,
    request.profiles,
    request.extraSourceFiles,
    request.taskContract,
    request.buildReceipts,
    policy
  ]);
}
