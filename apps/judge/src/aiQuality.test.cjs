/* Run: node --test apps/judge/src/aiQuality.test.cjs */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
    }).outputText,
    filename
  );
const { AiQuality, validateQuality, qualitySources } = require("./aiQuality.ts");
const cases = Array.from({ length: 5 }, (_, index) => ({ subtask: 1, seed: index + 1 }));
const request = (overrides = {}) => ({
  version: 1,
  fuzzCases: Array.from({ length: 64 }, (_, index) => ({ subtask: 1, seed: index })),
  smallMakeCode: "small-generator",
  oracleCode: "bruteforce",
  alternatives: [{ id: "alternative", code: "alternative-source" }],
  challenges: [
    { id: "off-by-one", code: "challenge-source", kind: "wrong", subtasks: [1], reason: "boundary failure" }
  ],
  extraAttempts: 8,
  ...overrides
});
const rejected = verdict => Object.assign(new Error(verdict), { qualityVerdict: verdict });
const fake = (overrides = {}) => ({
  execute: async (name, input, parameters) => {
    if (name === "quality-small-make") return Buffer.from(String((Number(parameters[1]) % 4) + 1));
    if (name === "quality-challenge-0" && Number(input.toString()) > 10) return Buffer.from("wrong");
    return Buffer.from(String(Number(input.toString()) * 2));
  },
  validate: async () => {},
  compare: async (input, actual, expected) => {
    if (!actual.equals(expected)) throw rejected("WA");
  },
  checkCanceled: () => {},
  progress: () => {},
  customChecker: false,
  ...overrides
});

test("quality contract requires independent sources, distinct seeds and every subtask", () => {
  validateQuality(request(), cases, "standard-source");
  assert.throws(() => validateQuality(request({ fuzzCases: request().fuzzCases.slice(0, 32) }), cases, "std"), /64/);
  assert.throws(() => validateQuality(request({ oracleCode: "std" }), cases, "std"), /independently/);
  assert.throws(
    () => validateQuality(request({ fuzzCases: Array(64).fill({ subtask: 1, seed: 1 }) }), cases, "std"),
    /distinct/
  );
  assert.throws(() => validateQuality(request(), [...cases, { subtask: 2, seed: 1 }], "std"), /every subtask/);
  assert.throws(() => validateQuality(request({ extraAttempts: 33 }), cases, "std"), /32/);
  assert.equal(qualitySources(request()).length, 4);
});

test("small differential testing rejects an incorrect standard even after passing samples", async () => {
  const environment = fake();
  const execute = environment.execute;
  environment.execute = async (name, input, parameters) =>
    name === "std" && input.toString() === "4" ? Buffer.from("0") : execute(name, input, parameters);
  const quality = new AiQuality(request(), environment);
  await quality.checkSample(Buffer.from("1"), Buffer.from("2"), 1);
  await assert.rejects(quality.runDifferential(), /WA/);
});

test("invalid small-case inputs stop verification before the oracle is trusted", async () => {
  const quality = new AiQuality(
    request(),
    fake({
      validate: async () => {
        throw new Error("validator rejected input");
      }
    })
  );
  await assert.rejects(quality.runDifferential(), /validator rejected/);
});

test("different valid multi-solution outputs are accepted through the checker", async () => {
  const environment = fake({
    customChecker: true,
    execute: async (name, input, parameters) =>
      name === "quality-small-make"
        ? Buffer.from(String(Number(parameters[1]) + 1))
        : Buffer.from(name === "quality-oracle" ? "1" : "2"),
    compare: async (input, actual) => {
      if (!["1", "2"].includes(actual.toString())) throw rejected("WA");
    }
  });
  const quality = new AiQuality(request(), environment);
  await quality.runDifferential();
  await quality.checkCorrect(Buffer.from("100"), Buffer.from("1"), 1, "full case");
});

test("a checker accepting malformed output is rejected", async () => {
  const quality = new AiQuality(request(), fake({ customChecker: true, compare: async () => {} }));
  await assert.rejects(quality.runDifferential(), /accepted malformed/);
});

test("checker infrastructure failure cannot serve as malformed-output rejection", async () => {
  const environment = fake({ customChecker: true });
  const compare = environment.compare;
  environment.compare = async (input, actual, expected, label) =>
    label.startsWith("malformed") ? Promise.reject(new Error("checker FAIL")) : compare(input, actual, expected, label);
  await assert.rejects(new AiQuality(request(), environment).runDifferential(), /checker FAIL/);
});

test("alternate full-case disagreement aborts before any challenge evidence", async () => {
  const environment = fake();
  const execute = environment.execute;
  environment.execute = async (name, input, parameters) =>
    name.startsWith("quality-alt") && input.toString() === "100"
      ? Buffer.from("bad")
      : execute(name, input, parameters);
  const quality = new AiQuality(request(), environment);
  await quality.runDifferential();
  await assert.rejects(quality.checkCorrect(Buffer.from("100"), Buffer.from("200"), 1, "full case"), /WA/);
});

test("only full exported cases count as kills and report final alternative executions", async () => {
  const quality = new AiQuality(request(), fake());
  await quality.runDifferential();
  assert.throws(() => quality.result(), /survived/);
  for (let index = 0; index < cases.length; index++) {
    const input = Buffer.from(String(100 + index));
    const answer = Buffer.from(String((100 + index) * 2));
    await quality.checkCorrect(input, answer, 1, `case ${index + 1}`);
    quality.recordCase(index, await quality.findKills(input, answer, 1));
  }
  assert.deepEqual(quality.result(), {
    version: 1,
    fuzzPassed: 64,
    // The small generator writes 1 to 4
    fuzzDistinct: 4,
    alternativeCount: 1,
    alternativesPassed: 5,
    challengeCount: 1,
    challengesKilled: 1,
    // Rejected by the first case, and not run on the others: they're unknown, not passes
    challengeResults: [{ id: "off-by-one", kind: "wrong", killedBy: 1, verdict: "WA", tested: 1, kills: 1 }],
    extraAttemptsUsed: 0,
    replacements: [],
    search: { attempts: 0, budget: 8, found: 0, unplaced: 0, promoted: 0 },
    matrix: [{ case: 1, killed: ["off-by-one"], passed: [] }]
  });
});

test("challenge preflight requires samples and one small AC per applicable subtask", async () => {
  const environment = fake();
  const execute = environment.execute;
  environment.execute = async (name, input, parameters) =>
    name.startsWith("quality-challenge") ? Buffer.from("wrong") : execute(name, input, parameters);
  const quality = new AiQuality(request(), environment);
  await assert.rejects(quality.checkSample(Buffer.from("1"), Buffer.from("2"), 1), /failed official sample/);
  await assert.rejects(quality.runDifferential(), /no passing small case/);
});

test("challenge infrastructure errors are fatal, whereas WA RE TLE MLE are kill verdicts", async () => {
  for (const verdict of ["WA", "RE", "TLE", "MLE", null]) {
    const environment = fake();
    const execute = environment.execute;
    environment.execute = async (name, input, parameters) => {
      if (name.startsWith("quality-challenge") && input.toString() === "100")
        throw verdict ? rejected(verdict) : new Error("unknown sandbox failure");
      return execute(name, input, parameters);
    };
    const quality = new AiQuality(request(), environment);
    await quality.runDifferential();
    if (verdict)
      assert.deepEqual(await quality.findKills(Buffer.from("100"), Buffer.from("200"), 1), {
        killed: [{ index: 0, verdict }],
        passed: []
      });
    else await assert.rejects(quality.findKills(Buffer.from("100"), Buffer.from("200"), 1), /unknown sandbox/);
  }
});

test("additional search protects exported witnesses and uses distinct case indices", async () => {
  const second = { id: "overflow", code: "overflow-source", kind: "wrong", subtasks: [1], reason: "overflow" };
  const quality = new AiQuality(request({ challenges: [...request().challenges, second] }), fake());
  quality.recordCase(0, { killed: [{ index: 0, verdict: "WA" }], passed: [1] });
  quality.recordCase(1, { killed: [], passed: [1] });
  const search = quality.nextCandidate(cases);
  assert.deepEqual(search, { subtask: 1, seed: 1000000000 });
  // The candidate rejects the survivor: it takes the first case that rejects nothing, never a boundary
  const row = { killed: [{ index: 1, verdict: "TLE" }], passed: [0] };
  assert.equal(quality.placement(cases, search, row), 2);
  quality.recordReplacement(2, search, row);
  assert.equal(quality.nextCandidate(cases), null);
  const result = quality.result();
  assert.deepEqual(
    result.challengeResults.map(item => [item.killedBy, item.tested, item.kills]),
    [
      [1, 2, 1],
      [3, 3, 1]
    ]
  );
  assert.equal(result.alternativesPassed, 2);
  assert.equal(result.extraAttemptsUsed, 1);
  assert.deepEqual(result.replacements, [{ case: 3, source: "search", kills: ["overflow"], moved: [] }]);
  assert.deepEqual(result.search, { attempts: 1, budget: 8, found: 1, unplaced: 0, promoted: 0 });
});

test("search obeys the extra attempt budget, which is another reason than capacity", () => {
  const quality = new AiQuality(request({ extraAttempts: 2 }), fake());
  assert(quality.nextCandidate(cases));
  assert(quality.nextCandidate(cases));
  assert.equal(quality.nextCandidate(cases), null);
  assert.throws(
    () => quality.result(),
    error => /survived/.test(error.message) && error.aiFailureDetails?.search?.stoppedBy === "budget"
  );
});

test("cancellation immediately stops quality execution", async () => {
  const quality = new AiQuality(
    request(),
    fake({
      checkCanceled: () => {
        throw new Error("canceled");
      }
    })
  );
  await assert.rejects(quality.runDifferential(), /canceled/);
  await assert.rejects(quality.findKills(Buffer.from("100"), Buffer.from("200"), 1), /canceled/);
});

test("slow challenges must pass every small case and fail full cases only by resource limits", async () => {
  const slow = {
    id: "quadratic",
    code: "quadratic-source",
    kind: "slow",
    subtasks: [1],
    reason: "quadratic complexity"
  };
  const qualityRequest = request({ challenges: [...request().challenges, slow] });
  const environment = fake();
  const execute = environment.execute;
  environment.execute = async (name, input, parameters) => {
    if (name === "quality-challenge-1" && input.toString() === "4") throw rejected("WA");
    return execute(name, input, parameters);
  };
  await assert.rejects(
    new AiQuality(qualityRequest, environment).runDifferential(),
    /Slow challenge quadratic failed small/
  );
  for (const verdict of ["WA", "RE", "TLE", "MLE"]) {
    const fullEnvironment = fake();
    const fullExecute = fullEnvironment.execute;
    fullEnvironment.execute = async (name, input, parameters) => {
      if (name === "quality-challenge-1" && input.toString() === "100") throw rejected(verdict);
      return fullExecute(name, input, parameters);
    };
    const quality = new AiQuality(qualityRequest, fullEnvironment);
    await quality.runDifferential();
    if (["TLE", "MLE"].includes(verdict))
      assert.deepEqual((await quality.findKills(Buffer.from("100"), Buffer.from("200"), 1)).killed[1], {
        index: 1,
        verdict
      });
    else await assert.rejects(quality.findKills(Buffer.from("100"), Buffer.from("200"), 1), /incorrect on a full case/);
  }
});

test("replacement keeps smallest/largest boundary cases, and a witness case only goes to a candidate rejecting its targets", () => {
  const three = ["a", "b", "c", "d"].map(id => ({
    id,
    code: `${id}-source`,
    kind: "wrong",
    subtasks: [1],
    reason: id
  }));
  const quality = new AiQuality(request({ challenges: three }), fake());
  const kill = index => ({ killed: [{ index, verdict: "WA" }], passed: [] });
  // Review Part III, E02: two boundaries and three witnesses; d survives
  quality.recordCase(0, { killed: [], passed: [0, 1, 2, 3] });
  quality.recordCase(1, { killed: [], passed: [0, 1, 2, 3] });
  for (const index of [2, 3, 4]) quality.recordCase(index, kill(index - 2));
  // The search still runs: there are cases it could replace
  const candidate = quality.nextCandidate(cases);
  assert.deepEqual(candidate, { subtask: 1, seed: 1000000000 });
  // A candidate rejecting only d can't take a witness's place
  assert.equal(quality.placement(cases, candidate, { killed: [{ index: 3, verdict: "WA" }], passed: [0, 1, 2] }), -1);
  // One rejecting d and b takes b's case (the fourth)
  const row = {
    killed: [
      { index: 1, verdict: "RE" },
      { index: 3, verdict: "WA" }
    ],
    passed: [0, 2]
  };
  assert.equal(quality.placement(cases, candidate, row), 3);
  quality.recordReplacement(3, candidate, row);
  const result = quality.result();
  assert.deepEqual(
    result.challengeResults.map(item => [item.id, item.killedBy, item.verdict]),
    [
      ["a", 3, "WA"],
      ["b", 4, "RE"],
      ["c", 5, "WA"],
      ["d", 4, "WA"]
    ]
  );
  assert.deepEqual(result.replacements, [{ case: 4, source: "search", kills: ["b", "d"], moved: ["b"] }]);
  assert.deepEqual(result.search, { attempts: 1, budget: 8, found: 2, unplaced: 1, promoted: 0 });
  // Only boundary cases: no search at all, and the reason is capacity
  const small = new AiQuality(request(), fake());
  assert.equal(small.nextCandidate(cases.slice(0, 2)), null);
  assert.throws(
    () => small.result(),
    error =>
      error.aiFailureDetails?.kind === "challenge_survived" && error.aiFailureDetails.search.stoppedBy === "capacity"
  );
});

test("counterexamples found but never placeable are a capacity reason, not the search budget", () => {
  const two = ["a", "b"].map(id => ({ id, code: `${id}-source`, kind: "wrong", subtasks: [1], reason: id }));
  const quality = new AiQuality(request({ challenges: two, extraAttempts: 1 }), fake());
  const three = cases.slice(0, 3);
  quality.recordCase(0, { killed: [], passed: [0, 1] });
  quality.recordCase(1, { killed: [], passed: [0, 1] });
  quality.recordCase(2, { killed: [{ index: 0, verdict: "WA" }], passed: [1] });
  const candidate = quality.nextCandidate(three);
  assert.equal(quality.placement(three, candidate, { killed: [{ index: 1, verdict: "WA" }], passed: [0] }), -1);
  assert.equal(quality.nextCandidate(three), null);
  assert.throws(
    () => quality.result(),
    error => error.aiFailureDetails?.search?.stoppedBy === "capacity"
  );
});

test("a surviving wrong challenge's small counterexample is promoted, before any search input", async () => {
  // Review Part III, E04: the challenge fails small input 3 only; no final case triggers it
  const environment = fake({
    execute: async (name, input, parameters) => {
      if (name === "quality-small-make") return Buffer.from(String((Number(parameters[1]) % 4) + 1));
      if (name === "quality-challenge-0" && input.toString() === "3") return Buffer.from("wrong");
      return Buffer.from(String(Number(input.toString()) * 2));
    }
  });
  const quality = new AiQuality(request(), environment);
  await quality.runDifferential();
  for (let index = 0; index < cases.length; index++) {
    const input = Buffer.from(String(100 + index));
    const answer = Buffer.from(String((100 + index) * 2));
    quality.recordCase(index, await quality.findKills(input, answer, 1));
  }
  const candidate = quality.nextCandidate(cases);
  assert.equal(candidate.promoted, 0);
  assert.equal(candidate.input.toString(), "3");
  assert.equal(candidate.subtask, 1);
  assert.equal(candidate.seed % 4, 2, "the differential case index it came from");
  const row = await quality.findKills(candidate.input, Buffer.from("6"), 1, true);
  assert.deepEqual(row, { killed: [{ index: 0, verdict: "WA" }], passed: [] });
  const index = quality.placement(cases, candidate, row);
  assert.equal(index, 2);
  quality.recordReplacement(index, candidate, row);
  const result = quality.result();
  assert.deepEqual(result.replacements, [
    { case: 3, source: "small_counterexample", kills: ["off-by-one"], moved: [] }
  ]);
  assert.deepEqual(result.search, { attempts: 0, budget: 8, found: 1, unplaced: 0, promoted: 1 });
  // Tried once: a promoted case is no boundary, whatever its case index
  assert.equal(quality.nextCandidate(cases), null);
});

test("repeated differential inputs are counted once", async () => {
  // Review Part III, E03: the small generator writes the same input every time
  const environment = fake({
    execute: async (name, input) => {
      if (name === "quality-small-make") return Buffer.from("7");
      if (name === "quality-challenge-0" && Number(input.toString()) > 10) return Buffer.from("wrong");
      return Buffer.from(String(Number(input.toString()) * 2));
    }
  });
  const quality = new AiQuality(request(), environment);
  await quality.runDifferential();
  quality.recordCase(0, await quality.findKills(Buffer.from("100"), Buffer.from("200"), 1));
  const result = quality.result();
  assert.equal(result.fuzzPassed, 64);
  assert.equal(result.fuzzDistinct, 1);
});

test("large sample outputs can be verified through a streamed file adapter", async () => {
  const verified = [];
  const quality = new AiQuality(
    request(),
    fake({
      execute: async () => {
        throw new Error("samples must not use bounded Buffer output");
      },
      verifySample: async (name, input, expected, label) => verified.push({ name, input, expected, label })
    })
  );
  await quality.checkSample({ path: "/large-input" }, { path: "/large-output" }, 1);
  assert.deepEqual(
    verified.map(value => value.name),
    ["quality-alt-0", "quality-challenge-0"]
  );
  assert(verified.every(value => value.expected.path === "/large-output"));
});

test("additional case indices stay distinct even when the original plan occupies the search range", () => {
  const quality = new AiQuality(request({ extraAttempts: 2 }), fake());
  const reserved = [...cases, { subtask: 1, seed: 1000000000 }];
  assert.equal(quality.nextCandidate(reserved).seed, 1000000001);
  assert.equal(quality.nextCandidate(reserved).seed, 1000000002);
});

// A differential input outside the brute-force oracle's small domain is an invalid test configuration made by
// small-make.cpp: the oracle's timeout (or memory limit) and an oversized input are reported as such, and no solution
// is judged on that input
const { detailsOf } = require("./aiFailure.ts");
const { DIFFERENTIAL_INPUT_BYTES } = require("./aiQuality.ts");
const sandboxFailure = (kind, message) => {
  const error = new Error(message);
  const { describe } = require("./aiFailure.ts");
  return describe(error, { kind, execution: { status: kind === "time_limit" ? "TimeLimitExceeded" : "MemoryLimitExceeded", timeMs: 5001 } });
};

for (const [kind, label] of [["time_limit", "time"], ["memory_limit", "memory"]])
  test(`the oracle's ${label} limit alone retains oracle attribution for review, and nothing is judged on it`, async () => {
    const ran = [];
    const environment = fake();
    const execute = environment.execute;
    environment.execute = async (name, input, parameters) => {
      ran.push(name);
      // The fourth case index makes an input the exponential oracle can't solve in time
      if (name === "quality-oracle" && input.toString() === "4") throw sandboxFailure(kind, "oracle stopped");
      return execute(name, input, parameters);
    };
    const quality = new AiQuality(request(), environment);
    const error = await quality.runDifferential().then(() => null, failure => failure);
    assert.ok(error, "the differential test stops");
    assert.match(error.message, /oracle stopped/);
    const details = detailsOf(error);
    assert.equal(details.kind, kind);
    assert.equal(details.role, "quality-oracle");
    assert.equal(details.phase, "quality-differential");
    assert.equal(details.subtask, 1);
    assert.equal(details.scenarioIndex, 3);
    assert.equal(details.data.input.toString(), "4");
    // The oracle's measurement stays as evidence
    assert.equal(details.execution.timeMs, 5001);
    // Neither the reference solution nor any other program ran on the input the oracle couldn't solve
    const last = ran.lastIndexOf("quality-oracle");
    assert.deepEqual(ran.slice(last + 1), []);
  });

test("a differential input larger than a small case is refused before the oracle or the validator run", async () => {
  const ran = [];
  const environment = fake();
  const execute = environment.execute;
  let validated = 0;
  environment.validate = async () => {
    validated++;
  };
  environment.execute = async (name, input, parameters) => {
    ran.push(name);
    if (name === "quality-small-make" && parameters[1] === "2") return Buffer.alloc(DIFFERENTIAL_INPUT_BYTES + 1, 0x31);
    return execute(name, input, parameters);
  };
  const quality = new AiQuality(request(), environment);
  const error = await quality.runDifferential().then(() => null, failure => failure);
  assert.match(error.message, new RegExp(`differential input of ${DIFFERENTIAL_INPUT_BYTES + 1} bytes, more than`));
  assert.equal(detailsOf(error).kind, "oracle_domain_exceeded");
  assert.equal(detailsOf(error).role, "quality-small-make");
  assert.deepEqual(ran.slice(ran.lastIndexOf("quality-small-make") + 1), []);
  assert.equal(validated, 2, "only the cases before it were validated");
  // Exactly the limit is still a small case
  const fits = fake();
  const fitsExecute = fits.execute;
  fits.execute = async (name, input, parameters) =>
    name === "quality-small-make" && parameters[1] === "1"
      ? Buffer.alloc(DIFFERENTIAL_INPUT_BYTES, 0x31)
      : fitsExecute(name, input, parameters);
  const outcome = await new AiQuality(request(), fits).runDifferential().then(() => null, failure => failure);
  assert.notEqual(detailsOf(outcome)?.kind, "oracle_domain_exceeded");
});

test("an oracle that crashes or disagrees is still the oracle's failure", async () => {
  const crashing = fake();
  const execute = crashing.execute;
  crashing.execute = async (name, input, parameters) => {
    if (name === "quality-oracle") throw sandboxFailure("runtime_error", "oracle crashed");
    return execute(name, input, parameters);
  };
  const error = await new AiQuality(request(), crashing).runDifferential().then(() => null, failure => failure);
  assert.equal(detailsOf(error).kind, "runtime_error");
  assert.equal(detailsOf(error).role, "quality-oracle");
});

for (const [sample, size] of [[6, 56], [8, 576], [8, 580], [5, 244027], [5, 244031]])
  test(`uploaded baseline sample ${sample} (${size} bytes) is identified before final generation`, async () => {
    const env = fake();
    const old = env.execute;
    env.execute = async (name, input, parameters) => {
      if (name === 'quality-small-make') return old(name, input, parameters);
      const value = BigInt(input.toString().trim()) * 2n;
      return Buffer.from(String(name.startsWith('quality-challenge') ? BigInt.asUintN(32, value) : value));
    };
    const quality = new AiQuality(request(), env);
    const input = Buffer.from('2147483648' + ' '.repeat(size - 10));
    await quality.checkSample(input, Buffer.from('4294967296'), sample, 'author_validation', true);
    assert.equal(quality.baselines.length, 1);
    assert.equal(quality.baselines[0].corpus, 'author_validation');
    assert.equal(quality.baselines[0].sample, sample);
    assert.equal(quality.baselines[0].verdict, 'WA');
    await quality.runDifferential();
    // Baseline evidence is not any exported novel witness.
    assert.throws(() => quality.result(), /surviv|challenge|case/i);
  });

test('candidate baseline qualification never treats compiler or infrastructure failures as target kills', async () => {
  for (const kind of ['compile_error', 'infrastructure_error']) {
    const env = fake({ execute: async name => {
      if (name.startsWith('quality-challenge')) throw sandboxFailure(kind, kind);
      return Buffer.from('2');
    } });
    const quality = new AiQuality(request(), env);
    await assert.rejects(quality.checkSample(Buffer.from('1'), Buffer.from('2'), 1, 'author_validation', true), new RegExp(kind));
    assert.deepEqual(quality.baselines, []);
  }
});

test('cold one, two and four-target shared trials retain each held-out defect family and count fresh reference work', async t => {
  // Deterministic doubles for the reference and four defects. No built binary, clock or result cache is simulated.
  const programs = ['off-by-one','overflow','duplicate-removal','quadratic'];
  const heldOut = [[1,5], [2147483647], [1,1,1,9,11], Array.from({length:101},(_,i)=>101-i)];
  const median = (input, defect) => {
    let values = input.toString().trim().split(/\s+/).map(Number);
    if (defect === 'duplicate-removal') values=[...new Set(values)];
    if (defect === 'quadratic') {
      // Count elementary comparisons reproducibly in place of a machine-dependent timeout.
      let comparisons=0;
      for(let i=1;i<values.length;i++) for(let j=i;j>0;j--) {
        if(++comparisons>250) throw rejected('TLE');
        if(values[j]>=values[j-1]) break;
        [values[j-1],values[j]]=[values[j],values[j-1]];
      }
    } else values.sort((a,b)=>a-b);
    const lo=values[Math.floor((values.length-1)/2)],hi=values[Math.floor(values.length/2)];
    if(defect==='off-by-one') return hi;
    if(defect==='overflow') return Math.floor(((lo+hi)|0)/2);
    return Math.floor((lo+hi)/2);
  };
  const trials = async (count, shared) => {
    const executions = {std:0, oracle:0}, witnesses=[];
    const cohort = async (ids, start, final) => {
      const challenges=ids.map(id=>({id,code:'source '+id,kind:id==='quadratic'?'slow':'wrong',subtasks:[1],reason:id}));
      const q=request({challenges, fuzzCases: Array.from({length:64},(_,i)=>({subtask:1,seed:start+i}))});
      const env=fake({confirmResource:shared,execute:async(name,input,params)=>{
        if(name==='quality-small-make') {
          const seed=Number(params[1]);
          return Buffer.from([seed-1,seed,seed+1].join(' '));
        }
        if(name==='std') executions.std++;
        if(name==='quality-oracle') executions.oracle++;
        const defect=name.startsWith('quality-challenge-') ? ids[Number(name.slice('quality-challenge-'.length))] : null;
        return Buffer.from(String(median(input,defect)));
      }});
      const quality=new AiQuality(q,env);
      await quality.runDifferential();
      if(final) {
        for(let index=0;index<4;index++) {
          const input=Buffer.from(heldOut[index].join(' ')),answer=Buffer.from(String(median(input)));
          await quality.checkCorrect(input,answer,1,'held out '+index);
          quality.recordCase(index,await quality.findKills(input,answer,1));
        }
        witnesses.push(...quality.result().challengeResults.map(row=>[row.id,row.killedBy,row.verdict]));
      }
    };
    const ids=programs.slice(0,count);
    if(shared) await cohort(ids,4096,false);
    else for(const id of ids) await cohort([id],4096,false);
    await cohort(ids,1,true);
    return {executions,witnesses};
  };
  for(const count of [1,2,4]){
    const before=await trials(count,false), after=await trials(count,true);
    assert.deepEqual(after.witnesses,before.witnesses);
    assert.equal(after.witnesses.length,count);
    assert.equal(new Set(after.witnesses.map(([,index])=>index)).size,count);
    assert.deepEqual(before.executions,{std:64*(count+1),oracle:64*(count+1)});
    assert.deepEqual(after.executions,{std:128,oracle:128});
    t.diagnostic(JSON.stringify({targets:count,legacy:before.executions,shared:after.executions,witnesses:after.witnesses}));
  }
});

test('a resource verdict that fails to repeat cannot establish a novel witness',async()=>{
  let times=0;
  const q=request({challenges:[{id:'quadratic',code:'slow',kind:'slow',subtasks:[1],reason:'complexity'}]});
  const quality=new AiQuality(q,fake({confirmResource:true,execute:async()=> {
    if (++times===1) throw rejected('TLE');
    return Buffer.from('4');
  }}));
  await assert.rejects(quality.findKills(Buffer.from('2'),Buffer.from('4'),1),/did not repeat/);
  assert.equal(times,2);
  assert.throws(()=>quality.result(),/survived/);
});

test("independent groups hold no scheduler permit while waiting for siblings or deferred comparisons", async () => {
  const { developmentChecks } = require("./aiBatch.ts");
  const { ExecutionScheduler, AGING_MS } = require("./executionScheduler.ts");
  let clock = 0;
  const scheduler = new ExecutionScheduler(3, 1536, 2, 512, () => clock);
  const finished = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const compare = Promise.withResolvers();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const work = [false, true].map(slow => async () => {
    const release = await scheduler.acquire({ai: true, memory: 512});
    try {
      if (slow) {
        entered.resolve();
        await finished.promise;
      }
    } finally {
      release();
    }
    return () => compare.promise;
  });
  const pending = developmentChecks(work, 2);
  await entered.promise;
  await flush();
  assert.equal(scheduler.status.runningAi, 1);
  const other = await scheduler.acquire({ ai: true, memory: 512 });
  const waiting = scheduler.acquire({ ai: true, memory: 512 });
  clock += AGING_MS + 1;
  const official = await scheduler.acquire({workClass: "live_contest", memory: 512});
  assert.equal(scheduler.status.freeSlots, 0);
  finished.resolve();
  const done = await waiting;
  done();
  other();
  await flush();
  assert.equal(scheduler.status.runningAi, 0);
  assert.equal(scheduler.status.freeSlots, 2);
  compare.resolve();
  await pending;
  official();
  assert.equal(scheduler.status.freeSlots, 3);
});

test("a final differential resource retry waits for the publication link checks", async () => {
  const { duringPreparation, developmentRuns, isolatedRetry } = require("./aiBatch.ts");
  const prepared = Promise.withResolvers();
  const failed = Promise.withResolvers();
  const starts = [];
  const operation = duringPreparation(
    () => prepared.promise,
    () => developmentRuns([
      async () => {
        starts.push(isolatedRetry() ? "retry" : "initial");
        if (!isolatedRetry()) {
          failed.resolve();
          throw Object.assign(new Error("timed out"), { qualityVerdict: "TLE" });
        }
      },
      async () => starts.push("sibling")
    ], 2)
  );
  await failed.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(starts, ["initial", "sibling"]);
  prepared.resolve();
  await operation;
  assert.deepEqual(starts, ["initial", "sibling", "retry"]);
});

test("fixed qualification rows share slots, adaptive rows stop at the first pass, and custom checkers stay serial", async () => {
  for (const customChecker of [false, true]) {
    const log = [],
      peaks = new Map(),
      active = new Map();
    const observe = async role => {
      const n = (active.get(role) || 0) + 1;
      active.set(role, n);
      peaks.set(role, Math.max(peaks.get(role) || 0, n));
      await new Promise(resolve => setImmediate(resolve));
      active.set(role, active.get(role) - 1);
    };
    const q = new AiQuality(
      request(),
      fake({
        developmentSlots: 3,
        disjoint: true,
        developmentCases: 16,
        customChecker,
        validate: () => observe("validator"),
        execute: async (role, input, args) => {
          if (role === "quality-small-make") {
            log.push(+args[1]);
            return Buffer.from(String(args[1]));
          }
          await observe(role);
          return role === "quality-challenge-0" && Number(input) < 17 ? Buffer.from("wrong") : input;
        }
      })
    );
    await q.runDifferential();
    assert.deepEqual(
      log,
      Array.from({ length: 18 }, (_, i) => i)
    );
    for (const role of ["validator", "quality-oracle"]) assert.equal(peaks.get(role), customChecker ? 1 : 3);
    assert.equal(peaks.get("quality-challenge-0"), 1);
  }
});

test("the reserve only draws for a subtask still lacking a pass and never runs a slow challenge", async () => {
  const challenges = request().challenges;
  challenges[0].subtasks = [1, 2];
  challenges.push({ ...challenges[0], id: "slow", kind: "slow" });
  const fuzzCases = Array.from({ length: 256 }, (_, index) => ({ subtask: 1 + (index % 2), seed: 1 + index }));
  const extra = [];
  const quality = new AiQuality(
    request({ challenges, fuzzCases }),
    fake({
      developmentSlots: 4,
      developmentCases: 16,
      disjoint: true,
      separateCandidates: true,
      execute: async (role, input, args) => {
        if (role === "quality-small-make") {
          if (+args[1] > 64) extra.push(args.map(Number));
          return Buffer.from(args[1]);
        }
        if (Number(input) > 64) assert(["quality-oracle", "quality-challenge-0"].includes(role));
        if (role === "quality-challenge-0" && Number(input) % 2 === 0 && Number(input) < 68)
          return Buffer.from("wrong");
        return input;
      }
    })
  );
  await quality.runDifferential();
  assert.deepEqual(extra, [
    [2, 66],
    [2, 68]
  ]);
  assert.equal(quality.rejected.size, 0);
  assert.equal(quality.fuzzPassed, 42);
});

test("seeded search mixes families per open subtask and only searches full size for surviving slow targets", () => {
  const wrong = { ...request().challenges[0], subtasks: [1, 2] };
  const slow = { ...wrong, id: "slow", kind: "slow" };
  const both = [...cases, ...cases.map(c => ({ ...c, subtask: 2 }))];
  const old = new AiQuality(
    request({ challenges: [wrong], extraAttempts: 4 }),
    fake({ seeded: true, disjoint: true, smallFailures: [2] })
  );
  for (let i = 0; i < 4; i++) {
    const draw = old.nextCandidate(both);
    assert.deepEqual(draw, { subtask: (i % 2) + 1, seed: 1000000000 + i });
  }
  const q = new AiQuality(
    request({ challenges: [wrong, slow], extraAttempts: 6, smallGeneratorSearch: 1 }),
    fake({ seeded: true, disjoint: true })
  );
  assert.deepEqual(
    Array.from({ length: 4 }, () => {
      const c = q.nextCandidate(both);
      return [c.subtask, c.generator];
    }),
    [
      [1, "make"],
      [2, "make"],
      [1, "quality-small-make"],
      [2, "quality-small-make"]
    ]
  );
  q.recordCase(0, { killed: [{ index: 0, verdict: "WA" }], passed: [1] });
  assert.equal(q.nextCandidate(both).generator, "make");
  assert.equal(q.nextCandidate(both).generator, "make");
  assert.equal(q.nextCandidate(both), null);
  assert.throws(
    () => q.result(),
    e => e.aiFailureDetails.search.attempts === 6
  );
  const known = new AiQuality(
    request({ challenges: [wrong], smallGeneratorSearch: 1 }),
    fake({ seeded: true, disjoint: true, smallFailures: [2] })
  );
  const next = known.nextCandidate(both);
  assert.equal(next.subtask, 2);
  assert.equal(next.generator, "quality-small-make");
  assert.equal(next.input, undefined);
});

test("parallel differential failures resolve by input, then by check, exactly as with one slot", async () => {
  for (const later of [
    "quality-small-make",
    "validator",
    "quality-oracle",
    "oracle comparison",
    "std",
    "alternative"
  ]) {
    const run = async slots => {
      const seen = [];
      const q = new AiQuality(
        request(),
        fake({
          disjoint: true,
          developmentCases: 16,
          developmentSlots: slots,
          execute: async (role, input, args) => {
            if (role === "quality-small-make") {
              if (args[1] === "1" && later === role) throw Error("later draw");
              return Buffer.from(args[1]);
            }
            if (role === later && input.toString() === "1") throw Error("later run");
            if (role === "quality-alt-0" && later === "alternative") throw Error("later alternative");
            return input;
          },
          validate: async input => {
            seen.push(Number(input));
            if (Number(input) === 1 && later === "validator") throw Error("later validation");
          },
          compare: async (input, _actual, _expected, _label, role) => {
            if (Number(input) === 1 && later === "oracle comparison") throw Error("later comparison");
            if (Number(input) === 0 && role === "std") throw Error("first comparison");
          }
        })
      );
      const error = await q.runDifferential().catch(e => e);
      if (slots > 1 && later !== "quality-small-make") assert.deepEqual(seen, [0, 1]);
      return [error.message, detailsOf(error).role, detailsOf(error).scenarioIndex];
    };
    const sequential = await run(1);
    assert.deepEqual(sequential, ["first comparison", "std", 0]);
    assert.deepEqual(await run(2), sequential);
  }
});

test("a surviving target gets enough independent draws, stopping on the first successful wave", () => {
  const { searchBudget, caseCoordinates } = require("@libreoj/judge-protocol");
  const [wrong] = request().challenges;
  const slow = { ...wrong, kind: "slow", id: "slow", code: "slow-source" };
  const challenges = [wrong, slow];
  const policy = request({
    challenges,
    smallGeneratorSearch: 1,
    searchBatches: 1,
    extraAttempts: searchBudget(challenges)
  });
  validateQuality(policy, cases, "std");
  assert.throws(() => validateQuality({ ...policy, extraAttempts: 16 }, cases, "std"), /search/);
  for (const known of [true, false]) {
    const q = new AiQuality(policy, fake({ seeded: true, disjoint: true, smallFailures: [Number(known)] }));
    const draws = [];
    for (;;) {
      const group = q.nextBatch(cases, 4);
      if (!group.length) break;
      assert(group.length <= 4);
      draws.push(...group);
    }
    const small = draws.filter(d => d.generator === "quality-small-make");
    assert.equal(small.length, 227);
    assert(0.97 ** small.length < 0.001);
    assert(small.every(d => d.target === 0));
    assert.equal(draws.filter(d => d.target === 1).length, 227);
    const invalid = {
      killed: [
        { index: 0, verdict: "WA" },
        { index: 1, verdict: "TLE" }
      ],
      passed: []
    };
    assert.equal(q.placement(cases, small[0], invalid), -1);
    assert.equal(draws[0].generator, known ? "quality-small-make" : "make");
    const coords = [...caseCoordinates({ cases, quality: policy })].filter(d => d.purpose === "search");
    assert.equal(coords.length, policy.extraAttempts);
    assert.deepEqual(
      draws.map(d => d.seed),
      coords.map(d => d.seed)
    );
    assert.equal(new Set(coords.map(c => c.seed)).size, coords.length);
    assert.throws(
      () => q.result(),
      e => e.aiFailureDetails.search.attempts === policy.extraAttempts
    );
  }
  const q = new AiQuality(policy, fake({ seeded: true, disjoint: true }));
  q.recordCase(0, {
    killed: [
      { index: 0, verdict: "WA" },
      { index: 1, verdict: "TLE" }
    ],
    passed: []
  });
  assert.deepEqual(q.nextBatch(cases, 4), []);
  assert.equal(q.result().extraAttemptsUsed, 0);
});

test("full and small search probes rotate independently through the applicable subtasks", async () => {
  const { caseCoordinates, searchBudget } = require("@libreoj/judge-protocol");
  const two = [...cases, ...cases.map(c => ({ ...c, subtask: 2 }))];
  const challenges = [{ ...request().challenges[0], subtasks: [1, 2] }];
  const policy = request({
    challenges,
    searchBatches: 1,
    smallGeneratorSearch: 1,
    extraAttempts: searchBudget(challenges)
  });
  for (const hint of [0, 1]) {
    const smallFailures = [hint];
    const q = new AiQuality(policy, fake({ seeded: true, disjoint: true, smallFailures }));
    const assigned = [...caseCoordinates({ cases: two, quality: policy, verification: { smallFailures } })]
      .filter(c => c.purpose === "search")
      .map(c => [c.seed, c.subtask]);
    const draws = [];
    for (let c; (c = q.nextCandidate(two));) draws.push(c);
    assert.deepEqual(
      draws.map(d => [d.seed, d.subtask]).sort(([a], [b]) => a - b),
      assigned
    );
    const full = draws.filter(d => d.generator === "make");
    const small = draws.filter(d => d.generator === "quality-small-make");
    assert.equal(full.length, 16);
    assert.equal(small.length, 227);
    for (const lane of [full, small]) assert(lane.every((draw, i) => !i || draw.subtask !== lane[i - 1].subtask));
    const witness = draws.find(d => d.generator === "make" && d.subtask === 2);
    const row = await q.findKills(Buffer.from("20"), Buffer.from("40"), 2, true, witness.target);
    assert.equal(q.placement(two, witness, row), 7);
  }
});

for (const later of ["quality-alt-0", "validator", "std", "standard comparison", "previous alternative"]) {
  test("search compares the earlier answer before a later failure in " + later, async () => {
    const first = later === "previous alternative" ? "quality-alt-1" : "quality-alt-0";
    const q = new AiQuality(
      request({ alternatives: [{ id: "one" }, { id: "two" }] }),
      fake({
        validate: async input => {
          if (later === "validator" && Number(input) === 2) throw Error("later validation");
        },
        execute: async (role, input) => {
          if (Number(input) === 2 && role === (later === "previous alternative" ? "quality-alt-0" : later))
            throw Error("later crash");
          return Number(input) === 1 && role === first ? Buffer.from("wrong") : input;
        },
        compare: async (input, actual, expected, _label, role) => {
          if (Number(input) === 2 && role === "std" && later === "standard comparison") throw Error("later comparison");
          if (!actual.equals(expected)) throw rejected("WA");
        }
      })
    );
    const draws = [1, 2].map(seed => ({
      input: Buffer.from(String(seed)),
      candidate: { subtask: 1, seed, target: 0 },
      details: { subject: "search", scenarioIndex: seed }
    }));
    const error = await q.searchRows(draws, 2).catch(e => e);
    assert.deepEqual([error.message, detailsOf(error)?.role, detailsOf(error)?.scenarioIndex], ["WA", first, 1]);
  });
}
