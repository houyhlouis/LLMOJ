import type { DevelopmentKind } from "@libreoj/judge-protocol";

import { batchProposal, isBatchGoal } from "../verification/batch";
import { AiError } from "../ai.types";
import type { ToolName, ToolDefinition, ToolCall, Goal } from "../model/contracts";
import { sourceTag } from "../model/program-blocks";
import { ref } from "../v2/contracts";
import {
  digest,
  object,
  choice,
  string,
  integer,
  list,
  optional,
  refine,
  nullable,
  type Parsed,
  type Schema
} from "../v2/schema";

const directory = choice("problem", "src", "experiments", "development-cases", "reports");
const sourceRole = choice(
  "solution",
  "oracle",
  "generator",
  "small-generator",
  "validator",
  "checker",
  "alternative",
  "challenge",
  "input"
);
const fileName = refine(
  string(90, /^(src|experiments|development-cases)\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,72}$/),
  s => !s.includes("..")
);
const content = refine(
  string(262144),
  s => !s.includes("\u0000") && Buffer.byteLength(s) <= 262144 && Buffer.from(s).toString() === s
);
const explanation = refine(string(4096), s => !!s.trim());
const complexity = refine(string(512), s => !!s.trim());
const program = refine(content, s => !sourceTag(s));
const small = { oracle: program, "small-generator": program, validator: program };
export const submission = (role: string) =>
  object({
    manifest: digest,
    explanation,
    complexity,
    files: optional<Partial<Record<"solution" | "oracle" | "small-generator" | "validator", string>>>(
      role === "solver"
        ? object({
            solution: program,
            oracle: optional(program),
            "small-generator": optional(program),
            validator: optional(program)
          })
        : object(small)
    )
  });
export type Submission = Parsed<ReturnType<typeof submission>>;
const range = object({ unit: choice("line", "byte"), start: integer(0, 16777216), count: integer(1, 8192) });
const edit = refine(
  object({ start: integer(0, 262144), end: integer(0, 262144), text: optional(content) }),
  e => e.end >= e.start && (e.text !== undefined || e.start < e.end)
);
const edits = refine(list(edit, 32, 1), items =>
  items.every((e, i) => !i || (e.start >= items[i - 1].end && e.start > items[i - 1].start))
);
const profile = choice("cpp17");
const subtask = integer(1, 1000);
const cohort = { subtask, first: integer(1, 1000000), count: integer(1, 1000), seedPolicy: choice("development") };
const experiments = { ...cohort, profile, solution: ref, generator: ref, validator: ref };
const compare = choice("tokens", "lines", "binary");
const witness = {
  evidence: ref,
  solution: ref,
  validator: ref,
  oracle: optional(ref),
  predicate: choice("mismatch", "runtime", "time", "memory"),
  profile
};
const distinctRefs = (max: number, min = 1) =>
  refine(list(ref, max, min), values => new Set(values.map(value => value.id)).size === values.length);
export const reviewRequest = object({
  ambiguity: string(1024),
  alternatives: list(string(512), 4, 1),
  evidence: distinctRefs(8, 0)
});
const argumentsByName = {
  list_files: object({ directory, cursor: optional(integer(0, 255)) }),
  read_file: object({ artifact: ref, range, summary: optional(choice("lines")) }),
  search_files: object({ directory, literal: string(128), cursor: optional(integer(0, 255)) }),
  write_file: object({ role: sourceRole, name: fileName, base: nullable(digest), content }),
  apply_patch: object({ role: sourceRole, name: fileName, base: digest, edits }),
  compile: object({ profile, artifacts: distinctRefs(8) }),
  run_program: object({ build: ref, inputs: distinctRefs(32), args: list(string(64, /^[a-zA-Z0-9._+-]+$/), 8) }),
  run_samples: object({ solution: ref, profile, comparator: compare }),
  generate_cases: object({ ...cohort, count: integer(1, 32), generator: ref, validator: optional(ref), profile }),
  validate_cases: object({ validator: ref, inputs: distinctRefs(64), subtask, profile }),
  differential_test: object({ ...experiments, oracle: ref, comparator: compare }),
  stress_test: object({ ...experiments, family: string(64, /^[a-zA-Z0-9_-]+$/) }),
  inspect_failure: object({ evidence: ref, range }),
  minimize_failure: object({ ...witness, attempts: integer(2, 128) }),
  replay_failure: object({ ...witness, repeat: integer(1, 3) }),
  inspect_coverage: object({ cohort: ref }),
  submit_artifacts: object({ manifest: digest }),
  request_review: reviewRequest
} satisfies Record<ToolName, Schema<object>>;

export type Args = { [K in ToolName]: Parsed<(typeof argumentsByName)[K]> };
export type Action<K extends ToolName = ToolName> = { [P in K]: { name: P; args: Args[P] } }[K];
export type ExecutionAction = Action<DevelopmentKind>;

const descriptions: Record<ToolName, string> = {
  list_files: "List files and revisions in this view. Use the cursor for the next page.",
  read_file:
    "Read a zero-based line or UTF-8 byte range, at most 8192 bytes. For short line previews set summary to lines.",
  search_files: "Search for a literal. Returns line numbers and short excerpts.",
  write_file: "Write a development draft. Use null for a new file, the exact base digest otherwise.",
  apply_patch: "Replace sorted, non-overlapping UTF-8 byte ranges [start,end). Omit text to delete.",
  compile: "Compile a batch with one source per program role. Returns build handles in order.",
  run_program: "Run a build on development input handles.",
  run_samples: "Run public samples. Stop on first failure.",
  generate_cases: "Generate a development cohort from scenario indices. Returns input handles.",
  validate_cases: "Check development inputs in order until the first illegal input.",
  differential_test: "Check legal generated inputs against your own brute force until first failure.",
  stress_test: "Measure development workloads with fresh runs for the requested family.",
  inspect_failure: "Inspect permitted witness data by zero-based line or byte range.",
  minimize_failure: "Try smaller inputs. Revalidate legality and the predicate on each try.",
  replay_failure: "Rerun a witness with the proposed revision and report stability.",
  inspect_coverage: "Inspect a development report for counts and unresolved cases.",
  submit_artifacts: "Propose the current workspace digest for independent verification.",
  request_review: "Record an ambiguity and options for owner review."
};
const programs: Record<string, readonly Args["write_file"]["role"][]> = {
  solver: ["solution", "oracle", "generator", "small-generator", "validator", "input"],
  verifier: ["oracle", "small-generator", "input"],
  oracle: ["oracle", "input"],
  alternative: ["alternative", "input"],
  challenge: ["challenge", "input"],
  validator: ["validator", "input"],
  generator: ["generator", "small-generator", "input"],
  checker: ["checker", "input"],
  repair: ["solution", "generator", "oracle", "validator", "checker", "input"],
  tutorial: [],
  extraction: [],
  metadata: [],
  difficulty: []
};
export function writable(role: string, development = false) {
  if (!Object.prototype.hasOwnProperty.call(programs, role)) throw new AiError("PERMISSION_DENIED");
  if (role === "verifier" && development) return [...programs.verifier, "validator" as const];
  return programs[role];
}
export function independent(role: string) {
  return ["oracle", "alternative", "challenge", "verifier"].includes(role);
}
export function judgeTool(name: ToolName): name is DevelopmentKind {
  return [
    "compile",
    "run_program",
    "run_samples",
    "generate_cases",
    "validate_cases",
    "differential_test",
    "stress_test",
    "minimize_failure",
    "replay_failure"
  ].includes(name);
}
export function allowedTools(role: string, goal: Goal, compound: boolean, development = false) {
  const roles = writable(role, development);
  const names: ToolName[] = ["list_files", "read_file", "search_files", "request_review"];
  if (roles.length && !["import", "metadata", "tutorial"].includes(goal)) {
    names.push("write_file", "apply_patch", "inspect_failure", "inspect_coverage", "submit_artifacts");
    if (compound) {
      names.push("compile", "run_program");
      if (roles.some(r => ["solution", "oracle", "alternative", "challenge"].includes(r))) names.push("run_samples");
      if (roles.includes("generator") || roles.includes("small-generator")) names.push("generate_cases");
      if (roles.includes("validator")) names.push("validate_cases");
      if (roles.includes("solution"))
        names.push("differential_test", "stress_test", "minimize_failure", "replay_failure");
    }
  }
  return names.sort();
}
function authorizedAction(name: ToolName, args: unknown, role: string, development = false, goal?: Goal): Action {
  if (development && name === "submit_artifacts" && isBatchGoal(goal)) return { name, args: batchProposal.parse(args) };
  if (development && name === "submit_artifacts") return { name, args: submission(role).parse(args) };
  const action = { name, args: argumentsByName[name].parse(args) } as Action;
  if (
    (action.name === "write_file" || action.name === "apply_patch") &&
    (!writable(role, development).includes(action.args.role) ||
      (action.args.role === "input") !== action.args.name.startsWith("development-cases/"))
  )
    throw new AiError("PERMISSION_DENIED");
  return action;
}
export function definitions(role: string, goal: Goal, compound: boolean, development = false): ToolDefinition[] {
  return allowedTools(role, goal, compound, development).map(name => {
    const parser =
      development && name === "submit_artifacts"
        ? isBatchGoal(goal)
          ? batchProposal
          : submission(role)
        : argumentsByName[name];
    const schema = parser.spec as ToolDefinition["schema"];
    return {
      name,
      description: descriptions[name],
      schema:
        name === "write_file" || name === "apply_patch"
          ? { ...schema, properties: { ...schema.properties, role: choice(...writable(role, development)).spec } }
          : schema,
      parse: value => authorizedAction(name, value, role, development, goal).args
    };
  });
}
export function parseTool(call: ToolCall, role: string, goal: Goal, compound: boolean, development = false): Action {
  if (call.role !== role || !allowedTools(role, goal, compound, development).includes(call.name))
    throw new AiError("PERMISSION_DENIED");
  return authorizedAction(call.name, call.args, role, development, goal);
}
