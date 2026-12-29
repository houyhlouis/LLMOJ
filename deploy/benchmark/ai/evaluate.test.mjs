import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { peerHttp } from "../../dev/ownership.mjs";
import { evaluate, grade, rejectedBy } from "./evaluate.mjs";
import { heldOut } from "./fixtures/held-out.mjs";
import { problem, problems } from "./fixtures/index.mjs";
import { validateInput } from "./fixtures/validate-input.mjs";

const tle = "TimeLimitExceeded";
const mle = "MemoryLimitExceeded";
const accepted = "Accepted";

test("the independent input reader checks all twelve domains, including hidden states and subtask bounds", () => {
  for (const p of problems) {
    for (const data of [...p.legal, ...heldOut(p.id).inputs])
      assert.equal(validateInput(p.id, Buffer.from(data)), true, p.id);
    for (const data of p.illegal) assert.equal(validateInput(p.id, Buffer.from(data)), false, p.id);
    const bad = Buffer.concat([Buffer.from(p.legal[0]), Buffer.from([0xff])]);
    assert.equal(validateInput(p.id, bad), false, p.id);
  }
  const valid = (id, input, task) => validateInput(id, Buffer.from(input), task);
  assert.equal(valid("interval", "0 10001 1", 1), false);
  assert.equal(valid("interval", "0 10001 1", 2), true);
  assert.equal(valid("interval", "0 1000000000000 1", 2), true);
  assert.equal(valid("ledger", " \t+002\r\n-0  +100000000\n"), true);
  for (const value of ["1 1e2", "1 -", "1 +", "1\u00a00", "1 0\0", "1 1.0", "1 100000001", "1 " + "9".repeat(5000)])
    assert.equal(valid("ledger", value), false);
  assert.equal(valid("reservoir", "2 2 1 2 1 1 1 2"), false);
  assert.equal(valid("transit", "2 2 1 2 8 1 2 7"), true);
  assert.equal(valid("transit", "2 1 2 2 3"), false);
  assert.equal(valid("relay", "32766"), false);
  assert.throws(() => valid("unknown", "1"), /UNKNOWN_INPUT_SPECIFICATION/);
});

const inputFile = i => "private-case-" + i + ".in";
function result(id, rows, { version = 1, current = true, origin, rename, sample = accepted } = {}) {
  const testcaseResult = { sample: { status: sample } };
  const testcases = rows.map((status, i) => {
    if (!status) return {};
    const testcaseHash = "run-" + id + "-" + i;
    testcaseResult[testcaseHash] = {
      status,
      failureOrigin: origin,
      testcaseInfo: { inputFile: inputFile(rename ?? i) }
    };
    return { testcaseHash };
  });
  const status = rows.find(status => status && status !== accepted) || accepted;
  return {
    meta: { status, score: status === accepted ? 100 : 0 },
    progress: { samples: [{ testcaseHash: "sample" }], subtasks: [{ testcases }], testcaseResult },
    dataVersion: { version, current }
  };
}

test("a resource witness must repeat on the same legal input, pinned data version and verdict", async () => {
  const run = (id, rows, options = {}, legal = true) =>
    grade(
      async route => (route === "submission/submit" ? { submissionId: id } : result(id, rows, options)),
      1,
      "fixture",
      1000,
      rows.map((_, i) => ({ legal, inputFile: inputFile(i) }))
    );
  const first = await run(1, [null, tle, accepted]);
  assert.equal(first.evaluated, 2);
  assert.equal(first.witness, 2);
  assert.deepEqual(first.resourceWitnesses, [{ index: 2, verdict: tle }]);
  const compare = async (...args) => rejectedBy("slow", first, await run(...args));
  assert.equal(await compare(2, [accepted, tle, accepted]), true);
  assert.equal(await compare(2, [tle, accepted, accepted]), false);
  assert.equal(await compare(2, [null, mle, accepted]), false);
  assert.equal(await compare(2, [null, tle, accepted], { sample: tle }), false);
  assert.equal(await compare(2, [null, tle, "JudgementFailed"]), null);
  assert.equal(await compare(1, [null, tle, accepted]), null);
  assert.equal(await compare(2, [null, tle, accepted], {}, false), null);
  for (const options of [{ version: 2 }, { current: false }, { rename: 2 }, { origin: "interactor" }])
    assert.equal(await compare(2, [null, tle, accepted], options), null);
  assert.equal(rejectedBy("slow", { verdict: tle, statuses: [tle] }, { verdict: tle, statuses: [tle] }), null);
});

test("a submission the judge could not grade keeps its reason, every other result has none", async () => {
  const run = (status, systemMessage) =>
    grade(
      async route =>
        route === "submission/submit"
          ? { submissionId: 1 }
          : { meta: { status, score: 0 }, progress: { systemMessage }, dataVersion: { version: 1, current: true } },
      1,
      "fixture",
      1000
    );
  assert.equal((await run("SystemError", "x".repeat(3000))).systemMessage, "x".repeat(2000));
  assert.equal("systemMessage" in (await run("SystemError")), false);
  assert.equal("systemMessage" in (await run(accepted, "unused")), false);
});

function packageFixture(t, inputs, { changed = false, mismatch, missing, partial, unownedAt, badLength } = {}) {
  const fixture = problem("ledger");
  const bank = heldOut(fixture.id);
  const marker = "PRIVATE_SOURCE_MARKER";
  const port = 28705;
  const url = name => "http://127.0.0.1:" + port + "/" + name;
  const storage = new Map([
    ["std.cpp", Buffer.from(marker)],
    ["validator.cpp", Buffer.from(fixture.programs.validator)],
    ...inputs.map((value, i) => [inputFile(i), Buffer.from(value)])
  ]);
  const testData = inputs.map((_, i) => {
    const filename = inputFile(i),
      data = storage.get(filename);
    return {
      filename,
      size: data.length,
      sha256: i === mismatch ? "0".repeat(64) : createHash("sha256").update(data).digest("hex")
    };
  });
  const reads = [],
    submissions = [];
  let checks = 0,
    fetches = 0;
  t.mock.method(peerHttp, "fetch", async (link, options, verify) => {
    assert.equal(verify, assertOwnership);
    fetches++;
    assert.equal(fetches, checks);
    assert.equal(options.redirect, "error");
    const name = link.pathname.slice(1);
    if (options.body) return new Response(null, { status: 204 });
    reads.push(name);
    if (name === inputFile(missing)) return new Response(null, { status: 404 });
    const bytes = storage.get(name);
    return new Response(bytes, {
      status: name === inputFile(partial) ? 206 : 200,
      headers: { "content-length": String(bytes.length + Number(name === inputFile(badLength))) }
    });
  });
  const assertOwnership = async p => {
    assert.equal(p, port);
    if (++checks === unownedAt) throw new Error("WRONG_STORAGE_PROCESS");
  };
  const api = async (route, data) => {
    switch (route) {
      case "problem/getProblem":
        return {
          meta: { isPublic: false },
          testData,
          judgeInfoRevision: !data.testData && changed ? "changed" : "original",
          judgeInfo: { subtasks: [{ testcases: inputs.map((_, i) => ({ inputFile: inputFile(i) })) }] }
        };
      case "problem/downloadProblemFiles":
        return { downloadInfo: data.filenameList.map(filename => ({ filename, downloadUrl: url(filename) })) };
      case "problem/createProblem":
        return { id: 2 };
      case "problem/addProblemFile":
        return data.uploadInfo.uuid
          ? {}
          : {
              signedUploadRequest: {
                method: "POST",
                uuid: randomUUID(),
                fileFieldName: "file",
                url: url(data.filename),
                extraFormData: {}
              }
            };
      case "problem/updateProblemJudgeInfo":
        return {};
      case "submission/submit":
        return { submissionId: submissions.push(data) };
      case "submission/getSubmissionDetail": {
        const id = Number(data.submissionId);
        const {
          problemId,
          content: { code }
        } = submissions[id - 1];
        if (problemId === 2) {
          assert.equal(code, marker);
          return result(
            id,
            bank.inputs.map(() => accepted)
          );
        }
        if (code === bank.programs[0].source)
          return result(
            id,
            inputs.map(() => accepted)
          );
        if (code === bank.programs[1].source) return result(id, [accepted, "WrongAnswer", accepted]);
        assert.ok(code.startsWith(bank.programs[2].source));
        return result(id, id === 4 ? [tle, accepted, mle] : [accepted, tle, mle]);
      }
      default:
        assert.fail(route);
    }
  };
  const job = {
    problemId: 1,
    result: {
      generatedCount: inputs.length,
      corpus: { distinct: 1000 },
      testdataQuality: { fuzzPassed: 64, alternativesPassed: inputs.length }
    }
  };
  return { reads, submissions, run: () => evaluate(api, port, fixture, job, bank, 1000, assertOwnership) };
}

test("all installed bytes are checked even when the matching validator source and generated count look valid", async t => {
  const inputs = Array(35).fill("1\n0\n");
  inputs[0] = "1 0 PRIVATE_CASE_MARKER";
  inputs[32] = "1 100000001";
  const { run, reads, submissions } = packageFixture(t, inputs);
  const quality = await run();
  assert.deepEqual(reads, [...inputs.map((_, i) => inputFile(i)), "std.cpp"]);
  assert.equal(quality.inputValidation.checked, 35);
  assert.equal(quality.inputValidation.legal, 33);
  assert.equal(quality.inputValidation.bytes, Buffer.byteLength(inputs.join("")));
  assert.equal(quality.illegalCases, 2);
  assert.equal(quality.verified, false);
  assert.equal(quality.falseRejections, null);
  assert.equal(
    quality.programs.every(p => p.rejected === null && p.evaluated === 0),
    true
  );
  assert.deepEqual(
    submissions.map(s => s.problemId),
    [2]
  );
  assert.doesNotMatch(JSON.stringify(quality), /PRIVATE_|private-case|#include/);
});

const legal = ["1 0\n", "1 1\n", "1 0\n"];

test("fresh submissions pick the repeated witness even when earlier resource failures differ", async t => {
  const { run, submissions } = packageFixture(t, legal);
  const quality = await run();
  assert.equal(quality.verified, true);
  assert.equal(quality.distinct, 2);
  assert.equal(quality.duplicateRate, 1 / 3);
  assert.equal(quality.illegalCases, 0);
  assert.equal(quality.programs[2].witness, 3);
  assert.equal(quality.programs[2].witnessVerdict, mle);
  assert.equal(quality.programs[2].rejected, true);
  assert.equal(quality.resourceConfirmations.confirmed, 1);
  assert.notEqual(submissions.at(-1).content.code, submissions.at(-2).content.code);
  assert.doesNotMatch(JSON.stringify(quality), /PRIVATE_|private-case|#include/);
});

test("incomplete or corrupt downloads never establish a clean dataset", async t => {
  const { run } = packageFixture(t, [...legal, "1 10"], { mismatch: 0, missing: 1, badLength: 2, partial: 3 });
  const quality = await run();
  assert.equal(quality.inputValidation.checked, 0);
  assert.equal(quality.inputValidation.mismatched, 1);
  assert.equal(quality.inputValidation.unavailable, 3);
  assert.equal(quality.distinct, null);
  assert.equal(quality.illegalCases, null);
  assert.equal(quality.verified, false);
});

test("an installed revision change invalidates the resource comparison", async t => {
  const { run } = packageFixture(t, legal, { changed: true });
  const quality = await run();
  assert.equal(quality.inputValidation.stable, false);
  assert.equal(quality.programs[2].rejected, null);
  assert.equal(quality.resourceConfirmations.confirmed, 0);
  assert.equal(quality.verified, false);
});

test("storage process ownership is checked again before sending the next signed URL", async t => {
  const { run, reads } = packageFixture(t, legal, { unownedAt: 2 });
  await assert.rejects(run, /WRONG_STORAGE_PROCESS/);
  assert.deepEqual(reads, [inputFile(0)]);
});
