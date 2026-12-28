const { randomUUID, createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { EntitySchema, In } = require("typeorm");
const protocol = require("@libreoj/judge-protocol");
const { connect, retire } = require("./ai-job-sql.fixture.cjs");
const { AiJobEntity: Job } = require("../../dist/ai/ai.entity");
const { AiExecutionEntity: Execution } = require("../../dist/ai/ai-execution.entity");
const { AiExecutionService } = require("../../dist/ai/ai-execution.service");
const { UserEntity } = require("../../dist/user/user.entity");
const { AiAdmissionService } = require("../../dist/ai/ai-admission.service");
const { JudgeQueueService } = require("../../dist/judge/judge-queue.service");
const { AiUsageService } = require("../../dist/ai/ai-usage.service");
const { AiResponseCheckpointEntity: Checkpoint, AiUsageEntity } = require("../../dist/ai/ai-usage.entity");
const { AiReservationEntity: Reservation } = require("../../dist/ai/ai-reservation.entity");
const { AiJobEventEntity: Event } = require("../../dist/ai/observability/ai-job-event.entity");
const { AiVerificationReceiptEntity: Receipt } = require("../../dist/ai/ai-verification-receipt.entity");
const { AiArtifactEntity: Artifact } = require("../../dist/ai/artifact/artifact.entity");
const {
  AiOperationEntity: Op,
  AiOperationDependencyEntity,
  AiSessionEntity
} = require("../../dist/ai/operation/operation.entity");
const {
  AiTestdataManifestEntity: Manifest,
  AiManifestFileEntity,
  AiCandidateScoreEntity
} = require("../../dist/ai/ai-testdata-manifest.entity");
const { AiTestdataManifestService } = require("../../dist/ai/ai-testdata-manifest.service");
const { AiGeneratedFileEntity } = require("../../dist/ai/ai-generated-file.entity");
const { ProblemFileEntity } = require("../../dist/problem/problem-file.entity");
const { JudgeJobEntity, JudgeJobAttemptEntity } = require("../../dist/judge/judge-job.entity");
const { publicationBase, sourceFile } = require("../../dist/ai/ai-testdata-plan");
const { FileEntity } = require("../../dist/file/file.entity");
const { AiArtifactStore } = require("../../dist/ai/artifact/artifact-store");
const { GraphRun } = require("../../dist/ai/graph/engine");
const { NodeRunner } = require("../../dist/ai/graph/runner");
const { currentNode } = require("../../dist/ai/graph/context");
const { journalText } = require("../../dist/ai/graph/transport");
const { runOperation } = require("../../dist/ai/graph/execution-port");
const { compactState } = require("../../dist/ai/graph/state");
const { lockLease } = require("../../dist/ai/operation/lease");
const { lockRun, EMPTY_HEAD } = require("../../dist/ai/operation/job-lock");
const { withAiRuntime, meterProviderRequest } = require("../../dist/ai/ai-runtime");
const { recoverableResponse } = require("../../dist/ai/ai-responses");
const { cancelOperations } = require("../../dist/ai/operation/cancellation");
const entities = [
  require("../../dist/ai/ai-job-action.entity").AiJobActionEntity,
  Job,
  Op,
  AiSessionEntity,
  AiOperationDependencyEntity,
  Event,
  Artifact,
  Execution,
  Receipt,
  Checkpoint,
  AiUsageEntity,
  new EntitySchema({
    name: "UserEntity",
    target: UserEntity,
    tableName: "user",
    columns: { id: { type: Number, primary: true } }
  }),
  Reservation,
  FileEntity,
  Manifest,
  AiCandidateScoreEntity,
  AiManifestFileEntity,
  new EntitySchema({
    name: "AiGeneratedFileEntity",
    target: AiGeneratedFileEntity,
    tableName: "ai_generated_file",
    columns: { problemId: { type: Number, primary: true }, sha256: { type: String, primary: true } }
  }),
  JudgeJobEntity,
  JudgeJobAttemptEntity,
  new EntitySchema({
    name: "ProblemFileEntity",
    target: ProblemFileEntity,
    tableName: "problem_file",
    columns: { uuid: { type: String, primary: true }, problemId: { type: Number } }
  })
];
const open = (options, create, extra = []) => connect(options, [...entities, ...extra], create);
const sha = v => createHash("sha256").update(v).digest("hex");
const limits = {
  version: 1,
  wallMs: 120000,
  modelTurns: 4,
  tools: 40,
  sessions: 2,
  repairs: 3,
  cpuMs: 6000,
  networkBytes: 1048576,
  storedBytes: 1048576,
  artifacts: 64,
  cases: 100,
  outputTokens: 100,
  totalTokens: 500,
  repeatedFailures: 1,
  costMicros: null
};
const source = { id: 1, type: "Traditional", title: "Addition", samples: [], judgeInfo: {} };
const base = publicationBase(source, [], source);
const answer = "int main(){}";
const corpus = Buffer.from("17 25\n");
const jobScope = job => ({ jobId: job.id, ownerId: job.ownerId, runToken: job.runToken });
const jobRow = (db, id) => db.manager.findOneByOrFail(Job, { id });
const artifactFiles = (dir, step = async () => {}) => ({
  async uploadFile(uuid, data) {
    fs.writeFileSync(path.join(dir, uuid), data, { flag: "wx" });
    if (currentNode()?.operation.kind === "model") await step("object-write");
    if (currentNode()?.operation.kind === "seal" && data.equals(corpus)) await step("during-seal");
    return sha(data);
  },
  async hashStoredObject(uuid) {
    const data = fs.readFileSync(path.join(dir, uuid));
    return { sha256: sha(data), size: data.length };
  },
  async readObject(uuid, max) {
    const data = fs.readFileSync(path.join(dir, uuid));
    assert(data.length <= max);
    if (currentNode()?.operation.kind === "seal") await step("object-read");
    return data;
  },
  async registerSealedUpload(file, m) {
    await m.insert(FileEntity, { ...file, uploadTime: new Date() });
    return file;
  },
  async discardSealedUpload({ uuid }) {
    fs.rmSync(path.join(dir, uuid), { force: true });
  }
});
async function seed(db, dir, ownerId = 1, problemId = 1) {
  const id = randomUUID(),
    runToken = randomUUID();
  const store = new AiArtifactStore(db, artifactFiles(dir), limits.storedBytes);
  const scope = { jobId: id, ownerId };
  const policy = {
    engine: "graph",
    execution: "judges",
    modelBinding: sha("model"),
    candidateReview: false,
    comparisons: []
  };
  const sourceRef = store.stageRoot(scope, "statement", source);
  const settings = store.stageRoot(scope, "settings", { version: 1 });
  await store.uploadRoots([]);
  await db.transaction(async m => {
    if (!(await m.existsBy(UserEntity, { id: ownerId }))) await m.insert(UserEntity, { id: ownerId });
    await store.registerRoots(m);
    const task = {
      source: sourceRef,
      settings,
      policy,
      budget: limits,
      snapshot: protocol.aiContractDigest(source)
    };
    await m.insert(Job, {
      id,
      ownerId,
      problemId,
      runToken,
      action: "testdata",
      status: "running",
      attempt: 1,
      input: { engine: "graph", task, policy, count: 5 },
      state: { graphDeadline: new Date(Date.now() + 120000).toISOString(), graphBase: EMPTY_HEAD, ioProfile: {} }
    });
  });
  return id;
}

function makeRunner(db, files, job) {
  const run = jobScope(job);
  return new NodeRunner(db, files, job, limits.storedBytes, () => db.transaction(m => lockRun(m, run)));
}

async function execute(db, dir, id, step = async () => {}) {
  const job = await jobRow(db, id);
  const files = artifactFiles(dir, step);
  const service = new AiExecutionService(db);
  const runner = makeRunner(db, files, job);
  const graph = new GraphRun(runner, service);
  const usage = new AiUsageService(db, null, db.getRepository(Checkpoint));
  const runtime = usage.context(job.ownerId, id, runner.authorize, job.runToken);
  const admission = new AiAdmissionService(db, { get: async manager => {
    if (manager) assert(manager.queryRunner.isTransactionActive);
    return { concurrentRequests: 2 };
  } });
  admission.lastCleanup = Date.now();
  usage.admission = admission;
  runtime.admit = metadata => admission.admit(job.ownerId, id, metadata);
  const record = runtime.record;
  runtime.record = async (...args) => {
    await record(...args);
    if (args[0].operation === "generate") await step("recorded");
  };
  const complete = runner.operations.complete.bind(runner.operations);
  runner.operations.complete = async (lease, output) => {
    const kind = currentNode().operation.kind;
    if (kind === "model") await step("proposal");
    if (output.workspace) await step("before-swap");
    const value = await complete(lease, output);
    if (output.workspace) await step("after-swap");
    if (kind === "judge") await step("after-collection");
    return value;
  };
  const model = async () => {
    const response = await recoverableResponse(
      { type: "responses", apiKey: sha(id), baseUrl: "https://example.invalid" },
      {},
      async (suffix, body, operation, metadata) => {
        const handle = "job_" + id;
        assert(metadata?.generationId);
        if (operation === "generate") await step("before-dispatch");
        const reply = await meterProviderRequest(
          { ...metadata, host: "example.invalid", target: "llm", provider: "responses", operation, reserveTokens: 100 },
          async () => {
            const data = { object: "response", id: handle };
            if (operation === "generate") {
              await step("dispatch-committed");
              fs.appendFileSync(path.join(dir, id + ".posts"), metadata.generationId + "\n");
              await step("after-dispatch");
              return { data: { ...data, status: "queued" } };
            }
            assert.equal(suffix, "/" + handle);
            await step("handle");
            return { data: { ...data, status: "completed", text: answer, usage: { input_tokens: 8, output_tokens: 4 } } };
          }
        );
        return reply.data;
      },
      { pollMs: 0 }
    );
    await step("provider-answer");
    return response.text;
  };
  const { AiJobCoordinator } = require("../../dist/ai/ai-job-coordinator.service");
  const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), {
    db,
    jobs: db.getRepository(Job),
    assertJob: async (_job, manager) => {
      if (manager && currentNode()) await lockLease(manager, currentNode().lease);
      else if (manager) await lockRun(manager, runner.run);
      else await runner.authorize();
      return { id: job.ownerId };
    }
  });
  // The judge commits a physical response independently. Recollection goes through the real operation-key lookup.
  Object.assign(service, {
    coordinator,
    outputDirectory: () => path.join(dir, id),
    judgeQueueService: {
      enqueue: async (taskId, type, priority, manager, requirements) => {
        assert.equal(type, "AiExecution");
        assert(manager.queryRunner.isTransactionActive);
        assert(await manager.existsBy(Execution, { taskId, jobId: id, state: "Queued" }));
        await JudgeQueueService.prototype.enqueue(taskId, type, priority, manager, requirements);
      },
      notifyJobsAvailable() {
        fs.appendFileSync(path.join(dir, id + ".notices"), "dispatch\n");
      }
    },
    waitFor: async function (taskId, ...rest) {
      await step("judge-dispatch");
      const finished = await db.manager.update(JudgeJobEntity, { taskId, state: "Queued" }, { state: "Finished" });
      assert.equal(finished.affected, 1);
      const changed = await db.manager.update(
        Execution,
        { taskId, jobId: id, state: "Queued" },
        {
          state: "Complete",
          uploads: [{ name: "1.in", size: corpus.length }],
          createdAt: new Date(),
          finishedAt: new Date(),
          result: {
            status: "Complete",
            files: [{ name: "1.in", size: corpus.length, sha256: sha(corpus) }],
            result: {
              validation: { profiles: sha("profiles"), inputsPassed: 1 },
              execution: {
                contract: protocol.AI_EXECUTION_PROTOCOL_VERSION,
                qualityPolicy: protocol.AI_QUALITY_POLICY_VERSION,
                receiptVersion: protocol.AI_RECEIPT_VERSION,
                attemptId: taskId,
                runtime: { judgeProgram: sha("runner"), arch: "x64", sandboxImage: "offline" },
                startedAt: new Date().toISOString(),
                finishedAt: new Date().toISOString(),
                reuse: { builds: 0, inputs: 0 }
              }
            }
          }
        }
      );
      assert.equal(changed.affected, 1);
      service.completionHints.complete(taskId);
      await step("judge-answer");
      return AiExecutionService.prototype.waitFor.call(this, taskId, ...rest);
    },
    fileService: {
      putTemporaryObject: async (key, bytes) => fs.writeFileSync(path.join(dir, sha(key)), bytes, { flag: "wx" }),
      downloadFileToPath: async (_, file) => {
        fs.writeFileSync(file, corpus);
        return corpus.length;
      }
    },
    completionHints: new (require("../../dist/ai/ai-completion").AiCompletion)({
      getClient: () =>
        Object.assign(new (require("node:events").EventEmitter)(), {
          subscribe: async () => {
            throw Error("Redis lost");
          },
          publish: async () => {
            throw Error("Redis lost");
          },
          disconnect() {}
        })
    })
  });
  const manifest = Object.create(AiTestdataManifestService.prototype);
  Object.assign(manifest, {
    db,
    files,
    current: async () => ({ problem: source, snapshot: source, rows: [] }),
    checkQuota: async () => true,
    validate() {},
    cleanupPrivateFiles: async () => {},
    compatible: async () => true,
    coordinator,
    publisher: { authorizeTestdataCommit: async () => {} },
    install: async (m, row) => {
      const changed = await m.update(
        Manifest,
        { id: row.id, state: "sealed", installed: false },
        { installed: true, state: "approved", invalidate: true }
      );
      assert.equal(changed.affected, 1);
      await m.increment(Job, { id }, "progress", 1);
      await step("during-publish");
    },
    flushInvalidation: async manifestId => {
      await step("after-publish");
      await db.manager.update(Manifest, { id: manifestId }, { invalidate: false });
    }
  });
  return withAiRuntime(runtime, () =>
    graph.run(async () => {
      const code = await graph.text("testdata.plan", sha("prompt"), () => journalText(model));
      assert.equal(code, answer);
      graph.links.plan = graph.links["turn.plan"];
      graph.links["quality-plan"] = await graph.value("quality-plan", "plan", Buffer.from("{}"), [
        { input: graph.links.plan, purpose: "plan" }
      ]);
      job.state.stdCode = code;
      const program = await graph.program("std", code);
      const final = await runner.execute(
        {
          name: "final",
          kind: "judge",
          role: "report",
          origin: "judge",
          basis: sha(code),
          parents: [{ input: program, purpose: "source" }]
        },
        async () => {
          const result = await runOperation(
            graph.execution,
            db,
            job,
            { jobId: id, operation: "generate", cases: [], stdCode: code },
            async () => {},
            runner.authorize
          );
          const promoted = result[require("../../dist/ai/ai-promotion").PROMOTIONS];
          if (promoted) assert.equal(promoted.get("1.in").sha256, sha(corpus));
          else assert.deepEqual(fs.readFileSync(path.join(result.directory, "1.in")), corpus);
          await step("before-collection");
          return { bytes: Buffer.from(JSON.stringify({ version: 1, result })), executionId: result.operation.task };
        }
      );
      graph.links.final = { ref: final.ref, operationId: final.operationId };
      if (final.reused && !job.state.testdataManifestId) {
        const { result } = JSON.parse(final.bytes.toString());
        const view = Object.create(service, {
          outputDirectory: { value: () => path.join(dir, id, final.operationId) }
        });
        const restored = await view.recollectFinal(job, result);
        assert.equal(restored.execution.attemptId, result.execution.attemptId);
        const promoted = restored[require("../../dist/ai/ai-promotion").PROMOTIONS];
        if (promoted) assert.equal(promoted.get("1.in").sha256, sha(corpus));
        else assert.deepEqual(fs.readFileSync(path.join(restored.directory, "1.in")), corpus);
      }
      const stage = async () => {
        if (job.state.testdataManifestId) return job.state.testdataManifestId;
        const name = await manifest.stage(
          job,
          source,
          source,
          base,
          {},
          [sourceFile("1.in", corpus)],
          {},
          undefined,
          manifestId => {
            job.state.testdataManifestId = manifestId;
          }
        );
        await step("sealed");
        return name;
      };
      const manifestId = await graph.seal(base, stage);
      await db.manager.update(Job, { id, runToken: job.runToken }, { state: compactState(job) });
      await step("before-publish");
      await graph.publish(() => manifest.finish(job, manifestId, source));
      return graph;
    })
  );
}

async function takeover(db, id) {
  await db.manager.update(Job, id, { runToken: randomUUID() });
  await db.manager.update(Op, { jobId: id, status: In(["claimed", "running"]) }, { leaseUntil: new Date(0) });
}
async function cancel(db, id) {
  const scope = jobScope(await jobRow(db, id));
  await db.transaction(m => cancelOperations(m, scope));
}

if (require.main === module) {
  process.once("message", async ({ options, point, id }) => {
    try {
      const db = await open(options);
      await execute(db, options.dir, id, async phase => {
        if (phase !== point) return;
        process.send({ phase, lease: currentNode()?.lease });
        await new Promise(() => setInterval(() => {}, 1000));
      });
      throw Error("missing " + point);
    } catch (error) {
      process.send({ error: error.stack }, () => process.exit(1));
    }
  });
}
module.exports = {
  open,
  retire,
  seed,
  jobRow,
  execute,
  makeRunner,
  takeover,
  cancel,
  artifactFiles,
  Job,
  Op,
  Manifest,
  Execution,
  Receipt,
  Artifact,
  Reservation,
  Checkpoint,
  AiUsageEntity,
  Event,
  JudgeJobEntity,
  JudgeJobAttemptEntity
};
