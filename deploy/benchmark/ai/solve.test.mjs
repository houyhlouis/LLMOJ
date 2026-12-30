import assert from "node:assert/strict";
import { test } from "node:test";
import { trial, summarize, providerTime } from "./solve.mjs";
import { problem } from "./fixtures/index.mjs";

test("T2 overlaps the initial pair in either completion order and adds subsequent turns", () => {
  assert.equal(providerTime("agent", [8, 20]), 20);
  assert.equal(providerTime("agent", [20, 8, 7, 3]), 30);
  assert.equal(providerTime("agent", [8]), 8);
  assert.equal(providerTime("legacy", [8, 20, 7, 3]), 38);
  assert.equal(providerTime("graph", [8, 20, 7, 3]), 28);
});

test("T2 projects separate author schedules over identical samples and comparisons", async () => {
  const p = problem("ledger");
  const rows = [];
  for (const scenario of ["clean", "defect"]) {
    for (const arm of ["legacy", "graph", "agent"]) {
      const judge = {
        strict: true,
        prepare(calls) {
          calls.transform = (name, out, input) => {
            if (name === "quality-small-make") return out;
            if (name === "validator") return "";
            if (input === p.samples[0].inputData) return p.samples[0].outputData;
            return scenario === "defect" && name === "std" ? "0\n" : out;
          };
        },
        correct: source => source === p.programs.std
      };
      const row = await trial({ arm, p, profile: "realistic", scenario, repetition: 1, judge });
      assert.equal(row.verdict, scenario === "clean" ? "passed" : "review", JSON.stringify(row));
      assert.equal(row.accepted, scenario === "clean");
      assert.equal(row.generations, arm === "agent" ? 2 : 4);
      assert(row.input > 0 && row.output > 0 && row.cost > 0 && row.providerMs > 0);
      assert(!JSON.stringify(row).includes("include"));
      rows.push(row);
    }
  }
  const result = summarize(rows);
  assert.equal(result.matched, true);
  assert.equal(result.byArm.agent.detected, 1);
  assert.equal(result.byArm.legacy.verified, 1);
  assert.equal(result.byArm.graph.tokensTotal, result.byArm.legacy.tokensTotal);
  assert(result.byArm.graph.providerMs.median < result.byArm.legacy.providerMs.median);
  assert.equal(result.controls.graph.gates.correct, true);
  assert.equal(summarize(rows.slice(1)).matched, false);
  const changed = structuredClone(rows);
  changed[0].operations.pop();
  assert.equal(summarize(changed).matched, false);
  changed[0] = structuredClone(rows[0]);
  changed[0].executionDigest = rows[3].executionDigest;
  assert.equal(summarize(changed).matched, false);
  changed[0] = rows[0];
  changed[2].falseSuccess = true;
  changed[2].correct = false;
  changed[2].cost = null;
  const failed = summarize(changed);
  assert.equal(failed.byArm.agent.falseSuccess, 1);
  assert.equal(failed.controls.legacy.gates.correct, false);
  assert.equal(failed.controls.graph.gates.cost, false);
});

test("a successful local verdict still fails the independent evaluation", async () => {
  const p = problem("pairs");
  const judge = {
    prepare(calls) {
      calls.transform = (name, out, input) => (input === p.samples[0].inputData ? p.samples[0].outputData : out);
    },
    correct: () => false
  };
  const row = await trial({ arm: "agent", profile: "fast", p, scenario: "defect", repetition: 1, judge });
  assert.equal(row.verdict, "passed");
  assert.equal(row.falseSuccess, true);
  assert.equal(row.correct, false);
});
