import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeEvidenceError, planSuites, suiteGroups } from './run-tests.mjs';
import { reportContext, runSuite, writeGroupReport } from './suite-report.mjs';

test('CI includes portable deployment regressions and the complete upgrade suite', () => {
  const planned = planSuites(suiteGroups, ['deploy'], true);
  for (const name of ['admin-output', 'docker-support', 'github-entry', 'install-support', 'judge-capacity', 'judge-prompt', 'redis-host', 'upgrade']) {
    const file = `deploy/test/${name}.test.py`;
    const suite = planned.find(entry => entry.file === file);
    assert.ok(suite && !suite.exclusion, file);
    assert.deepEqual(suite.args, ['-B', file, '-v'], file);
  }
  assert.equal(planned.find(entry => entry.file === 'deploy/test/upgrade.test.py').asRoot, true);
  const migration = 'deploy/test/upgrade-migration.integration.mjs';
  assert.match(planned.find(entry => entry.file === migration).exclusion, /dedicated MariaDB fixture/);
  assert.equal(planSuites({ deploy: [migration] }, ['deploy'], false)[0].exclusion, undefined);
});

function fixture(t, name, contents) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'llmoj-report-fixture-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, name), contents);
  // A developer's inherited name filter selects this outer regression. Its fixture has its own cases.
  const env = { ...process.env, NODE_OPTIONS: '' };
  delete env.NODE_TEST_CONTEXT;
  return { cwd, env, stdout: new Writable({ write(chunk, encoding, done) { done(); } }) };
}

test('a failed required probe cannot pass by overriding its process exit code', async t => {
  const options = fixture(t, 'overridden.cjs', `
const test = require('node:test');
test('required probe', () => require('node:assert/strict').fail('probe failed'));
process.on('exit', () => { process.exitCode = 0; });
`);
  const result = await runSuite(process.execPath, ['--test-reporter=tap', 'overridden.cjs'], { ...options, format: 'tap' });
  assert.deepEqual([result.status, result.ok, result.countsComplete, result.passed, result.failed], [0, false, true, 0, 1]);
  assert.deepEqual(result.executedNames, ['required probe']);
  assert.deepEqual(result.passedNames, []);
  const suite = { file: 'overridden.cjs', group: 'native', format: 'tap', minimumCases: 1, requiredCases: ['required probe'], optionalCases: [] };
  assert.match(nativeEvidenceError(suite, result), /passing outcomes/);
  writeGroupReport(options.cwd, reportContext(options.cwd), 'native', [{ ...result, ...suite }], 1);
  const report = JSON.parse(fs.readFileSync(path.join(options.cwd, 'native.json')));
  assert.deepEqual([report.suites[0].exitStatus, report.suites[0].outcome, report.counts.failed], [0, 'failed', 1]);
});

test('a programmatic isolated Node run inside an in-process case owns none of the outer evidence', async t => {
  const options = fixture(t, 'outer.cjs', `
const { test, run } = require('node:test');
test('outer pass', async () => {
  for await (const event of run({ isolation: 'process', files: [require.resolve('./inner.cjs')] })) {}
  require('node:assert/strict').ok(require('node:fs').existsSync('inner-ran'));
});
`);
  fs.writeFileSync(path.join(options.cwd, 'inner.cjs'), `
require('node:test')('inner pass', () => require('node:fs').writeFileSync('inner-ran', 'yes'));
`);
  const result = await runSuite(process.execPath, ['--test', '--test-isolation=none', '--test-reporter=tap', 'outer.cjs'],
    { ...options, format: 'tap' });
  assert.deepEqual([result.status, result.ok, result.countsComplete, result.executedNames], [0, true, true, ['outer pass']]);
});

test('the Node evidence file stays reachable with a relative TMPDIR and a suite that changes directory', async t => {
  const options = fixture(t, 'chdir.cjs', `
process.chdir('another');
require('node:test')('in another cwd', () => {
  require('node:assert/strict').ok(require('node:path').isAbsolute(process.env.LLMOJ_NODE_TEST_EVENTS));
});
`);
  fs.mkdirSync(path.join(options.cwd, 'another'));
  const relative = path.relative(process.cwd(), options.cwd) || '.';
  t.mock.property(process, 'env', { ...process.env, TMPDIR: relative });
  const result = await runSuite(process.execPath, ['--test-reporter=tap', 'chdir.cjs'],
    { ...options, env: { ...options.env, TMPDIR: relative }, format: 'tap' });
  assert.deepEqual([result.ok, result.countsComplete, result.passedNames], [true, true, ['in another cwd']]);
});

test('reporter injection preserves every argument after the Node entry point', async t => {
  const options = fixture(t, 'forward.cjs', `
require('node:fs').writeFileSync('arguments.json', JSON.stringify(process.argv.slice(2)));
require('node:test')('forwarder', () => {});
`);
  fs.writeFileSync(path.join(options.cwd, 'preload.cjs'), '');
  for (const [prefix, forwarded] of [
    [['--test-reporter=tap'], ['--test-reporter=tap']],
    [['--conditions', 'development', '-r', './preload.cjs', '--test-reporter', 'tap', '--'],
      ['--test-reporter-destination', 'report.txt', '--test', '--test-reporter=spec', 'plain']]
  ]) {
    const result = await runSuite(process.execPath, [...prefix, 'forward.cjs', ...forwarded], { ...options, format: 'tap' });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.cwd, 'arguments.json'))), forwarded);
    assert.deepEqual([result.status, result.ok, result.passedNames], [0, true, ['forwarder']]);
    assert.deepEqual(result.command.slice(result.command.indexOf('forward.cjs') + 1), forwarded);
  }
});

test('default config files and dotenv reporters preserve the original log, exit status and forwarded argv', async t => {
  const options = fixture(t, 'forward.cjs', `
require('node:fs').writeFileSync('arguments.json', JSON.stringify(process.argv.slice(2)));
require('node:test')('configured case', () => {});
`);
  delete options.env.NODE_OPTIONS; // Let --env-file provide the Node options in that case.
  fs.writeFileSync(path.join(options.cwd, 'node.config.json'), '{}');
  fs.writeFileSync(path.join(options.cwd, 'custom.json'), JSON.stringify({ test: { 'test-reporter': 'tap' } }));
  fs.writeFileSync(path.join(options.cwd, 'opts'), 'NODE_OPTIONS=--test-reporter=tap\n');
  const humanResults = output => output.split('\n').filter(line => /^(TAP version|# Subtest:|(?:not )?ok |# (?:tests|pass|fail|skipped) )/.test(line));
  for (const prefix of [
    ['--test-reporter=tap', '--experimental-default-config-file'],
    ['--test-reporter=tap', '--experimental-config-file'],
    ['--env-file=opts'],
    ['--experimental-config-file=custom.json']
  ]) {
    const args = [...prefix, 'forward.cjs', '--test-reporter=tap'];
    const original = path.join(options.cwd, 'original.log');
    const fd = fs.openSync(original, 'w');
    let reference;
    try { reference = spawnSync(process.execPath, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', fd, fd] }); }
    finally { fs.closeSync(fd); }
    assert.ifError(reference.error);
    assert.equal(reference.status, 0);
    const forwarded = path.join(options.cwd, 'arguments.json');
    const expected = JSON.parse(fs.readFileSync(forwarded));
    assert.deepEqual(expected, ['--test-reporter=tap']);
    let output = '';
    const stdout = new Writable({ write(chunk, encoding, done) { output += chunk; done(); } });
    const measured = await runSuite(process.execPath, args, { ...options, stdout, format: 'tap' });
    assert.deepEqual([measured.status, measured.ok, measured.passedNames], [reference.status, true, ['configured case']], output);
    assert.deepEqual(JSON.parse(fs.readFileSync(forwarded)), expected);
    assert.deepEqual(humanResults(output), humanResults(fs.readFileSync(original, 'utf8')));
  }
});

function slowWorker(t) {
  const options = fixture(t, 'slow.cjs', `
const fs = require('node:fs');
const test = require('node:test');
test('finished first', () => {});
test('pending worker', async () => {
  const child = require('node:child_process').spawn(process.execPath, ['escape.cjs'], { detached: true, stdio: 'ignore' });
  fs.writeFileSync('ready.tmp', JSON.stringify({ worker: process.pid, escaped: child.pid, events: process.env.LLMOJ_NODE_TEST_EVENTS }));
  fs.renameSync('ready.tmp', 'ready.json');
  await new Promise(resolve => {
    const interval = setInterval(() => {
      if (fs.existsSync('returned')) { fs.writeFileSync('late-worker', 'late'); clearInterval(interval); resolve(); }
    }, 15);
    setTimeout(() => { clearInterval(interval); resolve(); }, 5000);
  });
});
`);
  fs.writeFileSync(path.join(options.cwd, 'escape.cjs'), `
const fs = require('node:fs');
const interval = setInterval(() => { if (fs.existsSync('returned')) { fs.writeFileSync('late-escape', 'late'); clearInterval(interval); } }, 15);
setTimeout(() => clearInterval(interval), 5000);
`);
  return options;
}

async function assertWorkerStopped(cwd) {
  const { worker, escaped, events } = JSON.parse(fs.readFileSync(path.join(cwd, 'ready.json')));
  fs.writeFileSync(path.join(cwd, 'returned'), '');
  for (const pid of [worker, escaped]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(fs.existsSync(path.dirname(events)), false);
  await delay(60);
  for (const file of ['late-worker', 'late-escape']) assert.equal(fs.existsSync(path.join(cwd, file)), false);
}

test('a 450 ms timeout reaps the file worker and its detached child before removing their evidence',
  { skip: process.platform !== 'linux' && 'requires Linux subreaper and session semantics' }, async t => {
    const options = slowWorker(t);
    const result = await runSuite(process.execPath, ['--test', '--test-reporter=tap', 'slow.cjs'],
      { ...options, format: 'tap', timeout: 450 });
    assert.deepEqual([result.ok, result.error?.code, result.countsComplete, result.passedNames],
      [false, 'ETIMEDOUT', false, ['finished first']]);
    await assertWorkerStopped(options.cwd);
  });

test('the Linux supervisor reaps a detached child when procfs cannot enumerate children',
  { skip: process.platform !== 'linux' && 'requires Linux subreaper semantics' }, t => {
    const options = fixture(t, 'no-proc.py', `
import os, runpy, sys, threading, time
from pathlib import Path
from unittest.mock import patch
supervise = runpy.run_path(sys.argv[1])['supervise']
original = Path.read_text
def without_children(path, *args, **kwargs):
    if str(path) == f'/proc/self/task/{os.getpid()}/children':
        raise FileNotFoundError(str(path))
    return original(path, *args, **kwargs)
def timeout():
    deadline = time.monotonic() + 4
    while not Path('ready').exists() and time.monotonic() < deadline:
        time.sleep(0.005)
    time.sleep(0.45)
    Path('stop').write_text('timeout')
threading.Thread(target=timeout, daemon=True).start()
with patch.object(Path, 'read_text', without_children), open('process.json', 'w+') as state:
    result = supervise(Path.cwd(), os.getppid(), [sys.executable, '-B', 'leader.py'], state)
assert result['cancelled'] == 'timeout', result
`);
    fs.writeFileSync(path.join(options.cwd, 'leader.py'), `
import subprocess, sys, time
subprocess.Popen([sys.executable, '-B', 'escape.py'], start_new_session=True)
time.sleep(5)
`);
    fs.writeFileSync(path.join(options.cwd, 'escape.py'), `
import os, time
from pathlib import Path
Path('ready').write_text(str(os.getpid()))
time.sleep(0.8)
Path('late').write_text('survived timeout')
time.sleep(0.4)
`);
    const supervisor = path.join(import.meta.dirname, 'suite-process.py');
    const child = spawnSync('/usr/bin/python3', ['-I', '-B', 'no-proc.py', supervisor],
      { cwd: options.cwd, env: options.env, stdio: ['ignore', 'ignore', 'inherit'], timeout: 8000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
    assert.equal(fs.existsSync(path.join(options.cwd, 'late')), false);
    const escaped = Number(fs.readFileSync(path.join(options.cwd, 'ready'), 'utf8'));
    assert.throws(() => process.kill(escaped, 0), { code: 'ESRCH' });
  });

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`runner ${signal} waits for its isolated worker and detached child and returns its partial evidence`,
    { skip: process.platform !== 'linux' && 'requires Linux subreaper and session semantics' }, async t => {
      const options = slowWorker(t);
      fs.writeFileSync(path.join(options.cwd, 'driver.mjs'), `
import fs from 'node:fs';
import { runSuite } from ${JSON.stringify(new URL('./suite-report.mjs', import.meta.url).href)};
const result = await runSuite(process.execPath, ['--test', '--test-reporter=tap', 'slow.cjs'], {
  cwd: process.cwd(), env: process.env, format: 'tap', timeout: 10000
});
fs.writeFileSync('result.json', JSON.stringify([result.ok, result.interrupted, result.countsComplete, result.passedNames]));
`);
      const driver = spawn(process.execPath, ['driver.mjs'], { cwd: options.cwd, env: options.env, stdio: 'ignore' });
      const ended = new Promise((resolve, reject) => {
        driver.on('error', reject);
        driver.on('close', (code, term) => resolve([code, term]));
      });
      t.after(async () => { if (driver.exitCode === null && !driver.signalCode) driver.kill(signal); await ended; });
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(path.join(options.cwd, 'ready.json')) && Date.now() < deadline) await delay(10);
      assert.ok(fs.existsSync(path.join(options.cwd, 'ready.json')), 'worker started');
      driver.kill(signal);
      assert.deepEqual(await ended, [null, signal]);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.cwd, 'result.json'))), [false, signal, false, ['finished first']]);
      await assertWorkerStopped(options.cwd);
    });
}

test('a failing TAP suite reports its executed cases and its skipped prerequisite', async t => {
  const options = fixture(t, 'checks.mjs', `
    import test from 'node:test';
    test('ran', () => {});
    test('needs a fixture', { skip: 'fixture is unavailable' }, () => {});
    test('also needs it', { skip: 'fixture is unavailable' }, () => {});
    test('failed', () => { throw new Error('fixture assertion'); });
  `);
  const args = ['--test', '--test-isolation=none', '--test-reporter=tap', 'checks.mjs'];
  const result = await runSuite(process.execPath, args, { ...options, format: 'tap' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 1);
  assert.equal(result.executed, 2);
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.reasons, ['fixture is unavailable']);

  const context = reportContext(options.cwd, { GITHUB_SHA: 'a'.repeat(40), GITHUB_JOB: 'code' });
  const command = result.command;
  assert.ok(command.includes('--test-reporter=tap'));
  assert.equal(command.at(-1), 'checks.mjs');
  const suite = { ...result, group: 'judge', file: 'checks.mjs', format: 'tap', command, durationMs: 10 };
  writeGroupReport(options.cwd, context, 'judge', [suite, { ...suite, group: 'backend' }], 1);
  const report = JSON.parse(fs.readFileSync(path.join(options.cwd, 'judge.json')));
  assert.deepEqual([report.group, report.job, report.node, report.platform, report.arch, report.sha],
    ['judge', 'code', process.version, process.platform, process.arch, 'a'.repeat(40)]);
  assert.equal(report.cwd, options.cwd);
  assert.deepEqual(report.command, [process.execPath, ...process.execArgv, ...process.argv.slice(1)]);
  assert.deepEqual([report.complete, report.plannedSuites], [true, 1]);
  assert.deepEqual(report.counts, { executed: 2, passed: 1, failed: 1, skipped: 2 });
  assert.deepEqual(report.suites, [{ file: 'checks.mjs', format: 'tap', command, durationMs: 10, outcome: 'failed',
    exitStatus: 1, ...report.counts, countsComplete: true, skips: [
      { name: 'needs a fixture', reason: 'fixture is unavailable' }, { name: 'also needs it', reason: 'fixture is unavailable' }
    ] }]);
});

test('run evidence uses the checkout SHA when available and unknown in an extracted tree without Git', t => {
  const { cwd } = fixture(t, 'empty', '');
  assert.equal(reportContext(cwd, { PATH: cwd }).sha, 'unknown');
  const sha = 'b'.repeat(40);
  fs.writeFileSync(path.join(cwd, 'git'), `#!/bin/sh\n[ "$*" = "rev-parse --verify HEAD" ] && echo ${sha}\n`, { mode: 0o755 });
  assert.equal(reportContext(cwd, { PATH: cwd }).sha, sha);
});

test('the explicit Native plan runs the compiled probes and both delegated units', () => {
  assert.ok(!Object.hasOwn(suiteGroups, 'native')); // pnpm test stays portable.
  const plan = planSuites(suiteGroups, ['native'], true);
  assert.equal(plan.length, 9);
  const scoring = plan.find(suite => suite.file.endsWith('/testcaseResources.test.cjs'));
  assert.equal(scoring.requiredCases.filter(name => name.includes('52.5 and round to 53')).length, 6);
  assert.ok(scoring.requiredCases.some(name => name.includes('independent fixed-point decimal calculation')));
  assert.deepEqual(plan.filter(suite => suite.asRoot).map(suite => [suite.file, suite.program]), [
    ['packages/simple-sandbox/demo/demo.js', 'systemd-run'], ['apps/judge/test/launcher-server.root.cjs', 'systemd-run']
  ]);
  for (const suite of plan.filter(suite => suite.asRoot)) assert.ok(suite.args.includes('--property=Delegate=cpu memory pids'));
  const checker = plan.find(suite => suite.file.endsWith('/builtin.test.cjs'));
  assert.deepEqual(checker.args, ['--test-reporter=tap', checker.file]);
  assert.deepEqual(checker.optionalCases, ['optional (prlimit): a check without descriptors rejects and cleans up']);
});

test('verbose unittest reports skipped tests and class setup separately from executed tests', async t => {
  const options = fixture(t, 'checks.py', `
import unittest
class Checks(unittest.TestCase):
    def test_ran(self): pass
    @unittest.skip('optional fixture')
    def test_skipped(self): pass
class Missing(unittest.TestCase):
    @classmethod
    def setUpClass(cls): raise unittest.SkipTest('class fixture')
    def test_case(self): pass
unittest.main()
`);
  const result = await runSuite('python3', ['-B', 'checks.py', '-v'], { ...options, format: 'python' });
  assert.equal(result.ok, true);
  assert.equal(result.executed, 1);
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.reasons, ['optional fixture', 'class fixture']);
});

test('a standalone host harness can report a missing fixture without claiming to execute cases', async t => {
  const options = fixture(t, 'host.cjs', "console.log('SKIP: needs an isolated socket');");
  const result = await runSuite(process.execPath, ['host.cjs'], { ...options, format: 'script' });
  assert.equal(result.ok, true);
  assert.equal(result.executed, 0);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.reasons, ['needs an isolated socket']);
});

test('a silent successful command supplies no case evidence, even in standalone script mode', async t => {
  const options = fixture(t, 'empty.cjs', '');
  const result = await runSuite(process.execPath, ['empty.cjs'], { ...options, format: 'script' });
  assert.deepEqual([result.status, result.ok, result.executed, result.passed, result.countsComplete], [0, false, 0, 0, false]);
});

test('a Python fixture error and a case failure keep the passed and expected-failure counts accurate', async t => {
  const options = fixture(t, 'broken.py', `
import unittest
class BrokenSetup(unittest.TestCase):
    @classmethod
    def setUpClass(cls): raise ValueError('broken fixture')
    def test_case(self): pass
class Checks(unittest.TestCase):
    def test_ok(self): pass
    @unittest.expectedFailure
    def test_known(self): self.fail()
    def test_failed(self): self.fail()
unittest.main()
`);
  const result = await runSuite('python3', ['-B', 'broken.py', '-v'], { ...options, format: 'python' });
  assert.deepEqual([result.ok, result.executed, result.passed, result.failed, result.skipped], [false, 4, 2, 2, 0]);
});

for (const [status, action] of [['failed', "self.fail('mismatch')"], ['skipped', "self.skipTest(f'reason {i}')"]]) {
  test(`two ${status} Python subtests have separate counts from their one method`, async t => {
    const options = fixture(t, 'subtests.py', `
import unittest
class Checks(unittest.TestCase):
    def test_pair(self):
        for i in range(2):
            with self.subTest(i=i): ${action}
unittest.main()
`);
    const result = await runSuite('python3', ['-B', 'subtests.py', '-v'], { ...options, format: 'python' });
    const failing = status === 'failed';
    assert.deepEqual([result.ok, result.countsComplete], [!failing, true]);
    assert.deepEqual([result.executed, result.passed, result.failed, result.skipped],
      [1, failing ? 0 : 1, failing ? 1 : 0, 0]);
    assert.deepEqual(result.subtests, { executed: failing ? 2 : 0, passed: 0, failed: failing ? 2 : 0, skipped: failing ? 0 : 2 });
    assert.deepEqual(result.skips, failing ? [] : [0, 1].map(i => ({
      name: `test_pair (__main__.Checks.test_pair) (i=${i})`, reason: `reason ${i}`, scope: 'subtest'
    })));

    writeGroupReport(options.cwd, reportContext(options.cwd), 'deploy', [
      { ...result, file: 'subtests.py', group: 'deploy', format: 'python' }
    ], 1);
    const report = JSON.parse(fs.readFileSync(path.join(options.cwd, 'deploy.json')));
    assert.deepEqual(report.subtests, result.subtests);
    assert.deepEqual(report.suites[0].subtests, result.subtests);
    assert.deepEqual([report.complete, report.counts.executed, report.counts.failed], [true, 1, failing ? 1 : 0]);
  });
}

test('successful Python subtests include cases omitted from verbose unittest output', async t => {
  const options = fixture(t, 'passes.py', `
import unittest
class Checks(unittest.TestCase):
    def test_all(self):
        for i in range(3):
            with self.subTest(i=i): self.assertTrue(True)
unittest.main()
`);
  const result = await runSuite('python3', ['-B', 'passes.py', '-v'], { ...options, format: 'python' });
  assert.deepEqual([result.ok, result.executed, result.passed], [true, 1, 1]);
  assert.deepEqual(result.subtests, { executed: 3, passed: 3, failed: 0, skipped: 0 });
});

test('an interrupted unittest keeps its finished method and named skip in the incomplete report', async t => {
  const options = fixture(t, 'interrupted.py', `
import os, unittest
class Checks(unittest.TestCase):
    def test_1_pass(self): pass
    @unittest.skip('fixture offline')
    def test_2_needs_fixture(self): pass
    def test_3_exits(self): os._exit(3)
unittest.main()
`);
  const result = await runSuite('python3', ['-B', 'interrupted.py', '-v'], { ...options, format: 'python' });
  assert.deepEqual([result.ok, result.status, result.countsComplete], [false, 3, false]);
  writeGroupReport(options.cwd, reportContext(options.cwd), 'deploy', [
    { ...result, file: 'interrupted.py', group: 'deploy', format: 'python' }
  ], 1);
  const report = JSON.parse(fs.readFileSync(path.join(options.cwd, 'deploy.json')));
  assert.deepEqual(report.counts, { executed: 1, passed: 1, failed: 0, skipped: 1 });
  assert.deepEqual([report.complete, report.suites[0].countsComplete, report.suites[0].exitStatus], [false, false, 3]);
  assert.deepEqual(report.suites[0].skips, [{ name: 'test_2_needs_fixture (__main__.Checks.test_2_needs_fixture)', reason: 'fixture offline' }]);
});

test('a nested Python TextTestRunner keeps its usual log and counts only the two outer methods', async t => {
  const options = fixture(t, 'nested.py', `
import unittest
class Outer(unittest.TestCase):
    def test_nested(self):
        class Inner(unittest.TestCase):
            def test_inside(self): pass
        result = unittest.TextTestRunner(verbosity=2).run(Inner('test_inside'))
        self.assertTrue(result.wasSuccessful())
    def test_other(self): pass
unittest.main()
`);
  let output = '';
  const stdout = new Writable({ write(chunk, encoding, done) { output += chunk; done(); } });
  const result = await runSuite('python3', ['-B', 'nested.py', '-v'], { ...options, stdout, format: 'python' });
  assert.deepEqual([result.status, result.ok, result.countsComplete, result.executed, result.passed, result.failed, result.skipped],
    [0, true, true, 2, 2, 0, 0]);
  assert.match(output, /test_inside.*\.\.\. ok/);
  assert.match(output, /Ran 1 test in /);
  assert.match(output, /Ran 2 tests in /);
});

test('unittest.main inside a handled ImportError records the completed Python method', async t => {
  const options = fixture(t, 'handled.py', `
import unittest
class Checks(unittest.TestCase):
    def test_passes(self): pass
try:
    raise ImportError('optional extension unavailable')
except ImportError:
    unittest.main()
`);
  const result = await runSuite('python3', ['-B', 'handled.py', '-v'], { ...options, format: 'python' });
  assert.deepEqual([result.status, result.ok, result.countsComplete, result.executed, result.passed, result.failed, result.skipped],
    [0, true, true, 1, 1, 0, 0]);
});

test('an interrupted Python method keeps its finished subtest and contributes no method outcome', async t => {
  const options = fixture(t, 'interrupt-subtest.py', `
import unittest
class Checks(unittest.TestCase):
    def test_1_pass(self): pass
    def test_2_partial(self):
        with self.subTest(part=1): self.fail('completed subtest')
        raise KeyboardInterrupt
unittest.main()
`);
  const result = await runSuite('python3', ['-B', 'interrupt-subtest.py', '-v'], { ...options, format: 'python' });
  assert.deepEqual([result.ok, result.countsComplete, result.executed, result.passed, result.failed, result.skipped],
    [false, false, 1, 1, 0, 0]);
  assert.deepEqual(result.subtests, { executed: 1, passed: 0, failed: 1, skipped: 0 });
});

for (const [mode, flags, termination, status] of [
  ['in-process', ['--test', '--test-isolation=none'], 'process.exit(3)', 3],
  ['in-process', ['--test', '--test-isolation=none'], "process.kill(process.pid, 'SIGKILL')", 'SIGKILL'],
  ['isolated file', ['--test'], 'process.exit(3)', 1],
  ['isolated file', ['--test'], "process.kill(process.pid, 'SIGKILL')", 1]
]) {
  test(`completed Node outcomes survive ${termination} in the next ${mode} case`, async t => {
    const options = fixture(t, 'interrupted.cjs', `
const { test } = require('node:test');
test('passed', () => {});
test('optional', { skip: 'unavailable' }, () => {});
test('interrupted', () => { ${termination}; });
`);
    const result = await runSuite(process.execPath, [...flags, '--test-reporter=tap', 'interrupted.cjs'],
      { ...options, format: 'tap' });
    assert.deepEqual([result.status, result.countsComplete, result.executed, result.passed, result.failed, result.skipped],
      [status, false, 1, 1, 0, 1]);
    assert.deepEqual(result.executedNames, ['passed']);
    assert.deepEqual(result.skips, [{ name: 'optional', reason: 'unavailable' }]);
  });
}

test('a setup hook printing indented YAML and TAP leaves the five real architecture cases intact', async t => {
  const options = fixture(t, 'noisy.cjs', `
require('node:test').before(() => {
  console.log('  ---');
  console.error('not ok 98 - from ordinary output # SKIP fictitious');
});
`);
  let output = '';
  const stdout = new Writable({ write(chunk, encoding, done) { output += chunk; done(); } });
  const file = path.resolve(import.meta.dirname, '../../apps/judge/src/architecture.test.cjs');
  const result = await runSuite(process.execPath, ['--require', './noisy.cjs', '--test', '--test-isolation=none',
    '--test-reporter=tap', file], { ...options, stdout, format: 'tap' });
  assert.match(output, /^  ---$/m);
  assert.match(output, /not ok 98 - from ordinary output/);
  assert.match(output, /^# pass 5$/m);
  assert.deepEqual([result.status, result.ok, result.countsComplete, result.passed, result.failed, result.skipped], [0, true, true, 5, 0, 0]);
  assert.equal(new Set(result.executedNames).size, 5);
  assert.deepEqual(result.skips, []);
});

for (const [mode, flags] of [['process isolation', ['--test']], ['in-process', ['--test', '--test-isolation=none']], ['direct', []]]) {
  test(`the ${mode} Node suite owns its outcomes when its subprocess also runs node:test`, async t => {
    const options = fixture(t, 'outer.cjs', `
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
test('outer pass', () => {
  // fork-style inherited reporter options in direct mode, plain child process in an isolated worker.
  const nestedFile = process.execArgv.includes('--test') || process.env.NODE_TEST_CONTEXT === 'child-v8';
  const flags = nestedFile ? ['--require', './stdout.cjs'] : process.execArgv;
  const child = spawnSync(process.execPath, [...flags, 'inner.cjs'], { stdio: 'inherit' });
  assert.equal(child.status, 0);
});
test('outer optional', { skip: 'outer reason' }, () => {});
`);
    fs.writeFileSync(path.join(options.cwd, 'inner.cjs'), `
const { test } = require('node:test');
test('inner pass', () => {});
test('inner optional', { skip: 'inner reason' }, () => {});
`);
    // Some restricted Linux environments classify the inherited socket as an unknown handle,
    // giving Node a no-op stdout. Keep the authentic isolated worker's V8 stream on its real fd.
    fs.writeFileSync(path.join(options.cwd, 'stdout.cjs'), `
if (process.stdout.constructor === require('node:stream').Writable)
  Object.defineProperty(process, 'stdout', { value: require('node:fs').createWriteStream(null, { fd: 1, autoClose: false }) });
`);
    let output = '';
    const stdout = new Writable({ write(chunk, encoding, done) { output += chunk; done(); } });
    const result = await runSuite(process.execPath, [...flags, '--require', './stdout.cjs', '--test-reporter=tap', 'outer.cjs'],
      { ...options, stdout, format: 'tap' });
    assert.match(output, /inner pass/);
    assert.ok(result.ok, output);
    assert.deepEqual([result.countsComplete, result.executed, result.passed, result.failed, result.skipped], [true, 1, 1, 0, 1]);
    assert.deepEqual(result.executedNames, ['outer pass']);
    assert.deepEqual(result.skips, [{ name: 'outer optional', reason: 'outer reason' }]);
    const noMatch = await runSuite(process.execPath, [...flags, '--require', './stdout.cjs', '--test-reporter=tap',
      '--test-name-pattern=does not match', 'outer.cjs'], { ...options, stdout, format: 'tap' });
    assert.deepEqual([noMatch.ok, noMatch.countsComplete, noMatch.executed, noMatch.executedNames], [true, true, 0, []]);
  });
}
test('node --test on one file retains its default reporter and records the actual named cases', async t => {
  const options = fixture(t, 'plain.cjs', `
const { test } = require('node:test');
test('first plain case', () => {});
test('second plain case', () => {});
`);
  let output = '';
  const stdout = new Writable({ write(chunk, encoding, done) { output += chunk; done(); } });
  const args = ['--test', 'plain.cjs'];
  const result = await runSuite(process.execPath, args, { ...options, stdout, format: 'tap' });
  assert.deepEqual([result.ok, result.executedNames], [true, ['first plain case', 'second plain case']]);
  const original = path.join(options.cwd, 'plain.log');
  const fd = fs.openSync(original, 'w');
  try {
    assert.equal(spawnSync(process.execPath, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', fd, fd] }).status, 0);
  } finally { fs.closeSync(fd); }
  const withoutTiming = log => log.replaceAll(/\([\d.]+ms\)/g, '(elapsed)').replaceAll(/duration_ms [\d.]+/g, 'duration_ms elapsed');
  assert.equal(withoutTiming(output), withoutTiming(fs.readFileSync(original, 'utf8')));

  output = '';
  const inherited = await runSuite(process.execPath, ['--test', '--test-isolation=none', 'plain.cjs'],
    { ...options, env: { ...options.env, NODE_OPTIONS: '--test-reporter=tap' }, stdout, format: 'tap' });
  assert.deepEqual([inherited.ok, inherited.executedNames], [true, result.executedNames]);
  assert.match(output, /^TAP version 13$/m);
});

test('an earlier failing setup hook in an isolated worker preserves both failed case outcomes', async t => {
  const options = fixture(t, 'cases.cjs', `const test = require('node:test'); test('one', () => {}); test('two', () => {});`);
  fs.writeFileSync(path.join(options.cwd, 'setup.cjs'),
    "if (process.env.NODE_TEST_CONTEXT === 'child-v8') require('node:test').before(() => { throw new Error('setup failed'); });");
  const result = await runSuite(process.execPath, ['--require', './setup.cjs', '--test', '--test-reporter=tap', 'cases.cjs'],
    { ...options, format: 'tap' });
  assert.deepEqual([result.status, result.countsComplete, result.failed, result.executedNames], [1, true, 2, ['one', 'two']]);
});

test('a delegated Node command records through the unit environment and keeps its original log', async t => {
  const options = fixture(t, 'probe.cjs', "require('node:test')('unit case', () => {});");
  const launcher = path.join(options.cwd, 'systemd-run');
  // Model the service manager's environment boundary and its ExecStart PID without requiring root.
  fs.writeFileSync(launcher, `#!/bin/sh
unset LLMOJ_NODE_TEST_EVENTS LLMOJ_NODE_TEST_PARENT
while [ "\${1#--setenv=}" != "$1" ]; do export "\${1#--setenv=}"; shift; done
export SYSTEMD_EXEC_PID=$$
exec "$@"
`, { mode: 0o700 });
  const args = ['--setenv=LLMOJ_REQUIRE_NATIVE=1', process.execPath, '--test-reporter=tap', 'probe.cjs'];
  const result = await runSuite(launcher, args, { ...options, format: 'tap' });
  assert.deepEqual([result.ok, result.executedNames], [true, ['unit case']]);
});
