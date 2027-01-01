/*
 * The execution profiles of an AI run's programs (review Part III, H03/W02): how each role's program is compiled and
 * run. The backend resolves them once, from the problem's judging settings where a program is published with them,
 * and sends them with the run. The AI runner runs each program with its role's profile and nothing else (no other
 * role's binary, no other role's budget), and the judging settings the backend publishes give each published program
 * the same: a checker is never qualified under a larger budget than the one it's judged with.
 */
import { createHash } from "crypto";

export const AI_PROFILE_VERSION = 1;

export const AI_PROFILE_ROLES = [
  // The reference solution, its alternative correct solutions, and the wrong or slow challenge solutions
  "std",
  "alternative",
  "challenge",
  // The brute-force solution of small cases, and the generators of cases (full and small)
  "oracle",
  "generator",
  "validator",
  "checker",
  "interactor",
  "manager"
] as const;
export type AiProfileRole = (typeof AI_PROFILE_ROLES)[number];

// The CPU affinity strategy of a role's runs, as the judge names them; a user program's also chooses its resource mode
export const AI_CPU_CLASSES = ["UserProgram", "Checker", "Interactor"] as const;
export type AiCpuClass = (typeof AI_CPU_CLASSES)[number];

/** C++ compile options, as a problem's judging settings give them. */
export interface AiCompileOptions {
  compiler: string;
  std: string;
  O: string;
  m: string;
}

export const AI_DEFAULT_COMPILE_OPTIONS: Readonly<AiCompileOptions> = Object.freeze({
  compiler: "g++",
  std: "c++17",
  O: "2",
  m: "64"
});

const COMPILERS = ["g++", "clang++"];
const CPP_STANDARDS = [
  "c++03",
  "c++11",
  "c++14",
  "c++17",
  "c++20",
  "c++23",
  "c++26",
  "gnu++03",
  "gnu++11",
  "gnu++14",
  "gnu++17",
  "gnu++20",
  "gnu++23",
  "gnu++26"
];
const OPTIMIZATIONS = ["0", "1", "2", "3", "fast"];
const ARCHITECTURES = ["64", "32"];

// Match the pinned Ubuntu g++ preprocessor at -O2 while keeping unused
// functions visible to the linker. Callers cannot choose additional flags.
const SELF_EVAL_LINK_FLAGS = Object.freeze(["-D__OPTIMIZE__=1", "-U__NO_INLINE__", "-D_FORTIFY_SOURCE=3"] as const);

/** How one role's programs are compiled and run. */
export interface AiRoleProfile {
  language: "cpp";
  compileAndRunOptions: AiCompileOptions;
  // Only standalone GCC generators and validators use -fwhole-program.
  wholeProgram?: true;
  selfEvalLinkFlags?: typeof SELF_EVAL_LINK_FLAGS;
  timeLimitMs: number;
  memoryLimitMiB: number;
  cpu: AiCpuClass;
  // Compiled with the judge's bundled testlib.h, and with the problem's extra source files (e.g. public headers)
  testlib: boolean;
  extraSources: boolean;
  // Reads and writes these files instead of standard input and output (a file-I/O problem's reference solution)
  fileIo?: { inputFilename: string; outputFilename: string };
  // An interactor's shared memory (MiB)
  sharedMemorySize?: number;
  // Where the program and these settings come from: the problem's judging settings, or the AI job (its defaults)
  origin: "problem" | "ai";
}

export interface AiExecutionProfiles {
  version: typeof AI_PROFILE_VERSION;
  roles: Partial<Record<AiProfileRole, AiRoleProfile>>;
  /** One entry per group in publication order. Samples use the problem limits. */
  subtaskLimits?: { timeLimitMs: number; memoryLimitMiB: number }[];
}

/** Link the published helpers without eliminating unused functions. Only
 * optimization differs from the ordinary Self Eval compiler options. */
export function selfEvalProfiles(profiles: AiExecutionProfiles): AiExecutionProfiles {
  const roles = { ...profiles.roles };
  for (const role of ["generator", "validator"] as const) {
    const source = roles[role];
    if (!source) throw new Error("Missing Self Eval helper profile");
    roles[role] = {
      language: "cpp",
      compileAndRunOptions: { ...AI_DEFAULT_COMPILE_OPTIONS, O: "0" },
      selfEvalLinkFlags: SELF_EVAL_LINK_FLAGS,
      timeLimitMs: source.timeLimitMs,
      memoryLimitMiB: source.memoryLimitMiB,
      cpu: "UserProgram",
      testlib: true,
      extraSources: false,
      origin: "ai"
    };
  }
  return { ...profiles, roles };
}

export function needsSelfEvalProbe(request: {
  problemType?: string;
  operation?: string;
  profiles?: AiExecutionProfiles;
}) {
  const roles = request.profiles?.roles;
  return (
    request.problemType === "Traditional" &&
    (request.operation || "generate") === "generate" &&
    !!(roles?.generator?.wholeProgram || roles?.validator?.wholeProgram)
  );
}

export const AI_PROFILE_LIMITS = { timeLimitMs: 60000, memoryLimitMiB: 4096, sharedMemorySize: 1024 } as const;

const FILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isWithin = (value: unknown, maximum: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= maximum;
const hasOnly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every(key => keys.includes(key));

/** Whether `value` is C++ compile options the judge builds with (an architecture it can't build fails later). */
export function isAiCompileOptions(value: unknown): value is AiCompileOptions {
  return (
    isObject(value) &&
    hasOnly(value, ["compiler", "std", "O", "m"]) &&
    COMPILERS.includes(value.compiler as string) &&
    CPP_STANDARDS.includes(value.std as string) &&
    OPTIMIZATIONS.includes(value.O as string) &&
    ARCHITECTURES.includes(value.m as string)
  );
}

function parseRoleProfile(value: unknown): AiRoleProfile | null {
  if (
    !isObject(value) ||
    !hasOnly(value, [
      "language",
      "compileAndRunOptions",
      "wholeProgram",
      "selfEvalLinkFlags",
      "timeLimitMs",
      "memoryLimitMiB",
      "cpu",
      "testlib",
      "extraSources",
      "fileIo",
      "sharedMemorySize",
      "origin"
    ]) ||
    value.language !== "cpp" ||
    !isAiCompileOptions(value.compileAndRunOptions) ||
    (value.wholeProgram !== undefined &&
      (value.wholeProgram !== true ||
        value.compileAndRunOptions.compiler !== "g++" ||
        value.extraSources ||
        value.origin !== "ai" ||
        value.fileIo !== undefined)) ||
    (value.selfEvalLinkFlags !== undefined &&
      (!Array.isArray(value.selfEvalLinkFlags) ||
        value.selfEvalLinkFlags.length !== SELF_EVAL_LINK_FLAGS.length ||
        value.selfEvalLinkFlags.some((flag, i) => flag !== SELF_EVAL_LINK_FLAGS[i]) ||
        value.wholeProgram !== undefined ||
        value.compileAndRunOptions.compiler !== "g++" ||
        value.compileAndRunOptions.O !== "0" ||
        value.extraSources ||
        value.origin !== "ai" ||
        value.fileIo !== undefined)) ||
    !isWithin(value.timeLimitMs, AI_PROFILE_LIMITS.timeLimitMs) ||
    !isWithin(value.memoryLimitMiB, AI_PROFILE_LIMITS.memoryLimitMiB) ||
    !(AI_CPU_CLASSES as readonly unknown[]).includes(value.cpu) ||
    typeof value.testlib !== "boolean" ||
    typeof value.extraSources !== "boolean" ||
    !["problem", "ai"].includes(value.origin as string) ||
    (value.sharedMemorySize !== undefined && !isWithin(value.sharedMemorySize, AI_PROFILE_LIMITS.sharedMemorySize))
  )
    return null;
  let fileIo: AiRoleProfile["fileIo"];
  if (value.fileIo !== undefined) {
    const io = value.fileIo;
    if (
      !isObject(io) ||
      !hasOnly(io, ["inputFilename", "outputFilename"]) ||
      ![io.inputFilename, io.outputFilename].every(name => typeof name === "string" && FILE_NAME.test(name)) ||
      io.inputFilename === io.outputFilename
    )
      return null;
    fileIo = { inputFilename: io.inputFilename as string, outputFilename: io.outputFilename as string };
  }
  const options = value.compileAndRunOptions as AiCompileOptions;
  return {
    language: "cpp",
    compileAndRunOptions: { compiler: options.compiler, std: options.std, O: options.O, m: options.m },
    ...(value.wholeProgram === true && { wholeProgram: true as const }),
    ...(value.selfEvalLinkFlags !== undefined && { selfEvalLinkFlags: SELF_EVAL_LINK_FLAGS }),
    timeLimitMs: value.timeLimitMs as number,
    memoryLimitMiB: value.memoryLimitMiB as number,
    cpu: value.cpu as AiCpuClass,
    testlib: value.testlib as boolean,
    extraSources: value.extraSources as boolean,
    ...(fileIo ? { fileIo } : {}),
    ...(value.sharedMemorySize !== undefined ? { sharedMemorySize: value.sharedMemorySize as number } : {}),
    origin: value.origin as AiRoleProfile["origin"]
  };
}

/** A run's profiles, checked and copied field by field; null if they aren't valid. */
export function parseAiExecutionProfiles(value: unknown): AiExecutionProfiles | null {
  if (
    !isObject(value) ||
    !hasOnly(value, ["version", "roles", "subtaskLimits"]) ||
    value.version !== AI_PROFILE_VERSION
  )
    return null;
  if (!isObject(value.roles) || !hasOnly(value.roles, AI_PROFILE_ROLES)) return null;
  const roles: AiExecutionProfiles["roles"] = {};
  for (const role of AI_PROFILE_ROLES) {
    if (value.roles[role] === undefined) continue;
    const profile = parseRoleProfile(value.roles[role]);
    if (
      !profile ||
      ((profile.wholeProgram || profile.selfEvalLinkFlags) && role !== "generator" && role !== "validator")
    )
      return null;
    roles[role] = profile;
  }
  const profiles: AiExecutionProfiles = { version: AI_PROFILE_VERSION, roles };
  if (value.subtaskLimits !== undefined) {
    if (
      !Array.isArray(value.subtaskLimits) ||
      !value.subtaskLimits.length ||
      value.subtaskLimits.length > 1000 ||
      !roles.std
    )
      return null;
    profiles.subtaskLimits = [];
    for (const entry of value.subtaskLimits) {
      if (
        !isObject(entry) ||
        !hasOnly(entry, ["timeLimitMs", "memoryLimitMiB"]) ||
        !isWithin(entry.timeLimitMs, AI_PROFILE_LIMITS.timeLimitMs) ||
        !isWithin(entry.memoryLimitMiB, AI_PROFILE_LIMITS.memoryLimitMiB)
      )
        return null;
      profiles.subtaskLimits.push({ timeLimitMs: entry.timeLimitMs, memoryLimitMiB: entry.memoryLimitMiB });
    }
  }
  return profiles;
}

// JSON with sorted keys, so that equal profiles have equal digests whatever order their fields were written in
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter(key => value[key] !== undefined)
        .map(key => [key, canonical(value[key])])
    );
  return value;
}

/** SHA-256 of a JSON value with sorted keys: the identity of profiles, or of a scoring policy. */
export function aiContractDigest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
