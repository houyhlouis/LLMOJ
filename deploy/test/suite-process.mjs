// Supervise the command inside the same privilege boundary as its actual tests.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const supervisor = fileURLToPath(new URL('suite-process.py', import.meta.url));

function supervisedCommand(program, args, directory) {
  const prefix = ['/usr/bin/python3', '-I', '-B', supervisor, directory, String(process.pid)];
  const sudo = path.basename(program) === 'sudo';
  const unit = path.basename(program) === 'systemd-run' || (sudo && args[1] === 'systemd-run');
  if (unit) {
    const node = args.indexOf(process.execPath);
    if (node < 0) throw new Error('Expected Node as the delegated unit entry point');
    const launch = [program, ...args.slice(0, node), ...prefix, ...args.slice(node)];
    return { launch, command: launch };
  }
  if (sudo && args[0] === '-n') {
    const launch = [program, '-n', ...prefix, ...args.slice(1)];
    return { launch, command: launch };
  }
  return { launch: [...prefix, program, ...args], command: [program, ...args] };
}

function killGroup(child) {
  if (!child.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

export async function runProcess(program, args, { directory, cwd, env, stdio, timeout, signal }) {
  const linux = process.platform === 'linux';
  const windows = process.platform === 'win32';
  const state = path.join(directory, 'process.json');
  if (linux) fs.closeSync(fs.openSync(state, 'wx', 0o600));
  const command = [program, ...args];
  const invocation = linux ? supervisedCommand(program, args, directory) : { launch: command, command };
  const [executable, ...parameters] = invocation.launch;
  const child = spawn(executable, parameters, { cwd, env, stdio, detached: !windows });
  let timer, startupTimer, cancellation, treeKill;
  function cancel(reason) {
    if (cancellation) return;
    cancellation = reason;
    if (linux) {
      fs.writeFileSync(path.join(directory, 'stop'), reason, { mode: 0o600 });
      // A failed/stalled sudo or service launch may never enter the supervisor. Once ready,
      // the supervisor owns shutdown and acknowledges it after its last descendant exits.
      startupTimer = setTimeout(() => {
        if (child.exitCode === null && !child.signalCode && !fs.statSync(state, { throwIfNoEntry: false })?.size) killGroup(child);
      }, 500);
    } else if (windows && child.pid) {
      treeKill = new Promise(resolve => {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        killer.on('error', () => { child.kill(); resolve(); });
        killer.on('close', resolve);
      });
    } else if (!windows) killGroup(child);
  }
  const abort = () => cancel(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  if (timeout > 0) timer = setTimeout(() => cancel('timeout'), timeout);
  let error;
  try {
    const result = await new Promise(resolve => {
      child.on('error', failure => { error = failure; });
      child.on('close', (status, term) => resolve({ status, signal: term }));
    });
    if (error && !child.pid) result.status = null;
    if (linux) {
      let records = fs.readFileSync(state, 'utf8');
      // A launcher can exit before an already-started service. Retain the evidence directory
      // until that supervisor has finished reaping and written its result.
      if (records === 'ready\n' && executable !== '/usr/bin/python3') {
        const join = spawn('/usr/bin/python3', ['-I', '-B', supervisor, '--join', state], { stdio: 'ignore' });
        await new Promise((resolve, reject) => { join.once('error', reject); join.once('close', resolve); });
        records = fs.readFileSync(state, 'utf8');
      }
      if (records === 'ready\n') return { ...result, command: invocation.command, cleanupConfirmed: false,
        error: new Error(`Suite supervisor exited before confirming cleanup; evidence retained in ${directory}`) };
      if (records) {
        let outcome;
        try { outcome = JSON.parse(records.trimEnd().split('\n').at(-1)); }
        catch { return { ...result, command: invocation.command, cleanupConfirmed: false,
          error: new Error(`Invalid supervisor acknowledgement; evidence retained in ${directory}`) }; }
        if (outcome.status !== 0 || (!result.status && !result.signal)) {
          result.status = outcome.status ?? null;
          result.signal = outcome.signal ?? null;
        }
        if (outcome.error) error = Object.assign(new Error(outcome.error), { code: outcome.code });
        if (outcome.cleanupConfirmed === false) {
          error.message += `; evidence retained in ${directory}`;
          return { ...result, error, command: invocation.command, cleanupConfirmed: false };
        }
        cancellation ??= outcome.cancelled;
      }
    } else if (cancellation && !windows && child.pid) {
      for (;;) {
        try { process.kill(-child.pid, 0); }
        catch (failure) { if (failure.code === 'ESRCH') break; throw failure; }
        await delay(10);
      }
    }
    await treeKill;
    if (cancellation) {
      const timedOut = cancellation === 'timeout';
      error = Object.assign(new Error(timedOut ? `Suite timed out after ${timeout} ms` : `Suite interrupted: ${cancellation}`),
        { code: timedOut ? 'ETIMEDOUT' : 'EINTR' });
    }
    return { ...result, error, command: invocation.command };
  } finally {
    clearTimeout(timer);
    clearTimeout(startupTimer);
    signal.removeEventListener('abort', abort);
  }
}
