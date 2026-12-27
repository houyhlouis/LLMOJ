const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { fixture, privateMarker } = require("./ai-attachment.fixture.cjs");
const { disposableDatabase, createUser } = require("../database/disposable-database.cjs");
const { UserPrivilegeService } = require("../user/user-privilege.service.ts");
const { ProblemFileService } = require("../problem/problem-file.service.ts");
const { AiJobEntity } = require("./ai.entity.ts");
const { auditImports } = require("../../../../deploy/ai-import-audit.mjs");
const config = process.env.LLMOJ_AI_ATTACHMENT_TEST_DB_CONFIG;
const digest = data => createHash("sha256").update(data).digest("hex");

test(
  "reviewed ZIP registration, rollback, durable retry and public/private rows",
  {
    skip: !config && "needs LLMOJ_AI_ATTACHMENT_TEST_DB_CONFIG",
    timeout: 120000
  },
  async t => {
    const db = await disposableDatabase(t, config, "ai_attachment");
    const owner = await createUser(db, "importer");
    const repo = name => db.getRepository(name);
    await t.test("maintenance sees the review hold and waits for a transfer that rolls back",async()=>{
      const {FileService}=require("../file/file.service.ts");
      const {requestDeletion}=require("../file/object-deletion.ts");
      const service=Object.assign(Object.create(FileService.prototype),{
        fileRepository:repo("file"),minioClient:{removeObjects:async()=>assert.fail("held upload removed")}
      });
      const uuid=randomUUID();
      const hold=await service.holdAiUpload(uuid);
      const names=["staging/"+uuid,hold.archive];
      await requestDeletion(db.manager,names.map(uuid=>({uuid})));
      const entered=Promise.withResolvers(),rollback=Promise.withResolvers();
      const writer=db.transaction(async m=>{
        await hold.transfer(m);
        entered.resolve();
        await rollback.promise;
        throw new Error("rolled back");
      });
      const aborted=assert.rejects(writer,/rolled back/);
      await entered.promise;
      const drain=service.deletions.drain(names);
      rollback.resolve();
      await aborted;
      assert.deepEqual(await drain,{requested:0,deleted:0});
      assert.equal(await repo("file_pin").countBy({kind:"ai-upload"}),2);
      await hold.release();
      assert.equal(await repo("file_pin").countBy({kind:"ai-upload"}),0);
    });
    const { svc, user, problem, input, state, job, select, install } = fixture(t, "Traditional", owner.id);
    const record = await repo("problem").save({
      ownerId: owner.id,
      isPublic: false,
      privateTestData: false,
      type: problem.type,
      locales: problem.locales,
      acceptedSubmissionCount: 0,
      submissionCount: 0
    });
    job.problemId = problem.id = record.id;
    const problemId = record.id;
    await repo("problem_judge_info").save({ problemId, judgeInfo: {}, submittable: false });
    const storage = new Map();
    let corrupt = true;
    // Only the installation uploads stream entries. The separately sealed archive
    // still uses the path-based upload and verification in the admission fixture.
    const fileStorage = {
      async uploadFile(uuid, stream) {
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const data = Buffer.concat(chunks);
        storage.set(uuid, data);
        return digest(data);
      },
      async hashStoredObject(uuid) {
        const data = storage.get(uuid);
        return { size: data.length, sha256: corrupt ? "0".repeat(64) : digest(data) };
      },
      deleteUnfinishedUploadedFile: uuid => storage.delete(uuid),
      getFileSizes: async ids => ids.map(id => storage.get(id).length),
      getContentHashes: async ids => Object.fromEntries(ids.map(id => [id, digest(storage.get(id))]))
    };
    const resourceLimit = {
      problemTestdataFiles: 5,
      problemTestdataSize: 100000,
      problemAdditionalFileFiles: 1,
      problemAdditionalFileSize: 10000
    };
    const service = new ProblemFileService(
      db,
      repo("problem_file"),
      { type: () => ({ validateAndFilterJudgeInfo: async () => {} }) },
      fileStorage,
      { config: { resourceLimit } },
      { generationCache: { invalidate: async () => {} } }
    );
    service.lockManageProblemFile = async (_id, _type, callback) => callback(record);
    svc.problemFiles = service;
    svc.db = db;
    const privileges = new UserPrivilegeService(db, repo("user_privilege"));
    // Keep the admission fixture's in-memory transaction separate from SQL access checks.
    const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
    svc.canReadEvidence = AiJobCoordinator.prototype.canReadEvidence.bind({ db, privileges });
    const start = { ...input, attachmentSelection: await select() };
    assert.equal((await svc.start(user, start)).job.testDataWithheld, undefined);
    const rule = { userId: owner.id, permission: "ReadProblemData" };
    await repo("user_permission_rule").insert({ ...rule, allowed: false });
    assert.equal((await svc.start(user, start)).job.testDataWithheld, true);
    await repo("user_permission_rule").delete(rule);
    svc.privileges = privileges;
    await repo(AiJobEntity).save(job);
    const stored = () => repo(AiJobEntity).findOneByOrFail({ id: job.id });
    const reload = async () => {
      job.state = (await stored()).state;
    };
    let rollback = true;
    svc.saveInTransaction = async (manager, current, patch) => {
      await manager.update(AiJobEntity, { id: current.id }, patch);
      if (rollback && patch.state.attachmentAdditionalDone) throw new Error("rollback");
    };
    const rows = () => repo("problem_file").findBy({ problemId });
    await assert.rejects(install(), /FILE_HASH_MISMATCH/);
    assert.equal(storage.size, 0);
    assert.equal((await repo("problem").findOneByOrFail({ id: problemId })).privateTestData, false);
    corrupt = false;
    await assert.rejects(install(), /TOO_MANY_FILES/);
    const original = (await rows())[0];
    assert.equal(original.type, "TestData");
    assert.deepEqual(storage.get(original.uuid), state.bytes);
    assert.equal(storage.size, 1);
    assert.equal((await stored()).state.attachmentOriginalDone, true);
    assert.equal((await repo("problem").findOneByOrFail({ id: problemId })).privateTestData, true);
    // Use the same immutable object to simulate a human mapping created after review.
    for (const type of ["TestData", "AdditionalFile"]) {
      const key = { problemId, type, filename: "API.H" };
      await repo("problem_file").insert({ ...key, uuid: original.uuid });
      await reload();
      await assert.rejects(install(), error => error.code === "FILE_ALREADY_EXISTS" && error.message === error.code);
      assert.equal((await rows()).length, 2);
      assert.equal(storage.size, 1);
      assert.equal((await stored()).state.attachmentAdditionalDone, undefined);
      await repo("problem_file").delete(key);
    }
    resourceLimit.problemAdditionalFileFiles = 2;
    await reload();
    await assert.rejects(install(), /rollback/);
    assert.deepEqual(await rows(), [original]);
    assert.equal(storage.size, 1);
    assert.equal((await stored()).state.attachmentAdditionalDone, undefined);
    rollback = false;
    const add = service.addProblemFilesFromDisk.bind(service);
    let lost = true;
    service.addProblemFilesFromDisk = async (...args) => {
      const result = await add(...args);
      if (lost) {
        lost = false;
        throw new Error("lost reply");
      }
      return result;
    };
    await reload();
    await assert.rejects(install(), /lost reply/);
    await reload();
    assert.equal(job.state.attachmentAdditionalDone, true);
    assert(!state.discarded);
    await install();
    assert.equal(storage.size, 5);
    assert.equal((await rows()).length, 5);
    assert((await stored()).state.attachmentHiddenDone);
    const { judgeInfo } = await repo("problem_judge_info").findOneByOrFail({ problemId });
    assert.equal(judgeInfo.hiddenSamples.length, 1);
    await repo("problem").update({ id: problemId }, { isPublic: true });
    const released = await service.listProblemFiles(record, "AdditionalFile", true);
    assert.deepEqual(released.map(f => f.filename).sort(), ["api.h", "guide.pdf"]);
    for (const file of released) {
      assert.equal(file.sha256, digest(storage.get(file.uuid)));
      assert(!storage.get(file.uuid).includes(privateMarker));
    }
    for (const name of Object.values(judgeInfo.hiddenSamples[0])) {
      const row = (await rows()).find(r => r.filename === name);
      assert.equal(row.type, "TestData");
      assert(storage.get(row.uuid).includes(privateMarker));
    }
    const report = [];
    assert.equal((await auditImports(db, row => report.push(row))).scanned, 0);
    await repo(AiJobEntity).save({ ...job, id: randomUUID(), input: { count: 5 } });
    await auditImports(db, row => report.push(row));
    assert.equal(report.length, 1);
    assert.equal(report[0].visibility, "public");
    assert.deepEqual(report[0].reasons, ["HELPER_OR_HEADER"]);
    assert.equal((await rows()).length, 5);
  }
);
