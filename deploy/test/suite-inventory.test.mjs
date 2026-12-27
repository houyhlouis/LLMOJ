import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nativeEvidenceError, planSuites, suiteGroups } from './run-tests.mjs';
import { reportContext, runSuite, writeGroupReport } from './suite-report.mjs';
import { requiredDatabaseConfigs } from './setup-community-ci.mjs';
import { missingRequiredServices, SUITE_EXCLUSIONS, validateSuiteInventory } from './suite-inventory.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

function fixture(t, files = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'llmoj-suite-inventory-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const file of files) {
    const absolute = path.join(directory, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, '');
  }
  return directory;
}

function runnerFixture(t, registered) {
  const directory = fixture(t, [...Object.values(registered).flat(), ...Object.keys(SUITE_EXCLUSIONS)]);
  for (const name of ['run-tests.mjs', 'suite-inventory.mjs', 'setup-community-ci.mjs']) {
    const file = path.join('deploy/test', name);
    fs.copyFileSync(path.join(root, file), path.join(directory, file));
  }
  // Use the real report collector with its reporter modules from this checkout.
  fs.writeFileSync(path.join(directory, 'deploy/test/suite-report.mjs'),
    `export * from ${JSON.stringify(new URL('./suite-report.mjs', import.meta.url).href)};\n`);
  return directory;
}

async function readNativeCases(cwd, suite, options = {}) {
  const env = { ...process.env, NODE_OPTIONS: '', LLMOJ_REQUIRE_NATIVE: '1', ...options };
  delete env.NODE_TEST_CONTEXT;
  delete env.HYHOJ_TEST_CHECKER_BINARY;
  let output = '';
  const stdout = new Writable({ write(chunk, encoding, done) { output += chunk; done(); } });
  // Run the exact Node command inside the unit without requiring systemd for the portable fixture.
  const args = suite.delegatedDirectory ? suite.args.slice(suite.args.indexOf(process.execPath) + 1) : suite.args;
  const result = await runSuite(process.execPath, args, { cwd, env, stdout, format: suite.format });
  return { result, output };
}

test('a filtered checker wrapper with positive counts still needs all registered real-checker names', async () => {
  const plan = planSuites(suiteGroups, ['native'], true);
  const wrapper = plan.find(suite => suite.file.endsWith('/builtin.test.cjs'));
  const { result, output } = await readNativeCases(root, wrapper, {
    NODE_OPTIONS: '--test-skip-pattern="^required native:"'
  });
  assert.ok(result.ok && result.executed > 0, output);
  assert.equal(result.executed + result.skipped, 7);
  assert.ok(result.executedNames.includes('a batch which runs out of time mid-comparison defers exactly once to isolation'));
  assert.ok(result.skips.every(skip => wrapper.optionalCases.includes(skip.name)));
  const realCheckerCases = ['required native: the checker program judges as testlib reports',
    'required native: checks leave no descriptors or processes behind',
    "required native: regeneration preserves the ordinary judge's comparison and verdicts",
    'required native: bounded comparison batches equal the isolated checker, including messages and scores'];
  assert.equal(nativeEvidenceError(wrapper, result), 'Missing required native cases: ' + realCheckerCases.join(', '));
  assert.ok(result.executedNames.includes('checker arguments'));
  assert.deepEqual(wrapper.requiredCases.filter(name => name.startsWith('required native:')), realCheckerCases);
  const missing = wrapper.requiredCases.filter(name => !result.executedNames.includes(name));
  assert.deepEqual(missing, realCheckerCases);
  assert.equal(nativeEvidenceError(wrapper, result, true), undefined);
  for (const name of realCheckerCases) {
    const others = wrapper.requiredCases.filter(candidate => candidate !== name);
    assert.equal(nativeEvidenceError(wrapper, { ...result, executed: others.length, passed: others.length,
      executedNames: others, passedNames: others }),
      'Missing required native cases: ' + name);
  }
});

test('CI refuses inherited test selectors, enforces each group count, and accepts ordinary Node options', t => {
  const registered = validateSuiteInventory(root, suiteGroups);
  const coverage = 'apps/backend/src/ai/ai-coverage.test.cjs';
  const frontend = 'packages/frontend/test/one.test.cjs';
  const directory = runnerFixture(t, { ...registered, ai: [coverage], frontend: [frontend] });
  // Run the actual AI coverage suite with its installed dependencies in an otherwise tiny AI group.
  fs.writeFileSync(path.join(directory, coverage), `require(${JSON.stringify(path.join(root, coverage))});\n`);
  fs.writeFileSync(path.join(directory, frontend), "require('node:test')('renders a page', () => {});\n");
  const env = { PATH: process.env.PATH, TMPDIR: directory, LLMOJ_TEST_NO_SUDO: '1' };
  for (const variable of requiredDatabaseConfigs(['ai'])) env[variable] = 'unused-by-the-coverage-suite';
  const report = group => JSON.parse(fs.readFileSync(path.join(directory, 'deploy/verification/test-runs', group + '.json')));
  function run(args, options, expected) {
    const log = path.join(directory, 'runner.log');
    const fd = fs.openSync(log, 'w');
    let child;
    try {
      child = spawnSync(process.execPath, ['deploy/test/run-tests.mjs', ...args], {
        cwd: directory, env: { ...env, NODE_OPTIONS: options }, stdio: ['ignore', fd, fd]
      });
    } finally { fs.closeSync(fd); }
    assert.ifError(child.error);
    assert.equal(child.status, expected, fs.readFileSync(log, 'utf8'));
  }
  for (const [options, flag] of [
    ['--test-name-pattern="absent case"', '--test-name-pattern'],
    ['--test-skip-pattern "^required native:"', '--test-skip-pattern'],
    ['"--test_only"', '--test-only']
  ]) {
    run(['--ci', 'ai', 'judge'], options, 1);
    for (const group of ['ai', 'judge']) {
      const evidence = report(group);
      assert.equal(evidence.complete, false);
      assert.deepEqual([evidence.counts.executed, evidence.suites], [0, []]);
      assert.ok(evidence.error.includes(flag) && evidence.error.includes('NODE_OPTIONS'), evidence.error);
    }
  }
  // Local test selection can still match one real case or intentionally match none.
  for (const [pattern, count] of [['low-weight subtask', 1], ['no such AI case', 0]]) {
    run(['ai'], `--test-name-pattern="${pattern}"`, 0);
    const evidence = report('ai');
    assert.deepEqual([evidence.complete, evidence.counts.executed, evidence.suites[0].outcome], [true, count, 'passed']);
  }
  run(['--ci', 'ai'], '--title="runner --test-only" --no-warnings', 0);
  assert.ok(report('ai').counts.executed > 0);

  fs.writeFileSync(path.join(directory, coverage), "require('node:test')('optional', { skip: 'fixture unavailable' }, () => {});\n");
  run(['--ci', 'ai', 'frontend'], '', 1);
  const empty = report('ai'), other = report('frontend');
  assert.deepEqual([empty.complete, empty.counts.executed, empty.counts.skipped], [false, 0, 1]);
  assert.match(empty.error, /Required CI group ai did not execute any test cases/);
  assert.deepEqual(empty.suites[0].skips, [{ name: 'optional', reason: 'fixture unavailable' }]);
  assert.deepEqual([other.complete, other.counts.executed, other.suites[0].outcome], [true, 1, 'passed']);
});

test('the built checker contributes all 21 passing cases to the native artifact', async t => {
  if (!fs.existsSync(path.join(root, 'apps/judge/build/Release/builtin_checker')) && process.env.LLMOJ_REQUIRE_NATIVE !== '1')
    return t.skip('requires the built checker (pnpm build:native)');
  const plan = planSuites(suiteGroups, ['native'], true);
  const checker = plan.find(suite => suite.file.endsWith('/smoke-test.mjs'));
  const { result, output } = await readNativeCases(root, checker);
  assert.equal(result.ok, true, output);
  assert.equal(nativeEvidenceError(checker, result), undefined);
  const directory = fixture(t, []);
  writeGroupReport(directory, reportContext(root), 'native', [{ ...checker, ...result }], plan.length);
  const report = JSON.parse(fs.readFileSync(path.join(directory, 'native.json')));
  assert.deepEqual(report.counts, { executed: 21, passed: 21, failed: 0, skipped: 0 });
  assert.deepEqual(report.suites.map(suite => [suite.file, suite.passed, suite.countsComplete]), [[checker.file, 21, true]]);
});

test('the native checker reports all 21 distinct outcomes when the executable is absent', async t => {
  const suite = planSuites(suiteGroups, ['native'], true).find(entry => entry.file.endsWith('/smoke-test.mjs'));
  const files = [suite.file, path.join(path.dirname(suite.file), 'tokens.test.mjs')];
  const directory = fixture(t, files);
  for (const file of files) fs.copyFileSync(path.join(root, file), path.join(directory, file));
  const { result, output } = await readNativeCases(directory, suite);
  assert.deepEqual([result.status, result.executed, result.passed, result.failed, result.skipped], [1, 21, 0, 21, 0]);
  const names = Array.from(output.matchAll(/^not ok \d+ - (.+)$/gm), match => match[1]);
  assert.equal(new Set(names).size, 21);
  assert.deepEqual(new Set(result.executedNames), new Set(suite.requiredCases));
  assert.equal(names.filter(name => name.startsWith('tokens: ')).length, 15);
  assert.equal(names.filter(name => name.startsWith('floats: ')).length, 2);
  assert.equal(names.filter(name => name.startsWith('lines: ')).length, 1);
  assert.equal(names.filter(name => name.startsWith('integers: ')).length, 2);
  assert.ok(names.includes('invalid checker arguments receive a usage error'));
});

test('no native suite can pass on silence and a partial checker suite cannot satisfy the native plan', async t => {
  const plan = planSuites(suiteGroups, ['native'], true);
  for (const suite of plan) {
    assert.equal(suite.format, 'tap');
    assert.ok(suite.args.includes('--test-reporter=tap'), suite.file);
    assert.equal(new Set(suite.requiredCases).size, suite.requiredCases.length, suite.file);
    assert.ok(suite.optionalCases.every(name => !suite.requiredCases.includes(name)), suite.file);
  }
  const demo = plan.find(suite => suite.file.endsWith('/demo.js'));
  const checker = plan.find(suite => suite.file.endsWith('/smoke-test.mjs'));
  const directory = fixture(t, [demo.file, checker.file]);
  const { result: silent } = await readNativeCases(directory, demo);
  assert.equal(silent.status, 0);
  assert.equal(silent.executed, 0);
  for (const suite of plan) assert.match(nativeEvidenceError(suite, silent), /complete native results/);

  const file = path.join(directory, checker.file);
  const required = checker.requiredCases;
  async function record(names) {
    fs.writeFileSync(file, "import test from 'node:test';\n" + names.map(name => `test(${JSON.stringify(name)}, () => {});`).join('\n'));
    const { result } = await readNativeCases(directory, checker);
    assert.deepEqual([result.ok, result.executed, result.passed], [true, names.length, names.length]);
    return result;
  }
  assert.equal(required.length, 21);
  const twenty = required.slice(0, -1);
  assert.match(nativeEvidenceError(checker, await record(twenty)), /at least 21 cases, got 20/);
  const arbitrary = await record(Array.from({ length: 21 }, (_, i) => `unrelated case ${i}`));
  assert.equal(nativeEvidenceError(checker, arbitrary), 'Missing required native cases: ' + required.join(', '));
  const substitution = await record([...twenty, 'unrelated comparison']);
  assert.equal(nativeEvidenceError(checker, substitution), 'Missing required native cases: ' + required.at(-1));
  const all = await record(required);
  assert.equal(nativeEvidenceError(checker, all), undefined);
  assert.match(nativeEvidenceError(checker, { ...all, executedNames: [] }), /named outcome for every/);
  assert.match(nativeEvidenceError(checker, { ...all, countsComplete: false }), /complete native results/);
  // Totals alone cannot stand in for the checker's individual verdicts.
  fs.writeFileSync(file, "console.log('TAP version 13\\n1..21\\n# tests 21\\n# pass 21\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0');\n");
  const { result: footerOnly } = await readNativeCases(directory, checker);
  assert.deepEqual([footerOnly.ok, footerOnly.countsComplete, footerOnly.executed], [false, false, 0]);
  assert.match(nativeEvidenceError(checker, footerOnly), /complete native results/);
});

test('all source trees are checked for unregistered test files', t => {
  const directory = fixture(t, ['backend/one.test.cjs', 'elsewhere/.nested/new.test.py']);
  assert.throws(() => validateSuiteInventory(directory, { backend: ['backend/*.test.cjs'] }, {}),
    /Unregistered test file: elsewhere\/\.nested\/new\.test\.py/);
});

test('every file has exactly one registration, including overlaps within a group and with exclusions', t => {
  const name = 'backend/one.test.cjs';
  const directory = fixture(t, [name]);
  for (const groups of [{ backend: [name], ai: [name] }, { backend: ['backend/*.test.cjs', name] }])
    assert.throws(() => validateSuiteInventory(directory, groups, {}), /Multiple registrations for backend\/one\.test\.cjs/);
  assert.throws(() => validateSuiteInventory(directory, { backend: [name] }, { [name]: 'Host fixture.' }),
    /Multiple registrations for backend\/one\.test\.cjs/);
});

test('exclusions need a written reason and stale selectors and exclusions are errors', t => {
  const file = 'only.root.cjs';
  const directory = fixture(t, [file]);
  assert.throws(() => validateSuiteInventory(directory, {}, { [file]: '  ' }), /Exclusion needs a reason: only\.root\.cjs/);
  const exclusions = { [file]: 'The Native job runs this inside its delegated unit.' };
  assert.deepEqual(validateSuiteInventory(directory, {}, exclusions), {});
  assert.throws(() => validateSuiteInventory(directory, { judge: ['removed/*.test.mjs'] }, exclusions),
    /selector matches no suite: removed/);
  assert.throws(() => validateSuiteInventory(directory, {}, { ...exclusions, 'removed.root.cjs': 'Root fixture.' }),
    /Excluded file not found in the inventory: removed\.root\.cjs/);
});

test('discovery covers nonstandard entry points, ignores generated and vendor copies and sorts filenames', t => {
  const files = ['new/test/first.cjs', 'python/test_sample.py', '.github/tools/workflow.test.mjs',
    'scripts/host.integration.mjs', 'new/test/second.test.cjs'];
  const directory = fixture(t, [...files, 'node_modules/dep/extra.test.js', 'apps/judge/vendor/testlib/extra.test.py',
    'backend/dist/unit.test.js', 'build/nested/extra.root.cjs', 'runtime/test/dependency.cjs', '.dev-stack/tmp/fixture.test.js']);
  assert.deepEqual(validateSuiteInventory(directory, { all: ['**/test/*.cjs', ...files.slice(1, 4)] }, {}),
    { all: files.toSorted() });
});

test('the requested groups require the same database variables CI provisions and the backend requires Redis', t => {
  const directory = fixture(t);
  const env = { PATH: directory };
  assert.deepEqual(missingRequiredServices(['judge', 'wiki', 'frontend'], env), []);
  assert.deepEqual(missingRequiredServices(['ai'], env),
    ['HYHOJ_AI_TEST_DB_CONFIG', 'LLMOJ_AI_ATTACHMENT_TEST_DB_CONFIG', 'LLMOJ_AI_BUDGET_TEST_DB_CONFIG', 'LLMOJ_AI_JOB_ACTION_TEST_DB_CONFIG',
      'LLMOJ_AI_MANIFEST_TEST_DB_CONFIG', 'LLMOJ_AI_SCHEDULER_TEST_DB_CONFIG', 'LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG', 'LLMOJ_OPERATIONS_TEST_DB_CONFIG']);
  assert.deepEqual(missingRequiredServices(['deploy'], env),
    ['HYHOJ_COMMUNITY_SCHEMA_TEST_DB_CONFIG', 'LLMOJ_FAKE_TEST_DB_CONFIG', 'LLMOJ_SCHEMA_TEST_DB_CONFIG',
      'LIBREOJ_ADMIN_TEST_SOCKET', 'LLMOJ_MINIO_BINARY']);
  const backend = requiredDatabaseConfigs(['backend']);
  assert.ok(backend.includes('HYHOJ_COUNT_TEST_DB_CONFIG'));
  assert.ok(backend.includes('LLMOJ_SESSION_REVOCATION_TEST_DB_CONFIG'));
  assert.ok(backend.includes('LLMOJ_PROBLEM_PACKAGE_TEST_DB_CONFIG'));
  assert.ok(backend.includes('LLMOJ_PROBLEM_LIFECYCLE_TEST_DB_CONFIG'));
  assert.ok(backend.includes('LLMOJ_PROBLEM_STATEMENT_TEST_DB_CONFIG'));
  assert.ok(backend.includes('LLMOJ_SUBMISSION_OPERATION_TEST_DB_CONFIG'));
  assert.ok(backend.includes('LLMOJ_CONTEST_CLARIFICATION_TEST_DB_CONFIG'));
  const services = ['redis-server', 'LLMOJ_REGISTRATION_TEST_DATABASE', 'LLMOJ_MINIO_BINARY'];
  assert.deepEqual(missingRequiredServices(['backend'], env), [...backend, ...services]);
  for (const name of backend) env[name] = 'synthetic-config';
  assert.deepEqual(missingRequiredServices(['backend'], env), services);
  env.LLMOJ_REGISTRATION_TEST_DATABASE = 'synthetic-registration';
  env.LLMOJ_MINIO_BINARY = path.join(directory, 'minio');
  fs.writeFileSync(env.LLMOJ_MINIO_BINARY, '', { mode: 0o600 });
  assert.deepEqual(missingRequiredServices(['backend'], env), ['redis-server', 'LLMOJ_MINIO_BINARY']);
  fs.chmodSync(env.LLMOJ_MINIO_BINARY, 0o755);
  fs.writeFileSync(path.join(directory, 'redis-server'), '#!/bin/sh\n[ "$1" = "--version" ]\n', { mode: 0o755 });
  assert.deepEqual(missingRequiredServices(['backend'], env), []);
});

test('the real runner owns every repository suite and CI provisions its MariaDB configuration', () => {
  const registered = validateSuiteInventory(root, suiteGroups);
  for (const name of ['ai-attachment-review.test.cjs','ai-attachment-review.mariadb.test.cjs','ai-test-plan.test.cjs','ai-generation-estimate.test.cjs'])
    assert.ok(registered.ai.includes('apps/backend/src/ai/' + name), name);
  assert.ok(registered.deploy.includes('deploy/test/ai-import-audit.test.mjs'));
  assert.ok(registered.deploy.includes('deploy/test/problem-authoring-schema.test.mjs'));
  for (const name of ['config/config-privacy.test.cjs', 'group/group-discussion-counts.mariadb.test.cjs',
    'problem-type/common/checker.test.cjs', 'contest/contest-admission.mariadb.test.cjs',
    'problem/problem-statement.mariadb.test.cjs'])
    assert.ok(registered.backend.includes('apps/backend/src/' + name), name);
  for (const [group, files] of Object.entries(registered)) {
    const required = requiredDatabaseConfigs([group]);
    for (const file of files) {
      const suite = fs.readFileSync(path.join(root, file), 'utf8');
      for (const [, variable] of suite.matchAll(/\bprocess\.env\.([A-Z0-9_]+_DB_CONFIG)\b/g))
        assert.ok(required.includes(variable), `${file} needs CI to provision ${variable} for ${group}`);
    }
  }
});

test('the runner fails before starting suites on inventory errors or missing CI services', t => {
  const registered = validateSuiteInventory(root, suiteGroups);
  // Leave the suites empty in this copy. Even a regressed preflight cannot run a real service here.
  const directory = runnerFixture(t, registered);
  const env = { PATH: directory, LLMOJ_TEST_NO_SUDO: '1' };
  function failedOutput(argv) {
    const log = path.join(directory, 'preflight.log');
    const fd = fs.openSync(log, 'w');
    let result;
    try {
      result = spawnSync(process.execPath, ['deploy/test/run-tests.mjs', ...argv], { cwd: directory, env, stdio: ['ignore', fd, fd] });
    } finally {
      fs.closeSync(fd);
    }
    const output = fs.readFileSync(log, 'utf8');
    assert.equal(result.status, 1, result.error?.message || output);
    return output;
  }
  function failure(argv) {
    const output = failedOutput(argv);
    assert.doesNotMatch(output, /^▶ |^Summary$/m);
    return output;
  }
  assert.match(failure(['--ci', 'ai']), /CI setup missing: .*HYHOJ_AI_TEST_DB_CONFIG/);
  const reportDirectory = path.join(directory, 'deploy/verification/test-runs');
  const preflight = JSON.parse(fs.readFileSync(path.join(reportDirectory, 'ai.json')));
  assert.match(preflight.error, /HYHOJ_AI_TEST_DB_CONFIG/);
  assert.equal(preflight.complete, false);
  assert.deepEqual(preflight.suites, []);
  for (const name of requiredDatabaseConfigs(['backend'])) env[name] = 'synthetic-unused-path';
  assert.match(failure(['--ci', 'backend']), /CI setup missing: redis-server, LLMOJ_REGISTRATION_TEST_DATABASE, LLMOJ_MINIO_BINARY/);
  assert.match(failure(['--ci', 'deploy']), /LIBREOJ_ADMIN_TEST_SOCKET, LLMOJ_MINIO_BINARY/);
  fs.writeFileSync(path.join(directory, 'redis-server'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  env.LLMOJ_MINIO_BINARY = process.execPath;
  assert.match(failure(['--ci', 'backend']), /^CI setup missing: LLMOJ_REGISTRATION_TEST_DATABASE$/m);
  env.LLMOJ_REGISTRATION_TEST_DATABASE = 'synthetic-unused-path';
  delete env.LLMOJ_MINIO_BINARY;
  assert.match(failure(['--ci', 'backend']), /^CI setup missing: LLMOJ_MINIO_BINARY$/m);
  env.LLMOJ_MINIO_BINARY = process.execPath;
  // Exercise the real CI exit status for a promised case that skipped despite a successful process.
  fs.writeFileSync(path.join(directory, 'deploy/test/suite-report.mjs'), `
export { nodeOptionWords, reportContext, writeGroupReport } from ${JSON.stringify(new URL('./suite-report.mjs', import.meta.url).href)};
export async function runSuite(program, args) {
  const skips = args.at(-1).endsWith('file-sealing.minio.test.cjs') ? [{ name: 'MinIO case', reason: 'missing fixture' }] : [];
  return { ok: true, status: 0, command: [program, ...args], countsComplete: true, executed: 1, passed: 1,
    failed: 0, skipped: skips.length, skips, reasons: skips.map(s => s.reason) };
}
`);
  const report = failedOutput(['--ci', 'backend']);
  assert.match(report, /FAIL {2}apps\/backend\/src\/file\/file-sealing.minio.test.cjs/);
  assert.match(report, /Promised service cases must execute without skips/);
  const evidence = JSON.parse(fs.readFileSync(path.join(reportDirectory, 'backend.json')));
  const service = evidence.suites.find(suite => suite.file.endsWith('file-sealing.minio.test.cjs'));
  assert.equal(service.outcome, 'failed');
  assert.deepEqual(service.skips, [{ name: 'MinIO case', reason: 'missing fixture' }]);
  assert.deepEqual(service.command, [process.execPath, '--test', '--test-isolation=none', '--test-reporter=tap', service.file]);
  fs.writeFileSync(path.join(directory, 'stray.test.cjs'), '');
  for (const args of [['wiki'], ['--ci', 'wiki']])
    assert.match(failure(args), /Unregistered test file: stray\.test\.cjs/);
});
