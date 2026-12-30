const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { runnerFixture } = require("./ai-runner-contract.fixture.cjs");
const { goalFixture } = require("./ai-goals.fixture.cjs");
const {
  query,
  numeric,
  native,
  header,
  functions,
  grader,
  solution,
  referee,
  interactive,
  state
} = require("./ai-protocol-native.fixture.cjs");
const { AI_RUNNER_CAPABILITIES, AI_DEFAULT_COMPILE_OPTIONS, protocolFaults } = require("@libreoj/judge-protocol");
const { NodeRunner } = require("./graph/runner.ts");
const { GraphRun } = require("./graph/engine.ts");
const { withAiRuntime } = require("./ai-runtime.ts");
const { runProtocol } = require("./protocol/job.ts");
const { evidence } = require("./agent/evidence.ts");
const { ProblemFileEntity } = require("../problem/problem-file.entity.ts");
const { AiJobEntity } = require("./ai.entity.ts");
const { AiVerificationReceiptEntity } = require("./ai-verification-receipt.entity.ts");
const { definitions } = require("./tools/registry.ts");
const opts = { expectedOwnerId: 7, problemId: 23, goal: "solve" };
const second = referee.replace("int x=8;", "int x=4+4;").replace(state, "SECOND_ONLY");
const stages = [
  { ...numeric, incoming: [{ oneOf: ["1 8\n"] }] },
  { ...numeric, incoming: [{ forward: true, prefix: "2 ", suffix: "\n" }] }
];
function scripted(fault) {
  return stubs => {
    stubs["./posixUtils"].Disposer = class {
      dispose() {}
    };
    stubs["./compile"].CompileResultSuccess = class {};
    stubs["./task/submission/interaction"] = {
      TestcaseStatusInteraction: { Accepted: "Accepted" },
      runTestcase: async () => ({ status: "Accepted", score: 100 })
    };
    const sandbox = stubs["./sandbox"];
    const run = sandbox.runSandbox;
    sandbox.runSandbox = async (task, options) => {
      const result = await run(task, options);
      if (options.parameters.includes("--defined-only")) {
        const binary = options.extraMounts.find(m => m.mappedPath.inside === sandbox.SANDBOX_INSIDE_PATH_BINARY);
        require("node:fs").writeFileSync(
          require("node:path").join(binary.mappedPath.outside, "symbols.txt"),
          "/a/std.o: _Z6Encodei T 0 1\n/a/std.o: _Z6Decodei T 0 2\n/a/grader.o: _Z3Puti T 0 1\n/a/grader.o: main T 0 1"
        );
      }
      return result;
    };
    stubs["./aiProtocolPipes"] = {
      async protocolSession(r, bin, stage, prior, transcript, flush) {
        const mutation = stage === r.protocol.mutation?.stage;
        const status = { status: "ok", timeMs: 1, memoryBytes: 12 };
        const diagnosis = fault?.(r, stage, flush);
        transcript?.note({ stage, direction: "to_helper", bytes: 1, frame: mutation ? "invalid" : "answer" });
        const run = {
          stage,
          messages: 1,
          bytes: 1,
          helper: status,
          ...(!mutation && { std: status }),
          verdict: diagnosis?.cause === "helper_failure" ? "failed" : mutation || diagnosis ? "rejected" : "accepted",
          ...(flush && { flush })
        };
        return { run, diagnosis, carry: {} };
      }
    };
  };
}
async function scenario(
  t,
  {
    communication = false,
    real = false,
    original = false,
    goal = "solve",
    fault,
    broken = false,
    pilot,
    execution = "local"
  } = {}
) {
  const s = await goalFixture(t, opts, execution);
  const { problem, requests, rows, files, db, configuration, coordinator } = s;
  const file = (filename, bytes) => {
    const uuid = randomUUID();
    rows(ProblemFileEntity).push({ uuid, problemId: 23, filename, type: "TestData" });
    s.uploads.set(uuid, Buffer.from(bytes));
  };
  const helper = communication ? "manager" : "interactor";
  problem.type = communication ? "Communication" : "Interaction";
  problem.samples = pilot?.samples ?? [{ inputData: "8\n", outputData: "8\n" }];
  const info = (problem.judgeInfo = { timeLimit: 1200, memoryLimit: 64 });
  if (original) {
    file("fixed.cpp", pilot?.programs[helper] ?? referee);
    info[helper] = {
      filename: "fixed.cpp",
      language: "cpp",
      compileAndRunOptions: AI_DEFAULT_COMPILE_OPTIONS,
      interface: communication ? "run-twice" : "stdio",
      timeLimit: 3600,
      memoryLimit: 64
    };
  }
  if (communication) {
    file("relay.h", pilot?.grader.extraSourceFiles[0].code ?? header);
    file("bridge.cpp", pilot?.grader.graderCode ?? (broken ? grader.replace("void Put(int) {}", "") : grader));
    info.grader = { filename: "bridge.cpp" };
    info.extraSourceFiles = { cpp: { "relay.h": "relay.h" } };
  }
  const contract = {
    version: 1,
    mode: communication ? "sequential_communication" : "interactive_stdio",
    lifetime: communication ? "two_fresh_processes" : "single_session",
    interface: communication
      ? { headers: [{ name: "relay.h", identity: header }], functions }
      : { headers: [], functions: [] },
    roles: (communication ? ["sender", "receiver"] : ["contestant"]).map(name => ({
      name,
      permittedInformation: ["permitted messages"]
    })),
    framing: "One integer line, explicit flush and EOF",
    scoring: { scope: "case", reduction: "binary", metric: "correct" }
  };
  const src = (communication ? solution : interactive) + " // PRIVATE_SOLUTION";
  const choice = {
    ...s.base,
    goal,
    ...(goal === "verify" && { source: src }),
    protocol: { contract, examples: [{ sample: 1, stages: communication ? stages : [query] }] }
  };
  if (pilot) choice.protocol = (await import("../../../../deploy/benchmark/ai/protocol.mjs")).declaration(pilot);
  const f = runnerFixture(t, real ? native : scripted(fault));
  require("./ai-goals.fixture.cjs").localOperations(f);
  if (execution === "judges") require("./ai-goals.fixture.cjs").queuedOperations(f, s);
  const service = f.workflow.execution;
  service.connection = db;
  service.availableCapabilities = async () => [{ ...AI_RUNNER_CAPABILITIES, operationWorkspace: 1 }];
  if (goal === "data") {
    const prior = process.env.HYHOJ_AI_STATE_DIR;
    process.env.HYHOJ_AI_STATE_DIR = f.root;
    t.after(() => {
      if (prior) process.env.HYHOJ_AI_STATE_DIR = prior;
      else delete process.env.HYHOJ_AI_STATE_DIR;
    });
    db.manager.exists = async () => false;
    f.calls.legal = input => /^\s*\d+\s*$/.test(input) && Number(input) > 0;
    coordinator.assertJob = async () => s.user;
    coordinator.progress = async () => {};
  }
  let tries = 0;
  s.respond = ({ by, context, body }) => {
    const notice = body.messages[3]?.content?.startsWith('{"replaceOnly"') && JSON.parse(body.messages[3].content);
    if (goal === "data") {
      const classify = body.messages.map(m => m.content).find(v => v.startsWith('{"classify"'));
      const args = { manifest: context.workspaceHead, explanation: "public contract", complexity: "linear" };
      if (classify)
        return {
          name: "submit_artifacts",
          args: {
            ...args,
            labels: JSON.parse(classify).classify.map(({ id, input }) => ({
              id,
              accepted: Number(input) > 0 ? "yes" : "no",
              reason: "positive"
            }))
          }
        };
      if (by === "verifier")
        return {
          name: "submit_artifacts",
          args: {
            ...args,
            files: [{ name: helper, code: second }],
            controls: [{ subtask: 1, input: "1", illegal: "0", reason: "positive", whitespace: "tokens" }]
          }
        };
      const { validator, generator } = require("./ai-solution.fixture.cjs");
      return {
        name: "submit_artifacts",
        args: {
          ...args,
          inputFormat: "one integer",
          subtasks: [{ id: 1, points: 100, constraints: "positive integer" }],
          files: [
            { name: "std", code: src },
            ...(original ? [] : [{ name: helper, code: referee }]),
            { name: "make", code: generator },
            { name: "validator", code: validator }
          ]
        }
      };
    }
    const entries =
      by === "verifier"
        ? [[helper, second]]
        : [...(original ? [] : [[helper, referee]]), ...(goal === "verify" ? [] : [["std", src]])];
    return {
      name: "submit_artifacts",
      args: {
        manifest: context.workspaceHead,
        explanation: "Answer from the public messages",
        complexity: "constant",
        files: entries
          .filter(([name]) => !notice?.replaceOnly || notice.replaceOnly === name)
          .map(([name, code]) => ({ name, code: notice?.replaceOnly ? code + "\n// correction " + ++tries : code }))
      }
    };
  };
  const execute = async () => {
    const j = await s.start(choice);
    s.owner[s.owner.indexOf(j)] = structuredClone(j);
    const fresh = () => new GraphRun(new NodeRunner(db, files, j, 1e8, async () => {}), service);
    let graph = fresh();
    const publish = async () => {
      assert.equal(goal, "data", "private goal published");
      const workflow = f.workflow;
      Object.assign(workflow, {
        db,
        files,
        coordinator,
        publisher: { assertSnapshot: async () => s.user },
        privileges: { permissionDecision: async () => true },
        prepareSampleFiles: async () => ({ files: [] }),
        manifests: {
          baseline: async () => j.input.verification.baseline,
          stage: async (...args) => {
            const id = randomUUID();
            const sources = args[5];
            if (original) {
              assert.deepEqual(args[4][helper], info[helper]);
              assert(!sources.some(o => o.filename.endsWith(helper + ".cpp") || o.filename === "fixed.cpp"));
            }
            assert(
              sources
                .filter(o => o.filename.endsWith(".cpp") || o.filename.endsWith(".yaml"))
                .every(o => o.filename.startsWith("ai-managed-"))
            );
            assert.equal(j.state.verificationReport.state, "pass");
            await require("./verification/package-proof.ts").verifyPackage(
              db.manager,
              j,
              j.input.verification.baseline
            );
            args.at(-1)(id);
            j.state.graphSealed = { id, digest: "f".repeat(64) };
            return id;
          },
          finish: async () => {}
        }
      });
      await workflow.runDataPath(j, s.user, problem, { llm: s.model }, problem, 0, 100);
    };
    const extract = async (headers, declared, requires) => {
      const workflow = f.workflow;
      workflow.coordinator = coordinator;
      workflow.roleModel = async (role, config, prompt) => {
        assert.equal(role, "testdata.contract");
        assert(!prompt.includes(state));
        s.extractions = (s.extractions || 0) + 1;
        return s.extracted ?? contract;
      };
      await workflow.ensureTaskContract(j, { llm: s.model }, problem, problem, { headers, declared }, requires);
    };
    const start = async () =>
      withAiRuntime({ ...s.runtime, jobId: j.id, signal: s.cancel.signal }, () =>
        graph.run(() => runProtocol(graph, files, configuration, coordinator, problem, publish, extract))
      );
    if (s.approve) {
      await assert.rejects(start(), e => e.code === "AI_ALLOCATION_REVIEW_REQUIRED");
      assert.equal(s.requests.length, 3);
      await require("./ai-goals.fixture.cjs").reclaim(s, j, "AI_ALLOCATION_REVIEW_REQUIRED");
      graph = fresh();
    }
    await start();
    j.status = "completed";
    await db.manager.update(AiJobEntity, { id: j.id }, { state: j.state, status: j.status });
    const view = ["helper", "data"].includes(goal)
      ? (await s.goals.report(s.user, j.id)).report
      : await evidence(db, files, j);
    return { j, view, graph };
  };
  return Object.assign(s, { requests, execute, choice, f, contract });
}
test("unsupported modes, combined scores and incompatible author helpers cost no model calls", async t => {
  const s = await scenario(t);
  for (const edit of [
    c => (c.mode = "persistent_duplex"),
    c => (c.scoring.scope = "subtask"),
    () => (s.problem.judgeInfo.interactor = { interface: "shm", language: "cpp", filename: "fixed.cpp" })
  ]) {
    const v = structuredClone(s.choice);
    edit(v.protocol.contract);
    await assert.rejects(
      s.api.estimate(s.user, v),
      e => e.response.error === "INVALID_AI_PROTOCOL" && /roles|scores|interactors/i.test(e.response.message)
    );
  }
  assert.equal(s.requests.length, 0);
});
test("scripted solver tools use the inspected interface only, scoped metadata and distinct verifier session", async t => {
  const s = await scenario(t);
  const submit = s.respond;
  const calls = [
    { name: "compile", args: { solution: interactive } },
    { name: "run_samples", args: { solution: interactive, simulator: referee, example: 1, stage: 1 } },
    { name: "validate_cases", args: { simulator: referee, example: 1, stage: 1, fault: "empty" } }
  ];
  s.respond = ask => (ask.by === "solver" ? (calls.shift() ?? submit(ask)) : submit(ask));
  const { view } = await s.execute();
  assert.equal(view.assurance, "protocol");
  assert.equal(view.verdict, "passed");
  assert.equal(view.protocol.agreement, "agree");
  assert(s.f.calls.localFrames.some(frame => frame.operation === "protocol"));
  assert.equal(view.protocol.checks.filter(c => c.kind === "malformed").length, 14);
  assert(!JSON.stringify(view).includes(state));
  const blind = s.requests.filter(r => r.by === "verifier");
  assert.equal(blind.length, 1);
  assert(!JSON.stringify(blind).includes(state));
  assert.equal(s.requests.filter(r => r.by === "solver").length, 4);
  for (const { by, body } of s.requests) {
    for (const m of body.messages) {
      if (by === "solver" && m.role === "assistant") {
        const replay = JSON.parse(m.content);
        if (replay.args.simulator === referee) delete replay.args.simulator;
        assert(!JSON.stringify(replay).includes(state));
      } else assert(!m.content.includes(state));
    }
  }
  assert(!JSON.stringify(s.requests[0]).includes("differential_test"));
  assert(definitions("solver", "solve", true, true).some(d => d.name === "differential_test"));
});
for (const [cause, role] of [
  ["bad_framing", "std"],
  ["wrong_length", "std"],
  ["no_flush", "std"],
  ["deadlock", "both"],
  ["livelock", "std"],
  ["excess_queries", "std"],
  ["illegal_query", "std"],
  ["information_flow", "interactor"],
  ["early_exit", "std"],
  ["helper_failure", "interactor"],
  ["accepted_malformed", "interactor"],
  ["resource_limit", "std"]
]) {
  test("scripted protocol attribution and repair " + cause, async t => {
    const s = await scenario(t, {
      fault: (r, _, flush) => {
        if (flush && cause === "no_flush") return;
        if (r.protocol.kind !== (cause === "accepted_malformed" ? "malformed" : "simulate")) return;
        if (role === "interactor" && r.interactorCode !== referee) return;
        if (role === "std" && r.stdCode.includes("correction")) return;
        return { cause: cause === "no_flush" ? "deadlock" : cause, role };
      }
    });
    const { view } = await s.execute();
    assert(view.protocol.checks.some(c => c.diagnosis?.cause === cause && c.diagnosis.role === role));
    if (role === "both") {
      assert.equal(view.verdict, "review");
      assert.equal(s.requests.length, 2);
    } else {
      assert.equal(view.verdict, "passed");
      assert.equal(s.requests.length, 3);
      const repair = s.requests[2].body.messages.map(m => m.content).find(c => c.startsWith('{"replaceOnly"'));
      assert.equal(JSON.parse(repair).replaceOnly, role);
    }
  });
}
test("opposite simulator verdicts keep a supplied solution unverified and never blame it", async t => {
  const s = await scenario(t, {
    goal: "verify",
    original: true,
    fault: r =>
      r.protocol.kind === "simulate" && r.interactorCode === second ? { role: "std", cause: "rejected" } : undefined
  });
  const { view } = await s.execute();
  assert.equal(view.protocol.agreement, "disagree");
  assert.equal(view.verdict, "review");
  assert.equal(view.digest, null);
  assert.equal(s.requests.length, 1);
  assert(!JSON.stringify(s.requests).includes(state));
});
test("an author-only report is explicitly weaker", async t => {
  const s = await scenario(t, { goal: "verify", original: true });
  s.respond = () => ({
    name: "request_review",
    args: { ambiguity: "unresolved", alternatives: ["owner review"] }
  });
  const { view } = await s.execute();
  assert.equal(view.protocol.assurance, "author-only");
  assert.equal(view.digest, null);
});
test("a private author interactor is tested, never rewritten or offered as a solution repair", async t => {
  const s = await scenario(t, {
    goal: "verify",
    original: true,
    fault: r =>
      r.protocol.kind === "malformed" && r.interactorCode === referee
        ? { role: "interactor", cause: "helper_failure" }
        : undefined
  });
  const { view } = await s.execute();
  assert.equal(view.verdict, "review");
  assert.equal(s.requests.length, 1);
  assert(!JSON.stringify(s.requests).includes(state));
});
test("a draft helper has two full sets of malformed-message receipts", async t => {
  const s = await scenario(t, { goal: "helper" });
  const { j, view } = await s.execute();
  assert.equal(view.state, "pass");
  assert.equal(view.helper.source, referee);
  assert.deepEqual(
    view.protocol.checks.filter(c => c.simulator === "independent" && c.fault).map(c => c.fault),
    protocolFaults
  );
  assert(j.state.graphLinks.seal);
  assert(s.rows(AiVerificationReceiptEntity).some(r => r.summary.protocol?.kind === "malformed"));
});
for (const broken of [false, true])
  test(
    "native communication with two isolated roles and a " + (broken ? "missing" : "provided") + " grader callback",
    async t => {
      const s = await scenario(t, { real: true, communication: true, original: true, broken });
      const { view } = await s.execute();
      if (broken) {
        assert.equal(s.requests.length, 0);
        assert.equal(view.verdict, "review");
        assert.equal(view.protocol.checks[0].diagnosis.cause, "missing_callback");
      } else {
        assert.equal(view.verdict, "passed");
        assert.equal(view.protocol.checks.filter(c => c.fault).length, 28);
        assert(!JSON.stringify(view).includes(state));
        assert(!JSON.stringify(s.requests).includes(state));
        assert(view.protocol.checks.some(c => c.transcript.some(r => r.stage === 2 && r.atMs === 0)));
      }
    }
  );
test("a protocol label refusal cancels early builds before simulation", { timeout: 15000 }, async t => {
  const { generator } = require("./ai-solution.fixture.cjs");
  const { currentAiRuntime } = require("./ai-runtime.ts");
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const s = await scenario(t, { goal: "data", fault: () => stopped.resolve() });
  s.f.calls.compiler = async source => {
    if (source !== generator) return;
    const { signal } = currentAiRuntime();
    started.resolve(signal);
    signal.addEventListener("abort", stopped.resolve, { once: true });
    await stopped.promise;
    signal.throwIfAborted();
  };
  const respond = s.respond;
  s.respond = async ask => {
    const proposal = respond(ask);
    if (!proposal.args.labels) return proposal;
    await started.promise;
    return { name: "request_review", args: { ambiguity: "Which inputs are legal?", alternatives: ["ask owner"] } };
  };
  await assert.rejects(s.execute(), e => e.code === "AI_REVIEW_REQUIRED");
  assert.equal(s.requests.length, 3);
  assert((await started.promise).aborted);
  assert(!s.cancel.signal.aborted);
  assert(
    !s.f.calls.requests.some(r => ["simulate", "malformed"].includes(r.protocol?.kind) || r.operation === "controls")
  );
});
test("protocol data cannot certify disputed whitespace", async t => {
  const s = await scenario(t, { goal: "data" });
  const respond = s.respond;
  s.respond = ask => {
    const result = respond(ask);
    if (result.args?.controls) result.args.controls[0].whitespace = "strict";
    return result;
  };
  await assert.rejects(s.execute(), e => e.code === "AI_REVIEW_REQUIRED");
  assert(!s.f.calls.requests.some(r => r.cases?.length));
});
test("protocol data requires two identical seeded passes and reaches the ordinary sealed review", async t => {
  const s = await scenario(t, { goal: "data" });
  const { j, view } = await s.execute();
  assert.equal(j.input.candidatePreview, true);
  assert.deepEqual(
    s.reservations.map(w => w.length),
    [2]
  );
  const [primary, blind, labels] = s.requests;
  assert.deepEqual(primary.body.messages.slice(0, 2), blind.body.messages.slice(0, 2));
  for (const { body } of s.requests) {
    const request = JSON.stringify(body);
    assert(!request.includes("workspaceHead") && !request.includes("maxLength"));
    assert(Buffer.byteLength(request) < 4500, Buffer.byteLength(request));
  }
  assert(!JSON.stringify(labels.body).includes("PRIVATE_SOLUTION"));
  assert.equal(view.state, "pass");
  assert(!view.obligations.some(c => ["performance", "witnesses", "differential"].includes(c.id)));
  assert.equal(view.protocol.agreement, "agree");
  assert(j.state.graphLinks.seal && j.state.graphLinks.verified && j.state.graphLinks["protocol.second"]);
  assert.equal(s.f.calls.requests.filter(r => r.cases?.length > 0).length, 2);
});

for (const communication of [false, true])
  test("sealed settings retain the original " + (communication ? "manager" : "interactor"), async t => {
    const s = await scenario(t, { goal: "data", original: true, communication });
    const { view } = await s.execute();
    assert.equal(view.state, "pass");
  });
test("an omitted protocol extracts once before link and leaves undeclared checks open", async t => {
  const s = await scenario(t, { original: true });
  delete s.choice.protocol;
  const estimate = await s.api.estimate(s.user, s.choice);
  assert.equal(estimate.models[0].role, "contract");
  assert(estimate.requires.includes("protocolDefaults"));
  assert.equal(estimate.generations.minimum, 3);
  assert(!s.extractions);
  const probes = t.mock.method(s.f.workflow.execution, "availableCapabilities");
  const { view } = await s.execute();
  for (const probe of probes.mock.calls.slice(0, 2)) {
    assert.deepEqual(probe.arguments[1], probe.arguments[0].input.task.contract);
    assert.deepEqual(probe.arguments[2], estimate.requires);
  }
  assert.equal(s.extractions, 1);
  assert.equal(view.verdict, "passed");
  assert.deepEqual(view.protocol.unchecked.sort(), [
    "excess_queries",
    "illegal_query",
    "information_flow",
    "non_numeric",
    "out_of_range"
  ]);
  assert.deepEqual(view.protocol.declared, []);
  assert.equal(view.protocol.checks.filter(c => c.fault).length, 10);
  assert.deepEqual(s.f.calls.requests.find(c => c.protocol.kind === "simulate").protocol.example, {
    origin: "public_example",
    input: "8\n",
    stages: [{ framing: "line", payloadBytes: 16384, incoming: [], multiple: true, deferIncoming: true }]
  });
});
test("a declaration authorizes only named messages and only declared numeric and query checks", async t => {
  const s = await scenario(t, { goal: "helper" });
  s.choice.protocol = { contract: s.contract, stages: [{ queries: { max: 3 }, incoming: [{ oneOf: ["8\n"] }] }] };
  const { view } = await s.execute();
  assert.equal(view.state, "pass");
  assert.deepEqual(view.protocol.unchecked.sort(), ["illegal_query", "non_numeric", "out_of_range"]);
  assert.equal(view.protocol.checks.filter(c => c.fault).length, 10);
  assert.deepEqual(view.protocol.declared.sort(), ["contract", "incoming", "queries"]);
  assert.equal(s.extractions, undefined);
});
test("a conflict between settings and extracted contract stops before author sessions", async t => {
  const s = await scenario(t);
  s.choice.protocol = { contract: { framing: "lines" } };
  s.extracted = { ...s.contract, mode: "sequential_communication", lifetime: "two_fresh_processes" };
  await assert.rejects(s.execute(), e => e.code === "AI_REVIEW_REQUIRED");
  assert.equal(s.extractions, 1);
  assert.equal(s.requests.length, 0);
});
test("malformed peers cover distinct policies once, even after the first example", async t => {
  const s = await scenario(t, { goal: "verify" });
  s.choice.protocol.examples.push(
    { input: "9", stages: [query] },
    { input: "10", stages: [{ ...numeric, framing: "length", integer: { min: 1, max: 10 } }] }
  );
  const { view } = await s.execute();
  assert.equal(view.protocol.agreement, "agree");
  for (const simulator of ["draft", "independent"]) {
    const probes = view.protocol.checks.filter(c => c.simulator === simulator && c.kind === "malformed");
    assert.deepEqual(
      probes.map(c => c.example),
      [...Array(7).fill(1), ...Array(7).fill(3)]
    );
  }
});
test("a later range that accepts a malformed input blocks verification", async t => {
  const s = await scenario(t, {
    goal: "verify",
    original: true,
    fault: r =>
      r.interactorCode === referee && r.protocol.example?.input === "9" && r.protocol.mutation?.fault === "out_of_range"
        ? { role: "interactor", cause: "accepted_malformed" }
        : undefined
  });
  s.choice.protocol.examples.push({ input: "9", stages: [{ ...query, integer: { min: 1, max: 9 } }] });
  const { view } = await s.execute();
  assert.equal(view.verdict, "review");
  assert(view.protocol.checks.some(c => c.example === 2 && c.diagnosis?.cause === "accepted_malformed"));
});
test("policies that cannot fit the receipt budget are listed by example and direction", async t => {
  const s = await scenario(t, { goal: "helper" });
  s.choice.protocol.examples = Array.from({ length: 100 }, (_, i) => ({
    input: String(i),
    stages: [{ ...query, payloadBytes: 16 + i }]
  }));
  const estimate = await s.api.estimate(s.user, s.choice);
  assert.deepEqual(
    estimate.unchecked,
    Array.from({ length: 98 }, (_, i) => "malformed." + (i + 3) + ".1")
  );
});
test("an absent example never counts as checked, but leaves link evidence", async t => {
  const s = await scenario(t, { goal: "verify" });
  s.problem.samples = [];
  s.choice.protocol = { contract: s.contract };
  const estimate = await s.api.estimate(s.user, s.choice);
  assert.deepEqual(estimate.unchecked.sort(), ["framing", "independence", "simulation"]);
  assert.equal(s.requests.length, 0);
  const { view } = await s.execute();
  assert.deepEqual(view.protocol.unchecked.sort(), estimate.unchecked);
  assert.equal(view.verdict, "review");
  assert(view.protocol.unchecked.includes("simulation"));
  assert(view.protocol.checks.some(c => c.kind === "link"));
  assert(!view.protocol.checks.some(c => c.kind === "simulate"));
});
test("a manager with no declarations uses saved public headers and rechecks the extracted ABI", async t => {
  const s = await scenario(t, { real: true, communication: true, original: true, goal: "verify" });
  delete s.choice.protocol;
  const { view } = await s.execute();
  assert.equal(s.extractions, 1);
  assert.equal(view.verdict, "passed");
  assert(view.protocol.unchecked.includes("information_flow"));
  assert.equal(view.protocol.checks.filter(c => c.fault).length, 20);
  assert(!JSON.stringify(s.requests).includes(state));
});

test("mandatory provenance is checked at estimate and survives graph admission", async t => {
  const s = await scenario(t);
  const choice = s.choice;
  s.config.sourcePolicy = "required";
  await assert.rejects(s.api.estimate(s.user, choice), e => e.response.error === "SEARCH_NOT_CONFIGURED");
  s.config.search = { type: "mcp", baseUrl: "https://example.invalid", apiKey: randomUUID() };
  const estimate = await s.api.estimate(s.user, choice);
  assert.deepEqual(estimate.obligations.slice(0, 2), ["snapshot", "source"]);
  assert.equal(estimate.models[0].role, "source");
  assert.equal(estimate.generations.minimum, 2);
  const data = await s.api.estimate(s.user, { ...s.base, goal: "data" });
  assert.deepEqual(
    data.models.map(m => m.role),
    ["source", "contract", "solution", "oracle", "alternative"]
  );
  assert.equal(data.generations.minimum, 4);
  const job = await s.start(choice);
  assert.deepEqual(job.input.task.obligations, estimate.obligations);
  const { NodeRunner } = require("./graph/runner.ts");
  const { admittedConfiguration } = require("./graph/admission.ts");
  const runner = new NodeRunner(s.db, s.files, job, 1e8, async () => {});
  const captured = await admittedConfiguration(runner.artifacts, job, s.config);
  assert.equal(captured.sourcePolicy, "required");
  const phases = [];
  const workflow = s.f.workflow;
  Object.assign(s.coordinator, { assertJob: async () => s.user, editable: async () => s.problem });
  Object.assign(workflow, {
    db: s.db,
    files: s.files,
    coordinator: s.coordinator,
    publisher: { snapshot: async () => s.problem },
    manifests: { baseline: async () => job.input.protocol.baseline },
    edit: async (job, user, problem, config, snapshot, action) => {
      phases.push(action);
    }
  });
  await assert.rejects(
    workflow.runCaptured(job, captured, new GraphRun(runner, workflow.execution)),
    e => e.code === "AI_PROVENANCE_POLICY"
  );
  assert.deepEqual(phases, ["source"]);
  assert.equal(s.requests.length, 0);
});

for (const id of ["lantern", "relay"])
  test("native scripted pilot solution and comparison proof for " + id, async t => {
    const { problem } = await import("../../../../deploy/benchmark/ai/fixtures/index.mjs");
    const { authoringFixture } = await import("../../../../deploy/benchmark/ai/protocol.mjs");
    const { proposal } = await import("../../../../deploy/benchmark/ai/proposal.mjs");
    const { finishGoal } = await import("../../../../deploy/benchmark/ai/goals.mjs");
    const fixture = problem(id);
    const s = await scenario(t, {
      real: true,
      original: true,
      communication: id === "relay",
      pilot: authoringFixture(fixture)
    });
    s.respond = ({ body }) => {
      const { name, args } = proposal(fixture, body.messages).value;
      return { name, args };
    };
    const { j, view } = await s.execute();
    assert.equal(view.verdict, "passed", JSON.stringify(view.protocol?.checks.filter(c => c.diagnosis)));
    await finishGoal(async () => ({ solution: view }), fixture, j, { track: "T2" }, {});
  });

test("protocol allocation approval restores all three private proposals after terminal settlement", async t => {
  const s = await scenario(t, { goal: "data", original: true });
  s.approve = true;
  s.problem.judgeInfo.subtasks = [{ scoringType: "Sum", points: 100, testcases: [{ inputFile: "prior.in" }] }];
  const { view } = await s.execute();
  assert.equal(view.state, "pass");
  assert.equal(s.requests.length, 3);
});

test("a queued protocol solve prepares and delivers every pinned request", async t => {
  const s = await scenario(t, { execution: "judges", original: true });
  const { view } = await s.execute();
  assert.equal(view.verdict, "passed");
  assert(s.f.calls.queued.length > 4 && s.f.calls.queued.every(op => op === "protocol"));
});
