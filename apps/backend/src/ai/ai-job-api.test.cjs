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
  const { goalStart, goalEstimate } = require("../../dist/ai/verification/goals-schema");
  const { protocolStart, protocolEstimate } = require("../../dist/ai/protocol/schema");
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
    const goals = [
      "checker",
      "complete",
      "data",
      "helper",
      "import",
      "metadata",
      "repair",
      "solve",
      "strengthen",
      "translate",
      "tutorial",
      "validator",
      "verify"
    ];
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
        const model = component(mapping[goal]);
        const alternatives = model.anyOf?.map(item => component(item.$ref)) ?? [model];
        const expected = contracts[goal] ? [contracts[goal].spec] : [];
        for (const { spec } of route === "jobs" ? [goalStart, protocolStart] : [goalEstimate, protocolEstimate])
          if (spec.properties.goal.enum.includes(goal))
            expected.push({ ...spec, properties: { ...spec.properties, goal: { type: "string", enum: [goal] } } });
        assert.deepEqual(alternatives, expected);
        for (const schema of alternatives) {
          assert.deepEqual(schema.properties.goal.enum, [goal]);
          assert(schema.required.includes("goal"));
          assert.equal(schema.required.includes("optIn"), route === "jobs" && !(goal in authoring.authoringStarts));
          if (schema.properties.optIn) {
            assert.equal(schema.properties.optIn.type, "boolean");
            assert.equal(schema.properties.optIn.enum, undefined, "the client emits boolean enums as strings");
          }
          for (const field of ["scopeDigest", "clientOperationId"])
            assert.equal(schema.required.includes(field), route === "jobs");
          if (route === "jobs") assert(schema.required.includes("expectedOwnerId"));
        }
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
        const review = component(components.schemas.AiAuthoringEstimateV2Dto.properties.urlReview.$ref);
        assert(review.required.includes("statementDigest"));
        assert(review.properties.statement.required.includes("samples"));
        assert(!("parserVersion" in review.properties));
        for (const goal of ["import", "metadata", "complete"]) {
          const url = component(mapping[goal]).properties.problemUrl;
          assert.equal(url.minLength, 1);
          assert.equal(url.maxLength, 2048);
        }
        assert.equal(
          post.responses[504].content["application/json"].schema.$ref,
          "#/components/schemas/AiStartErrorV2Dto"
        );
        assert(post.responses[429].headers["Retry-After"]);
        const { properties } = components.schemas.AiStartErrorV2Dto;
        assert(properties.reason.enum.includes("sample_output"));
        assert.equal(properties.sample.maximum, 100);
        assert.equal(properties.retryAfter.type, "integer");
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
      ["AiCancelV2Dto", views.cancelRequest],
      ["AiCancelledV2Dto", views.cancelResult],
      ["AiConflictV2Dto", views.conflictView],
      ["AiRetryV2Dto", views.retryRequest],
      ["AiArtifactsV2Dto", views.artifactView],
      ["AiVerificationV2Dto", views.verificationView]
    ])
      assert.deepEqual(components.schemas[name], schema.spec);
  } finally {
    await app.close();
  }
});

test("URL refusals retain only typed details and the cooldown through the HTTP filter", async () => {
  const { UrlImportError } = require("../../dist/ai/url-import/types");
  const { respond } = require("../../dist/ai/v2/jobs.controller");
  const { ErrorFilter } = require("../../dist/error.filter");
  const filter = new ErrorFilter({}, { counter: () => ({}) });
  const send = async (failure, expectedStatus) => {
    const headers = {};
    let sent;
    const response = {
      setHeader: (name, value) => (headers[name] = value),
      status: status => {
        assert.equal(status, expectedStatus);
        return response;
      },
      send: body => (sent = body)
    };
    const context = { getRequest: () => ({ requestId: id }), getResponse: () => response };
    await assert.rejects(
      respond(null, async () => {
        failure.message = "private content";
        throw failure;
      }),
      e => {
        filter.catch(e, { getType: () => "http", switchToHttp: () => context });
        assert.deepEqual(sent, { requestId: id, statusCode: expectedStatus, ...e.getResponse() });
        return true;
      }
    );
    assert(!JSON.stringify(sent).includes("private content"));
    assert.equal(headers["Retry-After"], sent.retryAfter?.toString());
    return sent;
  };
  for (const [code, reason, status] of [
    ["URL_INCOMPLETE", "sample_output", 400],
    ["URL_NOT_FOUND", "missing", 400],
    ["URL_ACCESS_DENIED", "robots", 400],
    ["URL_ID_MISMATCH", "identity", 400],
    ["URL_FORMAT_UNSUPPORTED", "formula", 400],
    ["URL_UNSUPPORTED", "host", 400],
    ["URL_RATE_LIMITED", "upstream", 429],
    ["URL_TIMEOUT", "unreachable", 504]
  ]) {
    const sent = await send(new UrlImportError(code, reason, status === 400 ? 2 : 101, 23), status);
    assert.equal(sent.message, code);
    assert.equal(sent.error, code);
    assert.equal(sent.reason, reason);
    assert.equal(sent.sample, status === 400 ? 2 : undefined);
    assert.equal(sent.retryAfter, status === 429 ? 23 : undefined);
  }
  assert.equal((await send(new UrlImportError("URL_INCOMPLETE", "private content"), 400)).reason, undefined);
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

async function stopFixture(t, extra) {
  const { AiJobCoordinator } = require("../../dist/ai/ai-job-coordinator.service");
  const { AiJobLifecycle } = require("../../dist/ai/events/lifecycle");
  const fixture = require("./ai-job-faults.fixture.cjs");
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "stop-"));
  const prefix = "ft_" + randomUUID().replaceAll("-", "").slice(0, 12) + "_";
  const db = await fixture.open({ filename: path.join(dir, "db"), prefix }, true, extra);
  t.after(async () => {
    await fixture.retire(db, prefix);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const audit = [];
  const lifecycle = new AiJobLifecycle(db);
  const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), {
    db,
    lifecycle,
    jobs: db.getRepository(fixture.Job),
    policy: async () => ({ paused: false }),
    requirePrivilege: async () => {},
    assertJobAccess: async () => {},
    assertEvidenceRead: async () => {},
    recordAiAudit: async (_actor, action, job) => audit.push([action, job.id]),
    wake() {}
  });
  const reader = new AiJobReader(db, coordinator, {}, { jobTotals: async () => new Map() });
  const controller = new AiJobsController(reader, new AiJobActions(db, reader, coordinator));
  const seed = async () => fixture.jobRow(db, await fixture.seed(db, dir, ownerId, null));
  return { ...fixture, dir, seed, audit, db, lifecycle, coordinator, reader, controller };
}

test("conditional progress for an ordinary draft needs no edit grant and grants no access to other work", async t => {
  const { seed, db, coordinator, reader, Job } = await stopFixture(t);
  const job = await seed();
  delete coordinator.assertJobAccess;
  const draft = { id: 17, ownerId };
  coordinator.problems = { findProblemById: async () => draft };
  coordinator.problemAccess = {
    userHasPermission: async () => false,
    userHasCreateProblemPermission: async () => true
  };
  const input = { authoring: 1, workflow: "draft_only", packageImport: false };
  const update = async (extra, state = {}) => {
    await db.manager.update(Job, job.id, {
      action: "import",
      problemId: draft.id,
      input: { ...input, ...extra },
      state
    });
    const saved = await db.manager.findOneBy(Job, { id: job.id });
    return reader.read(user, job.id, saved.revision);
  };
  const running = await update({});
  assert.equal(running.unchanged, false);
  assert.equal(running.canCancel, false);
  await db.manager.update(Job, job.id, { status: "completed" });
  assert.equal((await update({})).unchanged, true);
  await assert.rejects(reader.artifacts(user, job.id), /PERMISSION_DENIED/);
  for (const extra of [{ workflow: "metadata_only" }, { packageImport: true }, { attachmentToken: "zip" }])
    await assert.rejects(update(extra), /PERMISSION_DENIED/);
  await assert.rejects(update({}, { attachmentInstalled: true }), /PERMISSION_DENIED/);
  draft.ownerId++;
  await assert.rejects(update({}), /PERMISSION_DENIED/);
});

test("a draft owner sees only available actions before and after creation in status, detail and summaries", async t => {
  const { seed, db, coordinator, reader, Job, controller } = await stopFixture(t);
  const job = await seed();
  delete coordinator.assertJobAccess;
  let editable = false;
  const problem = { id: 17, ownerId, locales: ["en_US"] };
  coordinator.problems = { findProblemById: async () => problem, getProblemLocalizedTitles: async () => ["Draft"] };
  coordinator.problemAccess = {
    userHasPermission: async (_, __, permission) => permission === "View" || editable,
    userHasCreateProblemPermission: async () => true
  };
  coordinator.canReadEvidence = async () => true;
  reader.workflow = { retryOptions: () => ["regenerate"], repairRoles: () => [] };
  const runner = db.createQueryRunner();
  const sql = await runner.connect();
  sql.function?.("DATE_FORMAT", (value, _format) => value);
  sql.function?.("JSON_LENGTH", (value, path) => {
    const field = JSON.parse(value)?.[path.slice(2)];
    return field == null ? null : Object.keys(field).length;
  });
  await runner.release();
  const view = new AiJobViewService(
    {
      hasMetadata: () => false,
      createQueryBuilder: db.createQueryBuilder.bind(db),
      getRepository: entity =>
        entity === Job
          ? db.getRepository(Job)
          : { find: async () => (entity.name === "ProblemEntity" ? [problem] : []) }
    },
    coordinator,
    reader.workflow,
    {
      jobTotals: async () => new Map(),
      generations: async () => [],
      generationCounts: async () => ({}),
      recentFailures: async () => [],
      stageTotals: async () => new Map()
    },
    coordinator.problems,
    null,
    coordinator.problemAccess
  );
  await db.manager.update(Job, job.id, {
    action: "import",
    step: "import",
    input: { authoring: 1, workflow: "draft_only", count: 20 },
    state: {}
  });
  const status = revision => controller.status(user, job.id, revision?.toString());
  const summary = (section, ifVersion) => view.summaries(user, { section, ifVersion });
  assert.equal((await status()).canCancel, true);
  assert.equal((await summary("active")).jobs[0].relevantAction.kind, "cancel");
  await db.manager.update(Job, job.id, { problemId: problem.id });
  editable = true;
  const before = await status();
  const active = await summary("active");
  const detail = () => view.detail(user, { id: job.id, ifRevision: before.revision });
  assert.equal(before.canCancel, true);
  assert.equal((await status(before.revision)).unchanged, true);
  assert.equal((await detail()).unchanged, true);
  assert.equal(active.jobs[0].relevantAction.kind, "cancel");
  assert.equal((await summary("active", active.version)).unchanged, true);
  editable = false;
  const revoked = await status(before.revision);
  assert.equal(revoked.revision, before.revision);
  assert.equal(revoked.unchanged, false);
  assert.equal(revoked.canCancel, false);
  const refreshed = await detail();
  assert.equal(refreshed.revision, before.revision);
  assert.equal(refreshed.summary.relevantAction.kind, "details");
  assert.equal((await summary("active", active.version)).jobs[0].relevantAction.kind, "details");
  assert.equal((await status()).canCancel, false);
  assert.equal((await summary("active")).jobs[0].relevantAction.kind, "details");
  await db.manager.update(Job, job.id, { status: "failed", error: "INTERNAL_ERROR" });
  const failed = await status();
  assert.equal(failed.canCancel, false);
  assert.deepEqual(failed.resume, []);
  const details = await view.detail(user, { id: job.id });
  assert.deepEqual(details.job.retryOptions, []);
  assert.deepEqual(details.retry.options, []);
  assert.equal(details.summary.relevantAction.kind, "details");
  assert.equal(details.blockingReason.retryable, false);
  const list = await summary("attention");
  assert.equal(list.jobs[0].relevantAction.kind, "details");
  assert.equal(list.jobs[0].attention.retryable, false);
  editable = true;
  assert.equal((await status()).canCancel, true);
  assert((await status()).resume.some(option => option.mode === "continue"));
  assert.equal((await summary("attention", list.version)).jobs[0].relevantAction.kind, "retry");
});

test("attempt cancellation fences once under progress and survives further accounting before the receipt", async t => {
  const { seed, controller, reader, db, coordinator, lifecycle, Job, Event, audit } = await stopFixture(t);
  const headOf = reader.head.bind(reader);
  reader.head = async (...args) => {
    const current = await headOf(...args);
    if (current.status === "cancelled") await db.manager.increment(Job, { id: current.id }, "revision", 1);
    return current;
  };
  for (const status of ["queued", "running", "failed"]) {
    const job = await seed();
    const attempt = status === "queued" ? 0 : job.attempt;
    const expectedRevision = job.revision;
    if (status === "running") await lifecycle.write(job, { step: "testdata.generate", progress: 42 });
    else await db.manager.update(Job, job.id, { status, attempt, runToken: null });
    const cancel = body => controller.cancel(user, job.id, body);
    const conflict = code => e => e.getStatus() === 409 && e.getResponse().error === code;
    await assert.rejects(cancel({ expectedRevision }), conflict("STALE_REVISION"));
    await assert.rejects(cancel({ expectedRevision: expectedRevision + 10, attempt }), conflict("STALE_REVISION"));
    await assert.rejects(cancel({ expectedRevision, attempt: attempt + 1 }), conflict("STALE_ATTEMPT"));
    await assert.rejects(
      controller.cancel({ id: 99 }, job.id, { expectedRevision, attempt }),
      e => e.getStatus() === 404
    );
    coordinator.assertEvidenceRead = async (_, manager) => {
      if (manager) throw new AiError("PERMISSION_DENIED");
    };
    await assert.rejects(cancel({ expectedRevision, attempt }), e => e.getStatus() === 403);
    assert.equal(await db.manager.countBy(Event, { jobId: job.id, kind: "cancellation" }), 0);
    coordinator.assertEvidenceRead = async () => {};
    const stopped = await cancel({ expectedRevision, attempt });
    assert.equal(stopped.status, "cancelled");
    assert.deepEqual(stopped.cancellation.facts, ["requested"]);
    assert.equal(stopped.revision, stopped.cancellation.fence + 1);
    assert.equal(stopped.cancellation.fence, expectedRevision + 2);
    assert.equal((await db.manager.findOneByOrFail(Job, { id: job.id })).runToken, null);
    await assert.rejects(cancel({ expectedRevision, attempt }), conflict("JOB_FINISHED"));
    assert.equal(await db.manager.countBy(Event, { jobId: job.id, kind: "cancellation" }), 1);
    assert.deepEqual(
      audit.filter(([, key]) => key === job.id),
      [["job.cancel", job.id]]
    );
  }
});

test("a late stop cannot cancel a newly approved retry or correction waiting for its first claim", async t => {
  const { seed, coordinator, lifecycle, db, Job, Event, jobRow, controller } = await stopFixture(t);
  for (const status of ["failed", "completed"]) {
    const job = await seed();
    await lifecycle.write(job, { status });
    const finished = await jobRow(db, job.id);
    const receipt =
      status === "failed"
        ? { expectedRevision: finished.revision, mode: "continue", previewDigest: "a".repeat(64) }
        : undefined;
    await coordinator.requeue(user, finished, current => current.state, [status], receipt);
    const queued = await jobRow(db, job.id);
    const cancel = body => controller.cancel(user, job.id, body);
    for (const expectedRevision of [job.revision, finished.revision])
      await assert.rejects(
        cancel({ expectedRevision, attempt: job.attempt }),
        e => e.getStatus() === 409 && e.getResponse().error === "STALE_ATTEMPT"
      );
    await assert.rejects(
      cancel({ expectedRevision: finished.revision }),
      e => e.getResponse().error === "STALE_REVISION"
    );
    assert.equal((await jobRow(db, job.id)).status, "queued");
    assert.equal(await db.manager.countBy(Event, { jobId: job.id, kind: "cancellation" }), 0);
    if (receipt)
      assert.equal(
        (await db.manager.findOneByOrFail(Event, { jobId: job.id, kind: "retry" })).payload.revision,
        queued.revision
      );
    if (receipt) {
      await db.manager.update(Job, job.id, { status: "running", runToken: randomUUID(), attempt: () => "attempt + 1" });
      await assert.rejects(
        cancel({ expectedRevision: finished.revision, attempt: job.attempt }),
        e => e.getResponse().error === "STALE_ATTEMPT"
      );
    } else await db.manager.increment(Job, { id: job.id }, "revision", 1);
    assert.equal((await cancel({ expectedRevision: queued.revision, attempt: queued.attempt })).status, "cancelled");
  }
});

test("a stop survives a worker takeover and automatic pause within the same admission", async t => {
  const { seed, lifecycle, db, Job, Event, jobRow, controller } = await stopFixture(t);
  const job = await seed();
  await db.manager.update(Job, job.id, { status: "queued", attempt: 0, runToken: null });
  await db.transaction(manager => lifecycle.admit(manager, job));
  const claim = async () => {
    await db.manager.update(Job, job.id, { status: "running", runToken: randomUUID(), attempt: () => "attempt + 1" });
    return jobRow(db, job.id);
  };
  const first = await claim();
  await db.manager.update(Job, job.id, { status: "queued", runToken: null });
  const recovered = await claim();
  await lifecycle.write(recovered, { status: "queued", runToken: null });
  const current = await claim();
  await assert.rejects(
    controller.cancel(user, job.id, { expectedRevision: current.revision, attempt: first.attempt }),
    e => e.getResponse().error === "STALE_ATTEMPT"
  );
  const result = await controller.cancel(user, job.id, { expectedRevision: first.revision, attempt: first.attempt });
  assert.equal(result.status, "cancelled");
  const event = await db.manager.findOneByOrFail(Event, { jobId: job.id, kind: "cancellation" });
  assert.equal(event.payload.attempt, current.attempt);
});

test("settlement locks the job before taking the owner's exclusive lock without a lock upgrade", async t => {
  const { AiModelBudgetEntity: Budget } = require("../../dist/ai/ai-model-budget.entity");
  const { seed, db, Job, Reservation, controller, lifecycle } = await stopFixture(t, [Budget]);
  const { UserEntity } = require("../../dist/user/user.entity");
  const locks = [];
  const create = db.createQueryRunner.bind(db);
  db.createQueryRunner = (...args) => {
    const runner = create(...args);
    const query = runner.query.bind(runner);
    runner.query = (sql, ...rest) => {
      if (runner.isTransactionActive && /^(SELECT|UPDATE) /.test(sql)) locks.push(sql);
      return query(sql, ...rest);
    };
    return runner;
  };
  for (const [field, stop] of [
    ["verification", true],
    ["protocol", true],
    ["verification", false]
  ]) {
    const job = await seed();
    const scope = { ownerId, jobId: job.id };
    const hold = randomUUID();
    await db.manager.insert(Budget, { ...scope, ledger: { entries: [{ proposalHold: hold }] } });
    await db.manager.insert(Reservation, { ...scope, id: hold, tokens: 5 });
    job.input[field] = { version: 1 };
    await db.manager.update(Job, job.id, { input: job.input });
    locks.length = 0;
    if (stop) await controller.cancel(user, job.id, { expectedRevision: job.revision, attempt: job.attempt });
    else await lifecycle.write(job, { status: "failed" });
    const table = db.getMetadata(Job).tableName;
    if (stop) assert.match(locks[0], new RegExp("FROM `" + table + "` .* FOR UPDATE$"));
    else assert.ok(locks[0].startsWith("UPDATE `" + table + "` SET "));
    assert.match(locks[1], new RegExp("FROM `" + db.getMetadata(UserEntity).tableName + "` .* FOR UPDATE$"));
    assert.equal(await db.manager.countBy(Reservation, scope), 0);
  }
});

const concurrent = !!process.env.LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG;
test(
  "a stop settles an author reservation without retries " + (concurrent ? "concurrently on MariaDB" : "on SQLite"),
  { timeout: 20000 },
  async t => {
    const { AiModelBudgetEntity: Budget } = require("../../dist/ai/ai-model-budget.entity");
    const { AiAdmissionService } = require("../../dist/ai/ai-admission.service");
    const { openSession, scopeOf } = require("../../dist/ai/model/session");
    const { taskDefaults } = require("../../dist/ai/model/limits");
    const { seed, db, Job, Reservation, controller, open } = await stopFixture(t, [Budget]);
    const job = await seed();
    await db.manager.update(Job, job.id, { input: { ...job.input, verification: { version: 1 } } });
    const policy = {
      task: "data",
      role: "generator",
      limits: taskDefaults.data,
      currency: null,
      startedAt: Date.now()
    };
    const session = await openSession({ db, job, authorize: async () => {} }, policy, "a".repeat(64), "model", 1);
    const other = concurrent ? await open({ prefix: db.options.entityPrefix }, false, [Budget]) : db;
    if (concurrent) t.after(() => other.destroy());
    const held = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    let transactions = 0;
    for (const pool of new Set([db, other])) {
      const create = pool.createQueryRunner.bind(pool);
      pool.createQueryRunner = (...args) => {
        const runner = create(...args);
        const query = runner.query.bind(runner);
        runner.query = async (sql, ...rest) => {
          if (sql.startsWith("START TRANSACTION")) transactions++;
          const result = query(sql, ...rest);
          if (
            concurrent &&
            sql.includes("FROM `" + db.getMetadata(Job).tableName + "`") &&
            sql.endsWith(" FOR UPDATE")
          ) {
            if (pool === other) {
              // Keep the job locked until the stop asks for it, then let the reservation take the owner.
              await result;
              held.resolve(true);
              await waiting.promise;
            } else waiting.resolve();
          }
          return result;
        };
        return runner;
      };
    }
    const admission = new AiAdmissionService(other, { get: async () => ({}) });
    const generationId = randomUUID();
    const reserve = admission.reserveAuthors(scopeOf(session), [
      {
        request: { ownerId, jobId: job.id, sessionId: session.id, generationId, policy, output: 10 },
        metadata: { target: "llm", generationId, reserveTokens: 50 }
      }
    ]);
    if (concurrent) assert.equal(await Promise.race([held.promise, reserve]), true);
    else await reserve;
    const stop = controller
      .cancel(user, job.id, { expectedRevision: job.revision, attempt: job.attempt })
      .finally(waiting.resolve);
    const results = await Promise.allSettled([reserve, stop]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    assert.equal(results[1].value.status, "cancelled");
    assert.equal(transactions, 2);
    assert.equal(await db.manager.countBy(Reservation, { jobId: job.id }), 0);
  }
);

test("cases made so far aren't an installation; only an old result without a proof leaves it unknown", async t => {
  const { seed, db, reader, Job } = await stopFixture(t);
  const job = await seed();
  const state = { ...job.state, caseProgress: { generated: 10, qualified: 0 } };
  await db.manager.update(Job, job.id, { status: "failed", runToken: null, state });
  assert.deepEqual((await reader.stopReceipt(user, job.id)).publication, { state: "none", activated: 0 });
  await db.manager.update(Job, job.id, { state: { ...state, generated: { count: 10 } } });
  assert.deepEqual((await reader.stopReceipt(user, job.id)).publication, { state: "unknown", activated: null });
});

test("a stop cannot cross a new claim and reports an installation committed before the fence", async t => {
  const { seed, db, reader, controller, Job, audit } = await stopFixture(t);
  const job = await seed();
  const body = { expectedRevision: job.revision, attempt: job.attempt };
  const cancel = () => controller.cancel(user, job.id, body);
  const headOf = reader.head.bind(reader);
  reader.head = async (...args) => {
    const initial = await headOf(...args);
    reader.head = headOf;
    await db.manager.update(Job, job.id, { attempt: job.attempt + 1, runToken: randomUUID() });
    return initial;
  };
  await assert.rejects(cancel(), e => e.getStatus() === 409 && e.getResponse().error === "STALE_ATTEMPT");
  assert.equal((await db.manager.findOneByOrFail(Job, { id: job.id })).status, "running");
  body.attempt++;
  const manifest = randomUUID();
  const publication = { state: "active", activated: 10 };
  reader.workflow.publications = async ([current]) => {
    assert.equal(current.state.testdataManifestId, manifest);
    return new Map([[current.id, { publication }]]);
  };
  await db.manager.update(Job, job.id, { state: { testdataManifestId: manifest } });
  assert.deepEqual((await cancel()).publication, publication);
  const completed = await seed();
  await db.manager.update(Job, completed.id, { status: "completed", state: { testdataManifestId: manifest } });
  await assert.rejects(controller.cancel(user, completed.id, { expectedRevision: 1, attempt: 1 }), e => {
    assert.equal(e.getStatus(), 409);
    assert.deepEqual(e.getResponse(), { error: "JOB_FINISHED", message: "JOB_FINISHED", publication });
    return true;
  });
  assert.equal((await db.manager.findOneByOrFail(Job, { id: completed.id })).status, "completed");
  assert.deepEqual(audit, [["job.cancel", job.id]]);
});

test("GET refreshes a moving SQL head twice, then returns a conflict if it still cannot read one revision", async t => {
  const { seed, reader, lifecycle, controller } = await stopFixture(t);
  const job = await seed();
  let writes = 0;
  const latest = reader.log.latest.bind(reader.log);
  reader.log.latest = async scope => {
    const cursor = await latest(scope);
    if (writes++ !== 2) await lifecycle.write(job, { step: "testdata.generate", progress: writes });
    return cursor;
  };
  const view = await controller.status(user, job.id);
  assert.equal(view.revision, job.revision + 2);
  assert.equal(writes, 3);
  await assert.rejects(
    controller.status(user, job.id),
    e => e.getStatus() === 409 && e.getResponse().error === "STALE_REVISION"
  );
  assert.equal(writes, 6);
});

test("a committed cancellation between provider checks and HTTP handoff blocks a graph POST before the abort arrives", async t => {
  const { seed, db, coordinator, lifecycle, dir, makeRunner, artifactFiles, Op } = await stopFixture(t);
  const { activeNode } = require("../../dist/ai/graph/context");
  const { providerRequest } = require("../../dist/ai/ai-provider");
  const job = await seed();
  const runner = makeRunner(db, artifactFiles(dir), job);
  const plan = runner.plan({ name: "generation", kind: "model", parents: [], basis: 1 });
  const { operation } = await runner.operations.enqueue(runner.run, plan);
  const { lease } = await runner.operations.claim("model", randomUUID(), 30000, [operation.id]);
  await runner.operations.start(lease);
  const signal = new AbortController().signal;
  coordinator.isSiteAdministrator = async () => true;
  const http = t.mock.method(require("node:http"), "request", () => assert.fail("POST after cancellation"));
  const transport = {
    beforeSend: () => lifecycle.cancel(job, job.revision, async () => {}, job.attempt),
    postStarted: false
  };
  const send = () =>
    providerRequest(
      "http://127.0.0.1/v1/",
      {},
      {},
      100,
      { target: "llm", provider: "chat", operation: "generate", host: "127.0.0.1" },
      transport
    );
  await assert.rejects(
    coordinator.withRuntime(ownerId, job, () => activeNode.run({ lease, operation }, send), signal),
    /JOB_LEASE_LOST/
  );
  assert.equal(signal.aborted, false);
  assert.equal(http.mock.callCount(), 0);
  assert.equal(transport.postStarted, false);
  assert.equal((await db.manager.findOneByOrFail(Op, { id: operation.id })).status, "cancelled");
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

test("the stream replaces a running draft's actions on edit revocation at the same revision and cursor", async () => {
  const received = [];
  const f = streamFixture({
    allowed: n => n <= 4,
    snapshotWork: async current => ({ ...snapshot, action: "import", goal: "import", canCancel: !current.progressOnly })
  });
  f.streams.reader.head = async () => ({ ...head, action: "import", progressOnly: received.length > 0 });
  f.streams.reader.log.after = async () => [];
  f.output.write = block => {
    const data = JSON.parse(block.match(/event: snapshot\ndata: (.+)/)[1]);
    received.push([data.revision, data.cursor, data.canCancel]);
    return received.length < 2;
  };
  await f.open();
  assert.deepEqual(received, [
    [snapshot.revision, snapshot.cursor, true],
    [snapshot.revision, snapshot.cursor, false]
  ]);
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
  assert.deepEqual(views.cancelRequest.spec.required, ["expectedRevision"]);
  for (const attempt of [-1, 0.5, null, "1", Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => views.cancelRequest.parse({ expectedRevision: 1, attempt }), /INVALID_AI_CONTRACT/);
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
  plan.preview.attemptSeconds = 65;
  const first = preview("one");
  assert.equal(first.attemptSeconds, 65);
  plan.preview.attemptSeconds = 60;
  assert.notEqual(preview("one").previewDigest, first.previewDigest);
  plan.preview.attemptSeconds = 65;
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
  const plan = {
    basis: "same",
    preview: { reuses: [], repeats: [], newGenerations: { ordinary: { min: 1, max: 2 }, maximum: 3 } }
  };
  const preview = () => previewFor(job, choice, plan, [], [], 0);
  const first = preview();
  assert.equal(first.proposedDigest, job.state.scoringReview.proposedDigest);
  job.state.scoringReview = review({ points: [30, 70] });
  const actions = new AiJobActions(
    {},
    { head: async () => job, job: async () => job },
    {
      requeue: async (u, j, confirm) => {
        await confirm(j, null, null, u);
        assert.fail("queued stale proposal");
      },
      recordAiAudit: async () => assert.fail("approved stale proposal")
    }
  );
  actions.plan = async () => ({ preview: preview() });
  actions.replay = async () => null;
  await assert.rejects(
    actions.retry(user, id, { ...choice, previewDigest: first.previewDigest, expectedRevision: job.revision }),
    /RETRY_PREVIEW_CHANGED/
  );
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

test("an optional review gate is bound to the preview and cannot downgrade a sealed or reviewed candidate", () => {
  const { mayAddReview, reviewBeforeInstall }=require("../../dist/ai/ai-candidate-comparisons");
  const job = { ...head,status:"failed",state:{},input:{authoring:1,engine:"legacy",candidatePreview:false} };
  const plan = { basis:"same", preview:{reuses:[],repeats:[],requestMatch:"identical",
    newGenerations:{ordinary:{min:1,max:1},maximum:3}} };
  const preview = choice => previewFor(job, { mode:"continue",...choice }, plan, [], [], 0);
  const base = preview();
  const reviewed = preview({review:"required"});
  assert.equal(base.canAddReview,true);
  assert.equal(base.approval,"automatic");
  assert.equal(base.requestMatch,"identical");
  assert.equal(reviewed.approval,"review");
  assert.notEqual(base.previewDigest,reviewed.previewDigest);
  assert.throws(()=>preview({review:"off"}));
  for(const state of [{testdataManifestId:1},{generated:{count:1}},{completed:["testdata"]},{reviewBeforeInstall:true}]) {
    job.state=state;
    assert(!mayAddReview(job));
    assert.equal(preview().canAddReview,undefined);
  }
  assert(reviewBeforeInstall(job));
  assert.equal(preview().approval,"review");
  assert(!mayAddReview({...job,state:{},input:{...job.input,candidatePreview:true}}));
  assert(!mayAddReview({...job,state:{},input:{...job.input,engine:"graph"}}));
});

test("authoring metrics share one projection read and never export arbitrary labels or empty ratios",async()=>{
  const { registerAuthoringMetrics }=require("../../dist/ai/observability/authoring");
  const metrics={},labels=[],queries=[];
  registerAuthoringMetrics({gauge:(key,_dimensions,read)=>metrics[key]=read},async sql=>{
    queries.push(sql);
    return sql.startsWith("WITH")
      ? [{engine:"legacy",workflow:"default",evaluated:"4",baseline:"2",installed:0},
         {engine:"NOT_A_LABEL",workflow:"default",evaluated:0}]
      : [{operation:"poll",category:"5xx",total:1},{operation:"search",category:"NOT_A_LABEL",total:4}];
  });
  for(const read of Object.values(metrics)) await read({set:(key,value)=>labels.push([key,value])});
  assert.equal(queries.length,2);
  assert(!JSON.stringify(labels).includes("NOT_A_LABEL"));
  assert.deepEqual(labels.filter(([k])=>k.measure),[[{engine:"legacy",workflow:"default",measure:"baseline"},0.5]]);
  assert.deepEqual(labels.filter(([k])=>k.operation),[[{operation:"poll",category:"5xx"},1]]);
});
