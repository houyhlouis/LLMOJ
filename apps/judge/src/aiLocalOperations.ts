import fs from "fs";
import path from "path";
import { setTimeout as delay } from "timers/promises";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** Cleanup and old single-directory requests exclude every operation of their job, including queued ones. */
export class LocalOperations {
  private readonly jobs = new Map<string, Map<string, () => boolean>>();

  has(job: string) {
    return this.jobs.has(job);
  }

  async discardOutput(root: string, job: string, operation: string, group: number) {
    if (typeof job !== "string" || !uuid.test(job) || typeof operation !== "string")
      throw new Error("Invalid AI workspace");
    await this.hold(job, operation, async () => {
      const directory = await operationDirectory(root, job, operation, group, false);
      await fs.promises.rm(directory, { recursive: true, force: true });
    });
  }

  async hold<T>(job: string, operation: string | undefined, work: () => Promise<T>, gone = () => false) {
    if (operation !== undefined && (typeof operation !== "string" || !uuid.test(operation)))
      throw new Error("Invalid AI operation");
    const key = operation ?? "";
    // A replacement backend can arrive while the old socket is draining its cancelled children.
    for (const until = Date.now() + 60000; this.jobs.get(job)?.get(key)?.() && Date.now() < until;) await delay(100);
    const running = this.jobs.get(job) || new Map<string, () => boolean>();
    if (running.has(key) || running.has("") || (!key && running.size)) throw new Error("Job already running");
    running.set(key, gone);
    this.jobs.set(job, running);
    try {
      return await work();
    } finally {
      running.delete(key);
      if (!running.size) this.jobs.delete(job);
    }
  }
}

// Only the backend knows whether a job directory (single or operation-scoped) is
// still referenced. The judge can expire its own transient scratch without SQL.
export async function pruneScratchOutputs(root: string, retention: number) {
  for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\.(?:samples|reference|replay|protocol)-[A-Za-z0-9]+$/.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    const stat = await fs.promises.lstat(directory).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (stat?.isDirectory() && stat.uid === process.getuid() && Date.now() - stat.mtimeMs > retention)
      await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

export async function operationDirectory(root: string, job: string, operation: string, group: number, create = true) {
  if (!uuid.test(job) || !uuid.test(operation)) throw new Error("Invalid AI workspace");
  const base = path.join(root, job);
  const directory = path.join(base, operation);
  for (const folder of [base, directory]) {
    // The judge owns the root. Traverse only real, private judge-owned directories.
    if (create)
      await fs.promises.mkdir(folder, { mode: 0o750 }).catch(error => {
        if (error.code !== "EEXIST") throw error;
      });
    const stat = await fs.promises.lstat(folder);
    // eslint-disable-next-line no-bitwise -- Reject group writes and all access by other users.
    if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o027)
      throw new Error("Invalid AI workspace");
    // The launcher's setgid root supplies the backend group. Even chmod(2750)
    // can clear setgid when the unprivileged judge is not in that group.
    if (stat.gid !== group) throw new Error("Invalid AI workspace group");
  }
  return directory;
}
