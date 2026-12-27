import { AsyncLocalStorage } from "async_hooks";
import crypto from "crypto";
import fs from "fs";

import {
  AI_CHECK_LIMIT,
  aiContractDigest,
  checkSubject,
  permitsReuse,
  type AiBuildReport,
  type AiCheck,
  type AiCheckBasis,
  type AiExecutionMeasure,
  type AiRuntimeIdentity,
  type AiVerificationReport
} from "@libreoj/judge-protocol";

import { inParallelGroup, isolatedRetry } from "./aiBatch";
import { AiPreparation, preparations } from "./aiPreparation";
import { detailsOf } from "./aiFailure";
import type { QualityData } from "./aiQuality";
import type { AiReceipts } from "./aiReceipts";
import type { Request } from "./aiRunner";

// Different inputs can run the same executable in one wave. Attach resource
// observations to the exact invocation before its sibling can finish.
const observing = new AsyncLocalStorage<AiCheck>();
export function recordMeasure(measure: AiExecutionMeasure) {
  const item = observing.getStore();
  if (item) {
    item.timeMs = measure.timeMs;
    item.memoryBytes = measure.memoryBytes;
  }
}

export async function inputIdentity(data: QualityData) {
  const hash = crypto.createHash("sha256");
  let size = 0;
  if (Buffer.isBuffer(data)) {
    hash.update(data);
    size = data.length;
  } else {
    for await (const chunk of fs.createReadStream(data.path)) {
      hash.update(chunk);
      size += chunk.length;
    }
  }
  return { input: hash.digest("hex"), size };
}

/** A check is a completed observation or a use of one. Neither a hit nor an
 * interrupted invocation can provide a resource measurement. */
export class AiChecks {
  readonly report: AiVerificationReport = { version: 1, checks: [] };
  readonly attempt: string;
  phase: AiCheck["phase"] = "sample";
  private readonly confirmed: Set<string>;

  constructor(
    private readonly request: Request,
    private readonly builds: AiBuildReport,
    private readonly runtime: AiRuntimeIdentity,
    private readonly cache: AiReceipts,
    attempt: string
  ) {
    const preparation = new AiPreparation();
    preparations.set(request, preparation);
    this.report.preparation = preparation.counts;
    this.attempt = attempt || crypto.randomUUID();
    this.confirmed = new Set([this.attempt, ...(request.confirmedAttempts || [])]);
  }

  private role(name: string) {
    const ordinal = /^quality-challenge-(\d+)$/.exec(name);
    const original = ordinal && this.request.buildReceipts.challenges?.[Number(ordinal[1])];
    return original == null ? name : `quality-challenge-${original}`;
  }

  async run(
    name: string,
    input: QualityData,
    args: string[],
    work: () => Promise<Buffer>,
    file?: string,
    draw?: AiCheck["draw"]
  ) {
    const item: AiCheck = {
      phase: this.phase,
      ...(draw && { draw }),
      role: this.role(name),
      ...(await inputIdentity(input)),
      args,
      outcome: "unknown"
    };
    return await this.observe(item, name, work, file);
  }

  async compare(
    name: string,
    input: QualityData,
    actual: QualityData,
    expected: QualityData,
    basis: AiCheckBasis,
    work: (inProcess: () => void) => Promise<void>
  ) {
    const item: AiCheck = {
      phase: this.phase,
      role: this.role(name),
      ...(await inputIdentity(input)),
      args: this.request.checkerCode
        ? [input, actual, expected].map(
            (data, i) => `${Buffer.isBuffer(data) ? "working" : "source"}/${["input", "actual", "expected"][i]}`
          )
        : [],
      basis,
      output: (await inputIdentity(actual)).input,
      expected: (await inputIdentity(expected)).input,
      outcome: "unknown"
    };
    await this.observe(item, "checker", async () => {
      await work(() => {
        item.inProcess = true;
      });
      return Buffer.alloc(0);
    });
  }

  private async observe(item: AiCheck, name: string, work: () => Promise<Buffer>, file?: string) {
    const ordinal = this.report.checks.length;
    if (ordinal >= AI_CHECK_LIMIT) throw new Error("Verification limit exceeded");
    const subject = checkSubject(this.request, new Map(this.builds.items.map(build => [build.role, build])), item);
    const key = aiContractDigest(subject);
    const runKind = name === "validator" ? "legality" : "execution";
    // Reserve in submission order before any cache or sandbox work can finish.
    this.report.checks.push(item);
    try {
      const result = await this.cache.run(
        {
          kind: item.basis ? "comparison" : runKind,
          build: key,
          input: item.input,
          arguments: item.args,
          profile: null,
          runtime: this.runtime,
          policy: "verified-v1"
        },
        isolatedRetry() || !permitsReuse(item),
        async () => {
          const output = await observing.run(item, work);
          if (file) {
            const { input, size } = await inputIdentity({ path: file });
            item.output = input;
            if (size > 16 * 1024 * 1024) return { output, retain: false };
            return { output: await fs.promises.readFile(file) };
          }
          return { output };
        },
        { origin: { attempt: this.attempt, ordinal }, confirmed: this.confirmed }
      );
      if (result.timing === "reused") {
        item.origin = result.origin;
        if (file) await fs.promises.writeFile(file, result.output, { mode: 0o600, flag: "wx" });
      }
      item.output ??= crypto.createHash("sha256").update(result.output).digest("hex");
      item.outcome = "pass";
      return result.output;
    } catch (error) {
      const details = detailsOf(error);
      if (details?.verdict && ["WA", "RE", "TLE", "MLE"].includes(details.verdict))
        item.outcome = details.verdict as AiCheck["outcome"];
      else if (details?.kind && !["infrastructure_error", "canceled"].includes(details.kind)) item.outcome = "failed";
      if (!item.basis && inParallelGroup() && (item.outcome === "TLE" || item.outcome === "MLE"))
        item.phase = "contention";
      throw error;
    }
  }
}
