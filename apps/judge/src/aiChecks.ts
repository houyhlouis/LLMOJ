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

import { runningSubtask } from "./aiFailure";
import { openRegularFile } from "./safeFile";
import { floatEpsilon, near, numberToken } from "./checkers/builtinBatch";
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

// Normalize only the bounded challenge buffers. Raw digests still bind the
// actual evidence and every cache key. Do not split large outputs into arrays.
export function answerDigest(bytes: Buffer, checker: Request["checker"]) {
  const hash = crypto.createHash("sha256");
  if (checker?.type === "binary") return hash.update(bytes).digest("hex");
  // testlib separates tokens on TAB, LF, CR and SPACE only. The lines
  // checker additionally trims vertical tabs and form feeds at line ends.
  const lines = checker?.type === "lines";
  const blank = (c: number) => c === 9 || c === 13 || c === 32 || (lines && (c === 11 || c === 12));
  const fold = checker && "caseSensitive" in checker && !checker.caseSensitive;
  const text = Buffer.allocUnsafe(bytes.length);
  let size = 0;
  let end = 0;
  for (const c of bytes) {
    if (lines && c === 10) {
      while (size && blank(text[size - 1])) size--;
      text[size++] = 10;
    } else if (c === 10 || blank(c)) {
      if (lines) text[size++] = c;
      else if (size && text[size - 1] !== 32) text[size++] = 32;
    } else {
      text[size++] = fold && c >= 65 && c <= 90 ? c + 32 : c;
      end = size;
    }
  }
  if (checker?.type === "integers" || checker?.type === "floats") {
    for (let start = 0; start < end;) {
      const pos = text.subarray(start, end).indexOf(32);
      const token = text.subarray(start, pos < 0 ? end : start + pos);
      const raw = token.length <= 64 ? token.toString("latin1") : "";
      if (checker.type === "integers" && /^[+-]?\d+$/.test(raw)) hash.update(BigInt(raw).toString());
      else if (checker.type === "floats" && /^[\d+eE.-]+$/.test(raw) && Number.isFinite(Number(raw)))
        hash.update(String(Number(raw)));
      else hash.update(token);
      hash.update(" ");
      start += token.length + 1;
    }
  } else hash.update(text.subarray(0, end));
  return hash.digest("hex");
}

async function referenceBytes(data: QualityData, expected: string) {
  if (Buffer.isBuffer(data)) return data;
  const file = await openRegularFile(data.path);
  try {
    const { size } = await file.stat();
    if (size > 16 * 1024 * 1024) throw new Error("Verification limit exceeded");
    const bytes = Buffer.alloc(size);
    const { bytesRead } = await file.read(bytes, 0, size, 0);
    if (bytesRead !== size || (await inputIdentity(bytes)).input !== expected)
      throw new Error("Verification input changed");
    return bytes;
  } finally {
    await file.close();
  }
}

// Tolerance is not an equivalence relation. Establish distinctions only
// across gaps the built-in checker rejects in both directions. Keep private
// numbers in the judge, then record only hashes of the resulting classes.
const columns = 128;
const scanLimit = 65536;
function numbers(bytes: Buffer) {
  const values: number[] = [];
  let start = -1;
  for (let i = 0; i <= bytes.length; i++) {
    const c = bytes[i];
    if (i !== bytes.length && c !== 9 && c !== 10 && c !== 13 && c !== 32) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      if (i - start > 64) return null;
      const n = numberToken(bytes.toString("latin1", start, i), false);
      if (typeof n !== "number") return null;
      values.push(n);
      if (values.length === scanLimit) return values;
      start = -1;
    }
  }
  return values;
}

type Field = "answerDigest" | "expectedMeaning";
type FloatRow = { item: AiCheck; size: number; values: number[] };
type Projection = { field: Field; rows: FloatRow[]; base?: number[]; axes: number[] };
class FloatMeanings {
  private readonly sets = new Map<string, Projection>();
  add(item: AiCheck, field: Field, bytes: Buffer) {
    const key = item.role + field;
    if (!this.sets.has(key)) this.sets.set(key, { field, rows: [], axes: [] });
    const set = this.sets.get(key);
    const vector = numbers(bytes);
    if (!vector) {
      set.rows.push({ item, size: -1, values: [] });
      return;
    }
    // Ignore constant coordinates. A bounded projection can miss a
    // distinction late in a huge vector, but cannot invent one.
    set.base ??= vector;
    const { axes, base } = set;
    for (let i = 0; i < Math.min(base.length, vector.length) && axes.length < columns; i++)
      if (base[i] !== vector[i] && !axes.includes(i)) axes.push(i);
    set.rows.push({ item, size: vector.length, values: axes.map(i => vector[i]) });
  }
  finish(precision: number) {
    const epsilon = floatEpsilon(precision);
    for (const { field, rows, base, axes } of this.sets.values()) {
      const uncertain = rows.some(r => r.size < 0 && r.item.outcome === "pass");
      const groups = rows.map(row => [row.size]);
      // A coordinate chosen later had the base value in every prior
      // vector long enough to contain it. Preserve overlap chains.
      for (const [column, axis] of axes.entries()) {
        const value = (i: number) => rows[i].values[column] ?? base[axis];
        const sorted = rows.flatMap((row, i) => (row.size > axis ? [i] : []));
        sorted.sort((a, b) => value(a) - value(b));
        let last: number;
        let group = 0;
        for (const i of sorted) {
          const x = value(i);
          if (last !== undefined && !near(last, x, epsilon) && !near(x, last, epsilon)) group++;
          groups[i].push(group);
          last = x;
        }
      }
      for (const [i, { item }] of rows.entries())
        item[field] = aiContractDigest([precision, uncertain ? null : groups[i]]);
    }
  }
}

/** A check is a completed observation or a use of one. Neither a hit nor an
 * interrupted invocation can provide a resource measurement. */
export class AiChecks {
  private readonly observations: AiVerificationReport = { version: 1, checks: [] };
  private readonly floats = new FloatMeanings();
  get report() {
    if (this.request.checker?.type === "floats") this.floats.finish(this.request.checker.precision);
    return this.observations;
  }
  readonly attempt: string;
  phase: AiCheck["phase"] = "sample";
  trial?: number;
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
    this.observations.preparation = preparation.counts;
    this.attempt = attempt || crypto.randomUUID();
    this.confirmed = new Set([this.attempt, ...(request.confirmedAttempts || [])]);
  }

  /** Search draws cannot be reused or supply an origin. Only generator runs
   * overlap here. Keep each draw beside its repetitions, in sampling order. */
  async searchDraws<T>(seeds: number[], draw: () => Promise<T>) {
    const { checks } = this.observations;
    const start = checks.length;
    const result = await draw();
    const batch = checks.slice(start);
    if (batch.some(item => item.phase !== "search" || !item.draw || item.origin || !seeds.includes(+item.args[1])))
      throw new Error("Invalid generator search policy");
    batch.sort((a, b) => seeds.indexOf(+a.args[1]) - seeds.indexOf(+b.args[1]));
    checks.splice(start, batch.length, ...batch);
    return result;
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
      ...(this.request.profiles?.subtaskLimits && runningSubtask() && { subtask: runningSubtask() }),
      ...(this.trial && { trial: this.trial }),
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
      ...(this.request.profiles?.subtaskLimits && runningSubtask() && { subtask: runningSubtask() }),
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
    if (
      this.request.verification?.official &&
      name.startsWith("quality-challenge-") &&
      basis !== "official_sample" &&
      Buffer.isBuffer(actual)
    )
      item.answerDigest = answerDigest(
        actual,
        this.request.checkerCode ? undefined : (this.request.checker ?? { type: "lines", caseSensitive: true })
      );
    const small =
      this.request.verification?.targetMeanings === 1 &&
      !!item.answerDigest &&
      (item.phase === "independent" || item.phase === "exhaustive");
    const floating = !this.request.checkerCode && this.request.checker?.type === "floats";
    if (small && floating && Buffer.isBuffer(actual)) this.floats.add(item, "answerDigest", actual);
    await this.observe(item, "checker", async () => {
      await work(() => {
        item.inProcess = true;
      });
      return Buffer.alloc(0);
    });
    if (small && (floating || this.request.checkerCode)) {
      const bytes = await referenceBytes(expected, item.expected);
      if (floating) this.floats.add(item, "expectedMeaning", bytes);
      else item.expectedMeaning = answerDigest(bytes, undefined);
    }
  }

  private async observe(item: AiCheck, name: string, work: () => Promise<Buffer>, file?: string) {
    const ordinal = this.observations.checks.length;
    if (ordinal >= AI_CHECK_LIMIT) throw new Error("Verification limit exceeded");
    const subject = checkSubject(this.request, new Map(this.builds.items.map(build => [build.role, build])), item);
    const key = aiContractDigest(subject);
    const runKind = name === "validator" ? "legality" : "execution";
    // Reserve in submission order before any cache or sandbox work can finish.
    this.observations.checks.push(item);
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
      if (this.request.verification?.official && item.basis && details?.score !== undefined) item.score = details.score;
      if (details?.verdict && ["WA", "RE", "TLE", "MLE"].includes(details.verdict))
        item.outcome = details.verdict as AiCheck["outcome"];
      else if (details?.kind && !["infrastructure_error", "canceled"].includes(details.kind)) item.outcome = "failed";
      if (!item.basis && inParallelGroup() && (item.outcome === "TLE" || item.outcome === "MLE"))
        item.phase = "contention";
      throw error;
    }
  }
}
