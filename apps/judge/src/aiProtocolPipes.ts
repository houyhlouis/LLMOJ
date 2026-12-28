import fs from "fs";
import path from "path";
import { Socket } from "net";

import {
  protocolHelper,
  protocolLimits,
  type ProtocolRequest,
  type ProtocolRun,
  type ProtocolMeasure,
  type ProtocolStep
} from "@libreoj/judge-protocol";
import { SandboxStatus, type SandboxResult } from "simple-sandbox";

import { programDirectory, programSandbox, roleProfile } from "./aiProfile";
import { classifyProtocol, ProtocolDialog, type Transcript } from "./aiProtocolDialog";
import { parseTestlibMessage } from "./checkers";
import { isOmittableString, omittableStringToString, readFileOmitted, type OmittableString } from "./omittableString";
import { createPipe, Disposer, type FileDescriptor } from "./posixUtils";
import {
  startSandbox,
  CpuAffinityStrategy,
  SANDBOX_INSIDE_PATH_BINARY as binary,
  SANDBOX_INSIDE_PATH_WORKING as working
} from "./sandbox";
import { runTaskQueued } from "./taskQueue";
import { interactorLimits } from "./task/submission/interaction/limits";

type Child = Awaited<ReturnType<typeof startSandbox>>;

function stream(fd: FileDescriptor, read: boolean, disposer: Disposer) {
  // libuv owns only the judge end. Neither sandbox gets nonblocking standard streams.
  const socket = new Socket({ fd: fd.fd, readable: read, writable: !read });
  fd.detach();
  disposer.add(() => socket.destroy());
  return socket;
}

function channel(disposer: Disposer, broken = false) {
  const input = createPipe(disposer);
  const output = createPipe(disposer);
  const send = stream(input.write, false, disposer);
  const receive = broken ? null : stream(output.read, true, disposer);
  if (broken) output.read.close();
  return {
    send,
    receive,
    stdin: input.read,
    stdout: output.write,
    release() {
      input.read.close();
      output.write.close();
    }
  };
}

async function privateFile(filename: string, limit: number) {
  // A malicious helper can replace a path with a symlink, FIFO or device.
  // eslint-disable-next-line no-bitwise
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const file = await fs.promises
    .open(filename, flags)
    .catch((error: { code?: string }) => (error.code === "ENOENT" ? undefined : null));
  if (!file) return file;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) return null;
    const bytes = await file.readFile();
    return bytes.length === stat.size ? bytes : null;
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

function verdict(result: SandboxResult, message?: OmittableString): ProtocolRun["verdict"] {
  // Match ordinary interaction judging, including normal nonzero testlib exits.
  const exited = result.status === SandboxStatus.RuntimeError && result.termination === "exited";
  if (!message || (result.status !== SandboxStatus.OK && !exited)) return "failed";
  const parsed = parseTestlibMessage(message);
  if (isOmittableString(parsed) || (exited && omittableStringToString(message).startsWith("ok"))) return "failed";
  if (parsed.score === 100) return "accepted";
  return parsed.score === 0 ? "rejected" : "failed";
}

function contestantState(s: SandboxResult) {
  if (!s || s.status === SandboxStatus.OK) return "normal";
  if (s.status === SandboxStatus.TimeLimitExceeded) return "timeout";
  if (s.status === SandboxStatus.MemoryLimitExceeded) return "memory";
  return "exited";
}

function status(result: SandboxResult): ProtocolMeasure["status"] {
  switch (result.status) {
    case SandboxStatus.OK:
      return "ok";
    case SandboxStatus.TimeLimitExceeded:
      return "timeout";
    case SandboxStatus.MemoryLimitExceeded:
      return "memory";
    case SandboxStatus.OutputLimitExceeded:
      return "output";
    case SandboxStatus.RuntimeError:
      return result.termination === "exited" ? "exit" : "signal";
    default:
      throw new Error("Incomplete protocol session");
  }
}
const measure = (result: SandboxResult) => ({
  status: status(result),
  timeMs: result.time / 1e6,
  memoryBytes: result.memory
});

export interface ProtocolCarry {
  answer?: Buffer;
  state?: Buffer;
}

export async function protocolSession(
  request: ProtocolRequest,
  binaries: string,
  stage: ProtocolStep,
  prior: ProtocolCarry,
  transcript?: Transcript,
  flush?: ProtocolRun["flush"]
) {
  const { example, mutation } = request.protocol;
  const fault = mutation?.stage === stage ? mutation.fault : undefined;
  const helper = protocolHelper(request);
  const std = roleProfile(request.profiles, "std");
  const other = roleProfile(request.profiles, helper);
  const limits = interactorLimits(
    { timeLimit: other.timeLimitMs, memoryLimit: other.memoryLimitMiB },
    std.timeLimitMs,
    std.memoryLimitMiB
  );
  const memory = limits.memoryLimit + (fault ? 0 : std.memoryLimitMiB);
  return await runTaskQueued({ memory, ai: true }, async root => {
    const disposer = new Disposer();
    const processes: Child[] = [];
    const directory = await fs.promises.mkdtemp(path.join(root, "dialog-"));
    const dialog = new ProtocolDialog(stage, helper, example.stages[stage - 1], prior.answer, transcript);
    const start = async (name: "std" | typeof helper, pipe: ReturnType<typeof channel>) => {
      const solution = name === "std";
      const outside = path.join(directory, name);
      const temp = `${outside}-temp`;
      await Promise.all([fs.promises.mkdir(outside), fs.promises.mkdir(temp)]);
      const params: string[] = [];
      if (!solution) {
        await fs.promises.writeFile(path.join(outside, "case"), example.input);
        params.push(`${working}/case`, "/dev/null");
        if (helper === "manager") {
          params.push(`${working}/communication-state`, String(stage));
          if (prior.state) await fs.promises.writeFile(path.join(outside, "communication-state"), prior.state);
        }
      }
      const profile = solution ? std : { ...other, timeLimitMs: limits.timeLimit };
      const program = programSandbox(
        profile,
        { outside: programDirectory(binaries, name), inside: binary },
        { outside, inside: working }
      );
      const child = await startSandbox(null, {
        ...program,
        process: 1,
        parameters: params,
        workingDirectory: working,
        tempDirectoryOutside: temp,
        stdin: pipe.stdin,
        stdout: pipe.stdout,
        stderr: solution ? "/dev/null" : `${working}/verdict`,
        environments: {
          INTERACTOR_INTERFACE: "stdio",
          INTERACTOR_SHARED_MEMORY_FD: "-1",
          ...(flush === name && { LLMOJ_DIAGNOSTIC_FLUSH: "1" })
        },
        cpuAffinity: solution ? CpuAffinityStrategy.UserProgram : CpuAffinityStrategy.Interactor
      });
      processes.push(child);
      pipe.release();
      return child;
    };
    try {
      const judge = channel(disposer, fault === "broken_pipe");
      const candidate = fault ? null : channel(disposer);
      const peer = (from: typeof judge, to: typeof judge, direction: "to_solution" | "to_helper") => {
        if (!from) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          from.send.on("error", err => {
            if ((err as { code?: string }).code !== "EPIPE") reject(err);
          });
          if (!from.receive) {
            resolve();
            return;
          }
          from.receive.on("error", reject);
          from.receive.on("data", (chunk: Buffer) => {
            dialog.feed(direction, chunk, frame => {
              if (to?.send.writable) to.send.write(frame);
            });
            if (dialog.diagnosis) {
              if (to?.send.writable) to.send.end();
              from.receive.destroy();
              resolve();
            }
          });
          from.receive.once("end", () => {
            dialog.eof(direction);
            if (to?.send.writable) to.send.end();
            resolve();
          });
        });
      };
      const relays = Promise.all([peer(judge, candidate, "to_solution"), peer(candidate, judge, "to_helper")]);
      // A startup failure may interrupt either stream before both children exist.
      relays.catch(() => undefined);
      const referee = await start(helper, judge);
      const contestant = candidate && (await start("std", candidate));
      if (fault && fault !== "silence") judge.send.end(dialog.inject(fault));
      const [h, s] = await Promise.all([referee.waitForStop(), contestant?.waitForStop(), relays]);
      const stateDirectory = path.join(directory, helper);
      const message = await readFileOmitted(path.join(stateDirectory, "verdict"), 256).catch(() => null);
      const run: ProtocolRun = {
        stage,
        ...(flush && { flush }),
        helper: measure(h),
        ...(s && { std: measure(s) }),
        verdict: verdict(h, message),
        messages: dialog.messages,
        bytes: dialog.bytes
      };
      const timed = h.status === SandboxStatus.TimeLimitExceeded;
      const diagnosis = classifyProtocol({
        helper,
        verdict: run.verdict,
        helperTimedOut: timed,
        mutation: !!fault,
        wire: dialog.diagnosis,
        contestant: contestantState(s),
        busy: timed ? run.helper.timeMs >= 0.8 * limits.timeLimit : run.std?.timeMs >= 0.8 * std.timeLimitMs,
        answered: !!dialog.lastAnswer
      });
      const carry: ProtocolCarry = {};
      if (!diagnosis && stage === 1 && helper === "manager" && !fault) {
        carry.answer = dialog.lastAnswer;
        const state = await privateFile(path.join(stateDirectory, "communication-state"), protocolLimits.stateBytes);
        if (state === null)
          return {
            run: { ...run, verdict: "failed" as const },
            diagnosis: { role: helper, cause: "helper_failure" as const },
            carry: {}
          };
        carry.state = state;
      }
      return { run, diagnosis, carry };
    } finally {
      disposer.dispose();
      for (const child of processes) child.stop();
      await Promise.allSettled(processes.map(child => child.waitForStop()));
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });
}
