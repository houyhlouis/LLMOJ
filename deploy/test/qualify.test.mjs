import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dispatchCorpus, withIsolatedJudge } from '../../apps/judge/qualify.mjs';
import { qualificationCases } from '../qualification-corpus.mjs';
import { buildCorpusReport, main, qualify, rootfsIdentity, validateCorpus } from '../qualify.mjs';

const require = createRequire(new URL('../../apps/judge/package.json', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const image = { rootfsId: sha('recipe'), rootfsSha256: sha('archive') };
const revision = { status: 'verified', commit: 'a'.repeat(40), treeSha256: sha('tree'), judgeProgramSha256: sha('judge') };
const host = { os: 'ubuntu 24.04', cpu: 'fixture cpu', node: 'v24.21.0', go: 'go1.26.8' };
const metadata = { revision, architecture: 'amd64', command: 'bash deploy/qualify.sh --json', ...image, host, elapsedMs: 1000 };
const fakeRows = architecture => qualificationCases(architecture).map(({ id, expected }) =>
  ({ id, elapsedMs: 1, actual: structuredClone(expected) }));

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'llmoj-corpus-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('portable fixtures agree across both families and cover every rootfs language and checker protocol', () => {
  const amd = qualificationCases('amd64');
  const arm = qualificationCases('arm64');
  const portable = row => row.architecture === 'portable';
  assert.deepEqual(amd.filter(portable), arm.filter(portable));
  assert.equal(new Set(amd.map(row => row.id)).size, amd.length);
  const languages = JSON.parse(fs.readFileSync(new URL('../sandbox/languages.json', import.meta.url), 'utf8'));
  assert.deepEqual(new Set(amd.filter(portable).map(row => row.submissionContent.language).filter(Boolean)),
    new Set(Object.keys(languages)));
  for (const [cases, target, expected] of [[amd, 'amd64', 'Accepted'], [arm, 'arm64', 'CompilationError']]) {
    const only = cases.filter(row => !portable(row));
    assert.equal(only.length, 4);
    assert.deepEqual(new Set(only.map(row => row.submissionContent.compileAndRunOptions.compiler)),
      new Set(['gcc', 'clang', 'g++', 'clang++']));
    for (const row of only) {
      assert.equal(row.architecture, target);
      assert.equal(row.submissionContent.compileAndRunOptions.m, '32');
      assert.equal(row.expected.verdict, expected);
      if (target === 'arm64') assert.equal(row.expected.requiresX86, true);
    }
  }
  const checkerCases = name => amd.filter(row => row.id.startsWith(name + '-')).map(row => row.expected.verdict);
  for (const protocol of ['testlib', 'domjudge', 'hustoj', 'qduoj', 'legacy', 'lemon', 'integers', 'floats'])
    assert.deepEqual(checkerCases(protocol), ['Accepted', 'WrongAnswer', 'JudgementFailed']);
  for (const protocol of ['lines', 'tokens', 'binary']) assert.deepEqual(checkerCases(protocol), ['Accepted', 'WrongAnswer']);
  const row = id => amd.find(item => item.id === id);
  assert.deepEqual(row('weighted-sum').expected, { verdict: 'PartiallyCorrect', score: 88, subtasks: [87.5] });
  assert.deepEqual(row('group-min').expected.subtasks, [37.5]);
  assert.deepEqual(row('group-mul').expected.subtasks, [14.0625]);
  assert.deepEqual(row('positive-unlocks').expected.subtasks, [0.05, 80]);
  assert.deepEqual(row('zero-skips').expected.subtasks, [0, 0]);
  assert.deepEqual(row('grader-stage-two-wrong').expected.runs, ['Accepted', 'WrongAnswer']);
  assert.equal(row('grader').judgeInfo.grader.filename, 'grader.cpp');
  assert.equal(row('run-twice').judgeInfo.manager.interface, 'run-twice');
  assert.equal(row('interactive').judgeInfo.interactor.interface, 'stdio');
  for (const name of ['linked-interaction', 'two-entry']) {
    assert.equal(row(name).judgeInfo.grader.filename, 'grader.cpp');
    assert.equal(row(name).judgeInfo.extraSourceFiles.cpp['api.h'], 'published-header.h');
    assert(!row(name).submissionContent.code.includes('main'));
  }
  assert.deepEqual(checkerCases('constructive'), ['Accepted', 'Accepted', 'WrongAnswer', 'WrongAnswer']);
  assert.deepEqual(row('two-entry-wrong').expected.runs, ['Accepted', 'WrongAnswer']);
  assert.deepEqual(row('run-twice-wrong').expected.runs, ['Accepted', 'WrongAnswer']);
  assert.equal(row('linked-wrong').expected.verdict, 'WrongAnswer');
  assert.equal(row('file-io').judgeInfo.fileIo.inputFilename, 'numbers.in');
  assert.deepEqual(['time-limit', 'memory-limit', 'output-limit', 'compile-error'].map(id => row(id).expected.verdict),
    ['TimeLimitExceeded', 'MemoryLimitExceeded', 'OutputLimitExceeded', 'CompilationError']);
});

test('the worker receives no live key, endpoint, cache, work or AI paths and cleans up after a failure', async t => {
  const installed = temporary(t);
  const sentinel = path.join(installed, 'existing-file');
  fs.writeFileSync(sentinel, 'keep');
  const original = { key: 'private', serverUrl: 'https://private.invalid', downloadEndpointOverride: 'https://private.invalid',
    dataStore: installed, binaryCacheStore: installed, taskWorkingDirectories: [installed], aiRunnerSocket: sentinel,
    aiGeneratedDirectory: installed, sandbox: { rootfs: '/fixture', user: 'sandbox', syscallFilter: true } };
  for (const fail of [true, false]) {
    let directory;
    const run = withIsolatedJudge(original, async config => {
      assert.equal(JSON.stringify(config).includes('private'), false);
      assert.equal(JSON.stringify(config).includes(installed), false);
      assert.equal(config.downloadEndpointOverride, null);
      assert.equal(config.aiRunnerSocket, null);
      assert.deepEqual(config.sandbox, original.sandbox);
      directory = path.dirname(config.dataStore);
      fs.mkdirSync(config.dataStore);
      fs.writeFileSync(path.join(config.dataStore, 'new'), 'qualification');
      if (fail) throw new Error('fixture');
      return 0;
    });
    if (fail) await assert.rejects(run, /fixture/);
    else assert.equal(await run, 0);
    assert.ok(directory);
    assert.equal(fs.existsSync(directory), false);
    assert.deepEqual(fs.readdirSync(installed), ['existing-file']);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  }
  original.sandbox.syscallFilter = false;
  await assert.rejects(withIsolatedJudge(original, assert.fail), /syscall filtering/);
});

test('submission tasks pin actual file bytes and a real answer ZIP, and only terminal verdict data leaves the worker', async t => {
  const directory = temporary(t);
  const cases = qualificationCases('arm64');
  const ids = new Set();
  let answers = 0;
  const rows = await dispatchCorpus('arm64', directory, async task => {
    const fixture = cases[ids.size];
    ids.add(task.taskId);
    assert.equal(task.type, 'Submission');
    assert.equal(task.extraInfo.problemType, fixture.problemType);
    for (const [name, uuid] of Object.entries(task.extraInfo.testData)) {
      const bytes = fs.readFileSync(path.join(directory, uuid));
      assert.equal(bytes.toString(), fixture.files[name]);
      assert.equal(task.fileHashes[uuid], sha(bytes));
    }
    if (fixture.problemType === 'SubmitAnswer') {
      const { url, uuid } = task.extraInfo.file;
      assert.match(url, /^data:application\/zip;base64,/);
      const bytes = Buffer.from(url.split(',')[1], 'base64');
      assert.equal(task.fileHashes[uuid], sha(bytes));
      const archive = await require('unzipper').Open.buffer(bytes);
      assert.equal(archive.files[0].path, 'sum.txt');
      assert.equal((await archive.files[0].buffer()).toString(), '42\n');
      answers++;
    }
    const { verdict, score, subtasks, runs } = fixture.expected;
    task.reportProgressRaw({ progressType: 'Running', score: 0 });
    task.reportProgressRaw({ progressType: 'Finished', status: verdict, score,
      compile: { message: 'private x86-64 judge' }, systemMessage: 'private',
      subtasks: subtasks?.map(value => ({ score: value })), testcaseResult: { hidden: {
        runs: runs?.map(status => ({ status })), input: 'private', output: 'private' } } });
  });
  assert.equal(answers, 2);
  assert.equal(ids.size, cases.length);
  assert.ok(!JSON.stringify(rows).includes('private'));
  const report = buildCorpusReport({ ...metadata, architecture: 'arm64' }, rows);
  assert.deepEqual(validateCorpus(report).counts, { executed: cases.length, passed: cases.length, failed: 0, skipped: 0 });
  await assert.rejects(dispatchCorpus('amd64', directory, async () => {}), /Incomplete submission/);
});

test('evidence must match this exact checklist, score, options and architecture even if the input claims it passed', () => {
  const report = buildCorpusReport(metadata, fakeRows('amd64'));
  const fixture = validateCorpus(JSON.parse(JSON.stringify(report)));
  assert.equal(fixture.passed, true);
  for (const mutate of [
    copy => copy.cases.pop(),
    copy => { copy.cases[1] = copy.cases[0]; },
    copy => { copy.cases[0].options.secret = 'hidden'; },
    copy => { copy.cases[0].expected.score = copy.cases[0].actual.score = 99; },
    copy => { copy.cases[0].actual.verdict = 'WrongAnswer'; },
    copy => { copy.cases.find(row => row.id === 'positive-unlocks').actual.subtasks[0] = 0; },
    copy => { copy.cases.find(row => row.id === 'grader').actual.runs.pop(); },
    copy => { copy.cases[0].elapsedMs = -1; },
    copy => { copy.command += ' --private'; },
    copy => { copy.revision.status = 'unknown'; },
    copy => { copy.architecture = 'arm64'; },
    copy => { copy.counts.skipped = 1; }
  ]) {
    const altered = structuredClone(fixture);
    mutate(altered);
    assert.throws(() => validateCorpus(altered));
  }
});

test('the command verifies both ends of the run, reports mismatches and withholds diagnostics', async () => {
  let runs = 0;
  const rows = fakeRows('amd64');
  const services = { verify: async () => revision, image: async () => image, host: () => host, arch: 'x64',
    sandbox: async () => { runs++; return { architecture: 'amd64', rootfsId: image.rootfsId, rows }; } };
  const lines = [];
  const invoke = (args, overrides = {}) =>
    main(args, options => qualify(options, { ...services, ...overrides }), value => lines.push(value));
  assert.equal(await invoke(['--bad-option']), 2);
  assert.equal(await invoke(['--json'], { verify: async () => ({ status: 'unknown' }) }), 1);
  assert.equal(runs, 0);
  let checks = 0;
  assert.equal(await invoke(['--json'], { verify: async () => checks++ ? { ...revision, commit: 'b'.repeat(40) } : revision }), 1);
  assert.equal(checks, 2);
  assert.equal(await invoke(['--json'], { image: async () => ({ ...image, rootfsId: sha('different') }) }), 1);
  assert.equal(await invoke(['--json'], { sandbox: async () => { throw new Error('private'); } }), 1);
  assert.equal(await invoke(['--ci', '--json']), 0);
  const report = validateCorpus(JSON.parse(lines.at(-1)));
  assert.equal(report.command, 'node deploy/qualify.mjs --ci --json');
  assert.equal(await invoke([]), 0);
  assert.match(lines.at(-1), /passed in/);
  rows[0].actual.verdict = 'WrongAnswer';
  rows[0].actual.score = 0;
  rows[0].actual.systemMessage = 'private';
  assert.equal(await invoke(['--json']), 1);
  const failure = JSON.parse(lines.at(-1));
  assert.equal(failure.counts.failed, 1);
  assert.equal(failure.cases[0].passed, false);
  assert.equal(await invoke([]), 1);
  assert.ok(lines.some(line => /^FAIL .*WrongAnswer.*expected .*Accepted/.test(line)));
  assert.ok(!lines.join('').includes('private'));
});

test('the archive digest comes from bytes, while an installed recipe alone never certifies an archive', async t => {
  const directory = temporary(t);
  const recipe = path.join(directory, 'runtime/sandbox-rootfs/etc');
  fs.mkdirSync(recipe, { recursive: true });
  fs.writeFileSync(path.join(recipe, 'libreoj-rootfs-id'), image.rootfsId + '\n');
  assert.deepEqual(await rootfsIdentity(directory), { ...image, rootfsSha256: null });
  assert.throws(() => buildCorpusReport({ ...metadata, command: 'node deploy/qualify.mjs --ci --json',
    rootfsSha256: null }, fakeRows('amd64')));
  const archive = path.join(directory, 'runtime/sandbox-archives', 'rootfs-' + image.rootfsId + '.tar.gz');
  fs.mkdirSync(path.dirname(archive));
  fs.writeFileSync(archive, 'archive');
  fs.writeFileSync(archive + '.sha256', image.rootfsSha256 + '  ' + path.basename(archive) + '\n');
  assert.deepEqual(await rootfsIdentity(directory), image);
  fs.appendFileSync(archive, 'changed');
  await assert.rejects(rootfsIdentity(directory));
});

test('each Native job stages an architecture-matched image and requires a valid real-judge result', () => {
  const workflow = require('js-yaml').load(fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const { native } = workflow.jobs;
  assert.deepEqual(native.strategy.matrix.include.map(item => item.architecture), ['amd64', 'arm64']);
  const step = id => native.steps.find(item => item.id === id);
  assert.match(step('recipe').run, /ARCHITECTURE=.*matrix\.architecture/);
  assert.match(step('stage-image').run, /unshare --net.*\n.*build\.sh stage/);
  assert.match(step('corpus').run, /deploy\/qualify.mjs --ci --json/);
  assert.match(step('corpus').run, /validateCorpus\(/);
  assert.equal(step('corpus').if, undefined);
  assert.equal(step('corpus')['continue-on-error'], undefined);
  const upload = native.steps.at(-1);
  assert.equal(upload.if, 'always()');
  assert.ok(path.matchesGlob('runtime/verification/test-runs/corpus.json', upload.with.path));
  for (const id of ['recipe', 'stage-image', 'corpus']) {
    const syntax = spawnSync('bash', ['-n', '-c', step(id).run.replace(/\$\{\{[^}]+\}\}/g, 'value')],
      { stdio: 'ignore', timeout: 5000 });
    assert.equal(syntax.status, 0, 'Invalid command in ' + id);
  }
  const wrapper = new URL('../qualify.sh', import.meta.url);
  assert.equal(spawnSync('bash', [wrapper.pathname, '--unexpected'], { stdio: 'ignore', timeout: 5000 }).status, 2);
});
