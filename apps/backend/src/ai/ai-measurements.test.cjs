const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { transferFixture } = require("./ai-transfer.fixture.cjs");
const { meterProviderRequest, withAiRuntime, extractUsage } = require("./ai-runtime.ts");
const { recoverableResponse } = require("./ai-responses.ts");
const { AiUsageService } = require("./ai-usage.service.ts");
const { AiError } = require("./ai.types.ts");
const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
const { accountRequests, requestAccounting } = require("./observability/accounting.ts");
const { measurements, dependencyPath, safeSpan } = require("./observability/measurements.ts");
const { traceJob, measure, judgeSeries, milestone, wallWait } = require("./observability/trace.ts");
const { withJobEvents, sweepEvents, AiQuerySubscriber } = require("./observability/events.ts");
const { TraceWriter, traceWriter, persistBatch } = require("./observability/writer.ts");
const { boundedDiagnosticExport } = require("./ai-diagnostic-export.ts");
const { diagnosticMetrics, jobMetrics } = require("./ai-job-metrics.ts");
const { parseAiJudgeTelemetry } = require("@libreoj/judge-protocol");
const { traceInvocation, judgeTelemetry, timed } = require("../../../judge/src/aiTelemetry.ts");

const prices = JSON.stringify({
  currency: "USD",
  date: "2026-12-24",
  searchCredit: 0.01,
  models: Object.fromEntries(
    ["anthropic", "chat", "responses"].map(p => [p + "/demo", { input: 2, read: 0.5, write: 4, output: 10 }])
  )
});
const metadata = { target: "llm", provider: "anthropic", operation: "generate", model: "demo", host: "test.invalid" };
const event = spans => ({ kind: "trace", payload: { version: 1, spans, omitted: 0, final: true } });

test("reported, exclusive and priced units handle cache writes, inclusive totals, reasoning and missing fields", () => {
  const data = {
    usage: { input_tokens: 40, cache_read_input_tokens: 3000, cache_creation_input_tokens: 250, output_tokens: 25 }
  };
  const a = requestAccounting(data, metadata, prices);
  assert.equal(a.reported.input_tokens, 40);
  assert.equal(a.reported.cache_creation_input_tokens, 250);
  assert.equal(extractUsage(data, "anthropic").inputTokens, 3290);
  assert.equal(a.normalized.input, 3290);
  assert.equal(a.normalized.uncached, 40);
  assert.equal(a.priceTableVersion, "2026-12-24");
  assert.equal(a.cost, (80 + 1500 + 1000 + 250) / 1e6);
  const chat = { ...metadata, provider: "chat" };
  const b = requestAccounting(
    {
      usage: {
        prompt_tokens: 100,
        prompt_tokens_details: { cached_tokens: 75 },
        completion_tokens: 40,
        completion_tokens_details: { reasoning_tokens: 30 }
      }
    },
    chat,
    prices
  );
  assert.deepEqual(b.normalized, {
    input: 100,
    read: 75,
    write: 0,
    uncached: 25,
    output: 40,
    reasoning: 30,
    credits: null,
    complete: true
  });
  assert.equal(b.cost, (50 + 37.5 + 400) / 1e6);
  for (const invalid of [
    {},
    { usage: { input_tokens: 120, output_tokens: 5 } },
    { usage: { prompt_tokens: 4, prompt_cache_hit_tokens: 5, completion_tokens: 1 } },
    { usage: { input_tokens: 4, cache_creation_input_tokens: 1, output_tokens: 2 } }
  ]) {
    const unknown = requestAccounting(invalid, chat, prices);
    assert.equal(unknown.cost, null);
    assert.equal(unknown.complete, false);
  }
  assert.equal(requestAccounting(data, metadata, prices.replace("12-24", "02-30")).cost, null);
  assert.equal(
    requestAccounting(
      { usage: { credits: 1.5 } },
      { target: "search", provider: "tavily", operation: "search" },
      prices
    ).cost,
    0.015
  );
  const rows = [
    { ...metadata, id: "first", accounting: a },
    { ...metadata, id: "unknown", accounting: requestAccounting({}, metadata, prices) }
  ];
  const partial = accountRequests(rows);
  assert.equal(partial.covered, 1);
  assert.equal(partial.complete, false);
  assert.equal(partial.cost, null);
  assert.equal(partial.input, null);
  assert.equal(accountRequests([rows[0]], true).cost, null);
});

test("recovery and transient poll failures retain attempts but credit a response once", async t => {
  const previous = process.env.LLMOJ_AI_PRICE_TABLE;
  process.env.LLMOJ_AI_PRICE_TABLE = prices;
  t.after(() => {
    if (previous === undefined) delete process.env.LLMOJ_AI_PRICE_TABLE;
    else process.env.LLMOJ_AI_PRICE_TABLE = previous;
  });
  const jobId = randomUUID(),
    spans = [],
    rows = [],
    saved = new Map();
  const repository = {
    insert: async row => rows.push(structuredClone(row)),
    find: async ({ where }) => rows.filter(row => Object.entries(where).every(([k, v]) => row[k] === v))
  };
  const db = {
    // The handle of a background answer is written down together with its request
    transaction: fn =>
      fn({ findOne: async () => ({}), update: async () => ({ affected: 1 }), getRepository: () => repository }),
    getRepository: () => ({ increment: async () => {} })
  };
  const service = new AiUsageService(db, repository, {});
  const runtime = {
    ownerId: 1,
    jobId,
    record: service.context(1, jobId).record,
    loadResponse: async key => structuredClone(saved.get(key)),
    saveResponse: async (key, value) => saved.set(key, structuredClone(value))
  };
  const config = { type: "responses", model: "demo", apiKey: randomUUID(), baseUrl: "https://fixture.invalid" };
  let polls = 0;
  const request = async (_suffix, _body, operation, identity) => {
    const response = await meterProviderRequest(
      { ...metadata, provider: "responses", operation, ...identity },
      async () => {
        const handle = { id: "resp_fixture", object: "response" };
        if (operation === "generate") return { data: { ...handle, status: "queued" } };
        if (++polls === 1) throw new AiError("JOB_LEASE_LOST");
        if (polls === 2) throw new AiError("PROVIDER_NETWORK_ERROR");
        return {
          data: {
            ...handle,
            status: "completed",
            usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 20 }, output_tokens: 10 }
          }
        };
      }
    );
    return response.data;
  };
  const run = attempt =>
    traceJob(
      jobId,
      attempt,
      s => spans.push(s),
      () =>
        withAiRuntime(runtime, () =>
          measure("generation", {}, () => recoverableResponse(config, {}, request, { pollMs: 1 }))
        )
    );
  await assert.rejects(run(1), /JOB_LEASE_LOST/);
  await run(2);
  await run(3);
  assert.equal(rows.filter(row => row.operation === "generate").length, 1);
  assert.deepEqual(
    rows.map(row => row.requestAttempt),
    [1, 2, 3, 4, 5]
  );
  assert.deepEqual(
    rows.slice(-2).map(row => row.inputTokens),
    [50, null]
  );
  assert.equal(rows.at(-1).accounting.reported.input_tokens, 50);
  const summary = measurements(jobId, [event(spans)], rows);
  assert.equal(summary.counters.poll, 4);
  assert.equal(summary.counters.post, 1);
  assert.equal(summary.counters.retries, 1);
  assert.equal(summary.counters.pollRetries, 1);
  assert.equal(summary.accounting.requests, 1);
  assert.equal(summary.accounting.input, 50);
  assert.equal(summary.accounting.cost, 170 / 1e6);
  assert(!JSON.stringify([rows, summary]).includes(config.apiKey));
  const transport = spans.filter(s => ["post", "poll"].includes(s.kind));
  assert.equal(new Set(transport.map(s => s.logicalId)).size, 1);
  assert.equal(new Set(transport.map(s => s.attemptId)).size, 5);
  const privateKey="d".repeat(64);
  for(const span of transport) span.logicalId=privateKey;
  const visible=measurements(jobId,[event(spans)],rows,{includeSpans:true});
  assert(!JSON.stringify(visible).includes(privateKey));
  assert.equal(new Set(visible.spans.filter(s=>["post","poll"].includes(s.kind)).map(s=>s.logicalId)).size,1);
});

test("longest linked path excludes overlapping service and nested transport", () => {
  const spans = [{ id: "root", kind: "job", attempt: 1, startMs: 0, endMs: 31 }];
  const add = (id, kind, after, startMs, endMs, parent = "root") =>
    spans.push({
      id,
      kind,
      parent,
      after,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      logicalId: id,
      worker: "backend"
    });
  add("a", "generation", null, 0, 10);
  add("post", "post", null, 1, 10, "a");
  add("b", "generation", null, 0, 16);
  add("c", "judge", "b", 17, 31);
  const path = dependencyPath(spans);
  assert.equal(path.serviceMs, 40);
  assert.equal(path.criticalPathMs, 30);
  assert.equal(path.slowest.id, "b");
  assert.deepEqual(
    path.criticalPath.map(s => s.id),
    ["b", "c"]
  );
  assert.equal(path.wallMs, 31);
  assert.equal(path.unattributedMs, 1);
  add("d", "tool", "missing", 30, 31, "missing-parent");
  assert.equal(dependencyPath(spans).criticalPathMs, null);
  assert.equal(measurements(randomUUID(), [], []), null);
});

test("durable event batches are bounded, independent of private state and safe to expire", async t => {
  const job = { id: randomUUID(), attempt: 1, state: { private: "DO_NOT_EXPORT" } },
    events = [];
  const db = {
    hasMetadata: () => true,
    getRepository: () => ({
      countBy: async () => events.length,
      insert: async row => events.push(structuredClone(row)),
      find: async ({ where, take }) => events.filter(e => e.expiresAt < where.expiresAt.value).slice(0, take),
      delete: async ids => {
        assert.deepEqual(ids, [1]);
        events.shift();
      }
    })
  };
  t.mock.method(traceWriter, "write", async ({ db, ...row }) => {
    await db.getRepository().insert({ ...row, expiresAt: new Date(Date.now() + 60000) });
  });
  const snapshot = JSON.stringify(job);
  await withJobEvents(db, job, async () => {
    wallWait("jobQueue", new Date(Date.now() - 100));
    for (let i = 0; i < 9000; i++) milestone("compiledSolution");
    await measure("tool", {}, async () => {});
  });
  assert.equal(JSON.stringify(job), snapshot);
  assert.equal(events.length, 0);
  assert.equal(await traceWriter.flush(2000), true);
  assert.equal(events.length, 128);
  assert.ok(events.every(row => row.payload.spans.length <= 65));
  assert.ok(events.at(-1).payload.omitted > 0);
  assert(!JSON.stringify(events).includes("DO_NOT_EXPORT"));
  const summary = measurements(job.id, events, [], { includeSpans: true });
  assert.equal(summary.complete, false);
  assert.equal(summary.spans.length, 256);
  assert.equal(summary.milestones.privateDraft, null);
  assert.ok(summary.milestones.compiledSolution);
  events[0].id = 1;
  events[0].expiresAt = new Date(0);
  await sweepEvents(db);
  assert.equal(events.length, 127);
});

test("SQL checkpoints count actual query callbacks, affected rows and serialized UTF-8 state", async () => {
  const service = Object.create(AiJobCoordinator.prototype);
  const subscriber = new AiQuerySubscriber();
  const job = {
    id: randomUUID(),
    input: { count: 10 },
    state: { value: "题目" },
    timeline: { entries: [], omitted: 0 },
    step: "queued",
    attempt: 1
  };
  const spans = [];
  const queryRunner = {};
  const query = (query, rawResults, parameters) => {
    subscriber.beforeQuery({ query, queryRunner, parameters });
    subscriber.afterQuery({ query, rawResults, queryRunner, parameters });
  };
  service.assertJob = async () => query("SELECT id FOR UPDATE", [{}]);
  service.jobs = {
    update: async (_, change) => {
      query("UPDATE `ai_job` SET `state` = ?, `step` = ?", { affectedRows: 1 }, [
        JSON.stringify(change.state),
        change.step
      ]);
      return { affected: 1 };
    }
  };
  await traceJob(
    job.id,
    1,
    s => spans.push(s),
    () => service.checkpoint(job, "testdata.plan", 10)
  );
  const { counters } = measurements(job.id, [event(spans)], []);
  assert.equal(counters.checkpointStatements, 2);
  assert.equal(counters.rows, 2);
  assert(counters.sqlMs >= counters.lockingStatementMs && counters.lockingStatementMs >= 0);
  assert.equal(counters.stateBytes, Buffer.byteLength(JSON.stringify(job.state)));
  assert(!JSON.stringify(spans).includes("题目"));
});

for (const mode of ["local", "remote", "promotion"])
  test(mode + " storage spans reconcile with the real collector, sealer and publisher", async t => {
    const old = process.env.LLMOJ_AI_REMOTE_PROMOTION;
    process.env.LLMOJ_AI_REMOTE_PROMOTION = mode === "promotion" ? "1" : "0";
    t.after(() => {
      if (old === undefined) delete process.env.LLMOJ_AI_REMOTE_PROMOTION;
      else process.env.LLMOJ_AI_REMOTE_PROMOTION = old;
    });
    const f = await transferFixture({ remote: mode !== "local" });
    t.after(() => f.dispose());
    const spans = [];
    await traceJob(
      f.job.id,
      1,
      s => spans.push(s),
      async () => {
        await measure("judge", { logicalId: f.execution.operationKey }, () => f.collect());
        await f.stage();
        await f.finish();
      }
    );
    const summary = measurements(f.job.id, [event(spans)], []);
    for (const [leg, traffic] of [
      ["download", "collection"],
      ["readback", "readback"],
      ["upload", "backendUpload"],
      ["copy", "copy"]
    ])
      assert.equal(summary.counters[leg + "Bytes"] || 0, f.traffic[traffic], leg);
    assert.equal(summary.counters.readback, 10);
    assert.ok(summary.milestones.sealed);
    assert.ok(summary.milestones.active);
    assert.equal(f.links.length, 10);
  });

test("judge telemetry strips extra fields and duplicate physical collection, old judges stay unknown", async () => {
  const jobId = randomUUID(),
    spans = [];
  const series = await traceInvocation(async () => {
    await timed("upload", async () => {}, 53);
    await timed("sandboxStart", async () => {});
    return judgeTelemetry();
  });
  series.series[0].details = "HIDDEN_CASE";
  assert(!JSON.stringify(parseAiJudgeTelemetry(series)).includes("HIDDEN_CASE"));
  assert.equal(parseAiJudgeTelemetry({ ...series, series: [...series.series, ...series.series] }), null);
  await traceJob(
    jobId,
    2,
    s => spans.push(s),
    async () => {
      for (const sample of [series, series, undefined])
        await measure("judge", {}, async () => judgeSeries(sample, "judge", "b".repeat(64)));
    }
  );
  const view = measurements(jobId, [event(spans)], [], { includeSpans: true });
  assert.equal(view.operations.length, 3);
  assert.equal(view.counters.sandboxStart, 1);
  assert.equal(view.counters.uploadBytes, 53);
  assert.equal(view.counters.missingTelemetry, 1);
  assert.equal(view.complete, false);
  assert.equal(safeSpan({ ...spans[0], kind: "UNTRUSTED" }, jobId), null);
});

test("all operational sections reject private bytes in field names, strings, diagnostics and numeric slots", () => {
  const marker = "PROTECTED_CASE_BYTES";
  const poisoned = Object.fromEntries(
    [
      "id",
      "apiKey",
      "host",
      "model",
      "diagnostics",
      "message",
      "issues",
      "algorithm",
      "purpose",
      "role",
      "prompt",
      "source",
      "reasoning",
      "hash",
      "requestId",
      "errorCode",
      "authorization",
      "query",
      "code",
      "cost",
      "name",
      "stdCode",
      "inputs",
      "subject",
      "stderr",
      "details",
      "responseId",
      "attemptId",
      "runtime",
      "provider",
      "logicalId",
      "status",
      marker
    ].map(k => [k, marker])
  );
  const output = boundedDiagnosticExport(
    Object.fromEntries(
      ["deployment", "job", "detail", "requests", "requestHistory", "planProposal", "repairs", "ioProfile"].map(k => [
        k,
        { ...poisoned, timeline: { entries: [poisoned] }, measurements: { spans: [poisoned] } }
      ])
    )
  );
  assert.equal(Object.keys(output.sections).length, 8);
  assert.ok(Object.values(output.sections).every(section => section.omitted > 0 && "retentionDays" in section));
  assert(!JSON.stringify(output).includes(marker));
  assert(
    !JSON.stringify(
      diagnosticMetrics({ phases: poisoned, roles: [{ ...poisoned, role: "testdata.std", purpose: "programs" }] })
    ).includes(marker)
  );
  const huge = boundedDiagnosticExport({ requests: Array.from({ length: 1001 }, () => ({ id: randomUUID() })) }, 1000);
  assert(huge.sections.requests.truncated);
  assert(Buffer.byteLength(JSON.stringify(huge)) <= 1000);
});

test("search setup exchanges, one charge and a legacy capability probe stay distinct", async () => {
  const jobId = randomUUID(),
    spans = [],
    rows = [];
  await traceJob(
    jobId,
    1,
    span => spans.push(span),
    () =>
      withAiRuntime(
        {
          jobId,
          ownerId: 1,
          record: async row => rows.push({ ...row, id: randomUUID() })
        },
        async () => {
          judgeSeries(undefined, "local");
          await measure("search", { role: "source.search" }, async () => {
            for (const operation of ["initialize", "notifications/initialized", "tools/list", "tools/call"])
              await meterProviderRequest(
                { target: "search", operation, provider: "mcp", host: "fixture.invalid" },
                async () => ({
                  data: { result: { _meta: { usage: operation === "tools/call" ? { credits: 1.5 } : undefined } } }
                })
              );
          });
        }
      )
  );
  const view = measurements(jobId, [event(spans)], rows, { includeSpans: true });
  assert.equal(view.counters.search, 1);
  assert.equal(view.counters.searchSetup, 3);
  assert.equal(view.counters.searchCall, 1);
  assert.equal(view.accounting.requests, 1);
  assert.equal(view.accounting.searchCredits, 1.5);
  assert.equal(view.accounting.input, null);
  assert.equal(view.counters.missingTelemetry, undefined);
  assert.deepEqual(
    view.spans.filter(row => row.kind === "searchSetup").map(row => row.role),
    ["initialize", "notifications/initialized", "tools/list"]
  );
});

test("only the selected wire format controls input partition and validated totals", () => {
  const hybrid = {
    usage: {
      prompt_tokens: 100,
      prompt_tokens_details: { cached_tokens: 25 },
      completion_tokens: 10,
      input_tokens: 60,
      input_tokens_details: { cached_tokens: 15 },
      output_tokens: 2,
      cache_read_input_tokens: 33,
      cache_creation_input_tokens: 7,
      total_tokens: 110
    }
  };
  const chat = requestAccounting(hybrid, { ...metadata, provider: "chat" }, prices);
  assert.deepEqual(
    [chat.normalized.input, chat.normalized.uncached, chat.normalized.read, chat.normalized.write],
    [100, 75, 25, 0]
  );
  assert.equal(chat.cost, (75 * 2 + 25 * 0.5 + 100) / 1e6);
  assert.equal(chat.reported.total_tokens, 110);
  const anthropic = requestAccounting(hybrid, metadata, prices);
  assert.deepEqual([anthropic.normalized.input, anthropic.normalized.read, anthropic.normalized.write], [100, 33, 7]);
  const responses = requestAccounting(
    { usage: { ...hybrid.usage, total_tokens: 62 } },
    { ...metadata, provider: "responses" },
    prices
  );
  assert.equal(responses.cost, (45 * 2 + 15 * 0.5 + 20) / 1e6);
  for (const provider of ["chat", "responses"])
    for (const total_tokens of [0, -5, 120, "110", null]) {
      const data = { usage: { ...hybrid.usage, total_tokens } };
      const report = requestAccounting(data, { ...metadata, provider }, prices);
      assert.equal(report.complete, false);
      assert.equal(report.cost, null);
      assert.equal(extractUsage(data, provider).inputTokens, null);
    }
  assert.equal(requestAccounting(hybrid, { ...metadata, provider: "unknown" }, prices).complete, false);
});

test("terminal cumulative snapshots reconcile by durable identity and ordinal in any arrival order", () => {
  const generationId = randomUUID(),
    responseHash = "9".repeat(64);
  const row = (requestAttempt, output, extra = {}) => ({
    ...metadata,
    provider: "responses",
    generationId,
    responseHash,
    id: randomUUID(),
    requestAttempt,
    operation: requestAttempt === 1 ? "generate" : "responses.poll",
    accounting: requestAccounting(
      {
        status: requestAttempt === 1 ? "in_progress" : "completed",
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 25 },
          output_tokens: output,
          total_tokens: 100 + output,
          ...extra
        }
      },
      { ...metadata, provider: "responses" },
      prices
    )
  });
  const rows = [row(1, 0), row(2, 5), row(3, 17), row(4, 23, { total_tokens: 500 })];
  const expected = accountRequests(rows);
  assert.equal(expected.requests, 1);
  assert.equal(expected.output, 17);
  assert.equal(expected.cost, (75 * 2 + 25 * 0.5 + 17 * 10) / 1e6);
  for (const order of [
    [3, 2, 1, 0],
    [0, 3, 1, 2],
    [1, 3, 0, 2],
    [2, 0, 3, 1]
  ])
    assert.deepEqual(accountRequests(order.map(i => rows[i])), expected);
  assert.equal(accountRequests([rows[1], { ...rows[2], responseHash: "8".repeat(64) }]).requests, 2);
});

test("the last finisher wins a fork, nested self time is exclusive and remote clocks cannot win", () => {
  const span = (id, kind, parent, startMs, endMs, worker = "backend", attempt = 1) => ({
    id,
    kind,
    parent,
    startMs,
    endMs,
    worker,
    attempt,
    logicalId: id,
    durationMs: endMs - startMs
  });
  const input = [
    span("one", "job", null, 0, 100),
    span("begin", "checkpoint", "one", 1, 10),
    span("early", "generation", "one", 11, 90),
    span("late", "judge", "one", 30, 95, "judge"),
    span("remote", "sandbox", "late", 1500000, 99999999, "judge"),
    span("nested", "collect", "late", 35, 85),
    span("download", "download", "nested", 39, 83),
    span("two", "job", null, 1, 21, "backend", 2),
    span("end", "tool", "two", 2, 21, "backend", 2)
  ];
  const path = dependencyPath(input.reverse(), 2);
  assert.equal(path.wallMs, 120);
  assert.equal(path.serviceMs, 9 + 79 + 65 + 19);
  assert.equal(path.criticalPathMs, 9 + 65 + 19);
  assert.equal(path.unattributedMs, 27);
  assert.equal(path.slowest.id, "download");
  assert.deepEqual(
    path.criticalPath.map(item => [item.id, item.durationMs]),
    [
      ["begin", 9],
      ["late", 15],
      ["nested", 6],
      ["download", 44],
      ["end", 19]
    ]
  );
  assert.equal(path.criticalPath.reduce((n, item) => n + item.durationMs, 0) + path.unattributedMs, path.wallMs);
  assert.equal(dependencyPath(input, 3).wallMs, null);
  assert.equal(dependencyPath([...input, span("broken", "download", "gone", 0, 1)]).broken, true);
  assert.equal(dependencyPath([]).serviceMs, null);
  const empty = jobMetrics({ input: { features: { dispatch: 1 } }, state: {} });
  for (const phases of [empty.phases, diagnosticMetrics(empty).phases]) {
    assert.deepEqual(phases.compilations, { fresh: null, reused: null });
    assert.deepEqual(phases.seedRuns, { fresh: null, reused: null });
  }
});

test("unseen claims, unfinished batches, missing worker telemetry, orphan parents and drops never look complete", async () => {
  const id = randomUUID(),
    spans = [];
  await traceJob(
    id,
    1,
    s => spans.push(s),
    () => measure("tool", {}, async () => {})
  );
  const view = (rows, options) => measurements(id, rows, [], options);
  assert.equal(view([event(spans)]).complete, true);
  assert.equal(view([event(spans)], { attempts: 2 }).complete, false);
  const missing = event(spans);
  Object.assign(missing.payload, { traceId: spans.at(-1).id, sequence: 2 });
  assert.equal(view([missing]).complete, false);
  const orphan = event([{ ...spans[0], parent: randomUUID() }, spans.at(-1)]);
  assert.equal(view([orphan]).interrupted, true);
  const dropped = event(spans);
  dropped.payload.omitted = 3;
  assert.equal(view([dropped]).complete, false);
  const failed = [];
  await assert.rejects(
    traceJob(
      id,
      1,
      s => failed.push(s),
      () =>
        measure("judge", {}, async () => {
          throw new AiError("SANDBOX_TIMEOUT");
        })
    ),
    /TIMEOUT/
  );
  assert.equal(view([event(failed)]).complete, false);
  assert.equal(view([event(failed)]).counters.missingTelemetry, 1);
});

test("query attribution matches each callback across overlapping contexts, including untraced traffic", async () => {
  const subscriber = new AiQuerySubscriber(),
    queryRunner = {},
    jobs = [];
  const select = query => ({ query, queryRunner, parameters: [randomUUID()] });
  const ordinary = select("SELECT ?"),
    first = select("SELECT ?"),
    second = select("UPDATE t SET value=?");
  subscriber.beforeQuery(ordinary);
  const enter = async event =>
    traceJob(
      randomUUID(),
      1,
      span => jobs.push(span),
      async () => subscriber.beforeQuery(event)
    );
  await enter(first);
  await enter(second);
  subscriber.afterQuery({ ...second, rawResults: { affectedRows: 7 } });
  subscriber.afterQuery({ ...ordinary, rawResults: [1, 2, 3, 4] });
  subscriber.afterQuery({ ...first, rawResults: [1, 2] });
  assert.deepEqual(
    jobs.map(job => [job.rows, job.statements, job.sqlBytes]),
    [
      [2, 1, Buffer.byteLength(first.query)],
      [7, 1, Buffer.byteLength(second.query)]
    ]
  );
});

test("job detail validates opt-in, retains counts on summaries and exports only authorized bounded detail", async () => {
  const { validateSync } = require("class-validator");
  const { AiJobDetailDto } = require("./ai.dto.ts");
  const { AiJobViewService } = require("./ai-job-view.service.ts");
  const { AiJobEventEntity } = require("./observability/ai-job-event.entity.ts");
  const id = randomUUID();
  const validate = includeSpans => validateSync(Object.assign(new AiJobDetailDto(), { id, includeSpans }));
  for (const flag of [undefined, true, false]) assert.equal(validate(flag).length, 0);
  for (const flag of ["1", "false", 1, null, {}]) assert(validate(flag).length);
  const spans = [];
  await traceJob(
    id,
    1,
    s => spans.push(s),
    async () => {
      for (let i = 0; i < 280; i++) await measure("judge", { role: "qualify" }, async () => {});
    }
  );
  const events = [];
  for (let i = 0; i < spans.length; i += 64) events.push(event(spans.slice(i, i + 64)));
  const job = {
    id,
    ownerId: 2,
    status: "completed",
    attempt: 1,
    revision: 10,
    action: "testdata",
    state: {},
    input: { count: 20 },
    createdAt: new Date(),
    updatedAt: new Date(),
    step: "completed",
    progress: 100
  };
  let reads = 0;
  const service = Object.assign(Object.create(AiJobViewService.prototype), {
    db: {
      hasMetadata: t => t === AiJobEventEntity,
      getRepository: t => ({
        find: async () => {
          if (t === AiJobEventEntity) {
            reads++;
            return events;
          }
          return [];
        }
      })
    },
    administrator: async () => {},
    deployment: async () => ({}),
    authorizedJob: async user => {
      if (user.id !== job.ownerId) throw new AiError("NO_SUCH_JOB");
      return structuredClone(job);
    },
    coordinator: { assertJobAccess: async () => {}, canReadEvidence: async () => true, assertEvidenceAccess: async () => {} },
    workflow: { retryOptions: () => [], repairRoles: () => [] },
    problemRows: async () => new Map(),
    usage: {
      jobTotals: async () => new Map(),
      generations: async () => [],
      generationCounts: async () => ({}),
      recentFailures: async () => [],
      stageTotals: async () => new Map()
    }
  });
  const user = { id: 2 };
  for (const includeSpans of [true, false]) {
    assert.deepEqual(await service.detail(user, { id, includeSpans, ifRevision: 10 }), {
      unchanged: true,
      id,
      revision: 10
    });
    await assert.rejects(service.detail({ id: 4 }, { id, includeSpans, ifRevision: 10 }), /NO_SUCH_JOB/);
  }
  assert.equal(reads, 0);
  const compact = (await service.detail(user, { id })).measurements;
  const detail = (await service.detail(user, { id, includeSpans: true })).measurements;
  const output = (await service.exportDiagnostic(user, id)).detail.measurements;
  for (const [key, omitted, expected, cap] of [
    ["spans", "spansOmitted", 281, 256],
    ["operations", "operationsOmitted", 280, 128],
    ["criticalPath", "pathOmitted", 280, 256]
  ]) {
    assert(!Object.hasOwn(compact, key));
    assert.equal(compact[omitted], expected);
    assert.equal(detail[key].length, cap);
    assert.equal(detail[omitted], expected - cap);
    assert.equal(output[key].items.length, cap);
  }
  // Approval and out-of-band edits leave the job revision unchanged. A persisted projection can predate either.
  job.state = { testdataManifestId: randomUUID(), generated: { count: 20 }, caseAllocation: { count: 20 } };
  job.projection = { activated: 99 };
  for (const [state, activated] of [["pending",0],["active",20],["superseded",0],["unknown",null]]) {
    const publication = {state,activated};
    service.workflow.publications = async () => new Map([[id,{publication,reference:"private-digest"}]]);
    const view = await service.detail(user,{id,ifRevision:10});
    assert.equal(view.unchanged,false);
    assert.deepEqual(view.counters.cases,{requested:20,planned:20,generated:20,qualified:20,activated});
    for (const surface of [view,view.job.result,view.summary,(await service.exportDiagnostic(user,id)).detail])
      assert.deepEqual(surface.publication,publication);
    assert(!JSON.stringify(view).includes("private-digest"));
  }
  const origin = {
    judge: "uoj",
    problemKey: "123",
    canonicalUrl: "https://uoj.ac/problem/123",
    retrievedAt: new Date().toISOString()
  };
  job.state = { importOrigin: { ...origin, parserVersion: "uoj/1", statementDigest: "a".repeat(64) } };
  assert(!("importOrigin" in (await service.detail(user, { id }))));
  job.action = "import";
  assert.deepEqual((await service.detail(user, { id })).importOrigin, origin);
  assert(!("importOrigin" in (await service.detail(user, { id }, true))));
  assert(!JSON.stringify(await service.exportDiagnostic(user, id)).includes(origin.canonicalUrl));
  await assert.rejects(service.detail({ id: 4 }, { id }), /NO_SUCH_JOB/);
  delete job.state.importOrigin;
  assert(!("importOrigin" in (await service.detail(user, { id }))));
});

test("one bounded writer sheds excess batches with omission counts and stops promptly under backpressure", async () => {
  const { promise, resolve } = Promise.withResolvers();
  const sent = [],
    db = {},
    jobId = randomUUID();
  let active = 0,
    peak = 0;
  const writer = new TraceWriter(async entry => {
    peak = Math.max(++active, peak);
    await promise;
    sent.push(entry);
    active--;
  });
  for (let i = 0; i < 500; i++)
    writer.enqueue({ db, jobId, kind: "trace", payload: { version: 1, final: false, spans: [{ id: i }], omitted: 0 } });
  assert.equal(sent.length, 0);
  assert.equal(await writer.flush(15), false);
  assert.equal(peak, 1);
  resolve();
  assert.equal(await writer.flush(1000), true);
  assert.equal(sent.length, 128);
  assert.equal(
    sent.reduce((n, b) => n + b.payload.omitted, 0),
    372
  );
  assert.equal(peak, 1);
  const never = new TraceWriter(async () => new Promise(() => {}));
  never.enqueue(sent[0]);
  await Promise.race([
    never.shutdown(20),
    new Promise((_, reject) => setTimeout(() => reject(Error("shutdown blocked")), 250).unref())
  ]);
});

function writerDouble(t, write) {
  const { EventEmitter } = require("node:events");
  const db = {
    hasMetadata: () => true,
    options: { type: "mariadb", database: "unit" },
    getMetadata: () => ({ tableName: "ai_job_event" }),
    getRepository: () => ({ countBy: () => write("COUNT"), insert: () => write("INSERT") })
  };
  const closed = [];
  t.mock.method(require("mysql2"), "createConnection", options => {
    assert.equal(options.connectTimeout, 250);
    const connection = Object.assign(new EventEmitter(), {
      promise: () => ({
        query: async ({ timeout, sql }, values) => {
          assert.equal(timeout, 250);
          return await write(sql, values);
        }
      }),
      destroy() {},
      stream: { destroy: () => closed.push(connection) }
    });
    return connection;
  });
  return { db, closed };
}

for (const fault of ["stalled", "failing"])
  test(fault + " telemetry never delays a job, delivery, cancellation or post-approval invalidation", async t => {
    const { AiExecutionService } = require("./ai-execution.service.ts");
    const { AiTestdataManifestService } = require("./ai-testdata-manifest.service.ts");
    const { AiJobEntity } = require("./ai.entity.ts");
    // A suspended event loop cannot expire the writer deadline and mask a
    // dependency on the stalled telemetry connection.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const waiting = Promise.withResolvers(),
      entered = Promise.withResolvers();
    const { db, closed } = writerDouble(t, async sql => {
      entered.resolve();
      if (fault === "stalled") await waiting.promise;
      throw Error("offline");
    });
    const job = {
      id: randomUUID(),
      attempt: 1,
      ownerId: 7,
      problemId: 2,
      status: "running",
      state: {},
      input: { count: 10 },
      runToken: randomUUID(),
      step: "queued"
    };
    const within = work =>
      Promise.race([
        work,
        // Every application dependency is an in-memory double. The writer
        // starts next turn and must still be waiting when work finishes.
        new Promise((_, reject) => setImmediate(() => setImmediate(() => reject(Error("application blocked on telemetry")))))
      ]);
    let executed = false,
      stopped = false,
      cancelledUpstream = false;
    const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), {
      db,
      jobs: { findOneBy: async () => job, update: async () => ({ affected: 1 }) },
      assertJob: async () => {},
      recordAiAudit: async () => {},
      withRuntime: (_owner, _job, run) => run(),
      workflow: {
        execute: async () => {
          executed = true;
        }
      },
      cancelRun: () => {
        stopped = true;
      },
      cancelProviderWork: async () => {
        cancelledUpstream = true;
      }
    });
    const delivery = Object.assign(Object.create(AiExecutionService.prototype), {
      connection: db,
      prepareTask: async () => ({ taskId: "delivered" })
    });
    const getRepository = db.getRepository;
    db.getRepository = type =>
      type.name === "AiExecutionEntity"
        ? { findOneBy: async () => ({ jobId: job.id, createdAt: new Date() }) }
        : getRepository();
    const problem = { id: job.problemId };
    const snapshot = { id: problem.id, samples: [] };
    const row = {
      id: randomUUID(),
      state: "pending",
      jobId: job.id,
      problemId: job.problemId,
      evidence: { baseVersion: 3 },
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 20000),
      base: require("./ai-testdata-plan.ts").publicationBase(snapshot, [], problem),
      digest: "proof"
    };
    job.state.testdataManifestId = row.id;
    db.manager = { findOne: async type => (type === AiJobEntity ? job : row), existsBy: async () => true };
    let installed = false,
      invalidated = false;
    const manifest = Object.assign(Object.create(AiTestdataManifestService.prototype), {
      db,
      locked: work => work({ ...db.manager, existsBy: async () => false }),
      current: async () => ({ problem, rows: [], snapshot }),
      owner: async () => ({ id: 7 }),
      coordinator,
      privileges: { userHasPrivilege: async () => false },
      scores: { review: async () => ({ comparisons: { status: "none" }, scoreChanges: { inspected: 0, changed: 0, rows: [] } }) },
      install: async () => {
        installed = true;
        row.state = "approved";
      },
      flushInvalidation: async id => {
        assert.equal(id, row.id);
        invalidated = true;
      }
    });
    try {
      await within(coordinator.runJob(job));
      assert(executed);
      await within(entered.promise);
      assert.deepEqual(await within(delivery.getTaskToBeSentToJudgeByTaskId(randomUUID(), 0)), { taskId: "delivered" });
      await within(coordinator.cancel({ id: 7 }, job.id));
      assert(stopped && cancelledUpstream);
      const candidate = await within(manifest.candidate({ id: 7 }, job.id, "approve", "proof"));
      assert.equal(candidate.candidate.state, "approved");
      assert(installed && invalidated);
    } finally {
      waiting.resolve();
      assert.equal(await traceWriter.flush(1500), true);
    }
    assert.ok(closed.length >= 4);
  });

test("the dedicated write connection enforces a deadline and discards a failed session", async t => {
  const { db, closed } = writerDouble(t, async () => new Promise(() => {}));
  await assert.rejects(persistBatch({ db, jobId: randomUUID(), kind: "trace", payload: { spans: [] } }), /stopped/);
  assert.equal(closed.length, 1);
});

test("a terminal root on the batch boundary closes the sequence exactly once", async t => {
  const events = [];
  t.mock.method(traceWriter, "write", async row => events.push(row));
  const job = { id: randomUUID(), attempt: 1 };
  await withJobEvents({ hasMetadata: () => true }, job, async () => {
    for (let i = 0; i < 63; i++) await measure("tool", {}, async () => {});
  });
  assert.equal(await traceWriter.flush(1000), true);
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.final, true);
  assert.equal(measurements(job.id, events, [], { attempts: 1 }).complete, true);
  const onlyLoss = measurements(job.id, [{ payload: { version: 1, final: false, spans: [], omitted: 7 } }], [], {
    attempts: 1
  });
  assert.equal(onlyLoss.omitted, 7);
  assert.equal(onlyLoss.complete, false);
  assert.equal(onlyLoss.wallMs, null);
});

test("decreasing response totals keep the settled high water in both arrival orders and invalidate pricing", async t => {
  const previous = process.env.LLMOJ_AI_PRICE_TABLE;
  process.env.LLMOJ_AI_PRICE_TABLE = prices;
  t.after(() => {
    if (previous === undefined) delete process.env.LLMOJ_AI_PRICE_TABLE;
    else process.env.LLMOJ_AI_PRICE_TABLE = previous;
  });
  for (const order of [
    [2, 3],
    [3, 2]
  ]) {
    const jobId = randomUUID(),
      generationId = randomUUID(),
      rows = [];
    const repository = {
      insert: async row => rows.push(structuredClone(row)),
      find: async ({ where }) => rows.filter(row => Object.entries(where).every(([k, v]) => row[k] === v))
    };
    const db = {
      transaction: fn => fn({ findOne: async () => ({}), getRepository: () => repository }),
      getRepository: () => ({ increment: async () => {} })
    };
    const runtime = new AiUsageService(db, repository, {}).context(1, jobId);
    for (const requestAttempt of order) {
      const output_tokens = requestAttempt === 2 ? 17 : 5;
      await withAiRuntime(runtime, () =>
        meterProviderRequest(
          { ...metadata, provider: "responses", operation: "responses.poll", requestAttempt, generationId },
          async () => ({
            data: {
              id: "resp_known",
              object: "response",
              status: "completed",
              usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 25 }, output_tokens }
            }
          })
        )
      );
    }
    assert.ok(rows.every(row => row.accounting.cost > 0));
    assert.equal(new Set(rows.map(row => row.responseHash)).size, 1);
    const settled = rows.reduce((sum, row) => sum + (row.outputTokens ?? 0), 0);
    assert.equal(settled, 17);
    const result = accountRequests(rows);
    assert.equal(result.output, settled);
    assert.equal(result.complete, false);
    assert.equal(result.covered, 0);
    assert.equal(result.cost, null);
    assert.deepEqual(
      rows.map(r => r.accounting.normalized.output),
      order.map(n => (n === 2 ? 17 : 5))
    );
  }
});

test("a missing billable search invalidates spending even with MCP setup and a priced generation", async () => {
  for (const operation of ["tools/call", "search"]) {
    const jobId = randomUUID(),
      spans = [],
      rows = [];
    const search = { target: "search", provider: operation === "search" ? "tavily" : "mcp", operation };
    await traceJob(
      jobId,
      1,
      span => spans.push(span),
      () =>
        withAiRuntime({ ownerId: 1, jobId, record: async () => {} }, async () => {
          for (const request of [metadata, { ...search, operation: "initialize" }, search]) {
            const usage =
              request === metadata
                ? { input_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 2 }
                : { credits: 1 };
            await meterProviderRequest(request, async () => ({ data: { usage } }));
            rows.push({ id: randomUUID(), ...request, accounting: requestAccounting({ usage }, request, prices) });
          }
        })
    );
    const complete = measurements(jobId, [event(spans)], rows).accounting;
    assert.equal(complete.complete, true);
    assert.equal(complete.requests, 2);
    assert.equal(complete.searchCredits, 1);
    assert.ok(complete.cost > 0);
    const missing = measurements(jobId, [event(spans)], rows.slice(0, 2)).accounting;
    assert.equal(missing.complete, false);
    assert.equal(missing.truncated, true);
    for (const key of ["input", "output", "searchCredits", "cost"]) assert.equal(missing[key], null);
  }
});

test("identical parameterless SQL callbacks preserve driver order across traced and untraced requests", async () => {
  for (const tracedFirst of [true, false]) {
    const subscriber = new AiQuerySubscriber(),
      jobs = [];
    const statement = { queryRunner: {}, query: "SELECT 1" };
    const traced = () =>
      traceJob(
        randomUUID(),
        1,
        span => jobs.push(span),
        async () => subscriber.beforeQuery(statement)
      );
    if (tracedFirst) await traced();
    subscriber.beforeQuery(statement);
    if (!tracedFirst) await traced();
    subscriber.afterQuery({ ...statement, rawResults: [1] });
    subscriber.afterQuery({ ...statement, rawResults: [1, 2, 3] });
    assert.equal(jobs[0].rows, tracedFirst ? 1 : 3);
    assert.equal(jobs[0].statements, 1);
  }
});

test("checkpoint bytes count the driver's immutable JSON parameter in standalone and transactional saves", async () => {
  const job = { id: randomUUID(), input: { count: 10 }, state: { value: "题" }, step: "queued", attempt: 1 };
  const subscriber = new AiQuerySubscriber(),
    coordinator = Object.create(AiJobCoordinator.prototype),
    spans = [];
  coordinator.assertJob = async () => {};
  let expected = 0;
  const write = async (_, change) => {
    change.state.stage = { status: "running" };
    const serialized = JSON.stringify(change.state);
    expected += Buffer.byteLength(serialized);
    const event = {
      queryRunner: {},
      query: "UPDATE `ai_job` SET `problemId` = ?, `state` = ?, `projection` = ? WHERE `id` = ?",
      parameters: [1, serialized, "{}", job.id]
    };
    subscriber.beforeQuery(event);
    change.state.stage = {
      status: "completed",
      outputBytes: 534,
      finishedAt: "2026-12-24T14:00:00.000Z",
      durationMs: 100
    };
    assert.equal(Buffer.byteLength(JSON.stringify(change.state)) - Buffer.byteLength(serialized), 77);
    subscriber.afterQuery({ ...event, rawResults: { affectedRows: 1 } });
    return { affected: 1 };
  };
  coordinator.jobs = { update: write };
  const manager = { update: (_, where, change) => write(where, change) };
  await traceJob(
    job.id,
    1,
    span => spans.push(span),
    async () => {
      await coordinator.checkpoint(job, "testdata.plan", 10);
      await coordinator.saveInTransaction(manager, job, { state: job.state, problemId: 1 });
    }
  );
  assert.equal(measurements(job.id, [event(spans)], []).counters.stateBytes, expected);
  assert(!JSON.stringify(spans).includes("题"));
});

test("a lost first batch counts the writer's omissions once and the sequence gap separately", async () => {
  const jobId = randomUUID(),
    spans = [];
  await traceJob(
    jobId,
    1,
    span => spans.push(span),
    async () => {}
  );
  const events = [1, 2, 3].map(sequence => ({
    payload: {
      version: 1,
      sequence,
      traceId: spans[0].id,
      final: sequence === 3,
      omitted: sequence === 1 ? 64 : 0,
      spans: sequence === 3 ? spans : []
    }
  }));
  const summary = measurements(jobId, events, []);
  assert.equal(summary.omitted, 64);
  assert.equal(summary.sequenceGaps, 1);
  assert.equal(summary.complete, false);
  events[0].payload.omitted = 0;
  assert.equal(measurements(jobId, events, []).complete, false);
});

test("two delivered leases count late work without accepting stale results or duplicate acknowledgements", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10 });
  const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
  const { JudgeGateway } = require("../judge/judge.gateway.ts");
  const { AiExecutionService } = require("./ai-execution.service.ts");
  const protocol = require("@libreoj/judge-protocol");
  const jobId = randomUUID(),
    taskId = randomUUID(),
    operationKey = "b".repeat(64);
  const execution = { jobId, taskId, operationKey, operation: "generate", state: "Running", createdAt: new Date() };
  const transfers = [];
  const taskMeta = { taskId, type: "AiExecution" };
  const events = [],
    clients = new Map();
  t.mock.method(traceWriter, "write", async row => events.push(row));
  const queueSeconds = [];
  const record = { ...taskMeta, fence: 0, priority: 0, createdAt: new Date(), availableAt: new Date() };
  const db = {
    hasMetadata: () => true,
    getRepository: () => ({ findOneBy: async () => execution }),
    query: async sql => {
      if (sql.includes(" AS remainingUs")) return [{ remainingUs: 60000000 }];
      if (sql.includes("WHERE state = ?")) assert.match(sql, /^SELECT .*\bavailableAt\b.* FROM judge_job/);
      return [{ ...record }];
    },
    transaction: async (_, fn) =>
      fn({
        findOne: async (entity, { where, lock }) => {
          assert.equal(entity.name, "AiExecutionEntity");
          assert.equal(lock.mode, "pessimistic_write");
          return where.taskId === taskId && where.state.value.includes(execution.state) ? execution : null;
        },
        insert: async (entity, rows) => {
          assert.equal(entity.name, "AiVerificationReceiptEntity");
          transfers.push(...rows);
        },
        update: async (_type, _where, changes) => {
          Object.assign(execution, changes);
          return { affected: 1 };
        }
      })
  };
  const service = Object.assign(Object.create(AiExecutionService.prototype), {
    connection: db,
    collectFiles: async () => ({}),
    prepareTask: async () => ({ ...taskMeta, extraInfo: {} })
  });
  const queue = Object.assign(Object.create(JudgeQueueService.prototype), {
    connection: db,
    agingTurns: new Map(),
    taskServices: new Map([["AiExecution", service]]),
    metricJudgeTaskQueueTime: { observe: (_, seconds) => queueSeconds.push(seconds) },
    lease: async (_, fence, owner) => {
      Object.assign(record, { fence, state: "Leased", leaseOwner: owner.connectionId, unfinishedLeases: fence - 1 });
      return true;
    },
    endLease: async (_manager, _id, fence, owner, state, _outcome, updates) => {
      assert.equal(fence, record.fence);
      assert.equal(owner, record.leaseOwner);
      Object.assign(record, updates, { state });
      return true;
    }
  });
  const gateway = Object.assign(Object.create(JudgeGateway.prototype), {
    judgeQueueService: queue,
    mapSessionIdToJudgeClient: clients,
    mapTaskIdToSocket: new Map(),
    checkConnection: async client => client.connected
  });
  const deliver = async id => {
    const client = {
      id: "socket-" + id,
      connected: true,
      emit(name, _, task) {
        if (name === "task") assert.deepEqual(task, { ...taskMeta, extraInfo: {} });
      }
    };
    const state = {
      judgeClient: { id, name: "fixture" },
      judgeRuntimeId: Promise.resolve(id),
      preparing: new Map(),
      assignedTasks: new Map(),
      claimFinished: Promise.resolve(),
      preparing: new Map(),
      empty: new Map(),
      pendingReleases: new Map(),
      capabilities: {
        taskTypes: ["AiExecution"],
        protocolVersion: protocol.AI_EXECUTION_PROTOCOL_VERSION,
        aiCapabilities: protocol.AI_RUNNER_CAPABILITIES,
        consumerThreads: 2,
        executionSlots: 2,
        aiExecutionSlots: 1,
        aiQualityPolicyVersions: [protocol.AI_QUALITY_POLICY_VERSION],
        aiReceiptVersions: [protocol.AI_RECEIPT_VERSION]
      }
    };
    clients.set(client.id, state);
    await gateway.onConsumeTask(client, 0);
    assert.equal(state.preparing.size, 0);
    assert.equal(state.assignedTasks.get(taskId)?.fence, id);
    return progress => gateway.onProgress(client, { taskMeta, progress });
  };
  const report = count => {
    const row = { count, failed: 0, startMs: 0, endMs: 1, elapsedMs: 1, bytes: 0, cpuMs: 0, memoryBytes: 0 };
    return {
      finished: true,
      status: "Complete",
      files: [],
      result: {},
      fence: 500,
      leaseCount: 0,
      telemetry: {
        version: 1,
        attemptId: randomUUID(),
        startedAt: Date.now(),
        series: [
          { ...row, kind: "freshBuild" },
          { ...row, kind: "sandbox", cpuMs: count * 10, memoryBytes: count * 250 },
          { ...row, kind: "upload", bytes: count * 100 },
          { ...row, kind: "download", bytes: count * 50 }
        ]
      }
    };
  };
  t.mock.timers.tick(10);
  const lost = await deliver(1);
  t.mock.timers.tick(60000);
  record.availableAt = new Date();
  t.mock.timers.tick(5);
  const winner = await deliver(2);
  assert.deepEqual(queueSeconds, [0.01, 0.005]);
  const second = report(1);
  assert.equal(await winner(second), true);
  assert.equal(await winner(second), true);
  assert.equal(transfers.length, 1);
  assert.equal(execution.result.fence, 2);
  assert.equal(execution.result.leaseCount, 2);
  assert.deepEqual(transfers.map(row => row.attemptId), [second.telemetry.attemptId]);
  const job = {
    id: jobId,
    input: { features: { dispatch: 1 } },
    state: { measuredWork: { compilations: { fresh: 1, reused: 0 } } }
  };
  await withJobEvents(db, job, () =>
    measure("judge", { logicalId: operationKey }, () => service.collect(job, {}, execution, "new"))
  );
  assert.equal(jobMetrics(job).phases.compilations.fresh, null);
  const view = async () => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await traceWriter.flush(1000), true);
    return measurements(jobId, events, [], { includeSpans: true });
  };
  const missing = await view();
  assert.equal(missing.counters.remoteQueue, 2);
  assert.equal(missing.complete, false);
  assert.equal(missing.counters.missingTelemetry, 1);
  for (const key of ["freshBuild", "cpuMs", "peakMemoryBytes", "uploadBytes", "downloadBytes"])
    assert.equal(missing.counters[key], null);
  const noFirstBatch = events.filter(
    event =>
      !event.payload.spans.some(span => span.kind === "remoteQueue" && span.leaseId !== missing.operations[0].leaseId)
  );
  assert.equal(measurements(jobId, noFirstBatch, []).counters.freshBuild, null);
  const late = report(2);
  assert.equal(await lost(late), false);
  assert.equal(await lost(late), false);
  assert.equal(execution.result.telemetry.attemptId, second.telemetry.attemptId);
  assert.deepEqual(
    transfers.map(row => row.attemptId),
    [second.telemetry.attemptId]
  );
  assert.equal(transfers[0].summary.counts.upload.bytes, 100);
  const complete = await view();
  assert.equal(complete.complete, true);
  assert.equal(complete.durationsMs.remoteQueue, 15);
  assert.deepEqual(
    complete.spans.filter(s => s.kind === "remoteQueue").map(s => [s.leaseFence, s.startedAt, s.endedAt]),
    [
      [1, 10, 20],
      [2, 60020, 60025]
    ]
  );
  assert.equal(complete.operations.length, 2);
  assert.equal(new Set(complete.operations.map(s => s.leaseId)).size, 2);
  assert.deepEqual(
    new Set(complete.operations.map(s => s.attemptId)),
    new Set([late.telemetry.attemptId, second.telemetry.attemptId])
  );
  assert.equal(complete.counters.freshBuild, 3);
  assert.equal(complete.counters.cpuMs, 30);
  assert.equal(complete.counters.peakMemoryBytes, 500);
  assert.equal(complete.counters.uploadBytes, 300);
  assert.equal(complete.counters.downloadBytes, 150);
  assert(!JSON.stringify(complete).includes(taskId));
  const old = structuredClone(events.map(({ payload }) => ({ payload })));
  const retry = old.flatMap(row => row.payload.spans).find(s => s.kind === "remoteQueue" && s.leaseFence === 2);
  delete retry.leaseFence;
  retry.startedAt = 10;
  retry.durationMs = retry.endedAt - retry.startedAt;
  const historical = measurements(jobId, old, [], { includeSpans: true });
  assert.equal(historical.complete, false);
  assert.equal(historical.durationsMs.remoteQueue, null);
  assert.equal(historical.counters.freshBuild, 3);
  assert(!historical.spans.some(s => s.id === retry.id));
  for (const row of old) for (const span of row.payload.spans) delete span.leaseId;
  assert.equal(measurements(jobId, old, []).counters.freshBuild, null);
});

test("missing requeue time withholds the entire wait without losing either physical delivery", async t => {
  const { observeAssignment } = require("./observability/remote.ts");
  const db = { hasMetadata: () => true };
  const execution = {
    jobId: randomUUID(),
    taskId: randomUUID(),
    operationKey: "a".repeat(64),
    createdAt: new Date(10)
  };
  const events = [];
  t.mock.method(traceWriter, "write", async row => events.push(row));
  for (const observation of [
    { fence: 1, queuedAt: new Date(10) },
    { fence: 2, queuedAt: null }
  ]) {
    observeAssignment(db, observation, execution);
    observation.delivered();
    const telemetry = await traceInvocation(async () => {
      await timed("freshBuild", async () => {});
      return judgeTelemetry();
    });
    observation.report({ finished: true, telemetry });
  }
  await withJobEvents(db, { id: execution.jobId }, async () => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await traceWriter.flush(1000), true);
  const result = measurements(execution.jobId, events, [], { includeSpans: true });
  assert.equal(result.complete, false);
  assert.equal(result.counters.remoteQueue, 2);
  assert.equal(result.durationsMs.remoteQueue, null);
  assert.deepEqual(
    result.spans.filter(s => s.kind === "remoteQueue").map(s => s.leaseFence),
    [1]
  );
  assert.equal(result.counters.freshBuild, 2);
  assert.equal(result.counters.missingTelemetry, undefined);
});

test("jobDetail declares a closed metrics-only administrator variant in its actual Swagger component", async () => {
  const { Module } = require("@nestjs/common");
  const { NestFactory } = require("@nestjs/core");
  const { SwaggerModule, DocumentBuilder } = require("@nestjs/swagger");
  const { AiController } = require("./ai.controller.ts");
  class FixtureModule {}
  Module({
    controllers: [AiController],
    providers: Reflect.getMetadata("design:paramtypes", AiController).map(token => ({ provide: token, useValue: {} }))
  })(FixtureModule);
  const app = await NestFactory.create(FixtureModule, { logger: false, abortOnError: false });
  let document;
  try {
    document = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle("Fixture").build());
  } finally {
    await app.close();
  }
  const schemas = document.components.schemas;
  const response = document.paths["/ai/jobDetail"].post.responses["201"];
  assert.equal(response.content["application/json"].schema.$ref, "#/components/schemas/AiJobDetailResponseDto");
  const detail = schemas.AiJobDetailResponseDto;
  assert.equal(detail.properties.publication.$ref, "#/components/schemas/AiPublicationDto");
  assert(schemas.AiPublicationDto.properties.state.enum.includes("superseded"));
  assert.equal(schemas.AiPublicationDto.properties.activated.nullable, true);
  assert.equal(detail.properties.importOrigin.$ref, "#/components/schemas/AiImportOriginDto");
  assert.deepEqual(Object.keys(schemas.AiImportOriginDto.properties).sort(), [
    "canonicalUrl",
    "judge",
    "problemKey",
    "retrievedAt"
  ]);
  assert.equal(detail.properties.translationReview.$ref, "#/components/schemas/AiTranslationReviewDto");
  assert.equal(detail.properties.testDataWithheld.type,"boolean");
  assert(!detail.required?.includes("testDataWithheld"));
  assert.equal(schemas.AiTranslationReviewDto.properties.changes.items.$ref, "#/components/schemas/AiTranslationChangeDto");
  assert.equal(schemas.AiImportPreflightResponseDto.properties.attachmentReview.$ref, "#/components/schemas/AiAttachmentReviewDto");
  assert.equal(schemas.AiAttachmentReviewDto.properties.entries.items.$ref, "#/components/schemas/AiAttachmentEntryDto");
  assert.deepEqual(schemas.AiAttachmentEntryDto.properties.kind.enum, [
    "public_attachment", "public_header", "private_helper", "validation_pair", "unknown"
  ]);
  assert.ok(detail.oneOf.some(v => v.$ref === "#/components/schemas/AiJobAdministratorDetailDto"));
  const admin = schemas.AiJobAdministratorDetailDto;
  assert.equal(admin.additionalProperties, false);
  const required = ["id", "metrics", "revision", "unchanged"];
  assert.deepEqual(Object.keys(admin.properties).sort(), required);
  assert.deepEqual(admin.required.sort(), required);
  assert.deepEqual(admin.properties.unchanged, { type: "boolean", enum: [false] });
  assert.equal(admin.properties.metrics.nullable, true);
  assert.deepEqual(admin.properties.metrics.allOf, [{ $ref: "#/components/schemas/AiJobMetricsDto" }]);
  assert.equal(schemas.AiMeasurementsDto.properties.sequenceGaps.type, "number");
  assert.equal(schemas.AiSpanDto.properties.leaseFence.type, "number");
  assert.equal(schemas.AiMeasurementsDto.properties.counters.additionalProperties.nullable, true);
});

test("import reporting keeps billing, retry counts and completion distinct with bounded labels", async () => {
  const { importSnapshot, importRoute, importCounts, registerImportMetrics } = require("./observability/imports.ts");
  assert.equal(importRoute({ urlMaterial: { judge:"luogu" } }), "luogu");
  assert.equal(importRoute({ image:"private" }), "image");
  const snapshot = importSnapshot({ input:{problemType:"Interaction"},state:{ importRoute:"luogu",
    technical:{protocolMode:"linked_cpp"}, discussionIds:{zh_CN:8,en_US:9} } });
  assert.equal(snapshot.mode,"linked_cpp");
  assert.equal(snapshot.tutorial,1);
  const result = importCounts([
    {...snapshot, attempt:1, status:"completed", draft:1, installed:1, qualified:1, price:2.5, currency:"USD",generations:5},
    {...snapshot, attempt:3, status:"failed", draft:1, installed:1, qualified:1, tutorial:0, generations:9,unreported:1,
      failure:"INVALID_AI_TUTORIAL: private-prose"},
    {mode:"private-source",route:"private-link",attempt:2,status:"completed",price:1,currency:"private-currency",generations:4}
  ]);
  assert(!JSON.stringify(result).includes("private-"));
  const measured = name => result.find(r=>r.route==="luogu"&&r.measure===name)?.value;
  assert.deepEqual(["admitted","attempts","retries","first_pass","tutorial","installed","qualified","llm_cost_USD",
    "generations","unreported","unpriced_jobs","rejected_INVALID_AI_TUTORIAL"].map(measured),
    [2,4,2,1,1,2,2,2.5,14,1,1,1]);
  const recorded=[];
  const observe = registerImportMetrics({gauge:()=>{},counter:()=>({inc:data=>recorded.push(data)})},async()=>[]);
  observe("luogu","linked_cpp",false);
  observe("private-link","private-mode",true,"private-prose");
  assert.deepEqual(recorded,[{route:"luogu",mode:"linked_cpp",kind:"initial",result:"ready"},
    {route:"unknown",mode:"unknown",kind:"revision",result:"UNCLASSIFIED_ERROR"}]);
});
