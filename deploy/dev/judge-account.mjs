// Account checks run again in the launcher, under a kernel-lifetime lock.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";

export class AccountError extends Error {
  constructor(message = "Expected a dedicated, unused non-login account for the disposable judge.") {
    super(message);
    this.code = "JUDGE_ACCOUNT_UNSAFE";
  }
}

export function dedicatedName(name) {
  return (
    typeof name === "string" &&
    /^[a-z_][a-z0-9_-]{0,31}$/.test(name) &&
    !/^(?:root|nobody|daemon|libreoj(?:-.*)?|llmoj|mysql|mariadb|redis|minio|nginx|www-data|postgres|systemd-.*)$/.test(
      name
    )
  );
}

export function checkAccount(account, caller, recorded) {
  const { name, uid, gid, shell } = account;
  if (
    !dedicatedName(name) ||
    !Number.isSafeInteger(uid) ||
    !Number.isSafeInteger(gid) ||
    uid <= 0 ||
    gid <= 0 ||
    uid === caller.uid ||
    gid === caller.gid ||
    !["/usr/sbin/nologin", "/sbin/nologin", "/bin/false", "/usr/bin/false"].includes(shell)
  )
    throw new AccountError();
  if (recorded && (recorded.name !== name || recorded.uid !== uid || recorded.gid !== gid))
    throw new AccountError("The dedicated judge account changed. Use a fresh stack.");
  return { name, uid, gid };
}

export function assertIdle(uid, proc = "/proc") {
  for (const pid of fs.readdirSync(proc)) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const status = fs.readFileSync(path.join(proc, pid, "status"), "utf8");
      const ids = /^Uid:\s*(.+)$/m.exec(status)?.[1].trim().split(/\s+/).map(Number);
      if (!ids || ids.length !== 4 || ids.includes(uid))
        throw new AccountError("The judge account has a process outside this unit. Use a separate dedicated account.");
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
    }
  }
}

export async function reserveAccount(uid) {
  // Another stack can race the process check. The abstract name vanishes on exit.
  const lock = net.createServer(client => client.destroy());
  lock.listen("\0llmoj-dev-judge-account-" + uid);
  try {
    await once(lock, "listening");
    return lock;
  } catch {
    throw new AccountError("Another disposable stack is using this judge account.");
  }
}

const proofName = "origin.json";
function inode(name, directory) {
  const stat = fs.lstatSync(name, { bigint: true });
  if ((directory ? !stat.isDirectory() : !stat.isFile()) || (!directory && stat.nlink !== 1n)) throw new AccountError();
  return stat.dev + "/" + stat.ino;
}

function requireProof(folder, user, judge) {
  if (fs.realpathSync(folder) !== folder) throw new AccountError();
  const file = fs.openSync(
    path.join(folder, proofName),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  );
  try {
    const stat = fs.fstatSync(file);
    if (stat.uid !== 0 || !stat.isFile() || stat.mode & 0o077 || stat.nlink !== 1 || stat.size > 1024)
      throw new AccountError();
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      value.format !== "llmoj-dev-output-1" ||
      value.user !== user ||
      value.judge !== judge ||
      value.folder !== inode(folder, true) ||
      value.generated !== inode(path.join(folder, "generated"), true) ||
      (value.scheduler && value.scheduler !== inode(path.join(folder, "scheduler"), false))
    )
      throw new AccountError();
    return value;
  } finally {
    fs.closeSync(file);
  }
}

// No content is read from a file the account owns. Recognize earlier evidence
// only by a root-owned receipt binding the directory and exact created inodes.
export function verifyOwnedFiles(files, user, judge) {
  const verified = new Map();
  for (const file of files) {
    const match = /^(.*\/judge-output)\/(generated(?:\/.*)?|scheduler)$/s.exec(file);
    if (!match || path.resolve(file) !== file) throw new AccountError("The proposed judge owns unrelated files.");
    const [, folder, relative] = match;
    if (!verified.has(folder)) verified.set(folder, requireProof(folder, user, judge));
    if (relative === "scheduler" && !verified.get(folder).scheduler) throw new AccountError();
  }
}

export function inspectOwnership(dir, user, judge, exchangeOnly = false) {
  // The owner sees the host stack. Only the launcher can traverse and
  // authenticate retained worker output, so it checks that subtree separately.
  if (dir === "/" || path.resolve(dir) !== dir) throw new AccountError("Expected a stack directory.");
  const exchange = path.join(dir, "judge-output");
  const result = spawnSync(
    "/usr/bin/find",
    [
      exchangeOnly ? exchange : dir,
      "-ignore_readdir_race",
      ...(exchangeOnly ? [] : ["-path", exchange, "-prune", "-o"]),
      "-uid",
      String(judge),
      "-print0"
    ],
    { stdio: ["ignore", "pipe", "ignore"], timeout: 30000, maxBuffer: 8 * 1024 * 1024 }
  );
  if (result.status !== 0) throw new AccountError("Could not verify the judge account's file ownership.");
  if (!exchangeOnly && result.stdout.length) throw new AccountError("The proposed judge owns unrelated stack files.");
  verifyOwnedFiles(result.stdout.toString("utf8").split("\0").filter(Boolean), user, judge);
}

export function prepareExchange(folder, user, gid, judge, sample) {
  const generated = path.join(folder, "generated"),
    scheduler = path.join(folder, "scheduler");
  const proof = path.join(folder, proofName);
  if (fs.existsSync(proof)) {
    const previous = requireProof(folder, user, judge);
    if (sample && !previous.scheduler) throw new AccountError();
    return;
  }
  fs.mkdirSync(generated, { mode: 0o700 });
  if (sample) {
    const fd = fs.openSync(scheduler, "wx", 0o640);
    try {
      fs.fchownSync(fd, judge, gid);
    } finally {
      fs.closeSync(fd);
    }
  }
  fs.writeFileSync(
    proof,
    JSON.stringify({
      format: "llmoj-dev-output-1",
      user,
      judge,
      folder: inode(folder, true),
      generated: inode(generated, true),
      scheduler: sample ? inode(scheduler, false) : null
    }),
    { mode: 0o400, flag: "wx" }
  );
}
