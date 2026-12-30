import { createHash } from "crypto";

import { protocolProbe } from "./ai-protocol";
import { aiAbiProbe } from "./ai-abi";
import type { AiRuntimeIdentity } from "./ai-operation";
import { aiContractDigest, type AiExecutionProfiles, type AiProfileRole } from "./ai-profile";
import type { AiTaskContract } from "./ai-task-contract";

export const AI_PROGRAM_ROLE =
  /^(?:make|std|checker|validator|interactor|manager|quality-small-make|quality-oracle|quality-alt-[0-9]{1,2}|quality-challenge-[0-9]{1,2})$/;

export function aiProfileRole(name: string): AiProfileRole {
  if (name === "make" || name === "quality-small-make") return "generator";
  if (name === "quality-oracle") return "oracle";
  if (name.startsWith("quality-alt-")) return "alternative";
  if (name.startsWith("quality-challenge-")) return "challenge";
  if (["std", "validator", "checker", "interactor", "manager"].includes(name)) return name as AiProfileRole;
  throw new Error(`No execution profile role for the program ${name}`);
}

export interface AiBuildPolicy {
  version: 1;
  // Only admission may use a previous binary for a compile replay.
  admission?: true;
  // Original ordinals when a qualification sees a subset in local slots 0..n.
  challenges?: number[];
}

export interface AiBuildInputs {
  protocol?: { pin: string };
  selfEvalProbe?: 1;
  buildReceipts?: AiBuildPolicy;
  profiles?: AiExecutionProfiles;
  extraSourceFiles?: Record<string, string>;
  graderCode?: string;
  taskContract?: AiTaskContract;
}

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

/** Reconstructed independently at collection. No source text travels in a receipt. */
export function aiBuildSubject(
  request: AiBuildInputs,
  name: string,
  source: string,
  runtime: AiRuntimeIdentity,
  protocol: number,
  testlib: string | null
) {
  const profile = request.profiles?.roles[aiProfileRole(name)];
  if (!profile || !AI_PROGRAM_ROLE.test(name)) throw new Error("Invalid program profile");
  const ordinal = name.startsWith("quality-challenge-")
    ? request.buildReceipts?.challenges?.[Number(name.slice("quality-challenge-".length))]
    : undefined;
  const role = ordinal === undefined ? name : `quality-challenge-${ordinal}`;
  const grader = name === "std" && request.graderCode;
  const abi = request.taskContract?.interface;
  return {
    version: 1 as const,
    role,
    source: sha256(source),
    dependencies: {
      ...(request.protocol && { protocolPin: request.protocol.pin }),
      headers: profile.extraSources
        ? Object.fromEntries(Object.entries(request.extraSourceFiles || {}).map(([file, code]) => [file, sha256(code)]))
        : null,
      grader: grader ? sha256(grader) : null,
      abi: abi ? aiContractDigest(abi) : null,
      probe: grader && abi ? sha256(request.protocol ? protocolProbe(request.taskContract!) : aiAbiProbe(abi)) : null,
      testlib: profile.testlib ? testlib : null
    },
    profile,
    runtime,
    protocol
  };
}
export type AiBuildSubject = ReturnType<typeof aiBuildSubject>;

/** One logical build can include separate compiler and linker invocations.
 * Resource use is the sum of CPU times and the largest peak on this attempt. */
export interface AiBuildItem {
  selfEval?: true;
  role: string;
  key: string;
  binary: string | null;
  reused: boolean;
  steps: number;
  timeMs: number;
  memoryBytes: number;
}

export interface AiBuildReport {
  version: 1;
  operationKey: string;
  testlib: string | null;
  items: AiBuildItem[];
}

const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

export function parseAiBuildReport(value: unknown): AiBuildReport | null {
  const report = value as AiBuildReport;
  if (
    report?.version !== 1 ||
    !digest(report.operationKey) ||
    (report.testlib !== null && !digest(report.testlib)) ||
    !Array.isArray(report.items) ||
    !report.items.length ||
    report.items.length > 32
  )
    return null;
  const items: AiBuildItem[] = [];
  for (const item of report.items) {
    if (!item || typeof item.role !== "string" || !AI_PROGRAM_ROLE.test(item.role)) return null;
    const { role, key, binary, reused, steps, timeMs, memoryBytes } = item;
    if (
      (item.selfEval !== undefined && (item.selfEval !== true || !["make", "validator"].includes(role))) ||
      !digest(key) ||
      (binary !== null && !digest(binary)) ||
      typeof reused !== "boolean" ||
      !count(steps) ||
      steps > 4 ||
      !Number.isFinite(timeMs) ||
      timeMs < 0 ||
      timeMs > 86400000 ||
      !count(memoryBytes) ||
      (reused ? !binary || steps || timeMs || memoryBytes : !steps)
    )
      return null;
    items.push({ role, key, binary, reused, steps, timeMs, memoryBytes, ...(item.selfEval && { selfEval: true }) });
  }
  return { version: 1, operationKey: report.operationKey, testlib: report.testlib, items };
}
