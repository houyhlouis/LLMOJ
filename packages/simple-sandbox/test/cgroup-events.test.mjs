import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const fixture = fileURLToPath(new URL("cgroup-events.cc", import.meta.url));

test("required native: the cgroup waiter closes its poll descriptor on success and on a malformed event file", async t => {
  function missing(reason) {
    if (process.env.LLMOJ_REQUIRE_NATIVE === "1") throw new Error(reason);
    return t.skip(reason);
  }
  if (process.platform !== "linux") return missing("requires Linux procfs");
  try {
    await fs.readdir("/proc/self/fd");
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code))
      return missing("requires readable Linux procfs at /proc/self/fd");
    throw error;
  }
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "llmoj-cgroup-events-"));
  try {
    const binary = path.join(temporary, "test");
    try {
      await execute("g++", ["-std=c++17", fixture, "-lfmt", "-o", binary], {
        timeout: 30000, env: { ...process.env, LC_ALL: "C" }
      });
    } catch (error) {
      if (error.code === "ENOENT") return missing("requires g++");
      if (/fmt\/format\.h: No such file or directory|cannot find -lfmt/.test(error.stderr))
        return missing("requires libfmt headers and library");
      throw error;
    }
    await execute(binary, [temporary], { timeout: 5000 });
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
});
