import { aiContractDigest } from "@libreoj/judge-protocol";

import { batchProposal, type BatchProposal } from "./batch";
import { admittedRequirements, type GoalSettings, type Selected } from "./goals-plan";
import type { Origin } from "./authorship";

import { authorPrompt, proposalOptions, validateFiles, writer, type Part } from "./prompt";

import type { AiConfigurationService } from "../ai-configuration.service";
import { reference } from "../ai-execution-receipts";
import {
  executeSessionTools,
  openSession,
  sessionTurn,
  type ModelSession,
  type ModelServices
} from "../ai-model-session";
import { currentAiRuntime } from "../ai-runtime";
import { providerBindingHash } from "../ai-responses";
import { AiError } from "../ai.types";
import { sourceRole } from "../graph/state";
import type { Output } from "../graph/runner";
import type { Participant } from "../model/author-wave";
import { scopeOf, sessionOperation } from "../model/session";
import type { ToolCall } from "../model/contracts";
import type { Ref } from "../v2/contracts";
import { check } from "../v2/schema";

export interface Draft {
  proposal: BatchProposal;
  files: Record<string, Output>;
  session: string;
  reads?: Record<string, Origin["reads"]>;
  retained?: Record<string, { jobId: string; artifactId: string; session: string }>;
}
export { validateFiles } from "./prompt";

export const proposalId = (session: string, round: number, file?: string, ...suffix: string[]) =>
  reference(["proposal", session, round, file, ...suffix]);

// Keep the programs out of the shared workspace until the verifier seals it.
export async function importFiles(
  s: ModelSession,
  name: Selected["name"],
  call: ToolCall,
  proposal: Ref,
  batch: { files: { name: string; code: string }[] },
  signal: AbortSignal
) {
  const { task } = s.job.input;
  const plan = {
    version: 1 as const,
    kind: "tool" as const,
    node: `proposal.${proposal.id}`,
    jobId: s.job.id,
    sessionId: s.id,
    workspaceHead: call.workspaceHead,
    deadline: call.deadline,
    inputs: [proposal],
    requires: [],
    policy: aiContractDigest([task.policy.verifier, name, proposal]),
    limits: task.budget
  };
  return await sessionOperation<Record<string, Output>>(
    s,
    plan,
    signal,
    {},
    async (op, id) => {
      const info = await s.artifacts.get(scopeOf(s), id, op.id);
      const { bytes } = await s.artifacts.read(scopeOf(s), info.ref, "verifier");
      const saved = JSON.parse(bytes.toString());
      check(info.role === "manifest" && info.visibility === "holdout" && saved.proposal === proposal.id);
      return saved.files;
    },
    async (lease, op, stop) => {
      const files: Record<string, Output> = {};
      for (const file of batch.files) {
        stop.throwIfAborted();
        // eslint-disable-next-line no-await-in-loop -- Register a bounded set in proposal order under one lease.
        const saved = await s.artifacts.put(
          lease,
          {
            name: `${file.name}.cpp`,
            role: sourceRole(file.name),
            origin: "model",
            visibility: name === "alternative" || name === "oracle" ? "independent" : "development",
            expiresAt: null,
            parents: []
          },
          Buffer.from(file.code)
        );
        files[file.name] = { ref: saved.ref };
      }
      const { ref } = await s.artifacts.put(
        lease,
        {
          name: op.node,
          role: "manifest",
          origin: "system",
          visibility: "holdout",
          expiresAt: null,
          parents: [proposal, ...Object.values(files).map(f => f.ref)]
        },
        Buffer.from(JSON.stringify({ proposal: proposal.id, files }))
      );
      await s.authorize();
      stop.throwIfAborted();
      await s.operations.complete(lease, { output: ref });
      return files;
    }
  );
}
export function origin(author: Origin["author"], draft: Draft, key: string): Origin {
  const { session, proposal, files } = draft;
  const prior = draft.retained?.[key];
  return {
    author,
    source: files[key].ref.digest,
    artifactId: files[key].ref.id,
    session: prior?.session ?? session,
    ...(prior && { retained: { jobId: prior.jobId, artifactId: prior.artifactId } }),
    algorithm: proposal.algorithm,
    invariants: proposal.invariants,
    reads: draft.reads?.[key] || []
  };
}
export class GoalAuthors {
  constructor(
    private readonly services: ModelServices,
    private readonly configuration: AiConfigurationService,
    private readonly settings: GoalSettings,
    private readonly signal: AbortSignal
  ) {}
  async request(
    part: Part,
    round = 0,
    repair?: { file: string; notice: object; old?: string; generationId?: string },
    classify?: object[],
    wave?: Participant
  ): Promise<Draft> {
    const { services, configuration, settings } = this;
    const name = writer(part);
    const active = currentAiRuntime()?.signal;
    const signal = wave?.signal ?? (active ? AbortSignal.any([active, this.signal]) : this.signal);
    signal.throwIfAborted();
    const { job } = services;
    const selected = settings.models.find(m => m.name === name);
    if (!selected) throw new AiError("PERMISSION_DENIED");
    const { policy, outputLimit } = selected;
    const { model, policy: live } = await configuration.selectModel(job.ownerId, policy.task, policy.role);
    if (policy.binding !== live.binding) throw new AiError("RESPONSE_PROVIDER_BINDING_CHANGED");
    const session = await openSession(
      {
        ...services,
        ...(settings.split && { proposalOnly: true as const }),
        beforeGeneration: async () => {
          const need = admittedRequirements(job.input);
          if (
            !(await services.execution.availableCapabilities(job, job.input.task.contract, need)).some(c =>
              need.every(k => c[k] === 1)
            )
          )
            throw new AiError("AI_CAPABILITY_UNSUPPORTED");
        }
      },
      policy,
      providerBindingHash(model),
      model.model,
      name === "alternative" ? 2 : 1
    );
    const labels = !!classify && !!settings.parallel;
    const generationId = proposalId(
      session.id,
      round,
      repair?.file,
      ...(labels ? ["labels"] : part !== name ? [part] : [])
    );
    if (repair?.generationId !== undefined && repair.generationId !== generationId)
      throw new AiError("TURN_IDENTITY_CONFLICT");
    const step = {
      generationId,
      policy,
      wave,
      outputLimit,
      signal,
      contextLimit: settings.context,
      allowed: ["submit_artifacts", "request_review"] as const,
      instructions: authorPrompt(part, settings, repair?.file, labels),
      proposal: proposalOptions(part, settings, repair?.file, labels),
      ...(classify && { notice: JSON.stringify({ classify }) }),
      ...(repair && {
        notice: JSON.stringify({ replaceOnly: repair.file, obligations: repair.notice, previousSource: repair.old })
      })
    };
    const result = await sessionTurn(session, model, {
      ...step,
      allowed: [...step.allowed],
      mode: selected.mode,
      encryptionKey: await configuration.loadKey()
    });
    const [call] = result.calls;
    if (result.calls.length !== 1 || !["submit_artifacts", "request_review"].includes(call.name))
      throw new AiError("AI_PROPOSAL_REQUIRED");
    const [accepted] = await executeSessionTools(session, signal, generationId);
    if (call.name === "request_review") throw new AiError("AI_REVIEW_REQUIRED");
    const proposal = batchProposal.parse(call.args);
    check(accepted?.status === "ok" && !!accepted.changed[0] && call.workspaceHead === proposal.manifest);
    validateFiles(proposal, part, settings, repair?.file, labels);
    const files = labels ? {} : await importFiles(session, name, call, accepted.changed[0], proposal, signal);
    return { session: session.id, proposal, files };
  }
}
