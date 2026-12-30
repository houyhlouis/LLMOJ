// Compiles only the checked-in benchmark programs. Never use this local runner
// for model-generated sources or inputs from another checkout.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { headers } from "./builders.mjs";
import { heldOut } from "./held-out.mjs";
import { problem, problems } from "./index.mjs";

const execute = promisify(execFile);
const testlib = path.resolve(import.meta.dirname, "../../../../apps/judge/vendor/testlib");
const compileFlags = ["-std=c++17", "-O0"];
const tokens = value => value.trim().split(/\s+/).join(" ");

async function compileIn(dir, p, bank) {
  const binaries = new Map();
  const grader = p.grader;
  const write = (name, contents) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, contents);
    return file;
  };
  const compile = (...args) => execute("g++", [...compileFlags, ...args], { cwd: dir, timeout: 20000 });
  if (grader) {
    for (const { filename, code } of grader.extraSourceFiles) write(filename, code);
    await compile("-c", write("grader.cpp", grader.graderCode), "-o", "grader.o");
  }
  async function build(name, source, contestant = false) {
    const file = write(name + ".cpp", source);
    // Reuse only the shared headers. Every submitted program and the grader
    // are still separate translation units, matching the judge link model.
    const precompiled = source.startsWith(headers) ? ["-include", "common.h"] : [];
    await compile(...precompiled, "-I", testlib, file, ...(grader && contestant ? ["grader.o"] : []), "-o", name);
    binaries.set(name, path.join(dir, name));
  }
  for (const [role, source] of Object.entries(p.programs)) {
    if (role !== "challenge") await build(role, source, ["std", "alternative", "oracle"].includes(role));
  }
  for (const { kind, source } of p.wrong) await build(kind, source, true);
  for (const { kind, source } of bank.programs) await build("held-" + kind, source, true);
  return binaries;
}

async function interact(dir, solution, helper, args) {
  const options = { cwd: dir, timeout: 3000, killSignal: "SIGKILL" };
  const solver = spawn(solution, [], options);
  const judge = spawn(helper, args, options);
  for (const [from, to] of [
    [solver, judge],
    [judge, solver]
  ]) {
    to.stdin.on("error", error => {
      if (error.code !== "EPIPE") throw error;
    });
    from.stdout.pipe(to.stdin);
  }
  let verdict = "";
  judge.stderr.on("data", chunk => {
    verdict += chunk;
  });
  const [[code], [exit]] = await Promise.all([once(solver, "close"), once(judge, "close")]);
  assert.equal(code, 0, "protocol contestant failed");
  assert.ok(
    (exit === 0 && verdict.trim() === "ok") || (exit === 1 && verdict.startsWith("wrong answer:")),
    "unrecognized protocol verdict: " + verdict
  );
  return exit === 0;
}

async function checkOne(dir, p) {
  const bank = heldOut(p.id);
  const binaries = await compileIn(dir, p, bank);
  const summary = {
    id: p.id,
    programs: binaries.size,
    legal: 0,
    illegal: 0,
    comparisons: 0,
    wrongRejected: 0,
    outputTests: 0
  };
  async function run(role, input = "", args = [], permitted = [0]) {
    const request = execute(binaries.get(role), args.map(String), {
      cwd: dir,
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
      killSignal: "SIGKILL"
    });
    request.child.stdin.on("error", error => {
      if (error.code !== "EPIPE") throw error;
    });
    request.child.stdin.end(input);
    const { stdout, stderr, code } = await request.then(
      result => ({ ...result, code: 0 }),
      error => {
        if (error.signal || error.killed || typeof error.code !== "number") throw error;
        return error;
      }
    );
    assert.ok(permitted.includes(code), p.id + " " + role + " exit " + code + " " + stderr?.slice(0, 200));
    return { stdout, status: code };
  }
  async function validate(input, legal, subtask = 0) {
    await run("validator", input, [subtask, 1], [legal ? 0 : p.id === "signal" ? 3 : 1]);
    if (legal) summary.legal++;
    else summary.illegal++;
  }
  const state = path.join(dir, "state");
  const communication = p.type === "Communication";
  const helper = communication ? "manager" : "interactor";
  function judgeArgs(input, phase = 1) {
    fs.writeFileSync(path.join(dir, "input"), input);
    return ["input", "/dev/null", ...(communication ? [state, String(phase)] : [])];
  }
  async function checkOutput(input, actual, expected) {
    if (!p.programs.checker) return tokens(actual) === tokens(expected);
    for (const [key, value] of Object.entries({ input, actual, expected }))
      fs.writeFileSync(path.join(dir, key), value);
    const result = await run("checker", "", ["input", "actual", "expected"], [0, 1, 2]);
    return result.status === 0;
  }
  async function accepts(role, input, expected) {
    summary.comparisons++;
    if (p.type === "Traditional") return checkOutput(input, (await run(role, input)).stdout, expected);
    if (communication) fs.rmSync(state, { force: true });
    for (const phase of communication ? [1, 2] : [1]) {
      if (!(await interact(dir, binaries.get(role), binaries.get(helper), judgeArgs(input, phase)))) return false;
    }
    return true;
  }
  for (const input of p.illegal) await validate(input, false);
  if (p.id === "interval") {
    await validate("10000 10001 10000\n", false, 1);
    await validate("10000 10001 10000\n", true, 2);
  }
  for (const { input, valid, invalid } of p.outputs) {
    await validate(input, true);
    const expected = p.type === "Traditional" ? (await run("std", input)).stdout : null;
    for (const [ok, values] of [
      [true, valid],
      [false, invalid]
    ]) {
      for (const output of values) {
        if (p.type === "Traditional") assert.equal(await checkOutput(input, output, expected), ok);
        else await run(helper, output, judgeArgs(input), [ok ? 0 : 1]);
        summary.outputTests++;
      }
    }
  }
  const inputs = new Map(p.legal.map(input => [input, { small: true }]));
  for (const { inputData, outputData } of p.samples)
    inputs.set(inputData, { small: true, sample: true, answer: outputData });
  for (const [i, input] of bank.inputs.entries())
    inputs.set(input, { small: true, held: true, answer: bank.outputs[i] });
  for (const { id } of p.plan.subtasks) {
    for (const name of ["make", "small-make"]) {
      for (const seed of [1, 2, 3, 4, 5, 17]) {
        const input = (await run(name, id + " " + seed + "\n", [id, seed])).stdout;
        await validate(input, true, id);
        const row = inputs.get(input) || {};
        if (name === "small-make") row.small = true;
        if (name === "make" && seed === 3) row.witness = true;
        inputs.set(input, row);
      }
    }
  }
  const killed = new Set();
  for (const [input, row] of inputs) {
    await validate(input, true);
    let answer = row.answer;
    if (p.type === "Traditional" && answer == null) answer = (await run(row.small ? "oracle" : "std", input)).stdout;
    for (const role of ["std", "alternative", "held-correct", ...(row.small ? ["oracle"] : [])])
      assert.ok(await accepts(role, input, answer), p.id + " rejected " + role);
    if (row.small && (p.type !== "Communication" || row.sample))
      for (const role of ["slow", "held-slow"])
        assert.ok(await accepts(role, input, answer), p.id + " rejected " + role);
    for (const role of ["wrong", "held-wrong"]) {
      // Qualify a development defect on its declared final scenario and a
      // separate evaluation defect on a disjoint hand-authored example.
      if (row.sample || (role === "wrong" ? row.witness : row.held)) {
        const accepted = await accepts(role, input, answer);
        if (row.sample) assert.ok(accepted, p.id + " baseline rejected " + role);
        else if (!accepted) killed.add(role);
      }
    }
  }
  assert.deepEqual(killed, new Set(["wrong", "held-wrong"]), p.id + " survived");
  summary.wrongRejected = killed.size;
  return summary;
}

export async function checkFixtures(ids = problems.map(p => p.id)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-corpus-"));
  try {
    fs.writeFileSync(path.join(dir, "common.h"), headers);
    await execute("g++", [...compileFlags, "-x", "c++-header", "common.h"], { cwd: dir, timeout: 20000 });
    const rows = [];
    for (const id of ids) rows.push(await checkOne(dir, problem(id)));
    return rows;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--problem"))
    throw new Error("Usage: node deploy/benchmark/ai/fixtures/check.mjs [--problem ID]");
  console.log(JSON.stringify(await checkFixtures(args.length ? [args[1]] : undefined), null, 2));
}
