const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { admissionFixture, provisionDataset, source } = require("./ai-runner-contract.fixture.cjs");
const wire = require("@libreoj/judge-protocol");
const { aiContractDigest: digest } = wire;
const { verificationPolicy, families } = require("./verification/policy.ts");
const { decide, requireVerified, officialPolicy } = require("./verification/engine.ts");
const { validatorFixtures, checkerFixtures } = require("./verification/fixtures.ts");
const { controlRequest, confirmControls, controlNode } = require("./verification/controls.ts");
const { packageCase, inspectPackage, comparePackages, evaluateBank } = require("./verification/coverage.ts");
const { similarSolutions, authorship, sourceDigest } = require("./verification/authorship.ts");
const { resolveAiProfiles } = require("./ai-judging-contract.ts");
const { aiRequirements, skippedAiRequirements } = require("../judge/ai-requirements.ts");
const { executionReceipts } = require("./ai-execution-receipts.ts");
const noop = async () => {};
const text = s => Buffer.from(s, "base64").toString();
const marker = crypto.randomUUID();
const legal = () =>
  validatorFixtures({
    subtask: 1,
    valid: "1\n",
    boundaries: ["0\n", "1000\n"],
    whitespace: "tokens",
    bounds: [{ index: 0, min: "0", max: "1000", size: true }],
    mutations: [{ label: "subtask", input: "2001\n" }]
  });
const output = () =>
  checkerFixtures({
    subtask: 1,
    input: "1\n",
    answer: "2\n",
    alternatives: ["2 \n"],
    invalid: [
      { label: "objective", actual: "1\n" },
      { label: "certificate", actual: "0\n" },
      { label: "partial", actual: "partial", score: 42 }
    ]
  });
function setup(t, goal = "data") {
  const f = admissionFixture(t, true);
  const { job, workflow, calls, manager } = f;
  const service = workflow.execution;
  service.availableCapabilities = async () => [wire.AI_RUNNER_CAPABILITIES];
  const policy = verificationPolicy(goal, "Traditional");
  const profiles = resolveAiProfiles({
    problemType: "Traditional",
    judgeInfo: { timeLimit: 1000, memoryLimit: 64 },
    timeLimitMs: 1000,
    memoryLimitMiB: 64,
    checker: true
  });
  const scope = {
    jobId: job.id,
    policy: policy.digest,
    revision: digest([1, "task"]),
    validatorCode: f.request.validatorCode,
    checkerCode: source("checker"),
    profiles
  };
  const fixtures = goal === "validator" ? legal() : goal === "checker" ? output() : [...legal(), ...output()];
  const plan = { scope, goal, fixtures, subtasks: [1] };
  const batch = { scope, fixtures, programs: [], purpose: "fixtures" };
  const run = async (batchValue = batch) => {
    const result = await service.run(job, controlRequest(batchValue), noop, noop);
    const handle = await confirmControls(manager, batchValue, result);
    return { result, handle };
  };
  calls.legal = s => /^\s*\d{1,4}\s*$/.test(s) && Number(s) <= 1000;
  calls.exit = (name, input, options, outside, status) => {
    if (name === "checker") {
      const [, a, b] = options.parameters.map(file => fs.readFileSync(outside(file), "utf8"));
      const score = a === "partial" ? 42 : a.trim() === b.trim() ? 100 : 0;
      fs.writeFileSync(outside(options.stderr), score === 100 ? "ok" : score ? "points " + score : "wrong answer");
      return { status: status.OK, code: score === 100 ? 0 : 1, termination: "exited", time: 1000000, memory: 1024 };
    }
  };
  return { ...f, scope, service, fixtures, plan, batch, run };
}

test("verification is versioned per goal and keeps solve and verify obligations identical to the existing loop", () => {
  const { obligations } = require("./agent/policy.ts");
  for (const goal of ["solve", "verify"])
    for (const independent of [false, true])
      for (const samples of [false, true]) {
        const plan = () => verificationPolicy(goal, "Traditional", { independent, samples });
        if (!independent && (goal === "verify" || !samples)) assert.throws(plan);
        else assert.deepEqual(plan().steps, obligations(goal, independent, samples));
      }
  for (const goal of ["data", "strengthen", "validator", "checker", "repair", "complete"]) {
    const policy = verificationPolicy(goal, "Traditional");
    assert.equal(policy.version, 1);
    assert(policy.obligations.every(o => o.producer && o.evidence && o.failure && o.inconclusive));
    assert.equal(policy.digest, verificationPolicy(goal, "Traditional").digest);
    if (policy.official) {
      assert(policy.obligations.find(o => o.id === "oracle").blindTo.includes("solution"));
      assert(policy.obligations.find(o => o.id === "alternative").blindTo.includes("oracle"));
    }
  }
  for (const type of ["Interaction", "Communication"]) {
    const ids = verificationPolicy("data", type).obligations.map(o => o.id);
    assert(ids.includes("abi") && ids.includes("framing"));
    assert.equal(ids.includes("isolation"), type === "Communication");
    assert(!ids.includes("differential"));
  }
  assert.throws(() => verificationPolicy("data", "persistent_duplex"));
});

test("negative probes mutate known legal tokens with independently declared graph, size, operation, permutation and budget rules", () => {
  const probes = validatorFixtures({
    subtask: 3,
    valid: "3 1 2 3 1 2 2 3\n",
    boundaries: ["1 1\n"],
    whitespace: "strict",
    bounds: [{ index: 0, min: "1", max: "3", size: true }],
    distinct: [[1, 2]],
    permutation: [1, 2, 3],
    tree: [
      [4, 5],
      [6, 7]
    ],
    mutations: [
      { input: "3 1 2 3 1 2 2 4", label: "operation" },
      { input: "3 2 3 4 1 2 2 3", label: "aggregate" },
      { input: "4 1 2 3", label: "subtask" }
    ]
  });
  const by = label => probes.find(f => f.label === label);
  for (const type of [
    "missing",
    "excess",
    "overflow",
    "negative-size",
    "range",
    "encoding",
    "permutation",
    "duplicate",
    "cycle",
    "disconnected",
    "operation",
    "aggregate",
    "subtask",
    "whitespace"
  ])
    assert.equal(by(type)?.expected, false, type);
  assert.equal(text(by("duplicate").item.input), "3 1 1 3 1 2 2 3\n");
  assert.equal(text(by("cycle").item.input), "3 1 2 3 1 1 2 3\n");
  assert.equal(text(by("disconnected").item.input), "3 1 2 3 1 2 1 2\n");
  assert.equal(text(by("overflow").item.input).split(" ")[0].length, 80);
  assert.equal(by("boundary").expected, true);
  assert.equal(legal().find(f => f.label === "whitespace").expected, true);
  assert.throws(() =>
    validatorFixtures({
      subtask: 1,
      valid: "1",
      boundaries: ["0"],
      whitespace: "strict",
      mutations: [{ label: "aggregate", input: "1" }]
    })
  );
});

test("numeric equivalence, nonfinite and both tolerance edges carry the independent expected scores", () => {
  const probes = checkerFixtures({
    subtask: 2,
    input: "5",
    answer: "1",
    numeric: true,
    alternatives: [],
    invalid: [{ label: "objective", actual: "2" }],
    edges: [
      { label: "absolute", inside: "1.0009", outside: "1.0011" },
      { label: "relative", inside: "0.9991", outside: "0.9989" }
    ]
  });
  for (const label of ["absolute", "relative"])
    assert.deepEqual(
      probes.filter(p => p.label === label).map(p => p.expected),
      [100, 0]
    );
  assert.deepEqual(
    probes.filter(p => p.label === "nonfinite").map(p => text(p.item.actual)),
    ["nan", "inf", "-inf"]
  );
  assert.equal(probes.find(p => p.label === "equivalent").expected, 100);
  assert.throws(() =>
    checkerFixtures({
      subtask: 1,
      input: "0",
      answer: "2",
      alternatives: [],
      invalid: [{ label: "certificate", actual: "0" }]
    })
  );
});

test("old workers skip private controls and stronger finals but can still take compatible work", async t => {
  const { batch, job, service, calls } = setup(t);
  const request = controlRequest(batch);
  const old = { ...wire.AI_RUNNER_CAPABILITIES };
  delete old.targetMeanings;
  const required = "ai:targetMeanings:1";
  assert(skippedAiRequirements(old).includes(required));
  const prior = { verification: { official: 1 } };
  const official = { verification: { official: 1, targetMeanings: 1 } };
  assert(aiRequirements({ ...official, checkerCode: "custom" }).includes(required));
  assert(aiRequirements({ ...official, checker: { type: "floats", precision: 3 } }).includes(required));
  assert(!aiRequirements({ ...prior, checkerCode: "custom" }).includes(required));
  assert(!aiRequirements({ ...prior, checker: { type: "floats", precision: 3 } }).includes(required));
  assert(!aiRequirements({ ...prior, checker: { type: "tokens" } }).includes(required));
  old.targetMeanings = 1;
  delete old.semanticControls;
  const skips = skippedAiRequirements(old);
  assert.deepEqual(skips, ["ai:semanticControls:1"]);
  assert(aiRequirements(request).some(r => skips.includes(r)));
  assert(aiRequirements({ verification: { version: 1, official: 1 } }).some(r => skips.includes(r)));
  assert(!aiRequirements({ verification: { version: 1 } }).some(r => skips.includes(r)));
  service.availableCapabilities = async () => [old];
  await assert.rejects(service.run(job, request, noop, noop), /AI_CAPABILITY_UNSUPPORTED/);
  assert.equal(calls.requests.length, 0);
  for (const update of [
    r => r.controls.items.push(r.controls.items[0]),
    r => (r.controls.items[0].input = "!"),
    r => (r.controls.items = Array(257).fill(r.controls.items[0])),
    r => r.controls.programs.push({ role: "other", source: "x", subtasks: [1] }),
    r => (r.controls.items[0].input = "YQ==".repeat(2 ** 21))
  ]) {
    const r = structuredClone(request);
    update(r);
    assert(!wire.validControls(r));
  }
});

for (const role of ["validator", "checker"])
  test(role + " controls require all physical verdicts, never a progress count or a message", async t => {
    const { manager, run, plan, batch, rows, calls } = setup(t, role);
    const none = await decide(manager, plan, { fixtures: [], usage: { cases: 999 }, preview: "passed" });
    assert.equal(none.outcome, "inconclusive");
    const { result, handle } = await run();
    assert.equal(result.controls.rows.length, plan.fixtures.length);
    assert.equal((await requireVerified(manager, plan, { fixtures: [handle] })).outcome, "pass");
    const restored = await confirmControls(manager, structuredClone(batch), structuredClone(result));
    assert.equal(restored.receipt, handle.receipt);
    await assert.rejects(requireVerified(manager, plan, { fixtures: [handle, restored] }));
    await assert.rejects(requireVerified(manager, plan, { fixtures: [structuredClone(handle)] }));
    for (const mutate of [
      r => r.controls.rows.pop(),
      r => r.controls.rows.push(r.controls.rows[0]),
      r => (r.controls.rows[0].runs[0].reason = marker),
      r => (r.execution.attemptId = crypto.randomUUID()),
      r => r.controls.rows[0].runs[0].timeMs++
    ]) {
      const fake = structuredClone(result);
      mutate(fake);
      await assert.rejects(confirmControls(manager, batch, fake));
    }
    const row = rows.get(handle.receipt);
    assert.equal(row.outcome, "pass");
    row.outcome = "inconclusive";
    await assert.rejects(confirmControls(manager, batch, result));
    row.outcome = "pass";
    row.expiresAt = new Date(0);
    await assert.rejects(confirmControls(manager, batch, result));
    assert.equal(calls.requests.length, 1);
  });

test("a validator accepting everything and a checker accepting an invalid certificate route to their own repair", async t => {
  for (const role of ["validator", "checker"]) {
    const f = setup(t, role);
    if (role === "validator") f.calls.legal = () => true;
    else
      f.calls.exit = (name, input, options, outside, status) => {
        fs.writeFileSync(outside(options.stderr), "ok");
        return { status: status.OK, code: 0, termination: "exited", time: 1000000, memory: 1024 };
      };
    const { handle } = await f.run();
    const report = await decide(f.manager, f.plan, { fixtures: [handle] });
    assert.equal(report.outcome, "fail");
    assert.equal(report.obligations.find(o => o.id === role + "Controls").route, role);
    await assert.rejects(requireVerified(f.manager, f.plan, { fixtures: [handle] }));
  }
});

for (const issue of [
  "compile",
  "checker crash",
  "checker timeout",
  "validator signal",
  "infrastructure",
  "cancellation"
])
  test(issue + " leaves no rejection, diagnostics, surviving files or positive claim", async t => {
    const f = setup(t, issue === "validator signal" ? "validator" : "checker");
    if (issue === "compile") f.calls.linkError = () => marker;
    else
      f.calls.exit = (role, input, options, outside, status) => {
        if (issue === "cancellation") f.calls.canceled = true;
        if (issue === "infrastructure") throw new Error(marker);
        fs.writeFileSync(outside(options.stderr), "wrong answer " + marker);
        return {
          status: issue === "checker timeout" ? status.TimeLimitExceeded : status.RuntimeError,
          code: 1,
          termination: "signaled",
          time: 1000000,
          memory: 1024
        };
      };
    await assert.rejects(f.run(), e => !String(e).includes(marker) && !e.failure);
    assert(!JSON.stringify(f.calls.events).includes(marker));
    assert.equal(f.rows.size, 0);
    assert.deepEqual(fs.readdirSync(f.layout.outputRoot), []);
  });

test("every family is explicit and solutions are flagged for rename, format, or shared context", () => {
  assert.deepEqual(
    [...families],
    [
      "endpoint",
      "range",
      "duplicates",
      "greedy",
      "state",
      "graph",
      "complexity",
      "stability",
      "certificate",
      "protocol"
    ]
  );
  assert(similarSolutions(["int main(){int m=3;return m;}", " // independent\n int main () { int n=3; return n; }"]));
  const sources = [
    { author: "solution", code: "int main(){return 0;}" },
    { author: "oracle", code: 'int main(){ char b; while(scanf("%c", &b)){} }' }
  ];
  const origins = sources.map(s => ({
    author: s.author,
    source: sourceDigest(s.code),
    session: crypto.randomUUID(),
    algorithm: "derive",
    invariants: "prefix",
    reads: []
  }));
  assert(authorship(sources, origins).isolated);
  assert(!authorship(sources, [origins[0], { ...origins[1], session: origins[0].session }]).isolated);
  origins[1].reads.push({ author: "solution", digest: origins[0].source });
  assert(!authorship(sources, origins).isolated);
});

function reviewKit(f) {
  const solutions = [
    { role: "std", source: "standard" },
    { role: "quality-alt-0", source: "alternative" }
  ];
  const targets = [
    { family: "endpoint", kind: "wrong", role: "quality-challenge-0", subtasks: [1], source: marker },
    { family: "complexity", kind: "slow", role: "quality-challenge-1", subtasks: [1], source: "quadratic" }
  ];
  const member = (n, index) => {
    const file = text => ({ sha256: sourceDigest(text), size: Buffer.byteLength(text) });
    return { index, subtask: 1, input: file(n + "\n"), output: file(2 * n + "\n") };
  };
  const values = pairs => pairs.map(([n, i]) => member(n, i));
  const pack = {
    solutions,
    targets,
    subtasks: [1],
    cases: values([
      [2, 1],
      [3, 2],
      [4, 3]
    ])
  };
  const proposed = values([
    [2, 1],
    [105, 2],
    [104, 4]
  ]);
  f.calls.timeout = (name, input) => name === "quality-challenge-1" && Number(input) === 104;
  f.calls.transform = (role, out, input) =>
    role === "quality-challenge-0" && Number(input) === 105 ? "wrong" : String(2 * Number(input)) + "\n";
  const batch = (purpose, numbers) => ({
    scope: f.scope,
    purpose,
    fixtures: numbers.map(n => packageCase(1, Buffer.from(n + "\n"), Buffer.from(2 * n + "\n"))),
    programs: [...solutions, ...targets].map(({ role, source }) => ({ role, source, subtasks: [1] }))
  });
  return { pack, proposed, batch };
}

test("control panels reuse admitted batch binaries under their own receipt roles", async t => {
  const f = setup(t);
  f.job.state.workflow.contract.value = require("./ai-task-contract.ts").batchTaskContract();
  const { stdCode, validatorCode, quality } = f.request;
  const sources = [stdCode, quality.oracleCode, quality.alternatives[0].code];
  for (const [i, role] of ["std", "quality-oracle", "quality-alt-0"].entries()) await f.admit(role, sources[i]);
  await f.admit("validator", validatorCode);
  const batch = {
    purpose: "proposed",
    scope: { ...f.scope, profiles: f.request.profiles, checkerCode: undefined, checker: f.request.checker },
    fixtures: [packageCase(1, Buffer.from("2\n"), Buffer.from("4\n"))],
    programs: ["std", "quality-alt-0", "quality-alt-1"].map((role, i) => ({ role, source: sources[i], subtasks: [1] }))
  };
  const { result } = await f.run(batch);
  assert.deepEqual(f.calls.compiled, [...sources, validatorCode]);
  assert.equal(result.execution.reuse.builds, 4);
  assert.deepEqual(
    result.execution.builds.items.map(item => item.role),
    ["validator", ...batch.programs.map(p => p.role)]
  );
  assert.notEqual(
    result.execution.builds.items[2].key,
    f.rows.get(f.job.state.workflow.compiled["quality-oracle"].receiptId).subjectDigest
  );
  const changed = structuredClone(batch);
  changed.scope.profiles.roles.alternative = structuredClone(changed.scope.profiles.roles.alternative);
  changed.scope.profiles.roles.alternative.compileAndRunOptions.std = "c++20";
  await f.run(changed);
  assert.deepEqual(f.calls.compiled.slice(4), sources.slice(1));
});

test("manual inspection is read-only and compares proven cells, added, removed, replaced and newly caught families", async t => {
  const f = setup(t);
  const { pack, proposed, batch } = reviewKit(f);
  const before = structuredClone(pack);
  const old = await f.run(batch("existing", [2, 3, 4]));
  const next = await f.run(batch("proposed", [105, 104, 2]));
  const report = comparePackages(f.scope, pack, [old.handle], proposed, [next.handle]);
  assert.deepEqual(pack, before);
  assert.deepEqual([report.added, report.removed, report.replaced], [[4], [3], [2]]);
  assert.deepEqual(report.newlyDetected, [1, 2]);
  assert.deepEqual(report.after.families, ["endpoint", "complexity"]);
  assert.deepEqual(report.before.missing, ["witnesses"]);
  assert.equal(report.after.falseRejections, 0);
  assert.deepEqual(
    report.after.targets.map(r => r.detected),
    [[2], [4]]
  );
  assert.equal(report.after.confirmed, 3);
  assert(!JSON.stringify(report).includes(marker));
  assert(!JSON.stringify(report).includes(pack.cases[0].input.sha256));
  const unknown = comparePackages(f.scope, pack, [], proposed, [next.handle]);
  assert.deepEqual(unknown.newlyDetected, []);
  assert.deepEqual(
    unknown.before.targets.map(r => r.unknown),
    [3, 3]
  );
  const repeated = inspectPackage(f.scope, { ...pack, cases: [...pack.cases, { ...pack.cases[0], index: 9 }] }, [
    old.handle
  ]);
  assert.equal(repeated.distinct, 3);
  assert.equal(repeated.targets[0].tested, 3);
  assert(repeated.missing.includes("distinct"));
  assert.throws(() => inspectPackage(f.scope, pack, [old.handle, old.handle]));
  assert.throws(() =>
    inspectPackage(f.scope, { ...pack, targets: [{ ...pack.targets[0], source: "another" }] }, [old.handle])
  );
  const timeouts = next.result.controls.rows[1].runs.filter(r => r.verdict === "TLE");
  assert.deepEqual(
    timeouts.map(r => r.trial),
    [0, 1, 2]
  );
  timeouts[2].trial = 1;
  assert(!wire.validControlReport(controlRequest(batch("proposed", [105, 104, 2])), next.result.controls));
});

test("a candidate failure is ignored on illegal inputs, a wrong slow solution is invalid, a false rejection is visible", async t => {
  const f = setup(t);
  const { pack, proposed, batch } = reviewKit(f);
  const good = f.calls.transform;
  f.calls.transform = (role, out, input) =>
    (role === "quality-challenge-1" && Number(input) === 105) || (role === "quality-alt-0" && Number(input) === 104)
      ? "wrong"
      : good(role, out, input);
  f.calls.legal = input => Number(input) !== 2;
  const { handle, result } = await f.run(batch("existing", [2, 105, 104]));
  const report = inspectPackage(f.scope, { ...pack, cases: proposed }, [handle]);
  assert.equal(result.controls.rows[0].runs.length, 1);
  assert.equal(report.illegal, 1);
  assert.equal(report.falseRejections, 1);
  assert.equal(report.targets[1].invalid, 1);
  assert.deepEqual(report.targets[1].detected, []);
  assert.equal(report.targets[0].unknown, 2);
});

test("held-out implementations have a separate denominator and never supply package or development evidence", async t => {
  const f = setup(t);
  const { pack, proposed, batch } = reviewKit(f);
  const request = batch("bank", [105, 104, 2]);
  const { handle, result } = await f.run(request);
  const bank = evaluateBank(f.scope, { ...pack, cases: proposed }, [handle]);
  assert.deepEqual(bank, { evaluated: 2, detected: 2, inconclusive: 0, falseRejections: 0, valid: true });
  assert.throws(() => inspectPackage(f.scope, { ...pack, cases: proposed }, [handle], "bank"));
  assert.throws(() => inspectPackage(f.scope, { ...pack, cases: proposed }, [handle], "proposed"));
  assert(!JSON.stringify([handle, result, bank, ...f.rows.values(), f.calls.events]).includes(marker));
  const remote = await f.remote(f.calls.requests[0]);
  assert(remote.finished);
  assert(!JSON.stringify([remote, f.calls.logs, f.calls.uploads]).includes(marker));
  assert.deepEqual(remote.result.controls.rows, result.controls.rows);
});

test("control nodes can resume from the same private proof and stop on a missing physical observation", async t => {
  const f = setup(t, "validator");
  let saved;
  const runner = {
    authorize: noop,
    db: { manager: f.manager },
    job: f.job,
    async execute(node, work) {
      assert.equal(node.kind, "judge");
      assert(!JSON.stringify(node).includes("2001"));
      if (!saved) saved = { ...(await work()), ref: { digest: digest("private") }, operationId: crypto.randomUUID() };
      return saved;
    }
  };
  const run = () =>
    controlNode(runner, f.service, f.batch, [{ input: { ref: { digest: digest(1) } }, purpose: "source" }]);
  const first = await run();
  const second = await run();
  const { verificationNode } = require("./verification/engine.ts");
  const verify = () =>
    verificationNode(
      {
        ...runner,
        execute: async (node, work) => {
          assert.equal(node.kind, "verify");
          assert.equal(node.parents[1].input.operationId, saved.operationId);
          assert(!JSON.stringify(node).includes(marker));
          const result = await work();
          assert.equal(JSON.parse(result.bytes).outcome, "pass");
          return { ...result, operationId: crypto.randomUUID(), ref: { digest: digest("report") } };
        }
      },
      f.plan,
      { fixtures: [second] },
      [{ input: { ref: { digest: digest(1) } }, purpose: "source" }]
    );
  assert.equal((await verify()).purpose, "evidence");
  assert.equal(first.receipt, second.receipt);
  assert.equal(f.calls.requests.length, 1);
  f.rows.delete(first.receipt);
  await assert.rejects(verify(), /OPERATION_DEPENDENCY_CONFLICT/);
  await assert.rejects(run(), /OPERATION_DEPENDENCY_CONFLICT/);
});

async function generation(t, { partial = false, small = false, poor, prior = false } = {}) {
  const f = setup(t);
  await provisionDataset(t, f);
  const { plan, job, scope, calls, request } = f;
  const checker = request.checker;
  delete request.checker;
  Object.assign(request, { checkerCode: scope.checkerCode, profiles: scope.profiles, dataset: job.state.dataset });
  request.stdCode = "int main(){int n;std::cin>>n;std::cout<<2*n;}";
  request.quality.oracleCode = 'int main(){long v;scanf("%ld", &v);printf("%ld",v+v);}';
  request.quality.alternatives[0].code = "int main(){return independent();}";
  request.quality.oracleDomain = { method: "enumerate", description: "integers", maxBytes: 1048576 };
  request.quality.challenges[1].kind = "slow";
  if (small) Object.assign(request.quality, { extraAttempts: 2, smallGeneratorSearch: 1 });
  if (small === "batch")
    Object.assign(request.quality, { searchBatches: 1, extraAttempts: wire.searchBudget(request.quality.challenges) });
  plan.official = {
    assignment: require("./verification/engine.ts").assignment(request),
    approvedDomains: [],
    development: [],
    targets: request.quality.challenges.map((c, i) => ({
      role: "quality-challenge-" + i,
      source: c.code,
      subtasks: c.subtasks,
      kind: c.kind,
      family: i ? "complexity" : "range"
    })),
    origins: [
      ["solution", request.stdCode],
      ["alternative", request.quality.alternatives[0].code],
      ["oracle", request.quality.oracleCode]
    ].map(([author, code]) => ({
      author,
      source: sourceDigest(code),
      algorithm: author,
      invariants: author,
      session: crypto.randomUUID(),
      reads: []
    }))
  };
  const lookup = f.manager.findOneBy.bind(f.manager);
  const authors = new Map();
  plan.official.challenges = plan.official.targets.map(c => ({
    author: "challenge",
    source: sourceDigest(c.source),
    session: crypto.randomUUID(),
    reads: []
  }));
  for (const origin of [...plan.official.origins, ...plan.official.challenges]) {
    const { session, author } = origin;
    const artifactId = (origin.artifactId = crypto.randomUUID());
    const operationId = crypto.randomUUID();
    const scope = { jobId: job.id, ownerId: job.ownerId };
    authors.set(artifactId, {
      ...scope,
      id: artifactId,
      digest: origin.source,
      role: author,
      origin: "model",
      visibility: author === "solution" ? "development" : "independent",
      sessionId: session,
      operationId
    });
    authors.set(operationId, { ...scope, id: operationId, sessionId: session, status: "completed" });
    authors.set(session, { ...scope, id: session, status: "closed", role: author });
  }
  f.manager.findOneBy = async (entity, where) => {
    const found = authors.get(where.id);
    if (found && Object.entries(where).every(([key, value]) => found[key] === value)) return found;
    return lookup(entity, where);
  };
  f.authors = authors;
  const fixtures = await f.run();
  if (poor) {
    const previous = calls.exit;
    calls.exit = (role, input, options, outside, status) => {
      if (role !== "quality-challenge-0" || Number(input) !== 17 || poor === "constant")
        return previous(role, input, options, outside, status);
      if (options.stderr !== "/dev/null") fs.writeFileSync(outside(options.stderr), "");
      return {
        status:
          poor === "RE" ? status.RuntimeError : poor === "TLE" ? status.TimeLimitExceeded : status.MemoryLimitExceeded,
        code: 1,
        termination: "signaled",
        time: 1000000000,
        memory: 1024
      };
    };
  }
  request.verification = officialPolicy(plan, request.verification);
  if (!prior) request.verification.targetMeanings = 1;
  calls.timeout = (name, input) => name === "quality-challenge-1" && Number(input) === 102;
  calls.transform = (role, out, input) => {
    if (small === "batch" && ["quality-small-make", "make"].includes(role)) {
      const index = Number(input.split(" ")[1]) - wire.AI_SEARCH_START;
      if (index >= 0) return (index === 20 ? 301 : 600 + index) + "\n";
    }
    if (small && role === "quality-small-make" && Number(input.split(" ")[1]) >= 1e9) return "301\n";
    if (role === "quality-small-make") return 10 + Number(input.split(" ")[1]) + "\n";
    if (
      role === "quality-challenge-0" &&
      poor &&
      Number(input) > 12 &&
      Number(input) < 100 &&
      (poor === "constant" || Number(input) === 19)
    )
      return "guess\n";
    if (role === "quality-challenge-0")
      return (small ? Number(input) === 13 || Number(input) === 301 : Number(input) === 101)
        ? partial
          ? "partial"
          : "wrong\n"
        : String(2 * Number(input)) + "\n";
    if (role === "quality-challenge-1") return String(2 * Number(input)) + "\n";
    return out;
  };
  if (poor) {
    await assert.rejects(f.service.run(job, request, noop, noop), error => {
      assert.equal(error.code, "AI_TARGET_REJECTED", error.stack);
      assert.equal(error.reason, poor === "constant" ? "near-constant-output" : "small-case-execution-failed");
      assert.equal(error.role, "quality-challenge-0");
      return true;
    });
    return f;
  }
  const result = await f.service.run(job, request, noop, noop);
  return { ...f, result, checker, evidence: { fixtures: [fixtures.handle], final: { request, result } } };
}

test("a saved official request without target meanings keeps its original receipts through collection", async t => {
  const { result, manager, plan, evidence } = await generation(t, { prior: true });
  const { checks } = result.execution.verification;
  assert(checks.some(item => item.answerDigest && item.outcome === "pass"));
  assert(checks.every(item => !("expectedMeaning" in item)));
  assert.equal(
    (await requireVerified(manager, plan, { ...evidence, final: structuredClone(evidence.final) })).outcome,
    "pass"
  );
});

test("the official checker accepts a fresh adversarial small draw and preserves its full-size slow witness", async t => {
  const { manager, plan, result, evidence, calls } = await generation(t, { small: true });
  const report = await requireVerified(manager, plan, evidence);
  assert.equal(report.outcome, "pass");
  assert.deepEqual(
    report.targets.map(r => r.witnesses),
    [[3], [2]]
  );
  assert.deepEqual(result.validation.quality.matrix[2], { case: 3, killed: ["boundary"], passed: ["other"] });
  assert.equal(result.corpus[2].generator, "quality-small-make");
  assert.equal(result.corpus[2].origin, "adversarial");
  assert.equal(result.validation.quality.extraAttemptsUsed, 1);
  assert.equal(result.validation.quality.fuzzDistinct, 64);
  assert.equal(result.execution.verification.checks.filter(c => c.phase === "confirmation").length, 2);
  const actual = calls.requests.at(-1);
  result.corpus[2].generator = "make";
  assert.throws(() => executionReceipts(actual, actual.operationKey, result), /INVALID_SANDBOX_RESPONSE/);
  await assert.rejects(requireVerified(manager, plan, evidence));
});

test("an official custom checker binds a late search replacement and the digest of unused rows", async t => {
  const { manager, plan, evidence, result, rows } = await generation(t, { small: "batch" });
  const report = await requireVerified(manager, plan, evidence);
  assert.equal(report.outcome, "pass");
  assert.equal(result.corpus[2].scenarioIndex, wire.AI_SEARCH_START + 20);
  assert.equal(result.corpus[2].generator, "quality-small-make");
  assert.equal(result.execution.verification.checks.filter(c => c.phase === "confirmation").length, 2);
  const receipt = [...rows.values()].find(r => r.summary.unusedSearch);
  assert(receipt.summary.unusedSearch.count > 20);
  receipt.summary.unusedSearch.digest = "0".repeat(64);
  await assert.rejects(requireVerified(manager, plan, evidence), /OPERATION_DEPENDENCY_CONFLICT/);
});

for (const fault of ["RE", "TLE", "MLE", "constant"])
  test("validated " + fault + " target rejection saves failed work exactly once before replacement", async t => {
    const { rows, job } = await generation(t, { poor: fault });
    const all = [...rows.values()];
    const failed = all.filter(row => row.kind === "operation" && row.outcome === "fail");
    assert.equal(failed.length, 1);
    const [summary] = failed;
    const attempt = all.filter(row => row.attemptId === summary.attemptId);
    assert.equal(summary.summary.rejectedTarget.role, "quality-challenge-0");
    assert.equal(job.state.measuredWork.attempts.filter(id => id === summary.attemptId).length, 1);
    assert(attempt.some(r => r.kind === "build" && r.fresh));
    const observations = attempt.filter(r => r.kind === "comparison" || r.kind === "run");
    assert(observations.every(r => !r.summary.credit));
    assert(observations.some(r => r.fresh && r.summary.item.timeMs > 0));
    if (fault !== "constant")
      assert(
        observations.some(
          r => r.kind === "run" && r.summary.item.role === "quality-challenge-0" && r.summary.item.outcome === fault
        )
      );
    const usage = require("./graph/accounting.ts").verificationUsage([summary, summary]);
    assert.equal(usage.attempts, 1);
    assert.equal(usage.launches, observations.filter(r => r.fresh && r.kind === "run").length);
    assert(usage.comparisons > 0 && usage.freshBuilds > 0 && usage.compilerSteps > 0);
  });
test("seeded final gate binds cohorts, exact rows, three fresh limits, all control receipts and independent contexts across restart", async t => {
  const { manager, plan, result, evidence, rows, calls, authors } = await generation(t);
  const report = await requireVerified(manager, plan, evidence);
  assert.equal(report.outcome, "pass");
  assert.equal(report.obligations.find(o => o.id === "publication").outcome, "inconclusive");
  assert.deepEqual(
    report.targets.map(r => r.witnesses),
    [[1], [2]]
  );
  assert.deepEqual(result.validation.quality.matrix[1], { case: 2, killed: ["other"], passed: ["boundary"] });
  assert.deepEqual(
    result.execution.verification.checks.filter(r => r.outcome === "TLE").map(r => r.trial),
    [undefined, 1, 2]
  );
  assert.equal(
    [...rows.values()].filter(r => r.kind === "run" && r.summary.item.phase === "confirmation" && r.summary.credit)
      .length,
    2
  );
  const restored = await requireVerified(manager, structuredClone(plan), {
    fixtures: evidence.fixtures,
    final: structuredClone(evidence.final)
  });
  assert.deepEqual(restored, report);
  assert.equal(calls.requests.length, 2);
  const actual = calls.requests.at(-1);
  const killed = result.execution.verification.checks.find(
    c => c.role === "quality-challenge-0" && c.basis === "reference_output" && c.outcome === "WA"
  );
  assert.equal(killed.score, 0);
  assert.match(killed.answerDigest, /^[a-f0-9]{64}$/);
  const same = structuredClone(result);
  const absent = structuredClone(result);
  delete absent.execution.verification.checks.find(item => item.expectedMeaning).expectedMeaning;
  assert.throws(() => executionReceipts(actual, actual.operationKey, absent), /INVALID_SANDBOX_RESPONSE/);
  for (const item of same.execution.verification.checks)
    if (item.role === "quality-challenge-0" && item.basis === "candidate_oracle" && item.outcome === "pass") {
      assert.match(item.expectedMeaning, /^[a-f0-9]{64}$/);
      item.expectedMeaning = digest("one accepted meaning");
    }
  assert.throws(
    () => executionReceipts(actual, actual.operationKey, same),
    e => e.reason === "two-distinct-correct-answers-required"
  );
  const guessed = structuredClone(result);
  for (const item of guessed.execution.verification.checks)
    if (item.role === "quality-challenge-0" && item.basis === "candidate_oracle") item.answerDigest = digest("yes");
  assert.throws(
    () => executionReceipts(actual, actual.operationKey, guessed),
    error => {
      assert.equal(error.code, "AI_TARGET_REJECTED");
      const { route } = require("./verification/goals-job.ts");
      assert.deepEqual(route(error, { graph: { runner: {} } }, {}), {
        file: "quality-challenge-0",
        obligation: "challenge",
        kind: "near-constant-output"
      });
      return true;
    }
  );
  for (const change of [
    r => {
      delete r.execution.verification.checks.find(
        c => c.role === "quality-challenge-0" && c.basis === "candidate_oracle"
      ).answerDigest;
    },
    r =>
      (r.execution.verification.checks.find(
        c => c.role === "quality-challenge-0" && c.basis === "reference_output" && c.outcome === "WA"
      ).score = 50),
    r => (r.validation.quality.matrix[1].passed = []),
    r => (r.execution.verification.checks.find(c => c.trial === 2).trial = 1),
    r => (r.execution.verification.checks.find(c => c.trial === 1).outcome = "MLE"),
    r =>
      (r.execution.verification.checks.find(c => c.role === "validator" && c.phase === "holdout").outcome = "failed"),
    r =>
      (r.execution.verification.checks.find(
        c => c.role === "quality-alt-0" && c.phase === "holdout" && c.basis
      ).outcome = "WA"),
    r =>
      (r.execution.verification.checks.find(c => c.trial === 1).origin = { attempt: r.execution.attemptId, ordinal: 0 })
  ]) {
    const fake = structuredClone(result);
    change(fake);
    assert.throws(() => executionReceipts(actual, actual.operationKey, fake));
  }
  const edited = structuredClone(plan);
  edited.official.origins[1].reads = [{ author: "solution", digest: digest(2) }];
  await assert.rejects(requireVerified(manager, edited, evidence));
  await assert.rejects(requireVerified(manager, plan, { ...evidence, fixtures: [] }));
  const oracle = authors.get(plan.official.origins[2].artifactId);
  oracle.visibility = "development";
  await assert.rejects(requireVerified(manager, plan, evidence));
  oracle.visibility = "independent";
  authors.get(oracle.sessionId).role = "solution";
  await assert.rejects(requireVerified(manager, plan, evidence));
  authors.get(oracle.sessionId).role = "oracle";
  authors.get(oracle.operationId).status = "running";
  await assert.rejects(requireVerified(manager, plan, evidence));
  authors.get(oracle.operationId).status = "completed";
  const missing = [...rows.values()].find(r => r.kind === "comparison" && r.summary.item.phase === "holdout");
  rows.delete(missing.id);
  await assert.rejects(requireVerified(manager, plan, evidence));
});

for (const kind of ["prompt", "tool", "log", "view"])
  test("private evidence and foreign roles are withheld at the " + kind + " boundary", () => {
    const { verificationView } = require("./verification/projection.ts");
    const embedded = { source: marker, algorithm: marker, proposedFix: marker, actual: marker, privateBank: marker };
    const report = {
      ...embedded,
      version: 1,
      policy: marker,
      outcome: "fail",
      proofs: [marker],
      targets: [embedded],
      obligations: [
        { id: "validatorControls", route: "validator", outcome: "fail", ...embedded },
        { id: "checkerControls", route: "checker", outcome: "fail", ...embedded },
        { id: marker, route: "validator", outcome: "fail" },
        { id: "samples", route: "validator", outcome: marker }
      ]
    };
    const result = verificationView(report, { kind, author: "validator" });
    assert(!JSON.stringify(result).includes(marker));
    if (kind === "view") assert.equal(result.obligations.length, 2);
    else if (kind === "log") assert.deepEqual(result, { version: 1, state: "fail" });
    else assert.deepEqual(result.repair, ["validatorControls"]);
  });

test("control dispatch rejects JSON grants and changed private input before sending source", async t => {
  const { batch, service, job, calls } = setup(t, "validator");
  const request = controlRequest(batch);
  await assert.rejects(service.run(job, structuredClone(request), noop, noop), /AI_CAPABILITY_UNSUPPORTED/);
  request.controls.items[0].input = Buffer.from(marker).toString("base64");
  await assert.rejects(service.run(job, request, noop, noop), /AI_CAPABILITY_UNSUPPORTED/);
  assert.equal(calls.requests.length, 0);
});

test("a repair must replay its own quarantined predicate as well as all current controls", async t => {
  const f = setup(t, "validator");
  const options = { artifact: "validator" };
  const scope = { ...f.scope, policy: verificationPolicy("repair", "Traditional", options).digest };
  const regressions = [
    {
      item: { kind: "validator", input: Buffer.from("invalid!").toString("base64"), subtask: 1 },
      label: "semantic",
      expected: false
    }
  ];
  const plan = { ...f.plan, goal: "repair", options, scope, regressions };
  const current = await f.run({ ...f.batch, scope });
  const missing = { fixtures: [current.handle] };
  assert.equal((await decide(f.manager, plan, missing)).outcome, "inconclusive");
  const regression = await f.run({ ...f.batch, scope, purpose: "regression", fixtures: regressions });
  const verified = { ...missing, regression: [regression.handle] };
  await requireVerified(f.manager, plan, verified);
  f.rows.get(current.handle.receipt).outcome = "fail";
  await assert.rejects(requireVerified(f.manager, plan, verified));
});

for (const memory of [false, true])
  test(
    (memory ? "MLE" : "TLE") + " is repeated on the old individual path without build or check receipts",
    async t => {
      const f = admissionFixture(t, false);
      const { calls, request, job, workflow } = f;
      const second = request.quality.challenges[1];
      second.kind = "slow";
      let n = 0;
      calls.memory = memory;
      calls.timeout = (role, input) => role === "quality-challenge-1" && Number(input) === 101 && ++n === 1;
      await assert.rejects(workflow.runSandbox(job, request, noop), /did not repeat/);
      assert.equal(n, 2);
    }
  );

test("tampered, missing and duplicate witness rows cannot be turned into final evidence by counters", () => {
  const { selectionRows } = require("./verification/selection.ts");
  const targets = [
    { id: "one", kind: "wrong", subtasks: [1] },
    { id: "two", kind: "slow", subtasks: [1] }
  ];
  const cases = [1, 2, 3].map(seed => ({ seed, subtask: 1 }));
  const valid = {
    fuzzPassed: 64,
    fuzzDistinct: 64,
    matrix: [
      { case: 1, killed: ["one"], passed: ["two"] },
      { case: 3, killed: ["two"], passed: ["one"] }
    ],
    replacements: [{ case: 3, moved: [], kills: ["two"] }],
    challengeResults: [
      { id: "one", tested: 2, kills: 1, killedBy: 1, verdict: "WA" },
      { id: "two", tested: 2, kills: 1, killedBy: 3, verdict: "MLE" }
    ]
  };
  assert.deepEqual(
    selectionRows(valid, targets, cases, true).map(c => c.unknown),
    [1, 1]
  );
  for (const mutate of [
    x => {
      x.matrix[1].passed = [];
      x.challengeResults[0].tested = 1;
    },
    x => x.matrix[1].killed.push("two"),
    x => (x.replacements[0].case = 1),
    x => (x.replacements[0].kills = ["one"]),
    x => (x.replacements[0].moved = ["one"]),
    x => (x.challengeResults[1].verdict = "RE"),
    x => x.fuzzDistinct--
  ]) {
    const r = structuredClone(valid);
    mutate(r);
    assert.throws(() => selectionRows(r, targets, cases, true));
  }
});

for (const [family, variants] of Object.entries(require("./verification/mutants.ts").substitutions))
  test("reviewed mutation sites are digest-bound and role-scoped for " + family, () => {
    const { mutant } = require("./verification/mutants.ts");
    const [from, to] = variants[0];
    const base = "prefix " + from + " suffix";
    const position = { digest: sourceDigest(base), offset: 7, ordinal: 2, family, substitution: 0, subtasks: [2] };
    const result = mutant(base, position);
    assert.equal(result.source, "prefix " + to + " suffix");
    assert.equal(result.role, "quality-challenge-2");
    assert.equal(result.kind, family === "complexity" ? "slow" : "wrong");
    assert.throws(() => mutant(base + "x", position));
    assert.throws(() => mutant(base, { ...position, offset: 2 }));
  });

test("unreviewed finite domains and absent independent semantic cases do not grant official coverage", async t => {
  const f = setup(t, "validator");
  const fixtures = f.fixtures.filter(x => x.label !== "boundary");
  const { handle } = await f.run({ ...f.batch, fixtures });
  const report = await decide(f.manager, { ...f.plan, fixtures }, { fixtures: [handle] });
  assert.equal(report.outcome, "inconclusive");
  const scope = { ...f.scope, policy: verificationPolicy("data", "Traditional").digest };
  const plan = {
    ...f.plan,
    scope,
    goal: "data",
    official: {
      assignment: digest(1),
      approvedDomains: [],
      development: [],
      targets: [{ kind: "wrong", role: "quality-challenge-0", source: "fault", family: "state", subtasks: [1] }]
    }
  };
  assert.throws(() =>
    officialPolicy(plan, { version: 1, task: digest("snapshot"), exhaustive: [{ subtask: 1, inputs: ["1"] }] })
  );
  assert.throws(() => verificationPolicy("repair", "Traditional", { artifact: "solve" }));
});

test("manual versions bind authorized registry bytes without activation, hash backfill or fixed-set writes", async t => {
  const { inspectVersion } = require("./verification/manual.ts");
  const { dataVersionDigest } = require("../problem/problem-data-version.service.ts");
  const f = setup(t);
  const { pack, batch } = reviewKit(f);
  const objects = new Map();
  const entry = (filename, contents) => {
    const uuid = crypto.randomUUID();
    objects.set(uuid, Buffer.from(contents));
    return { uuid, filename, sha256: sourceDigest(contents) };
  };
  const version = {
    problemId: 12,
    id: 6,
    problemType: "Traditional",
    samples: null,
    judgeInfo: {
      timeLimit: 1000,
      memoryLimit: 64,
      selfEval: { subtaskIds: [1], caseValueVersion: 1 },
      subtasks: [
        {
          testcases: [
            { inputFile: "a.in", outputFile: "a.out" },
            { inputFile: "a.in", outputFile: "a.out" },
            { inputFile: "b.in", outputFile: "b.out", timeLimit: 80 }
          ]
        }
      ]
    },
    testData: [entry("a.in", "2\n"), entry("a.out", "4\n"), entry("b.in", "3\n"), entry("b.out", "6\n")]
  };
  version.digest = dataVersionDigest(version);
  const original = structuredClone(version);
  const pin = { id: 6, problemId: 12, digest: version.digest };
  let reads = 0;
  const files = {
    getContentHashes: async ids =>
      Object.fromEntries(ids.map((id, i) => [id, i ? sourceDigest(objects.get(id)) : null])),
    getFileSizes: async ids => ids.map(id => objects.get(id).length),
    hashStoredObject: async id => ({ size: objects.get(id).length, sha256: sourceDigest(objects.get(id)) }),
    readObject: async id => {
      reads++;
      return objects.get(id);
    }
  };
  let allowed = true;
  const auth = async () => {
    if (!allowed) throw new Error("revoked");
  };
  const { members, batches } = await inspectVersion(version, pin, files, auth);
  assert.equal(reads, 0);
  assert.deepEqual(members.subtasks, [1]);
  assert.deepEqual(members.cases[0], pack.cases[0]);
  const handles = [];
  for await (const item of batches(f.scope, batch("existing", [2]).programs)) handles.push((await f.run(item)).handle);
  const report = inspectPackage(f.scope, { ...pack, ...members }, handles);
  assert.equal(reads, 2);
  assert.deepEqual([report.confirmed, report.unknown, report.distinct, report.cases], [1, 1, 2, 3]);
  assert.deepEqual(version, original);
  await assert.rejects(inspectVersion(version, { ...pin, id: 9 }, files, auth));
  const changed = structuredClone(version);
  changed.testData[0].sha256 = digest("wrong");
  await assert.rejects(inspectVersion(changed, pin, files, auth));
  const materialize = () => batches(f.scope, batch("existing", [2]).programs).next();
  objects.set(version.testData[0].uuid, Buffer.from("8\n"));
  await assert.rejects(materialize(), /OPERATION_DEPENDENCY_CONFLICT/);
  allowed = false;
  await assert.rejects(materialize(), /revoked/);
  const reordered = comparePackages(
    f.scope,
    pack,
    [],
    pack.cases.map((c, i) => ({ ...c, index: 3 - i })),
    []
  );
  assert.deepEqual([reordered.added, reordered.removed, reordered.replaced], [[], [], []]);
});

test("one legal value can be both example and boundary without duplicate validator launches", async t => {
  const f = setup(t, "validator");
  const fixtures = validatorFixtures({
    subtask: 1,
    valid: "1\n",
    boundaries: ["1\n"],
    whitespace: "tokens",
    mutations: [{ label: "subtask", input: "2\n" }]
  });
  assert.equal(fixtures.filter(c => text(c.item.input) === "1\n").length, 1);
  f.calls.legal = s => s.trim() === "1";
  const { handle } = await f.run({ ...f.batch, fixtures });
  await requireVerified(f.manager, { ...f.plan, fixtures }, { fixtures: [handle] });
  assert.equal(f.calls.executed.length, fixtures.length);
});

test("a false rejection of the trusted answer stops that row before any target is run", async t => {
  const f = setup(t);
  const { pack, batch } = reviewKit(f);
  f.calls.exit = (name, input, options, outside, status) => {
    if (name === "checker") {
      fs.writeFileSync(outside(options.stderr), "wrong answer " + marker);
      return { status: status.OK, code: 1, termination: "exited", time: 1000000, memory: 1024 };
    }
  };
  const { handle } = await f.run(batch("existing", [2]));
  const report = inspectPackage(f.scope, pack, [handle]);
  assert.equal(report.falseRejections, 1);
  assert.equal(report.confirmed, 0);
  assert.deepEqual(f.calls.executed, ["validator", "checker"]);
  assert(!report.targets.some(r => r.detected.length));
});

test("quarantined program compilation has to replay on the exact final source with three fresh observations", async t => {
  const f = setup(t);
  const { regressionKey, verifiedRegression } = require("./verification/regression.ts");
  const { job, service, request, manager } = f;
  const replay = {
    jobId: job.id,
    operation: "replay",
    problemType: "Traditional",
    cases: [],
    profiles: request.profiles,
    buildReceipts: { version: 1 },
    verification: request.verification,
    replay: { check: "compile", role: "std", repeat: 3, files: {}, programs: { std: request.stdCode } }
  };
  const key = regressionKey(replay, []);
  const result = await service.replay(job, replay, []);
  const observation = { request: replay, files: [], result };
  assert.equal(result.operation.key, key);
  assert.equal(result.execution.work.freshBuilds, 3);
  assert(await verifiedRegression(manager, key, observation, request, "std"));
  await assert.rejects(verifiedRegression(manager, key, observation, { ...request, stdCode: source("other") }, "std"));
  await assert.rejects(verifiedRegression(manager, key, observation, request, "make"));
  result.replay.runs[2].outcome = "failed";
  await assert.rejects(verifiedRegression(manager, key, observation, request, "std"));
});

test("an exact binary control uses the real comparison adapter without inventing a timing observation", async t => {
  const f = setup(t, "checker");
  const scope = { ...f.scope, checker: { type: "binary" } };
  delete scope.checkerCode;
  const fixtures = checkerFixtures({
    subtask: 1,
    input: "1\n",
    answer: "\0X",
    exactBinary: true,
    alternatives: [],
    invalid: [{ label: "semantic", actual: "\0Y" }]
  });
  const batch = { scope, fixtures, programs: [], purpose: "fixtures" };
  const { handle, result } = await f.run(batch);
  assert.equal(f.calls.checker, fixtures.length);
  for (const row of result.controls.rows) {
    const run = row.runs[0];
    assert.equal(run.role, "checker");
    assert.equal(run.timeMs, null);
    assert.equal(run.memoryBytes, null);
  }
  assert.equal(
    (await requireVerified(f.manager, { ...f.plan, scope, fixtures }, { fixtures: [handle] })).outcome,
    "pass"
  );
});

test("a 42 point custom checker result never earns the mandatory wrong-answer witness", async t => {
  await assert.rejects(generation(t, { partial: true }));
});
test("credible wrong targets pass two meanings even at 6 of 64 and reject skewed guesses and single-answer domains", () => {
  const { credibleTarget } = require("./ai-check-receipts.ts");
  const checks = Array.from({ length: 20 }, (_, i) => ({
    input: String(i),
    output: String(i),
    answerDigest: String(i),
    outcome: "pass"
  }));
  assert(credibleTarget(checks));
  assert(!credibleTarget(checks.map(c => ({ ...c, output: "same" }))));
  const sparse = Array.from({ length: 64 }, (_, i) => ({
    input: String(i),
    output: String(i),
    answerDigest: String(i % 3),
    outcome: i < 6 ? "pass" : "WA"
  }));
  assert(credibleTarget(sparse));
  assert(!credibleTarget(sparse.map(c => ({ ...c, answerDigest: c.outcome === "pass" ? "yes" : "no" }))));
  const constant = sparse.map((c, i) => ({
    ...c,
    outcome: i < 63 ? "pass" : "WA",
    output: "yes",
    answerDigest: "yes"
  }));
  assert(!credibleTarget(constant));
  const oneAnswer = constant.map(c => ({ ...c, outcome: "pass" }));
  assert(!credibleTarget(oneAnswer));
  assert(credibleTarget(oneAnswer, true));
  assert(!credibleTarget(sparse, true));
  assert(!credibleTarget(checks.map((c, i) => ({ ...c, output: i ? "0" : "1", answerDigest: i ? "0" : "1" }))));
  assert(!credibleTarget(checks.map(c => ({ ...c, output: "0", answerDigest: "0" }))));
  const { answerDigest } = require("../../../judge/src/aiChecks.ts");
  const semantic = (s, type, caseSensitive = true) => answerDigest(Buffer.from(s), type && { type, caseSensitive });
  for (const type of ["tokens", "lines", "integers", "floats", undefined]) {
    const padded = checks.map((c, i) => ({
      ...c,
      output: digest(i),
      answerDigest: semantic("0" + " ".repeat(i) + "\r\n", type)
    }));
    assert(!credibleTarget(padded), String(type));
    assert(!credibleTarget(padded.map(c => ({ ...c, answerDigest: undefined }))));
  }
  assert.equal(semantic("FoO\tBaR", "tokens", false), semantic("foo\nbar ", "tokens", false));
  assert.equal(semantic("a \r\nb  \n\n", "lines"), semantic("a\nb", "lines"));
  assert.notEqual(semantic("a\nb", "lines"), semantic("a b", "lines"));
  for (const blank of ["\v", "\f"]) {
    assert.equal(semantic("0" + blank + "\n1" + blank, "lines"), semantic("0\n1", "lines"));
    assert.notEqual(semantic("0" + blank + "1", "lines"), semantic("01", "lines"));
    for (const mode of ["tokens", undefined, "integers", "floats", "binary"])
      assert.notEqual(semantic("0" + blank + "\n", mode), semantic("0\n", mode));
    assert(
      !credibleTarget(
        checks.map((c, i) => ({ ...c, answerDigest: semantic(i % 2 ? "0\n" : "0" + blank + "\n", "lines") }))
      )
    );
  }
  assert.notEqual(semantic("a ", "binary"), semantic("a", "binary"));
  assert.equal(semantic("+1.0e0", "floats"), semantic("1", "floats"));
  const { referenceMutants } = require("./verification/mutants.ts");
  assert.deepEqual(
    referenceMutants("int main(){/* if (n<4) */ if(n>=3) n+=7;}", [1]).map(m => m.family),
    ["endpoint", "state"]
  );
});
test("family attribution needs a matching independently exposed fault and distinct passing controls", () => {
  const { familyControl, referenceMutants } = require("./verification/mutants.ts");
  const [probe] = referenceMutants("int main(){if(n<4) return 1;}", [1]);
  const target = { ...probe, role: "quality-challenge-2", source: "claimed endpoint" };
  const controls = ["1", "4", "5"].map(input => ({ input, subtask: 1 }));
  const rows = (role, scores) =>
    scores.map((score, index) => ({
      index,
      runs: [
        { role: "validator", verdict: "accept" },
        { role: "checker", verdict: "score", score: 100 },
        { role: "std", verdict: "score", score: 100 },
        { role, verdict: "score", score }
      ]
    }));
  const attribution = (scores, t = target, cases = controls) =>
    familyControl(t, probe, cases, rows(probe.role, [100, 0, 100]), rows(target.role, scores));
  assert(attribution([100, 0, 100]));
  for (const scores of [
    [0, 0, 100],
    [100, 100, 0],
    [100, 50, 100],
    [100, 100, 100],
    [100, 0]
  ])
    assert(!attribution(scores));
  assert(!attribution([100, 0, 100], { ...target, family: "range" }));
  assert(
    !attribution(
      [100, 0, 100],
      target,
      controls.map(c => ({ ...c, input: "4" }))
    )
  );
});
test("managed package filenames leave author programs and recipes untouched", async () => {
  const { manifestLayout } = require("./ai-testdata-plan.ts");
  const files = ["make.cpp", "std.cpp", "validator.cpp", "data.yaml"].map(filename => ({
    filename,
    uuid: crypto.randomUUID(),
    type: "TestData"
  }));
  const recipe = { generatorFile: "make.cpp", standardFile: "std.cpp", validatorFile: "validator.cpp" };
  const { keep, remove } = await manifestLayout(
    { findBy: async () => [] },
    { id: 1 },
    files,
    files.map(f => ({ ...f, filename: "ai-managed-job-" + f.filename })),
    { selfEval: recipe }
  );
  assert.deepEqual(keep, files);
  assert.deepEqual(remove, []);
  await assert.rejects(
    manifestLayout({ findBy: async () => [] }, { id: 1 }, files, files, { selfEval: recipe }, true),
    /make.cpp/
  );
  await assert.rejects(
    manifestLayout(
      { findBy: async () => [] },
      { id: 1 },
      [{ ...files[0], filename: "ai-managed-job-make.cpp" }],
      [{ ...files[0], filename: "ai-managed-job-make.cpp" }],
      {}
    ),
    /ai-managed-job-make.cpp/
  );
});

test("complete local controls frames validate transport separately and diagnostics redact unknown failures", async t => {
  const { runner, batch, calls, remote } = setup(t);
  const frame = JSON.parse(
    JSON.stringify({
      ...controlRequest(batch),
      operationKey: digest("op"),
      localOperationId: crypto.randomUUID(),
      requiredQualityPolicy: wire.AI_QUALITY_POLICY_VERSION,
      requiredReceiptVersion: wire.AI_RECEIPT_VERSION
    })
  );
  const clean = runner.validateLocal(frame);
  assert(!("localOperationId" in clean));
  assert(wire.validControls(clean));
  assert(!wire.validControls(frame));
  for (const extra of [
    { localOperationId: "invalid" },
    { sampleSnapshot: {} },
    { replayInputId: crypto.randomUUID() },
    { unknown: true }
  ])
    assert.throws(() => runner.validateLocal({ ...frame, ...extra }));
  const { runnerDiagnostic } = require("../../../judge/src/aiFailure.ts");
  assert.equal(runnerDiagnostic(new Error("Invalid verification controls")), "Invalid verification controls");
  assert.equal(runnerDiagnostic(new Error("Invalid verification controls " + marker)), "AI execution failed");
  const request = { ...clean, validatorCode: marker, unexpected: true };
  calls.logs = [];
  const failure = await remote(request);
  assert.equal(failure.status, "Failed");
  assert.equal(calls.logs.length, 1);
  assert.match(JSON.stringify(calls.logs), /Invalid verification controls/);
  assert(!JSON.stringify(calls.logs).includes(marker));
});

test("float pass and output diversity use the configured absolute and relative tolerances", async t => {
  const file = require("node:path").join(require("node:os").tmpdir(), crypto.randomUUID());
  t.after(() => fs.rmSync(file, { force: true }));
  const { AiChecks, answerDigest } = require("../../../judge/src/aiChecks.ts");
  const { credibleTarget } = require("./ai-check-receipts.ts");
  async function credible(values, expected, precision, meanings = true) {
    const role = "quality-challenge-0";
    const builds = {
      items: [role, "quality-oracle"].map(name => ({ role: name, key: digest(name), binary: digest(name) }))
    };
    const checks = new AiChecks(
      {
        checker: { type: "floats", precision },
        buildReceipts: { version: 1 },
        verification: { version: 1, official: 1, task: digest("fixture"), ...(meanings && { targetMeanings: 1 }) }
      },
      builds,
      {},
      { run: async (_key, _fresh, work) => work() },
      crypto.randomUUID()
    );
    checks.phase = "independent";
    fs.writeFileSync(file, expected[0], { mode: 0o600 });
    for (let i = 0; i < 4; i++) {
      await checks.compare(
        role,
        Buffer.from(String(i)),
        Buffer.from(values[i % values.length]),
        i === 0 ? { path: file } : Buffer.from(expected[i % expected.length]),
        "candidate_oracle",
        async mark => mark()
      );
    }
    const report = JSON.parse(JSON.stringify(checks.report));
    assert(wire.validVerificationReport(report));
    assert(report.checks.every(item => !!item.expectedMeaning === meanings));
    if (!meanings)
      assert.equal(report.checks[0].answerDigest, answerDigest(Buffer.from(values[0]), { type: "floats", precision }));
    return credibleTarget(report.checks);
  }
  assert(!(await credible(["1.0000", "1.0001"], ["1"], 3)));
  assert(!(await credible(["0.9992", "1.0009"], ["1", "1.0001"], 3)));
  assert(!(await credible(["1000", "1000.8"], ["1000", "1000.8"], 3)));
  assert(!(await credible(["1", "1.0001"], ["0.9992", "1.0009"], 3)));
  assert(await credible(["1.0000", "1.0001"], ["1", "1.0001"], 6));
  assert(await credible(["1.0000", "1.0001"], ["1", "1.0001"], 6, false));
  assert(await credible(["1 0", "1 0.02"], ["1 0", "1 0.02"], 3));
  const suffix = ["0", "1"].map(s => "2 ".repeat(256) + s);
  assert(await credible(suffix, suffix, 3));
  assert(!(await credible(["1", "0x1p0"], ["1", "0x1p0"], 3)));
});
