const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { AiJobReader, optionsFor } = require("../../dist/ai/v2/read");
const { AiJobViewService } = require("../../dist/ai/ai-job-view.service");
const { AiJobActions, previewFor } = require("../../dist/ai/v2/actions");
const { AiJobStreams, frames, cursorFor } = require("../../dist/ai/events/streams");
const { AiJobsController } = require("../../dist/ai/v2/jobs.controller");
const { progressDue, phaseOf } = require("../../dist/ai/events/phase");
const { providerState } = require("../../dist/ai/events/stopping");
const { collectible } = require("../../dist/ai/artifact/references");
const { requestContext } = require("../../dist/common/request-context");
const { AiError } = require("../../dist/ai/ai.types");
const { jobEvent } = require("../../dist/ai/v2/contracts");
const views = require("../../dist/ai/v2/views");
const id = randomUUID(),
  ownerId = 7,
  user = { id: ownerId };
const head = { id, ownerId, problemId: 34, status: "running", action: "testdata", revision: 13, attempt: 2 };
const now = new Date().toISOString();
const base = { id, version: 1, revision: head.revision };
const snapshot = views.statusView.parse({
  ...base,
  unchanged: false,
  problemId: 34,
  attempt: 2,
  action: "testdata",
  goal: "data",
  engine: "graph",
  status: "running",
  phase: "qualify",
  obligation: "final",
  blocker: null,
  milestones: [],
  publication: { state: "none", activated: 0 },
  counters: { planned: 24, generated: 8, qualified: null, models: 0, judges: 1 },
  budget: {
    generations: 2,
    polls: 1,
    inputTokens: 200,
    outputTokens: 10,
    unreported: 0,
    heldTokens: 0,
    outstanding: 0,
    maxTurns: 24,
    maxWallMs: 2700000
  },
  cancellation: null,
  canCancel: true,
  resume: [],
  paused: false,
  cursor: "9007199254740995",
  createdAt: now,
  updatedAt: now
});
const event = (n, payload) =>
  jobEvent.parse({
    jobId: id,
    id: String(9007199254740992n + BigInt(n)),
    createdAt: now,
    payload: { version: 1, revision: 10 + n, attempt: 2, ...payload }
  });
const progress = count => ({ kind: "progress", obligation: "final", count, total: 24 });
const rows = [event(1, progress(6)), event(2, progress(8)), event(3, { kind: "phase", phase: "qualify" })];

test("the registered v2 routes describe their request, conditional response and stream in OpenAPI", async () => {
  const { Module } = require("@nestjs/common"),
    { NestFactory } = require("@nestjs/core"),
    { SwaggerModule, DocumentBuilder } = require("@nestjs/swagger");
  class Fixture {}
  const { AiStartController } = require("../../dist/ai/agent/start.controller");
  const { AiController } = require("../../dist/ai/ai.controller");
  const { PATH_METADATA, METHOD_METADATA } = require("@nestjs/common/constants");
  const { RequestMethod } = require("@nestjs/common");
  const routes = [AiController, AiStartController].flatMap(controller =>
    Object.getOwnPropertyNames(controller.prototype)
      .filter(name => Reflect.getMetadata(METHOD_METADATA, controller.prototype[name]) === RequestMethod.POST)
      .map(
        name =>
          Reflect.getMetadata(PATH_METADATA, controller) +
          "/" +
          Reflect.getMetadata(PATH_METADATA, controller.prototype[name])
      )
  );
  for (const path of ["ai/v2/estimate", "ai/v2/jobs"]) assert.equal(routes.filter(route => route === path).length, 1);
  const { SolutionAdmission } = require("../../dist/ai/agent/admission");
  const { AiService } = require("../../dist/ai/ai.service");
  const admission = require("../../dist/ai/agent/admission-schema");
  const authoring = require("../../dist/ai/ai-import-goals");
  Module({
    controllers: [AiJobsController, AiStartController],
    providers: [AiJobReader, AiJobActions, AiJobStreams, SolutionAdmission, AiService].map(provide => ({
      provide,
      useValue: {}
    }))
  })(Fixture);
  const app = await NestFactory.create(Fixture, { abortOnError: false });
  try {
    app.setGlobalPrefix("api");
    const { paths, components } = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle("Jobs").build());
    const root = "/api/ai/v2/jobs/{id}";
    const goals = ["complete", "data", "import", "metadata", "solve", "translate", "tutorial", "verify"];
    const component = ref => components.schemas[ref.split("/").pop()];
    for (const route of ["jobs", "estimate"]) {
      const post = paths["/api/ai/v2/" + route].post;
      const body = component(post.requestBody.content["application/json"].schema.$ref);
      assert.equal(body.discriminator.propertyName, "goal");
      const { mapping } = body.discriminator;
      assert.deepEqual(Object.keys(mapping).sort(), goals);
      assert.deepEqual(body.oneOf.map(item => item.$ref).sort(), Object.values(mapping).sort());
      const contracts =
        route === "jobs"
          ? { ...admission.solutionStarts, ...authoring.authoringStarts }
          : { ...admission.solutionEstimates, ...authoring.authoringEstimates };
      for (const goal of goals) {
        const schema = component(mapping[goal]);
        assert.deepEqual(schema, contracts[goal].spec);
        assert.deepEqual(schema.properties.goal.enum, [goal]);
        assert(schema.required.includes("goal"));
        assert.equal(schema.required.includes("optIn"), route === "jobs" && ["solve", "data", "verify"].includes(goal));
        if (schema.properties.optIn) {
          assert.equal(schema.properties.optIn.type, "boolean");
          assert.equal(schema.properties.optIn.enum, undefined, "the client emits boolean enums as strings");
        }
        for (const field of ["scopeDigest", "clientOperationId"])
          assert.equal(schema.required.includes(field), route === "jobs");
        if (route === "jobs") assert(schema.required.includes("expectedOwnerId"));
      }
      for (const status of [400, 403, 404, 409, 429])
        assert.equal(
          post.responses[status].content["application/json"].schema.$ref,
          "#/components/schemas/AiStartErrorV2Dto"
        );
      const created = component(post.responses[201].content["application/json"].schema.$ref);
      if (route === "estimate") {
        assert.equal(created.oneOf.length, 2);
        assert.deepEqual(created.oneOf.flatMap(ref => component(ref.$ref).properties.goal.enum).sort(), goals);
      } else assert.deepEqual(created, admission.admittedView.spec);
    }
    assert.ok(paths[root + "/solution"].get.responses[200].content["application/octet-stream"]);
    for (const path of ["", "/artifacts", "/verification", "/retry", "/events"])
      assert.ok(paths[root + path]?.get, path);
    for (const path of ["/cancel", "/retry"])
      assert.ok(paths[root + path].post.requestBody.content["application/json"]);
    assert.equal(paths[root].get.responses[200].content["application/json"].schema.oneOf.length, 2);
    assert.ok(paths[root + "/events"].get.responses[200].content["text/event-stream"]);
    for (const [name, schema] of [
      ["AiJobStatusV2Dto", views.statusView],
      ["AiRetryV2Dto", views.retryRequest],
      ["AiArtifactsV2Dto", views.artifactView],
      ["AiVerificationV2Dto", views.verificationView]
    ])
      assert.deepEqual(components.schemas[name], schema.spec);
  } finally {
    await app.close();
  }
});

test("authoring uses the shared start route without pilot consent or access to solution inputs", async () => {
  const { AiStartController } = require("../../dist/ai/agent/start.controller");
  const scopeDigest = "a".repeat(64);
  const expectedRevision = "9." + "b".repeat(64);
  const service = {
    estimateAuthoring: async (_, input) => ({ scopeDigest, expectedRevision, action: input.action }),
    start: async (_, input) => {
      assert(!("optIn" in input || "clientOperationId" in input || "goal" in input));
      assert.equal(input.expectedRevision, expectedRevision);
      return { job: { id: input.operationId, revision: 3 } };
    }
  };
  const controller = new AiStartController(null, service);
  for (const [goal, action] of Object.entries({
    metadata: "metadata",
    complete: "all",
    translate: "translate",
    tutorial: "tutorial"
  })) {
    const request = { goal, expectedOwnerId: user.id, problemId: 10 };
    const preview = await controller.estimate(user, request);
    assert.deepEqual(preview, { goal, scopeDigest, expectedRevision, action });
    const clientOperationId = randomUUID();
    const start = { ...request, clientOperationId, expectedRevision, scopeDigest };
    const receipt = { version: 1, id: clientOperationId, revision: 3 };
    assert.deepEqual(await controller.start(user, start), receipt);
    const { clientOperationId: operationId, ...rest } = start;
    assert.deepEqual(await controller.start(user, { ...rest, operationId }), receipt);
    for (const extra of [{ optIn: true }, { source: "private" }, { materialHandle: "foreign" }, { automatic: true }])
      await assert.rejects(controller.start(user, { ...start, ...extra }), e => e.getStatus() === 400);
  }
  for (const body of [
    null,
    [],
    { goal: "constructor" },
    { goal: "metadata", metadataSteps: ["tags", "tags"] },
    { goal: "complete", candidateSubmissionIds: [1, 1] },
    { goal: "tutorial", problemId: null }
  ])
    await assert.rejects(controller.estimate(user, body), e => e.getResponse().error === "INVALID_AI_CONTRACT");
});

test("unchanged owner detail, with both HTTP contracts, only selects scope and revision and repeats current access checks", async () => {
  let allowed = true,
    selects = 0,
    checks = 0;
  const query = {
    where() {
      return this;
    },
    andWhere() {
      return this;
    },
    async getExists() {
      return true;
    }
  };
  const db = {
    createQueryBuilder: () => query,
    getRepository: () => ({
      async findOne({ where, select }) {
        selects++;
        assert.deepEqual(select.slice().sort(), Object.keys(head).sort());
        return where.ownerId === ownerId && where.id === id ? head : null;
      },
      findOneBy() {
        assert.fail("loaded source state");
      }
    })
  };
  const coordinator = {
    requirePrivilege: async () => {},
    assertEvidenceRead: async () => {},
    canReadEvidence: async () => true,
    assertJobAccess: async () => {
      checks++;
      if (!allowed) throw new AiError("PERMISSION_DENIED");
    }
  };
  const reader = new AiJobReader(db, coordinator),
    legacy = new AiJobViewService(db, coordinator);
  const current = () => reader.read(user, id, 13),
    prior = () => legacy.detail(user, { id, ifRevision: 13 });
  assert.deepEqual(await current(), { ...base, unchanged: true });
  assert.deepEqual(await prior(), { id, revision: 13, unchanged: true });
  await assert.rejects(reader.read({ id: 4, isAdmin: true }, id, 13), /NO_SUCH_JOB/);
  allowed = false;
  for (const call of [current, prior]) await assert.rejects(call(), /PERMISSION_DENIED/);
  assert.equal(checks, 4);
  assert.equal(selects, 5);
});

class Output extends EventEmitter {
  headers = {};
  data = "";
  status(value) {
    this.code = value;
    return this;
  }
  set(headers) {
    Object.assign(this.headers, headers);
    return this;
  }
  flushHeaders() {
    this.flushed = true;
  }
  write(block) {
    this.data += block;
    this.emit("block");
    return false;
  }
  end() {
    this.writableEnded = true;
  }
}
function streamFixture({
  allowed = () => true,
  check = () => {},
  retained = true,
  owner = ownerId,
  slots = new Set(),
  snapshotWork = async () => snapshot
} = {}) {
  let sessions = 0,
    after = 0;
  const connections = { opened: 0, closed: 0 };
  const client = {
    disconnect() {
      connections.closed++;
    },
    async eval(script, keys, key, token, limit, ttl, action) {
      assert.match(script, /ZREMRANGEBYSCORE/);
      assert.equal(ttl, 30000);
      assert.equal(key, "ai:v2:streams:" + ownerId);
      if (action === "open" && slots.size >= limit) return 0;
      slots.add(token);
      return 1;
    },
    async zrem(key, token) {
      slots.delete(token);
    }
  };
  const streams = new AiJobStreams(
    {
      async head(user, jobId) {
        check(requestContext.getStore());
        if (user.id !== owner || jobId !== id) throw new AiError("NO_SUCH_JOB");
        return head;
      },
      log: {
        retained: async () => retained,
        after: async () => {
          after++;
          return rows;
        }
      },
      snapshot: snapshotWork
    },
    {
      async accessSessionById(person, session) {
        assert.equal(person, ownerId);
        assert.equal(session, 5);
        sessions++;
        return allowed(sessions) ? user : null;
      }
    },
    {
      getClient: () => {
        connections.opened++;
        return client;
      }
    }
  );
  const output = new Output();
  return {
    output,
    streams,
    connections,
    slots,
    open: () => streams.open(ownerId, 5, id, "9007199254740992", output),
    after: () => after
  };
}

test("resuming preserves decimal ids and the final counter before every milestone, resets missing cursors and disables proxy buffering", async () => {
  assert.equal(cursorFor("0", snapshot.cursor), snapshot.cursor);
  for (const bad of ["-1", "7.0", " 1", "00", ["1"], "9223372036854775808"])
    assert.throws(() => cursorFor(bad), /INVALID_JOB_CURSOR/);
  const contexts = new Set();
  const f = streamFixture({ check: context => contexts.add(context) });
  await requestContext.run({ stale: true }, f.open);
  assert.equal(contexts.size, 2);
  assert.equal(f.output.code, 200);
  assert.equal(f.output.headers["X-Accel-Buffering"], "no");
  assert.match(f.output.headers["Cache-Control"], /no-store/);
  assert.match(f.output.headers["Content-Type"], /text\/event-stream/);
  assert.equal(
    f.output.data,
    "retry: 3000\n\n" +
      frames(rows.slice(1)) +
      `id: ${snapshot.cursor}\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`
  );
  assert.equal(f.slots.size, 0);
  const g = streamFixture({ retained: false });
  await g.open();
  assert.equal(g.after(), 0);
  assert.match(g.output.data, /event: reset/);
  assert.ok(g.output.data.includes(JSON.stringify(snapshot)));
});

test("a wrong owner, a revoked session or a scope revoked during hydration emits zero bytes and releases the stream", async () => {
  let count = 0;
  for (const options of [
    { owner: 2 },
    { allowed: n => n === 1 },
    {
      check() {
        if (++count > 1) throw new AiError("PERMISSION_DENIED");
      }
    }
  ]) {
    const f = streamFixture(options);
    await assert.rejects(f.open(), /NO_SUCH_JOB|PERMISSION_DENIED/);
    assert.equal(f.output.flushed, undefined);
    assert.equal(f.output.data, "");
    assert.equal(f.slots.size, 0);
  }
});

test("the stream closes without a further event when access is withdrawn after the first frame", async () => {
  const f = streamFixture({ allowed: n => n < 3 });
  let writes = 0;
  f.output.write = () => {
    writes++;
    return true;
  };
  await f.open();
  assert.equal(writes, 1);
  assert.equal(f.output.writableEnded, true);
  assert.equal(f.slots.size, 0);
});

test("a stream service shares a single Redis connection until shutdown", async () => {
  const f = streamFixture();
  assert.deepEqual(f.connections, { opened: 1, closed: 0 });
  await f.open();
  f.streams.onModuleDestroy();
  assert.deepEqual(f.connections, { opened: 1, closed: 1 });
  assert.equal(f.streams.active.size, 0);
});

test("stream slots are shared across backend instances and bounded inside one process", async () => {
  const slots = new Set(),
    gate = Promise.withResolvers(),
    full = Promise.withResolvers();
  let started = 0;
  const snapshotWork = async () => {
    if (++started === 4) full.resolve();
    await gate.promise;
    return snapshot;
  };
  const clients = Array.from({ length: 5 }, () => streamFixture({ slots, snapshotWork }));
  const open = clients.slice(0, 4).map(c => c.open());
  try {
    await full.promise;
    await assert.rejects(clients[4].open(), /STREAM_LIMIT/);
    assert.equal(slots.size, 4);
  } finally {
    gate.resolve();
    await Promise.all(open);
  }
  assert.equal(slots.size, 0);
  const p = streamFixture();
  for (let i = 0; i < 64; i++) p.streams.active.add(new AbortController());
  await assert.rejects(p.open(), /STREAM_LIMIT/);
});

test("the parser refuses private fields, and no unexpected handler messages or stream payloads cross the boundary", async () => {
  for (const extra of [
    { prompt: "private" },
    { url: "private" },
    { raw: "private" },
    { diagnostic: "private" },
    { filename: "private" }
  ]) {
    assert.throws(() => views.statusView.parse({ ...snapshot, ...extra }));
    assert.throws(() => event(1, { ...progress(1), ...extra }));
  }
  const controller = new AiJobsController(
    {
      read() {
        throw new AiError("PRIVATE_MARKER", "private body");
      }
    },
    {}
  );
  await assert.rejects(
    controller.status(user, id),
    e =>
      e.getStatus() === 400 &&
      !JSON.stringify(e.getResponse()).includes("private") &&
      e.getResponse().error === "UNCLASSIFIED_ERROR"
  );
  await assert.rejects(
    controller.cancel(user, id, { expectedRevision: 1, prompt: "private" }),
    e => e.getResponse().error === "INVALID_AI_CONTRACT"
  );
  assert.throws(() => views.retryChoice.parse({ mode: "repair", role: "../solution" }));
});

test("no transient counter can suppress a measured final sample or change a phase", () => {
  const previous = { at: 1000, change: progress(2) };
  assert.equal(progressDue(previous, progress(2), 5000), false);
  assert.equal(progressDue(previous, progress(3), 1100), false);
  assert.equal(progressDue(previous, progress(3), 2000), true);
  assert.equal(progressDue(previous, progress(24), 1050), true);
  assert.equal(phaseOf("running", "testdata.queued").blocker, "judge");
  for (const [name, obligation, phase] of [
    ["generate", "final", "qualify"],
    ["std", "solution", "develop"],
    ["candidate-preflight", "qualification", "qualify"],
    ["oracle", "oracle", "develop"],
    ["differential", "differential", "verify"],
    ["upload", "seal", "qualify"]
  ])
    assert.deepEqual(phaseOf("running", "testdata." + name), { kind: "phase", phase, obligation });
  assert.equal(phaseOf("running", "testdata.repair").phase, "repair");
  assert.equal(phaseOf("failed", "testdata.std", "PROVIDER_ACKNOWLEDGEMENT_UNKNOWN").blocker, "uncertain");
  assert.equal(providerState([{ lifecycle: "dispatching", cancellation: "unsupported" }], 1), "unknown");
  assert.equal(providerState([{ lifecycle: "terminal", cancellation: "confirmed" }], 0), "confirmed");
});

test("expiry follows every parent, session, output, evidence and upstream reference, then collects unreachable cycles", () => {
  const parent = randomUUID(),
    subject = randomUUID(),
    evidence = randomUUID(),
    op = randomUUID(),
    child = randomUUID(),
    session = randomUUID(),
    receipt = randomUUID();
  const recent = new Date(Date.now() + 60000),
    expired = new Date(0);
  const art = (id, parents = []) => ({
    id,
    expiresAt: expired,
    parentIds: { version: 1, refs: parents.map(id => ({ id, revision: 1, digest: "c".repeat(64) })) }
  });
  const records = {
    artifacts: [art(parent), { ...art(subject, [parent]), operationId: op }, art(evidence)],
    operations: [{ id: op, sessionId: session, outputArtifactId: subject }, { id: child }],
    dependencies: [{ operationId: child, upstreamId: op, artifactId: evidence }],
    sessions: [{ id: session, status: "closed", expiresAt: expired, contextArtifactId: evidence }],
    proofs: [{ id: receipt, operationId: child, subject, evidenceArtifactId: evidence, expiresAt: recent }]
  };
  const gc = (roots = []) => collectible(records, new Date(), { artifacts: true, operations: true }, roots);
  for (const list of Object.values(gc())) assert.equal(list.length, 0);
  records.proofs[0].expiresAt = expired;
  assert.equal(gc([child]).artifacts.length, 0);
  assert.equal(gc([subject]).artifacts.length, 0);
  assert.equal(gc([evidence]).artifacts.length, 2);
  assert.equal(gc().operations.length, 2);
  assert.equal(gc().artifacts.length, 3);
  records.sessions[0].status = "active";
  assert.deepEqual(
    gc().artifacts.map(a => a.id),
    [parent, subject]
  );
});

test("retry confirmations cover scope, revision, retained work, held spend, ambiguity and the current plan", () => {
  const job = { ...head, status: "failed", error: "FAILED" };
  const choice = { mode: "continue" };
  const plan = {
    basis: "one",
    preview: {
      reuses: [{ step: "testdata.make" }],
      repeats: [{ step: "testdata.std" }],
      newGenerations: { ordinary: { min: 1, max: 2 }, maximum: 3 }
    }
  };
  const preview = (basis, held = 9) =>
    previewFor(
      job,
      choice,
      { ...plan, basis },
      [{ lifecycle: "pending" }, { lifecycle: "dispatching", requestHash: "one" }],
      ["one"],
      held
    );
  plan.preview.attemptSeconds=65;
  const first = preview("one");
  assert.equal(first.attemptSeconds,65);
  plan.preview.attemptSeconds=60;
  assert.notEqual(preview("one").previewDigest,first.previewDigest);
  plan.preview.attemptSeconds=65;
  assert.deepEqual(first.keep, ["generator"]);
  assert.deepEqual(first.repeat, ["solution"]);
  assert.deepEqual(first.paid, { minimum: 0, ordinary: 2, maximum: 3, resumable: 1, uncertain: 1, heldTokens: 9 });
  assert.notEqual(preview("two").previewDigest, first.previewDigest);
  assert.notEqual(preview("one", 3).previewDigest, first.previewDigest);
  assert.deepEqual(optionsFor({ ...job, error: "AI_ALLOCATION_REVIEW_REQUIRED" }, {}), []);
  job.revision++;
  assert.notEqual(preview("one").previewDigest, first.previewDigest);
});

test("replacement scoring binds the proposed policy even if the job revision is unchanged", async () => {
  const { aiContractDigest: digest } = require("@libreoj/judge-protocol");
  const review = proposed => ({ current: {}, currentDigest: digest({}), proposed, proposedDigest: digest(proposed) });
  const job = { ...head, status: "failed", state: { scoringReview: review({ points: [50, 50] }) } };
  const choice = { mode: "replace-scoring" };
  const plan = { basis: "same", preview: { reuses: [], repeats: [], newGenerations: { ordinary: { min: 1, max: 2 }, maximum: 3 } } };
  const preview = () => previewFor(job, choice, plan, [], [], 0);
  const first = preview();
  assert.equal(first.proposedDigest, job.state.scoringReview.proposedDigest);
  job.state.scoringReview = review({ points: [30, 70] });
  const actions = new AiJobActions({}, { head: async () => job, job: async () => job }, {
    requeue: async (u, j, confirm) => { await confirm(j, null, null, u); assert.fail("queued stale proposal"); },
    recordAiAudit: async () => assert.fail("approved stale proposal")
  });
  actions.plan = async () => ({ preview: preview() });
  actions.replay = async () => null;
  await assert.rejects(actions.retry(user, id, { ...choice, previewDigest: first.previewDigest,
    expectedRevision: job.revision }), /RETRY_PREVIEW_CHANGED/);
  job.state.scoringReview.proposed.points.reverse();
  assert.throws(preview, /RETRY_PREVIEW_CHANGED/);
});

test("only the matching preview can queue once and a lost response replays its original receipt", async () => {
  const job = { ...head, status: "failed" },
    request = { mode: "continue", expectedRevision: 13, previewDigest: "a".repeat(64) };
  let writes = 0,
    receipt = null;
  const query = {
    where() {
      return this;
    },
    andWhere() {
      return this;
    },
    getOne: async () => receipt
  };
  const actions = new AiJobActions(
    { createQueryBuilder: () => query },
    { head: async () => job, job: async () => job },
    {
      requeue: async (u, j, plan, _statuses, req) => {
        await plan(j, null, null, u);
        job.revision++;
        writes++;
        receipt = { payload: { ...req, revision: job.revision } };
      },
      recordAiAudit: async () => {},
      wake() {}
    }
  );
  actions.plan = async () => ({ state: {}, preview: { previewDigest: request.previewDigest } });
  await assert.rejects(actions.retry(user, id, { ...request, previewDigest: "b".repeat(64) }), /RETRY_PREVIEW_CHANGED/);
  assert.equal(writes, 0);
  const result = await actions.retry(user, id, request);
  assert.deepEqual(await actions.retry(user, id, request), result);
  assert.equal(writes, 1);
  await assert.rejects(actions.retry(user, id, { ...request, mode: "regenerate" }), /STALE_REVISION/);
});

test("an idle stream sends a comment heartbeat only after another session and permission check", async t => {
  let elapsed = 0,
    checked = 0;
  t.mock.method(performance, "now", () => elapsed);
  const f = streamFixture({ check: () => checked++, allowed: n => n <= 4 });
  const blocks = [];
  f.output.write = block => {
    blocks.push(block);
    queueMicrotask(() => {
      elapsed += 12500;
    });
    return blocks.length < 2;
  };
  await f.open();
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1], ": heartbeat\n\n");
  assert.equal(checked, 4);
  assert.equal(f.slots.size, 0);
});

test("file inventory exposes authorized refs, checks protected source availability and never serializes private object identifiers", async () => {
  const make = (role, visibility) => ({
    id: randomUUID(),
    jobId: id,
    ownerId,
    role,
    visibility,
    objectUuid: randomUUID(),
    nameHash: "a".repeat(64),
    revision: 1,
    digest: require("node:crypto").createHash("sha256").update(randomUUID()).digest("hex"),
    size: "24",
    origin: "model",
    parentIds: { version: 1, refs: [] },
    expiresAt: null
  });
  const readable = make("solution", "author"),
    hidden = make("generator", "holdout"),
    shadow = make("input", "shadow"),
    missing = make("oracle", "holdout");
  const handle = ({ id, revision, digest }) => ({ id, revision, digest });
  const job = {
    ...head,
    input: { engine: "graph" },
    state: { graphLinks: { "src.make": { ref: handle(hidden) }, "src.quality-oracle": { ref: handle(missing) } } }
  };
  let checks = 0;
  const reader = new AiJobReader({ manager: { find: async () => [readable, hidden, shadow] } });
  reader.head = async () => {
    checks++;
    return head;
  };
  reader.job = async () => job;
  const result = await reader.artifacts(user, id);
  assert.equal(checks, 2);
  assert.deepEqual(
    result.artifacts.map(r => [r.role, r.ref, r.availability]),
    [
      ["solution", handle(readable), "retained"],
      ["generator", null, "retained"],
      ["oracle", null, "missing"]
    ]
  );
  for (const marker of [
    hidden.digest,
    hidden.id,
    missing.id,
    shadow.id,
    shadow.digest,
    readable.objectUuid,
    hidden.objectUuid
  ])
    assert(!JSON.stringify(result).includes(marker));
  job.input = {};
  job.state = { stdCode: "private program", qualityArtifacts: { oracleCode: "private oracle" } };
  const old = await reader.artifacts(user, id);
  assert.equal(old.artifacts.filter(a => a.availability === "legacy").length, 2);
  assert(!JSON.stringify(old).includes("private"));
});

test("coalescing bounds SQL stage parameters and keeps the phase change and final counter with large programs", async () => {
  const { AiJobCoordinator } = require("../../dist/ai/ai-job-coordinator.service");
  const service = new AiJobCoordinator();
  const job = { ...head, input: { engine: "graph" }, state: { stdCode: "x".repeat(256 * 1024) }, progress: 0 };
  const rows = [];
  service.assertJob = async () => {};
  service.lifecycle = {
    write: async (_job, data, counter) => {
      rows.push({ data, counter });
      return { affected: 1 };
    }
  };
  for (const count of [1, 1, 2, 3, 4, 5, 6, 7, 8, 24])
    await service.progress(job, "testdata.generate", 50, { completed: count, total: 24 });
  await service.progress(job, "testdata.validate-inputs", 60, { completed: 1, total: 24 });
  assert.deepEqual(
    rows.map(r => r.counter.count),
    [1, 24, 1]
  );
  assert(rows.every(r => Buffer.byteLength(JSON.stringify(r)) < 300 && !("state" in r.data)));
});

test("local cleanup skips the opening capability frame and waits for a positive reply", async t => {
  const { cleanLocal } = require("../../dist/ai/events/stopping");
  const sockets = [];
  t.mock.method(require("node:net"), "createConnection", () => {
    const socket = Object.assign(new EventEmitter(), {
      destroy() {},
      write(line) {
        assert.deepEqual(JSON.parse(line), { jobId: id, operation: "cleanup" });
      }
    });
    sockets.push(socket);
    return socket;
  });
  for (const success of [true, false]) {
    const response = cleanLocal(id);
    const socket = sockets.at(-1);
    socket.emit("connect");
    socket.emit("data", '{"type":"capabilities"}\n{"type":"');
    socket.emit("data", success ? 'complete","cleaned":true}\n' : 'error"}\n');
    assert.equal(await response, success);
  }
});

test("expired private continuations retire under a live session and a pinned job", async () => {
  const { createHash } = require("node:crypto");
  const { AiCollection } = require("../../dist/ai/artifact/collection");
  const { AiArtifactEntity: Artifact } = require("../../dist/ai/artifact/artifact.entity");
  const { AiSessionEntity: Session } = require("../../dist/ai/operation/operation.entity");
  const { AiJobActionEntity: Action } = require("../../dist/ai/ai-job-action.entity");
  const sessionId = randomUUID();
  const make = (name, expiresAt) => ({
    ownerId,
    jobId: id,
    sessionId,
    id: randomUUID(),
    role: "context",
    origin: "system",
    visibility: "holdout",
    digest: "a".repeat(64),
    size: 20,
    nameHash: createHash("sha256").update(name).digest("hex"),
    objectUuid: randomUUID(),
    expiresAt
  });
  const create = expiry => make("continuation." + sessionId, expiry);
  const expired = create(new Date(0));
  const fresh = create(new Date(Date.now() + 60000));
  const context = make("result.tool", new Date(0));
  const rows = [expired, fresh, context];
  const session = { id: sessionId, jobId: id, ownerId, continuationArtifactId: expired.id, status: "active" };
  const queued = [];
  const matches = (row, where) =>
    Object.entries(where).every(([k, v]) =>
      v?._type === "in" ? v.value.includes(row[k]) : v?._type === "lessThanOrEqual" ? row[k] <= v.value : row[k] === v
    );
  const m = {
    query: async () => [{ seconds: Date.now() / 1000 }],
    findOne: async () => head,
    findOneBy: async () => null,
    existsBy: async entity => entity === Action,
    find: async (entity, { where }) => (entity === Artifact ? rows.filter(row => matches(row, where)) : []),
    findBy: async () => [],
    update: async (entity, where, change) => {
      assert.equal(entity, Session);
      if (matches(session, where)) session.continuationArtifactId = change.continuationArtifactId;
    },
    delete: async (entity, where) => {
      assert.equal(entity, Artifact);
      for (const row of rows.slice()) if (matches(row, where)) rows.splice(rows.indexOf(row), 1);
    },
    createQueryBuilder: () => ({
      where() {
        return this;
      },
      orderBy() {
        return this;
      },
      setLock() {
        return this;
      },
      async getMany() {
        return rows.map(r => ({ uuid: r.objectUuid, sha256: r.digest, size: r.size }));
      }
    })
  };
  const gc = new AiCollection(
    { manager: m, transaction: (_, work) => work(m) },
    {
      async deleteFile(ids, manager, durable) {
        assert.equal(manager, m);
        assert(durable);
        queued.push(...ids);
      }
    }
  );
  await gc.sweep();
  assert.equal(session.continuationArtifactId, null);
  assert.deepEqual(queued, [expired.objectUuid]);
  assert.deepEqual(rows, [fresh, context]);
  session.continuationArtifactId = fresh.id;
  await gc.collect(id);
  assert.equal(session.continuationArtifactId, fresh.id);
  assert.equal(queued.length, 1);
});
