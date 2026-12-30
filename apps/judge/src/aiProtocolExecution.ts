import fs from "fs";
import path from "path";
import { performance } from "perf_hooks";

import {
  aiContractDigest,
  protocolPrograms,
  protocolHelper,
  validProtocolReport,
  type ProtocolReport,
  type ProtocolRequest,
  type ProtocolStep
} from "@libreoj/judge-protocol";

import { AiBuilds } from "./aiBuilds";
import { runtimeIdentity } from "./aiCheckpoint";
import { Transcript } from "./aiProtocolDialog";
import { ProtocolCompileError } from "./aiProtocolLink";
import { protocolSession, type ProtocolCarry } from "./aiProtocolPipes";
import type { Request } from "./aiRunner";
import { currentCancelScope, withCancelScope } from "./cancelScope";

type Compiler = (
  source: string,
  role: string,
  directory: string,
  request: Request,
  builds: AiBuilds
) => Promise<string>;

/** A development observation cannot satisfy a protected or timed obligation. */
export async function runProtocol(request: ProtocolRequest, root: string, check: () => void, compile: Compiler) {
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const elapsed = () => Math.floor(performance.now() - start);
  const runtime = await runtimeIdentity();
  const plan = request.protocol;
  const builds = await AiBuilds.create(request as Request, runtime);
  const transcript = new Transcript(elapsed);
  const report: ProtocolReport = {
    version: 1,
    phase: "development",
    plan: aiContractDigest(plan),
    pin: plan.pin,
    runs: [],
    transcript: transcript.events,
    truncated: false,
    status: "passed",
    wallMs: 0
  };
  const helper = protocolHelper(request);
  const parent = currentCancelScope();
  const timeout = AbortSignal.timeout(Math.max(1, plan.wallMs - elapsed()));
  const error = () => (timeout.aborted ? new Error("Protocol execution budget exhausted") : parent.error());
  const binaries = await fs.promises.mkdtemp(path.join(root, ".protocol-"));
  try {
    await withCancelScope(
      {
        isCanceled: () => timeout.aborted || !!parent?.isCanceled(),
        error,
        onCancel(fn) {
          const off = parent?.onCancel(fn);
          timeout.addEventListener("abort", fn, { once: true });
          if (timeout.aborted) fn();
          return () => {
            off?.();
            timeout.removeEventListener("abort", fn);
          };
        }
      },
      async () => {
        for (const [role, source] of protocolPrograms(request)) {
          check();
          // eslint-disable-next-line no-await-in-loop -- First failing dependency stops the operation.
          await compile(source, role, binaries, request as Request, builds);
        }
        if (!plan.example) return;
        let prior: ProtocolCarry = {};
        for (const stage of [1, 2] as ProtocolStep[]) {
          check();
          // eslint-disable-next-line no-await-in-loop -- The sender and its manager must terminate first.
          const { run, diagnosis, carry } = await protocolSession(request, binaries, stage, prior, transcript);
          report.runs.push(run);
          if (diagnosis) {
            report.diagnosis = diagnosis;
            if (
              plan.kind === "simulate" &&
              (diagnosis.cause === "deadlock" || (diagnosis.cause === "early_exit" && run.std?.status === "ok"))
            ) {
              // No bytes on a pipe cannot prove buffering. Require the same exchange to
              // succeed with a change to the flushing policy on exactly one endpoint.
              for (const role of ["std", helper] as const) {
                if (diagnosis.cause === "early_exit" && role === helper) break;
                check();
                // eslint-disable-next-line no-await-in-loop -- Each trial starts two fresh sandboxes.
                const trial = await protocolSession(request, binaries, stage, prior, undefined, role);
                report.runs.push(trial.run);
                if (!trial.diagnosis) {
                  report.diagnosis = { cause: "no_flush", role };
                  break;
                }
              }
            }
            break;
          }
          if (stage === plan.example.stages.length || stage === plan.mutation?.stage) break;
          prior = carry;
        }
      }
    );
  } catch (failure) {
    if (!(failure instanceof ProtocolCompileError)) throw failure;
    report.diagnosis = failure.diagnosis;
  } finally {
    await fs.promises.rm(binaries, { recursive: true, force: true });
  }
  check();
  report.truncated = transcript.truncated;
  report.wallMs = elapsed();
  if (timeout.aborted || report.wallMs > plan.wallMs) throw new Error("Protocol execution budget exhausted");
  if (report.diagnosis) report.status = "failed";
  if (!validProtocolReport(request, report)) throw new Error("Invalid protocol report");
  return {
    protocol: report,
    validation: { profiles: aiContractDigest(request.profiles) },
    details: {
      runtime,
      startedAt,
      builds: builds.report,
      work: { freshBuilds: builds.fresh, freshSeeds: 0 },
      reuse: { builds: builds.reused, inputs: 0 }
    }
  };
}
