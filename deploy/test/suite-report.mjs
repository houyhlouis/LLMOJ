// Keep output in private temporary files so large suites do not need a pipe buffer or socket IPC.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { runProcess } from './suite-process.mjs';

const emptyCounts = () => ({ executed: 0, passed: 0, failed: 0, skipped: 0 });
const pythonReporter = fileURLToPath(new URL('unittest-report.py', import.meta.url));
function count(counts, outcome) {
  counts[outcome]++;
  if (outcome !== 'skipped') counts.executed++;
}

function pythonEvidence(file) {
  const counts = emptyCounts(), subtests = emptyCounts(), skips = [];
  let methods = 0, countsComplete = false;
  // Each event is flushed before the next case starts. An interrupted final record has no newline.
  const records = fs.readFileSync(file, 'utf8').split('\n');
  records.pop();
  for (const record of records) {
    const [scope, outcome, name, reason] = JSON.parse(record);
    if (scope === 'end') {
      countsComplete = methods === outcome; // unittest.testsRun excludes class/module fixtures.
      methods = 0;
    } else {
      countsComplete = false;
      if (scope === 'skip') skips.push(outcome === 'subtest' ? { name, reason, scope: 'subtest' } : { name, reason });
      else if (scope === 'subtest') count(subtests, outcome);
      else if (scope === 'method' || scope === 'fixture') {
        count(counts, outcome);
        if (scope === 'method') methods++;
      }
    }
  }
  return { ...counts, subtests, skips, countsComplete };
}

// NODE_OPTIONS separates words with spaces and supports double quotes with backslash escapes inside them.
export function nodeOptionWords(options = '') {
  const words = [];
  let word = '', quoted = false;
  for (let i = 0; i < options.length; i++) {
    const char = options[i];
    if (char === '"') quoted = !quoted;
    else if (quoted && char === '\\') word += options[++i];
    else if (!quoted && char === ' ') {
      if (word) words.push(word);
      word = '';
    } else word += char;
  }
  words.push(word);
  return words;
}

// Prefix one preload at the Node executable. The original CLI parses all its own options,
// including config and env files; the script name, its arguments and human reporters stay intact.
function nodeReporterArgs(program, args, env, events) {
  const unit = path.basename(program) === 'systemd-run' || (path.basename(program) === 'sudo' && args[1] === 'systemd-run');
  if (!unit && program !== process.execPath && !/^(?:node|nodejs)(?:\.exe)?$/.test(path.basename(program))) return args;
  env.LLMOJ_NODE_TEST_EVENTS = events;
  env.LLMOJ_NODE_TEST_PARENT = unit ? 'systemd' : String(process.pid);
  const preload = '--require=' + fileURLToPath(new URL('node-test-preload.cjs', import.meta.url));
  if (!unit) return [preload, ...args];
  const node = args.indexOf(process.execPath);
  if (node < 0) throw new Error('Expected Node as the delegated unit entry point');
  return [...args.slice(0, node), '--setenv=LLMOJ_NODE_TEST_EVENTS=' + events, '--setenv=LLMOJ_NODE_TEST_PARENT=systemd',
    args[node], preload, ...args.slice(node + 1)];
}

function nodeEvidence(file) {
  const observed = emptyCounts(), skips = [], executedNames = [], passedNames = [];
  const fileSummaries = new Map(), wrappers = [];
  let summary, damaged = false, reportedFailure = false;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const partialLine = lines.pop();
  for (const line of lines) {
    let event;
    try { event = JSON.parse(line); }
    catch { damaged = true; continue; } // A truncated worker write can precede the parent runner's final record.
    if (event.entryFile && !fileSummaries.has(event.entryFile)) fileSummaries.set(event.entryFile, null);
    if (event.type === 'summary') {
      if (event.success === false) reportedFailure = true;
      if (event.entryFile) fileSummaries.set(event.entryFile, event.counts);
      else summary = event.counts;
    } else if (event.type === 'wrapper') {
      wrappers.push(event);
    } else if (event.type === 'case' || event.type === 'suite') {
      if (event.outcome === 'failed') reportedFailure = true;
      if (event.outcome === 'skipped') skips.push({ name: event.name, reason: event.reason });
      if (event.type === 'case') {
        count(observed, event.outcome);
        if (event.outcome !== 'skipped') executedNames.push(event.name);
        if (event.outcome === 'passed') passedNames.push(event.name);
      }
    }
  }

  // An isolated file publishes a summary of its actual cases before the enclosing runner
  // publishes its global summary. The latter can include an extra file pass or crash.
  const expected = emptyCounts();
  let countsComplete = Boolean(summary) && !partialLine && !damaged;
  for (const totals of fileSummaries.size ? fileSummaries.values() : [summary]) {
    if (!totals) { countsComplete = false; continue; }
    expected.passed += totals.passed;
    expected.failed += totals.failed + totals.cancelled;
    expected.skipped += totals.skipped + totals.todo;
    expected.executed += totals.tests - totals.skipped - totals.todo;
  }
  for (const { file: wrapper, outcome } of wrappers) {
    if (fileSummaries.size) {
      if (!fileSummaries.get(wrapper)) countsComplete = false;
    } else {
      // The top-level summary includes this placeholder but it executed no named test.
      expected[outcome]--;
      if (outcome !== 'skipped') expected.executed--;
      if (outcome === 'failed') countsComplete = false;
    }
  }
  countsComplete &&= Object.keys(observed).every(key => observed[key] === expected[key]);
  return { ...observed, skips, executedNames, passedNames, countsComplete, reportedFailure };
}

async function scriptEvidence(lines, args, status, error) {
  const counts = emptyCounts(), skips = [];
  let reportedAssertions = false;
  for await (const line of lines) {
    const skip = /^SKIP: (.+)$/.exec(line);
    const result = /^[\w-]+: (passed|FAILED\b.*)$/.exec(line);
    if (skip) {
      count(counts, 'skipped');
      skips.push({ name: args.at(-1), reason: skip[1] });
    } else if (result) count(counts, result[1] === 'passed' ? 'passed' : 'failed');
    else if (line.endsWith(' assertions passed.')) reportedAssertions = true;
  }
  // The two legacy backend harnesses print an assertion message and signal overall success at exit.
  if (reportedAssertions && !counts.executed && !counts.skipped && !error) count(counts, status === 0 ? 'passed' : 'failed');
  return { ...counts, skips, countsComplete: !error && status === 0 && counts.executed + counts.skipped > 0 };
}

export async function runSuite(program, args, { cwd, env, format, timeout, stdout = process.stdout }) {
  const python = format === 'python', node = format === 'tap';
  if (python) {
    // Retain interpreter options and any sudo/env prefix. The adapter runs the original unittest entry point.
    const entry = args.findIndex(arg => arg.endsWith('.py') || arg === '-c' || arg === '-m');
    if (entry < 0) throw new Error('Expected a Python test entry point');
    if (path.resolve(cwd ?? '.', args[entry]) !== pythonReporter)
      args = [...args.slice(0, entry), pythonReporter, ...args.slice(entry)];
  }
  const directory = fs.mkdtempSync(path.resolve(os.tmpdir(), 'llmoj-test-report-'));
  const log = path.join(directory, 'output'), events = path.join(directory, 'events.jsonl');
  const stop = new AbortController();
  let cleanupConfirmed = true;
  const interrupt = signal => stop.abort(signal);
  process.prependListener('SIGINT', interrupt);
  process.prependListener('SIGTERM', interrupt);
  try {
    const logFd = fs.openSync(log, 'wx', 0o600);
    let eventsFd, child;
    try {
      if (python || node) eventsFd = fs.openSync(events, 'wx', 0o600);
      if (node) {
        // runSuite starts a new measured run even when its caller is itself a node:test worker.
        env = { ...(env ?? process.env) };
        delete env.NODE_TEST_CONTEXT;
        delete env.LLMOJ_NODE_TEST_RUN_PID;
        args = nodeReporterArgs(program, args, env, events);
      }
      try {
        child = await runProcess(program, args, { directory, cwd, env, stdio: ['inherit', python ? eventsFd : logFd, logFd],
          timeout, signal: stop.signal });
      } catch (cause) {
        child = { cleanupConfirmed: false, status: null, signal: null, command: [program, ...args],
          error: new Error(`Suite supervision failed: ${cause.message}. Evidence retained in ${directory}`, { cause }) };
      }
      cleanupConfirmed = child.cleanupConfirmed !== false;
    } finally {
      fs.closeSync(logFd);
      if (eventsFd !== undefined) fs.closeSync(eventsFd);
    }
    const status = child.status ?? child.signal;
    const output = fs.createReadStream(log);
    output.pipe(stdout, { end: false });
    let evidence;
    if (python || node) {
      await finished(output);
      evidence = python ? pythonEvidence(events) : nodeEvidence(events);
    } else {
      evidence = await scriptEvidence(createInterface({ input: output, crlfDelay: Infinity }), args, status, child.error);
    }
    let { error } = child;
    if (!error && status === 0 && !evidence.countsComplete)
      error = new Error(`Missing or incomplete ${python ? 'unittest' : format === 'tap' ? 'TAP' : 'script'} case counts`);
    else if (!error && status === 0 && (evidence.failed || evidence.subtests?.failed || evidence.reportedFailure))
      error = new Error('The test evidence reports a failure despite exit status 0');
    return { ok: !error && status === 0, status, error, interrupted: stop.signal.reason, command: child.command, ...evidence,
      reasons: [...new Set(evidence.skips.map(skip => skip.reason))] };
  } finally {
    try {
      if (cleanupConfirmed) fs.rmSync(directory, { recursive: true, force: true });
    } finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
      // Give the caller its partial evidence, then restore the signal's normal termination behavior.
      if (stop.signal.aborted && !process.listenerCount(stop.signal.reason))
        setImmediate(() => process.kill(process.pid, stop.signal.reason));
    }
  }
}

export function reportContext(cwd, env = process.env) {
  const sha = env.GITHUB_SHA?.trim() || spawnSync('git', ['rev-parse', '--verify', 'HEAD'],
    { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).stdout?.trim() || 'unknown';
  return { sha, node: process.version, platform: process.platform, arch: process.arch, job: env.GITHUB_JOB || 'local',
    cwd, command: [process.execPath, ...process.execArgv, ...process.argv.slice(1)] };
}

export function writeGroupReport(directory, context, group, results, plannedSuites, error) {
  const suites = results.filter(result => result.group === group).map(result => ({
    file: result.file, format: result.format, command: result.command, durationMs: result.durationMs,
    outcome: result.excluded ? 'excluded' : result.ok ? 'passed' : 'failed', exitStatus: result.status ?? null,
    executed: result.executed, passed: result.passed, failed: result.failed, skipped: result.skipped,
    countsComplete: Boolean(result.excluded || result.countsComplete), subtests: result.subtests,
    skips: result.skips, error: result.error?.message
  }));
  const counts = emptyCounts();
  const subtests = suites.some(suite => suite.subtests) ? emptyCounts() : undefined;
  for (const suite of suites) {
    for (const key of Object.keys(counts)) {
      counts[key] += suite[key];
      if (suite.subtests) subtests[key] += suite.subtests[key];
    }
  }
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, group + '.json');
  const temporary = `${file}.${process.pid}.tmp`;
  const complete = !error && suites.length === plannedSuites && suites.every(suite => suite.countsComplete);
  fs.writeFileSync(temporary, JSON.stringify({ ...context, group, plannedSuites, complete, counts, subtests, suites, error }, null, 2) + '\n');
  fs.renameSync(temporary, file);
}
