const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { randomUUID, createHash } = require("node:crypto");
const { DataSource, EntitySchema, In } = require("typeorm");
const { AiJobLifecycle } = require("../../dist/ai/events/lifecycle");
const { AiJobReader } = require("../../dist/ai/v2/read");
const { AiStopWorker } = require("../../dist/ai/events/stopping");
const { AiCollection } = require("../../dist/ai/artifact/collection");
const { AiObservationEntity } = require("../../dist/ai/ai-observation.entity");
const { AiJobActionEntity } = require("../../dist/ai/ai-job-action.entity");
const { AiResponseCheckpointEntity, AiUsageEntity } = require("../../dist/ai/ai-usage.entity");
const { AiReservationEntity } = require("../../dist/ai/ai-reservation.entity");
const { AiExecutionEntity } = require("../../dist/ai/ai-execution.entity");
const {
  AiManifestFileEntity,
  AiCandidateScoreEntity,
  AiTestdataManifestEntity
} = require("../../dist/ai/ai-testdata-manifest.entity");
const { ProblemCleanupEntity, recordCleanup } = require("../../dist/problem/problem-cleanup.entity");
const { ProblemFileEntity } = require("../../dist/problem/problem-file.entity");
const { DeferredFileDeletionEntity } = require("../../dist/problem/deferred-file-deletion.entity");
const { AiJobEntity } = require("../../dist/ai/ai.entity");
const { CreateOperationEntity } = require("../../dist/common/create-operation.entity");
const { UserEntity } = require("../../dist/user/user.entity");
const { ProblemEntity } = require("../../dist/problem/problem.entity");
const { AiJobEventEntity } = require("../../dist/ai/observability/ai-job-event.entity");
const { AiArtifactEntity } = require("../../dist/ai/artifact/artifact.entity");
const { AiVerificationReceiptEntity } = require("../../dist/ai/ai-verification-receipt.entity");
const {
  AiOperationEntity,
  AiOperationDependencyEntity,
  AiSessionEntity
} = require("../../dist/ai/operation/operation.entity");
const { AiOperationStore } = require("../../dist/ai/operation/operation-store");
const { cancelOperations, recordCancellation } = require("../../dist/ai/operation/cancellation");
const { readProof } = require("../../dist/ai/operation/receipts");
const { AiEventLog, appendChanges } = require("../../dist/ai/events/event-log");
const { AiArtifactStore } = require("../../dist/ai/artifact/artifact-store");
const { AiWorkspaceStore } = require("../../dist/ai/workspace/workspace-store");
const { EMPTY_HEAD, lockJob } = require("../../dist/ai/operation/job-lock");
const { FilePinEntity } = require("../../dist/file/object-deletion.entity");
const { FileEntity } = require("../../dist/file/file.entity");
const hash = data => createHash("sha256").update(data).digest("hex");
const policy = hash("policy");
const limits = {
  version: 1,
  wallMs: 120000,
  modelTurns: 4,
  tools: 40,
  sessions: 2,
  repairs: 3,
  cpuMs: 6000,
  networkBytes: 1024,
  storedBytes: 8192,
  artifacts: 30,
  cases: 100,
  outputTokens: 100,
  totalTokens: 500,
  repeatedFailures: 1,
  costMicros: null
};
const time = () => new Date(Date.now() + 600000).toISOString();
function plan(run, node, kind = "model", extra = {}) {
  return {
    version: 1,
    jobId: run.jobId,
    node,
    kind,
    inputs: [],
    requires: [],
    workspaceHead: EMPTY_HEAD,
    policy,
    deadline: time(),
    limits,
    ...extra
  };
}
const draft = (name, extra = {}) => ({
  name,
  role: "solution",
  visibility: "development",
  origin: "model",
  parents: [],
  expiresAt: null,
  ...extra
});
const claim = (store, pool = "model") => store.claim(pool, randomUUID(), 60000);
const variable = "LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG";

test(
  "MariaDB operations, immutable workspaces and cancellation across two connections",
  { skip: !process.env.LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG && "needs LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG" },
  async t => {
    const config = require("js-yaml").load(readFileSync(process.env[variable], "utf8")).services.database;
    assert.equal(config.database, "llmoj_test_ai_workspace");
    const prefix = "ws_" + randomUUID().replaceAll("-", "") + "_";
    const entities = [
      AiJobEntity,
      CreateOperationEntity,
      ...[UserEntity, ProblemEntity].map(
        target =>
          new EntitySchema({
            name: target.name,
            target,
            tableName: target.name.toLowerCase(),
            columns: { id: { type: Number, primary: true } }
          })
      ),
      AiJobEventEntity,
      AiSessionEntity,
      AiArtifactEntity,
      AiOperationEntity,
      AiOperationDependencyEntity,
      AiVerificationReceiptEntity,
      AiObservationEntity,
      AiJobActionEntity,
      AiResponseCheckpointEntity,
      AiUsageEntity,
      AiReservationEntity,
      AiExecutionEntity,
      AiManifestFileEntity,
      AiCandidateScoreEntity,
      AiTestdataManifestEntity,
      ProblemCleanupEntity,
      DeferredFileDeletionEntity,
      new EntitySchema({
        name: "ProblemFileEntity",
        target: ProblemFileEntity,
        tableName: "problem_file",
        columns: { uuid: { type: String, primary: true } }
      }),
      FilePinEntity,
      FileEntity
    ];
    const options = { ...config, entityPrefix: prefix, entities, synchronize: false };
    const first = new DataSource(options),
      second = new DataSource(options);
    await first.initialize();
    try {
      await first.synchronize();
      await second.initialize();
      const memory = new Map();
      const files = {
        async uploadFile(uuid, bytes) {
          assert(!memory.has(uuid));
          memory.set(uuid, Buffer.from(bytes));
          return hash(bytes);
        },
        async hashStoredObject(uuid) {
          const body = memory.get(uuid);
          return { size: body.length, sha256: hash(body) };
        },
        async readObject(uuid, maximum) {
          const body = memory.get(uuid);
          assert(body.length <= maximum);
          return Buffer.from(body);
        },
        async registerSealedUpload({ uuid, size, sha256 }, manager) {
          assert(manager.queryRunner.isTransactionActive);
          return manager.save(FileEntity, { uuid, size, sha256, uploadTime: new Date(), uploadUuid: null });
        },
        async discardSealedUpload({ uuid }) {
          if (!(await first.manager.existsBy(FileEntity, { uuid }))) memory.delete(uuid);
        }
      };
      const create = db => {
        const artifacts = new AiArtifactStore(db, files, 8192);
        const workspace = new AiWorkspaceStore(db, artifacts);
        const ops = new AiOperationStore(db, workspace, {
          model: { slots: 2, perOwner: 2 },
          judge: { slots: 1, perOwner: 1 },
          local: { slots: 2, perOwner: 2 }
        });
        return { db, artifacts, workspace, ops, events: new AiEventLog(db) };
      };
      const a = create(first),
        b = create(second);
      const jobs = first.getRepository(AiJobEntity),
        operations = first.getRepository(AiOperationEntity);
      const job = async (ownerId = 1, problemId = 1, extra = {}) => {
        const id = randomUUID(),
          runToken = randomUUID();
        await jobs.insert({
          id,
          ownerId,
          problemId,
          action: "testdata",
          status: "running",
          attempt: 1,
          runToken,
          state: { retained: true },
          input: { count: 5, engine: "graph" },
          ...extra
        });
        return { jobId: id, ownerId, runToken };
      };
      const clear = async () => {
        for (const entity of first.entityMetadatas) await first.getRepository(entity.target).clear();
        memory.clear();
      };
      const cancel = (db, run) => db.transaction(m => cancelOperations(m, run));
      const fact = (db, run, value, attempt = 1) => db.transaction(m => recordCancellation(m, run, attempt, value));
      await t.test("job operation uniqueness is owner scoped, old null keys remain admissible", async () => {
        const clientOperationId = randomUUID(),
          requestDigest = hash("request");
        await job(1, 1, { clientOperationId, requestDigest });
        await assert.rejects(job(1, 2, { clientOperationId, requestDigest }), error => error.code === "ER_DUP_ENTRY");
        await job(2, 1, { clientOperationId, requestDigest });
        await job();
        const legacy = await job(1, 1, { input: { count: 5 } });
        await assert.rejects(a.ops.enqueue(legacy, plan(legacy, "ignored")), /NO_SUCH_JOB/);
        assert.equal(await jobs.count(), 4);
      });
      await t.test(
        "model sessions fence generations, overlap independent reads and release private state",
        async () => {
          await clear();
          const { openSession, executeSessionTools } = require("../../dist/ai/ai-model-session");
          const { ModelTurnStore, storedTurn } = require("../../dist/ai/model/turn-store");
          const { loadSession } = require("../../dist/ai/model/session");
          const { withAiRuntime } = require("../../dist/ai/ai-runtime");
          const run = await job();
          const activeJob = await jobs.findOneByOrFail({ id: run.jobId });
          activeJob.input.task = { budget: limits, goal: "solve" };
          const services = {
            ...a,
            job: activeJob,
            operations: a.ops,
            authorize: async () => {},
            files: {
              async deleteFile(uuid, manager, durable) {
                assert(durable && manager.queryRunner.isTransactionActive);
                await manager.delete(FileEntity, { uuid });
                return async () => memory.delete(uuid);
              }
            }
          };
          const settings = { role: "solver", startedAt: Date.now(), limits: { wallSeconds: 120, sessions: 2 } };
          const s = await openSession(services, settings, policy, "fixture", 1);
          assert.equal((await openSession(services, settings, policy, "fixture", 1)).id, s.id);
          const leaseTurn = async (label, generationId = randomUUID(), prior) => {
            const active = await loadSession(s);
            const inputDigest = hash(label);
            const request = plan(run, "turn." + inputDigest, "model", {
              sessionId: s.id,
              policy: active.policyHash,
              deadline: active.expiresAt.toISOString()
            });
            await a.ops.enqueue(run, request);
            const { lease, operation } = await claim(b.ops);
            await b.ops.start(lease, { generationId });
            const turn = {
              ...operation,
              ownerId: run.ownerId,
              generationId,
              inputDigest,
              role: s.role,
              binding: policy,
              leaseOwner: lease.leaseOwner,
              prior
            };
            const store = new ModelTurnStore(s, lease, active.contextArtifactId);
            assert.equal(await store.begin(turn), null);
            await assert.rejects(store.begin({ ...turn, inputDigest: hash("different") }), /TURN_IDENTITY_CONFLICT/);
            return { store, turn };
          };
          const one = await leaseTurn("first");
          const sealed = {
            expiresAt: new Date(Date.now() + 30000).toISOString(),
            ciphertext: Buffer.from(randomUUID())
          };
          const calls = ["problem", "src"].map(directory => ({
            name: "list_files",
            args: { directory },
            callId: randomUUID(),
            operationId: randomUUID(),
            role: s.role,
            workspaceHead: EMPTY_HEAD,
            deadline: one.turn.deadline,
            limits: { toolCalls: 2, argumentBytes: 512, resultBytes: 1024 }
          }));
          const secret = await one.store.commit(one.turn, { status: "tool", calls, usage: null }, sealed);
          const active = await loadSession(s);
          assert.equal(active.continuationArtifactId, secret.id);
          assert.equal(active.spent.tools, 2);
          const saved = await storedTurn(s, active.contextArtifactId, one.turn.id);
          assert.deepEqual(saved.result.calls, calls);
          const artifact = await first.manager.findOneByOrFail(AiArtifactEntity, { id: secret.id });
          assert.equal(artifact.expiresAt.toISOString(), sealed.expiresAt);
          await assert.rejects(a.artifacts.read(run, secret, "author"), /UNAVAILABLE/);
          await assert.rejects(a.artifacts.read(run, secret, "independent"), /UNAVAILABLE/);
          let arrivals = 0,
            release;
          const gate = new Promise(resolve => {
            release = resolve;
          });
          const reader = {
            ...s,
            workspace: {
              snapshot: async (...args) => {
                if (++arrivals === 2) release();
                await Promise.race([
                  gate,
                  new Promise((_, reject) => setTimeout(() => reject(new Error("serialized reads")), 5000).unref())
                ]);
                return a.workspace.snapshot(...args);
              }
            }
          };
          const execute = () =>
            withAiRuntime({ ...run, checkActive: async () => {} }, () =>
              executeSessionTools(reader, AbortSignal.timeout(10000))
            );
          const read = await execute();
          assert.deepEqual(
            read.map(r => r.status),
            ["ok", "ok"]
          );
          assert.deepEqual(await execute(), read);
          assert.equal(arrivals, 2);
          const two = await leaseTurn("second", randomUUID(), secret);
          assert.deepEqual(await two.store.read(two.turn, secret), sealed);
          await two.store.commit(two.turn, { status: "complete", calls: [], usage: null });
          assert.equal((await loadSession(s)).continuationArtifactId, null);
          assert.equal(memory.has(artifact.objectUuid), false);
          assert.equal(await second.manager.existsBy(AiArtifactEntity, { id: secret.id }), false);
          const left = await leaseTurn("abandoned");
          const abandoned = await left.store.commit(left.turn, { status: "tool", calls, usage: null }, sealed);
          const encrypted = await first.manager.findOneByOrFail(AiArtifactEntity, { id: abandoned.id });
          const retained = (await loadSession(s)).contextArtifactId;
          await first.manager.insert(AiJobActionEntity, {
            jobId: run.jobId,
            ownerId: run.ownerId,
            kind: "replay",
            token: randomUUID(),
            expiresAt: new Date(time())
          });
          await first.manager.update(AiArtifactEntity, { id: abandoned.id }, { expiresAt: new Date(0) });
          const collector = new AiCollection(second, {
            async deleteFile(ids, manager, durable) {
              assert(durable && manager.queryRunner.isTransactionActive);
              await manager.delete(FileEntity, { uuid: In(ids) });
              await recordCleanup(manager, "file", ids);
            }
          });
          assert.equal(await first.manager.existsBy(FilePinEntity, {uuid: encrypted.objectUuid}), true);
          await collector.sweep();
          assert.equal(await first.manager.existsBy(FilePinEntity, {uuid: encrypted.objectUuid}), false);
          const session = await loadSession(s);
          assert.equal(session.continuationArtifactId, null);
          assert.equal(session.contextArtifactId, retained);
          assert.equal(await first.manager.existsBy(FileEntity, { uuid: encrypted.objectUuid }), false);
          assert.equal(await first.manager.existsBy(AiArtifactEntity, { id: abandoned.id }), false);
          assert.equal(await first.manager.existsBy(AiArtifactEntity, { id: retained }), true);
          await assert.rejects(leaseTurn("duplicate", one.turn.generationId), /TURN_IDENTITY_CONFLICT/);
          assert.equal(await operations.countBy({ generationId: one.turn.generationId }), 1);
        }
      );
      await t.test("two concurrent starts and a lost reply admit one verified scope", async t => {
        await clear();
        const { SolutionAdmission } = require("../../dist/ai/agent/admission");
        const { AiStartController } = require("../../dist/ai/agent/start.controller");
        const previous = process.env.LLMOJ_AI_AGENT_ENABLED;
        t.after(() =>
          previous === undefined
            ? delete process.env.LLMOJ_AI_AGENT_ENABLED
            : (process.env.LLMOJ_AI_AGENT_ENABLED = previous)
        );
        process.env.LLMOJ_AI_AGENT_ENABLED = "1";
        const { setup, solver } = require("./ai-solution.fixture.cjs");
        const { configuration, problem, site } = await setup(t);
        const user = { id: 7 };
        await first.manager.insert(UserEntity, user);
        await first.manager.insert(ProblemEntity, { id: problem.id });
        let wake = 0;
        const allow = async () => {};
        const service = db =>
          new SolutionAdmission(
            db,
            {
              requirePrivilege: allow,
              assertJobAccess: allow,
              assertEvidenceRead: allow,
              policy: async () => site,
              recordAiAudit: allow,
              wake: () => wake++
            },
            { snapshot: async () => problem },
            configuration,
            { admissionCapabilities: async () => [require("@libreoj/judge-protocol").AI_RUNNER_CAPABILITIES] },
            {},
            { get: async () => ({ customEndpoints: "public", endpoints: [] }) },
            files,
            new AiJobLifecycle(db)
          );
        const choice = {
          goal: "verify",
          source: solver,
          expectedOwnerId: 7,
          problemId: problem.id,
          expectedRevision: problem.statementRevision
        };
        const { scopeDigest } = await service(first).estimate(user, choice);
        const request = { ...choice, scopeDigest, optIn: true, clientOperationId: randomUUID() };
        const [left, right] = await Promise.all([
          service(first).start(user, request),
          service(second).start(user, request)
        ]);
        assert.deepEqual(left, right);
        assert.equal(await jobs.count(), 1);
        assert.equal(await second.manager.countBy(AiArtifactEntity, { jobId: left.id }), 3);
        assert.equal(await second.manager.countBy(AiJobEventEntity, { jobId: left.id, kind: "phase" }), 1);
        await jobs.update(left.id, { status: "completed" });
        assert.deepEqual(await service(second).start(user, request), left);
        const receipt = await second.manager.findOneByOrFail(CreateOperationEntity, {
          ownerId: user.id,
          action: "ai",
          operationId: request.clientOperationId
        });
        assert.equal(receipt.recordId, left.id);
        assert.equal(receipt.digest, (await jobs.findOneByOrFail({ id: left.id })).requestDigest);
        const api = new AiStartController(service(second));
        await assert.rejects(
          api.start(user, { ...request, source: solver + " " }),
          error => error.getStatus() === 409 && error.getResponse().error === "AI_OPERATION_CONFLICT"
        );
        assert.equal(wake, 1);
      });
      await t.test("the stored solver proposal survives a worker change before compilation", async t => {
        await clear();
        await require("./ai-solution.fixture.cjs").persistent(t, first, second, files);
      });
      await t.test("simultaneous creation and claims choose one operation, and gate the dependent judge", async () => {
        await clear();
        const run = await job(),
          request = plan(run, "reference");
        const results = await Promise.all([a.ops.enqueue(run, request), b.ops.enqueue(run, request)]);
        assert.equal(results[0].operation.id, results[1].operation.id);
        assert.equal(await operations.count(), 1);
        const upstream = results[0].operation;
        const downstream = plan(run, "samples", "judge", {
          requires: [
            {
              purpose: "prerequisite",
              upstreamId: upstream.id,
              requiredDigest: upstream.logicalKey,
              compatibilityHash: policy
            }
          ]
        });
        await a.ops.enqueue(run, downstream);
        assert.equal(await claim(b.ops, "judge"), null);
        const claims = (await Promise.all([claim(a.ops), claim(b.ops)])).filter(Boolean);
        assert.equal(claims.length, 1);
        const { lease } = claims[0];
        await assert.rejects(a.ops.complete(lease), /INVALID_OPERATION_TRANSITION/);
        await a.ops.start(lease, { generationId: randomUUID() });
        await assert.rejects(a.ops.start(lease), /INVALID_OPERATION_TRANSITION/);
        await a.ops.complete(lease);
        await assert.rejects(a.ops.complete(lease), /LEASE_LOST/);
        const work = await claim(b.ops, "judge");
        assert.equal(work.operation.node, "samples");
        await b.ops.start(work.lease);
        await b.ops.complete(work.lease);
        assert.equal((await b.ops.enqueue(run, request)).status, "completed");
        assert.equal(await operations.countBy({ status: "completed" }), 2);
      });
      for (const isolation of ["READ COMMITTED", "REPEATABLE READ"]) {
        await t.test("point updates take PRIMARY before any secondary entry under " + isolation, async () => {
          await clear();
          const run = await job(1, 1);
          const writer = first.createQueryRunner(),
            reporter = second.createQueryRunner();
          const plans = new Map();
          const victims = [];
          const rounds = 200;
          await Promise.all([writer.connect(), reporter.connect()]);
          const db = { transaction: (_level, work) => reporter.manager.transaction(isolation, work) };
          const lifecycle = new AiJobLifecycle(db);
          const subject = { id: run.jobId, ownerId: run.ownerId, runToken: run.runToken };
          let sent;
          try {
            for (const runner of [writer, reporter]) {
              const query = runner.query.bind(runner);
              runner.query = async (sql, params, structured) => {
                const update = sql.startsWith(
                  "UPDATE " + first.driver.escape(first.getMetadata(AiJobEntity).tableName) + " SET"
                );
                if (update && !plans.has(runner)) plans.set(runner, [sql, params]);
                try {
                  const pending = query(sql, params, structured);
                  if (update && runner === reporter) sent?.();
                  return await pending;
                } catch (error) {
                  // Observe every victim, including one successfully retried by the service.
                  if (Number(error.driverError?.errno ?? error.errno) === 1213) victims.push(sql);
                  throw error;
                }
              };
            }
            const initial = await jobs.findOneByOrFail({ id: run.jobId });
            for (let i = 0; i < rounds; i++) {
              let progress;
              try {
                await writer.startTransaction(isolation);
                const locked = await lockJob(writer.manager, run);
                const issued = new Promise(resolve => {
                  sent = resolve;
                });
                progress = lifecycle.write(subject, { step: "testdata.plan", progress: i % 100 });
                await Promise.race([issued, progress.then(() => assert.fail("progress did not wait for PRIMARY"))]);
                // Let the other connection reach InnoDB while this transaction owns PRIMARY.
                await new Promise(resolve => setTimeout(resolve, 2));
                await appendChanges(writer.manager, locked, [{ kind: "phase", phase: "prepare" }]);
                await writer.commitTransaction();
              } finally {
                sent = null;
                if (writer.isTransactionActive) await writer.rollbackTransaction();
                if (progress) assert.equal((await progress).affected, 1);
              }
            }
            assert.deepEqual(victims, []);
            assert.equal(plans.size, 2);
            for (const [sql, params] of plans.values()) {
              const [row] = await writer.query("EXPLAIN " + sql, params);
              assert.equal(row.key, "PRIMARY", sql);
              assert.equal(row.possible_keys, "PRIMARY", sql);
            }
            const last = await jobs.findOneByOrFail({ id: run.jobId });
            assert.equal(last.revision, initial.revision + rounds * 2);
            assert.equal(last.progress, 99);
            assert.equal((await lifecycle.write({ ...subject, ownerId: 2 }, { progress: 1 })).affected, 0);
            assert.equal((await lifecycle.write({ ...subject, runToken: randomUUID() }, { progress: 1 })).affected, 0);
          } finally {
            await Promise.all([writer.release(), reporter.release()]);
          }
        });
        await t.test("concurrent job writers across two MariaDB pools under " + isolation, async () => {
          await clear();
          // Override the transaction level on both pools, including the dedicated advisory-lock runners.
          const originals = [first, second].map(db => db.createQueryRunner);
          const workers = [first, second].map((db, index) => {
            db.createQueryRunner = function (...args) {
              const runner = originals[index].apply(this, args);
              const begin = runner.startTransaction.bind(runner);
              runner.startTransaction = () => begin(isolation);
              return runner;
            };
            const worker = create(db);
            worker.ops = new AiOperationStore(db, worker.workspace, {
              model: { slots: 16, perOwner: 8 },
              judge: { slots: 8, perOwner: 4 },
              local: { slots: 8, perOwner: 4 }
            });
            return worker;
          });
          try {
            const runs = [await job(), await job(1, 2), await job(2, 3), await job(3, 4)];
            // Force a real InnoDB timeout, even on a host which happens to serialize all other writers.
            const blocker = first.createQueryRunner(),
              waiter = second.createQueryRunner();
            await blocker.connect();
            await waiter.connect();
            const [{ seconds }] = await waiter.query("SELECT @@innodb_lock_wait_timeout AS seconds");
            try {
              await blocker.startTransaction();
              await blocker.manager.findOne(AiJobEntity, {
                where: { id: runs[0].jobId },
                lock: { mode: "pessimistic_write" }
              });
              await waiter.query("SET SESSION innodb_lock_wait_timeout=1");
              let timeouts = 0;
              const db = Object.create(second);
              db.transaction = async (...args) => {
                try {
                  return await waiter.manager.transaction(...args);
                } catch (error) {
                  assert.equal(error.driverError?.errno, 1205);
                  assert.equal(waiter.isTransactionActive, false, "retry must start after rollback");
                  timeouts++;
                  await blocker.rollbackTransaction();
                  throw error;
                }
              };
              await new AiEventLog(db).append(runs[0], { kind: "phase", phase: "prepare" });
              assert.equal(timeouts, 1);
              assert.equal((await a.events.after(runs[0])).length, 1);
            } finally {
              if (blocker.isTransactionActive) await blocker.rollbackTransaction();
              await waiter.query("SET SESSION innodb_lock_wait_timeout=?", [Number(seconds)]);
              await Promise.all([blocker.release(), waiter.release()]);
            }

            const contenders = [...Array(6).fill(runs[0]), ...runs.slice(1).flatMap(run => [run, run, run, run])];
            const writes = await Promise.allSettled(
              contenders.map(async (run, index) => {
                const left = workers[index % 2],
                  right = workers[1 - (index % 2)];
                const kind = index % 3 === 0 ? "judge" : "model";
                const node = await left.ops.enqueue(run, plan(run, "writer." + index, kind));
                const claimed = await right.ops.claim(kind, randomUUID(), 60000, [node.operation.id]);
                assert(claimed);
                const { lease } = claimed;
                await left.ops.start(lease);
                const [artifact] = await Promise.all([
                  right.artifacts.put(lease, draft("output." + index), Buffer.from(String(index))),
                  left.ops.renew(lease, 60000),
                  right.events.append(lease, { kind: "progress", obligation: "samples", count: index, total: 20 }),
                  new AiJobLifecycle(left.db).write(
                    { id: run.jobId, ownerId: run.ownerId, runToken: run.runToken },
                    { step: "testdata.generate", progress: index }
                  )
                ]);
                await right.ops.complete(lease, { output: artifact.ref });
                return lease.operationId;
              })
            );
            for (const result of writes) if (result.status === "rejected") {
              const { conflictPlace } = require("../../dist/database/transaction-retry");
              const site = conflictPlace(result.reason);
              if (site) t.diagnostic("Retry limit reached in " + site);
              throw result.reason;
            }
            assert.equal(new Set(writes.map(result => result.value)).size, contenders.length);
            for (const run of runs) {
              const logs = await b.events.after(run);
              const count = contenders.filter(item => item === run).length;
              const ops = await operations.findBy({ jobId: run.jobId });
              assert.equal(ops.length, count);
              for (const row of ops) {
                assert.equal(row.attempt, 1);
                assert.equal(row.status, "completed");
                assert(row.outputArtifactId);
                assert.deepEqual(
                  logs.filter(e => e.payload.operationId === row.id).map(e => e.payload.status),
                  ["ready", "claimed", "running", "completed"]
                );
              }
              assert.equal(logs.filter(e => e.payload.kind === "progress").length, count);
              assert.equal(logs.filter(e => e.payload.phase === "qualify").length, 1);
              assert(logs.every((e, i) => !i || e.payload.revision >= logs[i - 1].payload.revision));
              assert.equal(logs.at(-1).payload.revision, (await jobs.findOneByOrFail({ id: run.jobId })).revision);
            }
          } finally {
            [first.createQueryRunner, second.createQueryRunner] = originals;
          }
        });
      }
      await t.test("a cancellation after ranking supersedes the pending claim", async () => {
        await clear();
        const run = await job();
        const { operation } = await a.ops.enqueue(run, plan(run, "cancel-after-selection"));
        const createRunner = first.createQueryRunner;
        let ranked = false;
        first.createQueryRunner = function (...args) {
          const runner = createRunner.apply(this, args);
          const query = runner.query.bind(runner);
          runner.query = async (sql, ...params) => {
            const result = await query(sql, ...params);
            if (!ranked && sql.includes("SELECT op.id, op.jobId, op.ownerId")) {
              ranked = true;
              assert.equal(runner.isTransactionActive, false, "avoid a stale repeatable-read snapshot");
              await cancel(second, run);
            }
            return result;
          };
          return runner;
        };
        try {
          assert.equal(await claim(a.ops), null);
          assert.equal(ranked, true);
        } finally {
          first.createQueryRunner = createRunner;
        }
        const row = await operations.findOneByOrFail({ id: operation.id });
        assert.equal(row.status, "cancelled");
        assert.equal(row.leaseOwner, null);
        assert.equal(row.attempt, 0);
      });
      await t.test("owner fairness, site capacity, separate pools and one conflicting problem writer", async () => {
        await clear();
        const x = await job(),
          y = await job(2);
        for (const node of ["first", "second", "third"]) await a.ops.enqueue(x, plan(x, node));
        const c = await claim(a.ops);
        assert.equal(c.lease.ownerId, 1);
        await b.ops.enqueue(y, plan(y, "other"));
        const d = await claim(b.ops);
        assert.equal(d.lease.ownerId, 2);
        assert.equal(await claim(a.ops), null);
        await a.ops.enqueue(x, plan(x, "verify", "judge"));
        const judge = await claim(b.ops, "judge");
        assert.equal(judge.lease.ownerId, 1);
        await a.ops.enqueue(y, plan(y, "another", "judge"));
        assert.equal(await claim(a.ops, "judge"), null);
        await a.ops.enqueue(x, plan(x, "seal", "seal"));
        await a.ops.enqueue(y, plan(y, "publish", "publish"));
        const writers = (await Promise.all([claim(a.ops, "local"), claim(b.ops, "local")])).filter(Boolean);
        assert.equal(writers.length, 1);
        const z = await job(3, 2);
        await a.ops.enqueue(z, plan(z, "other-problem", "seal"));
        assert.equal((await claim(b.ops, "local")).lease.ownerId, 3);
      });
      await t.test("renewal, loss, reattachment and stale run token or SQL fence", async () => {
        await clear();
        const run = await job();
        await a.ops.enqueue(run, plan(run, "generate", "judge"));
        const { lease } = await claim(a.ops, "judge");
        const executionId = randomUUID();
        await a.ops.start(lease, { executionId });
        const before = await operations.findOneBy({ id: lease.operationId });
        assert((await b.ops.renew(lease, 120000)) > before.leaseUntil);
        await assert.rejects(a.ops.renew({ ...lease, leaseOwner: randomUUID() }, 5000), /LEASE_LOST/);
        const handle = (await a.artifacts.put(lease, draft("in-progress"), Buffer.from("draft"))).ref;
        const workspace = await a.workspace.prepare(lease, EMPTY_HEAD, [{ name: "src/solution.cpp", ref: handle }]);
        await operations.update({ id: lease.operationId }, { leaseUntil: new Date(0) });
        await assert.rejects(b.ops.renew(lease, 5000), /LEASE_LOST/);
        const recovered = await claim(b.ops, "judge");
        assert.equal(recovered.recovery, true);
        assert.equal(recovered.executionId, executionId);
        assert.equal(recovered.lease.fence, "2");
        assert.equal(recovered.operation.attempt, 2);
        await assert.rejects(a.ops.start(recovered.lease, { executionId: randomUUID() }));
        await b.ops.start(recovered.lease, { executionId });
        await assert.rejects(a.ops.complete({ ...lease, leaseOwner: recovered.lease.leaseOwner }), /LEASE_LOST/);
        await assert.rejects(a.artifacts.put(lease, draft("lost"), Buffer.from("lost")), /LEASE_LOST/);
        await assert.rejects(a.ops.complete(lease, { output: handle, workspace }), /LEASE_LOST/);
        await assert.rejects(a.artifacts.read(lease, handle, "author"), /LEASE_LOST/);
        await assert.rejects(
          a.events.append(lease, { kind: "progress", obligation: "samples", count: 1, total: 5 }),
          /LEASE_LOST/
        );
        assert.equal((await b.workspace.snapshot(run, "author")).digest, EMPTY_HEAD);
        assert.equal(memory.size, 2);
        await jobs.update({ id: run.jobId }, { runToken: randomUUID() });
        await assert.rejects(b.ops.complete(recovered.lease), /JOB_LEASE_LOST/);
        assert.equal((await operations.findOneBy({ id: lease.operationId })).status, "running");
      });
      await t.test(
        "blocked unknown charges require resume, deadlines close work and fences cannot revive it",
        async () => {
          await clear();
          const run = await job();
          await a.ops.enqueue(run, plan(run, "unknown"));
          const { lease } = await claim(a.ops);
          await a.ops.start(lease);
          await assert.rejects(a.ops.stop(lease, "ready", "uncertain"));
          await a.ops.stop(lease, "blocked", "uncertain");
          assert.equal(await claim(b.ops), null);
          await assert.rejects(b.ops.resume(run, lease.operationId, "permission"));
          await b.ops.resume(run, lease.operationId, "uncertain");
          const next = await claim(b.ops);
          await b.ops.start(next.lease);
          await operations.update({ id: lease.operationId }, { deadline: new Date(0) });
          await assert.rejects(b.ops.complete(next.lease), /LEASE_LOST/);
          assert.equal(await a.ops.expire(run), 1);
          assert.equal(await b.ops.expire(run), 0);
          assert.equal((await operations.findOneBy({ id: lease.operationId })).status, "expired");
          assert.equal(await claim(a.ops), null);
        }
      );
      await t.test("private object registration, parent binding and expiry fail closed", async () => {
        await clear();
        const run = await job(),
          other = await job(2);
        const bytes = Buffer.from("private");
        const snapshot = draft("private", { origin: "snapshot", visibility: "holdout", role: "input" });
        const [one, two] = await Promise.all([
          a.artifacts.put(run, snapshot, bytes),
          b.artifacts.put(run, snapshot, bytes)
        ]);
        assert.deepEqual([one.ref.revision, two.ref.revision].sort(), [1, 2]);
        assert.notEqual(one.ref.id, two.ref.id);
        await assert.rejects(b.artifacts.read(other, one.ref, "verifier"), /UNAVAILABLE/);
        await assert.rejects(b.artifacts.read({ ...run, ownerId: 2 }, one.ref, "verifier"), /UNAVAILABLE/);
        await assert.rejects(a.artifacts.read(run, one.ref, "development"), /UNAVAILABLE/);
        await assert.rejects(a.artifacts.put(other, { ...snapshot, parents: [one.ref] }, bytes), /UNAVAILABLE/);
        await assert.rejects(
          a.artifacts.put(run, { ...snapshot, parents: [one.ref], visibility: "public" }, bytes),
          /VISIBILITY/
        );
        const child = await a.artifacts.put(run, { ...snapshot, parents: [one.ref] }, bytes);
        assert.deepEqual(child.parents, [one.ref]);
        assert.equal(await first.manager.count(FileEntity), 3);
        const row = await first.manager.findOneBy(AiArtifactEntity, { id: one.ref.id });
        memory.get(row.objectUuid)[0] ^= 1;
        await assert.rejects(a.artifacts.read(run, one.ref, "verifier"), /DIGEST_MISMATCH/);
        await first.manager.update(AiArtifactEntity, { id: two.ref.id }, { expiresAt: new Date(0) });
        await assert.rejects(b.artifacts.read(run, two.ref, "verifier"), /UNAVAILABLE/);
        await assert.rejects(b.ops.enqueue(run, plan(run, "bad", "judge", { inputs: [two.ref] })));
        assert.equal(await operations.count(), 0);
        const queued = await a.ops.enqueue(run, plan(run, "late", "judge", { inputs: [child.ref] }));
        await first.manager.update(AiArtifactEntity, { id: child.ref.id }, { expiresAt: new Date(0) });
        assert.equal(await claim(b.ops, "judge"), null);
        assert.equal((await operations.findOneBy({ id: queued.operation.id })).status, "blocked");
        await b.ops.enqueue(other, plan(other, "safe", "judge"));
        assert.equal((await claim(a.ops, "judge")).lease.ownerId, 2);
      });
      await t.test(
        "one CAS wins, immutable sources survive and corrupted dependencies roll back the whole commit",
        async () => {
          await clear();
          const run = await job();
          await a.ops.enqueue(run, plan(run, "solution"));
          await b.ops.enqueue(run, plan(run, "alternative"));
          const proposals = await Promise.all(
            [a, b].map(async store => {
              const { lease, operation } = await claim(store.ops);
              await store.ops.start(lease);
              const output = (await store.artifacts.put(lease, draft(operation.node), Buffer.from(operation.node))).ref;
              const workspace = await store.workspace.prepare(lease, EMPTY_HEAD, [
                { name: "src/solution.cpp", ref: output }
              ]);
              return { lease, output, workspace };
            })
          );
          const before = await first.manager.find(AiArtifactEntity, { order: { id: "ASC" } });
          const results = await Promise.allSettled(
            proposals.map(({ lease, ...result }, i) => [a, b][i].ops.complete(lease, result))
          );
          const winner = results.findIndex(r => r.status === "fulfilled");
          assert.notEqual(winner, -1);
          assert.match(results[1 - winner].reason.message, /WORKSPACE_CONFLICT/);
          const chosen = proposals[winner];
          const current = await b.workspace.snapshot(run, "development");
          assert.equal(current.digest, chosen.workspace.digest);
          assert.deepEqual(current.entries, [{ name: "src/solution.cpp", ref: chosen.output }]);
          assert.deepEqual((await a.workspace.snapshot(run, "independent")).entries, []);
          assert.deepEqual((await jobs.findOneBy({ id: run.jobId })).state, {
            retained: true,
            workspace: chosen.workspace
          });
          const verify = plan(run, "verify", "verify", { workspaceHead: current.digest, inputs: [chosen.output] });
          await a.ops.enqueue(run, verify);
          const { lease } = await claim(b.ops, "judge");
          await b.ops.start(lease);
          const proof = {
            version: 1,
            kind: "samples",
            subject: chosen.output,
            operationId: lease.operationId,
            attemptId: randomUUID(),
            policy,
            basis: policy,
            profile: policy,
            runtime: { judgeProgram: policy, sandboxImage: "image", arch: "x64" },
            counters: { cases: 5, passed: 5 },
            outcome: "pass",
            fresh: true,
            createdAt: new Date().toISOString()
          };
          const edge = { operationId: lease.operationId, ordinal: 0 };
          await first.manager.update(AiOperationDependencyEntity, edge, { requiredDigest: policy });
          await assert.rejects(a.ops.complete(lease, { receipts: [proof] }), /DEPENDENCY_CONFLICT/);
          assert.equal(await first.manager.count(AiVerificationReceiptEntity), 0);
          await first.manager.update(AiOperationDependencyEntity, edge, { requiredDigest: chosen.output.digest });
          await b.ops.complete(lease, { receipts: [proof] });
          const rows = await first.manager.findBy(AiVerificationReceiptEntity, { jobId: run.jobId });
          assert.equal(rows.length, 1);
          assert.deepEqual(readProof(rows[0]), proof);
          assert.deepEqual(await first.manager.find(AiArtifactEntity, { order: { id: "ASC" } }), before);
        }
      );
      await t.test(
        "ordered revisions ignore telemetry, cancellation facts are idempotent and late writes are denied",
        async () => {
          await clear();
          const run = await job();
          await a.ops.enqueue(run, plan(run, "writer", "publish"));
          const { lease } = await claim(a.ops, "local");
          await a.ops.start(lease);
          await first.manager.insert(AiJobEventEntity, {
            jobId: run.jobId,
            kind: "trace",
            payload: { version: 1, spans: [], omitted: 0, final: true },
            createdAt: new Date(),
            expiresAt: new Date(time())
          });
          await Promise.all(
            [a.events, b.events].map((log, i) =>
              log.append(run, { kind: "progress", obligation: "samples", count: i + 1, total: 5 })
            )
          );
          const [one, two] = await Promise.all([cancel(first, run), cancel(second, run)]);
          assert.deepEqual(one, two);
          assert.deepEqual(one.facts, ["requested"]);
          await assert.rejects(
            first.transaction(m => a.ops.publish(m, lease, async () => assert.fail("late install"))),
            /LEASE_LOST/
          );
          await assert.rejects(fact(first, run, "stopping", 0), /LEASE_LOST/);
          await Promise.all([fact(first, run, "stopping"), fact(second, run, "stopping")]);
          for (const value of [
            "local-stopped",
            "provider-unknown",
            "remote-acknowledged",
            "cleanup-complete",
            "provider-confirmed",
            "accounting-complete"
          ])
            await fact(second, run, value);
          const events = await a.events.after(run);
          assert.equal(events.filter(e => e.payload.kind === "cancellation").length, 8);
          assert.equal(events.filter(e => e.payload.kind === "progress").length, 2);
          assert.ok(
            events.every(
              (e, i) =>
                !i || (BigInt(e.id) > BigInt(events[i - 1].id) && e.payload.revision >= events[i - 1].payload.revision)
            )
          );
          assert.deepEqual(await b.events.after(run, events[1].id), events.slice(2));
          assert.deepEqual(await b.events.after({ ...run, ownerId: 2 }), []);
          assert.equal(events.at(-1).payload.revision, (await jobs.findOneBy({ id: run.jobId })).revision);
          const row = await operations.findOneBy({ id: lease.operationId });
          assert.equal(row.status, "cancelled");
          assert.equal(row.fence, "2");
          assert.equal(row.leaseOwner, null);
        }
      );
      await t.test("a new coordinator resumes a recorded proposal and a completed graph node", async () => {
        await clear();
        const { NodeRunner } = require("../../dist/ai/graph/runner");
        const { GraphRun } = require("../../dist/ai/graph/engine");
        const { aiContractDigest } = require("@libreoj/judge-protocol");
        const statement = { version: 1, title: "sum" };
        const input = { count: 5, engine: "graph", policy: { execution: "judges", modelBinding: policy } };
        const run = await job(1, 1, { state: { graphDeadline: time(), graphBase: EMPTY_HEAD }, input });
        const source = a.artifacts.stageRoot(run, "statement", statement);
        const settings = a.artifacts.stageRoot(run, "settings", { version: 1 });
        await a.artifacts.uploadRoots([]);
        await first.transaction(async manager => {
          await a.artifacts.registerRoots(manager);
          input.task = {
            source,
            settings,
            snapshot: aiContractDigest(statement),
            budget: limits,
            policy: input.policy
          };
          await manager.update(AiJobEntity, run.jobId, { input });
        });
        const make = async db =>
          new GraphRun(
            new NodeRunner(
              db,
              files,
              await db.manager.findOneByOrFail(AiJobEntity, { id: run.jobId }),
              8192,
              async () => {}
            )
          );
        const firstRun = await make(first);
        let sends = 0;
        const text = graph =>
          graph.run(() =>
            graph.text("testdata.plan", hash("input"), async () => {
              sends++;
              return "proposal";
            })
          );
        firstRun.runner.operations.complete = async () => {
          throw new Error("interrupted before completion");
        };
        await assert.rejects(text(firstRun), /interrupted before completion/);
        await jobs.update(run.jobId, { runToken: randomUUID() });
        const recovered = await make(second);
        assert.equal(await text(recovered), "proposal");
        assert.equal(await text(await make(first)), "proposal");
        assert.equal(sends, 1);
        const writes = await operations.findBy({ jobId: run.jobId });
        assert.equal(writes.length, 1);
        assert.equal(writes[0].attempt, 2);
        assert.equal(writes[0].status, "completed");
        assert.equal(await first.manager.countBy(AiArtifactEntity, { jobId: run.jobId, role: "proposal" }), 1);
      });
      await t.test(
        "the SQL stream and conditional read work across processes for old jobs and keep private material out",
        async () => {
          await clear();
          const secret = "private case marker";
          const run = await job(1, 1, {
            action: "metadata",
            input: { count: 24 },
            state: { stdCode: secret.repeat(10000), caseAllocation: { count: 24 } }
          });
          const jobId = run.jobId,
            owner = { id: 1 },
            lifecycle = new AiJobLifecycle(first);
          const current = await jobs.findOneBy({ id: jobId });
          const usage = { jobTotals: async () => new Map() };
          const reader = new AiJobReader(
            second,
            {
              policy: async () => ({ paused: false }),
              assertJobAccess: async () => {},
              requirePrivilege: async () => {},
              assertEvidenceRead: async () => {}
            },
            {},
            usage
          );
          const reports = [1, 2, 3, 4, 5, 24];
          for (const count of reports)
            await lifecycle.write(
              current,
              { step: "testdata.generate", progress: count },
              { kind: "progress", obligation: "final", count, total: 24 }
            );
          const status = await reader.read(owner, jobId);
          assert.equal(status.engine, "legacy");
          assert.equal(status.counters.generated, 24);
          assert.equal(status.counters.planned, 24);
          assert.equal(status.cursor, await a.events.latest(run));
          assert.equal((await reader.read(owner, jobId, status.revision)).unchanged, true);
          assert.equal((await reader.artifacts(owner, jobId)).artifacts[0].availability, "legacy");
          const proof = await reader.verification(owner, jobId);
          assert.equal(proof.agreement, "unknown");
          const emitted = await b.events.after(run);
          assert.equal(emitted.filter(e => e.payload.kind === "phase" && e.payload.phase === "qualify").length, 1);
          assert.ok(emitted.filter(e => e.payload.kind === "progress").length < reports.length);
          assert(!JSON.stringify([status, emitted, proof]).includes(secret));
          assert.equal(await b.events.retained(run, status.cursor), true);
          assert.equal(await b.events.retained({ ...run, ownerId: 2 }, status.cursor), false);
          await assert.rejects(reader.read({ id: 2 }, jobId, status.revision), /NO_SUCH_JOB/);
          await assert.rejects(
            lifecycle.cancel(current, status.revision - 1, async () => {}),
            /STALE_REVISION/
          );
          assert.equal(await lifecycle.cancel(current, status.revision, async () => {}), true);
          assert.equal(await lifecycle.cancel(current, status.revision, async () => {}), false);
          assert.equal((await reader.read(owner, jobId)).cancellation.state, "requested");
          const worker = new AiStopWorker(second, {}, usage);
          await worker.run(new Map(), async () => {});
          const done = await reader.read(owner, jobId);
          assert.equal(done.cancellation.state, "stopped");
          assert.equal(done.cancellation.settled, true);
          assert.deepEqual(done.cancellation.facts, [
            "requested",
            "stopping",
            "local-stopped",
            "cleanup-complete",
            "accounting-complete"
          ]);
          const changes = await a.events.after(run, status.cursor);
          assert(changes.every(c => c.payload.revision > status.revision));
          assert.equal(changes.filter(c => c.payload.fact === "requested").length, 1);
          const history = await first.manager.findBy(AiJobEventEntity, { jobId, kind: "phase" });
          assert(history.every(e => +e.expiresAt > Date.now() + 29 * 86400000));
        }
      );
      await t.test(
        "collection serializes with live actions, preserves shared roots and commits deletion work with the last reference",
        async () => {
          await clear();
          const run = await job();
          const jobId = run.jobId;
          const input = await a.artifacts.put(run, draft("input", { origin: "snapshot" }), Buffer.from("abc"));
          const child = await a.artifacts.put(
            run,
            draft("child", { origin: "snapshot", parents: [input.ref] }),
            Buffer.from("def")
          );
          await a.ops.enqueue(run, plan(run, "check", "judge", { inputs: [child.ref] }));
          const { lease } = await claim(a.ops, "judge");
          await a.ops.start(lease);
          await a.ops.complete(lease);
          const lifecycle = new AiJobLifecycle(first);
          const current = await jobs.findOneBy({ id: jobId });
          let crash = false;
          const outbox = {
            async deleteFile(ids, m, durable) {
              assert.equal(durable, true);
              assert(m.queryRunner.isTransactionActive);
              await m.delete(FileEntity, { uuid: In(ids) });
              await recordCleanup(m, "file", ids);
              if (crash) throw new Error("lost coordinator");
            }
          };
          const gc = new AiCollection(second, outbox);
          await first.manager.update(AiArtifactEntity, { jobId }, { expiresAt: new Date(0) });
          await gc.collect(jobId);
          assert.equal(await first.manager.count(FileEntity), 2);
          await lifecycle.write(current, { status: "completed", step: "completed" });
          const schedule = await first.manager.findOneBy(AiJobEventEntity, { jobId, kind: "collection" });
          const expire = () =>
            first.manager.update(AiJobEventEntity, schedule.id, {
              expiresAt: new Date(0),
              payload: {
                ...schedule.payload,
                settledAt: new Date(0).toISOString(),
                retainedUntil: new Date(0).toISOString()
              }
            });
          await expire();
          await first.manager.insert(AiJobActionEntity, {
            jobId,
            ownerId: 1,
            kind: "replay",
            token: randomUUID(),
            expiresAt: new Date(time())
          });
          await gc.collect(jobId);
          assert.equal(await first.manager.count(FileEntity), 2);
          await first.manager.delete(AiJobActionEntity, { jobId });
          await expire();
          crash = true;
          await assert.rejects(gc.collect(jobId), /lost coordinator/);
          assert.equal(await first.manager.count(AiOperationDependencyEntity), 1);
          assert.equal(await first.manager.count(FileEntity), 2);
          assert.equal(await first.manager.count(ProblemCleanupEntity), 0);
          assert.equal((await jobs.findOneBy({ id: jobId })).state.graphRetired, undefined);
          crash = false;
          await Promise.all([gc.collect(jobId), new AiCollection(first, outbox).collect(jobId)]);
          for (const type of [AiArtifactEntity, FileEntity, AiOperationEntity, AiOperationDependencyEntity])
            assert.equal(await first.manager.count(type), 0);
          const pending = await first.manager.find(ProblemCleanupEntity);
          assert.equal(pending.length, 2);
          assert(pending.every(p => memory.has(p.uuid)));
          assert.equal((await jobs.findOneBy({ id: jobId })).state.graphRetired, true);
          const cursor = await a.events.latest(run);
          await first.manager.update(AiJobEventEntity, { jobId }, { expiresAt: new Date(0) });
          await gc.sweep();
          assert.equal(await b.events.retained(run, cursor), false);
          assert.equal(await first.manager.count(AiJobEventEntity), 0);
        }
      );
      await t.test("a publication committed ahead of cancellation remains effective", async () => {
        await clear();
        const run = await job();
        await a.ops.enqueue(run, plan(run, "install", "publish"));
        const { lease } = await claim(a.ops, "local");
        await a.ops.start(lease);
        const entered = Promise.withResolvers(),
          release = Promise.withResolvers();
        const publish = first.transaction(m =>
          a.ops.publish(m, lease, async () => {
            await m.update(AiJobEntity, { id: run.jobId }, { step: "installed" });
            entered.resolve();
            await release.promise;
            return "installed";
          })
        );
        await Promise.race([entered.promise, publish]);
        const stop = cancel(second, run);
        release.resolve();
        assert.equal(await publish, "installed");
        await stop;
        assert.equal((await jobs.findOneBy({ id: run.jobId })).step, "installed");
        assert.equal((await operations.findOneBy({ id: lease.operationId })).status, "completed");
      });
    } finally {
      if (second.isInitialized) await second.destroy();
      try {
        for (const { tableName } of first.entityMetadatas) {
          assert(tableName.startsWith(prefix));
          await first.query("DROP TABLE IF EXISTS " + first.driver.escape(tableName));
        }
      } finally {
        await first.destroy();
      }
    }
  }
);
