import fs from "fs";
import path from "path";

import {
  aiContractDigest,
  controlPrograms,
  validControlReport,
  validControls,
  type AiExecutionMeasure,
  type ControlReport,
  type ControlRequest,
  type ControlRun
} from "@libreoj/judge-protocol";

import { AiBuilds } from "./aiBuilds";
import { runtimeIdentity } from "./aiCheckpoint";
import { detailsOf } from "./aiFailure";
import type { Request } from "./aiRunner";

interface Sandbox {
  compile(source: string, role: string, directory: string, request: Request, builds: AiBuilds): Promise<string>;
  execute(directory: string, role: string, request: Request, input: Buffer, args: string[]): Promise<Buffer>;
  score(
    directory: string,
    binaries: string,
    request: Request,
    input: Buffer,
    actual: Buffer,
    expected: Buffer,
    observed: (score: number, measure?: AiExecutionMeasure) => void
  ): Promise<void>;
  measured(output: Buffer): AiExecutionMeasure;
}

function metrics(role: string, m: AiExecutionMeasure) {
  if (m?.timing !== "fresh") throw new Error("Missing control measurement");
  return { role, timeMs: m.timeMs, memoryBytes: m.memoryBytes };
}

// Work with one case at a time. A control can be a private input, an invalid
// byte sequence, or a held-out implementation. No text escapes this scope.
export async function runControls(request: Request, root: string, check: () => void, sandbox: Sandbox) {
  const wire = request as unknown as ControlRequest;
  if (!validControls(wire)) throw new Error("Invalid verification controls");
  const startedAt = new Date().toISOString();
  const runtime = await runtimeIdentity();
  const builds = await AiBuilds.create(request, runtime);
  const directory = await fs.promises.mkdtemp(path.join(root, ".controls-"));
  const binaries = path.join(directory, "bin");
  const { controls: plan } = wire;
  const controls: ControlReport = { version: 1, basis: aiContractDigest(plan), rows: [] };
  try {
    await fs.promises.mkdir(binaries, { mode: 0o755 });
    for (const [name, source] of controlPrograms(wire)) {
      check();
      await sandbox.compile(source, name, binaries, request, builds);
    }
    for (const [index, item] of plan.items.entries()) {
      check();
      const input = Buffer.from(item.input, "base64");
      const runs: ControlRun[] = [];
      controls.rows.push({ index, runs });
      if (item.kind !== "checker") {
        try {
          const output = await sandbox.execute(binaries, "validator", request, input, [
            String(item.subtask),
            String(index + 1)
          ]);
          runs.push({ ...metrics("validator", sandbox.measured(output)), verdict: "accept" });
        } catch (error) {
          const d = detailsOf(error);
          const measure = d?.execution;
          // Only a deliberate exit is a negative validation result.
          if (
            d?.kind !== "runtime_error" ||
            measure?.termination !== "exited" ||
            ![1, 2, 3, 8].includes(measure.exitCode)
          )
            throw error;
          runs.push({ ...metrics("validator", measure), verdict: "reject" });
          continue;
        }
        if (item.kind === "validator") continue;
      }
      // A boundary without an authored answer needs three independent runs.
      const reference =
        item.kind === "case" && item.reference ? await sandbox.execute(binaries, "std", request, input, []) : undefined;
      const answer = reference ?? Buffer.from(item.answer, "base64");
      const compare = async (actual: Buffer, program?: AiExecutionMeasure, role = "checker") => {
        check();
        let row: ControlRun;
        await sandbox.score(directory, binaries, request, input, actual, answer, (score, helper) => {
          const m = program || helper;
          row = { ...(m ? metrics(role, m) : { role, timeMs: null, memoryBytes: null }), verdict: "score", score };
        });
        if (!row) throw new Error("Missing control verdict");
        runs.push(row);
        return row;
      };
      const baseline = await compare(item.kind === "checker" ? Buffer.from(item.actual, "base64") : answer);
      if (item.kind === "checker" || baseline.verdict !== "score" || baseline.score !== 100) continue;
      for (const { role, subtasks } of plan.programs) {
        if (!subtasks.includes(item.subtask)) continue;
        let resource: "TLE" | "MLE";
        for (let trial = 0; trial < (resource ? 3 : 1); trial++) {
          check();
          let actual: Buffer;
          try {
            actual =
              role === "std" && reference ? reference : await sandbox.execute(binaries, role, request, input, []);
          } catch (error) {
            const d = detailsOf(error);
            if (
              !d ||
              d.role !== role ||
              d.kind === "infrastructure_error" ||
              (d.verdict !== "TLE" && d.verdict !== "MLE" && d.verdict !== "RE") ||
              (resource && resource !== d.verdict)
            )
              throw error;
            runs.push({ ...metrics(role, d.execution), verdict: d.verdict, trial });
            if (d.verdict !== "RE") resource = d.verdict;
            continue;
          }
          if (resource) throw new Error("Unstable control result");
          await compare(actual, sandbox.measured(actual), role);
        }
      }
    }
    check();
    if (!validControlReport(wire, controls)) throw new Error("Invalid verification result");
    return {
      controls,
      validation: { profiles: aiContractDigest(request.profiles) },
      details: {
        runtime,
        startedAt,
        builds: builds.report,
        work: { freshBuilds: builds.fresh, freshSeeds: 0 },
        reuse: { builds: builds.reused, inputs: 0 }
      }
    };
  } catch {
    check();
    // Suppress compiler diagnostics, process output and any paths.
    throw new Error("Verification controls inconclusive");
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}
