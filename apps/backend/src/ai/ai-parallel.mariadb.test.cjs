const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");

const fixture = require("./ai-job-faults.fixture.cjs");
const { Job, Op, Event, Artifact, Reservation, Checkpoint, AiUsageEntity, Receipt } = fixture;
const { AiJobCoordinator } = require("../../dist/ai/ai-job-coordinator.service");
const { AiJobLifecycle } = require("../../dist/ai/events/lifecycle");
const { AiUsageService } = require("../../dist/ai/ai-usage.service");
const { AiAdmissionService } = require("../../dist/ai/ai-admission.service");
const { AiModelBudgetEntity: Budget } = require("../../dist/ai/ai-model-budget.entity");
const {
  AiSessionEntity: Session,
  AiOperationDependencyEntity: Edge
} = require("../../dist/ai/operation/operation.entity");
const { FilePinEntity } = require("../../dist/file/object-deletion.entity");
const { taskDefaults } = require("../../dist/ai/model/limits");
const { taskRequest } = require("../../dist/ai/model/budget");
const { openSession } = require("../../dist/ai/model/session");
const { ModelTurnStore } = require("../../dist/ai/model/turn-store");
const { activeNode } = require("../../dist/ai/graph/context");
const { storeExecutionReceipts } = require("../../dist/ai/ai-execution-receipts");
const { currentAiRuntime, meterProviderRequest, withAiRuntime } = require("../../dist/ai/ai-runtime");
const { jobErrorCode } = require("../../dist/ai/ai-error-code");
const { logger } = require("../../dist/logger");
const hash = value => createHash("sha256").update(value).digest("hex");
const maria = !!process.env.LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG;

test("an exhausted database conflict identifies the statement and job without logging any values", async t => {
  const { transactionWithRetry } = require("../../dist/database/transaction-retry");
  const logs = [];
  t.mock.method(logger, "error", message => logs.push(message));
  const marker = randomUUID();
  const db = {
    transaction: async (_level, work) => work({}),
    getRepository() {}
  };
  const job = {
    id: randomUUID(),
    ownerId: 2,
    status: "running",
    step: "testdata",
    runToken: randomUUID(),
    attempt: 1,
    input: { engine: "graph", task: { budget: { wallMs: 30000 } } },
    state: {},
    timeline: { entries: [], omitted: 0 }
  };
  const coordinator = new AiJobCoordinator(db, {
    findOneBy: async () => job,
    update: async (_, patch) => {
      Object.assign(job, patch);
      return { affected: 1 };
    }
  });
  coordinator.recordAiAudit = async () => {};
  let calls = 0;
  coordinator.workflow = {
    execute: async () => {
      await transactionWithRetry(db, "READ COMMITTED", async () => {
        calls++;
        throw Object.assign(Error(marker), {
          query: "UPDATE `ai_operation` SET budget='" + marker + "'",
          parameters: [marker],
          driverError: { errno: 1213, sqlMessage: marker }
        });
      });
    }
  };
  await coordinator.runClaimed(job);
  assert.equal(calls, 4);
  assert.equal(job.status, "failed");
  assert.equal(job.error, "DATABASE_CONFLICT");
  assert.equal(jobErrorCode(job.error), job.error);
  assert.match(logs.join(" "), /1213.*ai\/ai-job-coordinator.service\.[jt]s:\d+.*UPDATE ai_operation/);
  assert(!logs.join(" ").includes(marker));
  const checkpoint = coordinator.workflow.execute;
  coordinator.workflow.execute = async () => {
    await meterProviderRequest({ target: "search", operation: "search" }, async () => ({ data: {} }));
    await checkpoint();
  };
  Object.assign(job, { status: "running", error: null, runToken: randomUUID() });
  await coordinator.runClaimed(job);
  assert.equal(job.error, "DATABASE_CONFLICT_UNCERTAIN");
});

test("graph text recovers only a committed synchronous proposal after a write conflict", async t => {
  const { GraphRun } = require("../../dist/ai/graph/engine");
  const { journalText } = require("../../dist/ai/graph/transport");
  const { recoverableResponse } = require("../../dist/ai/ai-responses");
  const dir = fs.mkdtempSync(path.join(tmpdir(), "graph-text-"));
  const prefix = "ft_" + randomUUID().replaceAll("-", "").slice(0, 10) + "_";
  const db = await fixture.open({ prefix, filename: path.join(dir, "jobs.sqlite") }, true, [FilePinEntity]);
  t.after(async () => {
    await fixture.retire(db, prefix);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  t.mock.method(logger, "error", () => {});
  for (const saved of [false, true])
    await t.test(saved ? "committed" : "rolled back", async () => {
      const id = await fixture.seed(db, dir);
      const job = await fixture.jobRow(db, id);
      const files = fixture.artifactFiles(dir);
      const runner = fixture.makeRunner(db, files, job);
      const graph = new GraphRun(runner);
      const usage = new AiUsageService(db, null, db.getRepository(Checkpoint));
      const runtime = usage.context(job.ownerId, id, runner.authorize, job.runToken);
      const admission = new AiAdmissionService(db, { get: async () => ({ concurrentRequests: 2 }) });
      admission.lastCleanup = Date.now();
      usage.admission = admission;
      runtime.admit = metadata => admission.admit(job.ownerId, id, metadata);
      let posts = 0,
        writes = 0;
      const fail = () => {
        writes++;
        throw Object.assign(Error("conflict"), { driverError: { errno: 1213 } });
      };
      const put = runner.artifacts.put.bind(runner.artifacts);
      if (saved)
        runner.artifacts.put = async (...args) => {
          await put(...args);
          fail();
        };
      else files.registerSealedUpload = fail;
      const model = async () => {
        const result = await recoverableResponse(
          { type: "chat", model: "fixture", apiKey: hash(id), baseUrl: "https://example.invalid" },
          {},
          async (_suffix, _body, operation, metadata) =>
            (
              await meterProviderRequest(
                {
                  ...metadata,
                  target: "llm",
                  provider: "chat",
                  host: "example.invalid",
                  operation,
                  reserveTokens: 100
                },
                async () => {
                  posts++;
                  return { data: { text: "answer", usage: { prompt_tokens: 8, completion_tokens: 4 } } };
                }
              )
            ).data,
          { background: false }
        );
        return result.text;
      };
      const run = () =>
        withAiRuntime(runtime, () =>
          graph.run(() => graph.text("testdata.plan", hash("prompt"), () => journalText(model)))
        );
      if (saved) {
        assert.equal(await run(), "answer");
        assert.equal(await run(), "answer");
      } else await assert.rejects(run(), /PROVIDER_RESULT_UNRECOVERABLE/);
      const row = await db.manager.findOneByOrFail(Op, { jobId: id, kind: "model" });
      assert.equal(row.status, saved ? "completed" : "blocked");
      assert.equal(await db.manager.countBy(Artifact, { jobId: id, role: "proposal" }), Number(saved));
      assert.equal(writes, saved ? 1 : 4);
      assert.equal(posts, 1);
    });
});

test("only a paid search blocks the operation after a database conflict", async t => {
  const { NodeRunner } = require("../../dist/ai/graph/runner");
  t.mock.method(logger, "error", () => {});
  const job = {
    id: randomUUID(),
    ownerId: 2,
    runToken: randomUUID(),
    input: { task: { policy: { engine: "graph" } } },
    state: { graphDeadline: new Date(Date.now() + 30000).toISOString() }
  };
  const runner = new NodeRunner({}, {}, job, 1000, async () => {});
  const operation = { id: randomUUID(), logicalKey: hash("search"), deadline: job.state.graphDeadline };
  const stopped = [];
  runner.operations = {
    enqueue: async () => ({ operation, status: "ready" }),
    claim: async () => ({ operation, lease: runner.run, started: true }),
    renew: async () => {},
    stop: async (_, status, outcome) => stopped.push([status, outcome])
  };
  const conflict = async () => {
    throw Object.assign(Error("conflict"), { driverError: { errno: 1205 } });
  };
  runner.artifacts.put = conflict;
  const run = (setupOnly, record = async () => {}) =>
    withAiRuntime({ record }, () =>
      runner.execute({ name: "search", kind: "search", parents: [], basis: "query" }, async () => {
        for (const operation of ["initialize", "notifications/initialized", "tools/list"])
          await meterProviderRequest({ target: "search", operation }, async onSent => {
            onSent();
            return { data: {} };
          });
        if (setupOnly) throw Object.assign(Error("before call"), { driverError: { errno: 1205 } });
        await meterProviderRequest({ target: "search", operation: "tools/call" }, async () => ({ data: {} }));
        return { bytes: Buffer.from("[]") };
      })
    );
  await assert.rejects(run(true, conflict), /conflict/);
  await assert.rejects(run(true), /before call/);
  await assert.rejects(run(false), /DATABASE_CONFLICT_UNCERTAIN/);
  assert.deepEqual(stopped, [
    ["ready", "inconclusive"],
    ["ready", "inconclusive"],
    ["blocked", "uncertain"]
  ]);
});

test("only conflicts before transport handoff repeat the provider fence", async () => {
  const id = randomUUID(),
    runToken = randomUUID();
  let attempts = 0,
    sends = 0;
  const query = {
    select: () => query,
    addSelect: () => query,
    where: () => query,
    andWhere: () => query,
    setLock: () => query,
    getRawOne: async () => ({ status: "running", runToken })
  };
  const conflict = Object.assign(Error("conflict"), { driverError: { errno: 1020 } });
  const db = {
    transaction: async (_, work) => {
      if (++attempts === 1) throw conflict;
      await work({ queryRunner: { isTransactionActive: true }, createQueryBuilder: () => query });
      throw conflict;
    }
  };
  const coordinator = new AiJobCoordinator(db);
  await assert.rejects(
    coordinator.withRuntime(
      1,
      { id, runToken, input: { engine: "graph" } },
      () => currentAiRuntime().startProviderRequest(() => sends++),
      new AbortController().signal
    ),
    e => e === conflict
  );
  assert.deepEqual({ attempts, sends }, { attempts: 2, sends: 1 });
});

test("an unsettled provider dispatch keeps the uncertainty warning on a database conflict", async t => {
  const { journalText } = require("../../dist/ai/graph/transport");
  const { attention } = require("../../dist/ai/ai-job-view");
  const messages = [];
  t.mock.method(logger, "error", message => messages.push(message));
  const runtime = {
    admit: async () => {},
    claimResponse: async () => {},
    loadResponse: async () => ({ lifecycle: "dispatching" })
  };
  const node = { operation: { logicalKey: hash("unconfirmed") } };
  const failed = () =>
    journalText(async () => {
      throw Object.assign(Error("unreported"), {
        driverError: { errno: 1205 },
        query: "INSERT INTO ai_usage VALUES (?)"
      });
    });
  await assert.rejects(
    withAiRuntime(runtime, () => activeNode.run(node, failed)),
    error => {
      const code = jobErrorCode(error.code);
      assert.equal(code, "DATABASE_CONFLICT_UNCERTAIN");
      const warning = attention({ status: "failed", error: code, state: {} });
      assert.equal(warning.code, "provider_accounting_unknown");
      assert.equal(warning.retryable, false);
      return true;
    }
  );
  assert.match(messages.join(" "), /1205.*INSERT ai_usage/);
});

test("a repeated compilation receipt must match the exact stored observation", async () => {
  const row = {
    jobId: randomUUID(),
    id: randomUUID(),
    kind: "build",
    fresh: 1,
    createdAt: new Date(),
    outcome: "pass"
  };
  const manager = {
    insert: async () => {
      throw Object.assign(Error("duplicate"), { driverError: { errno: 1062 } });
    },
    findBy: async () => [row]
  };
  await storeExecutionReceipts(manager, [row]);
  await assert.rejects(storeExecutionReceipts(manager, [{ ...row, outcome: "fail" }]), /INVALID_SANDBOX_RESPONSE/);
});

async function wave(db, dir, shared) {
  const jobId = await fixture.seed(db, dir);
  const job = await fixture.jobRow(db, jobId);
  const { ownerId, runToken } = job;
  const scope = { jobId, ownerId };
  const files = fixture.artifactFiles(dir);
  const runner = fixture.makeRunner(db, files, job);
  const { run, operations, artifacts } = runner;
  const coordinator = new AiJobCoordinator(db, db.getRepository(Job));
  coordinator.lifecycle = new AiJobLifecycle(db);
  coordinator.assertJob = async () => {};
  const admission = new AiAdmissionService(db, {
    get: async () => ({ concurrentRequests: 5, jobRequests: 20, userDailyTokens: 100000 })
  });
  admission.lastCleanup = Date.now();
  const usage = new AiUsageService(db, db.getRepository(AiUsageEntity), db.getRepository(Checkpoint));
  usage.admission = admission;
  usage.configuration = {};
  const runtime = usage.context(ownerId, jobId, async () => {}, runToken);
  const task = job.input.task;
  task.budget = { ...task.budget, sessions: shared ? 2 : 5, modelTurns: 10 };
  const startedAt = Date.now();
  const binding = hash("binding");
  const rows = [];
  async function lease(node, generationId) {
    const { operation } = await operations.enqueue(run, node);
    const claimed = await operations.claim(node.kind === "tool" ? "local" : node.kind, randomUUID(), 30000, [
      operation.id
    ]);
    assert.equal(claimed.operation.id, operation.id);
    await operations.start(claimed.lease, { generationId });
    return claimed;
  }
  const spec = (name, kind) =>
    runner.plan({ name, kind, parents: [{ input: { ref: task.source }, purpose: "source" }], basis: name });
  const initial = await lease(spec("workspace", "tool"));
  const head = await runner.workspace.prepare(initial.lease, job.state.graphBase, [
    { name: "problem/statement", ref: task.source }
  ]);
  await operations.complete(initial.lease, { workspace: head });
  // Save an older checkpoint while the workspace head is already durable.
  job.state.graphBase = head.digest;
  for (let i = 0; i < 5; i++) {
    const role = shared
      ? ["generator", "oracle"][i % 2]
      : ["solver", "oracle", "generator", "validator", "alternative"][i];
    const policy = { task: "data", role, limits: taskDefaults.data, currency: null, startedAt };
    const s = await openSession(
      { db, job, operations, artifacts, files, authorize: async () => {} },
      policy,
      binding,
      "model",
      1
    );
    s.proposalOnly = true;
    const active = await db.manager.findOneByOrFail(Session, { id: s.id });
    const inputDigest = hash(jobId + "-" + i),
      generationId = randomUUID();
    const call = await lease(
      { ...spec("turn." + inputDigest, "model"), sessionId: s.id, policy: active.policyHash },
      generationId
    );
    const turn = {
      ...call.operation,
      ownerId,
      generationId,
      inputDigest,
      role,
      binding,
      leaseOwner: call.lease.leaseOwner
    };
    const store = new ModelTurnStore(s, call.lease, null);
    assert.equal(await store.begin(turn), null);
    const request = { ...scope, sessionId: s.id, generationId, policy, output: 10, author: true };
    const metadata = {
      target: "llm",
      operation: "generate",
      provider: "chat",
      model: "model",
      host: "example.invalid",
      generationId,
      reserveTokens: 50
    };
    rows.push({ call, turn, request, metadata, store });
  }
  const release = await admission.reserveAuthors(run, rows);
  const together = async tasks => {
    if (!maria) {
      for (const work of tasks) await work();
      return;
    }
    const gate = Promise.withResolvers();
    let waiting = tasks.length;
    const results = await Promise.allSettled(
      tasks.map(async work => {
        if (!--waiting) gate.resolve();
        await gate.promise;
        return work();
      })
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
  };
  await together(
    rows.map(row => async () => {
      const { call, metadata, request } = row;
      const key = call.operation.logicalKey;
      const checkpoint = {
        responseId: "",
        generationId: request.generationId,
        bindingHash: binding,
        createdAt: Date.now(),
        lifecycle: "prepared"
      };
      assert.equal((await runtime.claimResponse(key, checkpoint)).created, true);
      const reservation = await activeNode.run(call, () =>
        taskRequest.run(request, () => admission.admit(ownerId, jobId, metadata))
      );
      row.finish = () =>
        taskRequest.run({ ...request, sent: true }, async () => {
          const { reserveTokens, ...record } = metadata;
          assert.equal(reserveTokens, 50);
          try {
            await runtime.record(
              { ...record, usageReported: true, inputTokens: 12, outputTokens: 4, success: true, elapsedMs: 1 },
              reservation.reservationId
            );
          } finally {
            reservation.release();
          }
          await runtime.saveResponse(key, { ...checkpoint, lifecycle: "terminal", terminalStatus: "completed" });
          await runtime.reserveTools(request, 1);
        });
    })
  );
  const builds = [];
  for (const name of ["validator", "generator"]) {
    const { lease: token, operation } = await lease(spec("compile." + name, "judge"));
    const digest = hash(name);
    const info = await artifacts.put(
      token,
      { name, role: "report", visibility: "holdout", origin: "judge", parents: [], expiresAt: null },
      Buffer.from(name)
    );
    const receipt = {
      id: randomUUID(),
      jobId,
      operationId: operation.id,
      attemptId: randomUUID(),
      kind: "build",
      subjectDigest: digest,
      basisDigest: digest,
      policyHash: digest,
      runtimeHash: digest,
      profileHash: digest,
      fresh: 1,
      outcome: "pass",
      evidenceArtifactId: null,
      summary: { version: 1, kind: "build", item: { timeMs: 5 } },
      createdAt: new Date(),
      expiresAt: null
    };
    builds.push(async () => {
      await storeExecutionReceipts(db.manager, [receipt]);
      await operations.complete(token, { output: info.ref, executionId: receipt.attemptId });
    });
  }
  const checkpoint = async () => {
    await coordinator.checkpoint(job, "verification.solution", 24);
    await coordinator.saveGraph(job);
  };
  try {
    await together([...rows.map(row => row.finish), checkpoint]);
    await together([
      ...rows.map(
        ({ store, turn }) =>
          () =>
            store.commit(turn, {
              status: "tool",
              calls: [{ name: "submit_artifacts" }],
              usage: { normalized: { input: 12, output: 4 } }
            })
      ),
      ...builds,
      checkpoint
    ]);
  } finally {
    await release();
  }
  const { ledger } = await db.manager.findOneByOrFail(Budget, scope);
  assert.equal(ledger.entries.length, 5);
  assert(ledger.entries.every(e => e.confirmed && e.reportedTokens === 16 && !e.proposalHold && e.tools === 1));
  assert.equal(await db.manager.countBy(Reservation, scope), 0);
  assert.equal(await db.manager.countBy(AiUsageEntity, scope), 5);
  assert.equal(await db.manager.countBy(Checkpoint, { ...scope, lifecycle: "terminal" }), 5);
  assert.equal(await db.manager.countBy(Receipt, { jobId, kind: "build" }), 2);
  assert.equal(await db.manager.countBy(Artifact, { ...scope, role: "proposal" }), 5);
  const sessions = await db.manager.findBy(Session, scope);
  assert.equal(sessions.length, task.budget.sessions);
  assert.equal(
    sessions.reduce((n, s) => n + s.spent.modelTurns, 0),
    5
  );
  const completed = await db.manager.findBy(Op, { ...scope, status: "completed" });
  assert.equal(completed.length, 8);
  const events = await db.manager.find(Event, { where: { jobId, kind: "operation" }, order: { id: "ASC" } });
  assert.equal(events.filter(e => e.payload.status === "completed").length, 8);
  for (const operation of completed) {
    assert.equal(await db.manager.countBy(Edge, { operationId: operation.id }), 1);
    assert.deepEqual(
      events.filter(e => e.payload.operationId === operation.id).map(e => e.payload.status),
      ["ready", "claimed", "running", "completed"]
    );
  }
  const saved = await fixture.jobRow(db, jobId);
  assert.equal(saved.progress, 24);
  assert.deepEqual(saved.state.workspace, head);
}

test(
  "five author answers, early builds and checkpoints on " + (maria ? "MariaDB" : "SQLite (sequential)"),
  { timeout: 20000 },
  async t => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "parallel-turns-"));
    const prefix = "ft_" + randomUUID().replaceAll("-", "").slice(0, 10) + "_";
    const db = await fixture.open({ prefix, filename: path.join(dir, "jobs.sqlite") }, true, [Budget, FilePinEntity]);
    t.after(async () => {
      await fixture.retire(db, prefix);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const original = taskDefaults.data;
    t.after(() => {
      taskDefaults.data = original;
    });
    const pending = new Map(
      [
        [Session, 1062],
        [Op, 1062],
        [Checkpoint, 1062],
        [AiUsageEntity, 1213],
        [Budget, 1020],
        [Event, 1205]
      ].map(([entity, n]) => [db.getMetadata(entity).tableName, n])
    );
    const create = db.createQueryRunner.bind(db);
    db.createQueryRunner = (...args) => {
      const runner = create(...args);
      const query = runner.query.bind(runner);
      runner.query = async (sql, ...values) => {
        const result = await query(sql, ...values);
        const table = /^INSERT INTO .(\w+)/.exec(sql)?.[1];
        if (runner.isTransactionActive && pending.has(table)) {
          const errno = pending.get(table);
          pending.delete(table);
          throw Object.assign(Error("rollback"), { driverError: { errno }, query: sql });
        }
        return result;
      };
      return runner;
    };
    const started = Date.now();
    for (let i = 0; i < (maria ? 12 : 2); i++) {
      // Exercise both five independent sessions and the shared roles of split proposals.
      const shared = i % 2 === 1;
      taskDefaults.data = shared ? original : { ...original, sessions: 5 };
      await wave(db, dir, shared);
      if (i >= 3 && Date.now() - started > 12000) break;
    }
    assert.deepEqual([...pending], []);
  }
);
