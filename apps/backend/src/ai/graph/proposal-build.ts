import { aiContractDigest, parseAiReplayRuns } from "@libreoj/judge-protocol";

import { judgeNode } from "./judges";
import type { GraphRun } from "./engine";
import { replayOperation } from "./execution-port";
import { hashBytes } from "./state";
import type { Output } from "./runner";
import { drain } from "./programs";

import { workflowState } from "../ai-workflow-state";
import { buildPolicy } from "../ai-execution-receipts";
import type { AiJobEntity } from "../ai.entity";
import { aiRunProfiles } from "../ai-run-profiles";
import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import { AiError } from "../ai.types";
import type { ProblemType } from "../../problem/problem.entity";

export function compileRequest(
  job: AiJobEntity,
  type: ProblemType,
  role: string,
  source: string,
  run: ReturnType<typeof aiRunProfiles>,
  admission: ReturnType<typeof buildPolicy>,
  pin?: string
) {
  const profiles = aiContractDigest(run.profiles);
  const grader = role === "std" && !!job.state.graderCode;
  return {
    operation: "replay",
    ...admission,
    ...(job.input?.features?.dependencyReceipts === 1
      ? { buildDependencies: aiContractDigest({ role, source, profiles, pin }) }
      : {}),
    jobId: job.id,
    problemType: type,
    taskContract: workflowState(job.state).contract?.value,
    extraSourceFiles: job.state.protocolExtraSourceFiles || {},
    ...(grader ? { graderCode: job.state.graderCode } : {}),
    stdFileIo: job.state.stdFileIo || null,
    ...run,
    cases: [],
    replay: { check: "compile", role, files: {}, repeat: 1, programs: { [role]: source } }
  };
}

// Start only builds whose entire input is known. The normal graph admission
// still checks the result and receipt against the final profile and source.
export async function buildDraft(
  graph: GraphRun,
  snapshot: AiProblemSnapshot,
  draft: { proposal: { files: { name: string; code: string }[] }; files: Record<string, Output> },
  plan: Parameters<typeof aiRunProfiles>[2],
  stop: AbortSignal,
  rejected?: (file: string) => Promise<void>
) {
  const { runner } = graph;
  const { job } = runner;
  const controls = !job.input.candidatePreview;
  if (job.state.workflow?.contract?.status !== "verified") return;
  const admission = buildPolicy(job, { admission: true });
  if (!admission.buildReceipts) return;
  const run = aiRunProfiles(snapshot.type, snapshot.judgeInfo, plan, null, job.state.wholeProgram === 1);
  await runner.syncWorkspace();
  stop.throwIfAborted();
  await drain(
    draft.proposal.files.map(async ({ name, code }) => {
      if (job.input.protocol && name !== "validator" && name !== "make") return;
      // A standalone helper has no generator operation. Its agreement
      // request runs the small oracle as the first alternative.
      if (controls && name === "quality-small-make") return;
      const role = controls && name === "quality-oracle" ? "quality-alt-0" : name;
      const source = draft.files[name];
      if (!source || hashBytes(code) !== source.ref.digest) throw new AiError("ARTIFACT_DIGEST_MISMATCH");
      graph.links[`src.${role}`] = source;
      const request = compileRequest(job, snapshot.type, role, code, run, admission);
      if (controls) delete request.taskContract;
      const result = await judgeNode(request, () => {
        stop.throwIfAborted();
        return replayOperation(graph.execution, runner.db, job, request, []);
      });
      if (rejected && result.buildReceiptId) {
        const replay = parseAiReplayRuns(result.replay?.runs, 1, request)?.[0];
        const measure = replay?.execution;
        if (
          replay?.outcome === "failed" &&
          replay.kind === "compile_error" &&
          measure?.termination === "exited" &&
          measure.exitCode > 0 &&
          ["OK", "RuntimeError"].includes(measure.status)
        ) {
          stop.throwIfAborted();
          await rejected(name);
        }
      }
    })
  );
}
