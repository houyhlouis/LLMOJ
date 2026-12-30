const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require('reflect-metadata');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    experimentalDecorators: true, emitDecoratorMetadata: true }
}).outputText, filename);
const { HackService } = require('./hack.service.ts');
const { CodeLanguageService } = require('../code-language/code-language.service.ts');
const { HackEntity, HackProblemEntity } = require('./hack.entity.ts');
const { ProblemDataVersionEntity } = require('../problem/problem-data-version.entity.ts');
const { SubmissionJudgingService } = require('../submission/submission-judging.service.ts');
const { ContestVirtualParticipationEntity } = require('../contest/contest-virtual-participation.entity.ts');
const { UserEntity } = require('../user/user.entity.ts');
const { createHash } = require('node:crypto');
const { hackTargetFingerprint } = require('../submission/submission-fingerprint.ts');
const { FileEntity } = require('../file/file.entity.ts');
const { DeferredFileDeletionEntity } = require('../problem/deferred-file-deletion.entity.ts');
const { SubmissionService } = require('../submission/submission.service.ts');

function fixture(repositories = new Map()) {
  const store = new Map(), user = { id: 7 }, problem = { id: 42, type: 'Traditional' }, calls = { content: 0 };
  const options = { compiler: 'g++', std: 'c++17', O: '2', m: '64' };
  const submission = { id: 10, problemId: 42, status: 'Accepted', taskId: null };
  const result = { completion: { taskId: 'judging-attempt-A', judgedAt: '2026-01-01T00:00:00.000Z' } };
  const content = { language: 'cpp', code: 'int main(){return 0;}', compileAndRunOptions: options };
  let configure = true, view = true;
  const service = Object.create(HackService.prototype);
  Object.assign(service, {
    db: { getRepository: entity => {
      if (repositories.has(entity)) return repositories.get(entity);
      if (entity === UserEntity) return { findOneBy: async () => user };
      assert.equal(entity, HackProblemEntity);
      return { findOneBy: async ({ problemId }) => store.get(problemId), save: async value => {
        store.set(value.problemId, structuredClone(value)); return value;
      }};
    } },
    privileges: { userHasPrivilege: async () => true, permissionDecision: async () => configure },
    problems: { findProblemById: async () => problem, userHasPermission: async () => true,
      getProblemJudgeInfo: async () => [{ subtasks: [] }], getProblemFiles: async () => [] },
    submissions: { findSubmissionById: async () => submission,
      getSubmissionDetail: async () => { calls.content++; return { content, result }; } },
    submissionAccess: { userHasPermission: async () => view, userHasTeamResourceAccess: async () => true },
    languages: new CodeLanguageService(), files: {}
  });
  service.problemAccess = service.problemFiles = service.problemTags = service.problems;
  service.problemLocks = { lockProblemById: (_id, _mode, work) => work(problem) };
  service.problems.getProblemPreprocessedJudgeInfo = (...args) => service.problems.getProblemJudgeInfo(...args);
  service.submissionJudging = Object.assign(Object.create(SubmissionJudgingService.prototype), {
    lockService: { lock: (_key, work) => work() }, problemLocks: { lockProblemById: (_id, _mode, work) => work(problem) },
    submissionRepository: { manager: {}, findOneBy: ({ id }) => service.submissions.findSubmissionById(id) },
    problemService: service.problems, problemFiles: service.problemFiles,
    problemDataVersionService: { findById: id => service.db.getRepository(ProblemDataVersionEntity).findOneBy({ id }) }
  });
  return { service, user, problem, submission, content, options, calls, store, result,
    denyConfigure: () => configure = false, denyView: () => view = false };
}

test('virtual submissions are ineligible Hack targets even for managers after the run', async () => {
  const f = fixture();
  Object.assign(f.submission, { contestId: 3, submitterId: 5, submitTime: new Date(5000) });
  f.service.contestAccess = { get: async () => ({ contest: { id: 3 }, manager: true, virtualRun: null }) };
  f.service.contestSubmissions = { submissionDetail: async () => ({}) };
  f.service.db.manager = { getRepository: entity => {
    assert.equal(entity, ContestVirtualParticipationEntity);
    return { existsBy: async where => {
      assert.equal(where.contestId, 3);
      assert.equal(where.userId, 5);
      assert.deepEqual([where.startTime.type, where.endTime.type], ['lessThanOrEqual', 'moreThan']);
      assert.equal(where.startTime.value, f.submission.submitTime);
      assert.equal(where.endTime.value, f.submission.submitTime);
      return true;
    } };
  } };
  for (const result of [() => f.service.eligibility(f.user, 10), () => f.service.create(f.user, { submissionId: 10 })])
    await assert.rejects(result, error => error.getResponse().error === 'VIRTUAL_HACK_TARGET');
  assert.equal(await f.service.taskAuthorised({ hackerId: 7, submissionId: 10 }), false);
  f.service.contestAccess.get = async () => ({ virtualRun: { startTime: new Date() } });
  await assert.rejects(f.service.create(f.user, { submissionId: 10 }), /Hacks are unavailable during virtual participation/);
  assert.equal(await f.service.canView(f.user, { submissionId: 10 }), false);
  await assert.rejects(f.service.canView(f.user, { submissionId: 10 }, true), /Hacks are unavailable/);
});

test('managers can save STD code and options without a reference submission ID', async () => {
  const f = fixture();
  await f.service.saveConfig(f.user, { problemId: 42, standardCode: f.content.code, standardLanguage: 'cpp',
    standardCompileAndRunOptions: f.options, validatorCode: 'int main(){}', validatorLanguage: 'cpp' });
  const stored = f.store.get(42);
  assert.equal(stored.referenceSubmissionId, 0);
  assert.deepEqual(stored.standardContent, { ...f.content, fileIo: null });
  assert.equal(f.calls.content, 0);
  assert.equal((await f.service.config(f.user, 42)).standardCode, f.content.code);
});
test('STD source and compilation options must pass language validation', async () => {
  const f = fixture(), request = { problemId: 42, standardCode: 'code', standardLanguage: 'cpp',
    standardCompileAndRunOptions: { ...f.options, compiler: 'arbitrary-shell' }, validatorCode: 'validator', validatorLanguage: 'cpp' };
  await assert.rejects(f.service.saveConfig(f.user, request), /compilation options/);
  await assert.rejects(f.service.saveConfig(f.user, { ...request, standardLanguage: 'shell' }), /language/);
  assert.equal(f.store.size, 0);
});
test('setting a submission as STD copies accepted source, options and provenance', async () => {
  const f = fixture();
  const result = await f.service.useSubmissionReference(f.user, 10);
  assert.equal(result.problemId, 42);
  assert.equal(result.validatorRequired, true);
  assert.equal(f.store.get(42).referenceSubmissionId, 10);
  assert.deepEqual(f.store.get(42).standardContent, { ...f.content, fileIo: null });
  f.content.code = 'changed later';
  assert.equal(f.store.get(42).standardContent.code, 'int main(){return 0;}');
});
test('reference actions do not bypass denied manager or submission-code access', async () => {
  for (const deny of ['denyConfigure', 'denyView']) {
    const f = fixture(); f[deny]();
    await assert.rejects(f.service.useSubmissionReference(f.user, 10));
    assert.equal(f.calls.content, 0); assert.equal(f.store.size, 0);
  }
  const f = fixture(); f.denyConfigure();
  await assert.rejects(f.service.config(f.user, 42));
  await assert.rejects(f.service.saveConfig(f.user, { problemId: 42 }));
});
test('pending, rejected, invalidated and nontraditional sources cannot become STD', async () => {
  for (const state of ['Pending', 'WrongAnswer', 'Fake', 'Hacked', 'CompilationError']) {
    const f = fixture(); f.submission.status = state;
    await assert.rejects(f.service.useSubmissionReference(f.user, 10), /accepted submission/);
    assert.equal(f.store.size, 0);
  }
  const f = fixture(); f.problem.type = 'SubmitAnswer';
  await assert.rejects(f.service.useSubmissionReference(f.user, 10), /traditional/);
});
test('formal validator import verifies the immutable generator profile hash', async () => {
  const f = fixture(), source = '#include <iostream>\nint main(){}';
  f.service.problems.getProblemFiles = async () => [{ filename: 'formal-validator.cpp', uuid: 'source' }];
  const profile = { validatorFile: 'formal-validator.cpp', validatorSha256: createHash('sha256').update(source).digest('hex') };
  f.service.problems.getProblemJudgeInfo = async () => [{ selfEval: profile }];
  f.service.files.downloadFileToPath = async (_uuid, destination) => fs.promises.writeFile(destination, source);
  await f.service.useSubmissionReference(f.user, 10);
  assert.equal(f.store.get(42).validatorCode, source);
  profile.validatorSha256 = '0'.repeat(64);
  await assert.rejects(f.service.formalValidator(42), /validator changed/);
});
test('stored code references survive later source rejudges but stay protected as targets', async () => {
  const f = fixture(); f.store.set(42, { problemId: 42, validatorCode: 'validator', validatorLanguage: 'cpp' }); await f.service.useSubmissionReference(f.user, 10);
  f.submission.status = 'WrongAnswer';
  assert.deepEqual(await f.service.standardContent(f.store.get(42)), { ...f.content, fileIo: null });
  f.submission.status = 'Accepted';
  assert.equal((await f.service.eligibility(f.user, 10)).reason, 'The trusted reference cannot be hacked');
});

test('manual STD stdin/stdout is explicit and independent of formal problem file I/O', async () => {
  const f = fixture();
  const formalIo = { inputFilename: 'formal.in', outputFilename: 'formal.out' };
  f.service.problems.getProblemJudgeInfo = async () => [{ fileIo: formalIo }];
  await f.service.saveConfig(f.user, { problemId: 42, standardCode: f.content.code, standardLanguage: 'cpp',
    standardCompileAndRunOptions: f.options, standardFileIo: null, validatorCode: 'validator', validatorLanguage: 'cpp' });
  assert.equal(f.store.get(42).standardContent.fileIo, null);
  assert.equal((await f.service.config(f.user, 42)).standardFileIo, null);
  const customIo = { inputFilename: '中文 输入.in', outputFilename: '中文 答案.out' };
  await f.service.saveConfig(f.user, { problemId: 42, standardCode: f.content.code, standardLanguage: 'cpp',
    standardCompileAndRunOptions: f.options, standardFileIo: customIo, validatorCode: 'validator', validatorLanguage: 'cpp' });
  assert.deepEqual(f.store.get(42).standardContent.fileIo, customIo);
  assert.deepEqual((await f.service.config(f.user, 42)).standardFileIo, customIo);
});

test('copied references preserve ordinary formal I/O or contest submission filenames', async () => {
  const f = fixture();
  const formalIo = { inputFilename: '.输入.in', outputFilename: '_答案.out' };
  f.service.problems.getProblemJudgeInfo = async () => [{ fileIo: formalIo }];
  await f.service.useSubmissionReference(f.user, 10);
  assert.deepEqual(f.store.get(42).standardContent.fileIo, formalIo);
  Object.assign(f.submission, { contestId: 8, contestInputFilename: '比赛 输入.in', contestOutputFilename: '比赛 答案.out' });
  const contestIo = { inputFilename: f.submission.contestInputFilename, outputFilename: f.submission.contestOutputFilename };
  await f.service.useSubmissionReference(f.user, 10);
  assert.deepEqual(f.store.get(42).standardContent.fileIo, contestIo);
  f.submission.contestInputFilename = 'later.in';
  assert.deepEqual(await f.service.referenceFileIo(f.store.get(42)), contestIo);
  f.submission.contestInputFilename = '';
  f.submission.contestOutputFilename = '';
  await f.service.useSubmissionReference(f.user, 10);
  assert.equal(f.store.get(42).standardContent.fileIo, null);
});

const ioNames = stem => ({ inputFilename: stem + '.in', outputFilename: stem + '.out' });

function editedTargetFixture() {
  const repositories = new Map();
  const f = fixture(repositories);
  const { service, problem, submission } = f;
  const retained = {
    id: 9, problemId: problem.id, problemType: problem.type,
    judgeInfo: {
      fileIo: ioNames('old'), timeLimit: 1000, memoryLimit: 128,
      subtasks: [{ scoringType: 'Sum', testcases: [{ inputFile: '1.in', outputFile: '1.ans' }] }],
      checker: { type: 'custom', interface: 'testlib', language: 'cpp', compileAndRunOptions: f.options, filename: 'checker.cpp' }
    },
    testData: [{ filename: 'checker.cpp', uuid: 'checker-A' }, { filename: '1.in', uuid: 'input' }, { filename: '1.ans', uuid: 'answer' }]
  };
  repositories.set(ProblemDataVersionEntity, { findOneBy: ({ id }) => id === retained.id ? retained : null });
  repositories.set(ContestVirtualParticipationEntity, { existsBy: () => false });
  service.db.manager = { getRepository: service.db.getRepository };
  Object.assign(submission, { submitterId: 8, submitTime: new Date(1000), score: 100, problemDataVersionId: retained.id });
  const live = structuredClone(retained);
  live.judgeInfo.fileIo = ioNames('new');
  live.testData[0].uuid = 'checker-B';
  service.problems.getProblemJudgeInfo = service.problems.getProblemPreprocessedJudgeInfo = () => [live.judgeInfo];
  service.problemFiles.getProblemFiles = () => live.testData;
  const standard = { ...f.content, code: 'int main(){return 1-1;}', fileIo: ioNames('reference') };
  f.store.set(problem.id, { problemId: problem.id, referenceSubmissionId: 0, standardContent: standard,
    validatorCode: 'int main(){}', validatorLanguage: 'cpp' });

  const hacks = [], queued = [];
  repositories.set(HackEntity, {
    countBy: () => hacks.length, createQueryBuilder: () => ({ where() { return this; }, getCount: () => hacks.length }),
    create: row => Object.assign(new HackEntity(), row),
    save(row) {
      row.id = hacks.length + 1;
      hacks.push(structuredClone(row));
      return row;
    },
    findOneBy: ({ taskId, id }) => hacks.find(row => id ? row.id === id : row.taskId === taskId),
    update: (where, fields) => {
      const row = hacks.find(hack => typeof where === 'number' ? hack.id === where : hack.id === where.id && hack.taskId === where.taskId);
      if (row) Object.assign(row, fields);
    }
  });
  service.locks = { lock: (_key, work) => work() };
  Object.assign(service.submissionJudging, {
    lockService: service.locks, problemLocks: { lockProblemById: (_id, _mode, work) => work(problem) },
    submissionRepository: { manager: service.db.manager, findOneBy: ({ id }) => service.submissions.findSubmissionById(id) }
  });
  const registered = new Set(retained.testData.map(file => file.uuid));
  const removed = [{ uuid: 'checker-A' }];
  service.files.fileExistsInMinio = async () => true;
  service.db.transaction = async (_isolation, write) => write({
    findOne(_entity, { where, lock }) { assert.equal(lock.mode, 'pessimistic_read'); return where; },
    find(entity, {where:{uuid},lock}) {
      assert.equal(lock.mode,"pessimistic_read");
      if (entity===DeferredFileDeletionEntity) return removed;
      assert.equal(entity,FileEntity);
      return uuid.value.filter(id=>registered.has(id)).map(uuid=>({uuid}));
    },
    insert: (_entity,rows)=>assert.ok(rows.every(row=>registered.has(row.uuid))),
    delete: (_entity,where)=>assert.ok(where.taskId),
    save: row => repositories.get(HackEntity).save(row),
    update: (entity, id, fields) => repositories.get(entity).update(id, fields)
  });
  service.queue = { cancel: (taskId, manager) => {
    assert.equal(typeof manager.update, 'function');
    const job = queued.find(row => row.taskId === taskId);
    job.canceled = true;
  }, enqueue: (taskId, type, priority, manager) => {
    assert.equal(typeof manager.save, 'function');
    queued.push({ taskId, type, priority });
  }, notifyJobsAvailable() {} };
  return {
    ...f, hacks, queued, registered, retained, repositories,
    async challenge() {
      const { id } = await service.create(f.user, { submissionId: submission.id, inputData: '1\n' });
      const saved = hacks.find(row => row.id === id);
      assert.equal(queued.length, 1);
      const [job] = queued;
      assert.deepEqual([job.type, job.taskId], ['Hack', saved.taskId]);
      const { extraInfo } = await service.getTaskToBeSentToJudgeByTaskId(job.taskId, job.priority);
      assert.deepEqual(extraInfo.target, f.content);
      assert.deepEqual(extraInfo.reference, standard);
      assert.deepEqual(extraInfo.referenceFileIo, ioNames('reference'));
      assert.equal(extraInfo.validator.code, f.store.get(problem.id).validatorCode);
      return extraInfo;
    }
  };
}

test('a practice challenge dispatches the target’s pinned I/O and checker file', async () => {
  const f = editedTargetFixture();
  const { judgeInfo, testData } = await f.challenge();
  assert.deepEqual(judgeInfo.fileIo, ioNames('old'));
  assert.deepEqual(testData, {'checker.cpp':'checker-A'});
});

test('copying a practice target as STD saves its pinned I/O', async () => {
  const f = editedTargetFixture();
  await f.service.useSubmissionReference(f.user, f.submission.id);
  const config = f.store.get(f.problem.id);
  assert.equal(config.referenceSubmissionId, f.submission.id);
  assert.deepEqual(config.standardContent.fileIo, ioNames('old'));
});

test('a contest target preserves its saved slot filenames over the pinned checker data', async () => {
  const f = editedTargetFixture();
  Object.assign(f.submission, { contestId: 3, contestProblemId: 1, contestInputFilename: 'slot.in', contestOutputFilename: 'slot.out' });
  f.service.contestAccess = { get: () => ({ contest: { id: 3 } }), hackAccess: () => ({ allowed: true }) };
  f.service.contestSubmissions = { submissionDetail: () => ({}) };
  const { judgeInfo, testData } = await f.challenge();
  assert.deepEqual(judgeInfo.fileIo, ioNames('slot'));
  assert.deepEqual(testData, {'checker.cpp':'checker-A'});
  await f.service.useSubmissionReference(f.user, f.submission.id);
  assert.deepEqual(f.store.get(f.problem.id).standardContent.fileIo, ioNames('slot'));
});

test('a released verdict blocks Hack admission and trusted reference capture until the locked row catches up', async () => {
  const f = editedTargetFixture();
  const { service, submission, user } = f;
  Object.assign(submission, { contestId: 3, contestProblemId: 1, status: 'WrongAnswer', score: 0 });
  service.contestAccess = { get: () => ({ contest: { id: 3 } }), hackAccess: () => ({ allowed: true }) };
  service.contestSubmissions = { submissionDetail: () => ({}) };
  let copying = true, locked = false;
  const stored = { ...submission, status: 'Accepted', score: 100, problemDataVersionId: 42 };
  service.submissionJudging.submissionRepository = {
    findOneBy: async () => copying ? stored : submission,
    manager: { connection: { hasMetadata: () => true }, query: async (sql, args) => {
      assert.ok(locked);
      assert.match(sql, /contest_grade_release/);
      assert.deepEqual(args, [3,10,10]);
      return copying ? [{}] : [];
    } }
  };
  service.submissionJudging.lockService = { lock: async (key, work) => {
    assert.equal(key, 'Submission_10');
    locked = true;
    try { return await work(); } finally { locked = false; }
  } };
  const config = structuredClone(f.store.get(42));
  const reference = () => service.useSubmissionReference(user,10);
  const challenge = () => service.create(user, { submissionId:10, inputData:'1' });
  assert.equal((await service.eligibility(user,10)).canHack,true);
  for (const submit of [reference,challenge]) await assert.rejects(submit, e => e.getStatus() === 409);
  assert.deepEqual(f.store.get(42), config);
  assert.deepEqual([f.hacks.length,f.queued.length,f.calls.content],[0,0,0]);
  copying = false;
  await assert.rejects(reference,/accepted submission/);
  await challenge();
  assert.equal(f.hacks[0].targetFingerprint, hackTargetFingerprint(submission, {content:f.content,result:f.result}));
  copying = true;
  f.denyView();
  await assert.rejects(reference,e=>e.getStatus()===403);
});

test('STD filenames reject traversal, unsafe names, stderr collisions and oversized UTF-8 names', () => {
  const f = fixture();
  const check = (inputFilename, outputFilename = 'answer.out') => f.service.validateReferenceFileIo({ inputFilename, outputFilename });
  for (const name of ['../x', '/tmp/x', 'a/b', 'a\\b', '.', '..', '..hidden', 'hack-stderr', '', 'a\n', 'a\0', 'x'.repeat(256), '测'.repeat(86)])
    assert.throws(() => check(name), /safe filenames/);
  assert.throws(() => check('same', 'same'), /safe filenames/);
  assert.throws(() => check('input.in', 'hack-stderr'), /safe filenames/);
  assert.throws(() => f.service.validateReferenceFileIo({ inputFilename: 'a', outputFilename: 'b', extra: 'c' }), /safe filenames/);
  assert.throws(() => f.service.validateReferenceFileIo(['a', 'b']), /safe filenames/);
  assert.equal(check('x'.repeat(255)).inputFilename.length, 255);
  assert.equal(check('测'.repeat(85)).inputFilename, '测'.repeat(85));
  assert.deepEqual(check('中文 输入.in'), { inputFilename: '中文 输入.in', outputFilename: 'answer.out' });
  assert.deepEqual(check('.输入.in'), { inputFilename: '.输入.in', outputFilename: 'answer.out' });
});

test('legacy saved references recover source or formal I/O without rewriting queued snapshots', async () => {
  const f = fixture();
  const formalIo = { inputFilename: 'formal.in', outputFilename: 'formal.out' };
  f.service.problems.getProblemJudgeInfo = async () => [{ fileIo: formalIo }];
  const legacy = { problemId: 42, referenceSubmissionId: 10, standardContent: f.content, validatorCode: 'validator', validatorLanguage: 'cpp' };
  f.store.set(42, legacy);
  assert.deepEqual(await f.service.referenceFileIo(legacy), formalIo);
  const snapshot = { reference: structuredClone(f.content), validator: { language: 'cpp', code: 'validator' } };
  const job = { hackerId: 7, submissionId: 10, problemId: 42, snapshot, targetFingerprint: hackTargetFingerprint(f.submission, { content: f.content, result: f.result }) };
  assert.equal(await f.service.taskAuthorised(job), true);
  assert.equal(Object.hasOwn(snapshot, 'referenceFileIo'), false);
  f.service.submissions.findSubmissionById = async () => null;
  assert.deepEqual(await f.service.referenceFileIo(legacy), formalIo);
});

test('new task authorization compares the explicit STD I/O snapshot before applying a verdict', async () => {
  const f = fixture();
  const saved = { problemId: 42, referenceSubmissionId: 0, standardContent: { ...f.content, fileIo: null }, validatorCode: 'validator', validatorLanguage: 'cpp' };
  f.store.set(42, saved);
  const snapshot = { reference: structuredClone(saved.standardContent), referenceFileIo: null, validator: { language: 'cpp', code: 'validator' } };
  const job = { hackerId: 7, submissionId: 10, problemId: 42, snapshot, targetFingerprint: hackTargetFingerprint(f.submission, { content: f.content, result: f.result }) };
  assert.equal(await f.service.taskAuthorised(job), true);
  saved.standardContent.fileIo = { inputFilename: 'new.in', outputFilename: 'new.out' };
  assert.equal(await f.service.taskAuthorised(job), false);
});

test('a missing archived version, file registration or retained object rejects challenge and STD copy before saving', async () => {
  for (const missing of ['version', 'registration', 'object']) {
    const f = editedTargetFixture();
    const before = structuredClone(f.store.get(f.problem.id));
    if (missing === 'version') f.repositories.set(ProblemDataVersionEntity, { findOneBy: async () => null });
    if (missing === 'registration') f.registered.delete('checker-A');
    if (missing === 'object') f.service.files.fileExistsInMinio = async () => false;
    const unavailable = error => error.getStatus() === 400 && error.getResponse().error === 'HACK_TARGET_DATA_UNAVAILABLE';
    await assert.rejects(f.challenge(), unavailable);
    await assert.rejects(f.service.useSubmissionReference(f.user, f.submission.id), unavailable);
    assert.deepEqual(f.store.get(f.problem.id), before);
    assert.deepEqual([f.hacks, f.queued], [[], []]);
  }
});

test('a registered current object missing after restore prevents both a challenge and a reference copy', async () => {
  const f = editedTargetFixture();
  const before = structuredClone(f.store.get(f.problem.id));
  assert.ok(f.registered.has('answer'));
  f.service.files.fileExistsInMinio = async uuid => uuid !== 'answer';
  const unavailable = error => error.getStatus() === 400 && error.getResponse().error === 'HACK_TARGET_DATA_UNAVAILABLE';
  await assert.rejects(f.challenge(), unavailable);
  await assert.rejects(f.service.useSubmissionReference(f.user, f.submission.id), unavailable);
  assert.deepEqual(f.store.get(f.problem.id), before);
  assert.deepEqual([f.hacks, f.queued], [[], []]);
});

test('a same-score rejudge invalidates the captured attempt before dispatch and before applying a successful challenge', async () => {
  const f = editedTargetFixture();
  await f.challenge();
  const [hack] = f.hacks;
  const target = f.submission;
  const mutations = Object.assign(Object.create(SubmissionService.prototype), {
    submissionJudgingService: f.service.submissionJudging,
    getSubmissionDetail: () => f.service.submissions.getSubmissionDetail(target),
    connection: { transaction: () => assert.fail('no grade, hack result or outbox write is allowed') }
  });
  f.result.completion.taskId = 'judging-attempt-B';
  assert.equal(await mutations.markSubmissionHacked(target, 1, hack.id, hack.targetFingerprint), false);
  assert.equal(await f.service.getTaskToBeSentToJudgeByTaskId(hack.taskId, 7), null);
  assert.equal(hack.status, 'Canceled');
  assert.equal(f.queued[0].canceled, true);
  assert.deepEqual([target.status, target.score], ['Accepted', 100]);
});

test('legacy targets with a null pin use current files and keep the saved contest-slot I/O override', async () => {
  for (const contestId of [null, 7]) {
    const f = editedTargetFixture();
    Object.assign(f.submission, { problemDataVersionId: null, contestId, contestInputFilename: 'slot.in', contestOutputFilename: 'slot.out' });
    const data = await f.service.submissionJudging.resolveJudgingData(f.submission, f.problem);
    assert.equal(data.testData[0].uuid, 'checker-B');
    assert.deepEqual(data.judgeInfo.fileIo, ioNames(contestId ? 'slot' : 'new'));
    assert.deepEqual(await f.service.submissionReferenceFileIo(f.submission), data.judgeInfo.fileIo);
  }
});
