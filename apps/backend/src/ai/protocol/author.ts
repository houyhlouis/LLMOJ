/* eslint-disable no-await-in-loop -- Every generation consumes the preceding tool result. */
import { prompt, type Writer } from "./admission";
import { proposal, protocolOptions, protocolTools, readProbe, toolbox, type Proposal } from "./tools";
import type { ProtocolChecks } from "./operations";
import type { CheckView, ProtocolChoice } from "./schema";

import type { FileService } from "../../file/file.service";
import type { AiConfigurationService } from "../ai-configuration.service";
import { reference } from "../ai-execution-receipts";
import { executeSessionTools, openSession, sessionTurn } from "../ai-model-session";
import { providerBindingHash } from "../ai-responses";
import { AiError } from "../ai.types";
import type { Output } from "../graph/runner";
import { importFiles } from "../verification/authors";
import { check } from "../v2/schema";
import type { Ref } from "../v2/contracts";
import type { Participant } from "../model/author-wave";

export interface Draft {
  proposal: Proposal;
  files: Record<string, Output>;
  session: string;
}
export type Revision = {
  replaceOnly: string;
  diagnosis: CheckView["diagnosis"];
  stage: CheckView["stage"];
  fault: CheckView["fault"];
  source: string;
};

export async function author(
  checks: ProtocolChecks,
  files: FileService,
  configuration: AiConfigurationService,
  name: Writer,
  headers: Record<string, string>,
  round: number,
  revision?: Revision,
  classify?: object[],
  wave?: Participant
): Promise<Draft | null> {
  const { graph, settings } = checks;
  const { job, db, operations, artifacts, workspace, authorize } = graph.runner;
  const signal = wave?.signal ?? graph.runner.signal;
  const task = { ...job.input.task, contract: settings.snapshot.contract };
  const selected = settings.models.find(m => m.name === name);
  if (!selected) throw new AiError("PERMISSION_DENIED");
  const { policy, outputLimit } = selected;
  const { model, policy: live } = await configuration.selectModel(job.ownerId, policy.task, policy.role);
  if (policy.binding !== live.binding) throw new AiError("RESPONSE_PROVIDER_BINDING_CHANGED");
  const beforeGeneration = async () => {
    await authorize();
    if (
      !(await graph.execution.availableCapabilities(job, task.contract, settings.requires)).some(c =>
        settings.requires.every(k => c[k] === 1)
      )
    )
      throw new AiError("AI_CAPABILITY_UNSUPPORTED");
  };
  const s = await openSession(
    {
      db,
      job: Object.assign(Object.create(Object.getPrototypeOf(job)), job, { input: { ...job.input, task } }),
      files,
      operations,
      artifacts,
      workspace,
      execution: graph.execution,
      authorize: async () => {
        await authorize();
      },
      beforeGeneration
    },
    policy,
    providerBindingHash(model),
    model.model,
    name === "alternative" ? 2 : 1
  );
  const helper = settings.snapshot.type === "Interaction" ? "interactor" : "manager";
  const inputs = protocolTools(task.contract.roles.length)
    .filter(t => settings.examples.length > 0 || !["run_samples", "validate_cases"].includes(t.name))
    .filter(t => name !== "alternative" || ["submit_artifacts", "request_review"].includes(t.name));
  return await toolbox.run(
    {
      job: job.id,
      session: s.id,
      tools: inputs,
      async execute(w, action, call, stop) {
        const { kind, args } = readProbe(action);
        const put = async (role: "solution" | "interactor" | "manager", text: string): Promise<Ref> => {
          const value = await artifacts.put(
            w.lease,
            {
              name: `${role}.${call.operationId}`,
              role,
              origin: "model",
              visibility: "development",
              expiresAt: null,
              parents: []
            },
            Buffer.from(text)
          );
          return value.ref;
        };
        const solution = args.solution && (await put("solution", args.solution));
        const simulator = args.simulator && (await put(helper, args.simulator));
        stop.throwIfAborted();
        const [item] = await checks.execute(
          [
            {
              kind,
              solution: solution || undefined,
              simulator: simulator || undefined,
              target: simulator ? "draft" : "none",
              ...("example" in args && { example: args.example }),
              ...("fault" in args && { mutation: { stage: args.stage, fault: args.fault } })
            }
          ],
          call.operationId,
          "stage" in args ? args.stage : undefined
        );
        stop.throwIfAborted();
        const { diagnosis, status, transcript, truncated } = item.view;
        return {
          diagnostics: [
            {
              code: diagnosis?.cause ?? status,
              text: JSON.stringify({
                diagnosis,
                status,
                transcript: transcript.slice(0, 32),
                truncated: truncated || transcript.length > 32
              })
            }
          ]
        };
      }
    },
    async () => {
      for (let turn = 0; turn < task.budget.modelTurns; turn++) {
        signal.throwIfAborted();
        await authorize();
        const generationId = reference(["protocol", s.id, round, turn]);
        const result = await sessionTurn(s, model, {
          generationId,
          wave: turn === 0 ? wave : undefined,
          policy,
          outputLimit,
          signal,
          contextLimit: settings.context,
          proposal: protocolOptions(name, task.goal, selected.files, revision?.replaceOnly),
          instructions: prompt(
            name,
            task.goal as ProtocolChoice["goal"],
            settings,
            task.contract,
            headers,
            revision?.replaceOnly
          ),
          ...(revision && { notice: JSON.stringify(revision) }),
          ...(classify && { notice: JSON.stringify({ classify }) }),
          mode: selected.mode,
          encryptionKey: await configuration.loadKey()
        });
        const [call] = result.calls;
        if (result.calls.length !== 1) throw new AiError("AI_PROPOSAL_REQUIRED");
        const [accepted] = await executeSessionTools(s, signal, generationId);
        if (call.name === "request_review") return null;
        if (call.name !== "submit_artifacts") continue;
        const batch = proposal.parse(call.args);
        check(accepted.status === "ok" && !!accepted.changed[0] && call.workspaceHead === batch.manifest);
        const expected = revision ? [revision.replaceOnly] : selected.files;
        if (batch.files.length !== expected.length || expected.some(k => !batch.files.some(f => f.name === k)))
          throw new AiError("AI_PROPOSAL_REQUIRED");
        return {
          session: s.id,
          proposal: batch,
          files: await importFiles(s, name, call, accepted.changed[0], batch, signal)
        };
      }
      throw new AiError("AI_BUDGET_EXCEEDED");
    }
  );
}
