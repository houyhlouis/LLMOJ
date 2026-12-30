const { test } = require("node:test");
const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const fixture = require("./ai-job-faults.fixture.cjs");
const { Job, Op, Manifest, Execution, Receipt, Reservation, Checkpoint, Event } = fixture;
const { hydrateGraph } = require("../../dist/ai/graph/state");
const { readProof } = require("../../dist/ai/operation/receipts");
const { AiStopWorker, scheduleStop, StopRow } = require("../../dist/ai/events/stopping");
const { JudgeQueueService } = require("../../dist/judge/judge-queue.service");

function interrupt(options, point, id) {
  return new Promise((resolve, reject) => {
    const worker = fork(require.resolve("./ai-job-faults.fixture.cjs"), [], { execArgv: [], silent: true });
    const timer = setTimeout(() => {
      worker.kill("SIGKILL");
      reject(Error("worker timeout at " + point));
    }, 30000);
    let result;
    worker.on("error", reject);
    worker.stdout.resume();
    worker.stderr.resume();
    worker.once("message", message => {
      result = message;
      worker.kill("SIGKILL");
    });
    worker.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (result?.phase !== point || signal !== "SIGKILL")
        reject(Error(result?.error || "worker exited before " + point + " " + code));
      else resolve(result.lease);
    });
    worker.send({ options, point, id });
  });
}

const points = [
  "before-dispatch",
  "dispatch-committed",
  "after-dispatch",
  "recorded",
  "handle",
  "provider-answer",
  "proposal",
  "judge-dispatch",
  "judge-answer",
  "before-collection",
  "after-collection",
  "during-seal",
  "sealed",
  "before-swap",
  "after-swap",
  "before-publish",
  "during-publish",
  "after-publish"
];
const database = process.env.LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG ? "MariaDB" : "SQLite";

test("durable graph fault matrix on " + database, async t => {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "graph-fault-"));
  const options = {
    dir,
    filename: path.join(dir, "db"),
    prefix: "ft_" + randomUUID().replaceAll("-", "").slice(0, 12) + "_"
  };
  let db = await fixture.open(options, true);
  t.after(async () => {
    await fixture.retire(db, options.prefix);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const posts = id => {
    const file = path.join(dir, id + ".posts");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
  };
  await t.test("ordinary completion with MariaDB wire types and rolled-back writes never resends work", async () => {
    const id = await fixture.seed(db, dir);
    const planned = new Map(
      [
        [Op, 1213],
        [Event, 1205],
        [Reservation, 1213],
        [fixture.Artifact, 1205],
        [Execution, 1213],
        [fixture.JudgeJobEntity, 1205],
        [Manifest, 1213],
        [Receipt, 1205]
      ].map(([entity, errno]) => [db.getMetadata(entity).tableName, errno])
    );
    const create = db.createQueryRunner;
    const statements = [];
    db.createQueryRunner = function (...args) {
      const runner = create.apply(this, args);
      const query = runner.query.bind(runner);
      const locks = [];
      runner.query = async (sql, ...parameters) => {
        statements.push(sql);
        if (sql.includes("AS busy")) {
          assert.match(sql, /status IN \('claimed','running'\) AND leaseUntil > CURRENT_TIMESTAMP\(3\) AND kind IN/);
          assert.match(sql, /ORDER BY id DESC LIMIT 256/);
          assert.doesNotMatch(sql, /MAX\(IF\(attempt/);
        }
        const value = await query(sql, ...parameters);
        if (/^START TRANSACTION/.test(sql)) locks.length = 0;
        if (/ FOR UPDATE$/.test(sql)) locks.push(/FROM `([a-z0-9_]+)`/i.exec(sql)?.[1]);
        const table = /^INSERT(?:\s+IGNORE)?\s+INTO `([a-z0-9_]+)`/i.exec(sql)?.[1];
        if (runner.isTransactionActive && planned.has(table)) {
          assert.equal(locks[0], db.getMetadata(Job).tableName, "job row first for " + table);
          if (table === db.getMetadata(Reservation).tableName)
            assert(locks.indexOf(options.prefix + "user") > locks.indexOf(db.getMetadata(Op).tableName));
          const errno = planned.get(table);
          planned.delete(table);
          // The statement really executed. A new attempt must see a clean rollback, even for 1205.
          throw Object.assign(new Error("transaction conflict"), { driverError: { errno } });
        }
        return value;
      };
      return runner;
    };
    try {
      await fixture.execute(db, dir, id);
      assert.deepEqual([...planned.keys()], []);
    } finally {
      db.createQueryRunner = create;
    }
    const where = { jobId: id };
    const events = await db.manager.find(Event, { where: { ...where, kind: "operation" }, order: { id: "ASC" } });
    const claims = events.filter(e => e.payload.status === "claimed");
    assert(claims.length > 0);
    for (const { payload } of claims) {
      const transitions = events.filter(e => e.payload.operationId === payload.operationId).map(e => e.payload);
      assert.deepEqual(
        transitions.map(e => e.status),
        ["ready", "claimed", "running", "completed"]
      );
      assert.equal(transitions[2].revision, payload.revision, "one locked claim and start");
    }
    assert(!statements.some(sql => /MAX\(CASE WHEN .*nameHash/.test(sql) && !sql.includes("SUM(")));
    assert(statements.some(sql => /MAX\(CASE WHEN .*nameHash/.test(sql) && sql.includes("SUM(")));
    t.diagnostic(`${claims.length} graph operations, ${statements.length} SQL statements including injected rollbacks`);
    const raw = await db.manager
      .createQueryBuilder(Op, "op")
      .select("op.fence", "fence")
      .addSelect("op.budget", "budget")
      .addSelect("op.createdAt", "created")
      .addSelect("UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))", "seconds")
      .where(where)
      .getRawOne();
    assert.equal(typeof raw.budget, "string");
    assert.equal(typeof raw.fence, "string");
    assert.equal(typeof raw.seconds, "string");
    assert(raw.created instanceof Date);
    assert.equal(posts(id).length, 1);
    assert.equal(fs.readFileSync(path.join(dir, id + ".notices"), "utf8"), "dispatch\n");
    assert.equal(await db.manager.countBy(Execution, where), 1);
    assert.equal(await db.manager.countBy(Event, { ...where, kind: "workspace" }), 1);
    assert.equal(await db.manager.countBy(Manifest, { ...where, installed: true }), 1);
    assert.equal((await fixture.jobRow(db, id)).progress, 1);
    assert.equal(await db.manager.countBy(Reservation, where), 0);
    assert.equal(await db.manager.countBy(Receipt, { ...where, kind: "proof.final" }), 1);
  });

  await t.test("late acknowledgement retains the handle and hold after cancellation but cannot dispatch a poll", async () => {
    const id = await fixture.seed(db, dir);
    const where = { jobId: id };
    await assert.rejects(fixture.execute(db, dir, id, async phase => {
      if (phase === "after-dispatch") await fixture.cancel(db, id);
      if (phase === "handle") assert.fail("cancelled request polled");
    }), /JOB_LEASE_LOST|JOB_CANCELLED/);
    const saved = await db.manager.findOneByOrFail(Checkpoint, where);
    assert.equal(saved.responseId, "job_" + id);
    assert.equal(saved.lifecycle, "pending");
    const post = await db.manager.findOneByOrFail(fixture.AiUsageEntity, where);
    assert.equal(post.generationId, saved.generationId);
    assert(post.responseHash);
    assert.equal((await db.manager.findOneByOrFail(Reservation, where)).responseHash, post.responseHash);
    assert.equal((await fixture.jobRow(db, id)).status, "cancelled");
    assert.equal(await db.manager.countBy(Execution, where), 0);
  });

  await t.test("a lost workspace commit acknowledgement is read back and a stale checkpoint cannot undo it", async () => {
    const id = await fixture.seed(db, dir);
    const job = await fixture.jobRow(db, id);
    let dropped = false;
    const run = await fixture.execute(db, dir, id, async phase => {
      if (phase === "after-swap") {
        dropped = true;
        throw Error("lost commit acknowledgement");
      }
    });
    assert(dropped);
    const head = run.runner.job.state.workspace;
    assert(head.id);
    const { AiJobCoordinator } = require("../../dist/ai/ai-job-coordinator.service");
    const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), { db, assertJob: async () => job });
    const stale = { ...run.runner.job, state: { ...run.runner.job.state } };
    delete stale.state.workspace;
    await coordinator.saveGraph(stale);
    assert.deepEqual((await fixture.jobRow(db, id)).state.workspace, head);
    assert.equal(await db.manager.countBy(Event, { jobId: id, kind: "workspace" }), 1);
  });

  await t.test("a late provider handle stays with its archived generation after a confirmed retry", async () => {
    const id = await fixture.seed(db, dir);
    const where = { jobId: id };
    let archived, replacement;
    // The active key now names the successor's unacknowledged dispatch.
    await assert.rejects(fixture.execute(db, dir, id, async phase => {
      if (phase === "after-dispatch") {
        const row = await db.manager.findOneByOrFail(Checkpoint, where);
        archived = require("node:crypto").createHash("sha256").update(row.requestHash + ":" + row.generationId).digest("hex");
        replacement = randomUUID();
        await db.transaction(async m => {
          await m.update(Job, id, { runToken: randomUUID() });
          await m.update(Checkpoint, { ...where, ownerId: row.ownerId, requestHash: row.requestHash }, { requestHash: archived });
          await m.insert(Checkpoint, { ...row, generationId: replacement });
        });
      }
      if (phase === "handle") assert.fail("the old owner may not poll");
    }), /PROVIDER_ACKNOWLEDGEMENT_UNKNOWN/);
    const saved = await db.manager.findOneByOrFail(Checkpoint, { ...where, requestHash: archived });
    assert.equal(saved.lifecycle, "pending");
    assert.equal(saved.responseId, "job_" + id);
    const current = await db.manager.findOneByOrFail(Checkpoint, { ...where, generationId: replacement });
    assert.equal(current.responseId, "");
    assert.equal(current.lifecycle, "dispatching");
    const post = await db.manager.findOneByOrFail(fixture.AiUsageEntity, where);
    assert.equal(post.generationId, saved.generationId);
    assert(post.responseHash);
    assert.equal((await db.manager.findOneByOrFail(Reservation, where)).responseHash, post.responseHash);
    // The old run token cannot release its model lease. Don't leave it in the shared pool until expiry.
    await fixture.cancel(db, id);
    assert.equal(await db.manager.countBy(Op, { ...where, status: "running" }), 0);
  });

  for (const status of ["cancelled", "completed"]) await t.test("both cancel routes retry provider cleanup for a " + status + " job without a second fence or status change", async () => {
    const { AiJobCoordinator } = require("../../dist/ai/ai-job-coordinator.service");
    const { AiJobLifecycle } = require("../../dist/ai/events/lifecycle");
    const { AiJobActions } = require("../../dist/ai/v2/actions");
    const { AiService } = require("../../dist/ai/ai.service");
    const id = await fixture.seed(db, dir, 1, null);
    const user = { id: 1 };
    if (status === "cancelled") await fixture.cancel(db, id);
    else await db.manager.update(Job, id, { status });
    const before = await fixture.jobRow(db, id);
    const signals = [];
    const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), {
      jobs: db.getRepository(Job),
      lifecycle: new AiJobLifecycle(db),
      requirePrivilege: async () => {},
      assertJobAccess: async () => {},
      assertEvidenceRead: async () => {},
      cancelRun: () => assert.fail("second fence"),
      configuration: { config: async () => ({ llm: {} }) },
      usage: { cancelResponses: async (owner, job) => signals.push([owner, job]) }
    });
    const legacy = Object.assign(Object.create(AiService.prototype), { coordinator });
    const { AiJobReader } = require("../../dist/ai/v2/read");
    const reader = new AiJobReader(db, coordinator);
    await legacy.cancel(user, id);
    const result = await new AiJobActions(db, reader, coordinator).cancel(user, id, before.revision);
    assert.equal(result.status, status);
    assert.deepEqual(signals, [[1, id], [1, id]]);
    assert.deepEqual(await fixture.jobRow(db, id), before);
    assert.equal(await db.manager.countBy(Event, { jobId: id, kind: "cancellation" }), status === "cancelled" ? 1 : 0);
  });

  await t.test("neither a stale job token nor a stale operation fence can cancel an attached physical attempt", async () => {
    const { activeNode } = require("../../dist/ai/graph/context");
    const { AiExecutionService } = require("../../dist/ai/ai-execution.service");
    const id = await fixture.seed(db, dir);
    const job = await fixture.jobRow(db, id);
    const runner = fixture.makeRunner(db, fixture.artifactFiles(dir), job);
    const { operation } = await runner.operations.enqueue(runner.run, runner.plan({ name: "cancel", kind: "judge", parents: [], basis: 1 }));
    const claim = () => runner.operations.claim("judge", randomUUID(), 30000, [operation.id]);
    const first = await claim();
    await runner.operations.start(first.lease);
    const taskId = randomUUID();
    await db.manager.insert(Execution, { taskId, jobId: id, operation: "generate", state: "Running", sampleFiles: [], createdAt: new Date() });
    await fixture.takeover(db, id);
    const second = await claim();
    await runner.operations.start(second.lease);
    const service = Object.assign(Object.create(AiExecutionService.prototype), { connection: db,
      judgeQueueService: { cancel: async () => assert.fail("queue must be unchanged") } });
    for (const lease of [{ ...second.lease, runToken: first.lease.runToken }, { ...first.lease, runToken: second.lease.runToken }])
      await assert.rejects(activeNode.run({ lease, operation }, () => service.cancelExecution(taskId)), /LEASE_LOST/);
    assert.equal((await db.manager.findOneByOrFail(Execution, { taskId })).state, "Running");
    await fixture.cancel(db, id);
  });

  await t.test("completed physical data survives the TTL while retained and is collectible after sealing", async () => {
    const { AiExecutionService } = require("../../dist/ai/ai-execution.service");
    const id = await fixture.seed(db, dir);
    const bytes = new Map();
    const service = Object.assign(Object.create(AiExecutionService.prototype), {
      connection: db,
      fileService: {
        listTemporaryObjects: async () => [...bytes.keys()].map(name => ({ name, lastModified: new Date(0) })),
        removeTemporaryObjects: async keys => keys.forEach(key => bytes.delete(key))
      }
    });
    const where = { jobId: id };
    await fixture.execute(db, dir, id, async phase => {
      if (phase === "before-collection") {
        const row = await db.manager.findOneByOrFail(Execution, where);
        assert(await db.manager.existsBy(Op, { ...where, executionId: row.taskId, status: "running" }));
      }
      if (phase !== "after-collection") return;
      const row = await db.manager.findOneByOrFail(Execution, where);
      const name = "temporary/ai-execution/" + row.taskId + "/1.in";
      bytes.set(name, "17 25");
      await db.manager.update(Execution, row.taskId, { finishedAt: new Date(0) });
      await service.sweep();
      assert.equal(bytes.get(name), "17 25");
      assert.equal((await db.manager.findOneByOrFail(Execution, where)).taskId, row.taskId);
      const superseded = randomUUID(), qualification = randomUUID();
      for (const [taskId, operation] of [[superseded, "generate"], [qualification, "qualify"]]) {
        await db.manager.insert(Execution, { ...row, taskId, operation, finishedAt: new Date(0) });
        bytes.set("temporary/ai-execution/" + taskId + "/request.json", "private");
      }
      await db.manager.update(Job, id, { status: "failed" });
      await service.sweep();
      assert.deepEqual([...bytes.keys()], [name]);
      assert.deepEqual((await db.manager.findBy(Execution, where)).map(r => r.taskId), [row.taskId]);
      await db.manager.update(Job, id, { status: "running" });
    });
    assert.equal(bytes.size, 1);
    await service.sweep();
    assert.equal(bytes.size, 0);
    assert.equal(await db.manager.countBy(Execution, where), 0);
  });

  await t.test("only the backend releases old local job directories after a durable decision", async t => {
    const { AiExecutionService } = require("../../dist/ai/ai-execution.service");
    const id = await fixture.seed(db, dir);
    const original = process.env.HYHOJ_AI_GENERATED_DIR;
    const root = process.env.HYHOJ_AI_GENERATED_DIR = fs.mkdtempSync(path.join(dir, "local-"));
    t.after(() => {
      if (original === undefined) delete process.env.HYHOJ_AI_GENERATED_DIR;
      else process.env.HYHOJ_AI_GENERATED_DIR = original;
    });
    const output = path.join(root, id);
    fs.mkdirSync(output);
    fs.utimesSync(output, new Date(0), new Date(0));
    const released = [];
    const service = Object.assign(Object.create(AiExecutionService.prototype), {
      connection: db, cleanupLocal: async (...target) => released.push(target)
    });
    await db.manager.update(Job, id, {
      status: "failed", state: { graphLinks: { final: { operationId: randomUUID() } } }
    });
    await service.sweepLocalOutputs();
    assert.deepEqual(released, []);
    const first = randomUUID(), final = randomUUID(), fresh = randomUUID();
    for (const operation of [first, final, fresh]) {
      const workspace = path.join(output, operation);
      fs.mkdirSync(workspace);
      if (operation !== fresh) fs.utimesSync(workspace, new Date(0), new Date(0));
    }
    const state = { graphLocal: 1, graphLinks: { final: { operationId: final } } };
    await db.manager.update(Job, id, { status: "running", state });
    await service.sweepLocalOutputs();
    assert.deepEqual(released, []);
    await db.manager.update(Job, id, { status: "failed" });
    await service.sweepLocalOutputs();
    assert.deepEqual(released, [[id, first]]);
    released.length = 0;
    fs.utimesSync(output, new Date(0), new Date(0));
    await db.manager.update(Job, id, { state: { graphLinks: { "qualified.std": { operationId: randomUUID() } } } });
    await service.sweepLocalOutputs();
    assert.deepEqual(released, [[id]]);
    released.length = 0;
    await db.manager.update(Job, id, { state: { graphRetired: true } });
    await service.sweepLocalOutputs();
    assert.deepEqual(released, [[id]]);
  });

  await t.test("locked replay and retry revalidate prepared program bytes without reading storage", async () => {
    const { prepareGraphSources } = require("../../dist/ai/graph/state");
    const id = await fixture.seed(db, dir);
    await fixture.execute(db, dir, id);
    const files = fixture.artifactFiles(dir);
    const job = await fixture.jobRow(db, id);
    const attach = await prepareGraphSources(job, db, files);
    files.readObject = async () => assert.fail("storage access inside transaction");
    await db.transaction(async manager => {
      const current = await manager.findOneByOrFail(Job, { id });
      await attach(manager, current);
      assert.equal(current.state.stdCode, "int main(){}");
      current.state.graphLinks["src.std"].ref.digest = "a".repeat(64);
      await assert.rejects(attach(manager, current), /STALE_REVISION/);
    });
  });

  async function exercise(point, cancel) {
    const id = await fixture.seed(db, dir);
    const original = await fixture.jobRow(db, id);
    const where = { jobId: id };
    let dead;
    const object = point.startsWith("object");
    if (object) {
      let fired = false;
      await assert.rejects(
        fixture.execute(db, dir, id, async phase => {
          if (phase === point && !fired) {
            fired = true;
            throw Error("object store unavailable");
          }
        }),
        /object store unavailable/
      );
      assert(fired);
    } else dead = await interrupt(options, point, id);
    // Close every connection and reopen from durable storage. Never stop a shared database server.
    await db.destroy();
    db = await fixture.open(options);
    const prior = await db.manager.findBy(Execution, where);
    fs.rmSync(path.join(dir, id), { recursive: true, force: true });
    assert(prior.length <= 1);
    const saved = await fixture.jobRow(db, id);
    if (point === "recorded") {
      const post = await db.manager.findOneByOrFail(fixture.AiUsageEntity, { ...where, operation: "generate" });
      const hold = await db.manager.findOneByOrFail(Reservation, where);
      const checkpoint = await db.manager.findOneByOrFail(Checkpoint, where);
      assert(hold.settledAt && hold.responseHash);
      assert.equal(hold.responseHash, post.responseHash);
      assert.equal(checkpoint.generationId, post.generationId);
      assert.equal(checkpoint.responseId, "job_" + id);
    }
    const before = posts(id);
    assert(before.length <= 1);
    if (cancel) await fixture.cancel(db, id);
    else await fixture.takeover(db, id);
    const runner = fixture.makeRunner(db, fixture.artifactFiles(dir), original);
    if (dead) {
      await assert.rejects(runner.operations.renew(dead, 30000), /LEASE_LOST/);
      await assert.rejects(runner.operations.complete(dead), /LEASE_LOST/);
      await assert.rejects(
        db.transaction(m => runner.operations.publish(m, dead, async () => assert.fail("stale publish"))),
        /LEASE_LOST/
      );
    }
    const restart = () => fixture.execute(db, dir, id);
    const unknown = ["after-dispatch", "dispatch-committed"].includes(point);
    if (cancel) {
      await assert.rejects(restart(), /LEASE_LOST/);
      assert.equal((await fixture.jobRow(db, id)).status, "cancelled");
      assert.deepEqual(posts(id), before);
      assert((await db.manager.findBy(Op, where)).every(r => ["cancelled", "completed"].includes(r.status)));
    } else if (unknown) {
      await assert.rejects(restart(), /PROVIDER_ACKNOWLEDGEMENT_UNKNOWN/);
      await assert.rejects(restart(), /PROVIDER_ACKNOWLEDGEMENT_UNKNOWN/);
      assert.deepEqual(posts(id), before);
      assert.equal(await db.manager.countBy(Reservation, where), 1);
      assert.equal((await db.manager.findOneByOrFail(Checkpoint, where)).lifecycle, "dispatching");
    } else {
      await restart();
      const graph = await restart();
      const loaded = await fixture.jobRow(db, id);
      assert.equal(loaded.state.stdCode, undefined);
      await hydrateGraph(loaded, db, fixture.artifactFiles(dir));
      assert.equal(loaded.state.stdCode, "int main(){}");
      assert.equal(
        (await graph.runner.workspace.snapshot(graph.runner.run, "verifier")).digest,
        loaded.state.workspace.digest
      );
      assert.equal(await db.manager.countBy(Event, { ...where, kind: "workspace" }), 1);
      assert.equal(await db.manager.countBy(Reservation, where), 0);
      assert.equal(posts(id).length, 1);
      assert.equal((await db.manager.findOneByOrFail(Checkpoint, where)).generationId, posts(id)[0]);
      if (saved.state.graphSealed) assert.deepEqual(loaded.state.graphSealed, saved.state.graphSealed);
      const proof = readProof(await db.manager.findOneByOrFail(Receipt, { ...where, kind: "proof.final" }));
      assert.equal(proof.attemptId, (await db.manager.findOneByOrFail(Execution, where)).taskId);
      assert.equal((await db.manager.findOneByOrFail(Manifest, { ...where, installed: true })).invalidate, false);
    }
    const committed = Number((!cancel && !unknown) || point === "after-publish");
    assert.equal((await fixture.jobRow(db, id)).progress, committed);
    assert.equal(await db.manager.countBy(Manifest, { ...where, installed: true }), committed);
    const finals = await db.manager.findBy(Execution, where);
    assert(finals.length <= 1);
    if (prior.length) {
      assert.equal(finals[0].taskId, prior[0].taskId);
      if (prior[0].result) assert.deepEqual(finals[0].result, prior[0].result);
    }
    assert(posts(id).length <= 1);
  }
  for (const point of [...points, "object-read", "object-write"]) {
    for (const cancel of [false, true]) {
      await t.test(point + (cancel ? " then cancel" : " then takeover"), () => exercise(point, cancel));
    }
  }
  await t.test(
    "two coordinators saturate separate pools, reclaim a killed worker and preserve problem exclusion",
    async () => {
      const other = await fixture.open(options);
      try {
        const files = fixture.artifactFiles(dir);
        const runs = [];
        for (let owner = 1; owner <= 3; owner++) {
          const id = await fixture.seed(db, dir, owner, 7);
          const job = await fixture.jobRow(db, id);
          const a = fixture.makeRunner(db, files, job);
          runs.push(a);
          for (const kind of ["model", "judge", "seal"])
            for (let i = 0; i < (kind === "seal" ? 1 : 10); i++)
              await a.operations.enqueue(a.run, a.plan({ name: kind + "." + i, kind, parents: [], basis: i }));
        }
        const a = runs[0].operations,
          b = fixture.makeRunner(other, files, runs[1].job).operations;
        const workers = [randomUUID(), randomUUID()];
        const bid = (i, pool, ids) => [a, b][i % 2].claim(pool, workers[i % 2], 30000, ids);
        const claims = [];
        for (const [pool, size, max] of [
          ["model", 16, 8],
          ["judge", 8, 4],
          ["local", 1, 1]
        ]) {
          const owners = new Map();
          for (let i = 0; i < size; i += 2) {
            const batch = [() => bid(i, pool), () => bid(i + 1, pool)].slice(0, Math.min(size - i, 2));
            const pair = [];
            if (database === "MariaDB") pair.push(...(await Promise.all(batch.map(work => work()))));
            else for (const work of batch) pair.push(await work());
            for (const claim of pair) {
              assert(claim);
              const owner = claim.lease.ownerId;
              owners.set(owner, (owners.get(owner) || 0) + 1);
              assert(owners.get(owner) <= max);
              claims.push(claim);
            }
          }
          assert.equal(await bid(1, pool), null);
          if (pool !== "local") assert.equal(owners.size, 3);
        }
        assert.equal(new Set(claims.map(c => c.operation.id)).size, claims.length);
        const old = claims.at(-1).lease;
        await a.start(old);
        await db.manager.update(Op, old.operationId, { leaseUntil: new Date(0) });
        const next = await bid(1, "local", [old.operationId]);
        assert.equal(next.recovery, true);
        assert(BigInt(next.lease.fence) > BigInt(old.fence));
        await assert.rejects(a.complete(old), /LEASE_LOST/);
        await b.start(next.lease);
        await b.complete(next.lease);
        assert.equal((await db.manager.findOneByOrFail(Op, { id: old.operationId })).attempt, 2);
      } finally {
        await other.destroy();
      }
    }
  );
  await t.test("a remote stop needs the exact cancelled assignment, including the connection and fence", async () => {
    const queue = Object.assign(Object.create(JudgeQueueService.prototype), { connection: db });
    for (const acknowledge of [true, false]) {
      const id = await fixture.seed(db, dir),
        taskId = randomUUID(),
        now = new Date();
      const job = await fixture.jobRow(db, id);
      const lease = { taskId, fence: 4, leaseOwner: randomUUID() };
      await db.manager.insert(Execution, {
        taskId,
        jobId: id,
        operation: "generate",
        state: "Running",
        sampleFiles: [],
        createdAt: now
      });
      await db.manager.insert(fixture.JudgeJobEntity, {
        ...lease,
        type: "AiExecution",
        priority: 0,
        state: "Leased",
        createdAt: now,
        availableAt: now,
        leaseUntil: new Date(+now + (acknowledge ? 30000 : -1000)),
        unfinishedLeases: 0,
        preparationFailures: 0
      });
      await db.manager.insert(fixture.JudgeJobAttemptEntity, { ...lease, startedAt: now });
      await fixture.cancel(db, id);
      const status = await fixture.jobRow(db, id);
      await db.transaction(m => scheduleStop(m, job, "running", status, now));
      await db.manager.update(
        fixture.JudgeJobEntity,
        { taskId },
        { state: "Canceled", leaseOwner: null, leaseUntil: null }
      );
      await db.manager.update(fixture.JudgeJobAttemptEntity, lease, { outcome: "Canceled", endedAt: now });
      await db.manager.update(Execution, { taskId }, { state: "Canceled" });
      assert.equal(await queue.acknowledgeStopped(taskId, 3, lease.leaseOwner), false);
      assert.equal(await queue.acknowledgeStopped(taskId, 4, randomUUID()), false);
      if (acknowledge) assert.equal(await queue.acknowledgeStopped(taskId, 4, lease.leaseOwner), true);
      const statusRow = () => db.manager.findOneByOrFail(StopRow, { jobId: id, kind: "stop" });
      const stop = new AiStopWorker(db, { discard: async () => {} }, { jobTotals: async () => new Map() });
      await stop.finish(await statusRow(), new Date(), async () => {}, false);
      const result = (await statusRow()).payload.result;
      assert.equal(result.remote, acknowledge ? "acknowledged" : "expired");
      assert.equal(result.facts.includes("remote-acknowledged"), acknowledge);
    }
  });
});
