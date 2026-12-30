import { AsyncLocalStorage } from "async_hooks";

import { protocolFaults, type AiTaskContract } from "@libreoj/judge-protocol";

import { code, type ProtocolChoice } from "./schema";

import { generatorInstructions } from "../verification/prompt";
import type { ProposalOptions } from "../model/proposal";
import type { ToolCall, ToolDefinition } from "../model/contracts";
import type { Outcome, ToolWorkspace } from "../tools/workspace";
import { reviewRequest, type Action } from "../tools/registry";
import { AiError } from "../ai.types";
import {
  choice,
  digest,
  integer,
  list,
  object,
  optional,
  positive,
  refine,
  string,
  type Parsed,
  type Schema
} from "../v2/schema";

const item = object({ name: choice("std", "make", "validator", "interactor", "manager"), code });
export const proposal = object({
  manifest: digest,
  explanation: string(4096),
  complexity: string(512),
  files: list(item, 4),
  labels: optional(
    list(object({ id: digest, accepted: choice("yes", "no", "uncertain"), reason: string(1000) }), 2000)
  ),
  subtasks: optional(list(object({ id: positive, points: integer(1, 100), constraints: string(4000) }), 1000, 1)),
  inputFormat: optional(string(4000)),
  controls: optional(
    list(
      object({
        subtask: positive,
        input: string(65536),
        illegal: string(65536),
        reason: string(1000),
        whitespace: choice("strict", "tokens")
      }),
      1000,
      1
    )
  )
});
export type Proposal = Parsed<typeof proposal>;
const message = { example: integer(1, 100), stage: choice(1, 2) };
const programs = { solution: optional(code), simulator: optional(code) };
const link = refine(object(programs), a => !!(a.solution || a.simulator));
const simulate = object({ ...message, solution: code, simulator: code });
const malformed = refine(
  object({ ...message, simulator: code, solution: optional(code), fault: choice(...protocolFaults) }),
  a => !!a.solution === (a.stage === 2)
);
export type Probe =
  | { kind: "link"; args: Parsed<typeof link> }
  | { kind: "simulate"; args: Parsed<typeof simulate> }
  | { kind: "malformed"; args: Parsed<typeof malformed> };
interface Scope {
  job: string;
  session: string;
  tools: ToolDefinition[];
  execute(w: ToolWorkspace, action: Action, call: ToolCall, signal: AbortSignal): Promise<Outcome>;
}
export const toolbox = new AsyncLocalStorage<Scope>();
export function scopedTools(job: string, session: string) {
  const active = toolbox.getStore();
  if (!active || active.job !== job || active.session !== session) throw new AiError("PERMISSION_DENIED");
  return active;
}
export function protocolTools(roles: number): ToolDefinition[] {
  const tool = (
    name: ToolDefinition["name"],
    description: string,
    parser: Schema<Record<string, unknown>>
  ): ToolDefinition => ({
    name,
    description,
    schema: {
      ...parser.spec,
      ...(roles === 1 &&
        parser.spec.properties.stage && { properties: { ...parser.spec.properties, stage: choice(1).spec } }),
      required: parser.spec.required ?? []
    } as ToolDefinition["schema"],
    parse(value) {
      const args = parser.parse(value);
      if (args.stage === 2 && roles !== 2) throw new AiError("INVALID_TOOL_CALL");
      return args;
    }
  });
  return [
    tool("compile", "Link your C++ solution or simulator against the inspected headers, grader and callbacks.", link),
    tool(
      "run_samples",
      "Try your solution with your development simulator. Choose one example and one role for the transcript.",
      simulate
    ),
    tool(
      "validate_cases",
      "Test your simulator against a malformed peer. Stage two requires your own first-stage solution.",
      malformed
    ),
    tool("submit_artifacts", "Submit exactly the requested C++ programs for verification.", proposal),
    tool("request_review", "Report ambiguity for owner review.", reviewRequest)
  ];
}
export function parseProtocolTool(job: string, session: string, role: string, call: ToolCall) {
  const def = scopedTools(job, session).tools.find(t => t.name === call.name);
  if (!def || call.role !== role) throw new AiError("INVALID_TOOL_CALL");
  return { name: def.name, args: def.parse(call.args) } as Action;
}
export function readProbe(action: Action): Probe {
  if (action.name === "compile") return { kind: "link", args: link.parse(action.args) };
  if (action.name === "run_samples") return { kind: "simulate", args: simulate.parse(action.args) };
  if (action.name === "validate_cases") return { kind: "malformed", args: malformed.parse(action.args) };
  throw new AiError("INVALID_TOOL_CALL");
}

export function protocolOptions(name: string, goal: string, files: string[], only?: string): ProposalOptions {
  const expected = only ? [only] : files;
  const fields = only
    ? []
    : name === "alternative"
      ? ["labels"]
      : goal === "data"
        ? name === "solution"
          ? ["inputFormat", "subtasks"]
          : ["controls"]
        : [];
  return {
    files: expected,
    fields: ["explanation", "complexity", ...(expected.length ? ["files"] : []), ...fields],
    required: [...(expected.length ? ["files"] : [])],
    check: value => {
      const submitted = value.files as { name: string }[];
      if (submitted.length !== expected.length || expected.some(filename => !submitted.some(f => f.name === filename)))
        throw new AiError("AI_PROPOSAL_REQUIRED");
    }
  };
}
export function protocolPrompt(
  goal: ProtocolChoice["goal"],
  contract: AiTaskContract,
  files: string[],
  count: number,
  blind: boolean,
  headers: Record<string, string>,
  subtasks: number,
  only?: string
) {
  const manager = contract.mode === "sequential_communication";
  return [
    `Protocol goal ${goal}. ${
      blind
        ? "Independently implement a second simulator from the public contract. Derive your own state and acceptance rules."
        : "Develop programs for the public protocol."
    }`,
    `Use submit_artifacts. Required names: ${files.join(", ")}. On a correction return only replaceOnly.`,
    `Use C++17. Tools operate only on your own inline drafts and numbered examples 1 through ${
      count
    }. No private files, hidden data or shared state. Flush each message. A missing verdict or crash is a helper failure.`,
    "Helper: argv[1] is the simulator input file, argv[2] is /dev/null. Communicate via stdio. Require exact legal framing, bounds and EOF. Write ok to stderr and exit 0 for success, wrong answer to stderr and exit 1 for bad messages including malformed, truncated or silent peers. Ignore SIGPIPE and reject broken pipes. Invalid state is FAIL and exit 3.",
    manager
      ? "Fresh contestant per phase. Manager argv[3] is the private state file, argv[4] is phase 1 or 2. Forward only the allowed message. Do not share other files or globals."
      : "One stdio contestant session.",
    contract.interface.functions.length
      ? `The grader owns main and grader callbacks. Implement only contestant definitions, matching these public headers: ${JSON.stringify(
          headers
        )}`
      : "The contestant supplies main.",
    goal === "data" && !blind && !only
      ? `Provide inputFormat for full simulator state and subtasks [{id,points,constraints}] numbered from one, summing to 100. Keep the original ${
          subtasks || "declared"
        } subtasks. Generator contract: ${
          generatorInstructions
        } Scenario 1 minimum, 2 maximum. Validator reads the complete input and subtask argument and rejects illegal states including trailing tokens with exit 1.`
      : "",
    only === "make" ? generatorInstructions : "",
    goal === "data" && blind && !only
      ? "Also supply controls per subtask with subtask, a legal boundary input, an illegal state in illegal, reason and whitespace tokens or strict."
      : ""
  ]
    .filter(Boolean)
    .join("\n");
}
