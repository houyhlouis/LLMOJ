import type { Accounting } from "../observability/accounting";
import type { Ref } from "../v2/contracts";

export type { Ref } from "../v2/contracts";

export type Goal =
  | "import"
  | "metadata"
  | "solve"
  | "verify"
  | "data"
  | "strengthen"
  | "validator"
  | "checker"
  | "tutorial"
  | "complete"
  | "repair";

export type ToolName =
  | "list_files"
  | "read_file"
  | "search_files"
  | "write_file"
  | "apply_patch"
  | "compile"
  | "run_program"
  | "run_samples"
  | "generate_cases"
  | "validate_cases"
  | "differential_test"
  | "stress_test"
  | "inspect_failure"
  | "minimize_failure"
  | "replay_failure"
  | "inspect_coverage"
  | "submit_artifacts"
  | "request_review";

// Each definition comes from the authorized registry. Parsing is pure and may narrow the schema further.
export interface ToolDefinition<K extends ToolName = ToolName, A extends object = Record<string, unknown>> {
  name: K;
  description: string;
  schema: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
  parse(value: Record<string, unknown>): A;
}

export interface Limits {
  toolCalls: number;
  argumentBytes: number;
  resultBytes: number;
  [resource: string]: number;
}

export interface ToolCall<D extends ToolDefinition = ToolDefinition> {
  callId: string;
  operationId: string;
  role: string;
  workspaceHead: string;
  name: D["name"];
  args: ReturnType<D["parse"]>;
  deadline: string;
  limits: Limits;
}

export interface ToolResult {
  callId: string;
  operationId: string;
  status: "ok" | "conflict" | "denied" | "failed" | "cancelled";
  measurements: Record<string, number>;
  changed: Ref[];
  diagnostics: { code: string; text?: string }[];
  evidence: Ref[];
  truncated: boolean;
}

export interface AuthorizedMessage {
  role: "user" | "assistant";
  content: string;
}

export interface Turn {
  version: 1;
  operationId: string;
  generationId: string;
  binding: string;
  model: string;
  goal: Goal;
  role: string;
  proposal?: boolean;
  programBlocks?: true;
  instructions: string;
  messages: AuthorizedMessage[];
  tools: ToolDefinition[];
  results: ToolResult[];
  outputLimit: number;
  reasoningBudget: string;
  retention: { provider: "none" | "background"; continuationMs: number };
  mode: "native" | "action";
  background?: boolean;
  continuation?: Ref;
  // In single-action mode the submitted, public action itself supplies the previous call.
  previousAction?: ToolCall;
  context?: { ceiling: number; reserve: number };
  signal: AbortSignal;
}

export interface TurnResult {
  context?: {
    requestBytes: number;
    schemaBytes: number;
    compacted: number;
    reservedOutput: number;
    reservedTools: number;
  };
  mode?: Turn["mode"];
  retention?: Turn["retention"];
  status: "complete" | "tool" | "incomplete" | "error";
  text?: string;
  calls: ToolCall[];
  usage: Accounting | null;
  timing: { elapsedMs: number; firstTextMs: number | null };
  continuation?: Ref;
  errorCode?: string;
  retryAfterSeconds?: number;
}

export interface ModelOperation {
  version: 1;
  kind: "model";
  id: string;
  jobId: string;
  ownerId: number;
  sessionId: string;
  attempt: number;
  fence: string;
  leaseOwner: string;
  workspaceHead: string;
  deadline: string;
  limits: Limits;
}

export interface TurnIdentity extends ModelOperation {
  generationId: string;
  binding: string;
  role: string;
  inputDigest: string;
  prior?: Ref;
}

export interface SealedContinuation {
  expiresAt: string;
  ciphertext: Buffer;
}

export type TurnStore = import("./turn-store").ModelTurnStore;
