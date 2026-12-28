import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { OwnershipError, peerHttp } from "../../dev/ownership.mjs";
import { test } from "node:test";
import { checkFixture, frozen, settingsFor } from "./arms.mjs";
import { fixtureDigests } from "./fixtures/digests.mjs";
import { problem, problems } from "./fixtures/index.mjs";
import { heldOut } from "./fixtures/held-out.mjs";
import {
  options,
  reviewAllocation,
  runJob,
  scriptedUsage,
  validateLive,
  terminalDetail,
  measuredWork,
  failureInfo
} from "./run.mjs";
import { collect, remoteOperations, storageTotals } from "./collect.mjs";
import { observeStorage, subscriber } from "./observe.mjs";
import { rejectedBy } from "./evaluate.mjs";
import { client, configure, prepareJob, scopeOf } from "./site.mjs";
import { responder } from "./provider.mjs";
import { checkContract, contractOptions, operatorCheck } from "./check-model.mjs";

test("a single paid check requires a reviewed, priced bound and never replays a lost reply", async () => {
  assert.throws(() => contractOptions(["--check-provider", "chat"]), /EXPLICIT_BUDGET_REQUIRED/);
  if (!process.stdin.isTTY || process.env.CI) await assert.rejects(operatorCheck([]), /INTERACTIVE_SESSION_REQUIRED/);
  for (const provider of ["chat", "deepseek", "responses", "anthropic"]) {
    const options = contractOptions([
      "--check-provider",
      provider,
      "--site-access",
      "unused",
      "--max-cost",
      "USD:0.10"
    ]);
    const role = options.role,
      expiresAt = Date.now() + 90000,
      confirmation = "a".repeat(64);
    const plan = {
      endpoint: provider === "deepseek" ? "https://api.deepseek.com/v1" : "https://provider.invalid",
      provider: provider === "deepseek" ? "chat" : provider,
      revision: 4,
      capabilities:
        "text action stream single parallel arguments roundTrip structured continuation background retrieval cancellation usage cacheRead cacheWrite cacheControl outputLimit context image reasoning".split(
          " "
        ),
      budget: { generations: 14, inputTokens: 24576, outputTokens: 1792, seconds: 60 },
      estimate: { date: "2026-12-01", currency: "USD", cost: 0.1 }
    };
    let paid = 0,
      lost = false;
    const api = async (route, data) => {
      if (route === "ai/previewModelCheck") {
        assert.deepEqual(data, { role });
        return { plan, confirmation, expiresAt };
      }
      assert.equal(route, "ai/checkModel");
      assert.deepEqual(data, { role, confirmation, expiresAt });
      paid++;
      if (lost) throw new Error("LOST");
      return { results: { ...Object.fromEntries(plan.capabilities.map(key => [key, "passed"])), debug: randomUUID() } };
    };
    const yes = async () => true;
    await assert.rejects(
      checkContract(options, api, async () => false),
      /CONSENT_REQUIRED/
    );
    await assert.rejects(checkContract({ ...options, maximum: 0.09 }, api, yes), /OVER_BUDGET/);
    await assert.rejects(checkContract({ ...options, currency: "CNY" }, api, yes), /OVER_BUDGET/);
    const quote = plan.estimate;
    plan.estimate = null;
    await assert.rejects(checkContract(options, api, yes), /PRICE_UNKNOWN/);
    plan.estimate = quote;
    plan.budget.generations++;
    await assert.rejects(checkContract(options, api, yes), /UNEXPECTED_CONTRACT/);
    plan.budget.generations--;
    assert.equal(paid, 0);
    const result = await checkContract(options, api, yes);
    assert.equal(result.debug, undefined);
    assert.equal(result.text, "passed");
    assert.equal(paid, 1);
    lost = true;
    await assert.rejects(checkContract(options, api, yes), /LOST/);
    assert.equal(paid, 2);
  }
});

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-benchmark-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("frozen controls pin settings, included artifacts and independent evaluation bank", () => {
  assert.equal(problems.length, 12);
  assert.deepEqual(fixtureDigests, frozen.fixtureDigests);
  for (const p of problems) assert.match(checkFixture(p.id, fixtureDigests), /^[a-f0-9]{64}$/);
  assert.throws(() => checkFixture("ledger", { ledger: "changed" }), /MISMATCH/);
  const identity = { commit: frozen.commit, modified: false };
  const baseline = settingsFor("B0", identity);
  for (const [name, enabled] of Object.entries(frozen.arms)) {
    const settings = settingsFor(name, identity);
    assert.deepEqual(settings, { ...baseline, ...enabled });
    assert.equal(Object.keys(enabled).length, name === "B0" ? 0 : name === "B1" ? 3 : 1);
  }
  assert.throws(() => settingsFor("B0", { ...identity, modified: true }), /TREE_MISMATCH/);
  assert.throws(() => settingsFor("B1", { commit: "different" }), /TREE_MISMATCH/);
  assert.deepEqual(settingsFor("current", {}, "B1"), settingsFor("B1", identity));
});

test("all six tracks choose a real action, protect fixed counts and constrain the target", async t => {
  const dir = scratch(t);
  const plan = (...extra) =>
    options([
      "--dir",
      dir,
      "--build",
      path.join(dir, "compiled"),
      "--output",
      path.join(dir, "out.json"),
      "--account",
      "bench",
      "--rootfs",
      "/var/tmp/image",
      ...extra
    ]);
  assert.equal(plan().timingPreset, "realistic");
  assert.equal(plan("--ai-benchmark", "count", "--arm", "B0").aiBenchmark, "count");
  assert.throws(() => plan("--ai-benchmark", "failover"), /INVALID_OPTION/);
  assert.equal(plan().timeScale, 1);
  assert.equal(plan().timeoutMs, 600000);
  assert.equal(plan("--timing", "fast").timeoutMs, 120000);
  assert.equal(plan("--timing", "fast", "--time-scale", "2.5").timeScale, 2.5);
  assert.throws(() => plan("--time-scale", "0"), /INVALID_PROVIDER_TIMING/);
  assert.throws(() => plan("--time-scale", "NaN"), /INVALID_PROVIDER_TIMING/);
  assert.throws(() => plan("--timing", "faster"), /INVALID_PROVIDER_TIMING/);
  const ledger = problem("ledger");
  const routes = [];
  for (const track of ["T2", "T4", "T5", "T7", "T8", "T9"]) {
    const p = plan("--track", track);
    const request = await prepareJob(
      async (route, body) => {
        routes.push(route);
        assert.ok(!JSON.stringify(body).includes("#include"));
        return { id: 1 };
      },
      ledger,
      p
    );
    assert.equal(request.action, track === "T8" ? "import" : "testdata");
    assert.equal(request.problemId, track === "T8" ? undefined : 1);
    if (track === "T7") assert.equal(p.failure, "broken");
    if (track === "T9") assert.equal(p.adapter, "responses");
  }
  assert.equal(routes.filter(route => route === "ai/importPreflight").length, 1);
  assert.equal(scopeOf(problem("relay"), "T4"), "import");
  assert.throws(() => scopeOf(problem("relay"), "T2"), /PROTOCOL/);
  assert.throws(() => plan("--track", "T4", "--count", "5"), /COUNT/);
  assert.throws(() => plan("--track", "T5", "--count", "10"), /COUNT/);
  assert.equal(plan("--track", "T5", "--count", "1000").count, 1000);
  assert.throws(() => plan("--failure", "poll-429", "--adapter", "chat"), /POLL/);
  await assert.rejects(client({ url: "http://127.0.0.1:2002/api" }), /NOT_DISPOSABLE/);
  await assert.rejects(client({ url: "https://example.org/api" }), /NOT_DISPOSABLE/);
});

test("live mode requires a paid opt-in, HTTPS and positive limits confirmed by the disposable backend", async () => {
  const llm = { type: "chat", apiKey: randomUUID(), baseUrl: "https://example.org", model: "fixture", maxTokens: 512 };
  const budget = { tokens: 2000, requests: 3 };
  const live = validateLive({ llm, budget, allowPaid: true });
  assert.throws(() => validateLive({ llm, budget }), /BUDGET/);
  assert.throws(() => validateLive({ llm, budget: { ...budget, tokens: 0 }, allowPaid: true }), /LIMIT/);
  assert.throws(
    () => validateLive({ llm: { ...llm, baseUrl: "http://example.org" }, budget, allowPaid: true }),
    /ORIGIN/
  );
  const calls = [];
  await configure(
    async (route, data) => {
      calls.push(route);
      if (route === "site-management/updateAiPolicy") {
        assert.equal(data.userDailyTokens, budget.tokens);
        assert.equal(data.userDailyRequests, budget.requests);
        assert.equal(data.jobRequests, budget.requests);
        return data;
      }
      return { llm: { hasKey: true } };
    },
    { url: "http://127.0.0.1:28833" },
    { live }
  );
  assert.deepEqual(calls, ["site-management/updateAiPolicy", "ai/saveConfiguration"]);
  await assert.rejects(
    configure(async () => ({}), {}, { live }),
    /UNCONFIRMED_BUDGET/
  );
});

test("only real checker refusals and repeated resource failures count as defects", () => {
  const result = (verdict, statuses = [verdict]) => ({ verdict, statuses });
  const witness = { dataVersion: 1, resourceWitnesses: [{ index: 1, verdict: "TimeLimitExceeded" }] };
  const tle = { ...result("TimeLimitExceeded"), ...witness, submissionId: 2 };
  const partial = { ...result("PartiallyCorrect", ["Accepted", "TimeLimitExceeded"]), ...witness, submissionId: 1 };
  assert.equal(rejectedBy("slow", partial, tle), true);
  assert.equal(rejectedBy("slow", tle, result("Accepted")), false);
  assert.equal(rejectedBy("slow", tle), null);
  assert.equal(rejectedBy("slow", result("WrongAnswer"), tle), false);
  assert.equal(rejectedBy("wrong", result("WrongAnswer")), true);
  assert.equal(rejectedBy("wrong", result("PartiallyCorrect", ["Accepted", "WrongAnswer"])), true);
  assert.equal(rejectedBy("wrong", result("Accepted")), false);
  for (const verdict of ["JudgementFailed", "SystemError", "CompilationError", "ConfigurationError", "FileError"])
    assert.equal(rejectedBy("wrong", result(verdict)), null);
});

test("observe all four storage legs over the disposable object endpoint and retain physical lease history", () => {
  const key = "/llmoj-dev-files/temporary/ai-execution/" + randomUUID() + "/files/1.out";
  const dst = "/llmoj-dev-files/a1f1" + randomUUID().slice(4);
  const sizes = new Map();
  const response = { statusCode: 200, headers: { "content-length": "85" } };
  function notify(method, path, copy) {
    return observeStorage(
      {
        path,
        method,
        getHeader(name) {
          return { host: "127.0.0.1:28705", "content-length": "85", "x-amz-copy-source": copy }[name];
        }
      },
      response,
      28705,
      true,
      sizes
    );
  }
  const events = [
    notify("PUT", dst),
    notify("HEAD", key),
    notify("PUT", dst, key),
    notify("GET", key),
    notify("GET", dst)
  ].filter(Boolean);
  const remote = { completed: true, attemptId: randomUUID(), uploadCount: 1, uploadBytes: 85 };
  const totals = storageTotals([...events, remote]);
  assert.deepEqual(totals.backend, {
    uploads: 1,
    uploadBytes: 85,
    readbacks: 1,
    readbackBytes: 85,
    copies: 1,
    copyBytes: 85,
    downloads: 1,
    downloadBytes: 85
  });
  assert.equal(totals.uploads, 2);
  assert.equal(totals.uploadBytes, 170);
  const taskId = randomUUID();
  const attempts = [
    { taskId, fence: 1, outcome: "Expired" },
    { taskId, fence: 2, outcome: "Finished" }
  ];
  const privateHash = createHash("sha256").update("private checker").digest("hex");
  const records = [];
  subscriber(
    value => records.push(value),
    () => {}
  ).afterUpdate({
    metadata: { tableName: "ai_execution" },
    entity: { taskId, operationKey: privateHash, operation: "generate" }
  });
  assert.equal(records[0].taskId, taskId);
  assert(!JSON.stringify(records).includes(privateHash));
  const [row] = remoteOperations([{ taskId, operationKey: privateHash }, remote], attempts);
  assert(!JSON.stringify(row).includes(privateHash));
  assert.equal(
    row.leaseTask,
    createHash("sha256")
      .update("judge-task/" + taskId)
      .digest("hex")
  );
  assert.equal(row.attemptId, remote.attemptId);
  assert.equal(row.attempts.length, 2);
  assert.equal(
    row.attempts[0].leaseId,
    createHash("sha256")
      .update("judge-lease/" + taskId + "/1")
      .digest("hex")
  );
  assert.notEqual(row.attempts[0].leaseId, row.attempts[1].leaseId);
  assert.equal(row.state, "Finished");
});

test("interruptions occur on the correct side of the actual transaction and checkpoint accounting skips status writes", async () => {
  const records = [],
    points = [];
  const observer = subscriber(
    event => records.push(event),
    point => points.push(point)
  );
  const require = createRequire(new URL("../../../apps/backend/package.json", import.meta.url));
  const { DataSource } = require("typeorm");
  const { AiJobEntity } = require("./dist/ai/ai.entity.js");
  const ds = new DataSource({ type: "mariadb", database: "test", entities: [AiJobEntity] });
  await ds.buildMetadatas();
  const queryRunner = { isTransactionActive: true };
  const change = (tableName, entity, mutated) => {
    if (tableName === "ai_job") {
      const [query, parameters] = ds
        .createQueryBuilder()
        .update(AiJobEntity)
        .set(entity)
        .where({ id: "test", status: "running", runToken: "test" })
        .getQueryAndParameters();
      observer.beforeQuery({ query, parameters });
      mutated?.();
    }
    return observer.afterUpdate({ metadata: { tableName }, entity, queryRunner });
  };
  change("ai_response_checkpoint", { lifecycle: "pending" });
  observer.afterTransactionRollback({ queryRunner });
  queryRunner.isTransactionActive = false;
  observer.afterTransactionCommit({ queryRunner });
  assert.equal(points.length, 0);
  queryRunner.isTransactionActive = true;
  change("ai_testdata_manifest", { state: "approved", installed: true });
  assert.equal(points.length, 0);
  queryRunner.isTransactionActive = false;
  observer.afterTransactionCommit({ queryRunner });
  change("ai_response_checkpoint", { lifecycle: "pending" });
  change("ai_job", { step: "testdata.generate" });
  change("ai_job", { step: "testdata.upload" });
  const stage = { status: "running" };
  const state = { testdataManifestId: randomUUID(), workflow: { stages: [stage] } };
  const bound = Buffer.byteLength(JSON.stringify(state));
  change("ai_job", { step: "testdata.upload", state, projection: {} }, () => {
    Object.assign(stage, {
      status: "completed",
      outputBytes: 534,
      finishedAt: "2026-12-24T14:00:00.000Z",
      durationMs: 100
    });
  });
  assert.equal(Buffer.byteLength(JSON.stringify(state)), bound + 77);
  assert.equal(records[0].stateBytes, bound);
  change("ai_job", { problemId: 1, state: { value: "内容" }, projection: {} });
  change("ai_job", { state: {}, status: "completed" });
  change("ai_job", { state: {}, timeline: {} });
  assert.deepEqual(points, ["publication", "model", "judge", "transfer", "sealed"]);
  assert.equal(records.filter(r => r.checkpoint).length, 2);
  assert.equal(records[1].stateBytes, Buffer.byteLength(JSON.stringify({ value: "内容" })));
  assert.ok(!JSON.stringify(records).includes("内容"));
});

test("retrieval retries charge once, and missing usage cannot become free", () => {
  const provider = responder({ fixture: problem("ledger"), failures: ["poll-429"] });
  const first = provider.request("POST", "/responses", { input: "Reply OK.", background: true });
  const poll = () => provider.request("GET", "/responses/" + first.data.id);
  poll();
  assert.equal(scriptedUsage(provider.log, "responses").cost, null);
  const complete = poll();
  poll();
  const usage = scriptedUsage(provider.log, "responses");
  assert.equal(usage.generations, 1);
  assert.equal(usage.tokens, complete.row.input + complete.row.output);
  assert.ok(usage.cost > 0);
});

function simulatedStack(dir, id) {
  return {
    dir,
    signal: new AbortController().signal,
    minioPort: 28705,
    assertOwnership: port => assert.equal(port, 28705),
    runner: {},
    async query(sql, [jobId] = []) {
      if (sql.includes("information_schema.tables")) return [{ n: 0 }];
      assert.equal(jobId, id);
      if (sql.includes("FROM ai_job ")) return [{ attempt: 2, ids: [id] }];
      if (sql.includes("FROM ai_testdata_manifest ")) return [{ installs: 1 }];
      if (sql.includes("FROM ai_manifest_file ")) return [{ total: 20, bytes: 214, inputBytes: 120, outputBytes: 94 }];
      if (sql.includes("FROM ai_usage ")) {
        assert.match(sql, /target='search' AND operation IN \('search', 'tools\/call'\)/);
        return [{ requests: 1, posts: 1, polls: 0, searches: 0, failures: 0 }];
      }
      assert.fail("Unexpected benchmark query");
    }
  };
}

test("the driver retries a failed compile through the API, then grades both directions without leaking the bank", async t => {
  const dir = scratch(t);
  const id = randomUUID();
  const stack = simulatedStack(dir, id);
  const fixture = problem("ledger");
  const bank = heldOut(fixture.id);
  const submissions = [];
  const provider = responder({ fixture, failures: ["broken"] });
  const request = () =>
    provider.request("POST", "/chat/completions", { messages: [{ content: "Generate ONLY make.cpp" }] });
  const testcases = Array.from({ length: 10 }, (_, i) => ({ inputFile: "case" + i + ".in" }));
  const storage = new Map([
    ["std.cpp", fixture.programs.std],
    ...testcases.map(({ inputFile }, i) => [inputFile, "1\n" + i + "\n"])
  ]);
  const url = name => "http://127.0.0.1:28705/" + name;
  t.mock.method(peerHttp, "fetch", async (file, { body }) => {
    const name = file.pathname.slice(1);
    if (body) {
      storage.set(name, await body.get("file").text());
      return new Response(null, { status: 204 });
    }
    return new Response(storage.get(name));
  });
  let retried = false,
    created = 0;
  const api = async (route, data) => {
    if (route === "problem/createProblem") return { id: ++created };
    if (route === "problem/updateProblemJudgeInfo") return {};
    if (route === "ai/start") {
      assert.deepEqual(data, { action: "testdata", problemId: 1, count: 10 });
      request();
      return { job: { id } };
    }
    if (route === "ai/jobDetail") {
      if (!retried)
        return {
          job: { id, status: "failed", error: "AI_ARTIFACT_COMPILE_FAILED: make", retryOptions: ["regenerate"] }
        };
      return {
        metrics: { phases: { compilations: { fresh: 999 } } },
        job: {
          id,
          createdAt: new Date(0).toISOString(),
          status: "completed",
          problemId: 1,
          result: {
            generatedCount: 10,
            corpus: { digest: "9".repeat(64) },
            workflow: {
              stages: [{ stage: "testdata.execution", status: "completed", finishedAt: new Date(42).toISOString() }]
            },
            testdataQuality: { fuzzPassed: 64, alternativesPassed: 10 }
          }
        }
      };
    }
    if (route === "ai/retry") {
      assert.deepEqual(data, { id, retryFrom: "regenerate" });
      retried = true;
      request();
      return {};
    }
    if (route === "problem/getProblem")
      return {
        meta: { isPublic: false },
        judgeInfoRevision: "f".repeat(64),
        judgeInfo: { subtasks: [{ testcases }] }
      };
    if (route === "problem/downloadProblemFiles")
      return {
        downloadInfo: data.filenameList.map(filename => ({ filename, downloadUrl: url(filename) }))
      };
    if (route === "problem/addProblemFile")
      return data.uploadInfo.uuid
        ? {}
        : {
            signedUploadRequest: {
              method: "POST",
              uuid: randomUUID(),
              url: url(data.filename),
              fileFieldName: "file",
              extraFormData: {}
            }
          };
    if (route === "submission/submit") return { submissionId: submissions.push(data) };
    if (route === "submission/getSubmissionDetail") {
      const program = submissions[Number(data.submissionId) - 1].content.code;
      const status =
        program === bank.programs[1].source
          ? "WrongAnswer"
          : program.startsWith(bank.programs[2].source)
            ? "TimeLimitExceeded"
            : "Accepted";
      return {
        meta: { status, score: status === "Accepted" ? 100 : 0 },
        dataVersion: { version: 1, current: true },
        progress: {
          samples: [{ testcaseHash: "sample" }],
          subtasks: [{ testcases: testcases.map(({ inputFile }) => ({ testcaseHash: inputFile })) }],
          testcaseResult: {
            sample: { status: "Accepted" },
            ...Object.fromEntries(
              testcases.map(({ inputFile }) => [inputFile, { status, testcaseInfo: { inputFile } }])
            )
          }
        }
      };
    }
    assert.fail("Unexpected route " + route);
  };
  const result = { interventions: 0 };
  await runJob(
    stack,
    api,
    fixture,
    { track: "T7", count: 10, failure: "broken", adapter: "chat", timeoutMs: 10000, execution: "local" },
    provider,
    result
  );
  assert.equal(result.verified, true);
  for (const sample of [result.host.start, result.host.end]) {
    assert.ok(Number.isFinite(Date.parse(sample.at)));
    assert.equal(sample.loadAverage.length, 3);
    assert.ok(sample.loadAverage.every(Number.isFinite));
    assert.ok(Number.isSafeInteger(sample.freeMemoryBytes));
  }
  assert.equal(result.interventions, 1);
  assert.equal(result.freshBuilds, null);
  assert.equal(result.testedMs, null);
  assert.equal(result.quality.inputValidation.legal, 10);
  assert.equal(result.quality.resourceConfirmations.confirmed, 1);
  assert.deepEqual(
    result.quality.programs.map(p => p.incremental),
    [false, true, true]
  );
  assert.deepEqual(
    submissions.map(s => s.problemId),
    [2, 1, 1, 1, 1]
  );
  assert.equal(submissions[0].content.code, fixture.programs.std);
  assert.equal(storage.get("probe0.in"), bank.inputs[0]);
  assert.equal(storage.get("probe0.out"), bank.outputs[0]);
  assert.equal(result.corpus.inputBytes, 120);
  assert(!JSON.stringify(result).includes("9".repeat(64)));
  assert.ok(!JSON.stringify(result).includes("#include"));
  assert.ok(!JSON.stringify(result).includes(encodeURIComponent(bank.inputs[0])));
  assert.equal((await collect(stack, id, "local", 0)).judgeOperations[0].attemptId, id);

  await t.test("a measured B0 refusal and physical compilations survive a later grading timeout", async () => {
    const sample = path.join(dir, "judge-output", "scheduler");
    fs.mkdirSync(path.dirname(sample), { recursive: true });
    const counts = Buffer.alloc(48);
    const save = n => {
      counts.writeDoubleLE(n, 8);
      fs.writeFileSync(sample, counts);
    };
    save(2);
    let graded = 0;
    const refused = async (route, data) => {
      if (route === "ai/start") {
        save(18);
        return { job: { id } };
      }
      if (route === "submission/getSubmissionDetail") {
        if (graded++) throw new Error("GRADING_TIMEOUT");
        return { meta: { status: "WrongAnswer", score: 0 } };
      }
      return api(route, data);
    };
    const run = { interventions: 0 };
    await assert.rejects(
      runJob(
        stack,
        refused,
        fixture,
        {
          arm: "B0",
          track: "T2",
          aiBenchmark: "count",
          count: 5,
          adapter: "chat",
          timeoutMs: 10000,
          execution: "local"
        },
        provider,
        run
      ),
      /GRADING_TIMEOUT/
    );
    assert.equal(graded, 2);
    assert.equal(run.quality.referenceRun.verdict, "WrongAnswer");
    assert.equal(run.physical.compilers, 16);
    const { project } = await import("./final.mjs");
    const failed = project({ arm: "B0", track: "T2" }, { ...run, solutionScope: { elapsedMs: 100 } });
    assert.equal(failed.verified, false);
    assert.equal(failed.workflowCompiles, 16);
    assert.equal(failed.compiles, null);
    assert.equal(failed.latency, null);
  });
});

test("a reproducible paired schedule shuffles arm order, isolates directories and assigns ports by problem", async t => {
  const { trials } = await import("./arms.mjs");
  const dir = scratch(t);
  const args = [
    "--base-tree",
    "/var/tmp/frozen",
    "--tree",
    "/var/tmp/current",
    "--base-build",
    "/var/tmp/base-output",
    "--build",
    "/var/tmp/current-output",
    "--timeout-ms",
    "135000",
    "--timing",
    "realistic",
    "--time-scale",
    "30",
    "--stack-root",
    "/var/tmp",
    "--output-dir",
    dir,
    "--account",
    "bench",
    "--rootfs",
    "/var/tmp/image",
    "--seed",
    "123"
  ];
  const scheduled = trials(args);
  assert.deepEqual(scheduled, trials(args));
  assert.notDeepEqual(scheduled, trials([...args.slice(0, -1), "124"]));
  assert.equal(scheduled.length, 12 * 2 * 5);
  const plans = scheduled.map(run => options(run.argv.slice(2)));
  assert.equal(new Set(plans.map(plan => plan.dir)).size, plans.length);
  assert.equal(new Set(plans.map(plan => plan.output)).size, plans.length);
  assert.equal(new Set(plans.map(plan => plan.basePort)).size, 12);
  const first = new Set();
  for (let i = 0; i < plans.length; i += 2) {
    const [a, b] = plans.slice(i, i + 2);
    assert.equal(a.problem, b.problem);
    assert.equal(a.basePort, b.basePort);
    assert.equal(a.repetition, b.repetition);
    assert.notEqual(a.arm, b.arm);
    assert.notEqual(a.build, b.build);
    assert.equal(a.timeoutMs, 135000);
    assert.equal(a.timeoutMs, b.timeoutMs);
    assert.equal(a.timeScale, 30);
    assert.equal(a.timeScale, b.timeScale);
    assert.equal(a.timingPreset, b.timingPreset);
    first.add(a.arm);
  }
  assert.equal(first.size, 2);
});

test("the actual problem types accept every proposed evaluation package", async t => {
  const { externalProblem } = await import("./evaluate.mjs");
  const {
    default: { judgeTypes }
  } = await import("../../../apps/backend/src/problem/archive-plan-harness.cjs");
  const { types } = judgeTypes();
  t.mock.method(peerHttp, "fetch", async () => new Response(null, { status: 204 }));
  for (const fixture of problems) {
    const files = [];
    const api = async (route, data) => {
      if (route === "problem/createProblem") return { id: 1 };
      if (route === "ai/importPreflight") return {};
      if (route === "problem/addProblemFile") {
        if (data.uploadInfo.uuid) {
          files.push({ filename: data.filename, uuid: data.uploadInfo.uuid, size: data.uploadInfo.size });
          return {};
        }
        return {
          signedUploadRequest: {
            method: "POST",
            uuid: randomUUID(),
            fileFieldName: "file",
            extraFormData: {},
            url: "http://127.0.0.1:28705/" + data.filename
          }
        };
      }
      assert.equal(route, "problem/updateProblemJudgeInfo");
      types.type(fixture.type).validateAndFilterJudgeInfo(data.judgeInfo, files, true);
      return {};
    };
    await prepareJob(api, fixture);
    await externalProblem(api, 28705, fixture, heldOut(fixture.id), port => assert.equal(port, 28705));
    assert.ok(files.length >= 2, fixture.id);
  }
});

test("terminal detail waits for asynchronous spans, old APIs get only supported fields", async () => {
  const id = randomUUID();
  const calls = [];
  const api = async (route, params) => {
    assert.equal(route, "ai/jobDetail");
    calls.push(params);
    return { measurements: { complete: calls.length > 1 } };
  };
  const detail = await terminalDetail(api, id, true);
  assert.equal(detail.measurements.complete, true);
  assert.deepEqual(calls, [
    { id, includeSpans: true },
    { id, includeSpans: true }
  ]);
  await terminalDetail(api, id, false);
  assert.deepEqual(calls.at(-1), { id });
});

test("missing fresh builds, token categories and cost remain unknown on completed and older jobs", () => {
  const unknown = { freshBuilds: null, tokens: null, cost: null, generations: null };
  assert.deepEqual(measuredWork(null, true), unknown);
  assert.deepEqual(
    measuredWork(
      {
        complete: true,
        counters: { freshBuild: null, logicalGenerations: null },
        accounting: { complete: true, output: 11 }
      },
      true
    ),
    unknown
  );
  assert.deepEqual(
    measuredWork(
      { complete: false, counters: { freshBuild: 15 }, accounting: { complete: false, cost: 5, input: 8, output: 10 } },
      true
    ),
    unknown
  );
  assert.deepEqual(
    measuredWork(
      {
        complete: true,
        counters: { freshBuild: 12, logicalGenerations: 4 },
        accounting: { complete: true, input: 8, output: 10, cost: 3 }
      },
      true
    ),
    { freshBuilds: 12, tokens: 18, generations: 4, cost: 3 }
  );
  assert.deepEqual(measuredWork({ complete: true, counters: { job: 1 } }, true), {
    freshBuilds: 0,
    tokens: null,
    cost: null,
    generations: 0
  });
  assert.equal(storageTotals([{ leg: "upload", bytes: null }]).uploadBytes, null);
  assert.equal(scriptedUsage([], "responses").generations, null);
  const unconfirmed = {
    operation: "generate",
    generation: 1,
    aborted: true,
    input: 10,
    cachedInput: 3,
    cacheWrites: 0,
    output: 12
  };
  assert.equal(scriptedUsage([unconfirmed], "chat").cost, null);
});

test("loss of backend socket ownership prevents sending login credentials", async t => {
  const visited = [];
  t.mock.method(peerHttp, "fetch", async url => {
    visited.push(url.pathname);
    return new Response(
      JSON.stringify({ id: 1, randomData: randomUUID(), difficulty: 1, expiresAt: Date.now() + 30000 })
    );
  });
  let checks = 0;
  await assert.rejects(
    client({
      url: "http://127.0.0.1:28700/api",
      username: "fixture",
      password: randomUUID(),
      assertOwnership(port) {
        assert.equal(port, 28700);
        if (++checks === 2) throw new Error("SOCKET_OWNERSHIP_NOT_PROVEN");
      }
    }),
    /SOCKET_OWNERSHIP_NOT_PROVEN/
  );
  assert.equal(checks, 2);
  assert.deepEqual(visited, ["/api/proofOfWork/issueChallenge"]);
});

test("phase diagnostics expose only a specific code and private log location", () => {
  const marker = randomUUID();
  const dir = "/var/tmp/fixture";
  const error = code => Object.assign(new Error("SQL or delivery details " + marker), { code });
  assert.deepEqual(failureInfo(error("JUDGE_START_FAILED"), "startup", dir), {
    phase: "startup",
    failure: "JUDGE_START_FAILED",
    logFile: dir + "/judge.log"
  });
  assert.deepEqual(failureInfo(error("BACKEND_RESTART_FAILED"), "workflow", dir), {
    phase: "workflow",
    failure: "BACKEND_RESTART_FAILED",
    logFile: dir + "/backend.log"
  });
  assert.deepEqual(failureInfo(error("QUERY_FAILED"), "collection", dir), {
    phase: "collection",
    failure: "QUERY_FAILED"
  });
  assert.deepEqual(failureInfo(error("OTHER"), "evaluation", dir), {
    phase: "evaluation",
    failure: "EVALUATION_FAILED"
  });
  assert.deepEqual(failureInfo(new OwnershipError(marker, 28555), "evaluation", dir), {
    failure: "SOCKET_OWNERSHIP_NOT_PROVEN",
    phase: "evaluation",
    port: 28555
  });
});

test("a failed ownership proof during polling preserves the workflow phase and stops collection", async t => {
  const id = randomUUID(),
    result = {};
  const stack = simulatedStack(scratch(t), id);
  const stop = new AbortController();
  stack.signal = stop.signal;
  const failure = new OwnershipError("fixture", 28700);
  let polls = 0;
  const api = async route => {
    if (route === "problem/createProblem") return { id: 1 };
    if (route === "problem/updateProblemJudgeInfo") return {};
    if (route === "ai/start") return { job: { id } };
    assert.equal(route, "ai/jobDetail");
    polls++;
    stop.abort(failure);
    throw failure;
  };
  await assert.rejects(
    runJob(
      stack,
      api,
      problem("ledger"),
      {
        track: "T4",
        count: 10,
        timeoutMs: 10000,
        adapter: "chat"
      },
      { log: [] },
      result
    ),
    error => error === failure
  );
  assert.equal(result.phase, "workflow");
  assert.equal(polls, 1);
});

test("the execution matrix isolates both builds, enables current settings and records only numeric evidence", async t => {
  const { plans, summarize, validRun } = await import("./execution.mjs");
  const { receiptTotals } = await import("./collect.mjs");
  const checkout = settingsFor("execution", {});
  for (const name of [
    "SHARED_QUALIFICATION",
    "WHOLE_PROGRAM",
    "BUILD_RECEIPTS",
    "VERIFICATION_RECEIPTS",
    "DATASET_SEEDS",
    "REMOTE_PROMOTION",
    "RESULT_BUNDLE"
  ])
    assert.equal(checkout["LLMOJ_AI_" + name], "1");
  assert.equal(checkout.LLMOJ_AI_DEVELOPMENT_CASES, "16");
  const fixture = scratch(t);
  const args = [
    "--tree",
    "/tmp/current",
    "--baseline",
    "/tmp/base",
    "--build",
    "/tmp/current-build",
    "--baseline-build",
    "/tmp/base-build",
    "--dir",
    "/var/tmp/ai-measure",
    "--out",
    path.join(fixture, "summary.json"),
    "--rootfs",
    "/tmp/image",
    "--account",
    "llmoj-dev-judge",
    "--baseline-account",
    "llmoj-dev-base"
  ];
  const row = {
    generations: 4,
    verified: true,
    completed: true,
    activations: 1,
    corpus: { bytes: 42 },
    measurements: { private: "hidden" },
    physical: { programs: 11, isolated: 15, compilers: 3, kills: 0, downloadBytes: 2, downloads: 1 },
    receipts: { operations: 1 },
    storage: {
      uploads: 1,
      uploadBytes: 10,
      downloads: 2,
      downloadBytes: 7,
      copies: 1,
      copyBytes: 30,
      readbacks: 1,
      readbackBytes: 30
    },
    quality: {
      cases: 10,
      targets: 2,
      killed: 2,
      illegalCases: 0,
      differential: 64,
      alternativeAgreement: 10,
      inputValidation: { stable: true },
      referenceRun: { verdict: "Accepted" },
      programs: [{ kind: "wrong", rejected: true, secret: "hidden" }]
    }
  };
  const summary = summarize(row);
  assert.equal(summary.launches, 26);
  assert.equal(summary.compilerCalls, 3);
  assert.deepEqual(summary.storage.download, { requests: 3, bytes: 9 });
  assert.ok(!JSON.stringify(summary).includes("hidden"));
  for (const scenario of ["cold-local", "warm-local", "cold-remote", "warm-remote", "failover"]) {
    const [base, current] = plans([...args, "--scenario", scenario]);
    assert.notEqual(base.dir, current.dir);
    assert.notEqual(base.account, current.account);
    assert.notEqual(base.tree, current.tree);
    for (const plan of [base, current]) {
      assert.equal(plan.cache, scenario.startsWith("warm") ? "warm" : "cold");
      assert.equal(plan.execution, scenario.endsWith("local") ? "local" : "judges");
      assert.equal(plan.timingPreset, "fast");
      assert.equal(plan.problem, "signal");
      assert.ok(!plan.liveFile);
      assert.equal(validRun(summary, plan), scenario !== "failover");
      assert.equal(validRun({ ...summary, workerDeaths: 1, leases: [1, 2] }, plan), scenario === "failover");
      assert.equal(validRun({ ...summary, workerDeaths: 1, leases: [1] }, plan), false);
      assert.equal(validRun({ ...summary, quality: { ...summary.quality, killed: 1 } }, plan), false);
    }
  }
  assert.throws(() => plans([...args, "--scenario", "unknown"]));
  const stack = {
    query: async sql =>
      sql.includes("information_schema")
        ? [{ n: 1 }]
        : [
            { kind: "operation", work: '{"programLaunches":15,"private":"hidden"}' },
            { kind: "storage", legs: { copy: { bytes: 32, requests: 1 } } },
            { kind: "storage", legs: { copy: { bytes: 3, requests: 1 } } }
          ]
  };
  const totals = await receiptTotals(stack, randomUUID());
  assert.deepEqual(totals.storage.copy, { requests: 2, bytes: 35 });
  assert.equal(totals.work.programLaunches, 15);
  assert.ok(!JSON.stringify(totals).includes("hidden"));
  assert.equal(await receiptTotals({ query: async () => [{ n: 0 }] }, randomUUID()), null);
});

test("the disposable worker counts only acknowledged starts and its counters survive one interrupted lease", async t => {
  const { executionCounts, observeLaunches } = await import("../../dev/judge-sampler.mjs");
  const file = path.join(scratch(t), "counters");
  let interrupted = 0;
  const worker = () => {
    const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
    t.after(() => fs.closeSync(fd));
    const launcher = {
      async startSandbox({ strategy }) {
        if (strategy === "bad") throw Error("failed");
        return strategy;
      }
    };
    const children = { spawn: () => ({ pid: 10 }) };
    let downloaded;
    observeLaunches(
      fd,
      launcher,
      children,
      { interceptors: { response: { use: fn => (downloaded = fn) } } },
      true,
      () => interrupted++
    );
    return { launch: strategy => launcher.startSandbox({ strategy }), children, downloaded };
  };
  const first = worker();
  await first.launch("Compiler");
  const before = executionCounts(file);
  await first.launch("Compiler");
  await assert.rejects(first.launch("bad"));
  first.children.spawn("/tmp/fake");
  first.children.spawn("/dir/build/Release/builtin_checker");
  first.downloaded({ config: { method: "get" }, headers: { "content-length": "64" } });
  for (let i = 0; i < 12; i++) await first.launch("UserProgram");
  const next = worker();
  for (let i = 0; i < 15; i++) await next.launch("UserProgram");
  assert.equal(interrupted, 1);
  assert.deepEqual(executionCounts(file, before), {
    programs: 27,
    compilers: 1,
    isolated: 1,
    downloads: 1,
    downloadBytes: 64,
    kills: 1
  });
  fs.truncateSync(file, 1);
  assert.throws(() => executionCounts(file), /INVALID_JUDGE_SAMPLE/);
});

test("both engines use the same tree, paired delays, profile and provenance", async t => {
  const { enginePlans, report, measurements } = await import("./engines.mjs");
  const { answerDelay } = await import("./provider.mjs");
  const { leaseWait } = await import("./collect.mjs");
  const { waitJob } = await import("./site.mjs");
  const { statusMeter } = await import("./observe.mjs");
  const dir = scratch(t);
  const trials = [];
  for (const scenario of ["cold-local", "warm-local", "cold-remote", "warm-remote", "failover"]) {
    const plans = enginePlans([
      "--tree",
      "/tmp/one",
      "--build",
      "/tmp/one-build",
      "--account",
      "llmoj-dev-judge",
      "--rootfs",
      "/tmp/image",
      "--dir",
      "/var/tmp/ai-engines",
      "--out",
      path.join(dir, "profile.json"),
      "--scenario",
      scenario,
      "--seed",
      "5",
      "--repetitions",
      "2"
    ]);
    assert.deepEqual(
      plans.map(p => p.engine),
      ["legacy", "graph", "graph", "legacy"]
    );
    assert.deepEqual(
      plans.map(p => p.delaySeed),
      [5, 5, 6, 6]
    );
    assert.equal(new Set(plans.map(p => p.dir)).size, 4);
    for (const plan of plans) {
      assert.equal(plan.tree, "/tmp/one");
      assert.equal(plan.build, "/tmp/one-build");
      assert.equal(plan.timeScale, 8);
      assert.equal(plan.aiBenchmark, scenario === "failover" ? "failover" : "count");
      assert.equal(plan.execution, scenario.endsWith("local") ? "local" : "judges");
      assert.deepEqual(settingsFor(plan.arm, {}), { ...settingsFor("execution", {}), LLMOJ_AI_ENGINE: plan.engine });
    }
    trials.push(plans);
  }
  const fixture = problem("signal");
  const simulated = responder({ fixture, delaySeed: 5, timeScale: 8 });
  const reply = simulated.request("POST", "/chat/completions", { messages: [{ content: "Generate ONLY std.cpp" }] });
  assert.equal(reply.waitMs, answerDelay(5, "std", fixture.programs.std, 8));
  assert(reply.waitMs >= 1000 && reply.waitMs <= 5000);
  assert.notEqual(answerDelay(6, "std", fixture.programs.std, 8), reply.waitMs);
  const id = randomUUID(),
    other = randomUUID();
  const leases = leaseWait([
    { taskId: id, queuedAt: 1000, startedAt: 1010, endedAt: 1020 },
    { taskId: other, queuedAt: 500, startedAt: 550, endedAt: 600 },
    { taskId: id, startedAt: 1050, endedAt: 1080 }
  ]);
  const operations = remoteOperations(
    [
      { taskId: id },
      { taskId: other },
      { completed: true, completedTaskId: id, attemptId: 4 },
      { completed: true, completedTaskId: other, attemptId: 2 }
    ],
    leases
  );
  assert.deepEqual(
    operations.map(o => o.attemptId),
    [4, 2]
  );
  const meterRows = [];
  const meter = statusMeter(row => meterRows.push(row));
  const { EventEmitter } = await import("node:events");
  const response = Object.assign(new EventEmitter(), { statusCode: 200 });
  const runner = {};
  meter.request({ request: { method: "GET", url: "/api/ai/v2/jobs/" + id }, response });
  const rows = [{ id, revision: 2 }];
  meter.beforeQuery({ query: "SELECT id,revision", queryRunner: runner });
  meter.afterQuery({ queryRunner: runner, rawResults: rows });
  response.emit("finish");
  assert.deepEqual(meterRows, [{ statusPoll: true, selects: 1, bytes: Buffer.byteLength(JSON.stringify(rows)) }]);
  const expected = [{}, { ifRevision: 2 }, { ifRevision: 2 }];
  const answers = [
    { id, revision: 2, engine: "graph", status: "running" },
    { id, revision: 2, unchanged: true },
    { id, revision: 4, engine: "graph", status: "completed" }
  ];
  await waitJob(
    async (route, body, opts) => {
      if (route === "ai/jobDetail") return { job: { id, status: "completed" } };
      assert.equal(opts.method, "GET");
      assert.equal(route, "ai/v2/jobs/" + id);
      assert.deepEqual(body, expected.shift());
      return answers.shift();
    },
    id,
    { engine: "graph", pollMs: 0 }
  );
  assert.equal(expected.length, 0);
  const sample = measurements({
    providerLog: [{ operation: "poll" }],
    statusPolls: [30, 80],
    execution: "judges",
    judgeOperations: operations,
    measurements: { criticalPathMs: 123, complete: true },
    receipts: { operations: 2, work: { freshBuilds: 4 } }
  });
  assert.equal(sample.bytesPerStatusPoll, 55);
  assert.equal(sample.polls, 1);
  assert.equal(sample.freshCompiles, 4);
  assert.equal(sample.queueWaitMs, 90);
  assert.equal(sample.judgeOperations, 2);
  const armRows = trials[2].map(p => ({
    ...sample,
    engine: p.engine,
    seed: p.delaySeed,
    valid: true,
    modelCalls: 10,
    wallMs: p.engine === "graph" ? 800 : 900,
    repetition: p.repetition
  }));
  const checked = report(armRows);
  assert.equal(checked.stats.legacy.criticalPathMs.p95, 123);
  assert.equal(checked.stats.graph.wallMs.median, 800);
  assert.equal(checked.accepted, true);
  armRows[1].wallMs = 999;
  assert.deepEqual(report(armRows).regressions, ["wallMs"]);
  armRows[1].bytesPerStatusPoll = null;
  assert.equal(report(armRows).complete, false);
});

test("private draft and complete authoring use one upload, and the draft grade rejects loss of one sample byte",async()=>{
  const {evaluateDraft}=await import("./evaluate.mjs");
  const {statementOf}=await import("./site.mjs");
  const fixture=problem("ledger");
  for(const track of ["T1","T8"]){
    const request=await prepareJob(async(route,body)=>{
      assert.equal(route,"ai/importPreflight");assert.equal(body.markdown,fixture.markdown);
      assert.equal(body.stageMaterial,true);
      return {materialHandle:"fixture",scope:{unavailable:[]}};
    },fixture,{engine:"graph",track});
    assert.equal(request.action,"import");
    assert.equal(request.materialHandle,"fixture");
    assert.equal(request.markdown,undefined);
    assert.equal(request.workflow,track==="T1"?"draft_only":undefined);
  }
  const current={meta:{isPublic:false},localizedContentsOfAllLocales:statementOf(fixture).localizedContents,samples:structuredClone(fixture.samples),judgeInfo:fixture.judgeInfo};
  const grade=()=>evaluateDraft(async()=>current,fixture,{problemId:12});
  assert.equal((await grade()).verified,true);
  current.samples[0].outputData+=" ";
  assert.equal((await grade()).verified,false);
});

test("all comparison arms approve only the shown allocation once through the owner API", async () => {
  const digest = "c".repeat(64);
  const job = {
    id: randomUUID(),
    status: "failed",
    error: "AI_ALLOCATION_REVIEW_REQUIRED",
    result: {
      allocationReview: {
        reason: "PARTIAL_CREDIT_ALLOCATION",
        digest,
        changes: [{ previousCount: 1, proposedCount: 10 }]
      }
    }
  };
  for (const arm of ["B0", "B1", "defaults", "legacy", "graph", "agent"]) {
    const row = { interventions: 0 };
    let calls = 0;
    const api = async (method, args) => {
      assert.equal(method, "ai/approveAllocation");
      assert.deepEqual(args, { id: job.id, digest });
      calls++;
      return { id: job.id, queued: true };
    };
    const resume = j => reviewAllocation(api, j, { track: "T6", arm }, row, async () => ({ status: "completed" }));
    assert.equal((await resume({ ...job, result: {} })).status, "failed");
    assert.equal((await resume(job)).status, "completed");
    assert.equal((await resume(job)).status, "failed");
    assert.equal(calls, 1);
    assert.deepEqual(row, { interventions: 1, allocationApproved: true });
  }
});

test("solution compiler count is sampled at the exact proof for every engine", async t => {
  const { solutionCompilers } = await import("./run.mjs");
  const dir = scratch(t),
    file = path.join(dir, "scheduler");
  const counts = Buffer.alloc(48);
  const update = n => {
    counts.writeDoubleLE(n, 8);
    fs.writeFileSync(file, counts);
  };
  const events = [];
  const observer = subscriber(
    e => events.push(e),
    () => {},
    file
  );
  const before = { compilers: 2 };
  update(5);
  observer.afterUpdate({
    metadata: { tableName: "ai_job" },
    entity: {
      step: "testdata.candidate-qualified",
      state: { workflow: { candidates: [{ role: "novel", status: "qualified" }] } }
    }
  });
  update(6);
  observer.afterUpdate({
    metadata: { tableName: "ai_job" },
    entity: { state: { solutionResult: { verdict: "passed", samples: 1, assurance: "independent-small" } } }
  });
  const queryRunner = { isTransactionActive: true };
  const receipt = {
    kind: "qualification",
    operationId: "q",
    attemptId: "a",
    outcome: "pass",
    counters: { cases: 5, passed: 5 }
  };
  observer.afterInsert({
    metadata: { tableName: "ai_verification_receipt" },
    entity: { ...receipt, kind: "proof.qualification", summary: { kind: "proof", receipt } },
    queryRunner
  });
  update(7);
  queryRunner.isTransactionActive = false;
  observer.afterTransactionCommit({ queryRunner });
  update(11);
  const end = { compilers: 9 };
  assert.deepEqual(
    events.map(e => solutionCompilers(e.compilerCount, before, end)),
    [3, 4, 5]
  );
  assert.equal(solutionCompilers(null, before, end), null);
  assert.equal(solutionCompilers(12, before, end), null);
});
