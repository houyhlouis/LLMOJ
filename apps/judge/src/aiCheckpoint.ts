/*
 * What an AI run keeps for the next attempt (review Part III, H07/W03): a job's compiled programs, by everything their
 * binary depends on, and the inputs its generators made, by generator. An attempt that a restart interrupted is then
 * run again with the same builds and the same cases, instead of new cases drawn with fresh randomness; and a run after
 * a repair (review Part III, W04) reuses the programs that didn't change, and, unless the repaired program is a
 * generator, the inputs the failed run was given: the repaired program is checked on the same cases.
 *
 * Both are in the judge's own data store, not where the backend can write, and are bound to this judge's runtime (its
 * program and sandbox image): after an upgrade nothing is reused. They're deleted a day after their last use, when
 * the local backend cleans the job up, and (the inputs) when a run that used them completes.
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";

import winston from "winston";
import {
  AI_INPUT_BYTES,
  aiContractDigest,
  type AiCompileOptions,
  type AiRuntimeIdentity
} from "@libreoj/judge-protocol";

import { AI_RECEIPTS } from "./aiReceipts";

import config from "./config";
import getRuntimeInfo from "./runtimeIdentity";

const RETENTION_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[0-9a-f]{64}$/;
const MAX_FILE = 16 * 1024 * 1024;
// Kept inputs are an optimization: none are kept when the disk is this close to full, nor more than this of one
// generator's (the run's own output needs the space; inputs past it are generated again after an interruption)
const DISK_RESERVE = 2 * 1024 * 1024 * 1024;
const GENERATOR_INPUTS = 512 * 1024 * 1024;
const GENERATOR = /^(?:make|quality-small-make)$/;

const root = (name: string) => path.join(config.dataStore, name);
export const AI_BUILDS = "ai-builds";
export const AI_CORPUS = "ai-corpus";
export const AI_WORK = "ai-work";

// Jobs whose builds or inputs a run is using: never pruned meanwhile
const held = new Map<string, number>();

/** The runtime a run's builds and inputs are bound to, as the judge announces it. */
export async function runtimeIdentity(): Promise<AiRuntimeIdentity> {
  const info = await getRuntimeInfo();
  return {
    judgeProgram: info.judgeProgram,
    sandboxImage: info.sandboxImage,
    arch: info.arch,
    environment: aiContractDigest({ node: info.node, os: info.os, kernel: info.kernel, cpu: info.cpu })
  };
}

// V2 files contain the SHA-256 of their expected logical identity and bytes followed by the bounded payload.
const DIGEST_BYTES = 32;
const boundDigest = (binding: string, data: Buffer) =>
  crypto.createHash("sha256").update(binding).update("\0").update(data).digest();

async function readKept(filename: string, binding?: string): Promise<Buffer | null> {
  let file: fs.promises.FileHandle;
  try {
    // eslint-disable-next-line no-bitwise
    file = await fs.promises.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > (filename.endsWith(".in") ? AI_INPUT_BYTES : MAX_FILE) + (binding ? DIGEST_BYTES : 0)
    )
      return null;
    const raw = await file.readFile();
    if (!binding) return raw;
    if (raw.length < DIGEST_BYTES || raw.length !== stat.size) return null;
    const data = raw.subarray(DIGEST_BYTES);
    return boundDigest(binding, data).equals(raw.subarray(0, DIGEST_BYTES)) ? data : null;
  } finally {
    await file.close();
  }
}

// Writes a kept file in one step: a reader sees all of it or none
async function writeKept(
  directory: string,
  name: string,
  data: Buffer,
  mode: number,
  binding?: string,
  isCanceled?: () => boolean
) {
  if (binding && data.length > (name.endsWith(".in") ? AI_INPUT_BYTES : MAX_FILE)) return;
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${name}.${crypto.randomUUID()}`);
  try {
    await fs.promises.writeFile(temporary, binding ? Buffer.concat([boundDigest(binding, data), data]) : data, {
      mode,
      flag: "wx"
    });
    if (!isCanceled?.()) await fs.promises.rename(temporary, path.join(directory, name));
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

async function touch(directory: string) {
  const now = new Date();
  await fs.promises.utimes(directory, now, now).catch(() => undefined);
}

/** What a build depends on: its key is the digest of all of it. */
export interface BuildInputs {
  source: string;
  options: AiCompileOptions;
  // Whether it's compiled with testlib.h (whose content the runtime's judge program digest covers)
  testlib: boolean;
  // The problem's extra source files, if it's compiled with them
  extraSources: Record<string, string> | null;
  // The grader the reference solution of a communication problem is linked with
  grader: string | null;
  runtime: AiRuntimeIdentity;
}

export const buildKey = (inputs: BuildInputs, execution?: { role: string; profile: unknown; contract: number }) =>
  aiContractDigest(execution ? { version: 2, ...inputs, execution } : { version: 1, ...inputs });

/** A job's compiled programs on this judge. */
export class JobBuilds {
  private readonly directory: string;

  fresh = 0;

  // Programs taken from here instead of compiled
  reused = 0;

  constructor(
    private readonly jobId: string,
    readonly verified = false
  ) {
    if (!UUID.test(jobId)) throw new Error("Invalid job UUID");
    this.directory = path.join(root(AI_BUILDS), jobId.toLowerCase());
  }

  /** The binary built from exactly these inputs before, or null. */
  async take(key: string): Promise<Buffer | null> {
    if (!KEY.test(key)) return null;
    const binary = this.verified
      ? await readKept(path.join(this.directory, `v2-${key}`), `build:v2:${this.jobId.toLowerCase()}:${key}`)
      : await readKept(path.join(this.directory, key));
    if (binary) {
      this.reused++;
      await touch(this.directory);
    }
    return binary;
  }

  async keep(key: string, binary: Buffer, isCanceled?: () => boolean) {
    if (!KEY.test(key)) return;
    try {
      if (this.verified)
        await writeKept(
          this.directory,
          `v2-${key}`,
          binary,
          0o400,
          `build:v2:${this.jobId.toLowerCase()}:${key}`,
          isCanceled
        );
      else await writeKept(this.directory, key, binary, 0o500, undefined, isCanceled);
    } catch {
      winston.warn("Couldn't keep an AI build");
    }
  }
}

/**
 * The inputs one of a job's generators made on this judge, by subtask and case index: a run of the job with the same
 * generator build (its `buildKey`, which covers its source, options and the runtime) replays them.
 */
export class GeneratorInputs {
  private readonly directory: string;

  private readonly binding?: string;

  // Inputs taken from here instead of generated
  reused = 0;

  // Bytes kept, once counted
  private kept: number = null;

  constructor(
    jobId: string,
    generator: string,
    runtime: AiRuntimeIdentity,
    private readonly limit = GENERATOR_INPUTS,
    cohort?: "job" | "shared-preflight" | "shared-final"
  ) {
    if (!UUID.test(jobId) || !KEY.test(generator)) throw new Error("Invalid AI generator");
    const namespace = cohort
      ? aiContractDigest({ version: 3, generator, runtime, cohort })
      : aiContractDigest({ version: 2, generator, runtime });
    this.directory = path.join(root(AI_CORPUS), jobId.toLowerCase(), namespace);
    if (cohort) this.binding = `input:v3:${jobId.toLowerCase()}:${namespace}`;
  }

  private name(role: string, subtask: number, caseIndex: number, draw?: string) {
    if (draw !== undefined && !/^[a-z]+-[0-7]$/.test(draw)) throw new Error("Invalid draw");
    if (!GENERATOR.test(role) || !Number.isSafeInteger(subtask) || !Number.isSafeInteger(caseIndex) || subtask < 0)
      throw new Error("Invalid generated input");
    return `${role}-${subtask}-${caseIndex}${draw ? `-${draw}` : ""}.in`;
  }

  async take(
    role: string,
    subtask: number,
    caseIndex: number,
    draw?: string,
    confirmed?: (bytes: Buffer) => boolean
  ): Promise<Buffer | null> {
    const name = this.name(role, subtask, caseIndex, draw);
    const input = await readKept(path.join(this.directory, name), this.binding && `${this.binding}:${name}`);
    if (input) {
      if (confirmed && !confirmed(input)) return null;
      this.reused++;
      // The job's directory is what's pruned
      await touch(path.dirname(this.directory));
    }
    return input;
  }

  async keep(role: string, subtask: number, caseIndex: number, input: Buffer, draw?: string) {
    const name = this.name(role, subtask, caseIndex, draw);
    try {
      const space = await (
        fs.promises as unknown as { statfs: (filename: string) => Promise<{ bavail: number; bsize: number }> }
      ).statfs(config.dataStore);
      const bytes = input.length + (this.binding ? DIGEST_BYTES : 0);
      if (space.bavail * space.bsize < DISK_RESERVE + bytes) return;
      if (this.kept == null) {
        this.kept = 0;
        const names = await fs.promises.readdir(this.directory).catch((): string[] => []);
        for (const file of names)
          // eslint-disable-next-line no-await-in-loop -- Once per run
          this.kept += (await fs.promises.lstat(path.join(this.directory, file)).catch(() => ({ size: 0 }))).size;
      }
      if (this.kept + bytes > this.limit || input.length > AI_INPUT_BYTES) return;
      await writeKept(this.directory, name, input, 0o400, this.binding && `${this.binding}:${name}`);
      this.kept += bytes;
      await touch(path.dirname(this.directory));
    } catch {
      winston.warn("Couldn't keep a generated AI input");
    }
  }

  /** Once a run that used them completed: its result has the cases. */
  async discard() {
    await fs.promises.rm(this.directory, { recursive: true, force: true });
  }
}

/** Keeps a job's builds and inputs from being pruned while `work` runs. */
export async function holdingJob<T>(jobId: string, work: () => Promise<T>): Promise<T> {
  const key = jobId.toLowerCase();
  held.set(key, (held.get(key) || 0) + 1);
  try {
    return await work();
  } finally {
    const count = held.get(key) - 1;
    if (count) held.set(key, count);
    else held.delete(key);
  }
}

/** Deletes what's kept for a job (the local backend cleans it up). */
export async function discardJob(jobId: string) {
  if (!UUID.test(jobId) || held.has(jobId.toLowerCase())) return;
  for (const name of [AI_BUILDS, AI_CORPUS, AI_RECEIPTS])
    await fs.promises.rm(path.join(root(name), jobId.toLowerCase()), { recursive: true, force: true });
}

/**
 * Deletes kept builds and inputs a day after their last use, and the workspaces of judge tasks a restart left behind
 * (`active`: the tasks running now).
 */
export async function pruneAiCheckpoints(active: { has(key: string): boolean }, now = Date.now()) {
  for (const name of [AI_BUILDS, AI_CORPUS, AI_RECEIPTS, AI_WORK]) {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(root(name), { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      // New task workspaces carry mkdtemp's suffix. Old UUID-only workspaces also expire.
      const id = name === AI_WORK ? entry.name.replace(/-[a-zA-Z0-9]{6}$/, "") : entry.name;
      if (!UUID.test(id) || !entry.isDirectory() || held.has(id) || active.has(id)) continue;
      const directory = path.join(root(name), entry.name);
      // eslint-disable-next-line no-await-in-loop -- One at a time
      const stat = await fs.promises.lstat(directory).catch(() => null);
      if (stat?.isDirectory() && now - stat.mtimeMs > RETENTION_MS)
        // eslint-disable-next-line no-await-in-loop -- One at a time
        await fs.promises.rm(directory, { recursive: true, force: true });
    }
  }
}
