import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compare, distribution, clusteredInterval } from "./compare.mjs";
import { reconcile } from "./reconcile.mjs";

const result = (arm, problem, repetition = 1, extra = {}) => ({
  version: 1,
  arm,
  commit: "a".repeat(40),
  tree: "b".repeat(40),
  source: (arm === "current" ? "c" : "d").repeat(64),
  backend: "e".repeat(64),
  judge: "f".repeat(64),
  native: "1".repeat(64),
  libraries: "2".repeat(64),
  javascript: "3".repeat(64),
  buildRecord: "4".repeat(64),
  modified: false,
  node: "v24.21.0",
  arch: "x64",
  settings: { LLMOJ_AI_DISPATCH_IDENTITY: "1", LLMOJ_AI_SHARED_QUALIFICATION: "0" },
  timingPreset: "realistic",
  timeScale: 1,
  timing: { timingPreset: "realistic", timeScale: 1, tokensPerSecond: 90 },
  slots: 2,
  memoryMiB: 1024,
  aiSlots: 1,
  sandboxImage: "rootfs-image",
  model: "fixture-v1",
  maxTokens: 16384,
  draftPolicy: "private-unsubmittable-v1",
  problem,
  difficulty: "ordinary",
  type: "Traditional",
  track: "T4",
  count: 10,
  timeoutMs: 120000,
  limits: { requestMs: 30000, gradingMs: 120000, workflowMs: 120000 },
  failureSchedule: { provider: [], interrupt: null, background: false },
  fixtureDigest: problem,
  provider: "scripted",
  execution: "local",
  repetition,
  cache: "cold",
  adapter: "chat",
  verified: true,
  completed: true,
  interventions: 0,
  activations: 1,
  elapsedMs: arm === "B0" ? 100 : 50,
  freshBuilds: arm === "B0" ? 10 : 6,
  generations: arm === "B0" ? 10 : 5,
  cost: 0.002,
  tokens: 130,
  quality: {
    referenceRun: { verdict: "Accepted" },
    programs: [
      { family: "endpoint", kind: "wrong", critical: true, rejected: true, sampleFailure: false, witness: 1 },
      { family: "alternative", kind: "correct", rejected: false }
    ],
    illegalCases: 0,
    falseRejections: 0
  },
  ...extra
});

test("failed jobs stay in the denominator, unreported spend never becomes free", () => {
  const rows = ["B0", "B1"].flatMap(arm => [result(arm, "a"), result(arm, "b")]);
  const report = compare(rows, "B0", "B1");
  assert.equal(report.gates.measured.officialData.meets, true);
  assert.equal(report.gates.measured.freshBuilds.meets, true);
  assert.deepEqual(report.statistics.elapsedMs.medianDelta95, [-50, -50]);
  assert.equal(report.after.heldOut.families.endpoint.incremental, 2);
  assert.equal(report.principalSample, false);
  Object.assign(rows[2], {
    failure: "TIMEOUT",
    verified: false,
    quality: null,
    elapsedMs: 200,
    cost: null,
    tokens: null
  });
  const failure = compare(rows, "B0", "B1");
  assert.equal(failure.after.failed, 1);
  assert.equal(failure.after.automatic, 0.5);
  assert.equal(failure.after.costPerVerified, null);
  assert.ok(
    failure.gates.unknown.verifiedCost && failure.gates.unknown.tokens && failure.gates.unknown.criticalDefects
  );
  assert.equal(failure.statistics.elapsedMs.candidate.worst, 200);
  assert.equal(failure.statistics.completion.candidate.median, 0.5);
});

test("counts, workload, cache, fault and repetition must match before computing paired gates", () => {
  const a = result("B0", "a");
  for (const changed of [
    { count: 20 },
    { track: "T8" },
    { cache: "warm" },
    { fault: "429" },
    { timingPreset: "fast" },
    { timeScale: 3 },
    { timing: { firstTokenMs: 1234 } },
    { timeoutMs: 200000 },
    { deadlineMs: 6000 },
    { limits: { requestMs: 1000, gradingMs: 120000, workflowMs: 120000 } },
    { failureSchedule: { provider: ["poll-429"], interrupt: null, background: true } },
    { slots: 3 },
    { aiSlots: 2 },
    { memoryMiB: 2048 },
    { maxTokens: 32768 },
    { budget: { tokens: 1000, requests: 2 } },
    { fixtureDigest: "other" },
    { draftPolicy: "different" },
    { repetition: 2 }
  ]) {
    const report = compare([a, result("current", "a", 1, changed)]);
    assert.equal(report.paired, 0);
    assert.equal(report.unmatched, 2);
    assert.deepEqual(report.gates.measured, {});
  }
  assert.throws(() => compare([a, a, result("current", "a")]), /Duplicate/);
});

test("nearest rank tails, medians and whole-problem bootstrap clusters", () => {
  assert.deepEqual(distribution([null, ...Array.from({ length: 20 }, (_, i) => i + 1)]), {
    n: 20,
    unknown: 1,
    median: 10.5,
    p90: 18,
    p95: 19,
    worst: 20
  });
  const repeated = Array.from({ length: 100 }, () => ({ problem: "one", delta: -20 }));
  assert.equal(clusteredInterval(repeated), null);
  assert.deepEqual(clusteredInterval([...repeated, { problem: "two", delta: 10 }]), [-20, 10]);
});

for (const execution of ["local", "judges"])
  test(execution + " counts physical attempts, retry polls, bytes and named dependencies", () => {
    const row = result("current", "ledger", 1, {
      execution,
      providerLog: [{ operation: "generate" }, { operation: "poll", status: 429 }, { operation: "poll", status: 200 }],
      usageRows: { posts: 1, polls: 2, searches: 0 },
      observedCheckpoints: { count: 2, stateBytes: 140 },
      storage: {
        uploads: 2,
        uploadBytes: 5,
        downloads: 0,
        downloadBytes: 0,
        copies: 0,
        copyBytes: 0,
        readbacks: 2,
        readbackBytes: 5
      },
      judgeOperations: [{ attemptId: "run", operationKey: "key", attempts: [{ id: "attempt" }] }],
      measurements: {
        complete: true,
        counters: {
          post: 1,
          searchCall: 0,
          copy: 0,
          copyBytes: 0,
          download: 0,
          downloadBytes: 0,
          poll: 2,
          pollRetries: 1,
          upload: 2,
          uploadBytes: 5,
          readback: 2,
          readbackBytes: 5,
          checkpoint: 2,
          stateBytes: 140
        },
        accounting: { complete: true, input: 100, output: 30, cost: 0.002 },
        operations: [{ attemptId: "run", logicalId: "key" }],
        criticalPathMs: 49,
        slowest: { kind: "judge" },
        criticalPath: [{ kind: "generation" }, { kind: "judge" }]
      }
    });
    const good = reconcile(row);
    assert.equal(good.complete, true);
    assert.deepEqual(good.measured.path, ["generation", "judge"]);
    row.storage.uploadBytes++;
    row.judgeOperations[0].operationKey = "other";
    const partial = reconcile(row);
    assert.equal(partial.complete, false);
    assert.equal(partial.unknown.uploadBytes.difference, -1);
    assert.equal(partial.unknown.attemptIdentity.unmatched, 1);
    row.measurements = null;
    assert.ok(reconcile(row).unknown.criticalPath);
  });

function capacityFor(row) {
  const { execution, slots, memoryMiB, aiSlots, sandboxImage, timingPreset, timeScale, timing } = row;
  const identity = Object.fromEntries(
    [
      "arm",
      "commit",
      "tree",
      "modified",
      "source",
      "backend",
      "judge",
      "native",
      "libraries",
      "javascript",
      "buildRecord",
      "arch",
      "node",
      "settings",
      "draftPolicy",
      "provider",
      "adapter",
      "model",
      "maxTokens"
    ].map(name => [name, row[name]])
  );
  return {
    version: 1,
    identity,
    worker: { execution, slots, memoryMiB, aiSlots, sandboxImage, judgeProgram: row.judge },
    workload: { timingPreset, timeScale, rate: 20, seconds: 8, contest: false },
    ai: { timing },
    comparison: { timingPreset, timeScale, withinTarget: true, target: 1.05, submitP95Ratio: 1.05, unknown: [] }
  };
}

test("a new miss cannot hide in a mean, incomplete capacity cannot pass", () => {
  const rows = [result("B0", "a"), result("current", "a")];
  rows[1].quality.programs[0].rejected = false;
  const capacity = capacityFor(rows[1]);
  const report = compare(rows, "B0", "current", capacity);
  assert.equal(report.gates.measured.submissionP95Regression.meets, true);
  assert.equal(report.gates.measured.criticalDefects.meets, false);
  assert.equal(report.missedCritical[0].family, "endpoint");
  assert.equal(report.pairedDeltas[0].deltas.elapsedMs, -50);
  assert.ok(
    compare(rows, "B0", "current", {
      ...capacity,
      comparison: { ...capacity.comparison, withinTarget: null, submitP95Ratio: 1 }
    }).gates.unknown.submissionP95Regression
  );
});

test("fast failures on either arm cannot improve any latency gate or erase their spend", () => {
  for (const [track, name] of [
    ["T2", "tested"],
    ["T4", "officialData"],
    ["T8", "completeAuthoring"]
  ]) {
    for (const failedArm of ["B0", "current"]) {
      const rows = ["B0", "current"].flatMap(arm =>
        [1, 2].map(index => result(arm, "a", index, { track, testedMs: arm === "B0" ? 80 : 20 }))
      );
      const broken = rows.find(row => row.arm === failedArm);
      Object.assign(broken, {
        elapsedMs: 1,
        testedMs: 1,
        completed: false,
        verified: false,
        failure: "TIMEOUT",
        cost: 5
      });
      const report = compare(rows);
      assert.equal(report.paired, 2);
      assert.equal(report.gates.unknown.latency.reason, "failed or unverified paired attempt");
      assert.equal(report.gates.unknown[name].reason, "failed or unverified paired attempt");
      const arm = failedArm === "B0" ? report.before : report.after;
      assert.equal(arm.costPerVerified, 5.002);
      assert.equal(arm.failed, 1);
      assert.equal(arm.automatic, 0.5);
    }
  }
  const oldRows = ["B0", "current"].map(arm => result(arm, "old", 1, { timeoutMs: undefined }));
  assert.match(compare(oldRows).gates.unknown.latency.reason, /deadline/);
});

test("a complete trace proves no occurrences, but missing evidence and quantities are unknown", () => {
  const row = result("current", "a", 1, {
    measurements: { complete: true, counters: { job: 1 } },
    providerLog: [],
    usageRows: { posts: 0, polls: 0, searches: 0 },
    storage: { uploads: 0, uploadBytes: 0, downloads: 0, downloadBytes: 0, copies: 0, copyBytes: 0 }
  });
  const report = reconcile(row);
  for (const key of [
    "posts",
    "polls",
    "searches",
    "uploads",
    "uploadBytes",
    "downloads",
    "downloadBytes",
    "copies",
    "copyBytes"
  ])
    assert.equal(report.measured[key], 0, key);
  row.measurements.counters.upload = 1;
  row.measurements.counters.copyBytes = null;
  assert.equal(reconcile(row).unknown.uploadBytes.values.traced, null);
  assert.equal(reconcile(row).unknown.copyBytes.values.traced, null);
  row.measurements.complete = false;
  assert.equal(reconcile(row).unknown.polls.values.spans, null);
  assert.equal(reconcile(row).unknown.uploadBytes.values.traced, null);
  row.measurements = null;
  assert.equal(reconcile(row).unknown.searches.values.spans, null);
});

test("mixed builds and feature settings within one arm prevent all pooling before grouping repetitions", () => {
  const rows = ["B0", "current"].flatMap(arm => Array.from({ length: 5 }, (_, i) => result(arm, "a", i + 1)));
  rows.at(-1).settings = { LLMOJ_AI_SHARED_QUALIFICATION: "0", LLMOJ_AI_DISPATCH_IDENTITY: "1" };
  assert.equal(compare(rows).principalSample, true);
  assert.equal(compare(rows.slice(0, -1)).principalSample, false);
  assert.equal(compare(rows.filter(r => r.repetition < 5)).principalSample, false);
  for (const [index, changed, reason] of [
    [1, { source: "d".repeat(63) + "b" }, /mixed build/],
    [9, { judge: "9".repeat(64) }, /mixed build/],
    [7, { backend: "8".repeat(64) }, /mixed build/],
    [6, { settings: { LLMOJ_AI_SHARED_QUALIFICATION: "1" } }, /mixed settings/],
    [5, { draftPolicy: "different" }, /mixed draft/],
    [6, { settings: null }, /missing settings/],
    [7, { timeScale: 20 }, /mixed timing/],
    [8, { source: undefined }, /missing or invalid build/]
  ]) {
    const sample = structuredClone(rows);
    Object.assign(sample[index], changed);
    const report = compare(sample);
    assert.equal(report.principalSample, false);
    assert.equal(report.paired, 0);
    assert.equal(report.statistics, null);
    assert.deepEqual(report.gates.measured, {});
    assert.match(report.gates.unknown.comparison.reason, reason);
  }
  const mixed = rows.map((row, i) =>
    row.arm === "current"
      ? {
          ...row,
          source: String(i).repeat(64),
          settings: { LL: i % 2 }
        }
      : row
  );
  assert.deepEqual(
    compare(mixed).pooling.issues.map(i => i.reason),
    ["mixed build identities", "mixed settings"]
  );
});

test("separate lease identities reconcile retries even when the same task was delivered twice", () => {
  const row = result("current", "a", 1, {
    judgeOperations: [
      {
        attemptId: "winner",
        operationKey: "operation",
        attempts: [
          { leaseId: "first", outcome: "Expired" },
          { leaseId: "second", outcome: "Finished" }
        ]
      }
    ],
    measurements: {
      complete: true,
      counters: { job: 1 },
      operations: [
        { logicalId: "operation", attemptId: "winner", leaseId: "second" },
        { logicalId: "operation", attemptId: "loser", leaseId: "first", kind: "judgeReport" }
      ]
    }
  });
  const report = reconcile(row);
  assert.equal(report.measured.judgeAttempts, 2);
  assert.equal(report.measured.attemptIdentity, 2);
  row.reconciliation = report;
  row.measurements.counters.uploadBytes = 300;
  row.measurements.counters.cpuMs = 15;
  row.storage = { uploadBytes: 100 };
  const baseline = result("B0", "a", 1, {
    storage: { uploadBytes: 500 },
    measurements: { complete: true, counters: { cpuMs: 40 } }
  });
  assert.equal(compare([baseline, row]).statistics.uploadedBytes.candidate.median, 300);
  row.measurements.operations.pop();
  row.reconciliation = reconcile(row);
  const partial = compare([baseline, row]);
  assert.ok(partial.gates.unknown.freshBuilds);
  for (const field of ["freshBuilds", "cpuMs", "uploadedBytes"])
    assert.equal(partial.statistics[field].candidate.median, null);
  row.measurements.complete = false;
  assert.equal(reconcile(row).unknown.attemptIdentity.unmatched, 1);
});

test("the CLI keeps every unmatched capacity field separate from the candidate gate", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compare-capacity-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = name => path.join(directory, name + ".json");
  const save = (name, data) => fs.writeFileSync(file(name), JSON.stringify(data), { mode: 0o600 });
  const baseline = result("B0", "ledger");
  const candidate = result("current", "ledger");
  save("baseline", baseline);
  save("candidate", candidate);
  const read = capacity => {
    save("capacity", capacity);
    const fd = fs.openSync(file("comparison"), "w", 0o600);
    let child;
    try {
      child = spawnSync(
        process.execPath,
        [
          path.join(import.meta.dirname, "compare.mjs"),
          "--capacity",
          file("capacity"),
          file("baseline"),
          file("candidate")
        ],
        { stdio: ["ignore", fd, fd], env: { PATH: process.env.PATH } }
      );
    } finally {
      fs.closeSync(fd);
    }
    assert.ifError(child.error);
    const raw = fs.readFileSync(file("comparison"), "utf8");
    assert.equal(child.status, 0, raw);
    assert.ok(!raw.includes("private-marker"));
    return JSON.parse(raw);
  };
  const exact = capacityFor(candidate);
  const matching = read(exact);
  assert.equal(matching.capacity.compatible, true);
  assert.equal(matching.gates.measured.submissionP95Regression.meets, true);
  assert.equal(matching.after.submissionRegression, 0.05);
  const differences = [
    ["identity", "arm", "B0"],
    ["identity", "commit", "5".repeat(40)],
    ["identity", "tree", "6".repeat(40)],
    ["identity", "modified", true],
    ...["source", "backend", "judge", "native", "libraries", "javascript", "buildRecord"].map(key => [
      "identity",
      key,
      "9".repeat(64)
    ]),
    ["identity", "arch", "arm64"],
    ["identity", "node", "v23.0.0"],
    ["identity", "settings", { ...candidate.settings, LLMOJ_AI_SHARED_QUALIFICATION: "1", password: "private-marker" }],
    ["identity", "draftPolicy", "other"],
    ["identity", "provider", "live"],
    ["identity", "adapter", "anthropic"],
    ["identity", "model", "another-model"],
    ["identity", "maxTokens", 2048],
    ["worker", "slots", 8],
    ["worker", "aiSlots", 2],
    ["worker", "memoryMiB", 2048],
    ["worker", "sandboxImage", "other"],
    ["worker", "judgeProgram", "9".repeat(64)],
    ["worker", "execution", "judges"],
    ["workload", "timingPreset", "fast"],
    ["workload", "timeScale", 2],
    ["comparison", "timingPreset", "fast"],
    ["comparison", "timeScale", 2],
    ["ai", "timing", { ...candidate.timing, tokensPerSecond: 10000 }]
  ];
  for (const [section, field, value] of differences) {
    const sample = structuredClone(exact);
    sample[section][field] = value;
    const report = read(sample);
    const message = section + "." + field;
    assert.equal(report.capacity.compatible, false, message);
    assert.ok(report.capacity.mismatchedFields.includes(field), message);
    assert.equal(report.capacity.comparison.submitP95Ratio, 1.05, message);
    assert.equal(report.capacity.comparison.withinTarget, true, message);
    assert.equal(report.after.submissionRegression, undefined, message);
    assert.equal(report.gates.measured.submissionP95Regression, undefined, message);
    assert.ok(report.gates.unknown.submissionP95Regression.reason.includes(field), message);
  }
  const standalone = read({ ...exact, identity: null });
  assert.ok(standalone.capacity.mismatchedFields.includes("identity"));
  assert.equal(standalone.capacity.worker.judgeProgram, candidate.judge);
  assert.equal(standalone.capacity.workload.rate, 20);
  assert.ok(standalone.gates.unknown.submissionP95Regression);
});

test("a matching first row cannot qualify other candidate workloads", () => {
  const rows = ["B0", "current"].flatMap(arm => [result(arm, "a"), result(arm, "b", 1, { slots: 8 })]);
  const report = compare(rows, "B0", "current", capacityFor(rows[2]));
  assert.equal(report.paired, 2);
  assert.deepEqual(report.capacity.mismatchedFields, ["slots"]);
  assert.deepEqual(report.gates.unknown.submissionP95Regression.mismatchedFields, ["slots"]);
  const incomplete = compare(rows, "B0", "current", { version: 1, worker: null, workload: null, comparison: null });
  assert.ok(incomplete.gates.unknown.submissionP95Regression);
  rows[3].settings = { ...rows[3].settings, LLMOJ_AI_SHARED_QUALIFICATION: "1" };
  const mixed = compare(rows, "B0", "current", capacityFor(rows[2]));
  assert.equal(mixed.pooling.allowed, false);
  assert.deepEqual(mixed.gates.unknown.submissionP95Regression.mismatchedFields, ["settings", "slots"]);
});
