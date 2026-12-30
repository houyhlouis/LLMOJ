import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { needsNative } from './native-inputs.mjs';
import { runSuite } from './suite-report.mjs';

const select = (...fields) => needsNative(fields.join('\0') + '\0');

const root = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(root, 'apps/backend/package.json'));
const workflowJobs = () => require('js-yaml').load(fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8')).jobs;

test('checker-only changes, native build inputs, native suites and the CI workflow select the matrix', () => {
  for (const file of ['apps/judge/src/checkers/builtin.ts', 'apps/judge/src/checkers/builtin.test.cjs',
    'apps/judge/src/checkers/custom/testlib.ts', 'apps/judge/native/builtin_checkers/tokens.test.mjs',
    'apps/judge/src/launcher/server.ts', 'apps/judge/src/sandbox.ts', 'apps/judge/src/architecture.test.cjs',
    'apps/judge/test/launcher-fixture.c', 'packages/simple-sandbox/test/io-redirection.test.mjs',
    'packages/simple-sandbox/src/tsconfig.json', 'deploy/sandbox/stage-host.sh', 'infra/sandbox-rootfs/arm64/Dockerfile',
    'pnpm-lock.yaml', '.github/workflows/ci.yml', 'deploy/test/native-inputs.mjs', 'future/unknown']) {
    assert.equal(select('M', file), true, file);
  }
});

test('only known documentation can skip, including deletions and both sides of renames', () => {
  const checker = 'apps/judge/src/checkers/builtin.ts';
  const doc = 'wiki/Problem Authoring.md';
  assert.equal(select('M', doc), false);
  assert.equal(select('A', 'README.en.md', 'D', doc), false);
  assert.equal(select('D', checker), true);
  assert.equal(select('R097', doc, 'wiki/new\nname.md'), false);
  assert.equal(select('R100', checker, doc), true);
  assert.equal(select('R100', doc, checker), true);
  assert.equal(select('M', doc, 'A', 'new-package/README.md'), true);
});

test('an empty, unknown or incomplete diff runs both architectures', () => {
  for (const input of ['', 'X\0wiki/help.md\0', 'R999\0wiki/old.md\0wiki/new.md\0', 'R100\0wiki/old.md\0', 'M\0wiki/truncated.md'])
    assert.equal(needsNative(input), true);
});

test('the CI selection step runs both architectures on an unreadable diff or missing selector', t => {
  const jobs = workflowJobs();
  const selection = jobs[jobs.native.needs].steps.find(step => step.id === 'changes');
  assert.match(jobs.native.if, /needs\.native-inputs\.outputs\.run != 'false'/);
  assert.deepEqual(jobs.native.strategy.matrix.include.map(entry => entry.architecture), ['amd64', 'arm64']);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'llmoj-native-diff-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const diff = path.join(directory, 'changes');
  const output = path.join(directory, 'github-output');
  fs.writeFileSync(path.join(directory, 'git'), '#!/bin/sh\ncat "$DIFF"\nexit "$DIFF_STATUS"\n', { mode: 0o755 });
  function selectInWorkflow(fields, status = 0, cwd = root) {
    fs.writeFileSync(diff, fields.join('\0') + '\0');
    fs.writeFileSync(output, '');
    const env = { ...process.env, DIFF: diff, DIFF_STATUS: String(status), GITHUB_OUTPUT: output,
      EVENT_NAME: 'push', BEFORE_SHA: 'a'.repeat(40), HEAD_SHA: 'b'.repeat(40), PATH: directory + ':' + process.env.PATH };
    execFileSync('bash', ['-e', '-c', selection.run], { cwd, env, stdio: 'ignore' });
    return fs.readFileSync(output, 'utf8').trim();
  }
  const doc = ['M', 'wiki/Submissions.md'];
  assert.equal(selectInWorkflow(doc), 'run=false');
  for (const checker of ['builtin.ts', 'builtin.test.cjs'])
    assert.equal(selectInWorkflow(['M', 'apps/judge/src/checkers/' + checker]), 'run=true');
  assert.equal(selectInWorkflow(doc, 1), 'run=true'); // Git can fail after emitting some paths.
  assert.equal(selectInWorkflow(doc, 0, directory), 'run=true');
});

test('CI uploads incomplete evidence after checkout or build failure and preserves earlier group reports', t => {
  const jobs = workflowJobs();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'llmoj-missing-evidence-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  for (const [jobName, failedId, expectedStep] of [
    ['native', 'build-native', 'pnpm build:native'],
    ['code', 'checkout', 'actions/checkout@v4'],
    ['code', 'community', 'Run community and moderation regressions']
  ]) {
    const job = jobs[jobName];
    const index = job.steps.findIndex(step => step.id === 'missing-evidence');
    const record = job.steps[index];
    const upload = job.steps[index + 1];
    assert.equal(record.if, 'always()');
    assert.equal(upload.if, 'always()');
    assert.match(upload.uses, /^actions\/upload-artifact@/);
    const earlier = job.steps.slice(0, index).map(step => step.id);
    assert.ok(earlier.includes(failedId));
    const reportedSteps = [];
    const outcomes = record.env.STEP_OUTCOMES.replace(/\$\{\{ steps\.([\w-]+)\.outcome \}\}/g, (_expression, id) => {
      reportedSteps.push(id);
      if (id === failedId) return 'failure';
      return earlier.indexOf(id) < earlier.indexOf(failedId) ? 'success' : 'skipped';
    });
    assert.deepEqual(reportedSteps, earlier);
    const workspace = path.join(temp, failedId);
    const directory = job.env.LLMOJ_TEST_REPORT_DIR.replace('${{ github.workspace }}', workspace);
    const previous = new Map();
    if (failedId === 'community') {
      fs.mkdirSync(directory, { recursive: true });
      for (const group of ['ai', 'judge']) {
        const evidence = JSON.stringify({ group, complete: group === 'ai', counts: { executed: 5 } }) + '\n';
        fs.writeFileSync(path.join(directory, group + '.json'), evidence);
        previous.set(group, evidence);
      }
    }
    const env = {
      GITHUB_JOB: jobName, GITHUB_SHA: 'a'.repeat(40), GITHUB_WORKSPACE: workspace,
      RUNNER_ARCH: jobName === 'native' ? 'ARM64' : 'X64',
      PATH: failedId === 'checkout' ? temp : path.dirname(process.execPath),
      REPORT_GROUPS: record.env.REPORT_GROUPS, STEP_OUTCOMES: outcomes, LLMOJ_TEST_REPORT_DIR: directory
    };
    // Use the system interpreter even when checkout and Node setup have not completed.
    execFileSync(record.shell.split(' ')[0], ['-c', record.run], { cwd: temp, env, stdio: ['ignore', 'ignore', 'inherit'] });
    const groups = jobName === 'native' ? ['native'] : ['ai', 'backend', 'deploy', 'frontend', 'judge', 'wiki'];
    assert.deepEqual(fs.readdirSync(directory).sort(), groups.map(group => group + '.json'));
    for (const group of groups) {
      const file = path.join(directory, group + '.json');
      assert.ok(path.matchesGlob(path.relative(workspace, file), upload.with.path));
      const contents = fs.readFileSync(file, 'utf8');
      if (previous.has(group)) {
        assert.equal(contents, previous.get(group));
        continue;
      }
      const report = JSON.parse(contents);
      assert.deepEqual(report.blockedBy, { step: expectedStep, outcome: 'failure' });
      assert.ok(report.error.includes(expectedStep));
      assert.deepEqual([report.group, report.complete, report.command, report.suites], [group, false, null, []]);
      assert.deepEqual(report.counts, { executed: 0, passed: 0, failed: 0, skipped: 0 });
      assert.deepEqual([report.job, report.sha, report.platform, report.arch],
        [jobName, env.GITHUB_SHA, process.platform, jobName === 'native' ? 'arm64' : 'x64']);
      assert.equal(report.node, failedId === 'checkout' ? 'unknown' : process.version);
    }
  }
});

test('otherwise green CI jobs require positive execution in every report they upload', t => {
  const jobs = workflowJobs();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'llmoj-required-group-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const job of [jobs.code, jobs.native]) {
    const record = job.steps.find(step => step.id === 'missing-evidence');
    const groups = record.env.REPORT_GROUPS.split(' ');
    const file = group => path.join(directory, group + '.json');
    for (const group of groups) fs.writeFileSync(file(group), JSON.stringify({ complete: true, counts: { executed: 1 } }));
    const check = () => spawnSync(record.shell.split(' ')[0], ['-c', record.run], {
      cwd: directory, encoding: 'utf8', env: { LLMOJ_TEST_REPORT_DIR: directory, REPORT_GROUPS: record.env.REPORT_GROUPS,
        STEP_OUTCOMES: 'success Run tests' }
    });
    assert.equal(check().status, 0);
    const empty = JSON.stringify({ complete: true, counts: { executed: 0 } });
    fs.writeFileSync(file(groups[0]), empty);
    const rejected = check();
    assert.equal(rejected.status, 1);
    assert.ok(rejected.stderr.includes(`Required CI group ${groups[0]}`), rejected.stderr);
    assert.equal(fs.readFileSync(file(groups[0]), 'utf8'), empty);
  }
});

function cgroupProbeFixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'llmoj-cgroup-probe-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  // Give the probe a disposable Linux procfs view without changing the host's mounts.
  const descriptorDirectory = path.join(cwd, 'proc/self/fd');
  const preload = path.join(cwd, 'procfs.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs/promises');
const { readdir } = fs;
const descriptors = require('node:path').join(__dirname, 'proc/self/fd');
Object.defineProperty(process, 'platform', { value: 'linux' });
fs.readdir = (directory, ...options) => readdir(directory === '/proc/self/fd' ? descriptors : directory, ...options);
`);
  const env = { ...process.env, NODE_OPTIONS: '', PATH: cwd };
  delete env.NODE_TEST_CONTEXT;
  delete env.LLMOJ_REQUIRE_NATIVE;
  let output = '';
  const stdout = new Writable({ write(chunk, encoding, done) { output += chunk; done(); } });
  const file = fileURLToPath(new URL('../../packages/simple-sandbox/test/cgroup-events.test.mjs', import.meta.url));
  const probe = () => runSuite(process.execPath, ['--require', preload, '--test', '--test-isolation=none', '--test-reporter=tap', file],
    { cwd, env, stdout, format: 'tap', timeout: 30000 });
  return { cwd, descriptorDirectory, async expectMissing(reason) {
    const optional = await probe();
    assert.deepEqual([optional.ok, optional.executed, optional.skipped], [true, 0, 1], output);
    assert.deepEqual(optional.reasons, [reason]);
    env.LLMOJ_REQUIRE_NATIVE = '1';
    output = '';
    const required = await probe();
    assert.deepEqual([required.ok, required.failed, required.skipped], [false, 1, 0], output);
    assert.ok(output.includes(reason), output);
  } };
}

test('the cgroup probe reports an unavailable compiler in Code and fails in Native', async t => {
  const fixture = cgroupProbeFixture(t);
  fs.mkdirSync(fixture.descriptorDirectory, { recursive: true });
  await fixture.expectMissing('requires g++');
});

test('a Linux cgroup probe without /proc/self/fd skips in Code and fails in Native before compilation', async t => {
  const fixture = cgroupProbeFixture(t);
  fs.writeFileSync(path.join(fixture.cwd, 'g++'), '#!/bin/sh\n: > compiler-started\nexit 1\n', { mode: 0o755 });
  await fixture.expectMissing('requires readable Linux procfs at /proc/self/fd');
  assert.equal(fs.existsSync(path.join(fixture.cwd, 'compiler-started')), false);
});

test('without the checker executable all native probes fail in Native and give a reason in Code', async t => {
  // Use the real wrapper and probes in a source tree with dependencies but no build/Release.
  const judge = fileURLToPath(new URL('../../apps/judge/', import.meta.url));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'llmoj-checker-probe-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.cpSync(path.join(judge, 'src'), path.join(cwd, 'src'), { recursive: true });
  fs.symlinkSync(path.join(judge, 'node_modules'), path.join(cwd, 'node_modules'), 'dir');
  const env = { ...process.env, NODE_OPTIONS: '' };
  delete env.NODE_TEST_CONTEXT;
  delete env.LLMOJ_REQUIRE_NATIVE;
  let output = '';
  const stdout = new Writable({ write(chunk, encoding, done) { output += chunk; done(); } });
  const source = fs.readFileSync(path.join(cwd, 'src/checkers/builtin.test.cjs'), 'utf8');
  const probes = [...source.matchAll(/^testWithChecker\(/gm)].length;
  assert.ok(probes > 0, 'expected native checker probes');
  const probe = () => runSuite(process.execPath, ['--test', '--test-isolation=none', '--test-reporter=tap',
    '--test-name-pattern=^required native:', 'src/checkers/builtin.test.cjs'],
    { cwd, env, stdout, format: 'tap', timeout: 30000 });
  const optional = await probe();
  assert.equal(optional.ok, true, output);
  assert.deepEqual([optional.executed, optional.skipped], [0, probes]);
  assert.equal(optional.skips.filter(skip => skip.reason.startsWith('built-in checker executable is absent')).length, probes);
  env.LLMOJ_REQUIRE_NATIVE = '1';
  const required = await probe();
  assert.equal(required.status, 1, output);
  assert.deepEqual([required.failed, required.skipped], [probes, 0]);
  assert.match(output, /Missing required checker executable: .*build\/Release\/builtin_checker/);
});
