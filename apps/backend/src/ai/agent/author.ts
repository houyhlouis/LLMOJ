import { aiContractDigest } from "@libreoj/judge-protocol";

import { type Author, type Answer, type Correction, type Fault, type Proposal, type Source } from "./contract";

import { reference } from "../ai-execution-receipts";
import { executeSessionTools, sessionTurn, type ModelSession, type Step } from "../ai-model-session";
import { AiError, type LlmConfiguration } from "../ai.types";
import { authorWave } from "../model/author-wave";
import type { ToolCall, ToolName, ToolResult } from "../model/contracts";
import type { JobRun } from "../operation/job-lock";
import { scopeOf, sessionOperation } from "../model/session";
import { parseTool, submission, type Submission } from "../tools/registry";
import { ToolWorkspace } from "../tools/workspace";
import type { Ref } from "../v2/contracts";
import { check } from "../v2/schema";

const instructions = {
  solver:
    "Solve in C++17. Give algorithm, proof and complexity. Include solution and if feasible a simple small oracle. Use validator and small-generator for compound tests. No metadata or publication.",
  verifier:
    "Independently derive an exact C++17 oracle. Explain the small domain, reasoning and complexity. Include oracle, small-generator and validator. At least half the deterministic scenarios must have distinct input tokens. Validate the entire input, domain and every constraint. Exit 0 only for legal inputs."
};
export const authorInstructions = (role: Author) =>
  `${
    instructions[role]
  } Prefer one submit_artifacts. List or write files first for handles, reads, patches and experiments. Standard I/O. Generator reads subtask and scenario on stdin and argv, prints one legal case. New files only, omit files for existing drafts. Use src/${
    role === "solver" ? "" : "independent-"
  }<role>.cpp. Submit or request_review alone. Repair via one minimal apply_patch on exact digest with byte offsets. Server rechecks. Never assume success. ownerReading only clarifies ambiguity. Ask owner in public terms without private data.`;
const repairTools: ToolName[] = ["apply_patch", "read_file", "list_files", "search_files", "request_review"];

export function correctionNotice(fault: Fault) {
  const { source, phase, verdict, basis, evidence } = fault;
  const { failure } = evidence.report;
  // Never relay private verification inputs, outputs, names or another role's diagnostics.
  const preview = (value: string) => value?.slice(0, 384);
  return JSON.stringify({
    untrusted: true,
    phase,
    verdict,
    file: source.name,
    role: source.role,
    base: source.ref.digest,
    artifact: source.ref,
    ...(basis === "compile" && { diagnostic: preview(failure.diagnostic) }),
    ...(basis === "sample" && {
      sample: failure.index + 1,
      expected: preview(failure.expected),
      actual: preview(failure.actual)
    }),
    ...(basis === "generated" && { check: "small legal input", corroborated: !!fault.corroborated }),
    truncated:
      evidence.report.truncated || [failure.diagnostic, failure.expected, failure.actual].some(s => s?.length > 384)
  });
}

function fileName(role: string, author: Author) {
  return `src/${author === "solver" ? "" : "independent-"}${role}.cpp`;
}

/** Check the entire batch before even the first read. Writes share a manifest CAS. */
export function validateBatch(calls: ToolCall[], author: Author, goal: "solve" | "verify", fault?: Fault) {
  if (!calls.length) throw new AiError("AI_PROPOSAL_REQUIRED");
  const writes = new Set<string>();
  for (const call of calls) {
    const { name, args } = parseTool(call, author, goal, true, true);
    if (fault && !repairTools.includes(name)) throw new AiError("PERMISSION_DENIED");
    if (["submit_artifacts", "request_review"].includes(name) && calls.length !== 1)
      throw new AiError("INVALID_TOOL_CALL");
    if (name === "submit_artifacts" && args.manifest !== call.workspaceHead) throw new AiError("WORKSPACE_CONFLICT");
    if (name !== "write_file" && name !== "apply_patch") continue;
    if (writes.has(args.name)) throw new AiError("WORKSPACE_CONFLICT");
    writes.add(args.name);
    if (args.role !== "input" && args.name !== fileName(args.role, author)) throw new AiError("PERMISSION_DENIED");
    if (args.role === "input" && args.name.startsWith("development-cases/independent-") !== (author === "verifier"))
      throw new AiError("PERMISSION_DENIED");
    if (name === "write_file" && args.base !== null) throw new AiError("AI_PATCH_REQUIRED");
    if (
      fault &&
      (calls.length !== 1 ||
        author !== fault.source.author ||
        args.base !== fault.source.ref.digest ||
        args.role !== fault.source.role ||
        args.name !== fault.source.name)
    )
      throw new AiError("WORKSPACE_CONFLICT");
  }
}

type Root = { head: string; files: Source[] };
async function importProposal(
  s: ModelSession,
  author: Author,
  proposal: Ref,
  call: ToolCall,
  args: Submission,
  signal: AbortSignal,
  head = call.workspaceHead
): Promise<Proposal> {
  const { task } = s.job.input;
  const plan = {
    version: 1 as const,
    kind: "tool" as const,
    node: `draft.${proposal.id}`,
    jobId: s.job.id,
    sessionId: s.id,
    workspaceHead: head,
    deadline: call.deadline,
    inputs: [proposal],
    requires: [],
    policy: aiContractDigest([task.policy.verifier, proposal, author]),
    limits: task.budget
  };
  const answer = await sessionOperation<Root>(
    s,
    plan,
    signal,
    {},
    async (op, id) => {
      const scope = scopeOf(s);
      const info = await s.artifacts.get(scope, id, op.id);
      check(info.role === "manifest" && info.visibility === "holdout" && info.origin === "system");
      const { bytes } = await s.artifacts.read(scope, info.ref, "verifier");
      const stored = JSON.parse(bytes.toString());
      check(stored.version === 1 && stored.proposal === proposal.id);
      return stored.root;
    },
    async (lease, op, stop) => {
      const w = await ToolWorkspace.load(s, lease);
      if (w.head !== head) throw new AiError("WORKSPACE_CONFLICT");
      if (head !== call.workspaceHead) {
        // Only the other author's private files may have been added since submission.
        const { bytes } = await s.artifacts.read(lease, proposal, "verifier");
        const saved = JSON.parse(bytes.toString());
        if (
          author !== "verifier" ||
          saved.workspaceHead !== call.workspaceHead ||
          saved.view !== aiContractDigest(w.entries)
        )
          throw new AiError("WORKSPACE_CONFLICT");
      }
      const { entries } = await s.workspace.snapshot(lease, "verifier");
      const files: Source[] = w.entries.flatMap(item =>
        ["solution", "oracle", "validator", "small-generator", "generator"].includes(item.role)
          ? [{ author, role: item.role as Source["role"], ref: item.ref, name: item.name }]
          : []
      );
      for (const [key, content] of Object.entries(args.files ?? {})) {
        const role = key as Source["role"];
        const name = fileName(role, author);
        if (!content.trim() || files.some(f => f.role === role) || entries.some(e => e.name === name))
          throw new AiError("WORKSPACE_CONFLICT");
        stop.throwIfAborted();
        // eslint-disable-next-line no-await-in-loop -- Register immutable drafts in proposal order before one CAS.
        const ref = await w.put(role, Buffer.from(content), [], name, "model");
        files.push({ author, name, ref, role });
        entries.push({ name, ref });
      }
      const required = author === "solver" ? ["solution"] : ["oracle", "validator", "small-generator"];
      if (required.some(role => !files.some(f => f.role === role))) throw new AiError("AI_PROPOSAL_REQUIRED");
      const workspace = args.files ? await s.workspace.prepare(lease, w.head, entries) : undefined;
      const root = { head: workspace?.digest ?? w.head, files };
      const { ref } = await s.artifacts.put(
        lease,
        {
          name: op.node,
          role: "manifest",
          origin: "system",
          visibility: "holdout",
          expiresAt: null,
          parents: [proposal, ...files.map(f => f.ref)]
        },
        Buffer.from(JSON.stringify({ version: 1, proposal: proposal.id, root }))
      );
      await s.authorize();
      stop.throwIfAborted();
      await s.operations.complete(lease, { output: ref, workspace });
      return root;
    }
  );
  return { ...answer, proposal, explanation: args.explanation, complexity: args.complexity };
}

export interface SessionOptions {
  session: ModelSession;
  model: LlmConfiguration;
  step: Omit<Step, "generationId">;
}
class Review {
  constructor(readonly review: Ref) {}
}

// Both first turns read the same public workspace. The verifier can list
// files to continue with the full tool set after the solver's import.
export const initialVerifierTools: ToolName[] = ["submit_artifacts", "request_review", "list_files", "search_files"];

export class Authors {
  private readonly first = new Map<Author, { calls: ToolCall[]; generation: string; results?: ToolResult[] }>();
  private solverHead: string;
  private review: Review;
  readonly turns: { author: Author; calls: number; generation: string }[] = [];
  private readonly seen = new Set<string>();
  constructor(
    private readonly session: (author: Author) => Promise<SessionOptions>,
    private readonly progress: (step: string) => Promise<void>
  ) {}

  async startPair(run: JobRun, signal: AbortSignal) {
    const roles: Author[] = ["solver", "verifier"];
    try {
      const pair = await authorWave(run, signal, roles, async (role, wave) => {
        const { session: s, model, step } = await this.session(role);
        const generation = reference(["turn", s.id, roles.indexOf(role) + 1]);
        const phase = role === "solver" ? "solution" : "oracle";
        await this.progress(`${phase}.wait-model`);
        const { calls } = await sessionTurn(s, model, {
          ...step,
          wave,
          signal: wave.signal,
          generationId: generation,
          proposal: { firstDraft: true, programBlocks: true },
          instructions: authorInstructions(role),
          ...(role === "verifier" && { allowed: initialVerifierTools })
        });
        wave.signal.throwIfAborted();
        validateBatch(calls, role, "solve");
        await this.progress(`${phase}.tools`);
        // Submit the blind proposal before any writer can change the shared head.
        const refusal = calls[0].name === "request_review";
        const results =
          role === "verifier" || refusal ? await executeSessionTools(s, wave.signal, generation) : undefined;
        if (refusal) {
          check(results[0]?.status === "ok" && !!results[0].changed[0]);
          throw new Review(results[0].changed[0]);
        }
        return { calls, generation, results };
      });
      roles.forEach((role, index) => this.first.set(role, pair[index]));
    } catch (error) {
      if (!(error instanceof Review)) throw error;
      this.review = error;
    }
  }

  async run(role: Author): Promise<Answer>;
  async run(role: Author, fault: Fault): Promise<Correction>;
  async run(role: Author, fault?: Fault): Promise<Correction | Answer> {
    if (this.review) return this.review;
    const { session, model, step } = await this.session(role);
    const s = fault ? { ...session, correction: { name: fault.source.name, ref: fault.source.ref } } : session;
    const { task } = s.job.input;
    if (!(task.goal === "solve" || task.goal === "verify")) throw new AiError("INVALID_AI_CONTRACT");
    const { signal } = step;
    const phase = fault ? "repair" : role === "solver" ? "solution" : "oracle";
    let pending = this.first.get(role);
    this.first.delete(role);
    while (pending || this.turns.length + this.first.size < task.budget.modelTurns) {
      signal.throwIfAborted();
      const draft = pending;
      pending = undefined;
      const generation = draft?.generation ?? reference(["turn", s.id, this.turns.length + this.first.size + 1]);
      let calls = draft?.calls;
      if (!draft) {
        // eslint-disable-next-line no-await-in-loop -- A turn may require the prior batch's committed results.
        await this.progress(`${phase}.wait-model`);
        // eslint-disable-next-line no-await-in-loop -- The generation identity never changes on recovery.
        const result = await sessionTurn(s, model, {
          ...step,
          generationId: generation,
          proposal: { firstDraft: !fault && !this.turns.some(v => v.author === role) },
          instructions: authorInstructions(role),
          ...(fault && { allowed: repairTools, notice: correctionNotice(fault) })
        });
        signal.throwIfAborted();
        calls = result.calls;
        validateBatch(calls, role, task.goal, fault);
        // eslint-disable-next-line no-await-in-loop -- Publish the wait state before applying the generation.
        await this.progress(`${phase}.tools`);
      }
      this.turns.push({ author: role, calls: calls.length, generation });
      const key = aiContractDigest([s.id, s.correction?.ref, calls.map(c => [c.name, c.args, c.workspaceHead])]);
      if (this.seen.has(key)) throw new AiError("AI_NO_PROGRESS");
      this.seen.add(key);
      // eslint-disable-next-line no-await-in-loop -- Run the immutable batch exactly once before asking for more work.
      const results = draft?.results ?? (await executeSessionTools(s, signal, generation));
      signal.throwIfAborted();
      if (results.length !== calls.length || results.some(r => r.status === "denied" || r.status === "cancelled"))
        throw new AiError("PERMISSION_DENIED");
      if (results.some(r => r.status === "conflict")) throw new AiError("WORKSPACE_CONFLICT");
      const [call] = calls;
      if (call.name === "request_review") return { review: results[0].changed[0] };
      if (call.name === "submit_artifacts") {
        // eslint-disable-next-line no-await-in-loop -- The loop ends when the complete proposal is durable.
        const proposal = await importProposal(
          s,
          role,
          results[0].changed[0],
          call,
          submission(role).parse(call.args),
          signal,
          draft && role === "verifier" ? this.solverHead : undefined
        );
        if (role === "solver") this.solverHead = proposal.head;
        return proposal;
      }
      if (fault && call.name === "apply_patch") {
        const head = results[0].diagnostics.find(d => d.code === "DRAFT_HEAD")?.text;
        check(!!head && !!results[0].changed[0]);
        return { head, file: { ...fault.source, ref: results[0].changed[0] } };
      }
    }
    throw new AiError("AI_BUDGET_EXCEEDED");
  }
}
