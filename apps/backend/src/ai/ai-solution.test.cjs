const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setup, helpers, solver, brute, generator, patch, submit, sha } = require("./ai-solution.fixture.cjs");
const { AiError } = require("./ai.types.ts");

test("a solve is sealed from isolated checks, with costs and exact sample and agreement counts", async t => {
  const s = await setup(t);
  await s.run();
  const result = s.result();
  assert.equal(result.assurance, "independent-small");
  assert.equal(result.samples, 1);
  assert.equal(result.differential.checked, 16);
  assert.equal(result.differential.compared, 16);
  assert.equal(result.accepted.digest, sha(solver));
  assert.deepEqual(
    s.requests.map(r => r.by),
    ["solver", "verifier"]
  );
  assert.equal(s.job.state.account.turns, 2);
  t.diagnostic(JSON.stringify({ requestBytes: s.requests.map(r => Buffer.byteLength(JSON.stringify(r.body))) }));
  assert.equal(s.job.state.account.sessions, 2);
  assert.equal(s.job.state.account.execution.assignments, s.calls.requests.length);
  assert.equal(s.job.state.account.provider.cost, null);
  assert.equal(s.proofs().length, result.checks.length);
  assert(s.proofs().every(r => r.outcome === "pass"));
  assert(!JSON.stringify(s.job).includes("PRIVATE_SOLUTION"));
  assert.equal(s.calls.requests.filter(r => r.development.kind === "differential_test").length, 1);
  assert.equal(s.calls.requests.at(-1).development.count, 16);
  assert.equal(s.job.state.completed.length, 0);
  assert(!s.operations().some(op => op.kind === "publish" || op.kind === "search"));
  assert.equal(s.acks, 1);
  await s.run();
  assert.equal(s.requests.length, 2);
  assert.equal(s.proofs().length, result.checks.length);
});

test(
  "a paired solve reserves both first generations and aborts a pending peer on review",
  { timeout: 10000 },
  async t => {
    const s = await setup(t, { limits: { turns: 2 } });
    const sent = Promise.withResolvers();
    let aborted;
    s.respond = async ({ by, signal }) => {
      assert.equal(s.reservations[0].length, 2);
      if (s.requests.length === 2) sent.resolve();
      await sent.promise;
      if (by === "verifier")
        return { name: "request_review", args: { ambiguity: "Ambiguous", alternatives: ["Clarify"] } };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      aborted = signal.aborted;
      signal.throwIfAborted();
    };
    await assert.rejects(s.run(), /AI_REVIEW_REQUIRED/);
    assert.equal(aborted, true);
    assert.equal(s.calls.requests.length, 0);
    assert.equal(s.result().outcome.reason, "request");
    assert.equal(s.cancel.signal.aborted, false);
  }
);

test("simultaneous answers survive a restart between the two draft commits", { timeout: 15000 }, async t => {
  const s = await setup(t);
  const both = Promise.withResolvers();
  s.respond = async () => {
    if (s.requests.length === 2) both.resolve();
    await both.promise;
  };
  s.after = (_, op) => {
    if (op?.budget.node.startsWith("draft.")) throw new AiError("JOB_LEASE_LOST");
  };
  await assert.rejects(s.run(), /JOB_LEASE_LOST/);
  const models = s.operations().filter(op => op.kind === "model");
  assert.equal(models.length, 2);
  assert(models.every(op => op.status === "completed" && op.workspaceHead === models[0].workspaceHead));
  const first = s.job.state.workspace;
  assert.equal(JSON.parse(s.read(first)).base, models[0].workspaceHead);
  s.after = () => {};
  await s.run();
  const head = s.job.state.workspace;
  assert.equal(JSON.parse(s.read(head)).base, first.digest);
  assert.equal(s.result().head, head.digest);
  assert.equal(s.result().assurance, "independent-small");
  assert.equal(s.requests.length, 2);
  assert.equal(s.artifacts().filter(item => item.role === "workspace").length, 3);
});

test("a refused paired reservation costs neither generation", async t => {
  const s = await setup(t);
  s.runtime.reserveAuthors = async (_, holds) => {
    assert.equal(holds.length, 2);
    throw new AiError("AI_BUDGET_EXCEEDED");
  };
  await assert.rejects(s.run(), /AI_BUDGET_EXCEEDED/);
  assert.deepEqual(s.requests, []);
});

test("a committed verifier refusal stops recovery before reserving the unsent solver", { timeout: 10000 }, async t => {
  const s = await setup(t);
  const { currentNode } = require("./graph/context.ts");
  const { currentAiRuntime } = require("./ai-runtime.ts");
  const select = s.runtime.modelPolicy;
  s.runtime.modelPolicy = async (task, role) => {
    if (role === "solver" && currentNode()?.operation.kind === "model") {
      const { signal } = currentAiRuntime();
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      signal.throwIfAborted();
    }
    return select(task, role);
  };
  s.respond = () => ({ name: "request_review", args: { ambiguity: "Ambiguous", alternatives: ["Clarify"] } });
  s.onStep = step => {
    if (step === "oracle.tools") throw new AiError("JOB_LEASE_LOST");
  };
  await assert.rejects(s.run(), /JOB_LEASE_LOST/);
  assert.deepEqual(
    s.requests.map(r => r.by),
    ["verifier"]
  );
  assert.equal(s.operations().filter(o => o.kind === "model" && o.status === "completed").length, 1);
  s.onStep = undefined;
  s.runtime.modelPolicy = select;
  await assert.rejects(s.run(), /AI_REVIEW_REQUIRED/);
  assert.equal(s.result().outcome.reason, "request");
  assert.equal(s.reservations.length, 1);
  assert.equal(s.requests.length, 1);
  assert.equal(s.calls.requests.length, 0);
});

test("a complete JSON action without the promised source blocks cannot reach compilation", async t => {
  const { programAction } = require("./model/program-blocks.ts");
  const { submission } = require("./tools/registry.ts");
  const s = await setup(t);
  s.respond = ({ by }) => (by === "solver" ? submit(undefined, { solution: "@main" }) : undefined);
  await assert.rejects(s.run(), /INVALID_MODEL_ACTION/);
  assert.equal(s.calls.compiled.length, 0);
  for (const tag of ["@raw", "@cpp", "@ints", "@main", "@gen"]) {
    const call = submit("a".repeat(64), { solution: solver, validator: tag });
    assert.throws(() => programAction(JSON.stringify({ type: "tool", ...call })));
    assert.throws(() => submission("solver").parse(call.args));
    assert.throws(() => submission("verifier").parse({ ...call.args, files: { ...helpers, oracle: tag } }));
  }
});

function program(s) {
  return s.calls.requests.at(-1).development.programs.std ?? "";
}
for (const [description, from, to, verdict] of [
  ["missing semicolon", ";}", "}", "compile"],
  ["wrong answer", "2*x", "2*x+1", "mismatch"],
  ["time limit", "std::cout", "while(x>0){}std::cout", "time"],
  ["misread input format", "std::cin>>x", "std::cin>>x>>x; x=0", "mismatch"],
  ["off-by-one on a generated input", "2*x", "2*x+(x==3)", "mismatch"]
]) {
  test("one quarantined repair for " + description, async t => {
    const broken = solver.replace(from, to);
    const s = await setup(t, { source: broken });
    s.calls.compiler = code => {
      s.calls.failCompile = code === broken && verdict === "compile";
    };
    s.calls.timeout = name => name === "std" && program(s) === broken && verdict === "time";
    s.calls.transform = (name, out, input) =>
      name === "std" && program(s) === broken && verdict === "mismatch" && (!to.includes("x==3") || Number(input) === 3)
        ? "5\n"
        : out;
    let original;
    s.respond = ({ notice, by }) => {
      if (!notice) return;
      original = s.job.state.workspace;
      assert.equal(by, "solver");
      assert.equal(notice.base, sha(broken));
      assert.equal(notice.verdict, verdict);
      if (verdict === "compile") assert.match(notice.diagnostic, /synthetic compile error/);
      if (to.includes("x==3")) {
        assert.equal(notice.corroborated, true);
        assert.equal(notice.expected, undefined);
      }
      return patch(notice, broken, to, from);
    };
    await s.run();
    const result = s.result();
    assert.equal(result.accepted.digest, sha(solver));
    assert.equal(result.repairs.length, 1);
    assert.equal(s.read(result.repairs[0].before.ref), broken);
    assert.equal(s.read(result.repairs[0].after.ref), solver);
    assert.notEqual(original.id, s.job.state.workspace.id);
    assert.deepEqual(
      s.requests.map(r => r.by),
      ["solver", "verifier", "solver"]
    );
    assert.equal(s.calls.compiled.filter(code => code === brute).length, 1);
    assert.equal(s.calls.compiled.filter(code => code === solver).length, 1);
    const tests = s.calls.requests.map(r => r.development);
    if (verdict === "time") {
      assert.deepEqual(
        tests.filter(p => p.kind === "replay_failure").map(p => p.count),
        [3]
      );
      assert.equal(tests.find(p => p.kind === "run_samples" && p.programs.std === solver).count, 3);
    }
    if (to.includes("x==3")) {
      assert.equal(tests.filter(p => p.kind === "minimize_failure").length, 1);
      assert.equal(tests.filter(p => p.kind === "replay_failure").length, 1);
      assert.equal(tests.filter(p => p.kind === "differential_test").length, 2);
    }
    t.diagnostic(
      JSON.stringify({
        description,
        turns: s.requests.length,
        assignments: tests.length,
        verdict: result.outcome.verdict
      })
    );
  });
}

test("an initial generator rejection returns only to its author and cannot replace the solution", async t => {
  const bad = generator.replace("std::cout", "std:cout");
  const s = await setup(t, { files: { ...helpers, "small-generator": bad } });
  s.calls.compiler = code => {
    s.calls.failCompile = code === bad;
  };
  s.respond = ({ notice, by }) => {
    if (!notice) return;
    assert.equal(by, "verifier");
    assert.equal(notice.role, "small-generator");
    return patch(notice, bad, "std:cout", "std::cout");
  };
  await s.run();
  assert.equal(s.requests.length, 3);
  assert.equal(s.calls.compiled.filter(code => code === solver).length, 1);
  assert.equal(s.result().accepted.digest, sha(solver));
  assert.equal(s.result().repairs[0].after.ref.digest, sha(generator));
  const failed = s.result().checks.find(c => c.receipt.outcome === "fail");
  assert.equal(failed.subject.digest, sha(bad));
  assert.equal(JSON.parse(s.read(failed.report)).builds.at(-1).passed, false);
});

test("an existing private solution is immutable, even on sample rejection", async t => {
  const s = await setup(t, { existing: solver });
  s.calls.transform = (role, out) => (role === "std" ? "0\n" : out);
  await s.run();
  const result = s.result();
  assert.equal(result.outcome.verdict, "counterexample");
  assert.equal(result.accepted, null);
  assert.equal(s.requests.length, 0);
  assert.equal(s.read(result.candidate), solver);
  const report = JSON.parse(s.read(result.outcome.failure)).report;
  assert.equal(report.failure.expected, "4\n");
  assert.equal(report.failure.actual, "0\n");
});

test("verify has one source-blind session and never commissions a replacement", async t => {
  const s = await setup(t, { existing: solver });
  await s.run();
  assert.deepEqual(
    s.requests.map(r => r.by),
    ["verifier"]
  );
  assert.equal(s.result().assurance, "independent-small");
  assert.equal(s.result().accepted.digest, sha(solver));
  assert.equal(s.result().repairs.length, 0);
});

test("an independent disagreement without attribution blocks acceptance", async t => {
  const s = await setup(t, { existing: solver });
  s.calls.transform = (name, out, input) => (name === "std" && Number(input) === 3 ? "0\n" : out);
  await assert.rejects(s.run(), /AI_REVIEW_REQUIRED/);
  assert.equal(s.result().outcome.reason, "attribution");
  assert.equal(s.result().accepted, null);
  assert.equal(s.requests.length, 1);
  assert.equal(s.calls.requests.filter(r => r.development.kind === "minimize_failure").length, 1);
});

test("an explicit sample-only scope gets no credit for independent testing", async t => {
  const s = await setup(t, { independent: false });
  await s.run();
  assert.equal(s.requests.length, 1);
  assert.equal(s.result().assurance, "samples");
  assert.equal(s.result().differential, null);
  assert.equal(s.job.state.account.execution.assignments, 2);
});

for (const [description, answer, error, expected] of [
  ["malformed call", () => ({ name: "submit_artifacts", args: { publish: true } }), "INVALID_TOOL_CALL", 1],
  ["success claim", () => ({ type: "final", text: "Everything passed." }), "AI_PROPOSAL_REQUIRED", 1],
  ["repeated call", () => ({ name: "list_files", args: { directory: "src" } }), "AI_NO_PROGRESS", 2],
  [
    "owner decision",
    () => ({
      name: "request_review",
      args: { ambiguity: "Two output formats", alternatives: ["lines", "tokens"] }
    }),
    "AI_REVIEW_REQUIRED",
    1
  ]
]) {
  test(description + " stops with zero judge work", async t => {
    const s = await setup(t);
    const dispatched = Promise.withResolvers();
    s.respond = async ({ by }) => {
      if (s.requests.length === 2) dispatched.resolve();
      await dispatched.promise;
      if (by === "solver") return answer();
    };
    await assert.rejects(s.run(), new RegExp(error));
    assert.equal(s.requests.filter(r => r.by === "solver").length, expected);
    assert.equal(s.requests.filter(r => r.by === "verifier").length, 1);
    assert.equal(s.calls.requests.length, 0);
    assert(!s.job.state.solutionResult || s.result().accepted === null);
    assert.equal(s.artifacts().filter(a => a.role === "solution").length, 0);
    t.diagnostic(
      JSON.stringify({ description, turns: s.requests.length, assignments: s.calls.requests.length, error })
    );
  });
}

test("an unchanged patch cannot re-enter deterministic compiler rejection", async t => {
  const s = await setup(t);
  s.calls.compiler = code => {
    s.calls.failCompile = code === solver;
  };
  s.respond = ({ notice }) => (notice ? patch(notice, solver, "2*x", "2*x") : undefined);
  await assert.rejects(s.run(), /AI_UNCHANGED_PATCH/);
  assert.deepEqual(
    s.requests.map(r => r.by),
    ["solver", "verifier", "solver"]
  );
  assert.equal(s.calls.requests.length, 1);
  assert.equal(s.artifacts().filter(a => a.role === "solution").length, 1);
});

test("a patch against another file or revision is rejected before any write", async t => {
  const s = await setup(t);
  s.calls.compiler = code => {
    s.calls.failCompile = code === solver;
  };
  s.respond = ({ notice }) => (notice ? patch({ ...notice, base: sha(brute) }, solver, "2*x", "x+x") : undefined);
  await assert.rejects(s.run(), /WORKSPACE_CONFLICT/);
  assert.equal(s.artifacts().filter(a => a.role === "solution").length, 1);
  assert.equal(s.calls.requests.length, 1);
});

test("budget exhaustion preserves completed builds and refuses another paid turn", async t => {
  const s = await setup(t, { independent: false, limits: { turns: 1 } });
  s.calls.compiler = code => {
    s.calls.failCompile = code === solver;
  };
  await assert.rejects(s.run(), /AI_BUDGET_EXCEEDED/);
  assert.equal(s.requests.length, 1);
  assert.equal(s.proofs().length, 1);
  assert.equal(s.proofs()[0].outcome, "fail");
  assert(s.job.state.workspace);
});

test("each committed operation can lose its reply without repeating turns, checks or edits", async t => {
  const bad = solver.replace("2*x", "x+1");
  const s = await setup(t, { source: bad });
  s.calls.transform = (role, out) => (role === "std" && program(s) === bad ? "3\n" : out);
  s.respond = ({ notice }) => (notice ? patch(notice, bad, "x+1", "2*x") : undefined);
  const stops = new Set();
  s.after = (point, op) => {
    const key = point === "install" ? "install" : op.id;
    if (stops.has(key)) return;
    stops.add(key);
    throw new AiError("JOB_LEASE_LOST");
  };
  for (let i = 0; i < 30; i++) {
    const before = stops.size;
    try {
      await s.run();
      break;
    } catch (error) {
      if (stops.size === before) throw error;
      assert.match(error.message, /JOB_LEASE_LOST|MODEL_TURN_FAILED/);
    }
  }
  const ops = s.operations();
  assert.equal(stops.size, ops.length + 1);
  assert(ops.every(r => r.status === "completed"));
  assert.equal(s.requests.length, 3);
  assert.equal(s.calls.requests.length, s.proofs().length);
  assert.equal(s.artifacts().filter(a => a.role === "solution").length, 2);
  assert.equal(s.result().accepted.digest, sha(solver));
  assert.equal(s.acks, 1);
});

test("an unacknowledged paid turn blocks a fresh coordinator and keeps the original generation", async t => {
  const s = await setup(t);
  const accepted = Promise.withResolvers();
  s.after = (_, op) => {
    if (op?.kind === "model") accepted.resolve();
  };
  s.respond = async ({ by }) => {
    if (by === "verifier") return;
    await accepted.promise;
    throw new AiError("PROVIDER_ACKNOWLEDGEMENT_UNKNOWN");
  };
  for (let i = 0; i < 2; i++) await assert.rejects(s.run(), /PROVIDER_ACKNOWLEDGEMENT_UNKNOWN/);
  assert.deepEqual(
    s.requests.map(r => r.by),
    ["solver", "verifier"]
  );
  const op = s.operations().filter(o => o.kind === "model");
  assert.deepEqual(op.map(o => o.status).sort(), ["blocked", "completed"]);
  assert(op.every(o => o.generationId));
  assert.equal(s.calls.requests.length, 0);
});

for (const phase of [
  "solution.wait-model",
  "solution.tools",
  "compile",
  "samples",
  "oracle.wait-model",
  "differential",
  "repair.wait-model",
  "seal"
]) {
  test("cancellation prevents late acceptance during " + phase, async t => {
    const s = await setup(t);
    if (phase.startsWith("repair"))
      s.calls.compiler = code => {
        s.calls.failCompile = code === solver;
      };
    let state;
    s.onStep = step => {
      if (step === phase && !state) {
        state = [s.requests.length, s.calls.requests.length];
        s.job.status = "cancelled";
        s.cancel.abort(new AiError("JOB_CANCELLED"));
      }
    };
    await assert.rejects(s.run(), /JOB_CANCELLED/);
    assert.deepEqual([s.requests.length, s.calls.requests.length], state);
    assert.equal(s.acks, 0);
    assert.equal(s.job.state.solutionResult, undefined);
  });
}

test("revoked permission and a changed statement stop the next action", async t => {
  const s = await setup(t);
  s.onStep = step => {
    if (step === "compile") s.denied = true;
  };
  await assert.rejects(s.run(), /PERMISSION_DENIED/);
  s.denied = false;
  s.problem.statementRevision = "11";
  await assert.rejects(s.run(), /PROBLEM_CHANGED_DURING_AI/);
  assert.equal(s.requests.length, 2);
  assert.equal(s.calls.requests.length, 0);
});

test("regressions bind all four dimensions and keep timing confirmations inside one plan", () => {
  const { regressionPlans, regressionKey, RepairRouter } = require("./agent/repair.ts");
  const { allocate } = require("./tools/development.ts");
  const source = { role: "solution", author: "solver", ref: { id: "a", digest: sha("bad"), revision: 1 } };
  const fault = {
    source,
    basis: "generated",
    verdict: "time",
    phase: "final",
    confirmed: true,
    evidence: { ref: { id: "first" }, report: { status: "failed", failure: { input: "1\n" } } }
  };
  const fixed = { ...source, ref: { id: "b", digest: sha("fixed"), revision: 2 } };
  const sibling = { ...fault, evidence: { ...fault.evidence, ref: { id: "second" } } };
  const plans = regressionPlans([fault, fault, sibling], fixed, [{ role: "validator" }], "profile");
  assert.deepEqual(
    plans.map(p => p.count),
    [3]
  );
  const id = regressionKey(fault, fixed, "profile");
  for (const other of [
    regressionKey(fault, source, "profile"),
    regressionKey(fault, fixed, "another"),
    regressionKey({ ...fault, verdict: "memory" }, fixed, "profile"),
    regressionKey({ ...fault, evidence: { report: { failure: { input: "2\n" } } } }, fixed, "profile")
  ])
    assert.notEqual(id, other);
  const router = new RepairRouter(3, 2);
  assert.equal(router.route(fault).action, "patch");
  assert.equal(router.route({ ...sibling, phase: "replay" }).reason, "repeat");
  assert.equal(router.accept(fault, { ...source, ref: { ...source.ref, id: "changed" } }), false);
  const budget = { cases: 10, cpuMs: 60, networkBytes: 100 };
  const limits = { cases: 5, cpuMs: 40, bytes: 40 };
  const request = { count: 5, limits };
  const pending = { limits, transfer: 10 };
  assert.deepEqual(allocate(request, 10, budget, [pending]), { ...limits, cpuMs: 20 });
  assert.throws(() => allocate(request, 10, budget, [pending, pending]), /AI_BUDGET_EXCEEDED/);
  pending.settled = { usage: { cases: 2, bytes: 3, cpuMs: 4 } };
  assert.deepEqual(allocate(request, 10, budget, [pending, pending]), limits);
});

test("interrupted file, model and judge registrations restore their exact immutable objects", async t => {
  const s = await setup(t, { independent: false });
  const lost = new Set();
  s.onArtifact = artifact => {
    const key = [artifact.operationId, artifact.role, artifact.nameHash].join("/");
    if (!lost.has(key)) {
      lost.add(key);
      throw new AiError("JOB_LEASE_LOST");
    }
  };
  for (let i = 0; i < 40; i++) {
    const size = lost.size;
    try {
      await s.run();
      break;
    } catch (error) {
      if (lost.size === size) throw error;
    }
  }
  assert(lost.size >= 12);
  assert.equal(s.artifacts().filter(a => a.operationId).length, lost.size);
  assert.equal(s.calls.requests.length, 2);
  assert.equal(s.requests.length, 1);
  assert.equal(s.result().accepted.digest, sha(solver));
});

test("a model-driven experiment uses a draft revision and cannot discharge the required checks", async t => {
  const s = await setup(t, { independent: false });
  s.respond = ({ context, body }) => {
    const n = s.requests.length;
    if (n === 1)
      return { name: "write_file", args: { role: "solution", name: "src/solution.cpp", content: solver, base: null } };
    if (n === 2) {
      const previous = JSON.parse(body.messages.at(-1).content);
      assert(previous.untrusted);
      return { name: "run_samples", args: { profile: "cpp17", comparator: "binary", solution: previous.changed[0] } };
    }
    return submit(context.workspaceHead);
  };
  await s.run();
  assert.equal(s.calls.requests.length, 3);
  assert.deepEqual(
    s.calls.requests.map(q => q.development.kind),
    ["run_samples", "compile", "run_samples"]
  );
  assert(s.calls.requests.every(q => q.checker.type === "tokens"));
  assert.equal(s.result().samples, 1);
  assert.equal(s.requests.length, 3);
});

for (const interruptions of [1, 3]) {
  test("optional builds recover after " + interruptions + " interruptions and a lost receipt", async t => {
    const s = await setup(t, { independent: false });
    let compilations = 0;
    s.calls.compiler = () => {
      s.calls.interrupted = compilations++ < interruptions;
    };
    let tool;
    s.respond = ({ context, body }) => {
      if (s.requests.length === 1)
        return {
          name: "write_file",
          args: { role: "solution", name: "src/solution.cpp", content: solver, base: null }
        };
      const result = JSON.parse(body.messages.at(-1).content);
      if (s.requests.length === 2) return { name: "compile", args: { profile: "cpp17", artifacts: result.changed } };
      tool = result;
      return submit(context.workspaceHead);
    };
    s.after = (_, op) => {
      if (op?.budget.node.startsWith("recovery.")) throw new AiError("JOB_LEASE_LOST");
    };
    await assert.rejects(s.run(), /JOB_LEASE_LOST/);
    assert.equal(s.calls.requests.length, 2);
    s.after = () => {};
    await s.run();
    const attempts = s.operations().filter(o => o.kind === "judge" && !o.budget.node.startsWith("check."));
    assert.equal(attempts.length, interruptions === 1 ? 2 : 3);
    assert(attempts.every(o => o.status === "completed" && o.budget.development.settled));
    assert.deepEqual(
      s.calls.requests.slice(0, attempts.length).map(q => q.development.operationId),
      attempts.map(o => o.id)
    );
    assert.equal(tool.operationId, attempts[0].id);
    assert.equal(tool.untrusted, true);
    assert.equal(tool.status, interruptions === 1 ? "ok" : "failed");
    if (interruptions === 3) {
      assert.deepEqual(tool.diagnostics, [{ code: "SANDBOX_UNAVAILABLE" }]);
      assert.deepEqual(tool.changed, []);
      assert.deepEqual(tool.evidence, []);
    } else assert.equal(tool.changed.length, 1);
    assert.equal(s.requests.length, 3);
    assert.equal(s.result().repairs.length, 0);
    assert.equal(s.result().outcome.verdict, "passed");
    assert.equal(s.result().checks.length, 2);
    assert.equal(s.calls.requests.length, attempts.length + 2);
    assert.equal(s.job.state.account.calls, 3);
    assert.equal(s.job.state.account.execution.assignments, attempts.length + 2);
  });
}

for (const [key, allowance] of Object.entries({
  tools: 7,
  cpuMs: 60000,
  cases: 2,
  networkBytes: 1024 * 1024,
  storedBytes: 1024 * 1024,
  artifacts: 24
})) {
  test("optional recovery leaves the mandatory " + key + " allowance intact", async t => {
    const s = await setup(t, { independent: false, limits: key === "tools" ? { toolCalls: allowance } : undefined });
    s.job.input.task.budget[key] = allowance;
    let attempts = 0;
    s.calls.compiler = () => {
      s.calls.interrupted = attempts++ === 0;
    };
    s.respond = ({ context, body }) => {
      if (s.requests.length === 1)
        return {
          name: "write_file",
          args: { role: "solution", name: "src/solution.cpp", content: solver, base: null }
        };
      const result = JSON.parse(body.messages.at(-1).content);
      if (s.requests.length === 2) return { name: "compile", args: { profile: "cpp17", artifacts: result.changed } };
      assert.equal(result.status, "failed");
      assert.deepEqual(result.diagnostics, [{ code: "SANDBOX_UNAVAILABLE" }]);
      return submit(context.workspaceHead);
    };
    await s.run();
    assert.equal(s.result().outcome.verdict, "passed");
    assert.equal(s.result().checks.length, 2);
    assert.deepEqual(
      s.calls.requests.map(q => q.development.kind),
      ["compile", "compile", "run_samples"]
    );
    assert.equal(s.operations().filter(o => ["tool", "judge", "verify"].includes(o.kind)).length, 7);
    assert(!s.operations().some(o => o.budget.node.startsWith("recovery.")));
  });
}

test("an unstable time witness is inconclusive, never automatic repair", async t => {
  const s = await setup(t);
  let executions = 0;
  s.calls.timeout = role => role === "std" && executions++ < 2;
  await assert.rejects(s.run(), /AI_REVIEW_REQUIRED/);
  assert.equal(s.requests.length, 2);
  assert.equal(s.result().outcome.reason, "unstable");
  assert.equal(s.result().accepted, null);
});

test("a different spelling of the same failure stops without advancing the workspace", async t => {
  const s = await setup(t);
  s.calls.transform = (role, out) => (role === "std" ? "9\n" : out);
  s.respond = ({ notice }) => (notice ? patch(notice, solver, "2*x", "x+x") : undefined);
  await assert.rejects(s.run(), /AI_REVIEW_REQUIRED/);
  assert.equal(s.requests.length, 3);
  assert.equal(s.result().outcome.reason, "repeat");
  assert.equal(s.result().accepted, null);
  const visible = JSON.parse(s.read(s.job.state.workspace)).entries;
  assert.equal(visible.find(e => e.name === "src/solution.cpp").ref.digest, sha(solver));
});

test("the server checks every proposed operation before a batch", () => {
  const { validateBatch } = require("./agent/author.ts");
  const file = {
    name: "write_file",
    role: "solver",
    args: { name: "src/solution.cpp", role: "solution", base: null, content: solver }
  };
  assert.throws(() => validateBatch([file, file], "solver", "solve"), /WORKSPACE_CONFLICT/);
  assert.throws(() => validateBatch([file, { ...file, role: "verifier" }], "solver", "solve"), /PERMISSION_DENIED/);
  assert.throws(() => validateBatch([{ ...file, role: "verifier" }], "verifier", "verify"), /PERMISSION_DENIED/);
});

test("a sealed report completes without its provider or worker, and missing proofs block collection", async t => {
  const s = await setup(t, { independent: false });
  s.after = (point, op) => {
    if (op?.kind === "seal") throw new AiError("JOB_LEASE_LOST");
  };
  await assert.rejects(s.run(), /JOB_LEASE_LOST/);
  s.after = () => {};
  s.f.workflow.execution.availableCapabilities = async () => [];
  s.model.apiKey = undefined;
  const stored = s.proofs().pop();
  await assert.rejects(s.run(), /OPERATION_DEPENDENCY_CONFLICT/);
  assert.equal(s.job.state.solutionResult, undefined);
  s.proofs().push(stored);
  await s.run();
  assert.equal(s.requests.length, 1);
  assert.equal(s.calls.requests.length, 2);
  assert.equal(s.result().accepted.digest, sha(solver));
});

for (const goal of ["solve", "verify"]) {
  test(goal + " waits for compound execution before the first paid turn", async t => {
    const s = await setup(t, goal === "verify" ? { existing: solver } : {});
    const { AI_RUNNER_CAPABILITIES: worker } = require("@libreoj/judge-protocol");
    const fleet = [{ ...worker, compoundExecution: undefined }];
    s.job.input.policy.execution = "judges";
    s.job.input.task.policy.execution = "judges";
    require("./ai-goals.fixture.cjs").queuedOperations(s.f, s);
    const remote = s.f.workflow.execution;
    delete remote.availableCapabilities;
    remote.judgeGateway.availableAiCapabilities = async () => fleet;
    remote.coordinator.assertReplayAccess = async id => assert.equal(id, s.job.id);
    const probes = t.mock.method(remote, "judgeCapabilities");
    const waiting = Promise.withResolvers();
    remote.coordinator.progress = async (_, step) => {
      if (step === "judge.queued") waiting.resolve();
    };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = s.run();
    await Promise.race([pending, waiting.promise]);
    assert.equal(s.requests.length, 0);
    assert.deepEqual(s.calls.queued, []);
    assert.deepEqual(probes.mock.calls[0].arguments[1], s.job.input.task.contract);
    assert(probes.mock.calls[0].arguments[2].includes("compoundExecution"));
    fleet.push({ ...worker, selfEvalProbe: undefined });
    t.mock.timers.tick(2000);
    await pending;
    assert.equal(s.result().accepted.digest, sha(solver));
  });
}

test("statement, judging and tool capabilities are validated before any paid dispatch", async t => {
  const { checkProblem, obligations } = require("./agent/policy.ts");
  const s = await setup(t);
  assert.throws(() => obligations("verify", false, true), /UNSUPPORTED/);
  assert.throws(() => checkProblem({ ...s.problem, samples: [] }, false, false), /UNSUPPORTED/);
  assert.throws(() => checkProblem({ ...s.problem, type: "Interaction" }, true, false), /UNSUPPORTED/);
  assert.throws(() =>
    checkProblem(
      { ...s.problem, judgeInfo: { ...s.problem.judgeInfo, checker: { type: "custom", filename: "c.cpp" } } },
      true,
      false
    )
  );
  s.f.workflow.execution.availableCapabilities = async () => [];
  await assert.rejects(s.run(), /AI_CAPABILITY_UNSUPPORTED/);
  assert.equal(s.requests.length, 0);
});

for (const task of require("./model/limits.ts").tasks) {
  test("production model session fits default " + task + " without removing task constraints", async t => {
    const { randomUUID } = require("node:crypto");
    const { NodeRunner } = require("./graph/runner.ts");
    const { openSession, sessionTurn } = require("./ai-model-session.ts");
    const { withAiRuntime } = require("./ai-runtime.ts");
    const { providerBindingHash } = require("./ai-responses.ts");
    const { capabilities, modelBinding, adapterRevision } = require("./model/settings.ts");
    const { AiConfigurationService } = require("./ai-configuration.service.ts");
    const { definitions } = require("./tools/registry.ts");
    const s = await setup(t);
    const { job, db, files, model, settings, runtime } = s;
    const role = { data: "solver", complete: "solver", solve: "solver", verify: "verifier" }[task] ?? task;
    const goal = { extraction: "import", difficulty: "metadata" }[task] ?? task;
    job.input.task.goal = goal;
    job.input.policy.engine = "graph";
    job.state.graphDeadline = new Date(Date.now() + 60000).toISOString();
    model.maxTokens = 16384;
    settings.proofs[role] = {
      id: randomUUID(),
      binding: modelBinding(model),
      revision: adapterRevision,
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      results: Object.fromEntries(capabilities.map(key => [key, "passed"]))
    };
    const config = Object.create(AiConfigurationService.prototype);
    config.modelSettings = async () => ({ config: { llm: model }, settings });
    const { policy, outputLimit } = await config.selectModel(job.ownerId, task, role);
    const { limits } = policy;
    Object.assign(job.input.task.budget, {
      modelTurns: limits.turns,
      sessions: limits.sessions,
      tools: limits.toolCalls,
      totalTokens: limits.tokens,
      wallMs: limits.wallSeconds * 1000,
      outputTokens: limits.turns * limits.outputTokens
    });
    const runner = new NodeRunner(db, files, job, 1e8, runtime.checkActive);
    const session = await openSession(
      { ...runner, files, execution: s.f.workflow.execution },
      policy,
      providerBindingHash(model),
      model.model,
      1
    );
    const step = {
      generationId: randomUUID(),
      policy,
      outputLimit,
      signal: s.cancel.signal,
      encryptionKey: await s.configuration.loadKey()
    };
    const result = await withAiRuntime(runtime, () => sessionTurn(session, model, step));
    assert.equal(result.status, "complete");
    assert.equal(s.requests.length, 1);
    const { body } = s.requests[0];
    assert(body.messages[1].content.includes("1 <= x <= 100"));
    const allowed = definitions(role, goal, true).map(tool => tool.name);
    const names = body.tools.map(tool => tool.function.name);
    assert(names.length && names.every(name => allowed.includes(name)));
    if (allowed.includes("submit_artifacts")) assert(names.includes("submit_artifacts"));
    assert.equal(body.max_tokens, result.context.reservedOutput);
    assert(body.max_tokens > 0 && body.max_tokens <= limits.outputTokens);
    assert.equal(result.context.requestBytes, Buffer.byteLength(JSON.stringify(body)));
    assert(result.context.requestBytes + body.max_tokens + 6144 + 128 <= Math.min(32768, limits.tokens));
    if (role === "solver") {
      assert.equal(allowed.length, 18);
      assert(body.max_tokens < outputLimit || names.length < allowed.length);
    }
    t.diagnostic(
      JSON.stringify({ task, tools: names.length, output: body.max_tokens, bytes: result.context.requestBytes })
    );
  });
}

test("a credential in a proposed source is blocked before any artifact, tool or judge assignment", async t => {
  const s = await setup(t);
  s.respond = ({ context }) => submit(context.workspaceHead, { solution: solver + " // " + s.model.apiKey });
  await assert.rejects(s.run(), /PROVIDER_DATA_BLOCKED/);
  assert.equal(s.calls.requests.length, 0);
  assert.equal(s.artifacts().filter(a => a.origin === "model").length, 0);
  assert(![...s.uploads.values()].some(bytes => bytes.includes(s.model.apiKey)));
});

for (const phase of ["solution.wait-model", "compile", "install"]) {
  test("losing only ViewSite prevents " + phase + " under current authority", async t => {
    const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
    const { AiArtifactPublisher } = require("./ai-artifact-publisher.service.ts");
    const { UserEntity } = require("../user/user.entity.ts");
    const { ProblemEntity } = require("../problem/problem.entity.ts");
    const s = await setup(t, { independent: false });
    const { workflow } = s.f;
    const owner = { id: s.job.ownerId };
    s.rows(UserEntity).push(owner);
    s.rows(ProblemEntity).push(s.problem);
    let revoked = false;
    s.onStep = step => {
      if (step === phase) revoked = true;
    };
    const coordinator = Object.assign(Object.create(AiJobCoordinator.prototype), {
      ...workflow.coordinator,
      jobs: { findOne: async () => s.job },
      db: { getRepository: () => ({ findOneBy: async () => owner }) },
      editable: async () => s.problem,
      privileges: {
        permissionDecision: async () => true,
        userHasPrivilege: async (_, name, manager) =>
          name !== "ViewSite" || !(revoked || (phase === "install" && manager === s.db.manager))
      },
      problemAccess: { userHasPermission: async () => true }
    });
    delete coordinator.assertJob;
    delete coordinator.assertEvidenceRead;
    workflow.coordinator = coordinator;
    workflow.publisher = Object.assign(Object.create(AiArtifactPublisher.prototype), {
      coordinator,
      snapshot: async () => s.problem
    });
    await assert.rejects(s.run(), /PERMISSION_DENIED/);
    assert.equal(s.requests.length, phase === "solution.wait-model" ? 0 : 1);
    assert.equal(s.calls.requests.length, phase === "install" ? 2 : 0);
    assert.equal(s.job.state.solutionResult, undefined);
    await assert.rejects(coordinator.assertCandidateAccess(owner, s.job, s.problem, s.db.manager), /PERMISSION_DENIED/);
  });
}

for (const diversity of [1, 7, 8]) {
  test("independent assurance counts distinct input tokens with diversity " + diversity, async t => {
    const s = await setup(t, { existing: solver });
    let index = 0;
    s.calls.transform = (name, out) =>
      name === "quality-small-make" ? String(1 + (index % diversity)) + (index++ % 2 ? " \n" : "\n") : out;
    if (diversity < 8) await assert.rejects(s.run(), /AI_REVIEW_REQUIRED/);
    else await s.run();
    const result = s.result();
    assert.deepEqual(result.differential, { checked: 16, compared: 16, distinct: diversity });
    assert.equal(result.assurance, diversity < 8 ? "none" : "independent-small");
    assert.equal(result.checks.at(-1).receipt.outcome, diversity < 8 ? "inconclusive" : "pass");
    if (diversity < 8) {
      assert.equal(result.outcome.reason, "coverage");
      assert.equal(result.accepted, null);
    }
  });
}

test("a timeout witness retains the independent answer after a fast but wrong patch", async t => {
  const broken = solver.replace("2*x", "x+x");
  const s = await setup(t, { source: broken });
  s.calls.timeout = (name, input) => name === "std" && program(s) === broken && Number(input) === 3;
  let fixed = false;
  s.calls.transform = (role, out, input) => {
    if (!fixed) return out;
    if (role === "quality-small-make") return String(50 + Number(out)) + "\n";
    if (role === "std" && Number(input) === 3) return "5\n";
    return out;
  };
  s.respond = ({ notice }) => {
    if (notice) {
      fixed = true;
      return patch(notice, broken, "x+x", "2*x");
    }
  };
  await assert.rejects(s.run(), /AI_REVIEW_REQUIRED/);
  const result = s.result();
  assert.equal(result.accepted, null);
  assert.equal(result.assurance, "none");
  const replay = s.calls.requests.filter(r => r.development.kind === "replay_failure");
  assert.equal(replay.length, 2);
  for (const { development } of replay) assert.deepEqual(development.cases, [{ input: "3\n", expected: "6\n" }]);
  assert.equal(replay.at(-1).development.programs.std, solver);
  const { report } = JSON.parse(s.read(result.checks.at(-1).report));
  assert.equal(report.failure.verdict, "mismatch");
  assert.equal(report.counts.comparisons, 3);
  assert.equal(s.calls.requests.filter(r => r.development.kind === "differential_test").length, 1);
});

for (const goal of ["solve", "verify"]) {
  test(goal + " retries interrupted builds without charging for repairs or rejecting source", async t => {
    const s = await setup(t, goal === "solve" ? { independent: false } : { existing: solver });
    let n = 0;
    s.calls.compiler = () => {
      s.calls.interrupted = n++ === 0;
    };
    await s.run();
    const result = s.result();
    assert.equal(result.outcome.verdict, "passed");
    assert.equal(s.requests.length, 1);
    assert.equal(result.repairs.length, 0);
    assert.equal(result.checks[0].receipt.outcome, "inconclusive");
    const first = JSON.parse(s.read(result.checks[0].report));
    assert.deepEqual(first.compiler, { status: "RuntimeError", exitCode: 9, termination: "signaled" });
    assert.equal(result.checks[1].receipt.outcome, "pass");
    assert.notEqual(result.checks[0].receipt.operationId, result.checks[1].receipt.operationId);
    assert.equal(s.calls.compiled.filter(c => c === solver).length, 2);
  });
}

test("repeated interrupted compilation spends only bounded infrastructure attempts", async t => {
  const s = await setup(t, { existing: solver });
  s.calls.interrupted = true;
  await assert.rejects(s.run(), /SANDBOX_UNAVAILABLE/);
  assert.equal(s.calls.requests.length, 3);
  assert.equal(s.requests.length, 0);
  assert.equal(s.job.state.solutionResult, undefined);
  assert(s.proofs().every(p => p.outcome === "inconclusive"));
});

test("a normal nonzero compiler exit still rejects an invalid owner source", async t => {
  const s = await setup(t, { existing: "invalid C++" });
  s.calls.failCompile = true;
  await s.run();
  assert.equal(s.result().outcome.verdict, "rejected");
  assert.equal(s.calls.requests.length, 1);
  assert.equal(s.requests.length, 0);
});

test("a committed final comparison seals after a restart with the entire fleet offline", async t => {
  const s = await setup(t);
  s.after = (_, op) => {
    if (op?.kind === "judge" && s.calls.requests.at(-1).development.kind === "differential_test")
      throw new AiError("JOB_LEASE_LOST");
  };
  await assert.rejects(s.run(), /JOB_LEASE_LOST/);
  assert.equal(s.job.state.solutionResult, undefined);
  const attempts = s.calls.requests.length;
  s.after = () => {};
  let probes = 0;
  s.f.workflow.execution.availableCapabilities = async () => {
    probes++;
    return [];
  };
  await s.run();
  assert.equal(s.result().assurance, "independent-small");
  assert.equal(s.calls.requests.length, attempts);
  assert.equal(s.requests.length, 2);
  assert.equal(probes, 0);
});

test("post-install cleanup cannot invalidate a downloadable solution", async t => {
  const { SolutionResult } = require("./agent/result.ts");
  const s = await setup(t);
  let attempted = false;
  s.f.workflow.execution.acknowledge = async () => {
    attempted = true;
    throw new Error("temporary object store unavailable");
  };
  await s.run();
  assert(attempted);
  assert.equal(s.result().outcome.verdict, "passed");
  s.job.status = "completed";
  const view = new SolutionResult(s.db, s.files, s.job);
  assert.equal((await view.accepted(sha(solver))).toString(), solver);
});

test("the same read is useful again on a new quarantined revision", async t => {
  const broken = solver.replace("2*x", "x+1").replace(";}", "}");
  const middle = solver.replace("2*x", "x+1");
  const s = await setup(t, { source: broken, independent: false });
  s.calls.compiler = code => {
    s.calls.failCompile = code === broken;
  };
  s.calls.transform = (role, out) => (role === "std" && program(s) === middle ? "3\n" : out);
  const read = new Set();
  s.respond = ({ notice }) => {
    if (!notice) return;
    if (!read.has(notice.base)) {
      read.add(notice.base);
      return { name: "list_files", args: { directory: "src" } };
    }
    return notice.base === sha(broken) ? patch(notice, broken, "}", ";}") : patch(notice, middle, "x+1", "2*x");
  };
  await s.run();
  assert.deepEqual([...read], [sha(broken), sha(middle)]);
  assert.equal(s.result().accepted.digest, sha(solver));
  assert.equal(s.result().repairs.length, 2);
  assert.equal(s.requests.length, 5);
});

test("locked session, budget and continuation mutations avoid secondary owner and job indexes", async t => {
  const { AiSessionEntity, AiOperationEntity } = require("./operation/operation.entity.ts");
  const { AiArtifactEntity } = require("./artifact/artifact.entity.ts");
  const { closeSession } = require("./model/session.ts");
  const { randomUUID } = require("node:crypto");
  const s = await setup(t, { independent: false });
  const m = s.db.manager;
  const writes = [];
  const update = m.update,
    remove = m.delete;
  m.update = async (entity, filter, value) => {
    if (entity === AiSessionEntity || (entity === AiOperationEntity && value.budget?.development))
      writes.push([entity, Object.keys(filter).sort()]);
    return update(entity, filter, value);
  };
  m.delete = async (entity, filter) => {
    if (entity === AiArtifactEntity) writes.push([entity, Object.keys(filter).sort()]);
    return remove(entity, filter);
  };
  await s.run();
  const row = s.rows(AiSessionEntity)[0];
  const id = randomUUID(),
    objectUuid = randomUUID();
  s.uploads.set(objectUuid, Buffer.from("private"));
  row.continuationArtifactId = id;
  s.rows(AiArtifactEntity).push({
    id,
    objectUuid,
    jobId: s.job.id,
    ownerId: s.job.ownerId,
    sessionId: row.id,
    role: "context",
    visibility: "holdout",
    origin: "system",
    expiresAt: new Date(Date.now() + 60000)
  });
  const session = { db: s.db, files: s.files, authorize: async () => {}, job: s.job, id: row.id, role: row.role };
  await assert.rejects(closeSession({ ...session, role: "verifier" }), /PERMISSION_DENIED/);
  assert.equal(row.status, "active");
  await closeSession(session);
  assert.equal(row.status, "closed");
  assert.equal(s.uploads.has(objectUuid), false);
  assert.equal(writes.filter(([e]) => e === AiSessionEntity).length, 2);
  assert.equal(writes.filter(([e]) => e === AiOperationEntity).length, 4);
  assert.equal(writes.filter(([e]) => e === AiArtifactEntity).length, 1);
  for (const [entity, keys] of writes) assert.deepEqual(keys, entity === AiSessionEntity ? ["id", "revision"] : ["id"]);
});

test("a successful infrastructure retry remains reusable when a different program is repaired", async t => {
  const broken = solver.replace("2*x", "2*x+(x==3)");
  const s = await setup(t, { source: broken });
  let builds = 0;
  s.calls.compiler = code => {
    s.calls.interrupted = code === helpers.oracle && builds++ === 0;
  };
  s.calls.transform = (role, out, input) =>
    role === "std" && Number(input) === 3 && program(s) === broken ? "0\n" : out;
  s.respond = ({ notice }) => notice && patch(notice, broken, "2*x+(x==3)", "2*x");
  await s.run();
  assert.equal(s.result().outcome.verdict, "passed");
  const attempts = s.calls.requests.filter(({ development: p }) => p.kind === "compile" && p.programs.validator);
  assert.equal(attempts.length, 2);
  assert.equal(s.requests.length, 3);
});

test("a legacy byte count cannot establish independent input coverage", async t => {
  const s = await setup(t);
  const { execution } = s.f.workflow;
  const run = execution.runLocal;
  execution.runLocal = async (...args) => {
    const response = await run(...args);
    delete response.validation.inputIdentity;
    return response;
  };
  await assert.rejects(s.run(), /AI_REVIEW_REQUIRED/);
  assert.equal(s.result().outcome.reason, "coverage");
  assert.equal(s.result().assurance, "none");
  assert.equal(s.result().differential, null);
  assert.equal(s.result().checks.at(-1).receipt.counters.comparisons, 16);
});

test("dispatch pins the tariff used by the reservation once under the operation lock", async t => {
  const { randomUUID } = require("node:crypto");
  const { activeNode } = require("./graph/context.ts");
  const { dispatchIntent } = require("./graph/transport.ts");
  const { AiResponseCheckpointEntity } = require("./ai-usage.entity.ts");
  const s = await setup(t);
  const generationId = randomUUID();
  const lease = {
    jobId: s.job.id,
    ownerId: s.job.ownerId,
    runToken: s.job.runToken,
    operationId: randomUUID(),
    leaseOwner: randomUUID(),
    fence: "1"
  };
  const operation = {
    ...lease,
    id: lease.operationId,
    sessionId: randomUUID(),
    generationId,
    kind: "model",
    logicalKey: sha("claim"),
    status: "running"
  };
  s.operations().push(operation);
  const row = {
    ownerId: s.job.ownerId,
    jobId: s.job.id,
    requestHash: operation.logicalKey,
    generationId,
    lifecycle: "prepared",
    pricing: { model: s.model.model, price: null }
  };
  s.rows(AiResponseCheckpointEntity).push(row);
  const dispatch = price =>
    activeNode.run({ operation, lease }, () =>
      dispatchIntent(s.db.manager, { model: s.model.model, generationId, price })
    );
  const tariff = { date: "2026-12-25", output: 42 };
  await dispatch(tariff);
  assert.equal(row.lifecycle, "dispatching");
  assert.deepEqual(row.pricing.price, tariff);
  await assert.rejects(dispatch(null), /PROVIDER_ACKNOWLEDGEMENT_UNKNOWN/);
  assert.deepEqual(row.pricing.price, tariff);
});
