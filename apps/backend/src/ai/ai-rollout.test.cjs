const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { validateSync } = require("class-validator");
const { plainToInstance } = require("class-transformer");
require("reflect-metadata");
const { AiRolloutService } = require("../../dist/ai/rollout/rollout.service");
const { AiRolloutMonitor } = require("../../dist/ai/rollout/monitor");
const { UpdateAiRolloutDto } = require("../../dist/ai/rollout/rollout.dto");
const { checkActivation, guardPublication } = require("../../dist/ai/rollout/publication");
const { defaults, decide, selectRoute, workClass, rolloutKey } = require("../../dist/ai/rollout/policy");
const { signals, observe, recordOutcome } = require("../../dist/ai/rollout/signals");
const {
  parseAiEnvironment,
  aiSite,
  withSettings,
  captureSettings,
  startAiConfiguration
} = require("../../dist/ai/configuration/site");
const { newJobSettings, admittedModel, recheckControls, runWithJob } = require("../../dist/ai/configuration/job");
const { effectiveLimits } = require("../../dist/ai/model/limits");
const { retentionDays } = require("../../dist/ai/observability/writer");
const { AiModelBudgetEntity } = require("../../dist/ai/ai-model-budget.entity");
const { SettingsEntity } = require("../../dist/settings/settings.entity");
const { UserEntity } = require("../../dist/user/user.entity");
const { AuditLogEntity } = require("../../dist/audit/audit-log.entity");
const { DEFAULT_AI_POLICY: policy } = require("../../dist/settings/ai-policy.service");
const admin = { id: 3, isAdmin: true };

function fixture() {
  const values = new Map(),
    audit = [];
  const manager = {
    connection: { hasMetadata: () => true },
    async findOne(target, options) {
      if (target === UserEntity) return { isAdmin: options.where.id === admin.id };
      const key = options.where.key;
      return values.has(key) ? { key, value: structuredClone(values.get(key)) } : null;
    },
    async findOneBy(target) {
      assert.equal(target, AiModelBudgetEntity);
      return { ledger: { limits: { cost: 0.5 }, entries: [{ reportedCost: 0.9 }] } };
    },
    createQueryBuilder() {
      return {
        insert() {
          return this;
        },
        into() {
          return this;
        },
        values(row) {
          this.row = row;
          return this;
        },
        orIgnore() {
          return this;
        },
        orUpdate() {
          return this;
        },
        async execute() {
          if (!values.has(this.row.key)) values.set(this.row.key, structuredClone(this.row.value));
        }
      };
    },
    async update(target, key, { value }) {
      assert.equal(target, SettingsEntity);
      values.set(key, structuredClone(value));
    },
    async save(target, row) {
      if (row) return this.insert(target, row);
      values.set(target.key, structuredClone(target.value));
    },
    async insert(target, row) {
      assert.equal(target, AuditLogEntity);
      audit.push(row);
    }
  };
  const db = { manager, transaction: async (_, run) => run(manager) };
  return { values, manager, db, first: new AiRolloutService(db), second: new AiRolloutService(db), audit };
}

const update = ({ revision, paused, stopAgent, stopGraph, rules }) => ({
  revision,
  paused,
  stopAgent,
  stopGraph,
  rules
});
const graph = { engine: "graph", agent: true };
test("startup rejects bad names, ranges, policy, budgets and price tables without echoing their values", () => {
  for (const [name, value] of Object.entries({
    ENGINE: "bad",
    EXECUTION: "cloud",
    AGENT_ENABLED: "true",
    SOURCE_REVIEW_BYTES: "20",
    AGENT_MAX_TURNS: "0",
    AGENT_MAX_TOOL_CALLS: "3.2",
    AGENT_MAX_CONTEXT: "-1",
    DEVELOPMENT_CASES: "65",
    TASK_BUDGETS: '{"solve":{"tokens":-1}}',
    VERIFICATION_POLICY: "always",
    MAX_JOB_SECONDS: "604801",
    TRACE_RETENTION: "91",
    ARTIFACT_RETENTION: "0",
    WORKSPACE_QUOTA: "1e3",
    PROVIDER_RETENTION: "keep",
    PRICE_TABLE: '{"date":"bad"}',
    BUILD_RECEIPTS: "",
    ENGINEE: "legacy",
    DISPATCH_IDENTITY: "2"
  })) {
    const key = "LLMOJ_AI_" + name;
    assert.throws(() => parseAiEnvironment({ [key]: value }), new RegExp(key));
  }
  const defaults = parseAiEnvironment({});
  assert.equal(defaults.features.sourceReviewBytes, 49152);
  assert.equal(defaults.features.sharedQualification, 1);
  assert.equal(defaults.agent, false);
  assert.equal(defaults.engine, "legacy");
  assert.equal(defaults.promotion, true);
  assert.equal(defaults.traceDays, 7);
});
test("all cohorts are stable, class-specific, nested and preserve overrides at 100%", () => {
  const state = defaults(),
    rule = state.rules.find(r => r.work === "data");
  Object.assign(rule, {
    enabled: true,
    sample: graph,
    administrators: { engine: "legacy", agent: false },
    accountIds: [admin.id, 4],
    listed: graph
  });
  let prior = new Set();
  for (const share of [0, 5, 25, 50, 100]) {
    rule.share = share;
    const selected = new Set(
      Array.from({ length: 600 }, (_, i) => i + 5).filter(id => decide(state, { id }, "data").engine === "graph")
    );
    for (const id of prior) assert(selected.has(id));
    if (share) assert(selected.size > prior.size);
    prior = selected;
    assert.equal(decide(state, admin, "data").engine, "legacy");
    assert.equal(decide(state, { id: 4 }, "data", true).agent, true);
    assert.equal(decide(state, { id: 4 }, "tutorial").engine, "legacy");
  }
  assert.equal(prior.size, 600);
  assert.deepEqual(
    ["metadata", "import", "source", "tutorial", "testdata", "verify", "solve"].map(a => workClass(a)),
    ["import", "import", "import", "tutorial", "data", "solve", "solve"]
  );
  assert.equal(workClass("testdata", "Communication"), "protocol");
});
test("two processes see the same saved rules, revisions, pause, audit, stops and manual restart", async () => {
  const { first, second, manager, values, audit } = fixture();
  const wrong = { id: 8, isAdmin: true };
  await assert.rejects(first.get(wrong), /Forbidden/);
  const initial = update(await first.get(admin));
  assert.equal(values.size, 0);
  const rule = initial.rules.find(r => r.work === "data");
  Object.assign(rule, { enabled: true, listed: graph, accountIds: [7] });
  assert.equal(validateSync(plainToInstance(UpdateAiRolloutDto, initial)).length, 0);
  const copy = structuredClone(initial);
  copy.rules[2].accountIds = [7, 7];
  assert(validateSync(plainToInstance(UpdateAiRolloutDto, copy)).length > 0);
  await assert.rejects(first.update(wrong, initial), /Forbidden/);
  const applied = await first.update(admin, initial);
  assert.equal(audit.length, 1);
  assert.equal((await second.get(admin)).revision, applied.revision);
  await assert.rejects(second.update(admin, initial), /AI_ROLLOUT_CHANGED/);
  const route = await selectRoute(manager, { id: 7 }, "testdata", "Traditional");
  assert.equal(route.review, true);
  const job = await newJobSettings(manager, { id: 7 }, "testdata", "Traditional", policy);
  assert.equal(job.engine, "graph");
  const stop = await second.update(admin, { ...update(applied), stopAgent: true, stopGraph: true, paused: true });
  assert.equal(values.get("ai-policy").paused, true);
  assert.equal((await selectRoute(manager, { id: 7 }, "testdata")).engine, "legacy");
  await assert.rejects(selectRoute(manager, { id: 7 }, "testdata", "Traditional", true), /AI_GRAPH_STOPPED/);
  assert.equal(
    runWithJob({ input: { settings: job } }, () => aiSite().engine),
    "graph"
  );
  assert.equal(stop.stops.length, 2);
  const agentOnly = await first.update(admin, { ...update(stop), stopGraph: false, paused: false });
  await assert.rejects(selectRoute(manager, { id: 7 }, "testdata", "Traditional", true), /AI_AGENT_STOPPED/);
  assert.equal((await selectRoute(manager, { id: 7 }, "testdata")).engine, "graph");
  const open = await second.update(admin, { ...update(agentOnly), stopAgent: false });
  assert.equal((await selectRoute(manager, { id: 7 }, "testdata", "Traditional", true)).agent, true);
  const incident = await first.update(admin, { revision: open.revision, reason: "incorrectActivation" });
  assert.deepEqual(
    incident.stops.map(s => s.reason),
    ["incorrectActivation", "incorrectActivation"]
  );
  assert.equal(audit.length, 5);
});
test("minimum samples, independent windows and manual recovery of both targets", async () => {
  // Signals count whole minutes. From the start of one, the outcomes two seconds later are in the same minute.
  const now = Math.floor(Date.now() / 60000) * 60000;
  for (const reason of ["errors", "cost", "time", "submissions"]) {
    const s = defaults();
    const n = reason === "submissions" ? 20 : 10;
    observe(s, "agent", reason, now - 1000000, 1, 1);
    observe(s, "agent", reason, now, n - 2, n - 2, 1);
    observe(s, "agent", reason, now, 1, 1, 2);
    assert.equal(s.stops.length, 0);
    observe(s, "agent", reason, now, n, n, 3);
    assert.equal(s.stops[0].reason, reason);
    assert.equal(signals(s, now + 1000000).find(v => v.reason === reason).total, 0);
    assert.equal(s.stops.length, 1);
  }
  const { first, manager, values } = fixture();
  const job = {
    action: "solve",
    input: { engine: "graph", settings: { agent: true, admittedAt: now }, task: { budget: { wallMs: 1000 } } }
  };
  for (let n = 0; n < 10; n++)
    await recordOutcome(
      manager,
      { ...job, ownerId: n + 1 },
      new Date(now + 2000),
      n === 0 ? "SANDBOX_DISCONNECTED" : null
    );
  const result = await first.get(admin);
  assert.equal(result.stops[0].target, "agent");
  assert.equal(result.stops[0].reason, "time");
  assert.equal(result.signals.find(s => s.target === "agent" && s.reason === "cost").count, 10);
  assert.equal(result.signals.find(s => s.target === "agent" && s.reason === "errors").count, 1);
  assert(!JSON.stringify(values.get(rolloutKey)).includes("private detail"));
  const resumed = await first.update(admin, { ...update(result), stopAgent: false });
  assert.equal(resumed.stops.length, 0);
  assert(resumed.signals.every(s => !s.total));
});
test("ordinary queue snapshots count only arrivals since the exact resume time", async t => {
  const { first, db } = fixture();
  const minute = Math.floor(Date.now() / 60000) * 60000;
  let now = minute + 5000;
  t.mock.method(Date, "now", () => now);
  let total = 19;
  let submitted = minute - 60000;
  db.query = async (q, [agent, graph] = []) =>
    q.includes("ai_job")
      ? [{ agent: 0 }]
      : [{ slot: Math.floor(submitted / 60000), agent: submitted >= agent, graph: submitted >= graph, bad: 9, total }];
  for (let i = 0; i < 2; i++) await new AiRolloutMonitor(db).sample();
  assert.equal((await first.get(admin)).stops.length, 0);
  total = 20;
  await new AiRolloutMonitor(db).sample();
  const result = await first.get(admin);
  assert.equal(result.stops[0].reason, "submissions");
  assert.equal(result.stopAgent, false);
  assert.equal(result.stopGraph, true);
  await first.update(admin, { ...update(result), stopGraph: false });
  await new AiRolloutMonitor(db).sample();
  assert.equal((await first.get(admin)).stopGraph, false);
  submitted = minute + 10000;
  now = minute + 50000;
  await new AiRolloutMonitor(db).sample();
  assert.equal((await first.get(admin)).stopGraph, true);
});
test("a resume during queue sampling invalidates only that target's snapshot", async () => {
  const { first, db } = fixture();
  await first.update(admin, { ...update(await first.get(admin)), stopGraph: true });
  db.query = async q => {
    if (q.includes("ai_job")) return [{ agent: 0 }, { agent: 1 }];
    await first.update(admin, { ...update(await first.get(admin)), stopGraph: false });
    return [{ agent: 1, graph: 1, bad: 5, total: 20 }];
  };
  await new AiRolloutMonitor(db).sample();
  const result = await first.get(admin);
  assert.equal(result.stopGraph, false);
  assert.equal(result.stopAgent, true);
});
test("activation readback fails closed and records the stop outside the aborted transaction", async () => {
  for (const incorrect of [true, false]) {
    const { first, db, manager } = fixture();
    const row = { id: "manifest", state: "approved", installed: true, digest: "a", jobId: "job", problemId: 2 };
    row.evidence = { installation: { ...row, dataVersion: "v", count: 4 } };
    manager.findOneByOrFail = async () => ({ ...row, installed: !incorrect });
    await assert.rejects(
      guardPublication(db, () => checkActivation(manager, row, async () => ({ dataVersion: "other", count: 4 }))),
      /CANDIDATE_DIGEST_MISMATCH/
    );
    const current = await first.get(admin);
    assert(current.stopAgent && current.stopGraph);
    assert.equal(current.stops[0].reason, incorrect ? "incorrectActivation" : "publicationCheck");
  }
});
test("admission and restart keep effective limits, credentials stay out and live controls win", async () => {
  const { manager } = fixture();
  const llm = {
    type: "chat",
    model: "original",
    baseUrl: "https://example.invalid",
    apiKey: randomBytes(16).toString("hex")
  };
  const config = { config: async () => ({ llm }) };
  const data = await newJobSettings(manager, admin, "tutorial", "Traditional", policy);
  assert.equal(data.model, undefined);
  assert(!JSON.stringify(data).includes(llm.apiKey));
  const job = { action: "tutorial", input: { settings: data } };
  const inlineJob = { input: { settings: { model: require("../../dist/ai/graph/admission").modelSettings({ llm }) } } };
  assert.equal(admittedModel(inlineJob, { llm: { ...llm, model: "later" } }).llm.model, "original");
  await assert.rejects(recheckControls(job, admin, { ...policy, paused: true }), /AI_PAUSED/);
  const denied = { get: async () => ({ customEndpoints: "approved", endpoints: [] }) };
  await assert.rejects(recheckControls(job, { id: 4 }, policy, denied, config, manager), /ENDPOINT/);
  const strict = parseAiEnvironment({
    LLMOJ_AI_TRACE_RETENTION: "3",
    LLMOJ_AI_AGENT_MAX_TURNS: "3",
    LLMOJ_AI_AGENT_MAX_TOOL_CALLS: "2",
    LLMOJ_AI_TASK_BUDGETS: '{"solve":{"tokens":1000}}',
    LLMOJ_AI_MAX_JOB_SECONDS: "24"
  });
  const high = parseAiEnvironment({});
  const captured = withSettings(strict, () =>
    captureSettings({ revision: "0", work: "solve", engine: "graph", agent: true }, policy)
  );
  const [first, later] = await Promise.all(
    [captured, high].map(s =>
      withSettings(JSON.parse(JSON.stringify(s)), async () => {
        await Promise.resolve();
        const { turns, tokens, toolCalls, wallSeconds } = effectiveLimits("solve", { turns: 10, tokens: 20000 });
        return [turns, tokens, toolCalls, wallSeconds, retentionDays()];
      })
    )
  );
  assert.deepEqual(first, [3, 1000, 2, 24, 3]);
  assert.deepEqual(later, [10, 20000, 40, 900, 7]);
  startAiConfiguration();
  const old = process.env.LLMOJ_AI_ENGINE;
  try {
    process.env.LLMOJ_AI_ENGINE = "bad";
    assert.equal(aiSite().engine, "legacy");
  } finally {
    if (old === undefined) delete process.env.LLMOJ_AI_ENGINE;
    else process.env.LLMOJ_AI_ENGINE = old;
  }
});

test("stopping work during root uploads refuses the stale decision under a shared lock", async () => {
  const { confirmRoute } = require("../../dist/ai/rollout/policy");
  const { first, manager } = fixture();
  const next = update(await first.get(admin));
  for (const rule of next.rules) Object.assign(rule, { enabled: true, administrators: graph });
  const applied = await first.update(admin, next);
  const jobs = [];
  for (const action of ["import", "metadata", "tags", "translate", "tutorial", "all", "testdata"]) {
    const settings = await newJobSettings(manager, admin, action, "Traditional", policy);
    assert.equal(settings.engine, "graph");
    jobs.push(settings);
  }
  jobs.push(captureSettings(await selectRoute(manager, admin, "solve", undefined, true), policy));
  await first.update(admin, { ...update(applied), stopGraph: true });
  const read = manager.findOne;
  manager.findOne = (type, options) => {
    assert.equal(options.lock.mode, "pessimistic_read");
    return read(type, options);
  };
  for (const job of jobs) await assert.rejects(confirmRoute(manager, admin, job), /AI_SCOPE_CHANGED/);
});

test("the two administration forms reject stale policy changes including pause and resume", async () => {
  const { AiPolicyService } = require("../../dist/settings/ai-policy.service");
  const { first, db } = fixture();
  const service = new AiPolicyService(db);
  const old = await service.getForAdministrator(admin);
  const rollout = await first.get(admin);
  const paused = await service.update(admin, { ...old, paused: true });
  await assert.rejects(
    service.update(admin, { ...old, jobRequests: 12 }),
    e => e.getStatus() === 409 && e.message === "AI_POLICY_CHANGED"
  );
  await assert.rejects(service.update(admin, policy), /AI_POLICY_CHANGED/);
  await assert.rejects(first.update(admin, update(rollout)), /AI_ROLLOUT_CHANGED/);
  await first.update(admin, { ...update(await first.get(admin)), paused: false });
  await assert.rejects(service.update(admin, paused), /AI_POLICY_CHANGED/);
  assert.equal((await service.getForAdministrator(admin)).paused, false);
});

test("provider and account faults stay visible but only three independent harness failures can stop work", async () => {
  const { manager, first } = fixture();
  const now = new Date();
  const job = { input: { engine: "graph", settings: { admittedAt: +now - 5000 }, task: { budget: { wallMs: 1000 } } } };
  for (const code of [
    "PROVIDER_TIMEOUT",
    "PROVIDER_NETWORK_ERROR",
    "PROVIDER_UNAVAILABLE",
    "INVALID_PROVIDER_RESPONSE",
    "AI_BUDGET_EXCEEDED",
    "LLM_NOT_CONFIGURED",
    "PROVIDER_REFUSAL",
    "INVALID_AI_PROTOCOL",
    "INVALID_MODEL_RESPONSE",
    "INVALID_AI_CONTRACT"
  ])
    await recordOutcome(manager, { ...job, ownerId: 1 }, now, code + ":private");
  const result = await first.get(admin);
  assert.deepEqual(result.stops, []);
  const errors = result.signals.find(v => v.target === "graph" && v.reason === "errors");
  assert.equal(errors.excluded, 10);
  assert.equal(errors.count, 0);
  for (let i = 0; i < 11; i++)
    await recordOutcome(manager, { ...job, ownerId: i === 10 ? 2 : 1 }, now, "SANDBOX_PROTOCOL_ERROR");
  assert.deepEqual((await first.get(admin)).stops, []);
  await recordOutcome(manager, { ...job, ownerId: 3 }, now, "SANDBOX_PROTOCOL_ERROR");
  const stopped = await first.get(admin);
  assert.equal(stopped.stops[0].reason, "errors");
  assert(!JSON.stringify(stopped).includes("private"));
});

test("expired attempts feed only measured time overruns, account exhaustion stays excluded", async () => {
  const { checkElapsed } = require("../../dist/ai/configuration/job");
  const { manager, first } = fixture();
  const now = new Date();
  const job = {
    input: {
      engine: "graph",
      settings: { admittedAt: +now - 60000, attemptAt: +now - 1600, jobSeconds: 1 },
      task: { budget: { wallMs: 30000 } }
    }
  };
  let deadline;
  assert.throws(
    () => checkElapsed(job),
    error => {
      deadline = error.message;
      return error.code === "AI_BUDGET_EXCEEDED";
    }
  );
  const signal = async () => (await first.get(admin)).signals.find(s => s.target === "graph" && s.reason === "time");
  await recordOutcome(manager, { ...job, ownerId: 9 }, now, "AI_BUDGET_EXCEEDED");
  assert.equal((await signal()).total, 0);
  await recordOutcome(manager, { ...job, ownerId: 9 }, new Date(+now - 150), deadline);
  assert.equal((await signal()).count, 0);
  for (let ownerId = 1; ownerId <= 9; ownerId++) await recordOutcome(manager, { ...job, ownerId }, now, deadline);
  const sample = await signal();
  assert.equal(sample.count, 9);
  assert.equal(sample.total, 10);
  assert.equal((await first.get(admin)).stops[0].reason, "time");
});

test("provider thinking fields honor numeric limits and an explicit zero", () => {
  const { modelParameters } = require("../../dist/ai/ai-provider");
  const parameters = (reasoningTokens, host, type = "chat", reasoning = "4000") =>
    withSettings({ workflowBudget: { limits: { ...effectiveLimits("solve"), reasoningTokens } } }, () =>
      modelParameters({ type, baseUrl: "https://" + host, model: "fixture", reasoning })
    );
  const dash = "dashscope.aliyuncs.com";
  assert.equal(parameters(333, dash).thinking_budget, 333);
  assert.equal(parameters(333, dash, "chat", "high").thinking_budget, 333);
  assert.equal(parameters(0, dash).enable_thinking, false);
  assert.equal(parameters(0, dash).thinking_budget, undefined);
  assert.equal(parameters(1500, "anthropic.com", "anthropic").thinking.budget_tokens, 1500);
  assert.equal(parameters(0, "anthropic.com", "anthropic", "high").thinking, undefined);
  assert.deepEqual(parameters(0, "openrouter.ai", "chat", "high").reasoning, { enabled: false });
  assert.deepEqual(parameters(0, "api.deepseek.com", "chat", "high").thinking, { type: "disabled" });
  assert.deepEqual(parameters(0, "api.openai.com", "responses", "high").reasoning, { effort: "none" });
  assert.equal(parameters(0, "api.openai.com", "chat", "high").reasoning_effort, "none");
});

test("reported ceilings bound every ordinary engine, provider reservation and tool call", async () => {
  const { workflowRequest, boundedModel } = require("../../dist/ai/configuration/budget");
  const { dataPlan } = require("../../dist/ai/graph/admission");
  const { reserveTask } = require("../../dist/ai/model/budget");
  const { first, manager } = fixture();
  const strict = parseAiEnvironment({
    LLMOJ_AI_TASK_BUDGETS: JSON.stringify({
      data: { turns: 2, tokens: 4000, outputTokens: 750, toolCalls: 1, wallSeconds: 12, cost: 0.5 }
    }),
    LLMOJ_AI_PRICE_TABLE: JSON.stringify({ date: "2026-01-01", currency: "USD", models: {} })
  });
  const config = { llm: { type: "chat", model: "test", apiKey: randomBytes(16).toString("hex"), maxTokens: 10000 } };
  await withSettings(strict, async () => {
    const visible = (await first.get(admin)).limits.tasks.find(task => task.task === "data");
    for (const engine of ["graph", "legacy"]) {
      const saved = await newJobSettings(manager, admin, "testdata", "Traditional", policy);
      saved.engine = engine;
      const input = { features: { dispatch: 1 }, engine, settings: saved };
      const budget = dataPlan(input, { id: 2, type: "Traditional" }, config, policy).task.budget;
      assert.deepEqual(
        [budget.modelTurns, budget.tools, budget.outputTokens, budget.totalTokens, budget.wallMs, budget.costMicros],
        [
          visible.turns,
          visible.toolCalls,
          visible.turns * visible.outputTokens,
          visible.tokens,
          visible.wallSeconds * 1000,
          visible.cost * 1e6
        ]
      );
      assert.equal(budget.modelTurns, 2);
      assert.equal(budget.costMicros, 500000);
      const records = [];
      const repo = {
        findOneBy: async () => structuredClone(records[0]),
        insert: async row => records.push(row),
        update: async (_, patch) => Object.assign(records[0], patch)
      };
      await withSettings(saved, async () => {
        assert.equal(boundedModel(config.llm).maxTokens, 750);
        const bill = async (target, n, cost = 1) => {
          const meta = {
            target,
            operation: target === "llm" ? "generate" : "search",
            generationId: String(n),
            provider: "chat",
            model: "test",
            reserveTokens: target === "llm" ? 1000 : 0,
            price: {
              currency: "USD",
              date: "2026-01-01",
              input: cost,
              output: cost,
              reasoning: cost,
              read: cost,
              searchCredit: 0.01
            }
          };
          const request = workflowRequest(3, "job", meta, { max_tokens: 750 });
          await reserveTask({ getRepository: () => repo }, 3, "job", meta, request, policy.jobRequests);
        };
        await assert.rejects(bill("llm", 1, 1000), /AI_BUDGET_EXCEEDED/);
        await bill("llm", 1);
        await bill("llm", 2);
        await assert.rejects(bill("llm", 3), /AI_BUDGET_EXCEEDED/);
        await bill("search", 4);
        await assert.rejects(bill("search", 5), /AI_BUDGET_EXCEEDED/);
      });
    }
  });
});

test("contract extraction and the protocol authors share turns without creating a third solve session", async () => {
  const { workflowRequest } = require("../../dist/ai/configuration/budget");
  const { budgetTotals, reserveTask } = require("../../dist/ai/model/budget");
  const { manager } = fixture();
  const saved = await newJobSettings(manager, admin, "solve", "Interaction", policy);
  let row;
  const ledger = {
    getRepository: () => ({
      findOneBy: async () => structuredClone(row),
      insert: async value => {
        row = value;
      },
      update: async (_, patch) => Object.assign(row, patch)
    })
  };
  await withSettings(saved, async () => {
    const turn = session => {
      const meta = {
        target: "llm",
        operation: "generate",
        generationId: session,
        provider: "chat",
        model: "test",
        reserveTokens: 200
      };
      const request = workflowRequest(3, "job", meta, { max_tokens: 100 });
      return reserveTask(ledger, 3, "job", meta, { ...request, sessionId: session }, policy.jobRequests);
    };
    await turn("job");
    await turn("solver");
    await turn("verifier");
    assert.equal(budgetTotals(row.ledger).turns, 3);
    assert.equal(budgetTotals(row.ledger).sessions, 2);
    await assert.rejects(turn("extra"), /AI_BUDGET_EXCEEDED/);
  });
});

test("confirmed retry renews only the attempt clock and rejects an exhausted lifetime budget", async () => {
  const { retryAllowance, renewAttempt } = require("../../dist/ai/configuration/budget");
  const { checkElapsed } = require("../../dist/ai/configuration/job");
  const { manager } = fixture();
  const settings = await newJobSettings(manager, admin, "tutorial", "Traditional", policy);
  settings.jobSeconds = 40;
  settings.admittedAt = Date.now() - 100000;
  const job = {
    id: "job",
    ownerId: 3,
    input: { engine: "graph", settings, task: { budget: { modelTurns: 2, outputTokens: 4000, wallMs: 60000 } } }
  };
  let ledger = {
    startedAt: settings.admittedAt,
    limits: settings.workflowBudget.limits,
    entries: [{ target: "llm", confirmed: true, reportedTokens: 50, reportedOutput: 10, reportedCost: 0.01 }]
  };
  const tx = {
    connection: { hasMetadata: () => true },
    findOneBy: async () => ({ ledger: structuredClone(ledger) }),
    findOne: async () => ({ ledger: structuredClone(ledger) }),
    update: async (_, __, patch) => {
      ledger = patch.ledger;
    }
  };
  assert.throws(() => checkElapsed(job), /AI_BUDGET_EXCEEDED/);
  assert.equal(await retryAllowance(tx, job, 1), 40);
  await assert.rejects(retryAllowance(tx, job, 2), /AI_BUDGET_EXCEEDED/);
  const beforeLedger = {
    connection: tx.connection,
    findOneBy: async () => null,
    createQueryBuilder: () => ({
      select() {
        return this;
      },
      addSelect() {
        return this;
      },
      where() {
        return this;
      },
      getRawOne: async () => ({ turns: "2", requests: "2", tokens: "30", output: "12" })
    })
  };
  await assert.rejects(retryAllowance(beforeLedger, job, 1), /AI_BUDGET_EXCEEDED/);
  const deadline = await renewAttempt(tx, job);
  assert.equal(Date.parse(deadline) - ledger.startedAt, 40000);
  assert.equal(ledger.entries.length, 1);
  assert.equal(job.input.settings.admittedAt, settings.admittedAt);
  checkElapsed(JSON.parse(JSON.stringify(job)));
  job.input.settings.attemptAt -= 41000;
  assert.throws(() => checkElapsed(job), /AI_BUDGET_EXCEEDED/);
});
