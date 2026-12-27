import { createHash } from "crypto";
import fs from "fs";
import path from "path";

import type { AiPreparationCounts } from "@libreoj/judge-protocol";

import type { Request } from "./aiRunner";

type File = { ready: Promise<string>; bytes: number; users: number };

/** Assignment-private directories. Each read-only mount contains exactly the
 * one stdin of that invocation. Never link a shared inode into writable work. */
export class AiPreparation {
  readonly counts: AiPreparationCounts = { copies: 0, bytes: 0, builds: 0, inputs: 0, comparisons: 0 };
  private readonly staged = new Map<string, File>();
  private size = 0;

  copy(kind: "builds" | "inputs" | "comparisons", bytes: number) {
    this.counts.copies++;
    this.counts.bytes += bytes;
    this.counts[kind]++;
  }

  async input(directory: string, bytes: Buffer) {
    const key = createHash("sha256").update(bytes).digest("hex");
    let file = this.staged.get(key);
    if (!file) {
      file = { ready: this.write(directory, bytes), bytes: bytes.length, users: 0 };
      this.staged.set(key, file);
      this.size += bytes.length;
    }
    file.users++;
    try {
      const outside = await file.ready;
      for (const [digest, entry] of this.staged) {
        if (this.size <= 64 * 1024 * 1024 && this.staged.size <= 256) break;
        if (entry.users) continue;
        this.staged.delete(digest);
        this.size -= entry.bytes;
        // eslint-disable-next-line no-await-in-loop -- Reclaim only unmounted inputs.
        await fs.promises.rm(await entry.ready, { recursive: true, force: true });
      }
      return { outside, release: () => file.users-- };
    } catch (error) {
      file.users--;
      throw error;
    }
  }

  private async write(directory: string, input: Buffer) {
    const outside = await fs.promises.mkdtemp(path.join(directory, ".stdin-"));
    await fs.promises.writeFile(path.join(outside, "stdin"), input, { mode: 0o444, flag: "wx" });
    await fs.promises.chmod(outside, 0o755);
    this.copy("inputs", input.length);
    return outside;
  }
}

export const preparations = new WeakMap<Request, AiPreparation>();
