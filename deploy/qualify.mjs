#!/usr/bin/env node
// Judge-only qualification of a verified installation or a clean Native CI checkout.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { judgeProgramDigest } from '../apps/judge/src/judge-program.ts';
import { activeRevision } from './active-revision.mjs';
import { installSource } from './release-manifest.mjs';
import { qualificationCases } from './qualification-corpus.mjs';

const root = path.resolve(import.meta.dirname, '..');
const installedCommand = 'bash deploy/qualify.sh';
const ciCommand = 'node deploy/qualify.mjs --ci';
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const duration = value => Number.isSafeInteger(value) && value >= 0;
const verdicts = new Set(['Accepted', 'WrongAnswer', 'CompilationError', 'PartiallyCorrect', 'TimeLimitExceeded',
  'MemoryLimitExceeded', 'OutputLimitExceeded', 'RuntimeError', 'FileError', 'JudgementFailed', 'ConfigurationError',
  'SystemError', 'Canceled']);

function requireEvidence(condition) {
  if (!condition) throw new Error('Incomplete or inconsistent corpus evidence');
}

function revisionIdentity({ status, commit, treeSha256, judgeProgramSha256 }) {
  requireEvidence(status === 'verified' && typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit)
    && digest(treeSha256) && digest(judgeProgramSha256));
  return { status, commit, treeSha256, judgeProgramSha256 };
}

function machine({ os: system, cpu, node, go }) {
  requireEvidence([system, cpu, node].every(value => typeof value === 'string') &&
    /^[a-z0-9._-]+ \d[\d.]*$/.test(system) && cpu.length > 0 && cpu.length <= 256 && !/[\x00-\x1f]/.test(cpu)
    && /^v\d+\.\d+\.\d+$/.test(node) && (go === null || (typeof go === 'string' && /^go\d+\.\d+(\.\d+)?$/.test(go))));
  return { os: system, cpu, node, go };
}

function actualResult({ verdict, score, subtasks, runs, requiresX86 }, expected) {
  requireEvidence(verdicts.has(verdict) && Number.isInteger(score) && score >= 0 && score <= 100);
  const actual = { verdict, score };
  if (expected.subtasks) {
    requireEvidence(Array.isArray(subtasks) && subtasks.length <= 2 && subtasks.every(Number.isFinite));
    actual.subtasks = subtasks;
  }
  if (expected.runs) {
    requireEvidence(Array.isArray(runs) && runs.length <= 2 && runs.every(value => verdicts.has(value)));
    actual.runs = runs;
  }
  if (expected.requiresX86) {
    requireEvidence(typeof requiresX86 === 'boolean');
    actual.requiresX86 = requiresX86;
  }
  return actual;
}

// Reconstruct the entire checklist from this revision. No commands, compile options, expected scores,
// diagnostics, paths or pass flags provided by a worker become trusted evidence.
export function buildCorpusReport({ command, revision, architecture, host, rootfsId, rootfsSha256, elapsedMs }, rows) {
  const cases = qualificationCases(architecture);
  requireEvidence(Array.isArray(rows) && rows.length === cases.length && duration(elapsedMs) &&
    [installedCommand, ciCommand].some(base => command === base || command === base + ' --json') &&
    digest(rootfsId) && (digest(rootfsSha256) || (rootfsSha256 === null && command.startsWith(installedCommand))));
  const results = cases.map(({ id, architecture: target, submissionContent, expected }, index) => {
    const row = rows[index];
    requireEvidence(row.id === id && duration(row.elapsedMs));
    const actual = actualResult(row.actual, expected);
    return { id, architecture: target, language: submissionContent.language ?? null,
      options: structuredClone(submissionContent.compileAndRunOptions ?? {}), expected: structuredClone(expected), actual,
      elapsedMs: row.elapsedMs, passed: isDeepStrictEqual(expected, actual) };
  });
  const passed = results.filter(row => row.passed).length;
  const executed = results.length;
  return { schemaVersion: 1, kind: 'corpus', command, revision: revisionIdentity(revision), host: machine(host),
    architecture, rootfsId, rootfsSha256, elapsedMs, passed: passed === executed,
    counts: { executed, passed, failed: executed - passed, skipped: 0 }, cases: results };
}

export function validateCorpus(report) {
  const canonical = buildCorpusReport(report, report.cases);
  requireEvidence(canonical.passed && isDeepStrictEqual(canonical, report));
  return canonical;
}

export async function rootfsIdentity(directory) {
  const rootfsId = fs.readFileSync(path.join(directory, 'runtime/sandbox-rootfs/etc/libreoj-rootfs-id'), 'utf8').trim();
  requireEvidence(digest(rootfsId));
  // The embedded ID identifies a recipe. Only the archive's actual bytes identify a specific build.
  const name = 'rootfs-' + rootfsId + '.tar.gz';
  const file = path.join(directory, 'runtime/sandbox-archives', name);
  if (!fs.existsSync(file)) return { rootfsId, rootfsSha256: null };
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  const rootfsSha256 = hash.digest('hex');
  requireEvidence(fs.readFileSync(file + '.sha256', 'utf8').trimEnd() === rootfsSha256 + '  ' + name);
  return { rootfsId, rootfsSha256 };
}

function hostInfo() {
  const system = fs.readFileSync('/etc/os-release', 'utf8');
  const field = name => new RegExp('^' + name + '="?([a-z0-9._-]+)"?$', 'm').exec(system)?.[1];
  const pin = /^GO_VERSION=([\d.]+)$/m.exec(fs.readFileSync(path.join(root, 'deploy/minio-source.sh'), 'utf8'))?.[1];
  let go = null;
  try {
    go = execFileSync(path.join(root, 'runtime/go-' + pin + '/bin/go'), ['version'], {
      encoding: 'utf8', env: { GOTOOLCHAIN: 'local' }, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore']
    }).split(' ')[2];
  } catch { /* No MinIO toolchain on a Native CI runner. */ }
  return { os: field('ID') + ' ' + field('VERSION_ID'), cpu: os.cpus()[0].model, node: process.version, go };
}

async function identity(ci) {
  if (!ci) return revisionIdentity(await activeRevision(root));
  const source = installSource(root, root);
  requireEvidence(source.kind === 'checkout' && source.commit === process.env.GITHUB_SHA);
  return revisionIdentity({ ...source, status: 'verified', judgeProgramSha256: judgeProgramDigest(root) });
}

async function runJudge(ci) {
  requireEvidence(process.getuid?.() === 0);
  const args = ['--unit=libreoj-judge-qualification', '--wait', '--pipe', '--collect', '--quiet', '--no-ask-password',
    '--property=Delegate=cpu memory pids', '--property=DelegateSubgroup=supervisor', '--property=OOMPolicy=continue',
    '--property=PrivateTmp=true', '--property=LimitCORE=0', '--property=RuntimeMaxSec=900', '--property=TimeoutStopSec=15',
    '--working-directory=' + path.join(root, 'apps/judge'), '--setenv=UV_THREADPOOL_SIZE=16',
    '--setenv=LIBREOJ_JUDGE_LOG_LEVEL=error',
    '--setenv=PATH=' + path.dirname(process.execPath) + ':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'];
  if (ci) {
    // On a disposable CI host the runner owns the checkout. No service account or secrets are installed.
    requireEvidence(/^[a-z_][a-z0-9_-]*$/.test(process.env.SUDO_USER || '') && process.env.SUDO_USER !== 'root');
    args.push('--setenv=LIBREOJ_JUDGE_USER=' + process.env.SUDO_USER);
  }
  args.push(process.execPath, '-r', '@swc-node/register', 'qualify.mjs', ci ? '--ci' : '--installed');
  const { stdout } = await promisify(execFile)('systemd-run', args, { timeout: 945000 });
  return JSON.parse(stdout);
}

export async function qualify({ ci = false, json = false }, {
  verify = identity, sandbox = runJudge, image = rootfsIdentity, host = hostInfo, arch = process.arch
} = {}) {
  const started = performance.now();
  const architecture = { x64: 'amd64', arm64: 'arm64' }[arch];
  const revision = revisionIdentity(await verify(ci));
  const rootfs = await image(root);
  const result = await sandbox(ci);
  requireEvidence(result.architecture === architecture && result.rootfsId === rootfs.rootfsId);
  requireEvidence(isDeepStrictEqual(revision, revisionIdentity(await verify(ci))));
  return buildCorpusReport({ command: (ci ? ciCommand : installedCommand) + (json ? ' --json' : ''),
    revision, architecture, ...rootfs, host: host(), elapsedMs: Math.floor(performance.now() - started) }, result.rows);
}

export async function main(argv, run = qualify, output = console.log) {
  let options;
  try {
    ({ values: options } = parseArgs({ args: argv, options: { json: { type: 'boolean' }, ci: { type: 'boolean' } } }));
  } catch {
    output('Usage: bash deploy/qualify.sh [--prefix DIRECTORY] [--json]');
    return 2;
  }
  try {
    const report = await run(options);
    if (options.json) output(JSON.stringify(report));
    else {
      output(`${report.architecture}  ${report.revision.commit}  rootfs ${report.rootfsId}`);
      for (const row of report.cases) {
        output(`${row.passed ? 'PASS' : 'FAIL'} ${row.id}  ${JSON.stringify(row.actual)}  ${row.elapsedMs} ms` +
          (row.passed ? '' : '  expected ' + JSON.stringify(row.expected)));
      }
      output(`${report.counts.passed}/${report.counts.executed} passed in ${report.elapsedMs} ms`);
    }
    return report.passed ? 0 : 1;
  } catch {
    const error = 'Qualification incomplete. Check root privileges, verified revision, staged rootfs and delegated sandbox.';
    output(options.json ? JSON.stringify({ kind: 'corpus', passed: false, error }) : error);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
