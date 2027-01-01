const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { runnerFixture } = require("./ai-runner-contract.fixture.cjs");
const protocol = require("@libreoj/judge-protocol");
const { prepareProtocol } = require("./ai-protocol-execution.ts");
const { executionReceipts } = require("./ai-execution-receipts.ts");
const { aiRequirements, skippedAiRequirements } = require("../judge/ai-requirements.ts");
const noop = async () => {};
const judge = path.resolve(__dirname, "../../../judge/src");
const { ProtocolDialog, Transcript, classifyProtocol, malformedMessage } = require(
  path.join(judge, "aiProtocolDialog.ts")
);
const { checkProtocolSymbols } = require(path.join(judge, "aiProtocolLink.ts"));

const {
  numeric,
  query,
  header,
  functions,
  grader,
  solution,
  state,
  referee,
  interactive,
  native
} = require("./ai-protocol-native.fixture.cjs");

function fixture(t, communication = false, real = false) {
  const f = runnerFixture(t, real ? native : undefined);
  const job = { id: randomUUID(), ownerId: 21, runToken: randomUUID(), state: {}, input: {} };
  const objects = new Map();
  function put(role, source, visibility = "development") {
    const bytes = Buffer.from(source);
    const ref = { id: randomUUID(), revision: 1, digest: createHash("sha256").update(bytes).digest("hex") };
    objects.set(ref.id, { info: { jobId: job.id, ownerId: job.ownerId, role, visibility, ref }, bytes });
    return ref;
  }
  let reads = 0;
  const artifacts = {
    async read(scope, ref, view) {
      assert.deepEqual(scope, { jobId: job.id, ownerId: job.ownerId });
      reads++;
      const result = objects.get(ref.id);
      if (result.info.role === "header") assert.equal(view, "public");
      if (result.info.role === "input") assert.equal(view, "development");
      return result;
    }
  };
  const rows = new Map();
  const execution = f.workflow.execution;
  execution.connection = {
    manager: {
      async insert(_, items) {
        for (const row of [items].flat()) rows.set(row.id, row);
      },
      async findOneBy(_, where) {
        return [...rows.values()].find(row => Object.keys(where).every(key => row[key] === where[key]));
      }
    }
  };
  execution.availableCapabilities = async () => [protocol.AI_RUNNER_CAPABILITIES];
  const snapshot = {
    contract: {
      version: 1,
      mode: communication ? "sequential_communication" : "interactive_stdio",
      lifetime: communication ? "two_fresh_processes" : "single_session",
      interface: communication
        ? { headers: [{ name: "relay.h", identity: header }], functions: structuredClone(functions) }
        : { headers: [], functions: [] },
      roles: (communication ? ["sender", "receiver"] : ["solution"]).map(name => ({
        name,
        permittedInformation: [name + " public contract"]
      })),
      framing: "one line",
      scoring: { scope: "case", reduction: "binary", metric: "correct response" }
    },
    type: communication ? "Communication" : "Interaction",
    judgeInfo: {},
    headers: {},
    timeLimitMs: 1200,
    memoryLimitMiB: 64
  };
  if (communication) {
    snapshot.headers["relay.h"] = put("header", header, "public");
    snapshot.grader = put("grader", grader, "author");
  }
  const run = request => execution.run(job, request, noop, noop);
  const prepare = call => prepareProtocol(job, artifacts, snapshot, { operationId: randomUUID(), ...call });
  const setup = async () => {
    const request = await prepare({ kind: "inspect" });
    const inspect = await run(request);
    assert.equal(inspect.protocol.status, "passed", JSON.stringify(inspect.protocol));
    return { pin: request.protocol.pin, inspection: inspect.protocolReceiptId };
  };
  const sample = {
    input: put("input", state),
    simulator: put(communication ? "manager" : "interactor", referee),
    solution: put("solution", communication ? solution : interactive),
    stages: communication
      ? [
          { ...numeric, incoming: [{ oneOf: ["1 8\n"] }] },
          { ...numeric, incoming: [{ forward: true, prefix: "2 ", suffix: "\n" }] }
        ]
      : [query]
  };
  return { ...f, snapshot, prepare, setup, run, execution, job, rows, put, objects, sample, reads: () => reads };
}

test("persistent duplex, cross-case scoring and unsupported helpers stop before the first read", async t => {
  const f = fixture(t);
  const s = f.snapshot;
  for (const [change, reason] of [
    [s => (s.contract.mode = "persistent_duplex"), /remain live/],
    [s => (s.contract.scoring.scope = "subtask"), /Combining scores/],
    [s => (s.contract.scoring.reduction = "max"), /Combining scores/],
    [s => (s.judgeInfo.interactor = { filename: "a.cpp", interface: "shm", language: "cpp" }), /standard-I\/O/],
    [s => (s.judgeInfo.interactor = { filename: "a.cpp", interface: "stdio", language: "python" }), /standard-I\/O/],
    [s => (s.judgeInfo.manager = {}), /standard-I\/O/],
    [s => (s.judgeInfo.grader = { filename: "grader.cpp" }), /missing from the snapshot/],
    [s => s.contract.interface.headers.push({ name: "missing.h", identity: "1" }), /public header/]
  ]) {
    const saved = structuredClone(s);
    change(s);
    await assert.rejects(f.prepare({ kind: "inspect" }), reason);
    Object.assign(s, saved);
  }
  assert.equal(f.reads(), 0);
  assert.deepEqual(f.calls.requests, []);
});

test("one successful inspection receipt binds every author, contract and worker dependency", async t => {
  const f = fixture(t, true, true);
  const s = f.snapshot;
  const helper = {
    filename: "manager.cpp",
    interface: "run-twice",
    language: "cpp",
    compileAndRunOptions: protocol.AI_DEFAULT_COMPILE_OPTIONS,
    timeLimit: 3600,
    memoryLimit: 128
  };
  s.judgeInfo.manager = helper;
  s.helper = f.put("manager", referee, "public");
  const p = await f.setup();
  const call = { ...p, kind: "link", solution: f.sample.solution };
  const original = await f.prepare(call);
  assert.equal(original.profiles.roles.manager.timeLimitMs, 3600);
  assert.deepEqual(aiRequirements(original), ["ai:protocolExecution:1", "ai:buildReceipts:1"]);
  assert(!skippedAiRequirements(protocol.AI_RUNNER_CAPABILITIES).includes("ai:protocolExecution:1"));
  const legacy = { ...protocol.AI_RUNNER_CAPABILITIES, protocolExecution: undefined };
  assert(protocol.currentRunnerCapabilities(legacy));
  assert(skippedAiRequirements(legacy).includes("ai:protocolExecution:1"));
  f.execution.availableCapabilities = async () => [legacy];
  await assert.rejects(f.run(original), /AI_CAPABILITY_UNSUPPORTED/);
  f.execution.availableCapabilities = async () => [protocol.AI_RUNNER_CAPABILITIES];
  await assert.rejects(f.run(structuredClone(original)), /ARTIFACT_UNAVAILABLE/);
  await assert.rejects(f.run(await f.prepare({ ...call, inspection: randomUUID() })), /Inspect this exact/);
  const independent = await f.prepare({ ...call, simulator: f.put("manager", referee + " // private draft") });
  assert.equal(independent.protocol.pin, p.pin);
  assert.notEqual(independent.managerCode, original.managerCode);
  assert.equal((await f.prepare(call)).managerCode, referee);
  for (const change of [
    s => (s.contract.interface.functions[2].owner = "contestant"),
    s => (s.contract.interface.functions[0].signature = "int Encode(long x);"),
    s => s.contract.roles[1].permittedInformation.push("more"),
    s => (s.grader = f.put("grader", grader + " ", "author")),
    s => (s.helper = f.put("manager", referee + " ", "public")),
    s => (s.headers["relay.h"] = f.put("header", header + " ", "public")),
    s => s.judgeInfo.manager.timeLimit++
  ]) {
    const saved = structuredClone(s);
    change(s);
    await assert.rejects(f.prepare(call), /unsupported or stale|header differs/);
    Object.assign(s, saved);
  }
  s.contract.interface.functions.pop();
  await assert.rejects(f.prepare(call), /no declared role/);
  s.contract.interface.functions.push({ ...functions[2] });
  s.contract.interface.functions.push({ ...functions[0] });
  await assert.rejects(f.prepare(call), /more than one signature/);
  const frame = { ...structuredClone(original), operationKey: "a".repeat(64), localOperationId: randomUUID() };
  assert(!protocol.validProtocolRequest(frame));
  assert(protocol.validProtocolRequest(f.runner.validateLocal(frame)));
  for (const extra of [
    { sampleSnapshot: {} },
    { replayInputId: randomUUID() },
    { localOperationId: "bad" },
    { unexpected: true }
  ])
    assert.throws(() => f.runner.validateLocal({ ...frame, ...extra }));
  const invalid = structuredClone(original);
  invalid.graderCode += " ";
  invalid.operationKey = "a".repeat(64);
  assert.throws(() => f.runner.validate(invalid), /Invalid protocol/);
});

test("only same-job public or development artifacts reach the simulator", async t => {
  const f = fixture(t);
  const p = await f.setup();
  const call = { ...p, ...f.sample, kind: "simulate" };
  for (const [key, role, vis] of [
    ["input", "input", "holdout"],
    ["input", "sample", "development"],
    ["input", "input", "shadow"],
    ["input", "input", "author"],
    ["simulator", "interactor", "independent"],
    ["solution", "solution", "author"]
  ])
    await assert.rejects(f.prepare({ ...call, [key]: f.put(role, state, vis) }), /ARTIFACT_UNAVAILABLE/);
  f.objects.get(call.input.id).info.jobId = randomUUID();
  await assert.rejects(f.prepare(call), /ARTIFACT_UNAVAILABLE/);
  const forged = await f.prepare({ ...call, input: f.put("sample", "public", "public") });
  forged.protocol.example.stages[0].payloadBytes++;
  await assert.rejects(f.run(forged), /ARTIFACT_UNAVAILABLE/);
  assert.equal(f.calls.requests.length, 1);
});

const cases = [
  ["bad_framing", "? NaN\n", query],
  ["wrong_length", "9\nabc", { ...numeric, framing: "length" }],
  ["excess_queries", "? 2\n? 4\n? 8\n", query],
  ["illegal_query", "? 999\n", query]
];
for (const [cause, wire, policy] of cases)
  test("one attributable wire failure for " + cause, () => {
    const d = new ProtocolDialog(1, "interactor", policy);
    const out = [];
    for (const part of Buffer.from(wire)) d.feed("to_helper", Buffer.of(part), line => out.push(line.toString()));
    d.eof("to_helper");
    assert.deepEqual(d.diagnosis, { cause, role: "std" });
    assert.deepEqual(out, cause === "excess_queries" ? ["? 2\n", "? 4\n"] : []);
  });

test("a private message to the wrong role never crosses the relay even when split", () => {
  const transcript = new Transcript(() => 12);
  const d = new ProtocolDialog(
    2,
    "manager",
    { ...numeric, incoming: [{ forward: true, prefix: "2 ", suffix: "\n" }] },
    Buffer.from("3"),
    transcript
  );
  const delivered = [];
  for (const bytes of ["2 ", state, "\n"]) d.feed("to_solution", Buffer.from(bytes), b => delivered.push(b));
  assert.deepEqual(d.diagnosis, { cause: "information_flow", role: "manager" });
  assert.deepEqual(delivered, []);
  assert(!JSON.stringify(transcript).includes(state));
});
test("the event clock and both independent transcript ceilings are enforced during a real exchange", () => {
  let now = 0;
  const transcript = new Transcript(() => now++);
  const d = new ProtocolDialog(
    1,
    "interactor",
    { ...query, queries: { ...query.queries, max: 100 }, incoming: Array(100).fill({ oneOf: ["0\n", "1\n"] }) },
    undefined,
    transcript
  );
  for (let i = 0; i < 100; i++) {
    d.feed("to_helper", Buffer.from("? 1\n"), () => {});
    d.feed("to_solution", Buffer.from("1\n"), () => {});
  }
  assert.equal(d.messages, 200);
  assert.equal(transcript.truncated, true);
  assert.equal(transcript.events.length, protocol.protocolLimits.transcriptMessages);
  assert(Buffer.byteLength(JSON.stringify(transcript.events)) <= protocol.protocolLimits.transcriptBytes);
  assert.deepEqual(
    transcript.events.slice(0, 2).map(e => [e.direction, e.atMs, e.bytes, e.frame]),
    [
      ["to_helper", 0, 4, "query"],
      ["to_solution", 1, 2, "message"]
    ]
  );
  d.feed("to_helper", Buffer.alloc(protocol.protocolLimits.wireBytes), () => assert.fail("wire cap"));
  assert.deepEqual(d.diagnosis, { cause: "livelock", role: "std" });
});

const observation = {
  helper: "interactor",
  verdict: "rejected",
  helperTimedOut: false,
  contestant: "normal",
  busy: false,
  answered: true,
  mutation: false
};
for (const [why, delta, role] of [
  ["early_exit", { contestant: "exited" }, "std"],
  ["deadlock", { contestant: "timeout" }, "both"],
  ["livelock", { contestant: "timeout", busy: true }, "std"],
  [
    "helper_failure",
    { verdict: "failed", contestant: "exited", wire: { role: "std", cause: "bad_framing" } },
    "interactor"
  ],
  ["helper_failure", { verdict: "failed", helper: "manager", helperTimedOut: true }, "manager"],
  ["accepted_malformed", { verdict: "accepted", mutation: true }, "interactor"]
])
  test(why + " belongs to " + role, () => {
    assert.deepEqual(classifyProtocol({ ...observation, ...delta }), { cause: why, role });
  });
for (const [fault, expected] of [
  ["truncated", "2\nx"],
  ["oversized", "17\n" + "9".repeat(17)],
  ["empty", "0\n"],
  ["non_numeric", "3\nNaN"],
  ["out_of_range", "3\n100"],
  ["silence", ""],
  ["broken_pipe", ""]
])
  test("the malformed " + fault + " probe requires an explicit rejection", () => {
    assert.equal(malformedMessage({ ...numeric, framing: "length" }, fault).toString(), expected);
    assert.equal(classifyProtocol({ ...observation, mutation: true }), undefined);
    assert.equal(
      classifyProtocol({ ...observation, mutation: true, verdict: "failed", helperTimedOut: true }).cause,
      "helper_failure"
    );
  });

test("the symbol owner is checked independently of whether the final link succeeds", () => {
  const table = [
    "/a/std.o: _Z6Encodei T 0 1",
    "/a/std.o: _Z6Decodei T 0 2",
    "/a/grader.o: _Z3Puti T 0 1",
    "/a/grader.o: main T 0 1"
  ];
  checkProtocolSymbols({ functions }, table.join("\n"));
  for (const [name, kind] of [
    ["std.o: main T", "own_main"],
    ["std.o: _Z7Unknownv T", "extra_symbol"],
    ["std.o: _Z3Puti T", "wrong_owner"]
  ]) {
    assert.throws(
      () => checkProtocolSymbols({ functions }, table.join("\n") + "\n/x/" + name + " 0 1"),
      e => e.diagnosis?.cause === kind
    );
  }
  assert.throws(
    () => checkProtocolSymbols({ functions }, table.filter(x => !x.includes("Put")).join("\n")),
    e => e.diagnosis?.role === "grader" && e.diagnosis?.cause === "missing_callback" && e.diagnosis.declaration === 2
  );
});

test("native sequential communication has fresh contestants, one explicit forwarded value and a private manager state", async t => {
  const f = fixture(t, true, true);
  const inspect = await f.setup();
  const request = await f.prepare({ ...inspect, kind: "simulate", ...f.sample });
  const result = await f.run(request);
  const observed = result.protocol;
  assert.equal(observed.status, "passed", JSON.stringify(observed));
  assert.deepEqual(
    observed.transcript.map(e => [e.stage, e.direction, e.frame]),
    [
      [1, "to_solution", "message"],
      [1, "to_helper", "answer"],
      [2, "to_solution", "message"],
      [2, "to_helper", "answer"]
    ]
  );
  assert.equal(observed.runs.length, 2);
  const view = protocol.protocolTranscript(request, observed, "receiver");
  assert.deepEqual(
    view.events.map(event => event.bytes),
    [4, 2]
  );
  assert.equal(view.events[0].atMs, 0);
  assert.equal(view.origin, "development");
  assert.equal(protocol.protocolTranscript(request, observed, "another"), null);
  const starts = f.calls.executed;
  assert.equal(starts.length, 4);
  assert.equal(new Set(starts.map(r => r.pid)).size, 4);
  assert.equal(new Set(starts.map(r => r.temp)).size, 4);
  assert.equal(new Set(starts.map(r => r.cwd)).size, 4);
  assert(starts.every(r => !fs.existsSync(r.cwd)));
  assert.equal(f.calls.active.size, 0);
  const receipt = f.rows.get(result.protocolReceiptId);
  assert.equal(receipt.outcome, "pass");
  assert.equal(receipt.summary.protocol.report, protocol.aiContractDigest(observed));
  assert.equal(receipt.summary.counters.programLaunches, 4);
  assert.equal(receipt.summary.phase, "development");
  assert.deepEqual(
    receipt.summary.builds.map(id => f.rows.get(id).summary.subject.role),
    ["std", "manager"]
  );
  assert(!JSON.stringify([result, [...f.rows.values()]]).includes(state));
  const r = f.calls.requests.at(-1);
  const tamper = structuredClone(result);
  tamper.protocol.runs.pop();
  assert.throws(() => executionReceipts(r, r.operationKey, tamper), /INVALID_SANDBOX_RESPONSE/);
  const marker = structuredClone(result);
  marker.protocol.transcript[0].text = state;
  assert.throws(() => executionReceipts(r, r.operationKey, marker), /INVALID_SANDBOX_RESPONSE/);
  const queued = await f.remote(r);
  assert.equal(queued.status, "Complete", queued.message);
  assert.deepEqual(queued.files, []);
  assert.equal(queued.result.protocol.status, "passed");
  assert(!JSON.stringify(queued).includes(state));
  assert.equal(executionReceipts(r, r.operationKey, queued.result).at(-1).outcome, "pass");
  const bad = structuredClone(f.sample);
  bad.stages[1].incoming = [{ oneOf: ["2 4\n"] }];
  const violation = await f.run(await f.prepare({ ...inspect, kind: "simulate", ...bad }));
  assert.deepEqual(violation.protocol.diagnosis, { cause: "information_flow", role: "manager" });
  const mutation = await f.run(
    await f.prepare({ ...inspect, kind: "malformed", ...f.sample, mutation: { stage: 2, fault: "non_numeric" } })
  );
  assert.equal(mutation.protocol.status, "passed", JSON.stringify(mutation.protocol));
  assert.deepEqual(
    mutation.protocol.runs.map(run => [run.stage, !!run.std, run.verdict]),
    [
      [1, true, "accepted"],
      [2, false, "rejected"]
    ]
  );
});

test("native interactive pipes exercise the sample and all seven hostile peers without disclosing state", async t => {
  const f = fixture(t, false, true);
  const inspect = await f.setup();
  const result = await f.run(await f.prepare({ ...inspect, kind: "simulate", ...f.sample }));
  assert.equal(result.protocol.status, "passed", JSON.stringify(result.protocol));
  const sample = { ...f.sample };
  delete sample.solution;
  for (const fault of protocol.protocolFaults) {
    await t.test(fault, async () => {
      const request = await f.prepare({ ...inspect, kind: "malformed", ...sample, mutation: { fault, stage: 1 } });
      const report = (await f.run(request)).protocol;
      assert.equal(report.status, "passed", JSON.stringify(report));
      assert.equal(report.runs[0].verdict, "rejected");
      assert.equal(report.runs[0].std, undefined);
      assert.equal(f.calls.active.size, 0);
      assert(!JSON.stringify(report).includes(state));
    });
  }
});

test("native linkage diagnoses uncalled missing callbacks, changed public signatures and a candidate main", async t => {
  const f = fixture(t, true, true);
  const inspection = await f.setup();
  for (const [name, program] of [
    ["wrong_signature", solution.replace("int Encode", "long Encode")],
    ["wrong_signature", solution.replace("int Encode(int", "int Encode(long")],
    ["own_main", solution + "\nint main(){}"],
    ["extra_symbol", solution + "\nvoid Lost(){}"],
    ["missing_symbol", solution.replace("int Decode", "static int Unrelated")]
  ]) {
    const result = await f.run(await f.prepare({ ...inspection, kind: "link", solution: f.put("solution", program) }));
    assert.equal(result.protocol.diagnosis?.cause, name, JSON.stringify(result.protocol));
    assert.equal(result.protocol.diagnosis.role, "std");
    assert.equal(f.rows.get(result.protocolReceiptId).outcome, "fail");
  }
  f.snapshot.grader = f.put("grader", grader.replace("void Put(int) {}", ""), "author");
  const failure = await f.run(await f.prepare({ kind: "inspect" }));
  assert.deepEqual(failure.protocol.diagnosis, { role: "grader", cause: "missing_callback", declaration: 2 });
  assert.equal(f.calls.executed.length, 0);
  assert(!JSON.stringify(failure).includes(grader));
});

test("native no flush requires a successful unbuffered replay and retains the original failure", async t => {
  const f = fixture(t, false, true);
  const inspect = await f.setup();
  const program =
    '#include <iostream>\n#include <cstdlib>\nint main(){int x;std::cin>>x;std::cout<<"! "<<x<<"\\n";std::_Exit(0);}\n';
  const result = await f.run(
    await f.prepare({ ...inspect, kind: "simulate", ...f.sample, solution: f.put("solution", program) })
  );
  assert.deepEqual(result.protocol.diagnosis, { role: "std", cause: "no_flush" });
  assert.deepEqual(
    result.protocol.runs.map(r => [r.verdict, r.flush]),
    [
      ["rejected", undefined],
      ["accepted", "std"]
    ]
  );
  assert.equal(f.rows.get(result.protocolReceiptId).outcome, "fail");
  const tampered = structuredClone(result);
  tampered.protocol.runs.pop();
  const request = f.calls.requests.at(-1);
  assert.throws(() => executionReceipts(request, result.operation.key, tampered), /INVALID_SANDBOX_RESPONSE/);
});

test("a cancellation stops both native peers, settles the assignment and cannot award a receipt", async t => {
  const f = fixture(t, false, true);
  const inspect = await f.setup();
  const r = await f.prepare({ ...inspect, kind: "simulate", ...f.sample });
  r.operationKey = "a".repeat(64);
  f.runner.validate(r);
  const c = new AbortController();
  f.calls.started = (_, helper) => {
    if (!helper) c.abort();
  };
  const events = [];
  await assert.rejects(
    f.runner.runGeneration(
      r,
      v => events.push(v),
      {
        isCanceled: () => c.signal.aborted,
        onCancel: fn => {
          c.signal.addEventListener("abort", fn);
          return () => c.signal.removeEventListener("abort", fn);
        }
      },
      f.layout
    ),
    /canceled/i
  );
  assert.equal(f.calls.active.size, 0);
  assert.equal(f.calls.executed.length, 2);
  assert(f.calls.executed.every(start => !fs.existsSync(start.cwd)));
  assert(!events.some(event => event.type === "complete"));
  assert.deepEqual(fs.readdirSync(f.layout.outputRoot), []);
  assert(!fs.existsSync(f.layout.evidenceDirectory));
});

test("byte splits preserve typed payloads and forwarding removes numeric spelling as a side channel", () => {
  const bits = new ProtocolDialog(1, "manager", {
    ...numeric,
    integer: undefined,
    framing: "length",
    incoming: [{ oneOf: ["ready\n"] }]
  });
  const frames = [];
  const write = b => frames.push(b.toString());
  for (const c of Buffer.from("4\n a")) bits.feed("to_helper", Buffer.of(c), write);
  bits.feed("to_solution", Buffer.from("ready\n"), write);
  bits.feed("to_helper", Buffer.from("\0\n"), write);
  assert.deepEqual(frames, ["ready\n", "4\n a\0\n"]);
  assert(!bits.diagnosis);
  const a = new ProtocolDialog(1, "manager", numeric);
  a.feed("to_helper", Buffer.from(" +0008 \n"), () => {});
  const b = new ProtocolDialog(
    2,
    "manager",
    { ...numeric, incoming: [{ forward: true, prefix: "2 ", suffix: "\n" }] },
    a.lastAnswer
  );
  const forwarded = [];
  for (const c of Buffer.from("2 8\n")) b.feed("to_solution", Buffer.of(c), v => forwarded.push(v.toString()));
  assert.deepEqual(forwarded, ["2 8\n"]);
  assert(!b.diagnosis);
});

test("malformed tests count helper crashes and timeouts as failures even after a printed rejection", async t => {
  const f = fixture(t, false, true);
  const inspected = await f.setup();
  const sample = { ...f.sample };
  delete sample.solution;
  for (const [message, code, verdict] of [
    ["wrong answer: bad command", 42, "rejected"],
    ["wrong output format.", 0, "rejected"],
    ["FAIL: wrong answer", 1, "failed"],
    ["ok", 1, "failed"],
    ["unreadable", 0, "failed"]
  ]) {
    const simulator = f.put(
      "interactor",
      '#include <cstdio>\nint main(){std::fputs("' + message + '",stderr);return ' + code + ";}\n"
    );
    const observed = await f.run(
      await f.prepare({ ...inspected, ...sample, simulator, kind: "malformed", mutation: { stage: 1, fault: "empty" } })
    );
    assert.equal(observed.protocol.runs[0].verdict, verdict);
  }
  const crash = f.put(
    "interactor",
    '#include <cstdio>\n#include <csignal>\nint main(){std::fputs("wrong answer\\n",stderr);std::raise(SIGTERM);}\n'
  );
  const result = await f.run(
    await f.prepare({
      ...inspected,
      ...sample,
      simulator: crash,
      kind: "malformed",
      mutation: { stage: 1, fault: "empty" }
    })
  );
  assert.deepEqual(result.protocol.diagnosis, { cause: "helper_failure", role: "interactor" });
  assert.equal(result.protocol.runs[0].helper.status, "signal");
  assert.equal(f.rows.get(result.protocolReceiptId).outcome, "fail");
  const forged = structuredClone(result);
  forged.protocol.runs[0].verdict = "rejected";
  forged.protocol.status = "passed";
  delete forged.protocol.diagnosis;
  assert.throws(
    () => executionReceipts(f.calls.requests.at(-1), result.operation.key, forged),
    /INVALID_SANDBOX_RESPONSE/
  );
});

test("unsolicited replies are blocked even when their text is an allowed reply to a query", () => {
  const d = new ProtocolDialog(1, "interactor", query);
  const forwarded = [];
  d.feed("to_solution", Buffer.from("8\n1\n"), frame => forwarded.push(frame.toString()));
  assert.deepEqual(forwarded, ["8\n"]);
  assert.deepEqual(d.diagnosis, { role: "interactor", cause: "information_flow" });
});

test("the execution layer refuses expanded permissions, payloads, deadlines and cases before queueing", async t => {
  const f = fixture(t);
  const receipt = await f.setup();
  const request = await f.prepare({ ...receipt, ...f.sample, kind: "simulate" });
  for (const mutate of [
    r => (r.protocol.wallMs = protocol.protocolLimits.wallMs + 1),
    r => (r.protocol.example.origin = "protected_holdout"),
    r => (r.protocol.example.stages[0].incoming = [{ oneOf: ["x", "xx"] }]),
    r => (r.protocol.example.stages[0].payloadBytes = protocol.protocolLimits.payloadBytes + 1),
    r => (r.protocol.example.input = "x".repeat(protocol.protocolLimits.caseBytes + 1)),
    r => r.protocol.example.stages[0].incoming.push({ forward: true, prefix: "", suffix: "" }),
    r => (r.protocol.example.stages[0].queries.max = 501),
    r => (r.verification = { version: 1 }),
    r => (r.dataset = { version: 1 }),
    r => r.cases.push({ seed: 1, subtask: 1 }),
    r => (r.taskContract.interface.headers = [{ name: "../../hidden.h", identity: "v1" }]),
    r => (r.profiles.roles.std.timeLimitMs = 1000)
  ]) {
    const invalid = structuredClone(request);
    mutate(invalid);
    assert.equal(protocol.validProtocolRequest(invalid), false);
  }
  const valid = f.rows.get(receipt.inspection);
  valid.outcome = "fail";
  await assert.rejects(f.run(request), /Inspect this exact/);
  assert.equal(f.calls.requests.length, 1);
});

test("undeclared helper length frames are delivered atomically, independently in each direction", () => {
  const policy = { framing: "length", payloadBytes: 3, deferIncoming: true, incoming: [], multiple: true };
  const received = [];
  const d = new ProtocolDialog(1, "interactor", policy);
  const feed = (direction, text) => d.feed(direction, Buffer.from(text), b => received.push(b.toString()));
  feed("to_solution", "3\n");
  feed("to_helper", "2\nx");
  feed("to_solution", "a\n");
  assert.deepEqual(received, []);
  feed("to_helper", "y");
  feed("to_solution", "c1\nz");
  assert.deepEqual(received, ["2\nxy", "3\na\nc", "1\nz"]);
  for (const [text, cause] of [
    ["4\nabcd", "wrong_length"],
    ["x\n", "bad_framing"],
    ["3\nab", "wrong_length"]
  ]) {
    const bad = new ProtocolDialog(1, "manager", policy);
    bad.feed("to_solution", Buffer.from(text), () => assert.fail("forwarded bad frame"));
    bad.eof("to_solution");
    assert.deepEqual(bad.diagnosis, { role: "manager", cause });
  }
});

test("a manager cannot silently lose oversized or unreadable state before its second run", async t => {
  const f = fixture(t, true, true);
  const inspect = await f.setup();
  for (const write of [
    "for (int i=0;i<65537;++i)std::fputc('9',file);",
    "std::remove(argv[3]); mkdir(argv[3],0700);"
  ]) {
    const code =
      "#include <sys/stat.h>\n" +
      referee
        .replace('std::fprintf(file,"%d\\n",value);', write)
        .replace('if(!file||std::fscanf(file,"%d",&x)!=1)return 3;std::fclose(file);', "x=9;");
    const request = await f.prepare({ ...inspect, kind: "simulate", ...f.sample, simulator: f.put("manager", code) });
    const { protocol: report } = await f.run(request);
    assert.deepEqual(report.diagnosis, { role: "manager", cause: "helper_failure" });
    assert.deepEqual(
      report.runs.map(r => [r.stage, r.verdict]),
      [[1, "failed"]]
    );
    assert.equal(f.calls.active.size, 0);
  }
});
