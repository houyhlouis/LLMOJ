const assert = require("node:assert/strict");
const path = require("node:path");
const { before, test } = require("node:test");
const { replay } = require("./offline.cjs");

let report, workflows, sensitivity, comparisons;
before(async () => {
  report = await replay(path.resolve(__dirname, "../../.."));
  ({ workflows, sensitivity, comparisons } = report);
});

test("offline dispatch accounts for all prompt bytes, admissions, validation and qualification requests", () => {
  const expected = {
    existing: [10, 24485, 8, 2, 70],
    import: [15, 69280, 8, 2, 95],
    tutorial: [14, 67369, 8, 2, 95],
    shortlist: [14, 50817, 8, 2, 95],
    checker: [16, 72183, 9, 2, 101],
    four: [18, 78335, 11, 4, 121],
    metadata: [4, 32832, 0, 0, 20]
  };
  for (const [name, row] of Object.entries(expected)) {
    const value = workflows[name];
    assert.deepEqual(
      [value.generations, value.promptBytes, value.compileAdmissions, value.preflights, value.checkpointCallbacks],
      row,
      name
    );
    assert.equal(
      value.calls.reduce((n, call) => n + call.systemBytes + call.promptBytes, 0),
      value.promptBytes
    );
    assert.equal(value.compiles.length, value.compileAdmissions);
    assert.equal(value.judgeCalls.at(-1), name === "metadata" ? undefined : "generate");
    assert.equal(value.sampleValidations, Number(["tutorial", "shortlist"].includes(name)));
    assert.ok(value.stateBytes > value.promptBytes);
  }
  assert.ok(workflows.four.compiles.includes("checker"));
  assert.ok(workflows.tutorial.compiles.includes("std"));
  assert.ok(!workflows.tutorial.calls.some(item => item.role === "testdata.std"));
  assert.deepEqual(
    workflows.existing.calls.map(item => item.systemBytes + item.promptBytes),
    [3755, 2862, 4847, 2037, 1264, 2689, 1511, 1313, 2132, 2075]
  );
  // Real duration fields grow in decimal width on a slower host.
  assert.ok(workflows.existing.stateBytes > 650000);
  assert.ok(workflows.import.stateBytes > 1000000);
  assert.ok(workflows.four.stateBytes > 1700000);
  assert.equal(report.scope.measuredCompilerTimeMs, null);
  assert.equal(report.scope.billedTokens, null);
});

test("incident retries preserve targets, replace only public baselines and reach fresh final dispatch", () => {
  const groups = {
    plan: [10, 20, 1, 0],
    fourth: [13, 20, 4, 0],
    grouped: [12, 35, 3, 0],
    baseline: [16, 20, 3, 1],
    mixed: [15, 20, 3, 1]
  };
  for (const [name, expected] of Object.entries(groups)) {
    const result = report.recovery[name];
    assert.deepEqual([result.generations, result.finalCases, result.finalTargets, result.replacements], expected, name);
    assert.equal(result.judgeCalls.at(-1), "generate");
    const count = role => result.calls.filter(call => call.role === "testdata." + role).length;
    assert.equal(count("plan-repair"), Number(name === "plan"));
    assert.equal(count("challenge-repair"), Number(name === "grouped" || name === "fourth"));
    assert.equal(count("make"), 1 + result.replacements);
    assert.equal(count("challenge"), result.finalTargets + (name === "mixed" ? 2 : name === "baseline" ? 3 : 0));
  }
});

test("sensitivity, no-match searches and non-exact difficulty record separate prompt and calibration bytes", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(sensitivity).map(([name, value]) => [name, value.promptBytes])), {
    10: 24485,
    300: 24486,
    long: 65445,
    bilingual: 26205,
    interaction: 15584,
    unprojected: 38873
  });
  assert.equal(sensitivity.interaction.generations, 5);
  assert.equal(sensitivity.long.userBytes - sensitivity["10"].userBytes, 40960);
  assert.equal(report.qualitySchemaBytes, 1032);
  assert.deepEqual(report.metadata.full, {
    searches: 8,
    reviewBytes: [4887, 7095, 9303],
    difficultyBytes: 23004,
    anchorCount: 280,
    calibrationBytes: 20811
  });
  assert.deepEqual(report.metadata.shortlist, {
    searches: 8,
    reviewBytes: [4887, 7095, 9303],
    difficultyBytes: 6408,
    anchorCount: 34,
    calibrationBytes: 4215
  });
});

test("actual all-pass differential loops count comparison callbacks and preserve disjoint shared cohorts", () => {
  assert.deepEqual(
    comparisons.map(row => [row.targets, row.shared, row.rows, row.comparisons]),
    [
      [1, false, 128, 512],
      [1, true, 128, 512],
      [2, false, 192, 832],
      [2, true, 128, 640],
      [4, false, 320, 1472],
      [4, true, 128, 896]
    ]
  );
  assert.equal(comparisons[2].logicalBuildRequests, 30);
  assert.equal(comparisons[2].outerOperations, 11);
  assert.deepEqual(comparisons[2].boundaries, { planned: 7, alsoInFinalCases: 7 });
  assert.ok(comparisons.every(row => row.commonDifferentialIndices === (row.shared ? 0 : 64)));
});

test("the offline kit counts durable reads and completed storage legs on each delivery",async()=>{
  const {waiting,storage}=await require("./offline.cjs").transfers(path.resolve(__dirname,"../../.."));
  assert.deepEqual(waiting.map(row=>[row.reads,row.time]),[[30,29000],[7,28700],[7,30000]]);
  assert.deepEqual(storage.map(row=>[row.mode,row.updated,row.upload.requests,row.download.requests,row.copy.requests,row.readback.requests]),[
    ["local",false,10,0,0,10],["local",true,10,0,0,10],
    ["remote",false,21,11,0,10],["remote",true,12,2,1,10],
    ["failover",false,31,12,0,10],["failover",true,14,3,1,10]
  ]);
  assert.ok(storage.every(row=>row.readback.bytes===1048577+9*32));
});
