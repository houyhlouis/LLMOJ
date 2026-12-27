/* Reproducible judging on a disposable MariaDB database (tables created from the real entities; never a production
 * database): problem data versions, deferred deletion of removed test data and how long it's retained, results kept
 * by rejudges, and counts that change exactly with the submissions, also under concurrency and while being rebuilt. */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2020,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
      }
    }).outputText,
    filename
  );
String.prototype.format ||= function (...args) {
  return require("node:util").format(this, ...args);
};
require("@nestjs/common").Logger.overrideLogger(false);
const { DataSource, In } = require("typeorm");
const { SubmissionService } = require("./submission.service.ts");
const { SubmissionJudgingService } = require("./submission-judging.service.ts");
const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
const { JudgeJobEntity } = require("../judge/judge-job.entity.ts");
const { SubmissionAccessService } = require("./submission-access.service.ts");
const { SubmissionEntity } = require("./submission.entity.ts");
const { SubmissionDetailEntity } = require("./submission-detail.entity.ts");
const { SubmissionResultHistoryEntity } = require("./submission-result-history.entity.ts");
const { StatisticsOutboxEntity } = require("./statistics-outbox.entity.ts");
const { StatisticsOutboxService } = require("./statistics-outbox.service.ts");
const { ContestScoreRevisionService } = require("./contest-score-revision.service.ts");
const { ContestScoreChangeEntity, ContestScoreRevisionEntity } = require("./contest-score-revision.entity.ts");
const { ContestVirtualParticipationEntity } = require("../contest/contest-virtual-participation.entity.ts");
const { ProblemDataVersionService, canonicalJson } = require("../problem/problem-data-version.service.ts");
const { ProblemActiveDataEntity: Active } = require("../problem/problem-active-data.entity.ts");
const { ProblemDataVersionEntity } = require("../problem/problem-data-version.entity.ts");
const { ProblemTypeFactoryService } = require("../problem-type/problem-type-factory.service.ts");
const { ProblemTypeTraditionalService } = require("../problem-type/types/traditional/problem-type.service.ts");
const { DeferredFileDeletionEntity } = require("../problem/deferred-file-deletion.entity.ts");
const { ProblemService } = require("../problem/problem.service.ts");
const { bareProblemServices } = require("../problem/problem-test-services.cjs");
const { ProblemFileEntity, ProblemFileType } = require("../problem/problem-file.entity.ts");
const { ProblemSampleEntity } = require("../problem/problem-sample.entity.ts");
const { ProblemJudgeInfoEntity } = require("../problem/problem-judge-info.entity.ts");
const { ProblemEntity } = require("../problem/problem.entity.ts");
const { FileEntity } = require("../file/file.entity.ts");
const { FileService } = require("../file/file.service.ts");
const { UserEntity } = require("../user/user.entity.ts");
const { UserAuthEntity } = require("../auth/user-auth.entity.ts");
const { ContestRejudgeBatchEntity, ContestRejudgeItemEntity } = require("../contest/contest-rejudge.entity.ts");
const { ContestRejudgeCandidateEntity, ContestRejudgeCandidateResultEntity } = require("../contest/contest-rejudge-candidate.entity.ts");
const { ContestEntity } = require("../contest/contest.entity.ts");
const { HackEntity } = require("../hack/hack.entity.ts");
const { SelfEvalEntity, SelfEvalSetEntity, SelfEvalQuotaEntity } = require("../self-eval/self-eval.entity.ts");
const { SettingsEntity } = require("../settings/settings.entity.ts");
const { TestDataRetentionPolicyService } = require("../settings/test-data-retention-policy.service.ts");
const { ProblemDataVersionKeepEntity } = require("../problem/problem-data-version-keep.entity.ts");
const {ActiveTaskFileEntity}=require("../problem/active-task-file.entity.ts");
const {restoreSnapshotPins}=require("../problem/active-task-file.ts");
const { TestDataRetentionService } = require("../problem/test-data-retention.service.ts");

const configPath = process.env.LLMOJ_DATA_VERSION_TEST_DB_CONFIG;
const plain = value => JSON.parse(JSON.stringify(value));
const finished = (status, score = status === "Accepted" ? 100 : 0) => ({
  progressType: "Finished",
  status,
  score,
  totalOccupiedTime: 10
});
const code = { language: "cpp", code: "int main() {}", compileAndRunOptions: {} };

test("data versions are content-addressed with sorted keys", () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }], e: undefined }), '{"a":[{"c":2,"d":1}],"b":1}');
  assert.equal(canonicalJson(null), "null");
});

function submissionPinFixture() {
  const problem = { id: 1, type: "Traditional", isPublic: true };
  const original = {
    id: 9, problemId: problem.id, problemType: problem.type,
    judgeInfo: { timeLimit: 1000, memoryLimit: 128, runSamples: true, checker: { type: "lines", caseSensitive: true },
      subtasks: [{ scoringType: "Sum", testcases: [{ inputFile: "1.in", outputFile: "1.ans" }] }] },
    testData: [{ filename: "1.in", uuid: "input" }, { filename: "1.ans", uuid: "answer-A" }],
    samples: [{ inputData: "1", outputData: "A" }]
  };
  const versions = new Map([[original.id, original]]);
  const live = structuredClone(original);
  const versionStore = { current: async () => original, findById: async id => versions.get(id) ?? null };
  const committed = { jobs: [] };
  const connection = {
    async transaction(_isolation, write) {
      const pending = { jobs: [...committed.jobs] };
      const result = await write({
        jobs: pending.jobs,
        save(entity) {
          if (entity instanceof SubmissionEntity || entity.id) {
            entity.id ??= 1;
            pending.submission = structuredClone(entity);
          } else {
            assert.ok(entity instanceof SubmissionDetailEntity || entity.submissionId);
            pending.detail = structuredClone(entity);
          }
        }
      });
      Object.assign(committed, pending);
      return result;
    }
  };
  const queue = {
    enqueue: (taskId, type, priority, tx) => tx.jobs.push({ taskId, type, priority }),
    notifyJobsAvailable() {}
  };
  const problemTypeFactoryService = new ProblemTypeFactoryService(new ProblemTypeTraditionalService());
  const judging = Object.assign(Object.create(SubmissionJudgingService.prototype), {
    submissionRepository: {
      findOneBy: ({ taskId, id }) => committed.submission && (id === committed.submission.id || taskId === committed.submission.taskId) ? structuredClone(committed.submission) : null
    },
    submissionDetailRepository: {
      findOneBy: ({ submissionId }) => committed.detail?.submissionId === submissionId ? structuredClone(committed.detail) : null
    },
    problemService: {
      findProblemById: id => id === problem.id ? problem : null,
      getProblemPreprocessedJudgeInfo: () => [live.judgeInfo],
      getProblemSamples: () => live.samples
    },
    problemFiles: { getProblemFiles: () => live.testData },
    configService: { config: {
      resourceLimit: { problemSamplesToRun: 1 }, preference: { serverSideOnly: { dynamicTaskPriority: false } }
    } },
    connection, problemTypeFactoryService, problemDataVersionService: versionStore, judgeQueueService: queue,
    lockService: { lock: (_key, work) => work() }, problemLocks: { lockProblemById: (_id, _mode, work) => work(problem) },
    statisticsOutboxService: { record: () => [], apply() {} }, submissionStatisticsService: { onSubmissionUpdated() {} },
    submissionProgressService: { emitSubmissionEvent() {} }
  });
  const service = Object.assign(Object.create(SubmissionService.prototype), {
    connection, problemTypeFactoryService, submissionJudgingService: judging, judgeQueueService: queue,
    statisticsOutboxService: { record: () => [], apply() {} }
  });
  return {
    committed, original, versions, versionStore, judging, problem, connection,
    submit: () => service.createSubmission({ id: 2 }, problem, code, null),
    async dispatchAfterEdit() {
      live.judgeInfo.timeLimit = 2000;
      live.testData[1].uuid = "answer-B";
      live.samples = [{ inputData: "1", outputData: "B" }];
      if (!committed.jobs.length) return null;
      const [job] = committed.jobs;
      assert.equal(committed.jobs.length, 1);
      assert.equal(job.taskId, committed.submission.taskId);
      assert.equal(job.type, "Submission");
      const task = await judging.getTaskToBeSentToJudgeByTaskId(job.taskId, job.priority);
      if (!task) return null;
      assert.deepEqual(task.extraInfo.submissionContent, code);
      const { judgeInfo, testData, samples } = task.extraInfo;
      return { timeLimit: judgeInfo.timeLimit, answer: testData["1.ans"], samples };
    }
  };
}

test("an unavailable pin creates no submission, detail or job, and a retry pins the original version", async () => {
  const f = submissionPinFixture();
  const current = f.versionStore.current;
  f.versionStore.current = async () => { throw new Error("version store unavailable"); };
  await assert.rejects(f.submit, error => error.getStatus() === 503 && error.getResponse().error === "DATA_VERSION_UNAVAILABLE");
  assert.deepEqual(f.committed, { jobs: [] });
  assert.equal(await f.dispatchAfterEdit(), null);
  f.versionStore.current = current;
  await f.submit();
  assert.deepEqual([f.committed.submission.problemDataVersionId, f.committed.detail.submissionId, f.committed.jobs.length], [9, 1, 1]);
});

test("a dangling explicit pin fails its leased task and records the missing version and problem", async () => {
  const f = submissionPinFixture();
  await f.submit();
  assert.equal(f.committed.submission.problemDataVersionId, f.original.id);
  f.versions.delete(f.original.id);
  await assert.rejects(f.dispatchAfterEdit(), /Pinned data version 9 is missing for problem 1/);
  const [job] = f.committed.jobs;
  const queue = Object.assign(Object.create(JudgeQueueService.prototype), {
    taskServices: new Map([["Submission", f.judging]]),
    connection: { transaction: (_isolation, work) => work({}), query: () => [{ type: job.type }] },
    endLease: (_tx, id, fence, owner, state) => {
      assert.deepEqual([id, fence, owner, state], [job.taskId, 5, "operator-test", "Failed"]);
      return true;
    }
  });
  const lease = { job, fence: 5, owner: { connectionId: "operator-test", judgeClientId: 1 }, skip: [] };
  assert.equal(await queue.prepare(lease), null);
  assert.equal(f.committed.submission.taskId, null);
  assert.equal(f.committed.submission.status, "SystemError");
  assert.match(f.committed.detail.result.systemMessage, /Pinned data version 9 is missing for problem 1/);
});

test("a valid pin dispatches the original settings, files and samples after a problem edit", async () => {
  const f = submissionPinFixture();
  await f.submit();
  assert.equal(f.committed.submission.problemDataVersionId, f.original.id);
  assert.deepEqual(await f.dispatchAfterEdit(), {
    timeLimit: 1000, answer: "answer-A", samples: [{ inputData: "1", outputData: "A" }]
  });
});

test("legacy pins require every registry row even before hash backfill", async () => {
  const {dataVersionDigest}=require("../problem/problem-data-version.service.ts");
  const row=submissionPinFixture().original;
  const digest=row.digest=dataVersionDigest(row);
  let files=[{uuid:"input",sha256:null},{uuid:"answer-A",sha256:"b".repeat(64)}];
  const store=Object.assign(Object.create(FileService.prototype),{fileRepository:{find:({where})=>{
    assert.deepEqual(where.uuid.value,["input","answer-A"]);
    return files;
  }}});
  const versions=new ProblemDataVersionService({findOneBy:()=>row},null,store);
  assert.equal(await versions.findById(row.id,"dispatch"),row);
  files=files.slice(1);
  assert.equal(await versions.findById(row.id,"dispatch"),null);
  assert.equal(row.digest,digest);
});

test("an expired Hack target and rejudge keep their pin, a conflicting hash quarantines it", async () => {
  const {dataVersionDigest}=require("../problem/problem-data-version.service.ts");
  const {HackService}=require("../hack/hack.service.ts");
  const {ContestRejudgeCandidates}=require("../contest/contest-rejudge-candidate.ts");
  const f=submissionPinFixture();
  await f.submit();
  const row=f.original;
  row.testData[0].sha256="a".repeat(64);
  row.testData[1].sha256="b".repeat(64);
  const digest=row.digest=dataVersionDigest(row);
  const saved=structuredClone(row);
  const hashes={"answer-A":"b".repeat(64)};
  const manager={
    transaction:(_isolation,work)=>work(manager),
    findOne:()=>f.problem,
    getRepository:()=>({update:(where,changes)=>{
      assert.deepEqual(where,{id:row.id,digest});
      Object.assign(row,changes);
    }})
  };
  f.judging.problemDataVersionService=new ProblemDataVersionService(
    {manager,findOneBy:()=>row},null,{getContentHashes:async()=>hashes});
  const {submission,detail}=f.committed;
  await assert.rejects(HackService.prototype.targetData.call({submissionJudging:f.judging},submission,f.problem),
    error=>error.getResponse().error==="HACK_TARGET_DATA_UNAVAILABLE");
  assert.deepEqual(row,saved);
  const candidate=Object.assign(Object.create(ContestRejudgeCandidates.prototype),{
    judging:f.judging,task:()=>({dataVersionId:row.id}),
    db:{manager:{findOneBy:entity=>entity===SubmissionEntity?{...submission}:entity===SubmissionDetailEntity?detail:f.problem}}
  });
  await assert.rejects(candidate.prepare("historical",1),/Pinned data version 9 is missing/);
  assert.deepEqual(row,saved);
  hashes.input="a".repeat(64);
  assert.equal((await f.dispatchAfterEdit()).answer,"answer-A");
  delete hashes.input;
  row.testData[1].sha256="c".repeat(64);
  assert.equal(dataVersionDigest(row),digest);
  await assert.rejects(f.dispatchAfterEdit(),/Pinned data version 9 is missing/);
  assert.equal(row.digest,"invalid-9");
});

test("only a historical null pin uses current files, settings and samples", async () => {
  const f = submissionPinFixture();
  await f.submit();
  f.committed.submission.problemDataVersionId = null;
  assert.deepEqual(await f.dispatchAfterEdit(), {
    timeLimit: 2000, answer: "answer-B", samples: [{ inputData: "1", outputData: "B" }]
  });
});

test("pin failure on rejudge preserves an already completed result and creates no replacement task", async () => {
  const f = submissionPinFixture();
  await f.submit();
  Object.assign(f.committed.submission, { taskId: null, status: "Accepted", score: 100 });
  Object.assign(f.committed.detail, { result: finished("Accepted") });
  f.committed.jobs.length = 0;
  const before = structuredClone(f.committed);
  f.versionStore.current = () => null;
  await assert.rejects(() => f.judging.rejudgeSubmission(f.committed.submission), error => error.getResponse().error === "DATA_VERSION_UNAVAILABLE");
  assert.deepEqual(f.committed, before);
});

test(
  "reproducible judging (real MariaDB)",
  { skip: !configPath && "needs LLMOJ_DATA_VERSION_TEST_DB_CONFIG", timeout: 180000 },
  async t => {
    const config = require("js-yaml").load(fs.readFileSync(configPath, "utf8")).services.database;
    const ds = new DataSource({
      ...config,
      entities: [
        UserEntity,
        UserAuthEntity,
        ProblemEntity,
        ProblemSampleEntity,
        ProblemJudgeInfoEntity,
        ProblemFileEntity,
        FileEntity,
        SubmissionEntity,
        SubmissionDetailEntity,
        SubmissionResultHistoryEntity,
        JudgeJobEntity,
        ProblemDataVersionEntity, Active,
        DeferredFileDeletionEntity, ActiveTaskFileEntity,
        StatisticsOutboxEntity,
        ContestScoreRevisionEntity, ContestScoreChangeEntity,
        ...Object.values(require("./contest-score-projection.entity.ts")),
        ...Object.values(require("../contest/contest-publication.entity.ts")),
        ContestVirtualParticipationEntity,
        ContestEntity, ContestRejudgeBatchEntity, ContestRejudgeItemEntity, ContestRejudgeCandidateEntity, ContestRejudgeCandidateResultEntity,
        ProblemDataVersionKeepEntity,
        HackEntity,
        SelfEvalEntity,
        SelfEvalSetEntity, SelfEvalQuotaEntity,
        SettingsEntity
      ],
      dropSchema: true,
      synchronize: true,
      logging: false
    });
    await ds.initialize();
    t.after(async () => {
      await ds.dropDatabase();
      await ds.destroy();
    });

    // In-process stand-ins for the Redis lock and the problem's preprocessed judge info and samples
    const tails = new Map();
    const locks = {
      async lock(key, callback) {
        const previous = tails.get(key) || Promise.resolve();
        let release;
        const gate = new Promise(done => (release = done));
        const tail = previous.then(() => gate);
        tails.set(key, tail);
        await previous;
        try {
          return await callback();
        } finally {
          release();
          if (tails.get(key) === tail) tails.delete(key);
        }
      }
    };
    const content = new Map();
    const problems = ds.getRepository(ProblemEntity);
    const problemService = {
      async readJudgingInputs(problemId, manager) {
        const { judgeInfo, samples } = structuredClone(content.get(problemId));
        return { problemType: "Traditional", judgeInfo,
          samples: judgeInfo.runSamples ? samples : null,
          files: await manager.findBy(ProblemFileEntity, { problemId, type: ProblemFileType.TestData }) };
      },
      getProblemPreprocessedJudgeInfo: async problem => [structuredClone(content.get(problem.id).judgeInfo), true],
      getProblemFiles: async (problem, type) =>
        await ds.getRepository(ProblemFileEntity).findBy({ problemId: problem.id, type }),
      getProblemSamples: async problem => structuredClone(content.get(problem.id).samples),
      findProblemById: async id => await problems.findOneBy({ id }),
      lockProblemById: async (id, _type, callback) => await callback(await problems.findOneBy({ id }))
    };
    const removedObjects = [];
    const fileService = {
      async deleteFile(uuids, manager) {
        const list = [].concat(uuids);
        if (list.length) await manager.delete(FileEntity, { uuid: In(list) });
        return async () => {
          removedObjects.push(...list);
        };
      },
      signDownloadLink: async () => "signed",
      getContentHashes: (uuids, manager, includeUnhashed) =>
        FileService.prototype.getContentHashes.call({ fileRepository: ds.getRepository(FileEntity) }, uuids, manager, includeUnhashed)
    };
    const configService = {
      config: {
        preference: { serverSideOnly: { dynamicTaskPriority: false } },
        resourceLimit: { problemSamplesToRun: 2, submissionFileSize: 1 }
      }
    };
    const versions = Object.create(ProblemDataVersionService.prototype);
    Object.assign(versions, {
      connection: ds,
      problemDataVersionRepository: ds.getRepository(ProblemDataVersionEntity),
      problemService,
      fileService,
      configService,
      redisService: { takeTurn: async () => true }
    });
    versions.problemAccess =
      versions.problemFiles =
      versions.problemTags =
      versions.problemLocks =
        versions.problemService;
    const retention = Object.assign(Object.create(TestDataRetentionService.prototype), {
      connection: ds,
      fileService,
      redisService: { takeTurn: async () => true },
      policyService: Object.assign(Object.create(TestDataRetentionPolicyService.prototype), { connection: ds })
    });
    const setPolicy = async policy =>
      await ds.query("REPLACE INTO settings (`key`, value) VALUES ('test-data-retention', ?)", [JSON.stringify(policy)]);
    // The priority each judge task was queued with
    const queued = new Map();
    const outbox = Object.assign(Object.create(StatisticsOutboxService.prototype), {
      connection: ds, contestScores: new ContestScoreRevisionService(ds)
    });
    const svc = Object.create(SubmissionService.prototype);
    Object.assign(svc, {
      connection: ds,
      submissionRepository: ds.getRepository(SubmissionEntity),
      submissionDetailRepository: ds.getRepository(SubmissionDetailEntity),
      problemService,
      problemDataVersionService: versions,
      testDataRetentionService: retention,
      statisticsOutboxService: outbox,
      lockService: locks,
      submissionStatisticsService: { onSubmissionUpdated: async () => {} },
      judgeGateway: { notifyCancellation() {} },
      judgeQueueService: { cancel: async (_id, tx) => assert.ok(tx.queryRunner.isTransactionActive),
        enqueue: async (taskId, type, priority) => queued.set(taskId, priority),
        notifyJobsAvailable() {}
      },
      submissionProgressService: { emitSubmissionEvent: async () => {} },
      auditService: { log: async () => {} },
      configService,
      fileService,
      metricSubmissionJudgeTime: { observe() {} },
      problemTypeFactoryService: {
        type: () => ({
          shouldUploadAnswerFile: () => false,
          getCodeLanguageAndAnswerSizeFromSubmissionContentAndFile: async () => ({ language: "cpp", answerSize: 13 }),
          getTimeAndMemoryUsedFromFinishedSubmissionProgress: () => ({ timeUsed: 4, memoryUsed: 8 })
        })
      }
    });
    svc.problemAccess = svc.problemFiles = svc.problemTags = svc.problemLocks = svc.problemService;

    // The judging half and the permission rules of the submission service, with the same collaborators
    const judging = Object.assign(Object.create(SubmissionJudgingService.prototype), svc);
    const access = Object.assign(Object.create(SubmissionAccessService.prototype), svc);
    judging.submissionAccessService = access;
    svc.submissionJudgingService = judging;
    const admin = { id: 1, isAdmin: true };

    let nextId = 1;
    async function user() {
      const id = nextId++;
      await ds.query(
        "INSERT INTO user (id, username, email, nickname, bio, avatarInfo, isAdmin, acceptedProblemCount, submissionCount, rating, publicEmail) VALUES (?, ?, ?, '', '', '', 0, 0, 0, 1500, 0)",
        [id, `u${id}`, `u${id}@example.invalid`]
      );
      return { id };
    }
    const owner = await user();
    async function file(problemId, filename, type = ProblemFileType.TestData) {
      const uuid = crypto.randomUUID();
      await ds.getRepository(FileEntity).insert({ uuid, size: 3, uploadTime: new Date() });
      await ds.getRepository(ProblemFileEntity).save({ problemId, type, filename, uuid });
      return uuid;
    }
    async function problem(judgeInfo = { timeLimit: 1000, runSamples: false }) {
      const id = nextId++;
      await ds.query(
        "INSERT INTO problem (id, type, isPublic, ownerId, locales, submissionCount, acceptedSubmissionCount) VALUES (?, 'Traditional', 1, ?, '[\"en_US\"]', 0, 0)",
        [id, owner.id]
      );
      content.set(id, { judgeInfo, samples: [] });
      return await problems.findOneBy({ id });
    }
    const submit = async (submitter, p, contest) => (await svc.createSubmission(
      submitter, p, code, null, contest && (async () => ({ ...contest, submitTime: new Date() }))
    ))[1];
    const load = async id => await ds.getRepository(SubmissionEntity).findOneBy({ id });
    const finish = async (id, status, judgeRuntimeId) =>
      assert.equal(
        await judging.onTaskProgress(
          (await load(id)).taskId,
          finished(status),
          judgeRuntimeId === undefined ? undefined : { judgeRuntimeId, confirm: async () => true }
        ),
        true
      );
    const counts = async (p, u) => [
      plain(await ds.query("SELECT submissionCount, acceptedSubmissionCount FROM problem WHERE id = ?", [p.id]))[0],
      plain(await ds.query("SELECT submissionCount, acceptedProblemCount FROM user WHERE id = ?", [u.id]))[0]
    ];

    await t.test("guarded admission, old writers, sealed manifest replacement, rollback and maintenance", async t => {
      const {JUDGING_TRIGGERS, missingJudgingGuards} = await import("../../../../deploy/judging-schema.mjs");
      const {checkJudgingData} = await import("../../../../deploy/check-judging-data.mjs");
      const {transactionWithRetry} = require("../database/transaction-retry.ts");
      const {registerSealedProblemFiles} = require("../problem/problem-file.service.ts");
      const {readJudgingInputs} = require("../problem/problem.service.ts");
      const factory = new ProblemTypeFactoryService(new ProblemTypeTraditionalService());
      for (const sql of JUDGING_TRIGGERS) await ds.query(sql);
      assert.deepEqual(await missingJudgingGuards(ds),[]);
      const p=await problem(), problemId=p.id, actor=await user(), counts=[];
      const settings={runSamples:true,timeLimit:1000,subtasks:null};
      await ds.manager.insert(ProblemJudgeInfoEntity,{problemId,judgeInfo:settings});
      await ds.manager.insert(ProblemSampleEntity,{problemId,data:[]});
      const inputs = {readJudgingInputs:(id,tx)=>readJudgingInputs(id,tx,factory)};
      const live=new ProblemDataVersionService(ds.getRepository(ProblemDataVersionEntity),inputs,fileService,configService,
        { counter:()=>({inc:({result})=>counts.push(result)}) });
      await live.onModuleInit();
      const active=()=>ds.manager.findOneByOrFail(Active,{problemId});
      const pin=()=>transactionWithRetry(ds,"READ COMMITTED",tx=>live.current(p,tx,"pin"));
      const makeFile=(filename)=>({filename,type:"TestData",size:3,sha256:"b".repeat(64),uuid:crypto.randomUUID()});
      const original=[makeFile("1.in"),makeFile("1.out"),makeFile("private.zip")];
      const install=async(tx,entries,retire,limit)=>{
        await tx.findOne(ProblemEntity,{where:{id:problemId},lock:{mode:"pessimistic_write"}});
        await registerSealedProblemFiles(tx,problemId,entries,retire);
        await tx.update(ProblemJudgeInfoEntity,{problemId},{judgeInfo:{...settings,timeLimit:limit}});
      };
      try {
        assert.equal((await checkJudgingData(ds,live,transactionWithRetry)).missing,1);
        assert.equal(await ds.manager.count(Active),0);
        assert.equal(await ds.manager.count(ProblemDataVersionEntity),0);
        const cold=await Promise.all(Array.from({length:8},()=>pin()));
        const first=await active();
        assert.ok(cold.every(row=>row.id===first.versionId));
        assert.equal(Number(first.generation),1);
        await transactionWithRetry(ds,"READ COMMITTED",tx=>install(tx,original,[],2000));
        const next=await active();
        assert.equal(Number(next.generation),Number(first.generation)+1);
        const retained=await live.findById(next.versionId);
        assert.equal(retained.judgeInfo.timeLimit,2000);
        assert.equal(retained.testData.length,3);
        assert.deepEqual(retained.judgeInfo.subtasks[0].testcases,[{inputFile:"1.in",outputFile:"1.out"}]);
        assert.equal(next.digest,(await live.current(p)).digest);
        const before=inputs.readJudgingInputs;
        inputs.readJudgingInputs=()=>assert.fail("warm admission must not rebuild");
        judging.problemDataVersionService=live;
        const submission=await submit(actor,p);
        assert.equal(submission.problemDataVersionId,next.versionId);
        inputs.readJudgingInputs=before;
        const dispatched=await judging.getTaskToBeSentToJudgeByTaskId(submission.taskId,1);
        assert.deepEqual(Object.keys(dispatched.extraInfo.testData).sort(),["1.in","1.out"]);
        assert.equal(Object.keys(dispatched.fileHashes).length,2);
        assert.equal(counts.at(-1),"hit");
        await assert.rejects(transactionWithRetry(ds,"READ COMMITTED",async tx=>{
          await install(tx,[makeFile("1.in")],[original[0]],3000);
          throw Error("undo");
        }),/undo/);
        assert.deepEqual(await active(),next);
        const held=Promise.withResolvers(), commit=Promise.withResolvers();
        const writer=transactionWithRetry(ds,"READ COMMITTED",async tx=>{
          await install(tx,[makeFile("1.in")],[original[0]],2000);
          held.resolve(); await commit.promise;
        });
        await Promise.race([held.promise,writer]);
        const reader=pin();
        commit.resolve();
        await writer;
        const replaced=await reader;
        assert.notEqual(replaced.id,next.versionId);
        assert.equal(replaced.digest,(await live.current(p)).digest);
        assert.equal((await live.findById(next.versionId)).testData[0].uuid,retained.testData[0].uuid);
        const retired=await ds.manager.findOneByOrFail(FileEntity,{uuid:original[0].uuid});
        await ds.manager.delete(FileEntity,retired.id);
        try {
          for(const repair of [false,true]){
            const scan=await checkJudgingData(ds,live,transactionWithRetry,repair);
            assert.deepEqual([scan.match,scan.activeExpired,scan.historicalExpired,scan.repaired,scan.errors],[1,0,1,0,0]);
          }
          await assert.rejects(judging.getTaskToBeSentToJudgeByTaskId(submission.taskId,1),/Pinned data version/);
          assert.equal((await live.findById(next.versionId)).digest,next.digest);
        } finally {
          await ds.manager.insert(FileEntity,retired);
        }
        await transactionWithRetry(ds,"READ COMMITTED",tx=>install(tx,[],[original[1]],2000));
        assert.notEqual((await active()).versionId,replaced.id);
        await ds.query("UPDATE problem_file SET uuid=? WHERE problemId=? AND filename='1.in'",[original[1].uuid,problemId]);
        assert.equal((await active()).revision,"");
        assert.equal((await pin()).digest,(await live.current(p)).digest);
        const prior=await active();
        await ds.manager.update(ProblemSampleEntity,{problemId},{data:[{inputData:"new sample"}]});
        assert.equal((await active()).revision,"");
        await ds.manager.update(Active,{problemId},{revision:prior.revision}); // Simulate a missed invalidation.
        const audit=await checkJudgingData(ds,live,transactionWithRetry);
        assert.equal(audit.mismatch,1);
        assert.deepEqual(await active(),prior);
        live.admissions=255;
        assert.notEqual((await pin()).digest,prior.digest);
        assert.equal(counts.at(-1),"mismatch");
        await ds.manager.update(Active,{problemId},{versionId:next.versionId});
        assert.equal((await checkJudgingData(ds,live,transactionWithRetry,true)).repaired,1);
        assert.equal((await checkJudgingData(ds,live,transactionWithRetry)).match,1);
        await ds.manager.delete(Active,{problemId});
        assert.equal((await pin()).id,(await active()).versionId);
        await ds.manager.update(ProblemJudgeInfoEntity,{problemId},{judgeInfo:settings});
        assert.equal((await active()).revision,"");
        assert.equal((await pin()).digest,(await live.current(p)).digest);
        await finish(submission.id,"Accepted");

        await t.test("simultaneous admissions repair a stale nonempty revision only once",async()=>{
          const previous=await active();
          await ds.manager.update(Active,{problemId},{revision:"prior-guard-signature"});
          const start=counts.length;
          const admitted=await Promise.all(Array.from({length:8},()=>submit(actor,p)));
          assert.ok(admitted.every(row=>row.problemDataVersionId===previous.versionId));
          assert.equal(Number((await active()).generation),Number(previous.generation)+1);
          assert.equal(counts.slice(start).filter(result=>result==="stale").length,1);
          for (const row of admitted) await finish(row.id,"Accepted");
        });

        await t.test("an internal upload locks before sealing and publishes a current registry during competing edits",async()=>{
          const uploader=bareProblemServices();
          let seal;
          Object.assign(uploader,{
            connection:ds, lockManageProblemFile:(_id,_type,work)=>work(p),
            redisService:{generationCache:{invalidate:async()=>{}}},
            fileService:{async processUploadRequest(_upload,_limit,tx){
              await tx.findBy(ProblemFileEntity,{problemId});
              await seal(tx);
              return tx.save(FileEntity,tx.create(FileEntity,{uuid:crypto.randomUUID(),uploadTime:new Date(),size:3}));
            }}
          });
          const upload=name=>uploader.addProblemFile(p,"TestData",{},name,true);
          const started=Promise.withResolvers(),release=Promise.withResolvers();
          seal=async()=>{
            await assert.rejects(transactionWithRetry(ds,"READ COMMITTED",tx=>
              tx.query("SELECT id FROM problem WHERE id=? FOR UPDATE NOWAIT",[problemId])),
              error=>error.driverError?.errno===1205);
            started.resolve();
            await release.promise;
          };
          const uploading=upload("extra.txt");
          await Promise.race([started.promise,uploading]);
          const editing=transactionWithRetry(ds,"READ COMMITTED",tx=>install(tx,[],[],3210));
          release.resolve();
          await Promise.all([uploading,editing]);
          assert.equal((await active()).digest,(await live.current(p)).digest);
          assert.equal((await live.findById((await active()).versionId)).judgeInfo.timeLimit,3210);

          seal=async()=>ds.query("UPDATE problem_file SET uuid=? WHERE problemId=? AND filename='1.in'",
            [original[2].uuid,problemId]);
          assert.equal(await upload("extra2.txt"),null);
          const published=await active();
          assert.ok(published.revision);
          assert.equal((await pin()).id,published.versionId);
          assert.equal(published.digest,(await live.current(p)).digest);
        });

        await t.test("corrupt retained JSON is reported read-only and replaced for both repair and unsampled pins",async()=>{
          for(const column of ["judgeInfo","testData","sha256"]){
            const healthy=await active();
            const id=healthy.versionId;
            const change=column==="judgeInfo"?{judgeInfo:{timeLimit:17}}:{testData:[]};
            if(column==="sha256"){
              const {testData}=await live.findById(id);
              testData.find(file=>file.sha256).sha256="f".repeat(64);
              change.testData=testData;
            }
            await ds.manager.update(ProblemDataVersionEntity,id,change);
            if(column!=="sha256")assert.equal(await live.findById(id),null);
            const dirty=await active();
            assert.equal(dirty.revision,"");
            assert.equal((await checkJudgingData(ds,live,transactionWithRetry)).mismatch,1);
            assert.deepEqual(await active(),dirty);
            assert.equal((await ds.manager.findOneByOrFail(ProblemDataVersionEntity,{id})).digest,healthy.digest);
            if(column!=="testData")assert.equal((await checkJudgingData(ds,live,transactionWithRetry,true)).repaired,1);
            const fresh=await pin();
            assert.equal((await ds.manager.findOneByOrFail(ProblemDataVersionEntity,{id})).digest,"invalid-"+id);
            assert.notEqual(fresh.id,id);
            assert.equal(fresh.digest,healthy.digest);
            assert.equal((await live.current(p)).id,fresh.id);
            assert.equal((await checkJudgingData(ds,live,transactionWithRetry)).match,1);
          }
        });

        // One transition per bulk statement even for thousands of trigger firings.
        await ds.query("CREATE TRIGGER count_invalidations AFTER UPDATE ON problem_active_data FOR EACH ROW SET @changes=COALESCE(@changes,0)+1");
        try {
          await assert.rejects(transactionWithRetry(ds,"READ COMMITTED",async tx=>{
            const rows=Array.from({length:2048},(_,i)=>[problemId,"TestData",`bulk-${i}`,crypto.randomUUID()]);
            await tx.query("SET @changes=0");
            const started=performance.now();
            await tx.query("INSERT INTO problem_file (problemId,type,filename,uuid) VALUES "+rows.map(()=>"(?,?,?,?)").join(","),rows.flat());
            t.diagnostic(`2048 guarded inserts in ${Math.round(performance.now()-started)} ms`);
            assert.equal(Number((await tx.query("SELECT @changes AS n"))[0].n),1);
            throw Error("discard bulk fixture");
          }),/discard bulk fixture/);
        } finally { await ds.query("DROP TRIGGER count_invalidations"); }
        await t.test("trigger recreation fences an edit during the gap, and a dummy replacement disables hits",async()=>{
          const create=JUDGING_TRIGGERS.find(sql=>sql.startsWith("CREATE TRIGGER invalidate_problem_file_update "));
          const drop="DROP TRIGGER invalidate_problem_file_update";
          const previous=await active();
          await ds.query("SELECT SLEEP(0.03)"); // MariaDB CREATED has hundredth-second resolution.
          await ds.query(drop);
          await ds.query("UPDATE problem_file SET uuid=? WHERE problemId=? AND filename='1.in'",[original[0].uuid,problemId]);
          await ds.query(create);
          await live.refreshGuards();
          const repaired=await pin();
          assert.equal(counts.at(-1),"stale");
          assert.notEqual(repaired.digest,previous.digest);
          assert.equal(repaired.digest,(await live.current(p)).digest);
          await ds.query(drop);
          await ds.query("CREATE TRIGGER invalidate_problem_file_update AFTER UPDATE ON problem_file FOR EACH ROW SET @dummy=1");
          try {
            await live.refreshGuards();
            await pin();
            await pin();
            assert.deepEqual(counts.slice(-2),["stale","match"]);
          } finally {
            await ds.query(drop);
            await ds.query(create);
          }
          await live.refreshGuards();
          await pin();
          await pin();
          assert.deepEqual(counts.slice(-2),["stale","hit"]);
        });
        live.onModuleDestroy();
        await ds.query("DROP TRIGGER invalidate_problem_sample_update");
        await live.onModuleInit();
        try {
          const last=await active();
          await ds.manager.update(ProblemSampleEntity,{problemId},{data:[]});
          assert.equal((await active()).revision,last.revision);
          assert.notEqual((await pin()).digest,last.digest);
          await pin();
          assert.deepEqual(counts.slice(-2),["stale","match"]);
        } finally {
          await ds.query(JUDGING_TRIGGERS.find(sql=>sql.startsWith("CREATE TRIGGER invalidate_problem_sample_update ")));
        }
      } finally {
        judging.problemDataVersionService=versions;
        live.onModuleDestroy();
        await ds.manager.delete(DeferredFileDeletionEntity,{uuid:In(original.map(row=>row.uuid))});
      }
    });

    await t.test("pin, submission, detail, outbox and durable judge job commit or roll back together", async () => {
      const submitter = await user(), p = await problem();
      const registered = () => Promise.all([Active, ProblemDataVersionEntity, SubmissionEntity, SubmissionDetailEntity,
        JudgeJobEntity, StatisticsOutboxEntity, SubmissionResultHistoryEntity].map(entity => ds.manager.count(entity)));
      const queue = judging.judgeQueueService, enqueue = queue.enqueue, record = outbox.record, read = versions.current;
      queue.enqueue = JudgeQueueService.prototype.enqueue;
      const before = await registered();
      try {
        versions.current = () => { throw new Error("injected version failure"); };
        await assert.rejects(submit(submitter, p), error => error.getStatus() === 503 && error.getResponse().error === "DATA_VERSION_UNAVAILABLE");
        assert.deepEqual(await registered(), before);
        versions.current = read;
        outbox.record = async () => { throw new Error("fail after queue insert"); };
        await assert.rejects(submit(submitter, p), /fail after queue insert/);
        assert.deepEqual(await registered(), before, "the version and the durable job also rolled back");
        outbox.record = record;
        const saved = await submit(submitter, p);
        assert.equal((await ds.manager.findOneBy(JudgeJobEntity, { taskId: saved.taskId })).state, "Queued");
        assert.equal((await ds.manager.findOneBy(ProblemDataVersionEntity, { id: saved.problemDataVersionId })).problemId, p.id);
        await finish(saved.id, "Accepted");
        const final = await load(saved.id), detail = await svc.getSubmissionDetail(final);
        assert.equal(detail.result.completion.taskId, saved.taskId);
        const countsAfter = await registered();
        versions.current = () => { throw new Error("injected outage on rejudge"); };
        await assert.rejects(judging.rejudgeSubmission(final, admin), error => error.getResponse().error === "DATA_VERSION_UNAVAILABLE");
        assert.deepEqual(await load(saved.id), final);
        assert.deepEqual(await svc.getSubmissionDetail(final), detail);
        assert.deepEqual(await registered(), countsAfter);
      } finally { queue.enqueue = enqueue; outbox.record = record; versions.current = read; }
    });

    await t.test(
      "equal content shares a version; edits make the next one; concurrent submitters create one",
      async () => {
        const p = await problem();
        const first = await versions.current(p);
        assert.equal(first.version, 1);
        assert.equal((await versions.current(p)).id, first.id);
        content.get(p.id).judgeInfo = { runSamples: false, timeLimit: 1000 };
        assert.equal((await versions.current(p)).id, first.id, "the order of keys doesn't matter");
        content.get(p.id).judgeInfo.timeLimit = 2000;
        assert.equal((await versions.current(p)).version, 2);
        content.get(p.id).judgeInfo.timeLimit = 1000;
        assert.equal((await versions.current(p)).id, first.id, "reverting reuses the earlier version");
        await file(p.id, "1.in");
        assert.equal((await versions.current(p)).version, 3);
        content.get(p.id).judgeInfo.timeLimit = 3000;
        const concurrent = await Promise.all(Array.from({ length: 8 }, () => versions.current(p)));
        assert.equal(new Set(concurrent.map(version => version.id)).size, 1);
        assert.deepEqual(
          (await ds.getRepository(ProblemDataVersionEntity).findBy({ problemId: p.id }))
            .map(version => version.version)
            .sort(),
          [1, 2, 3, 4]
        );
      }
    );

    await t.test(
      "a submission is judged with the data it was submitted with; a rejudge uses the current data",
      async () => {
        const submitter = await user();
        const p = await problem({
          timeLimit: 1000,
          runSamples: true,
          subtasks: [{ scoringType: "Sum", testcases: [{inputFile:"1.in"}] }]
        });
        content.get(p.id).samples = [{ inputData: "1" }, { inputData: "2" }, { inputData: "3" }];
        const before = await file(p.id, "1.in");
        const s = await submit(submitter, p);
        assert.ok(s.problemDataVersionId);

        // The problem changes while the submission waits
        content.get(p.id).judgeInfo.timeLimit = 2000;
        content.get(p.id).samples = [{ inputData: "changed" }];
        const after = crypto.randomUUID();
        await ds.getRepository(FileEntity).insert({ uuid: after, size: 3, uploadTime: new Date() });
        await ds.getRepository(ProblemFileEntity).update({ problemId: p.id, filename: "1.in" }, { uuid: after });

        let task = (await judging.getTaskToBeSentToJudgeByTaskId(s.taskId, 1)).extraInfo;
        assert.equal(task.judgeInfo.timeLimit, 1000);
        assert.deepEqual(plain(task.testData), { "1.in": before });
        assert.deepEqual(
          plain(task.samples),
          [{ inputData: "1" }, { inputData: "2" }],
          "the samples it ran, as many as configured"
        );
        await finish(s.id, "Accepted");

        await judging.rejudgeSubmission(await load(s.id), admin);
        const rejudged = await load(s.id);
        task = (await judging.getTaskToBeSentToJudgeByTaskId(rejudged.taskId, 1)).extraInfo;
        assert.equal(task.judgeInfo.timeLimit, 2000);
        assert.deepEqual(plain(task.testData), { "1.in": after });
        assert.deepEqual(plain(await svc.getSubmissionDataVersion(rejudged, p)), {
          version: 2,
          current: true,
          testData: { state: "InUse" }
        });
        content.get(p.id).judgeInfo.timeLimit = 3000;
        assert.deepEqual(plain(await svc.getSubmissionDataVersion(rejudged, p)), {
          version: 2,
          current: false,
          testData: { state: "InUse" }
        });

        // Contest settings still apply on top of the pinned judge info; contest submissions aren't counted. A submission
        // to a contest that hasn't ended is judged before practice (the live contest class, below 0.5).
        await ds.getRepository(ContestEntity).save({
          id: 5,
          title: "Running",
          subtitle: "",
          description: "",
          rule: "ACM",
          startTime: new Date(Date.now() - 3600000),
          endTime: new Date(Date.now() + 3600000),
          ownerId: submitter.id,
          adminIds: [],
          languages: [],
          createdAt: new Date()
        });
        const [problemCounts, userCounts] = await counts(p, submitter);
        const contest = await submit(submitter, p, {
          contestId: 5,
          contestProblemId: 1,
          contestInputFilename: "a.in",
          contestOutputFilename: "a.out",
          contestSubtaskAllOrNothing: true
        });
        assert(queued.get(contest.taskId) < 0.5, `live contest priority ${queued.get(contest.taskId)}`);
        assert(queued.get(rejudged.taskId) >= 1.5, "a rejudge is in its own class");
        task = (await judging.getTaskToBeSentToJudgeByTaskId(contest.taskId, queued.get(contest.taskId))).extraInfo;
        assert.equal(task.judgeInfo.timeLimit, 3000);
        assert.equal(task.judgeInfo.subtasks[0].scoringType, "GroupMin");
        assert.deepEqual(plain(task.judgeInfo.fileIo), { inputFilename: "a.in", outputFilename: "a.out" });
        await finish(contest.id, "Accepted");
        assert.deepEqual(await counts(p, submitter), [problemCounts, userCounts]);

        // Submissions from before data versions are judged with the current data
        await ds
          .getRepository(SubmissionEntity)
          .update(contest.id, { problemDataVersionId: null, taskId: "legacy-task" });
        task = (await judging.getTaskToBeSentToJudgeByTaskId("legacy-task", 1)).extraInfo;
        assert.equal(task.judgeInfo.timeLimit, 3000);
        assert.deepEqual(plain(task.samples), [{ inputData: "changed" }]);
        await ds.getRepository(SubmissionEntity).update(contest.id, { taskId: null });
      }
    );

    await t.test("a rejudge keeps the result it replaces, the five most recent", async () => {
      const submitter = await user();
      const p = await problem();
      const s = await submit(submitter, p);
      const statuses = [
        "Accepted",
        "WrongAnswer",
        "TimeLimitExceeded",
        "Accepted",
        "RuntimeError",
        "WrongAnswer",
        "Accepted"
      ];
      await finish(s.id, statuses[0]);
      for (const [index, status] of statuses.slice(1).entries()) {
        content.get(p.id).judgeInfo.timeLimit = 2000 + index;
        await judging.rejudgeSubmission(await load(s.id), admin);
        assert.equal((await ds.getRepository(SubmissionDetailEntity).findOneBy({ submissionId: s.id })).result, null);
        await finish(s.id, status);
      }
      const earlier = plain(await svc.getEarlierResults(await load(s.id)));
      assert.deepEqual(
        earlier.map(result => result.status),
        ["WrongAnswer", "RuntimeError", "Accepted", "TimeLimitExceeded", "WrongAnswer"],
        "the most recent first"
      );
      assert.deepEqual(
        earlier.map(result => result.dataVersion),
        [6, 5, 4, 3, 2]
      );
      assert.equal(earlier[2].score, 100);
      const kept = await ds.getRepository(SubmissionResultHistoryEntity).findBy({ submissionId: s.id });
      assert.equal(kept.length, 5);
      assert.ok(kept.every(result => result.replacedBy === admin.id && result.result.progressType === "Finished"));
      assert.deepEqual(plain((await counts(p, submitter))[1]), { submissionCount: 1, acceptedProblemCount: 1 });

      // Deleting the submission deletes its history
      await svc.deleteSubmission(await load(s.id));
      assert.equal(await ds.getRepository(SubmissionResultHistoryEntity).countBy({ submissionId: s.id }), 0);
    });

    await t.test(
      "data versions record content hashes, sent with the task; a result records what judged it",
      async () => {
        const sha256 = text => crypto.createHash("sha256").update(text).digest("hex");
        const submitter = await user();
        const p = await problem();
        content.get(p.id).judgeInfo.subtasks=[{testcases:[{inputFile:"1.in"},{inputFile:"2.in"}]}];
        const older = await file(p.id, "1.in");
        const first = await versions.current(p);
        assert.deepEqual(plain(first.testData), [{ filename: "1.in", uuid: older }]);
        // Its hash is recorded later (in the background): the version stays the same
        await ds.getRepository(FileEntity).update({ uuid: older }, { sha256: sha256("one") });
        assert.equal((await versions.current(p)).id, first.id, "recording a hash doesn't make a new version");
        assert.equal(await versions.isCurrent(p, first), true);
        const newer = crypto.randomUUID();
        await ds
          .getRepository(FileEntity)
          .insert({ uuid: newer, size: 3, uploadTime: new Date(), sha256: sha256("two") });
        await ds
          .getRepository(ProblemFileEntity)
          .save({ problemId: p.id, type: ProblemFileType.TestData, filename: "2.in", uuid: newer });
        const second = await versions.current(p);
        assert.equal(second.version, first.version + 1);
        assert.deepEqual(plain(second.testData), [
          { filename: "1.in", uuid: older, sha256: sha256("one") },
          { filename: "2.in", uuid: newer, sha256: sha256("two") }
        ]);

        const s = await submit(submitter, p);
        assert.equal(s.problemDataVersionId, second.id);
        const task = await judging.getTaskToBeSentToJudgeByTaskId(s.taskId, 1);
        assert.deepEqual(plain(task.fileHashes), { [older]: sha256("one"), [newer]: sha256("two") });

        // The result records the runtime its judge client announced; a rejudge keeps it with the replaced result
        const runtime = {
          judgeMachine: "judge-1",
          judgeProgram: "a".repeat(64),
          sandboxImage: "b".repeat(64),
          node: "v24.21.0",
          os: "Ubuntu 26.04",
          kernel: "Linux 7.0.0",
          arch: "x64",
          cpu: "Intel Core i7"
        };
        svc.judgeRuntimeService = {
          describe: async ids => new Map(ids.filter(id => id === 7).map(id => [id, runtime]))
        };
        try {
          await finish(s.id, "Accepted", 7);
          assert.equal((await load(s.id)).judgeRuntimeId, 7);
          assert.deepEqual(plain(await svc.getSubmissionJudgeRuntime(await load(s.id))), runtime);
          await judging.rejudgeSubmission(await load(s.id), admin);
          assert.equal((await load(s.id)).judgeRuntimeId, null, "none while it's judged again");
          // A judge client that announces no runtime
          await finish(s.id, "WrongAnswer");
          assert.equal((await load(s.id)).judgeRuntimeId, null);
          assert.equal(await svc.getSubmissionJudgeRuntime(await load(s.id)), null);
          const [earlier] = plain(await svc.getEarlierResults(await load(s.id)));
          assert.equal(earlier.status, "Accepted");
          assert.deepEqual(earlier.judgeRuntime, runtime);
          assert.equal(
            (await ds.getRepository(SubmissionResultHistoryEntity).findOneBy({ submissionId: s.id })).judgeRuntimeId,
            7
          );
        } finally {
          delete svc.judgeRuntimeService;
        }
      }
    );

    await t.test("removed test data stays until no waiting submission needs it", async () => {
      // Without retention for contests and results, as before the policy
      await setPolicy({ contestDays: 0, resultDays: 0 });
      const submitter = await user();
      const p = await problem();
      content.get(p.id).judgeInfo.subtasks=[{testcases:[{inputFile:"1.in"},{inputFile:"2.in"}]}];
        const kept = await file(p.id, "1.in");
      const removed = await file(p.id, "2.in");
      const attachment = await file(p.id, "statement.pdf", ProblemFileType.AdditionalFile);
      const waiting = await submit(submitter, p);

      const problemFiles = bareProblemServices();
      Object.assign(problemFiles, {
        connection: ds,
        fileService,
        redisService: { generationCache: { invalidate: async () => {} } },
        lockManageProblemFile: async (id, _type, callback) => await callback(await problems.findOneBy({ id })),
        authorizeProblemMutation: async () => {}
      });
      await problemFiles.removeProblemFiles(p, ProblemFileType.TestData, ["2.in"]);
      await problemFiles.removeProblemFiles(p, ProblemFileType.AdditionalFile, ["statement.pdf"]);
      const exists = async uuid => (await ds.getRepository(FileEntity).countBy({ uuid })) === 1;
      assert.equal(await ds.getRepository(ProblemFileEntity).countBy({ problemId: p.id }), 1);
      assert.equal(await exists(removed), true, "kept for the waiting submission");
      assert.equal(await exists(attachment), false, "attachments are deleted at once");
      assert.deepEqual(removedObjects.splice(0), [attachment]);

      assert.equal(await retention.sweepDeferredFiles(), 0, "not within the grace period");
      const later = Date.now() + 20 * 60 * 1000;
      assert.equal(await retention.sweepDeferredFiles(later), 0, "still needed");
      assert.equal(await exists(removed), true);
      assert.equal(
        (await judging.getTaskToBeSentToJudgeByTaskId(waiting.taskId, 1)).extraInfo.testData["2.in"],
        removed
      );

      await finish(waiting.id, "Accepted");
      assert.equal(await retention.sweepDeferredFiles(later), 1);
      assert.equal(await exists(removed), false);
      assert.equal(await exists(kept), true);
      assert.deepEqual(removedObjects.splice(0), [removed]);
      assert.equal(await ds.getRepository(DeferredFileDeletionEntity).count(), 0);

      // A file a problem uses again is never deleted
      const reused = await file(p.id, "3.in");
      await ds.getRepository(DeferredFileDeletionEntity).insert({ uuid: reused, requestedAt: new Date(0) });
      assert.equal(await retention.sweepDeferredFiles(later), 0);
      assert.equal(await exists(reused), true);
      assert.equal(await ds.getRepository(DeferredFileDeletionEntity).count(), 0);
    });

    // Test data removal as the problem page does it
    const removeTestData = async (p, filenames) => {
      const problemFiles = bareProblemServices();
      Object.assign(problemFiles, {
        connection: ds,
        fileService,
        redisService: { generationCache: { invalidate: async () => {} } },
        lockManageProblemFile: async (id, _type, callback) => await callback(await problems.findOneBy({ id })),
        authorizeProblemMutation: async () => {}
      });
      await problemFiles.removeProblemFiles(p, ProblemFileType.TestData, filenames);
    };
    const exists = async uuid => (await ds.getRepository(FileEntity).countBy({ uuid })) === 1;
    const DAY = 24 * 60 * 60 * 1000;
    const near = (date, expected) => assert(Math.abs(new Date(date).getTime() - expected) < 5000, `${date}`);
    const decision = async (uuid, now) => (await retention.report(now)).files.find(file => file.uuid === uuid);
    const noneLeft = async () => {
      await setPolicy({ contestDays: 0, resultDays: 0 });
      while ((await retention.sweepDeferredFiles(Date.now() + 3650 * DAY)) > 0);
      assert.equal(await ds.getRepository(DeferredFileDeletionEntity).count(), 0);
    };

    await t.test("a settled private candidate retains both versions through the jury rollback window",async()=>{
      await setPolicy({contestDays:0,resultDays:0});
      const p=await problem(),priorFile=await file(p.id,"one.in"),prior=await versions.current(p);
      await removeTestData(p,["one.in"]);
      const judgedFile=await file(p.id,"two.in"),judged=await versions.current(p);
      await removeTestData(p,["two.in"]);
      const contest=await ds.manager.save(ContestEntity,{id:987,title:"Jury",subtitle:"",description:"",rule:"ioi",
        startTime:new Date(0),endTime:new Date(),ownerId:owner.id,adminIds:[],languages:[],createdAt:new Date()});
      const batch=await ds.manager.save(ContestRejudgeBatchEntity,{contestId:contest.id,operationId:crypto.randomUUID(),
        operatorId:owner.id,operatorName:"jury",actingOperatorId:owner.id,selection:null,pins:[{problemId:p.id,dataVersionId:judged.id}],
        cutoff:101,state:"completed",createdAt:new Date(),finishedAt:new Date()});
      const key={batchId:batch.id,submissionId:101};
      await ds.manager.insert(ContestRejudgeItemEntity,{...key,submitterId:owner.id,problemId:p.id,dataVersionId:judged.id,status:"done"});
      await ds.manager.insert(ContestRejudgeCandidateEntity,{batchId:batch.id,phase:"pending",baseline:"0".repeat(64)});
      await ds.manager.insert(ContestRejudgeCandidateResultEntity,{...key,prior:{problemDataVersionId:prior.id},judged:{problemDataVersionId:judged.id}});
      const later=Date.now()+365*DAY;
      for (const phase of ["pending","applied"]) {
        await ds.manager.update(ContestRejudgeCandidateEntity,batch.id,{phase});
        assert.equal(await retention.sweepDeferredFiles(later),0);
        assert.equal(await exists(priorFile),true);
        assert.equal(await exists(judgedFile),true);
      }
      await ds.manager.update(ContestRejudgeCandidateEntity,batch.id,{phase:"reverted"});
      await ds.manager.insert(require("../contest/contest-publication.entity.ts").ContestGradeReleaseEntity,
        {contestId:contest.id,batchId:batch.id,actorId:owner.id,activatedAt:new Date(),action:"revert",lastId:0});
      assert.equal(await retention.sweepDeferredFiles(later),0);
      assert.equal(await exists(priorFile),true);
      assert.equal(await exists(judgedFile),true);
      await ds.manager.delete(ContestEntity,contest.id);
      assert.equal(await retention.sweepDeferredFiles(later),2);
      assert.deepEqual(new Set(removedObjects.splice(0)),new Set([priorFile,judgedFile]));
    });

    await t.test("removed test data stays for waiting hacks and self-evaluations, which were given it", async () => {
      await setPolicy({ contestDays: 0, resultDays: 0 });
      const p = await problem();
      const [forHack, forRun, forSet] = [await file(p.id, "1.in"), await file(p.id, "2.in"), await file(p.id, "3.in")];
      const taskId = () => crypto.randomUUID();
      const hack = await ds.getRepository(HackEntity).save({
        submissionId: 1,
        problemId: p.id,
        submitterId: owner.id,
        hackerId: owner.id,
        status: "Pending",
        taskId: taskId(),
        inputData: "1",
        snapshot: { testData: { "1.in": forHack } },
        targetFingerprint: "f",
        createTime: new Date()
      });
      const run = await ds.getRepository(SelfEvalEntity).save({
        scope: `contest:1:problem:${p.id}`,
        problemId: p.id,
        submitterId: owner.id,
        status: "Pending",
        taskId: taskId(),
        content: {},
        snapshot: { testData: { "2.in": forRun } },
        createTime: new Date()
      });
      const set = await ds.getRepository(SelfEvalSetEntity).save({
        scope: `set:${p.id}`,
        problemId: p.id,
        recipeHash: "r",
        configHash: "c",
        status: "Pending",
        taskId: taskId(),
        snapshot: { testData: { "3.in": forSet } },
        createdAt: new Date()
      });
      await restoreSnapshotPins(ds.manager);
      await restoreSnapshotPins(ds.manager);
      assert.equal(await ds.manager.countBy(ActiveTaskFileEntity,{}),3);
      await removeTestData(p, ["1.in", "2.in", "3.in"]);
      const later = Date.now() + 20 * 60 * 1000;
      // Until this release, all three were deleted here while their tasks waited
      assert.equal(await retention.sweepDeferredFiles(later), 0);
      for (const [uuid, kind] of [
        [forHack, "WaitingHack"],
        [forRun, "WaitingSelfEval"],
        [forSet, "WaitingSelfEval"]
      ])
        assert.deepEqual(plain(await decision(uuid, later)).reasons, [{ kind }]);
      await ds.getRepository(HackEntity).update(hack.id, { taskId: null, status: "Success" });
      await ds.getRepository(SelfEvalEntity).update(run.id, { taskId: null });
      await ds.getRepository(SelfEvalSetEntity).update({ scope: set.scope }, { taskId: null });
      assert.equal(await retention.sweepDeferredFiles(later), 3);
      for (const uuid of [forHack, forRun, forSet]) assert.equal(await exists(uuid), false);
    });

    await t.test(
      "contests and judged results keep removed test data for the policy's days, a kept version until released",
      async () => {
        await setPolicy({ contestDays: 30, resultDays: 7 });
        const submitter = await user();
        const p = await problem();
        const first = await file(p.id, "1.in");
        const practice = await submit(submitter, p);
        await finish(practice.id, "Accepted");
        const contestEnd = Date.now() + 2 * DAY;
        await ds.getRepository(ContestEntity).save({
          id: 77,
          title: "Retention cup",
          subtitle: "",
          description: "",
          rule: "ioi",
          startTime: new Date(Date.now() - DAY),
          endTime: new Date(contestEnd),
          ownerId: submitter.id,
          adminIds: [],
          languages: [],
          createdAt: new Date()
        });
        const inContest = await submit(submitter, p, {
          contestId: 77,
          contestProblemId: 1,
          contestInputFilename: null,
          contestOutputFilename: null,
          contestSubtaskAllOrNothing: false
        });
        await finish(inContest.id, "WrongAnswer");
        const v1 = (await load(practice.id)).problemDataVersionId;
        assert.equal((await load(inContest.id)).problemDataVersionId, v1);

        // The test data is replaced
        await removeTestData(p, ["1.in"]);
        const removedAt = Date.now();
        await file(p.id, "1.in");
        let kept = plain(await decision(first, removedAt + 20 * 60 * 1000));
        assert.equal(kept.action, "Keep");
        assert.deepEqual(
          [kept.problemId, kept.filename, kept.versions, kept.size],
          [p.id, "1.in", [1], 3],
          "found through the data version that uses it"
        );
        assert.deepEqual(kept.reasons.map(reason => reason.kind).sort(), ["Contest", "Result"]);
        const contest = kept.reasons.find(reason => reason.kind === "Contest");
        assert.deepEqual([contest.contestId, contest.version], [77, 1]);
        near(contest.until, contestEnd + 30 * DAY);
        near(kept.reasons.find(reason => reason.kind === "Result").until, removedAt + 7 * DAY);
        near(kept.keptUntil, contestEnd + 30 * DAY);
        // What people who can rejudge see: the old version is no longer the problem's, but its data is all there
        const shown = plain(await svc.getSubmissionDataVersion(await load(practice.id), p));
        assert.deepEqual([shown.version, shown.current, shown.testData.state], [1, false, "Retained"]);
        near(shown.testData.retainedUntil, contestEnd + 30 * DAY);
        assert.deepEqual(shown.testData.reasons.sort(), ["Contest", "Grace", "Result"], "just removed");

        // A rejudge five days later keeps the earlier result: seven days from then
        await judging.rejudgeSubmission(await load(practice.id), admin);
        await finish(practice.id, "Accepted");
        await ds.query("UPDATE submission_result_history SET replacedAt = ? WHERE submissionId = ?", [
          new Date(removedAt + 5 * DAY),
          practice.id
        ]);
        const [earlier] = plain(await svc.getEarlierResults(await load(practice.id)));
        assert.deepEqual([earlier.dataVersion, earlier.testData.state], [1, "Retained"]);
        kept = plain(await decision(first, removedAt + 8 * DAY));
        assert.deepEqual(
          kept.reasons.map(reason => reason.kind).sort(),
          ["Contest", "EarlierResult"],
          "the results' seven days from the removal are over"
        );
        near(kept.reasons.find(reason => reason.kind === "EarlierResult").until, removedAt + 12 * DAY);
        // The contest submission's own result (still version 1) is a result too: seven days after the removal
        assert.equal((await decision(first, removedAt + 7 * DAY - 60000)).reasons.length, 3);
        assert.deepEqual(
          (await decision(first, removedAt + 13 * DAY)).reasons.map(reason => reason.kind),
          ["Contest"],
          "only the contest's days are left"
        );
        assert.equal((await decision(first, contestEnd + 31 * DAY)).action, "Delete");
        assert.equal(await retention.sweepDeferredFiles(contestEnd + 29 * DAY), 0, "the cleanup does as the report says");
        assert.equal(await exists(first), true);
        const report = await retention.report(contestEnd + 29 * DAY);
        assert.deepEqual(plain(report.kept), { files: 1, bytes: 3 });
        assert.deepEqual(plain(report.byReason), [{ kind: "Contest", files: 1, bytes: 3 }]);

        // Kept by a problem manager: whatever the policy, until released
        const version = await versions.findById(v1);
        assert.equal(await retention.keep(version, submitter), true);
        kept = plain(await decision(first, contestEnd + 400 * DAY));
        assert.deepEqual([kept.action, kept.keptUntil], ["Keep", undefined]);
        assert.deepEqual(kept.reasons, [{ kind: "Kept", version: 1, keptBy: submitter.id }]);
        const keptShown = plain((await retention.describeAvailability([v1], contestEnd + 400 * DAY)).get(v1));
        assert.deepEqual([keptShown.state, keptShown.keptBy, keptShown.retainedUntil], ["Retained", `u${submitter.id}`, undefined]);
        assert.equal(await retention.sweepDeferredFiles(contestEnd + 400 * DAY), 0);
        await retention.release(version);
        assert.equal(await retention.sweepDeferredFiles(contestEnd + 400 * DAY), 1);
        assert.equal(await exists(first), false);
        // Metadata only from now on: the results stay readable, nothing can be kept
        assert.equal((await svc.getSubmissionDataVersion(await load(inContest.id), p)).testData.state, "Deleted");
        assert.equal(plain(await svc.getEarlierResults(await load(practice.id)))[0].testData.state, "Deleted");
        assert.equal(plain(await svc.getEarlierResults(await load(practice.id)))[0].status, "Accepted");
        assert.equal(await retention.keep(version, submitter), false);
        await noneLeft();
      }
    );

    await t.test("a version kept while a cleanup deletes its files is kept or refused, never half kept", async () => {
      await setPolicy({ contestDays: 0, resultDays: 0 });
      const submitter = await user();
      const later = Date.now() + 20 * 60 * 1000;
      const evaluate = retention.evaluate;
      try {
        // Kept after the cleanup's first look: its second look, with the records locked, keeps the file
        let p = await problem();
        let removed = await file(p.id, "1.in");
        let s = await submit(submitter, p);
        await finish(s.id, "Accepted");
        let version = await versions.findById((await load(s.id)).problemDataVersionId);
        await removeTestData(p, ["1.in"]);
        retention.evaluate = async function (rows, now, manager) {
          const result = await evaluate.call(this, rows, now, manager);
          if (!manager) {
            retention.evaluate = evaluate;
            assert.equal(result.find(file => file.uuid === removed).action, "Delete");
            assert.equal(await retention.keep(version, submitter), true);
          }
          return result;
        };
        assert.equal(await retention.sweepDeferredFiles(later), 0);
        assert.equal(await exists(removed), true);
        await retention.release(version);
        assert.equal(await retention.sweepDeferredFiles(later), 1);

        // Kept while the cleanup deletes: it waits for the deletion, then finds the file gone
        p = await problem();
        removed = await file(p.id, "1.in");
        s = await submit(submitter, p);
        await finish(s.id, "Accepted");
        version = await versions.findById((await load(s.id)).problemDataVersionId);
        await removeTestData(p, ["1.in"]);
        let keeping = null;
        retention.evaluate = async function (rows, now, manager) {
          const result = await evaluate.call(this, rows, now, manager);
          if (manager) {
            retention.evaluate = evaluate;
            keeping = retention.keep(version, submitter);
            await new Promise(resolve => setTimeout(resolve, 300));
          }
          return result;
        };
        assert.equal(await retention.sweepDeferredFiles(later), 1);
        assert.equal(await keeping, false);
        assert.equal(await ds.getRepository(ProblemDataVersionKeepEntity).countBy({ problemDataVersionId: version.id }), 0);
      } finally {
        retention.evaluate = evaluate;
      }
      await noneLeft();
    });

    for (const kind of ["Hack","SelfEval","SelfEvalPrepare","Rejudge"]) {
      await t.test(`file settlement races ${kind} admission in both lock orders`, {timeout:15000}, async () => {
        const {HackService}=require("../hack/hack.service.ts");
        const {SelfEvalService}=require("../self-eval/self-eval.service.ts");
        for(const first of ["admit","delete"]) {
          await noneLeft();
          const p=await problem(), uuid=await file(p.id,"1.in"), testData={"1.in":uuid,"again":uuid};
          const pin=await versions.current(p);
          const s=await submit(owner,p);
          await finish(s.id,"Accepted");
          await removeTestData(p,["1.in"]);
          const now=Date.now()+DAY;
          assert.equal((await decision(uuid,now)).action,"Delete");
          const gate=Promise.withResolvers(), locked=Promise.withResolvers();
          const pause=async()=>{locked.resolve();await gate.promise;};
          const queue={enqueue:pause,notifyJobsAvailable(){}};
          const ctx={problem:p,scope:`contest:7:problem:${p.id}`,quotaScope:`contest:${p.id}`,limit:1,
            recipeHash:"r",configHash:"c",testData,languages:["cpp:c++17"],judgeInfo:{selfEval:{subtaskIds:[1]}}};
          const self=Object.assign(Object.create(SelfEvalService.prototype),{db:ds,locks,problemLocks:problemService,queue,context:async()=>ctx});
          const hack=Object.assign(Object.create(HackService.prototype),{db:ds,locks,queue,files:{fileExistsInMinio:async()=>true}});
          if(kind==="SelfEval") await ds.manager.insert(SelfEvalSetEntity,{scope:ctx.scope,problemId:p.id,
            status:"Ready",recipeHash:"r",configHash:"c",snapshot:{},createdAt:new Date()});
          // Freeze the version selection just before removal, as on a retry with an immutable pin.
          const runner=Object.assign(Object.create(judging),{judgeQueueService:queue,
            problemDataVersionService:Object.assign(Object.create(versions),{check:async()=>({pin})})});
          const admit=async()=>{
            if(kind==="Hack") return hack.admit(ds.manager.create(HackEntity,{submissionId:s.id,problemId:p.id,
              submitterId:owner.id,hackerId:owner.id,createTime:new Date(),inputData:"x",targetFingerprint:"f",snapshot:{testData}}));
            if(kind==="SelfEvalPrepare") return self.prepareContext(ctx,owner,true);
            if(kind==="SelfEval") return self.create(owner,{problemId:p.id,contestId:7,
              content:{language:"cpp",code:"int main(){}",compileAndRunOptions:{compiler:"g++",std:"c++17",O:"2",m:"64"}}});
            return runner.rejudgeSubmission(await load(s.id),admin);
          };
          const cleanup=Object.create(retention);
          cleanup.evaluate=async(rows,at,manager)=>{
            const result=await retention.evaluate(rows,at,manager);
            if(manager && first==="delete") await pause();
            return result;
          };
          const sweep=()=>cleanup.sweepDeferredFiles(now);
          const one=first==="admit"?admit():sweep();
          const secondStarted=Promise.withResolvers();
          let two;
          try {
            await Promise.race([one.then(()=>assert.fail("first transaction did not pause")),locked.promise]);
            // Observe the second connection issue the competing lock, not just a pending JS promise.
            const create=ds.createQueryRunner;
            ds.createQueryRunner=function(...args){
              const runner=create.apply(this,args), query=runner.query;
              runner.query=function(sql,...params){
                const result=query.call(this,sql,...params);
                if(/deferred_file_deletion/i.test(sql)&&/FOR UPDATE|LOCK IN SHARE MODE/i.test(sql)) secondStarted.resolve();
                return result;
              };
              return runner;
            };
            try {
              two=first==="admit"?sweep():admit();
              await Promise.race([secondStarted.promise,two.then(()=>assert.fail("missing competing lock"))]);
              const blocked=await Promise.race([two.then(()=>false),new Promise(resolve=>setTimeout(()=>resolve(true),80))]);
              assert.equal(blocked,true);
            } finally {ds.createQueryRunner=create;}
          } finally {gate.resolve();}
          const result=await one;
          if(first==="delete"){
            assert.equal(result,1);
            await assert.rejects(two,e=>e.getResponse()?.error===(kind==="Hack"?"HACK_TARGET_DATA_UNAVAILABLE":"DATA_VERSION_UNAVAILABLE"));
            assert.equal(await exists(uuid),false);
            assert.equal(await ds.manager.countBy(ActiveTaskFileEntity,{uuid}),0);
            assert.equal(await ds.manager.countBy(SelfEvalQuotaEntity,{scope:ctx.quotaScope}),0);
            assert.equal((await load(s.id)).status,"Accepted");
          } else {
            assert.equal(await two,0);
            assert.equal(await exists(uuid),true);
            const expected=kind==="Rejudge"?"WaitingSubmission":kind==="Hack"?"WaitingHack":"WaitingSelfEval";
            assert.ok((await decision(uuid,now)).reasons.some(r=>r.kind===expected));
            if(kind==="Rejudge") await finish(s.id,"Accepted");
            else {
              const pin=await ds.manager.findOneByOrFail(ActiveTaskFileEntity,{uuid});
              assert.equal(await ds.manager.countBy(ActiveTaskFileEntity,{uuid}),1);
              await (kind==="Hack"?hack:self).onTaskFailed(pin.taskId,"finished");
              assert.equal(await ds.manager.countBy(ActiveTaskFileEntity,{uuid}),0);
            }
            assert.equal(await retention.sweepDeferredFiles(now),1);
          }
        }
        await noneLeft();
      });
    }

    await t.test("files the policy keeps don't hold up the cleanup of later ones", async () => {
      await setPolicy({ contestDays: 0, resultDays: 0 });
      const p = await problem();
      // More than a cleanup's page, given to a waiting hack, then one nothing keeps, removed later
      const held = Array.from({ length: 1001 }, () => crypto.randomUUID());
      await ds.getRepository(FileEntity).insert(held.map(uuid => ({ uuid, size: 1, uploadTime: new Date() })));
      await ds
        .getRepository(DeferredFileDeletionEntity)
        .insert(held.map(uuid => ({ uuid, requestedAt: new Date(Date.now() - 2 * DAY) })));
      const hack = await ds.getRepository(HackEntity).save({
        submissionId: 1,
        problemId: p.id,
        submitterId: owner.id,
        hackerId: owner.id,
        status: "Pending",
        taskId: crypto.randomUUID(),
        inputData: "1",
        snapshot: { testData: Object.fromEntries(held.map((uuid, i) => [`${i}.in`, uuid])) },
        targetFingerprint: "f",
        createTime: new Date()
      });
      await restoreSnapshotPins(ds.manager);
      const probe=ds.createQueryRunner();
      try {
        const {stream}=await probe.connect();
        assert.ok(Number.isSafeInteger(stream?.bytesRead));
        const start=stream.bytesRead;
        const previous=await probe.query("SELECT id,snapshot FROM hack WHERE taskId IS NOT NULL");
        const before=stream.bytesRead-start;
        assert.ok(previous.some(row=>row.id===hack.id));
        const initial=stream.bytesRead;
        const refs=await retention.waitingTaskFiles(probe.manager,[held[0]]);
        const after=stream.bytesRead-initial;
        assert.deepEqual([...refs.get(held[0])],["WaitingHack"]);
        assert.ok(after>0 && after<before/4);
        const plan=await probe.query("EXPLAIN SELECT DISTINCT p.uuid FROM active_task_file p JOIN hack h ON h.taskId=CAST(p.taskId AS BINARY) WHERE p.uuid IN (?)",[[held[0]]]);
        t.diagnostic(JSON.stringify({files:held.length,before,after,plan:plan.map(({table,type,key,rows})=>({table,type,key,rows}))}));
      } finally {await probe.release();}
      const free = crypto.randomUUID();
      await ds.getRepository(FileEntity).insert({ uuid: free, size: 1, uploadTime: new Date() });
      await ds.getRepository(DeferredFileDeletionEntity).insert({ uuid: free, requestedAt: new Date(Date.now() - DAY) });
      assert.equal(await retention.sweepDeferredFiles(), 1);
      assert.equal(await exists(free), false);
      assert.equal(await ds.getRepository(DeferredFileDeletionEntity).count(), 1001);
      await ds.getRepository(HackEntity).update(hack.id, { taskId: null });
      await noneLeft();
    });

    await t.test("counts change exactly with the submissions, also concurrently", async () => {
      const users = [await user(), await user()];
      const ps = [await problem(), await problem()];
      const all = [];
      for (let round = 0; round < 3; round++)
        all.push(...(await Promise.all(users.flatMap(u => ps.map(p => submit(u, p))))));
      for (const p of ps)
        assert.deepEqual((await counts(p, users[0]))[0], { submissionCount: 6, acceptedSubmissionCount: 0 });
      await Promise.all(all.map(s => finish(s.id, "Accepted")));
      for (const p of ps)
        assert.deepEqual((await counts(p, users[0]))[0], { submissionCount: 6, acceptedSubmissionCount: 6 });
      for (const u of users)
        assert.deepEqual((await counts(ps[0], u))[1], { submissionCount: 6, acceptedProblemCount: 2 });
      await Promise.all(all.map(async s => await judging.rejudgeSubmission(await load(s.id), admin)));
      for (const u of users) assert.equal((await counts(ps[0], u))[1].acceptedProblemCount, 0);
      await Promise.all(all.map((s, index) => finish(s.id, index % 3 === 0 ? "Accepted" : "WrongAnswer")));
      assert.deepEqual(
        users.map(u => all.filter((s, index) => s.submitterId === u.id && index % 3 === 0).length > 0),
        [true, true]
      );

      // A failure recording the change of the counts stores nothing: the result is reported again later
      const s = await submit(users[0], ps[0]);
      const before = await counts(ps[0], users[0]);
      const record = outbox.record;
      outbox.record = async () => {
        throw new Error("forced record failure");
      };
      try {
        await assert.rejects(
          judging.onTaskProgress((await load(s.id)).taskId, finished("Accepted")),
          /forced record failure/
        );
      } finally {
        outbox.record = record;
      }
      assert.equal((await load(s.id)).status, "Pending");
      assert.deepEqual(await counts(ps[0], users[0]), before);
      await finish(s.id, "Accepted");
      assert.equal(await ds.getRepository(StatisticsOutboxEntity).count(), 0, "every change was applied");
    });

    await t.test("changes recorded before a crash are applied once by a later replay", async () => {
      const submitter = await user();
      const p = await problem();
      // The process "stops" after its transactions commit, before applying the changes they recorded
      const apply = outbox.apply;
      outbox.apply = async () => {};
      let waiting;
      try {
        waiting = [await submit(submitter, p), await submit(submitter, p)];
        await finish(waiting[0].id, "Accepted");
      } finally {
        outbox.apply = apply;
      }
      assert.deepEqual(await counts(p, submitter), [
        { submissionCount: 0, acceptedSubmissionCount: 0 },
        { submissionCount: 0, acceptedProblemCount: 0 }
      ]);
      assert.equal(await outbox.replay(), 0, "recent changes are left to the process that recorded them");
      const pending = (await ds.getRepository(StatisticsOutboxEntity).find()).map(record => record.id);
      assert.equal(pending.length, 6);
      // Another process replays while this one applies the same records
      await Promise.all([outbox.replay(0), outbox.apply(pending), outbox.replay(0)]);
      const expected = [
        { submissionCount: 2, acceptedSubmissionCount: 1 },
        { submissionCount: 2, acceptedProblemCount: 1 }
      ];
      assert.deepEqual(await counts(p, submitter), expected);
      assert.equal(await outbox.replay(0), 0);
      await outbox.apply(pending);
      assert.deepEqual(await counts(p, submitter), expected, "each change counts once");
    });

    await t.test("the rebuild command finds and corrects differences, also while results change", async () => {
      const { rebuildStatistics } = await import(path.resolve(__dirname, "../../../../deploy/rebuild-statistics.mjs"));
      const clean = await rebuildStatistics(ds);
      assert.deepEqual([clean.problems.differing, clean.users.differing], [0, 0], "every count above was exact");

      const submitter = await user();
      const p = await problem();
      const waiting = [];
      for (let i = 0; i < 12; i++) waiting.push(await submit(submitter, p));
      await ds.query("UPDATE problem SET submissionCount = 99, acceptedSubmissionCount = 7 WHERE id = ?", [p.id]);
      await ds.query("UPDATE user SET acceptedProblemCount = 5 WHERE id = ?", [submitter.id]);
      const found = await rebuildStatistics(ds);
      assert.deepEqual(plain(found.problems.sample), [{ id: p.id, stored: [99, 7], counted: [12, 0] }]);
      assert.deepEqual(plain(found.users.sample), [{ id: submitter.id, stored: [12, 5], counted: [12, 0] }]);
      assert.equal(found.problems.corrected, 0, "checking changes nothing");

      // Results arrive while the counts are rebuilt
      await Promise.all([
        ...waiting.map((s, index) => finish(s.id, index % 2 ? "Accepted" : "WrongAnswer")),
        rebuildStatistics(ds, { apply: true }),
        rebuildStatistics(ds, { apply: true })
      ]);
      const after = await rebuildStatistics(ds);
      assert.deepEqual([after.problems.differing, after.users.differing], [0, 0]);
      assert.deepEqual(await counts(p, submitter), [
        { submissionCount: 12, acceptedSubmissionCount: 6 },
        { submissionCount: 12, acceptedProblemCount: 1 }
      ]);
    });

    await t.test("dynamic bursts use one connection per admission and missing jobs keep their full priority", {timeout:45000},async()=>{
      const {AsyncLocalStorage}=require("node:async_hooks");
      const {SubmissionOccupancyService}=require("./submission-occupancy.service.ts");
      const small=new DataSource({...config,entities:ds.options.entities,extra:{connectionLimit:2,queueLimit:64},
        logging:false,synchronize:false,dropSchema:false});
      await small.initialize();
      try {
        const p=await problem(),actor=await user();
        const dynamic={config:{...configService.config,preference:{serverSideOnly:{dynamicTaskPriority:true}}}};
        const live=new ProblemDataVersionService(small.getRepository(ProblemDataVersionEntity),problemService,fileService,dynamic);
        await live.onModuleInit();
        await small.transaction("READ COMMITTED",tx=>live.publish(tx,p.id));
        const context=new AsyncLocalStorage();
        const waits=[],elapsed=[],sources=[],violations=[];
        const timings={pool:{observe:value=>waits.push(value)},transaction:{observe:value=>{
          elapsed.push(value);
          const scope=context.getStore();
          if(scope)scope.done=true;
        }},priorities:{inc:({source})=>sources.push(source)}};
        let aggregates=0;
        small.subscribers.push({beforeQuery({queryRunner,query}) {
          if (/SUM\(totalOccupiedTime\)/i.test(query)) aggregates++;
          const scope=context.getStore();
          if(!scope||scope.done)return;
          scope.runner??=queryRunner;
          if(scope.runner!==queryRunner || /SUM\(|AVG\(|STD\(|FROM .?problem_file/i.test(query))violations.push(scope.id);
        }});
        await small.manager.insert(SubmissionEntity,{problemId:p.id,submitterId:actor.id,submitTime:new Date(),
          isPublic:true,status:"Accepted",score:100,totalOccupiedTime:100});
        const occupancy=new SubmissionOccupancyService(small,dynamic);
        await occupancy.refresh();
        const queue=Object.assign(Object.create(JudgeQueueService.prototype),{
          connection:small,taskServices:new Map(),notifyJobsAvailable(){}
        });
        const countsService=Object.assign(Object.create(outbox),{connection:small});
        const services={connection:small,configService:dynamic,submissionRepository:small.getRepository(SubmissionEntity),
          statisticsOutboxService:countsService,problemDataVersionService:live,admissionMetrics:timings,
          occupancy,judgeQueueService:queue};
        const dispatcher=Object.assign(Object.create(judging),services);
        const submitter=Object.assign(Object.create(svc),services,{submissionJudgingService:dispatcher});
        await small.manager.update(ContestEntity,5,{endTime:new Date(Date.now()+3600000)});
        const submitted=await Promise.all(Array.from({length:16},(_,id)=>context.run({id},async()=>{
          const [,row]=await submitter.createSubmission(actor,p,code,null,id%2 ? undefined :
            async tx=>{assert.equal(tx.connection,small);return {contestId:5,contestProblemId:1,submitTime:new Date()};});
          return row;
        })));
        assert.deepEqual(violations,[]);
        assert.equal(aggregates,1);
        assert.equal(waits.length,16);assert.equal(elapsed.length,16);
        assert.deepEqual(sources,Array(16).fill("snapshot"));
        const ids=submitted.map(row=>row.taskId);
        const jobs=async()=>new Map((await small.manager.findBy(JudgeJobEntity,{taskId:In(ids)}))
          .map(row=>[row.taskId,Number(row.priority)]));
        const originals=await jobs();
        assert.equal(originals.size,16);
        for(const [i,row] of submitted.entries()){
          assert.equal(originals.get(row.taskId),row.judgePriority);
          assert.equal(Math.round(row.judgePriority)||0,i%2);
        }
        await small.manager.update(ContestEntity,5,{endTime:new Date(Date.now()-60000)});
        await small.manager.delete(JudgeJobEntity,{taskId:In(ids)});
        assert.equal((await jobs()).size,0);
        queue.registerTaskType("Submission",{listActiveTasks:async()=>(await dispatcher.listActiveTasks()).filter(job=>ids.includes(job.taskId))});
        await queue.recoverActiveTasks(true);
        assert.deepEqual(await jobs(),originals);
        live.onModuleDestroy();
      } finally {
        await small.destroy();
      }
    });
  }
);

test("automatic pairing, hidden samples, language-specific sources and custom checkers select only required files",async()=>{
  const {judging,original}=submissionPinFixture();
  const names=["1.in","1.ans","hidden-input","hidden-output","extra.h","checker.cpp","ignored.txt","other.h"];
  original.testData=names.map((filename,i)=>({filename,uuid:"id"+i,sha256:String(i).repeat(64)}));
  const raw={...original.judgeInfo,subtasks:null,hiddenSamples:[{inputFile:names[2],outputFile:names[3]}],
    extraSourceFiles:{cpp:{"lib.h":names[4]},java:{"other.h":names[7]}},checker:{type:"custom",filename:names[5]}};
  original.judgeInfo=new ProblemTypeTraditionalService().preprocessJudgeInfo(raw,original.testData);
  const before=structuredClone(original);
  const data=await judging.resolveJudgingData({problemDataVersionId:9,contestId:7,contestSubtaskAllOrNothing:true,
    contestInputFilename:"contest.in",contestOutputFilename:"contest.out"},{id:1});
  const task=await judging.buildSubmissionTask("assigned",0,{content:code},data);
  assert.deepEqual(Object.keys(task.extraInfo.testData),names.slice(0,6));
  assert.deepEqual(Object.keys(task.fileHashes),original.testData.slice(0,6).map(file=>file.uuid));
  assert.equal(task.extraInfo.judgeInfo.subtasks[0].scoringType,"GroupMin");
  assert.equal(task.extraInfo.judgeInfo.fileIo.inputFilename,"contest.in");
  assert.deepEqual(task.extraInfo.judgeInfo.extraSourceFiles,{cpp:{"lib.h":"extra.h"}});
  assert.deepEqual(task.extraInfo.samples.at(-1),{inputFileUuid:"id2",outputFileUuid:"id3",hidden:true});
  const skip=await judging.buildSubmissionTask("skip",0,{content:{...code,skipSamples:true}},data);
  assert.equal(skip.extraInfo.samples,null);
  assert.deepEqual(Object.keys(skip.extraInfo.testData),["1.in","1.ans","extra.h","checker.cpp"]);
  assert.deepEqual(original,before);
});

test("communication, interaction and submit-answer each get their own helpers and data",async()=>{
  const {judging,original}=submissionPinFixture();
  judging.problemTypeFactoryService={type:kind=>({shouldUploadAnswerFile:()=>kind==="SubmitAnswer"})};
  judging.fileService={signDownloadLink:async()=>"signed"};
  const files=["in","out","grader","manager","interactor","cpp.h","helper.h","unused","checker"];
  const data={...original,testData:files.map(filename=>({filename,uuid:filename})),
    judgeInfo:{subtasks:[{testcases:[{inputFile:"in",outputFile:"out"}]}],
      extraSourceFiles:{cpp:{"cpp.h":"cpp.h"},c:{"c.h":"helper.h"},java:{"java.h":"unused"}}}};
  for(const [problemType,options,expected] of [
    ["Communication",{manager:{filename:"manager",language:"c"},grader:{filename:"grader"}},["in","grader","manager","cpp.h","helper.h"]],
    ["Interaction",{interactor:{filename:"interactor",language:"c"}},["in","interactor","cpp.h","helper.h"]],
    ["SubmitAnswer",{checker:{type:"custom",filename:"checker"}},["in","out","checker"]]
  ]) {
    const {extraInfo}=await judging.buildSubmissionTask("id",1,{content:problemType==="SubmitAnswer"?{}:code,fileUuid:"answer"},
      {...data,problemType,judgeInfo:{...data.judgeInfo,...options}});
    assert.deepEqual(Object.keys(extraInfo.testData),expected);
    if(problemType==="SubmitAnswer")assert.equal(extraInfo.file.uuid,"answer");
  }
});

test("shared occupancy refresh coalesces, computes population spread, expires and tolerates missing data",async()=>{
  const {SubmissionOccupancyService}=require("./submission-occupancy.service.ts");
  const pending=Promise.withResolvers();
  let calls=0;
  const occupancy=new SubmissionOccupancyService({query:async sql=>{
    assert.match(sql,/SUM\(totalOccupiedTime\).*INTERVAL 15 MINUTE GROUP BY submitterId/);
    if(++calls===1)return await pending.promise;
    throw Error("offline");
  }});
  const first=occupancy.refresh();
  assert.equal(occupancy.refresh(),first);
  assert.equal(occupancy.get(2),null);
  pending.resolve([{submitterId:2,total:"20"},{submitterId:3,total:10},{submitterId:4,total:null}]);
  await first;
  assert.deepEqual(occupancy.get(2),{total:20,average:15,deviation:5});
  assert.deepEqual(occupancy.get(4),{total:0,average:15,deviation:5});
  assert.equal(calls,1);
  await occupancy.refresh();
  assert.equal(occupancy.get(2).total,20);
  occupancy.snapshot.started-=30000;
  assert.equal(occupancy.get(2),null);
  assert.equal(calls,2);
  const empty=new SubmissionOccupancyService({query:async()=>[{submitterId:2,total:null}]});
  await empty.refresh();
  assert.equal(empty.get(2),null);
});

test("dynamic admission reads only the transaction, degrades to static order and repairs the original operation",async()=>{
  const {makeSubmissionPriority}=require("./submission-priority.ts");
  const {judging}=submissionPinFixture();
  judging.configService.config.preference.serverSideOnly.dynamicTaskPriority=true;
  let snapshot={total:25,average:15,deviation:5}, reads=0, live=true;
  const saved=[], queued=[];
  const manager={
    async query(sql,args){assert.match(sql,/^SELECT 1 FROM contest/);assert.deepEqual(args,[9]);return live?[{}]:[];},
    async save(row){saved.push(structuredClone(row));},
    async countBy(entity,filter){
      assert.equal(entity,SubmissionEntity);
      assert.deepEqual(filter,{status:"Pending",submitterId:7});
      reads++;return 4;
    }
  };
  judging.connection=judging.submissionRepository=new Proxy({},{get(){assert.fail("outside read");}});
  judging.occupancy={get:id=>{assert.equal(id,7);return snapshot;}};
  judging.judgeQueueService={enqueue:(taskId,type,priority,tx)=>{
    assert.equal(tx,manager);assert.equal(type,"Submission");queued.push({taskId,priority});
  }};
  const row=(id,contestId)=>({id,contestId,submitterId:7});
  await judging.queueJudgeTask(row(10,9),false,manager);
  await judging.queueJudgeTask(row(11),false,manager);
  live=false;
  await judging.queueJudgeTask(row(12,9),true,manager);
  snapshot=null;
  await judging.queueJudgeTask(row(13,9),false,manager);
  assert.equal(reads,2);
  assert.deepEqual(queued.map(j=>j.priority),[
    makeSubmissionPriority(10,4,25,15,5,0),makeSubmissionPriority(11,4,25,15,5,1),
    makeSubmissionPriority(12,0,0,0,0,2),makeSubmissionPriority(13,0,0,0,0,1)
  ]);
  judging.submissionRepository={createQueryBuilder:()=>({
    select(fields){assert.ok(fields.includes("judgePriority"));return this;},where(){return this;},getRawMany:()=>saved
  })};
  assert.deepEqual(await judging.listActiveTasks(),queued);
  saved[0].taskId=crypto.randomUUID();
  delete saved[1].judgePriority;
  const old=await judging.listActiveTasks();
  assert.deepEqual(old.slice(0,2).map(job=>Math.round(job.priority)),[2,2]);
});

test("priority counters publish once after commit, even on a deadlock after enqueue",async()=>{
  for(const commit of [true,false]){
    const {judging,connection,submit,committed}=submissionPinFixture();
    const counted=[];
    judging.admissionMetrics={priorities:{inc:labels=>{
      assert.equal(committed.jobs.length,1);
      counted.push(labels.source);
    }}};
    const transact=connection.transaction.bind(connection);
    let attempts=0;
    connection.transaction=(level,work)=>transact(level,async tx=>{
      const result=await work(tx);
      assert.equal(tx.jobs.length,1);
      assert.deepEqual(counted,[]);
      if(++attempts===1)throw Object.assign(Error("deadlock"),{errno:1213});
      if(!commit)throw Error("rollback");
      return result;
    });
    if(commit)await submit();
    else await assert.rejects(submit(),/rollback/);
    assert.equal(attempts,2);
    assert.deepEqual(counted,commit?["static"]:[]);
  }
});

test("pool wait and transaction timings cover complete attempts and only the committed rejudge mutates the caller",async()=>{
  const {SubmissionAdmissionMetrics}=require("./submission-admission.ts");
  const {judging,problem}=submissionPinFixture();
  const records=[],events=[];
  const histogram=Object.assign(name=>({observe:value=>records.push({name,value})}),{exponentialBuckets:()=>[]});
  judging.admissionMetrics=new SubmissionAdmissionMetrics({histogram,counter:()=>({inc(){}})});
  const original=Object.assign(new SubmissionEntity(),{id:23,score:100,taskId:"initial"});
  const seen=[];
  const manager={transaction:async(level,run)=>{
    assert.equal(level,"READ COMMITTED");
    const result=await run(manager);
    assert.equal(original.taskId,"initial");
    if(seen.length<=2)throw Object.assign(Error("conflict"),{errno:seen.length===1?1020:1213});
    events.push("commit");
    return result;
  }};
  judging.connection={createQueryRunner:()=>({manager,connect:async()=>events.push("checkout"),release:async()=>events.push("release")})};
  judging.queuePinnedSubmission=async(tx,attempt)=>{
    assert.equal(tx,manager);assert.notEqual(attempt,original);
    assert.equal(attempt.taskId,"initial");
    attempt.taskId=crypto.randomUUID();seen.push(attempt.taskId);
    return async()=>events.push("notify");
  };
  await judging.judgeSubmission(original,true,problem);
  assert.equal(seen.length,3);
  assert.equal(original.taskId,seen.at(-1));
  assert.deepEqual(events,["checkout","commit","release","notify"]);
  assert.deepEqual(records.map(row=>row.name),["libreoj_submission_admission_pool_wait_seconds","libreoj_submission_admission_transaction_seconds"]);
  assert.ok(records.every(row=>row.value>=0));
});

test("publication takes current locking reads of every judging input in problem-first order",async()=>{
  const {readJudgingInputs}=require("../problem/problem.service.ts");
  const records=new Map([
    [ProblemEntity,{type:"Traditional"}],
    [ProblemJudgeInfoEntity,{judgeInfo:{runSamples:true}}],
    [ProblemSampleEntity,{data:[]}],
    [ProblemFileEntity,[]]
  ]);
  const order=[];
  const read=async(entity,options)=>{
    assert.equal(options.lock.mode,"pessimistic_read");
    order.push(entity);
    return records.get(entity);
  };
  await readJudgingInputs(1,{findOneOrFail:read,find:read},{type:()=>({preprocessJudgeInfo:info=>info})});
  assert.deepEqual(order,[...records.keys()]);
});

test("a precommit publication reads final settings once, warm pins avoid the manifest, sampled disagreement repairs it",async()=>{
  const {publishJudgingData}=require("../problem/problem-publication.ts");
  const {dataVersionDigest}=require("../problem/problem-data-version.service.ts");
  const p={id:21,type:"Traditional"},versions=new Map(),results=[],reads=[];
  const content={problemType:p.type,judgeInfo:{timeLimit:1000},files:[{filename:"1.in",uuid:"a"}],samples:null};
  let pointer;
  const locks=[];
  const expired=new Set();
  const manager={
    create:(_entity,fields)=>fields,
    findOne:async(entity,options)=>{
      assert.ok(options.lock);
      return entity===Active?pointer:p;
    },
    createQueryBuilder(entity){
      if (!entity) return {
        insert(){return this;},into(target){assert.equal(target,Active);return this;},
        values(){return this;},orUpdate(){return this;},execute(){locks.push("exclusive");}
      };
      assert.equal(entity,Active);
      const query={
        select(name){assert.doesNotMatch(name,/testData|judgeInfo|samples/);return this;},
        leftJoin(){return this;},where(){return this;},andWhere(){return this;},
        setLock(mode){assert.equal(mode,"pessimistic_read");locks.push("shared");return this;},
        getRawOne:()=>({...pointer,versionDigest:versions.get(pointer.versionId).digest,problemType:p.type})
      };
      query.addSelect=query.select;
      return query;
    },
    getRepository(entity){
      assert.equal(entity,ProblemDataVersionEntity);
      return {
        findOne:({where,lock})=>{
          assert.equal(lock.mode,"pessimistic_read");
          return [...versions.values()].find(row=>Object.entries(where).every(([key,value])=>row[key]===value));
        },
        update:({id,digest},changes)=>{
          assert.equal(versions.get(id).digest,digest);
          Object.assign(versions.get(id),changes);
        },
        createQueryBuilder:()=>({select(){return this;},where(){return this;},getRawOne:()=>({version:versions.size})}),
        create:row=>row,
        insert:row=>{row.id=versions.size+1;versions.set(row.id,structuredClone(row));}
      };
    },
    async insert(entity,row){assert.equal(entity,Active);pointer=row;},
    async update(entity,where,row){assert.equal(entity,Active);assert.equal(where.problemId,p.id);pointer=row;}
  };
  const service=new ProblemDataVersionService({},{
    readJudgingInputs:(id,tx)=>{assert.equal(id,p.id);assert.equal(tx,manager);reads.push("read");return structuredClone(content);}
  },{getContentHashes:(ids,tx)=>{assert.equal(tx,manager);return Object.fromEntries(ids.filter(id=>!expired.has(id)).map(id=>[id,"b".repeat(64)]));}},
  {config:{resourceLimit:{problemSamplesToRun:2}}},
  {counter:()=>({inc:({result})=>results.push(result)})});
  const {JUDGING_TRIGGERS}=await import("../../../../deploy/judging-schema.mjs");
  const definitions=JUDGING_TRIGGERS.map(sql=>({definition:sql.slice("CREATE TRIGGER ".length),created:"2026-01-01"}));
  let triggers=definitions;
  service.problemDataVersionRepository.manager={query:async()=>structuredClone(triggers)};
  await service.refreshGuards();
  publishJudgingData(manager,p.id);
  content.judgeInfo.timeLimit=2000;
  publishJudgingData(manager,p.id);
  await service.beforeTransactionCommit({manager,queryRunner:{transactionDepth:1}});
  assert.equal(reads.length,1);
  assert.equal(versions.get(pointer.versionId).judgeInfo.timeLimit,2000);
  assert.equal(pointer.digest,dataVersionDigest(versions.get(pointer.versionId)));
  const pin=()=>service.current(p,manager,"pin");
  const warm=await pin();
  assert.deepEqual(warm,{id:pointer.versionId,digest:pointer.digest});
  assert.equal(reads.length,1);
  expired.add("a");
  const savedPointer=structuredClone(pointer);
  const {checkJudgingData,judgingDataExitCode}=await import("../../../../deploy/check-judging-data.mjs");
  const db={query:async(sql,args)=>sql.includes("COUNT(DISTINCT v.id)")?[{expired:"2"}]:args[0]?[]:[p]};
  const audit=await checkJudgingData(db,service,(_db,_isolation,work)=>work(manager),true);
  assert.deepEqual([audit.activeExpired,audit.historicalExpired,audit.mismatch,audit.errors,audit.repaired],[1,2,0,0,0]);
  assert.equal(judgingDataExitCode(audit),1);
  assert.equal(judgingDataExitCode({...audit,activeExpired:0}),0);
  service.admissions=255;
  assert.equal(await pin(),null);
  assert.equal(results.at(-1),"expired");
  assert.deepEqual(pointer,savedPointer);
  assert.equal(versions.get(warm.id).digest,warm.digest);
  content.files[0].uuid="b";
  service.admissions=255;
  service.lastCheck=-Infinity;
  const changed=await pin();
  assert.equal(results.at(-1),"mismatch");
  assert.notEqual(changed.id,warm.id);
  assert.equal(versions.get(warm.id).testData[0].uuid,"a");
  assert.equal(versions.get(warm.id).digest,warm.digest);
  assert.equal(versions.get(changed.id).testData[0].uuid,"b");
  assert.equal(Number(pointer.generation),2);
  const before=structuredClone(pointer);
  pointer.revision="old-format";
  assert.equal((await service.check(manager,p.id)).result,"stale");
  assert.equal(pointer.revision,"old-format");
  locks.length=0;
  assert.equal((await pin()).digest,before.digest);
  assert.deepEqual(locks,["exclusive","shared"]);
  assert.equal(Number(pointer.generation),3);
  assert.notEqual(pointer.revision,"old-format");
  for(const column of ["judgeInfo","testData","sha256"]){
    const id=pointer.versionId;
    if(column==="sha256") versions.get(id).testData[0].sha256="d".repeat(64);
    else versions.get(id)[column]=column==="judgeInfo"?{timeLimit:999}:[{filename:"1.in",uuid:"wrong"}];
    const saved=structuredClone(pointer);
    assert.equal((await service.check(manager,p.id)).result,"mismatch");
    assert.deepEqual(pointer,saved);
    assert.equal(versions.get(id).digest,saved.digest);
    service.admissions=255;
    service.lastCheck=-Infinity;
    const fixed=await pin();
    assert.equal(results.at(-1),"mismatch");
    assert.notEqual(fixed.id,id);
    assert.equal(versions.get(id).digest,"invalid-"+id);
    assert.equal(versions.get(fixed.id).testData[0].sha256,"b".repeat(64));
    assert.equal(fixed.digest,saved.digest);
    assert.equal(dataVersionDigest(versions.get(fixed.id)),saved.digest);
    assert.equal((await pin()).id,fixed.id);
  }
  triggers[0].created="2026-01-02";
  await service.refreshGuards();
  await pin();
  assert.equal(results.at(-1),"stale");
  await pin();
  assert.equal(results.at(-1),"hit");
  triggers[0].definition+=" ";
  await service.refreshGuards();
  await pin();
  await pin();
  assert.deepEqual(results.slice(-2),["stale","match"]);
  triggers=definitions.slice(1);
  await service.refreshGuards();
  assert.equal(service.guards,null);
  triggers=definitions;
  triggers[0].definition=triggers[0].definition.trim();
  await service.refreshGuards();
  assert.ok(service.guards);
  service.guardsValidUntil=0;
  await pin();
  assert.equal(results.at(-1),"match");
});
