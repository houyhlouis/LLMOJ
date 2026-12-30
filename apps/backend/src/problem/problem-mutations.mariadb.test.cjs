// Opt-in actual service/MariaDB regressions; random tables, no production rows.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const ts = require('typescript');
require('reflect-metadata');
require.extensions['.ts'] = (module, filename) => {
  const source = process.env.HYHOJ_PROBLEM_TEST_BASELINE && filename.endsWith('/problem.service.ts')
    ? process.env.HYHOJ_PROBLEM_TEST_BASELINE : filename;
  module._compile(ts.transpileModule(fs.readFileSync(source, 'utf8'), { compilerOptions: {
    target: ts.ScriptTarget.ES2019, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    experimentalDecorators: true, emitDecoratorMetadata: true
  } }).outputText, filename);
};
String.prototype.format ||= function (...args) { return require('node:util').format(this, ...args); };
const { DataSource, EntitySchema, Repository } = require('typeorm');
const { ProblemService } = require('./problem.service.ts');
const { bareProblemServices } = require("./problem-test-services.cjs");
const { ProblemEntity } = require('./problem.entity.ts');
const { ProblemStatementRevisionEntity } = require("../problem/problem-statement-revision.entity.ts");
const { ProblemSampleEntity } = require('./problem-sample.entity.ts');
const { ProblemJudgeInfoEntity } = require('./problem-judge-info.entity.ts');
const { ProblemFileEntity, ProblemFileType } = require('./problem-file.entity.ts');
const { LocalizedContentEntity, LocalizedContentType } = require('../localized-content/localized-content.entity.ts');

test('problem mutations preserve concurrent fields and file ownership (real MariaDB)',
  { skip: !process.env.HYHOJ_PROBLEM_TEST_DB_CONFIG && "needs HYHOJ_PROBLEM_TEST_DB_CONFIG", timeout: 60000 }, async t => {
  const cfg = require('js-yaml').load(fs.readFileSync(process.env.HYHOJ_PROBLEM_TEST_DB_CONFIG, 'utf8')).services.database;
  const prefix = 'qa_finalfix_problem_' + crypto.randomBytes(8).toString('hex') + '_';
  const int = { type: Number }, json = { type: 'json' };
  const defs = [
    [ProblemEntity, 'problem', { id: { ...int, primary: true, generated: true }, displayId: { ...int, nullable: true, unique: true },
      type: { type: String }, isPublic: { type: Boolean }, publicTime: { type: 'datetime', nullable: true }, ownerId: int,
      locales: json, difficulty: { ...int, nullable: true }, originalProblem: { type: String }, originalProblemTitle: { type: String },
      submissionCount: int, acceptedSubmissionCount: int }],
    [ProblemStatementRevisionEntity, "statement_revision", {problemId:{...int,primary:true},revision:{type:"bigint"},digest:{type:String},updatedAt:{type:Date}}],
      [ProblemSampleEntity, 'sample', { problemId: { ...int, primary: true }, data: json }],
    [ProblemJudgeInfoEntity, 'judgeinfo', { problemId: { ...int, primary: true }, judgeInfo: json, submittable: { type: Boolean } }],
    [ProblemFileEntity, 'file', { problemId: { ...int, primary: true }, type: { type: String, primary: true },
      filename: { type: String, length: 256, primary: true }, uuid: { type: String } }],
    [LocalizedContentEntity, 'localized', { objectId: { ...int, primary: true }, type: { type: String, primary: true },
      locale: { type: String, primary: true }, data: { type: 'text' } }]
  ];
  const db = new DataSource({ ...cfg, entities: defs.map(([target, name, columns]) => new EntitySchema({
    name: target.name, target, tableName: prefix + name, columns })), synchronize: true, logging: false });
  const report = { prefix, cases: [], baseline: !!process.env.HYHOJ_PROBLEM_TEST_BASELINE };
  try {
    await db.initialize();
    const repo = db.getRepository(ProblemEntity), files = db.getRepository(ProblemFileEntity);
    const sample = db.getRepository(ProblemSampleEntity), info = db.getRepository(ProblemJudgeInfoEntity);
    const localized = db.getRepository(LocalizedContentEntity);
    const svc = bareProblemServices();
    Object.assign(svc, { connection: db,lockAndCheckPermission:async()=>true,getProblemTagIdsByProblem:async()=>[], auditService:{logInTransaction:async()=>{}}, problemRepository: repo, problemFileRepository: files,
      submissionService: { setSubmissionsPublic: async () => {}, problemHasAnySubmission: async () => false },
      redisService: { generationCache: { invalidate: async () => {} } },
      problemTypeFactoryService: { type: () => ({ getDefaultJudgeInfo: () => ({ default: true }) }) },
      localizedContentService: {
        createOrUpdate: async (objectId, type, locale, data, manager) => manager.save(LocalizedContentEntity, { objectId, type, locale, data }),
        delete: async (objectId, type, locale, manager) => manager.delete(LocalizedContentEntity, { objectId, type, locale }),
        invalidateCache: async () => {},
        getOfAllLocales: async (objectId, type) => Object.fromEntries((await localized.findBy({ objectId, type })).map(x => [x.locale, x.data]))
      }, setProblemTags: async () => {} });
    // Only the Redis distributed lock is substituted; actual find/update SQL runs.
    svc.lockManageProblemFile = async (id, type, callback) => callback(await repo.findOneBy({ id }));
    async function fixture() {
      const p = await repo.save(repo.create({ displayId: null, type: 'Traditional', isPublic: true, publicTime: new Date('2026-01-01Z'),
        ownerId: 99, locales: ['en_US'], difficulty: 1000, originalProblem: 'old source', originalProblemTitle: 'old title',
        submissionCount: 2, acceptedSubmissionCount: 1 }));
      await sample.save({ problemId: p.id, data: [{ inputData: '1', outputData: '1' }] });
      await info.save({ problemId: p.id, judgeInfo: { old: true }, submittable: true });
      await localized.save([{ objectId: p.id, type: LocalizedContentType.ProblemTitle, locale: 'en_US', data: 'Initial title' },
        { objectId: p.id, type: LocalizedContentType.ProblemContent, locale: 'en_US', data: '[{"type":"Text","text":"Initial body"}]' }]);
      return p;
    }
    async function run(name, callback) {
      await t.test(name, async () => { await callback(); report.cases.push({ name, passed: true }); });
    }
    for (const action of ['visibility', 'display ID', 'statement', 'type']) await run('stale ' + action + ' preserves unrelated committed fields', async () => {
      const p = await fixture();
      await repo.increment({ id: p.id }, 'submissionCount', 1); await repo.increment({ id: p.id }, 'acceptedSubmissionCount', 1);
      await repo.update(p.id, { isPublic: false, difficulty: 1800, originalProblemTitle: 'Concurrent title' });
      if (action === 'visibility') await svc.setProblemPublic(p, false);
      if (action === 'display ID') await svc.setProblemDisplayId(p, p.id + 10000);
      if (action === 'statement') await svc.updateProblemStatement(p, { localizedContents: [{ locale: 'en_US', title: 'Edited', contentSections: [] }] }, {id:99});
      if (action === 'type') await svc.changeProblemType(p, 'Communication');
      const after = await repo.findOneBy({ id: p.id });
      assert.equal(after.submissionCount, 3); assert.equal(after.acceptedSubmissionCount, 2);
      assert.equal(after.isPublic, false); assert.equal(after.difficulty, 1800); assert.equal(after.originalProblemTitle, 'Concurrent title');
    });
    await run('judge settings revision detects locked type conversion and same-name file replacement in a second session', async () => {
      const { ProblemTypeFactoryService } = require('../problem-type/problem-type-factory.service.ts');
      const { ProblemTypeTraditionalService } = require('../problem-type/types/traditional/problem-type.service.ts');
      const { ProblemTypeInteractionService } = require('../problem-type/types/interaction/problem-type.service.ts');
      const { CodeLanguageService } = require('../code-language/code-language.service.ts');
      const config = { config: { resourceLimit: { problemMemoryLimit: 256, problemTimeLimit: 3000, problemTestcases: 10 } } };
      const langs = new CodeLanguageService();
      const traditional = new ProblemTypeTraditionalService(config, langs);
      const interaction = new ProblemTypeInteractionService(config, langs);
      const factory = new ProblemTypeFactoryService(traditional, interaction);
      const p = await fixture();
      const editor = bareProblemServices();
      Object.assign(editor, { connection: db, problemTypeFactoryService: factory, redisService: svc.redisService });
      await repo.update(p.id, { type: 'Interaction' });
      await info.update(p.id, { judgeInfo: interaction.getDefaultJudgeInfo() });
      const load = () => editor.getProblemJudgeSettings(p.id);
      const save = (settings, revision, submittable = true) =>
        editor.saveProblemJudgeInfo(p, structuredClone(settings), submittable, async () => false, revision);

      async function race(change, fields, form) {
        const previous = await load();
        const writer = db.createQueryRunner();
        const readerEntered = Promise.withResolvers();
        const currentDb = editor.connection;
        await writer.connect();
        try {
          await writer.startTransaction('READ COMMITTED');
          await change(writer.manager);
          editor.connection = { transaction: (level, callback) => db.transaction(level, manager => {
            assert.notEqual(manager.queryRunner, writer);
            readerEntered.resolve();
            return callback(manager);
          }) };
          const pending = save(form || previous.judgeInfo, previous.judgeInfoRevision);
          await readerEntered.promise;
          await writer.commitTransaction();
          const result = await pending;
          assert.equal(result.error, 'JUDGE_INFO_CONFLICT');
          assert.deepEqual(result.conflict.changed, fields);
          assert.equal(result.conflict.currentType, 'Traditional');
          assert.equal(result.conflict.currentRevision, (await load()).judgeInfoRevision);
        } finally {
          editor.connection = currentDb;
          if (writer.isTransactionActive) await writer.rollbackTransaction();
          await writer.release();
        }
      }

      await race(async manager => {
        const converter = bareProblemServices();
        Object.assign(converter, { connection: { transaction: (_level, work) => work(manager) },
          submissionService: svc.submissionService, redisService: svc.redisService, problemTypeFactoryService: factory });
        assert.equal(await converter.changeProblemType(await manager.findOneBy(ProblemEntity, { id: p.id }), 'Traditional'), true);
      }, ['type', 'judgeInfo']);
      const raw = traditional.getDefaultJudgeInfo();
      assert.deepEqual((await load()).judgeInfo, raw);
      const file = { problemId: p.id, type: ProblemFileType.TestData, filename: 'checker.cpp' };
      await files.save({ ...file, uuid: crypto.randomUUID() });
      await race(manager => manager.update(ProblemFileEntity, file, { uuid: crypto.randomUUID() }), ['files'],
        { ...raw, timeLimit: 1 });
      assert.deepEqual((await load()).judgeInfo, raw);
      const before = (await load()).judgeInfoRevision;
      await repo.update(p.id, { difficulty: 799 });
      await files.save({ ...file, type: ProblemFileType.AdditionalFile, uuid: crypto.randomUUID() });
      assert.equal((await load()).judgeInfoRevision, before, 'unrelated fields and attachments do not conflict');
      const edited = await save({ ...raw, timeLimit: 2 }, before, false);
      assert.equal(edited.judgeInfoRevision, (await load()).judgeInfoRevision);
      assert.deepEqual((await save(raw, before)).conflict.changed, ['judgeInfo', 'submittable']);
      await files.delete(file);
      const invalid = await save({ ...raw, checker: { type: 'custom', interface: 'testlib', language: 'cpp', filename: 'checker.cpp' } });
      assert.equal(invalid.error, 'INVALID_JUDGE_INFO');
      assert.equal(invalid.currentType, 'Traditional');
      assert.deepEqual(invalid.judgeInfoError, ['NO_SUCH_CHECKER_FILE', 'checker.cpp']);
      assert.equal((await load()).judgeInfo.timeLimit, 2);
      const legacy = await save(raw, undefined);
      assert.equal(legacy.judgeInfoRevision, (await load()).judgeInfoRevision);
    });
    await run('stale equal display ID still applies requested ID to current row', async () => {
      const p = await fixture(); await repo.update(p.id, { displayId: 777 });
      assert.equal(await svc.setProblemDisplayId(p, null), true);
      assert.equal((await repo.findOneBy({ id: p.id })).displayId, null);
    });
    await run('display ID conflict is expected and preserves rows/object', async () => {
      const p = await fixture(), other = await fixture(); await svc.setProblemDisplayId(other, 777);
      assert.equal(await svc.setProblemDisplayId(p, 777), false); assert.equal(p.displayId, null);
      assert.equal((await repo.findOneBy({ id: p.id })).displayId, null);
      await svc.setProblemDisplayId(other, null); assert.equal(await svc.setProblemDisplayId(p, 777), true);
    });
    await run('hide retains current publication time', async () => {
      const p = await fixture(), currentTime = new Date('2026-02-01Z'); await repo.update(p.id, { publicTime: currentTime });
      await svc.setProblemPublic(p, false); assert.equal(+(await repo.findOneBy({ id: p.id })).publicTime, +currentTime);
    });
    for (const mode of ['omitted', 'same current source', 'changed source']) await run('statement source title: ' + mode, async () => {
      const p = await fixture(); await repo.update(p.id, { originalProblem: 'current source', originalProblemTitle: 'Current source title' });
      const request = { localizedContents: [{ locale: 'en_US', title: 'Edit', contentSections: [] }] };
      if (mode !== 'omitted') request.originalProblem = mode === 'changed source' ? 'new source' : 'current source';
      await svc.updateProblemStatement(p, request, {id:99}); const after = await repo.findOneBy({ id: p.id });
      assert.equal(after.originalProblem, mode === 'changed source' ? 'new source' : 'current source');
      assert.equal(after.originalProblemTitle, mode === 'changed source' ? '' : 'Current source title');
    });
    await run('omitted title/content reads under the current problem lock', async () => {
      const p = await fixture(), original = svc.connection;
      svc.connection = { transaction: async (level, callback) => {
        await localized.update({ objectId: p.id, type: LocalizedContentType.ProblemTitle }, { data: 'Concurrent title' });
        await localized.update({ objectId: p.id, type: LocalizedContentType.ProblemContent }, { data: '[{"type":"Text","text":"Concurrent body"}]' });
        return db.transaction(level, callback);
      } };
      try { await svc.updateProblemStatement(p, { localizedContents: [{ locale: 'en_US' }] }, {id:99}); }
      finally { svc.connection = original; }
      assert.equal((await localized.findOneBy({ objectId: p.id, type: LocalizedContentType.ProblemTitle })).data, 'Concurrent title');
      assert.match((await localized.findOneBy({ objectId: p.id, type: LocalizedContentType.ProblemContent })).data, /Concurrent body/);
    });
    await run('statement write failure rolls metadata/sample/text back', async () => {
      const p = await fixture(), before = await repo.findOneBy({ id: p.id }), original = svc.localizedContentService.createOrUpdate;
      svc.localizedContentService.createOrUpdate = async (...args) => { await original(...args); throw new Error('injected write failure'); };
      try { await assert.rejects(svc.updateProblemStatement(p, { difficulty: 2000, samples: [],
        localizedContents: [{ locale: 'en_US', title: 'Edit', contentSections: [] }] }, {id:99}), /injected write failure/); }
      finally { svc.localizedContentService.createOrUpdate = original; }
      assert.deepEqual(await repo.findOneBy({ id: p.id }), before); assert.equal((await sample.findOneBy({ problemId: p.id })).data.length, 1);
      assert.equal((await localized.findOneBy({ objectId: p.id, type: LocalizedContentType.ProblemTitle })).data, 'Initial title');
    });
    for (const type of Object.values(ProblemFileType)) {
      for (const mode of ['collision', 'case-insensitive collision', 'same name', 'case-only rename', 'fresh name', 'missing source']) {
        await run(type + ' rename: ' + mode, async () => {
          const p = await fixture();
          await files.save([{ problemId: p.id, type, filename: 'first.in', uuid: crypto.randomUUID() },
            { problemId: p.id, type, filename: 'second.in', uuid: crypto.randomUUID() }]);
          const before = await files.findBy({ problemId: p.id, type });
          const from = mode === 'missing source' ? 'absent.in' : 'first.in';
          const to = { collision: 'second.in', 'case-insensitive collision': 'SECOND.IN', 'same name': 'first.in',
            'case-only rename': 'FIRST.IN', 'fresh name': 'third.in', 'missing source': 'third.in' }[mode];
          const result = await svc.renameProblemFile(p, type, from, to);
          if (mode.includes('collision')) { assert.equal(result, 'FILE_ALREADY_EXISTS'); assert.deepEqual(await files.findBy({ problemId: p.id, type }), before); }
          else if (mode === 'missing source') { assert.equal(result, false); assert.deepEqual(await files.findBy({ problemId: p.id, type }), before); }
          else { assert.equal(result, true); assert.equal((await files.findOneBy({ problemId: p.id, type, filename: to })).uuid, before.find(x => x.filename === from).uuid); }
        });
      }
    }
    await run('rename duplicate between lookup and update returns conflict', async () => {
      const p = await fixture(), type = ProblemFileType.TestData;
      await files.save({ problemId: p.id, type, filename: 'first.in', uuid: crypto.randomUUID() });
      const first = await files.findOneBy({ problemId: p.id, type, filename: 'first.in' });
      const update = Repository.prototype.update;
      Repository.prototype.update = async function (where, changes) {
        if (this.metadata.target !== ProblemFileEntity) return update.call(this, where, changes);
        await files.save({ problemId: p.id, type, filename: changes.filename, uuid: crypto.randomUUID() });
        return update.call(this, where, changes);
      };
      try { assert.equal(await svc.renameProblemFile(p, type, 'first.in', 'race.in'), 'FILE_ALREADY_EXISTS'); }
      finally { Repository.prototype.update = update; }
      assert.equal((await files.findOneBy({ problemId: p.id, type, filename: 'first.in' })).uuid, first.uuid);
    });
    await run('rename unexpected database error remains an error', async () => {
      const p = await fixture(), type = ProblemFileType.TestData;
      await files.save({ problemId: p.id, type, filename: 'first.in', uuid: crypto.randomUUID() });
      const update = Repository.prototype.update;
      Repository.prototype.update = async function (where, changes) {
        if (this.metadata.target === ProblemFileEntity) throw new Error('unexpected DB failure');
        return update.call(this, where, changes);
      };
      try { await assert.rejects(svc.renameProblemFile(p, type, 'first.in', 'new.in'), /unexpected DB failure/); }
      finally { Repository.prototype.update = update; }
    });
  } finally {
    if (db.isInitialized) {
      for (const [,name] of [...defs].reverse()) await db.query('DROP TABLE `' + prefix + name + '`');
      report.remainingTables = (await db.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE ?', [prefix + '%'])).length;
      await db.destroy();
    }
    if (process.env.HYHOJ_PROBLEM_TEST_REPORT) fs.writeFileSync(process.env.HYHOJ_PROBLEM_TEST_REPORT, JSON.stringify(report, null, 2));
  }
});

test('judge settings revisions name the changed fields and ignore enumeration order and unrelated metadata', () => {
  const { judgeInfoRevision, changedJudgeInfoFields } = require('./problem-judge-info-revision.ts');
  const files = [{ filename: 'two.out', uuid: 'b' }, { filename: 'one.in', uuid: 'a' }];
  const settings = { submittable: true, judgeInfo: { checker: { type: 'binary' }, timeLimit: 5 } };
  const prev = judgeInfoRevision('Traditional', settings, files);
  assert.equal(judgeInfoRevision('Traditional', { ...settings, difficulty: 3, judgeInfo: { timeLimit: 5, checker: { type: 'binary' } } }, files.toReversed()), prev);
  for (const [field, revision] of [
    ['type', judgeInfoRevision('Interaction', settings, files)],
    ['judgeInfo', judgeInfoRevision('Traditional', { ...settings, judgeInfo: { timeLimit: 6 } }, files)],
    ['submittable', judgeInfoRevision('Traditional', { ...settings, submittable: false }, files)],
    ['files', judgeInfoRevision('Traditional', settings, [{ ...files[0], uuid: 'replacement' }, files[1]])]
  ]) assert.deepEqual(changedJudgeInfoFields(prev, revision), [field]);
  assert.deepEqual(changedJudgeInfoFields('unknown-version', prev), ['type', 'judgeInfo', 'submittable', 'files']);
});

test('the compiled judge settings conflict schema publishes the same field order as the API', {
  skip: !fs.existsSync(require('node:path').join(__dirname, '../../dist/app.module.js')) && 'needs the compiled backend'
}, async () => {
  const { buildOpenApiDocument } = require('../../scripts/openapi-document.cjs');
  const { components } = await buildOpenApiDocument();
  const conflict = components.schemas.UpdateProblemJudgeInfoResponseDto.properties.conflict;
  assert.deepEqual(conflict.properties.changed.items.enum, ['type', 'judgeInfo', 'submittable', 'files']);
});

test('a stale MariaDB file read restarts authorization and returns the revised conflict without saving', async () => {
  const { judgeInfoRevision } = require('./problem-judge-info-revision.ts');
  const problem = { id: 18, type: 'Traditional' };
  const settings = { problemId: 18, judgeInfo: { timeLimit: 1000 }, submittable: true };
  const file = { filename: 'answer.out', uuid: 'original' };
  const oldRevision = judgeInfoRevision(problem.type, settings, [file]);
  const transactions = [], authorized = [];
  const service = bareProblemServices();
  Object.assign(service, {
    connection: { transaction: async (level, work) => {
      assert.equal(level, 'SERIALIZABLE');
      const manager = { findOne: async (entity, options) => {
        assert.equal(options.lock.mode, 'pessimistic_write');
        return entity === ProblemEntity ? problem : settings;
      }, save: () => assert.fail('a conflict cannot save the form') };
      transactions.push(manager);
      return await work(manager);
    } },
    getProblemFiles: async (_problem, type, manager) => {
      assert.equal(type, ProblemFileType.TestData);
      assert.equal(manager, transactions.at(-1));
      if (transactions.length === 1) {
        file.uuid = 'replacement';
        throw Object.assign(new Error('record changed'), { driverError: { errno: 1020, code: 'ER_CHECKREAD' } });
      }
      return [file];
    }
  });
  const result = await service.saveProblemJudgeInfo(problem, { timeLimit: 2000 }, false, async manager => {
    authorized.push(manager); return false;
  }, oldRevision);
  assert.equal(transactions.length, 2);
  assert.notEqual(transactions[0], transactions[1]);
  assert.deepEqual(authorized, transactions);
  assert.deepEqual(result, { error: 'JUDGE_INFO_CONFLICT', conflict: {
    currentType: problem.type, currentRevision: judgeInfoRevision(problem.type, settings, [file]), changed: ['files']
  } });
  assert.deepEqual(settings, { problemId: 18, judgeInfo: { timeLimit: 1000 }, submittable: true });
});

test('judge settings retries stop on sustained stale reads and propagate unrelated SQL failures immediately', async () => {
  const service = bareProblemServices();
  const save = () => service.saveProblemJudgeInfo({ id: 18 }, {}, false, async () => false);
  let attempts = 0;
  let failure = Object.assign(new Error('record changed'), { code: 'ER_CHECKREAD' });
  service.connection = { transaction: async (_level, work) => {
    attempts++;
    return await work({ findOne: async () => { throw failure; }, save: () => assert.fail('no write') });
  } };
  await assert.rejects(save(), e => e.getStatus?.() === 409);
  assert.equal(attempts, 3);
  attempts = 0;
  failure = new Error('unrelated SQL failure');
  await assert.rejects(save(), e => e === failure);
  assert.equal(attempts, 1);

  // Once the validator has filtered the caller's form, a later SQL error cannot replay that mutation.
  let writes = 0, validations = 0;
  service.getProblemFiles = async () => [];
  service.problemTypeFactoryService = { type: () => ({ validateAndFilterJudgeInfo: () => { validations++; } }) };
  service.connection = { transaction: async (_level, work) => work({
    findOne: async entity => entity === ProblemEntity ? { id: 18, type: 'Traditional' } : { problemId: 18 },
    save: async () => { writes++; throw Object.assign(new Error('record changed'), { errno: 1020 }); }
  }) };
  await assert.rejects(save(), e => e.getStatus?.() === 409);
  assert.equal(validations, 1);
  assert.equal(writes, 1);
});

test('revoking management while an owner waits for the settings lock also removes the resource-limit exemption', async () => {
  const { ProblemController } = require('./problem.controller.ts');
  const { UserEntity } = require('../user/user.entity.ts');
  const { ProblemTypeTraditionalService } = require('../problem-type/types/traditional/problem-type.service.ts');
  const traditional = new ProblemTypeTraditionalService({ config: { resourceLimit: {
    problemMemoryLimit: 256, problemTimeLimit: 1000, problemTestcases: 10
  } } });
  const problem = { id: 3, ownerId: 1, type: 'Traditional' };
  const raw = traditional.getDefaultJudgeInfo();
  const settings = { problemId: 3, judgeInfo: structuredClone(raw), submittable: true };
  const requestActor = { id: 1, isAdmin: true };
  let databaseAdmin = true;
  const manager = {
    async findOne(entity, options) {
      if (entity === UserEntity) {
        assert.equal(options.lock.mode, 'pessimistic_read');
        return { id: requestActor.id, isAdmin: databaseAdmin };
      }
      assert.equal(options.lock.mode, 'pessimistic_write');
      return entity === ProblemEntity ? problem : structuredClone(settings);
    },
    save: () => assert.fail('the stale privileged settings must not be written')
  };
  const service = bareProblemServices();
  Object.assign(service, {
    findProblemById: async () => problem, getProblemJudgeInfo: async () => [structuredClone(raw), true],
    getProblemFiles: async () => [], problemTypeFactoryService: { type: () => traditional },
    connection: { transaction: async (_isolation, write) => { databaseAdmin = false; return await write(manager); } }
  });
  const controller = Object.assign(Object.create(ProblemController.prototype), {
    problemService: service,
    userPrivilegeService: { userHasPrivilege: async (actor, _permission, tx) => {
      if (tx) assert.equal(tx, manager);
      return _permission === "ManageProblem" ? actor.isAdmin : ["ViewSite", "EditProblemData"].includes(_permission);
    } },
    problemAccess: { userHasPermission: async (actor, current, _permission, management, tx) => {
      assert.equal(current.ownerId, actor.id);
      assert.equal(management, tx ? false : true);
      return true; // The owner can still modify this problem.
    } },
    auditService: { log: () => assert.fail('a rejected save has no success audit') }
  });
  const result = await controller.updateProblemJudgeInfo(requestActor,
    { problemId: problem.id, judgeInfo: { ...raw, timeLimit: 2500 }, submittable: false });
  assert.equal(result.error, 'INVALID_JUDGE_INFO');
  assert.equal(result.judgeInfoError[0], 'TIME_LIMIT_TOO_LARGE_TASK');
  assert.deepEqual(settings, { problemId: 3, judgeInfo: raw, submittable: true });
});
