const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { solver, brute, validator, generator, oracle } = require("./ai-solution.fixture.cjs");

const { AiOperationEntity, AiSessionEntity } = require("./operation/operation.entity.ts");
const { AiVerificationReceiptEntity } = require("./ai-verification-receipt.entity.ts");

const { AI_RUNNER_CAPABILITIES } = require("@libreoj/judge-protocol");
const { examples, labelQuestions } = require("./verification/examples.ts");
const { goalEstimate } = require("./verification/goals-schema.ts");
const { repairsFor } = require("./verification/goals-plan.ts");
const claims = [
  { subtask: 1, input: "1\n", answer: "2\n", illegal: "101\n", reason: "x must not exceed 100", whitespace: "tokens" }
];
const labels = (cases = claims, sample = cases === claims ? "2\n" : undefined) =>
  labelQuestions(cases, { goal: "data" }, sample).map(({ question, accept }) => ({
    id: question.id,
    accepted: accept ? "yes" : "no",
    reason: "By the integer interval"
  }));
const reviewed = {
  subtask: 1,
  input: "2\n",
  boundary: "100\n",
  invalidInput: "-4\n",
  whitespace: "tokens",
  answer: "4\n",
  alternative: " 4\n",
  invalidOutput: "8\n"
};
const choice = { problemId: 23, expectedOwnerId: 7, goal: "data", expectedRevision: "1." + "a".repeat(64) };
const draft = (by, head, patch = {}) => ({
  name: "submit_artifacts",
  args: {
    manifest: head,
    algorithm: "Method " + by,
    invariants: "Reads one integer, then doubles it",
    files: patch.labels
      ? undefined
      : (by === "verifier"
          ? [
              ["quality-oracle", oracle],
              ["quality-small-make", generator]
            ]
          : [
              ["validator", validator],
              ["std", solver]
            ]
        ).map(([name, code]) => ({ name, code })),
    ...(by === "verifier" &&
      !patch.labels &&
      (!patch.files || patch.targets) && { cases: claims, smallInputStrategy: "Small legal integers" }),
    ...patch
  }
});
async function fixture(t, execution) {
  const s = await require("./ai-goals.fixture.cjs").goalFixture(t, choice, execution);
  s.respond = ({ by, context, body }) =>
    draft(
      by,
      context.workspaceHead,
      JSON.stringify(body).includes("proposal alternative.") ? { labels: labels() } : {}
    );
  return s;
}
test("statement-only estimate binds all sessions, shareable DTO, optional controls, and the exact baseline", async t => {
  const s = await fixture(t);
  const { api, user, base } = s;
  for (const goal of ["data", "validator", "checker"]) {
    const input = { ...base, goal };
    const v = await api.estimate(user, input);
    assert.deepEqual(v, await api.estimate(user, input));
    assert.deepEqual(v.reviewedSubtasks, []);
    assert.equal(v.price, null);
    assert.equal(v.models[0].mode, "action");
    assert(v.requires.includes("semanticControls"));
    assert.equal(v.requires.includes("smallGeneratorSearch"), goal === "data");
    assert.equal(v.requires.includes("searchBatches"), goal === "data");
    assert.equal(v.generations.minimum, goal === "data" ? 4 : 3);
  }
  s.problem.judgeInfo.subtasks = [{ points: 100, testcases: [] }];
  const manual = await api.estimate(user, { ...base, controls: [reviewed] });
  assert.deepEqual(manual.reviewedSubtasks, [1]);
  assert.equal(manual.generations.ordinary, 3);
  assert.equal(manual.review, "candidate");
  s.problem.judgeInfo.subtasks = [{ points: 100, testcases: Array(70).fill({ inputFile: "a", outputFile: "b" }) }];
  const req = { ...base, goal: "strengthen" };
  const v = await api.estimate(user, req);
  assert.equal(v.cases, 74);
  assert.equal(s.requests.length, 0);
  assert.equal(s.owner.length, 0);
  s.problem.judgeInfo.timeLimit++;
  await assert.rejects(
    api.start(user, { ...req, optIn: true, scopeDigest: v.scopeDigest, clientOperationId: randomUUID() }),
    e => e.getStatus() === 409
  );
});

test("review of the first inferred subtask leaves room for blind labels on the second", async t => {
  const s = await fixture(t);
  const data = { ...s.base, controls: [reviewed] };
  assert.equal((await s.api.estimate(s.user, data)).generations.minimum, 4);
  s.site.jobRequests = 3;
  await assert.rejects(s.api.estimate(s.user, data), /AI_BUDGET_EXCEEDED/);
  const input = { ...data, goal: "validator" };
  const estimate = await s.api.estimate(s.user, input);
  assert.deepEqual(
    estimate.models.map(m => m.role),
    ["validator", "oracle", "alternative"]
  );
  const j = await s.start(input);
  const second = { ...claims[0], subtask: 2 };
  s.respond = ({ by, context, body }) => {
    if (JSON.stringify(body).includes("proposal alternative.")) {
      const ask = JSON.parse(body.messages.find(m => m.content.startsWith('{"classify"')).content);
      assert.deepEqual([...new Set(ask.classify.map(item => item.subtask))], [2]);
      return draft(by, context.workspaceHead, { labels: labels([second]) });
    }
    return draft(by, context.workspaceHead, by === "verifier" ? { cases: [...claims, second] } : {});
  };
  await s.execute(j);
  assert.equal(s.requests.length, 3);
  assert.equal(j.state.verificationReport.state, "pass");
});

test("real session and helper controls seal privately, retain evidence and recheck access", async t => {
  const s = await fixture(t);
  const j = await s.start({ ...s.base, goal: "validator" });
  require("./ai-workflow-state.ts").workflowState(j.state).contract = {
    available: [AI_RUNNER_CAPABILITIES],
    value: j.input.task.contract,
    status: "verified"
  };
  await s.execute(j);
  assert.equal(s.f.calls.localFrames.filter(frame => frame.operation === "replay").length, 3);
  assert.equal(s.f.calls.compiled.filter(source => source === validator).length, 1);
  const report = await s.goals.report(s.user, j.id);
  assert.equal(report.report.state, "pass");
  assert.equal(report.report.helper.source, validator);
  assert(s.f.calls.localFrames.some(frame => frame.operation === "controls"));
  assert.deepEqual(report.repairs, []);
  assert.equal(s.rows(AiSessionEntity).length, 3);
  assert(s.rows(AiOperationEntity).some(op => op.kind === "seal" && op.status === "completed"));
  assert(s.rows(AiVerificationReceiptEntity).some(r => r.kind === "operation"));
  assert.deepEqual(report.report.obligations.find(o => o.id === "validatorControls").evidence.sort(), [
    "derived",
    "independent",
    "samples"
  ]);
  assert(!JSON.stringify(s.requests.slice(0, 2)).includes("101\\n"));
  assert(!JSON.stringify(report).includes("101\\n"));
  s.denied = true;
  await assert.rejects(s.goals.report(s.user, j.id), /denied/);
});

for (const variant of [
  "on public samples",
  "without samples",
  "after allocation approval on strengthen",
  "queued data",
  "after scoring approval",
  "after a worker crash",
  "after a survivor with an unchanged generator",
  "after repeated target rejection"
])
  test(
    "a coherent proposal, blind evidence and three-way agreement using the registered sessions and operations " +
      variant,
    async t => {
      const reviewedOnly = variant === "without samples",
        strengthen = variant.endsWith("strengthen");
      const queued = strengthen || variant === "queued data";
      const s = await fixture(t, queued ? "judges" : "local");
      if (queued) {
        s.problem.judgeInfo.hiddenSamples = [];
      }
      if (reviewedOnly) s.problem.samples = [];
      if (strengthen) {
        const { ProblemFileEntity } = require("../problem/problem-file.entity.ts");
        s.problem.judgeInfo.subtasks = [
          { points: 100, scoringType: "Sum", testcases: [{ inputFile: "prior.in", outputFile: "prior.out" }] }
        ];
        for (const [filename, value] of [
          ["prior.in", "2\n"],
          ["prior.out", "4\n"]
        ]) {
          const uuid = randomUUID();
          s.rows(ProblemFileEntity).push({ uuid, problemId: 23, filename, type: "TestData" });
          s.uploads.set(uuid, Buffer.from(value));
        }
        s.files.getContentHashes = async ids => Object.fromEntries(ids.map(id => [id, null]));
        s.files.getFileSizes = async ids => ids.map(id => s.uploads.get(id).length);
      }
      const j = await s.start({
        ...s.base,
        ...(reviewedOnly && { controls: [reviewed] }),
        ...(strengthen && { goal: "strengthen", count: 10 })
      });
      s.respond = ({ by, context, body }) => {
        const single = (name, code) => [{ name, code }];
        if (by === "solver")
          return draft(by, context.workspaceHead, {
            files: [...single("std", solver), ...single("make", generator), ...single("validator", validator)],
            subtasks: [{ id: 1, points: 100, constraints: "integer in [1,100]" }]
          });
        if (!JSON.stringify(body).includes("proposal alternative."))
          return draft(by, context.workspaceHead, {
            files: [
              ...draft(by, context.workspaceHead).args.files,
              ...single("quality-challenge-0", brute + " // mutant"),
              ...(queued && !strengthen ? single("quality-challenge-1", brute + " // other") : [])
            ],
            targets: [
              {
                family: reviewedOnly ? "range" : "endpoint",
                algorithm: "Off by one",
                reason: "Fails on the maximum",
                subtasks: [1],
                construction: "x=100"
              },
              ...(queued && !strengthen
                ? [
                    {
                      family: "state",
                      algorithm: "Miss an update",
                      reason: "Fails on an extra update",
                      subtasks: [1],
                      construction: "x=99"
                    }
                  ]
                : [])
            ]
          });
        if (JSON.stringify(body).includes("proposal alternative."))
          return draft(
            by,
            context.workspaceHead,
            body.messages.some(m => m.content.startsWith('{"classify"'))
              ? { labels: labels() }
              : {
                  algorithm: "Double by shifting",
                  files: single("quality-alt-0", brute)
                }
          );
        return draft(by, context.workspaceHead);
      };
      if (variant === "after a survivor with an unchanged generator") {
        const { AiError } = require("./ai.types.ts");
        const { admitDataset, drawValues } = require("./ai-dataset.ts");
        const old = process.env.HYHOJ_AI_STATE_DIR;
        process.env.HYHOJ_AI_STATE_DIR = s.f.root;
        t.after(() => {
          if (old === undefined) delete process.env.HYHOJ_AI_STATE_DIR;
          else process.env.HYHOJ_AI_STATE_DIR = old;
        });
        s.db.manager.exists = async () => false;
        const reply = s.respond;
        s.respond = ask => {
          if (s.requests.length <= 4) return reply(ask);
          assert.equal(ask.by, "solver");
          const notice = JSON.parse(ask.body.messages.find(m => m.content.startsWith('{"replaceOnly"')).content);
          assert.equal(notice.replaceOnly, "make");
          return draft(ask.by, ask.context.workspaceHead, { files: [{ name: "make", code: generator }] });
        };
        const values = [];
        const work = async () => {
          assert.equal(j.state.makeCode, generator);
          require("./ai-workflow-state.ts").workflowState(j.state).contract = { available: [AI_RUNNER_CAPABILITIES] };
          await admitDataset(s.db, j, async () => s.user);
          const { caseValues } = await drawValues(s.db.manager, {
            jobId: j.id,
            dataset: j.state.dataset,
            cases: [{ subtask: 1, seed: 3 }],
            quality: { challenges: [{ subtasks: [1] }], fuzzCases: [], extraAttempts: 1 }
          });
          values.push(caseValues["search:1:1000000000"][0]);
          if (values.length === 1)
            throw Object.assign(new AiError("SANDBOX_GENERATION_FAILED"), {
              failure: { kind: "challenge_survived", role: "quality-challenge-0", search: { stoppedBy: "budget" } }
            });
        };
        await s.execute(j, work);
        assert.equal(values.length, 2);
        assert.notEqual(values[0], values[1]);
        assert.equal(j.state.datasetRevision, 2);
        assert.equal(s.requests.length, 5);
        assert.equal(j.state.verificationCorrections[0].redraw, true);
        return;
      }
      if (variant === "after repeated target rejection") {
        const { AiError } = require("./ai.types.ts");
        const marker = randomUUID();
        const original = s.respond;
        s.respond = ask => {
          if (s.requests.length <= 4) return original(ask);
          assert.equal(ask.by, "verifier");
          assert(!JSON.stringify(ask.body).includes(marker));
          return draft(ask.by, ask.context.workspaceHead, {
            files: [{ name: "quality-challenge-0", code: brute + " // still defective" }]
          });
        };
        let checks = 0;
        await assert.rejects(
          s.execute(j, async () => {
            checks++;
            const failure = {
              kind: "invalid_challenge",
              role: "quality-challenge-0",
              summary: marker,
              artifacts: [{ preview: marker }]
            };
            throw Object.assign(new AiError("SANDBOX_GENERATION_FAILED"), { failure });
          }),
          e => e.code === "AI_REVIEW_REQUIRED"
        );
        assert.equal(checks, 2);
        assert.equal(s.requests.length, 5);
        assert.equal(j.state.verificationFailure.file, "quality-challenge-0");
        assert.deepEqual(j.state.verificationReport.obligations, [
          { id: "challenge", outcome: "fail", missing: "quality-challenge-0-invalid-challenge", evidence: ["derived"] }
        ]);
        assert(!JSON.stringify(j.state.verificationReport).includes(marker));
        return;
      }
      if (queued) {
        await packageThroughQueue(t, s, j, strengthen);
        return;
      }
      if (variant === "after scoring approval" || variant === "after a worker crash") {
        const { AiError } = require("./ai.types.ts");
        const { RejectedTarget } = require("./ai-check-receipts.ts");
        const crash = variant.endsWith("crash");
        const cause = crash ? "JOB_LEASE_LOST" : "AI_SCORING_REVIEW_REQUIRED";
        await assert.rejects(
          s.execute(j, async () => {
            if (!crash) j.state.scoringReview = { currentDigest: "b".repeat(64), proposedDigest: "c".repeat(64) };
            throw new AiError(cause);
          }),
          e => e.code === cause
        );
        assert.equal(s.requests.length, 4);
        await require("./ai-goals.fixture.cjs").reclaim(s, j, crash ? null : cause);
        s.respond = ({ by, body, context }) => {
          assert.equal(by, "verifier");
          const notice = JSON.parse(body.messages.find(m => m.content.startsWith('{"replaceOnly"')).content);
          assert.equal(notice.replaceOnly, "quality-challenge-0");
          assert.equal(notice.obligations.reason, "near-constant-output");
          assert(!JSON.stringify(body).includes("PRIVATE_SOLUTION"));
          return draft(by, context.workspaceHead, {
            files: [{ name: "quality-challenge-0", code: brute + " // repaired" }]
          });
        };
        let runs = 0;
        await s.execute(j, async () => {
          if (!runs++) {
            assert.equal(s.requests.length, 4);
            throw new RejectedTarget("quality-challenge-0", "near-constant-output");
          }
          assert.equal(j.state.qualityArtifacts.challenges[0].code, brute + " // repaired");
        });
        assert.equal(runs, 2);
        assert.equal(s.requests.length, 5);
        assert.deepEqual(
          s.rows(AiSessionEntity).map(row => row.spent.modelTurns),
          [1, 2, 2]
        );
        return;
      }
      let called = 0;
      await s.execute(j, async () => {
        called++;
        assert.equal(j.state.stdCode, solver);
        assert.equal(j.state.qualityArtifacts.oracleCode, oracle);
        assert.equal(j.state.qualityArtifacts.alternatives[0].code, brute);
        assert(!j.state.testdataManifestId);
        const { currentVerification } = require("./verification/goals-job.ts");
        const { prepareOfficial, finish } = require("./verification/official.ts");
        const { verifyPackage } = require("./verification/package-proof.ts");
        const ctx = currentVerification();
        const { graph } = ctx;
        await graph.plan();
        await graph.plan(true);
        const { requestFor } = require("./ai-runner-contract.fixture.cjs");
        const { workflowState } = require("./ai-workflow-state.ts");
        workflowState(j.state).contract = { available: [AI_RUNNER_CAPABILITIES] };
        const { admitDataset } = require("./ai-dataset.ts");
        const previous = process.env.HYHOJ_AI_STATE_DIR;
        process.env.HYHOJ_AI_STATE_DIR = s.f.root;
        t.after(() => {
          if (previous === undefined) delete process.env.HYHOJ_AI_STATE_DIR;
          else process.env.HYHOJ_AI_STATE_DIR = previous;
        });
        s.db.manager.exists = async () => false;
        const head = s.owner[0].state.workspace;
        assert(head);
        assert.deepEqual(j.state.workspace, head);
        const before = { ...j, state: require("./graph/state.ts").compactState(j) };
        if (reviewedOnly) delete before.state.workspace;
        else before.state.workspace = { ...head, digest: "a".repeat(64) };
        await admitDataset(s.db, before, async () => s.user);
        Object.assign(j.state, { dataset: before.state.dataset, datasetRevision: before.state.datasetRevision });
        assert.deepEqual(s.owner[0].state.workspace, head);
        const node = { name: "head.probe", kind: "judge", role: "report", basis: "head", parents: [] };
        await assert.rejects(
          graph.runner.operations.enqueue(graph.runner.run, {
            ...graph.runner.plan(node),
            workspaceHead: "b".repeat(64)
          }),
          e => e.code === "WORKSPACE_CONFLICT"
        );
        const request = {
          ...requestFor("generate"),
          ...(reviewedOnly && { samples: [] }),
          jobId: j.id,
          stdCode: j.state.stdCode,
          makeCode: j.state.makeCode,
          validatorCode: validator,
          checker: { type: "tokens", caseSensitive: true },
          buildReceipts: { version: 1 },
          verification: { version: 1, task: "a".repeat(64) },
          boundaryCases: [
            { subtask: 1, seed: 1, family: "minimum" },
            { subtask: 1, seed: 2, family: "maximum" }
          ]
        };
        Object.assign(request.quality, j.state.qualityArtifacts, {
          oracleDomain: { maxBytes: 1048576, method: "direct", description: "small integers" }
        });

        s.f.calls.legal = input =>
          /^\s*\d+\s*$/.test(input) && Number(input) > 0 && Number(input) <= 1000 && Number(input) !== 101;
        s.f.calls.transform = (role, out, input) => {
          if (role === "make") return String(500 + Number(input.split(" ")[1])) + "\n";
          if (role === "quality-small-make") return String(10 + Number(input.split(" ")[1])) + "\n";
          if (role === "quality-challenge-0")
            return Number(input) === 505 || (reviewedOnly && Number(input) === 100)
              ? "wrong\n"
              : String(2 * Number(input)) + "\n";
          return out;
        };
        const prepared = await prepareOfficial(ctx, request);
        if (reviewedOnly) {
          assert.equal(prepared.plan.corroboration.cases.length, 2);
          assert.equal(prepared.plan.corroboration.solutions.length, 3);
        }
        const result = await graph.execution.run(
          j,
          request,
          async () => {},
          async () => {}
        );
        await graph.value(
          "final",
          "report",
          Buffer.from(JSON.stringify({ result })),
          [{ input: graph.links.plan, purpose: "plan" }],
          "judge"
        );
        await finish(ctx, prepared, { request, result });
        const baseline = j.input.verification.baseline;
        assert(j.state.verificationProof.final);
        assert.equal(j.state.verificationProof.clock, "datetime");
        delete j.state.verificationProof.clock;
        await assert.rejects(verifyPackage(s.db.manager, j, baseline));
        j.state.verificationProof.clock = "datetime";
        assert.deepEqual(j.state.graphLinks.verified, j.state.verificationProof.output);
        await verifyPackage(s.db.manager, j, baseline);
        assert.equal(j.state.verificationReport.state, "pass");
        assert(!j.state.verificationReport.obligations.some(o => o.id === "performance"));
        assert(j.state.verificationReport.uncoveredFamilies.includes("complexity"));
        // Only the range control exposes the same edit in the verified reference.
        assert(j.state.verificationReport.uncoveredFamilies.includes("endpoint"));
        assert.equal(j.state.verificationReport.targets[0].unknown, 0);
        assert.equal(j.state.verificationReport.targets[0].familyVerified, reviewedOnly);
        assert.equal(j.state.verificationReport.uncoveredFamilies.includes("range"), !reviewedOnly);
        assert.deepEqual(j.state.verificationReport.obligations.find(o => o.id === "checkerControls").evidence, [
          "derived",
          reviewedOnly ? "reviewed" : "samples"
        ]);
        assert.deepEqual(
          j.state.verificationReport.targets.map(t => t.kills),
          [1]
        );
        await assert.rejects(verifyPackage(s.db.manager, j, "b".repeat(64)));
        s.rows(AiVerificationReceiptEntity).find(r => r.id === j.state.verificationProof.pins[0].id).expiresAt =
          new Date(0);
        await assert.rejects(verifyPackage(s.db.manager, j, baseline));
      });
      assert.equal(called, 1);
      assert.equal(s.requests.length, reviewedOnly ? 3 : 4);
      assert.equal(s.rows(AiSessionEntity).length, 3);
      assert(!JSON.stringify(s.requests.slice(1)).includes("PRIVATE_SOLUTION"));
      assert(!JSON.stringify(s.requests.slice(2)).includes("x must not exceed"));
    }
  );

test("independent claims cannot overrule reviewed rows, trusted samples or missing evidence", () => {
  const spec = {
    choice,
    scope: { checker: { type: "tokens", caseSensitive: true } },
    subtasks: [1],
    samples: [{ inputData: "2\n", outputData: "4\n" }],
    std: solver,
    oracle
  };
  assert.throws(
    () => examples(spec),
    e => e.missing === "independent-example"
  );
  assert.throws(
    () => examples({ ...spec, independent: [{ ...claims[0], illegal: "2\n" }] }),
    e => e.missing === "conflicting-examples"
  );
  const combined = examples({
    ...spec,
    subtasks: [1, 2],
    alternative: brute,
    labels: labels([{ ...claims[0], subtask: 2 }]),
    choice: { ...choice, controls: [reviewed] },
    independent: [{ ...claims[0], subtask: 2 }]
  });
  assert.deepEqual(combined.corroboration.subtasks, [1, 2]);
  assert(combined.sources.includes("reviewed"));
  assert(combined.fixtures.some(f => f.label === "excess"));
});
test("repair does not accept prior input from the browser or an unowned, pending or unattributed failure", () => {
  const body = { ...choice, goal: "repair", repair: { id: randomUUID(), revision: 2, artifact: "validator" } };
  assert.throws(() => goalEstimate.parse({ ...body, count: 20 }));
  assert.throws(() => goalEstimate.parse({ ...body, controls: [reviewed] }));
  const job = {
    status: "failed",
    state: {
      verificationFailure: {
        file: "validator",
        owner: "validator",
        role: "validator",
        kind: "controls",
        source: "abc"
      },
      verificationInputs: {}
    },
    input: { verification: { helper: {} } }
  };
  assert.deepEqual(repairsFor(job), ["validator"]);
  job.status = "running";
  assert.deepEqual(repairsFor(job), []);
  job.status = "failed";
  job.input.verification.helper.validator = "authored";
  assert.deepEqual(repairsFor(job), []);
});
test("disagreement on an independent legal input leaves the helper inconclusive", async t => {
  const s = await fixture(t);
  const j = await s.start({ ...s.base, goal: "validator" });
  s.f.calls.transform = (role, answer) => (role === "quality-alt-0" ? "different\n" : answer);
  await assert.rejects(s.execute(j), e => e.code === "AI_REVIEW_REQUIRED");
  assert.equal(j.state.verificationReport.state, "inconclusive");
  assert.equal(j.state.verificationReport.obligations.find(o => o.id === "validatorControls").outcome, "inconclusive");
  assert(!j.state.graphLinks?.seal);
  assert.deepEqual(repairsFor(j), []);
});
test("a retained manual program cannot be rewritten or returned as model source", async t => {
  const s = await fixture(t);
  const { ProblemFileEntity } = require("../problem/problem-file.entity.ts");
  const uuid = randomUUID();
  s.rows(ProblemFileEntity).push({ uuid, problemId: 23, filename: "validator.cpp", type: "TestData" });
  s.uploads.set(uuid, Buffer.from(validator + " // MANUAL_MARKER"));
  s.respond = ({ by, context, body }) =>
    by === "verifier"
      ? draft(
          by,
          context.workspaceHead,
          JSON.stringify(body).includes("proposal alternative.") ? { labels: labels() } : {}
        )
      : draft(by, context.workspaceHead, { files: [{ name: "std", code: solver }] });
  const j = await s.start({ ...s.base, goal: "validator" });
  await s.execute(j);
  const view = await s.goals.report(s.user, j.id);
  assert.equal(view.report.state, "pass");
  assert.equal(view.report.helper, null);
  assert(!JSON.stringify(s.requests).includes("MANUAL_MARKER"));
  assert(!JSON.stringify(view).includes("MANUAL_MARKER"));
  assert.equal(s.uploads.get(uuid).toString(), validator + " // MANUAL_MARKER");
});
test("a repair request reuses the original private control set without exposing its inputs", async t => {
  const s = await fixture(t);
  const j = await s.start({ ...s.base, goal: "validator", controls: [reviewed] });
  j.status = "failed";
  j.state.verificationInputs = {};
  j.state.verificationFailure = {
    file: "validator",
    owner: "validator",
    role: "validator",
    source: "1".repeat(64),
    kind: "controls"
  };
  const choice = { ...s.base, goal: "repair", repair: { id: j.id, revision: j.revision, artifact: "validator" } };
  const view = await s.api.estimate(s.user, choice);
  assert.deepEqual(view.reviewedSubtasks, [1]);
  assert(!JSON.stringify(view).includes("invalidInput"));
  await assert.rejects(s.api.estimate(s.user, { ...choice, count: 5 }));
  await assert.rejects(s.api.estimate(s.user, { ...choice, controls: [] }));
  j.revision++;
  await assert.rejects(s.api.estimate(s.user, choice));
});
test("one attributable negative control repairs just the validator with a projected notice", async t => {
  const s = await fixture(t);
  s.problem.judgeInfo.subtasks = [{ points: 100, testcases: [] }];
  const legal = s.f.calls.legal;
  s.f.calls.legal = () => true;
  let notice,
    turns = 0;
  s.respond = ({ context, body }) => {
    turns++;
    if (turns === 2) {
      notice = body.messages
        .map(m => m.content)
        .filter(c => c.includes("replaceOnly"))
        .at(-1);
      s.f.calls.legal = legal;
    }
    return draft("validator", context.workspaceHead, {
      files: [{ name: "validator", code: turns === 1 ? "int main(){return 0;}" : validator }]
    });
  };
  const job = await s.start({ ...s.base, goal: "validator", controls: [reviewed] });
  await s.execute(job);
  assert.equal(turns, 2);
  const correction = JSON.parse(notice);
  assert.equal(correction.replaceOnly, "validator");
  assert.deepEqual(correction.obligations.repair, ["validatorControls"]);
  assert(!notice.includes("invalidInput") && !notice.includes("-4\\n"));
  assert.equal(job.state.verificationReport.state, "pass");
  assert.equal(job.state.verificationCorrections.length, 1);
  assert.equal(s.rows(AiSessionEntity).length, 1);
});

test("a blind classifier receives no labels or reasons and a disputed input stays inconclusive", async t => {
  const s = await fixture(t);
  const j = await s.start({ ...s.base, goal: "validator" });
  let blind;
  s.respond = ({ by, body, context }) => {
    if (!JSON.stringify(body).includes("proposal alternative.")) return draft(by, context.workspaceHead);
    blind = JSON.stringify(body);
    return draft(by, context.workspaceHead, { labels: labels().map(v => ({ ...v, accepted: "yes" })) });
  };
  await assert.rejects(s.execute(j), e => e.code === "AI_REVIEW_REQUIRED");
  assert(blind.includes("classify") && !blind.includes("x must not exceed") && !blind.includes("PRIVATE_SOLUTION"));
  assert.equal(j.state.verificationReport.obligations[0].missing, "subtask-1-illegal");
  assert.equal(j.state.verificationReport.state, "inconclusive");
  assert(!j.state.graphLinks.seal);
});
test("a strict validator cannot settle whitespace legality without an independent label on the exact bytes", async t => {
  const s = await fixture(t);
  const j = await s.start({ ...s.base, goal: "validator" });
  const respond = s.respond;
  let bytes;
  s.respond = ask => {
    const answer = respond(ask);
    if (answer.args.labels) {
      const state = ask.body.messages.map(m => m.content).find(m => m.startsWith('{"classify"'));
      const example = JSON.parse(state).classify.find(c => c.input.includes("\t"));
      bytes = example?.input;
    } else if (answer.args.cases) answer.args.cases = claims.map(c => ({ ...c, whitespace: "strict" }));
    return answer;
  };
  s.f.calls.legal = input => /^\d+\n$/.test(input) && Number(input) <= 100;
  await assert.rejects(s.execute(j), e => e.code === "AI_REVIEW_REQUIRED");
  assert.equal(bytes, " \t2 \r\n");
  assert.equal(j.state.verificationReport.obligations[0].missing, "subtask-1-whitespace");
  assert.equal(j.state.verificationReport.state, "inconclusive");
  assert(!j.state.graphLinks.seal);
});
test("both independent labels must agree for alternate and wrong outputs", () => {
  const cases = [{ ...claims[0], alternative: "2 ", invalid: "wrong" }];
  const spec = {
    choice,
    scope: { checkerCode: "private" },
    subtasks: [1],
    samples: [],
    std: solver,
    oracle,
    alternative: brute,
    independent: cases
  };
  for (const kind of ["alternative", "invalid", "whitespace"]) {
    const id = labelQuestions(cases, choice).find(c => c.kind === kind).question.id;
    assert.throws(
      () => examples({ ...spec, labels: labels(cases).map(v => (v.id === id ? { ...v, accepted: "uncertain" } : v)) }),
      e => e.missing === "subtask-1-" + kind
    );
  }
});
test("reviewed answers and different unlabelled boundaries require all three runs even without samples", () => {
  const spec = {
    choice: { ...choice, controls: [reviewed] },
    scope: { checker: { type: "tokens", caseSensitive: true } },
    subtasks: [1],
    samples: [],
    std: solver,
    oracle,
    alternative: brute
  };
  const a = examples(spec);
  assert.deepEqual(
    a.corroboration.solutions.map(x => x.source),
    [solver, oracle, brute]
  );
  assert.equal(Buffer.from(a.controlCases[0].item.answer, "base64").toString(), reviewed.answer);
  assert.equal(a.controlCases[1].item.reference, true);
  assert.equal(a.corroboration.cases.length, 2);
  const { aiRequirements } = require("../judge/ai-requirements.ts");
  assert(
    aiRequirements({ operation: "controls", controls: { items: a.controlCases.map(c => c.item) } }).includes(
      "ai:verifiedTargets:1"
    )
  );
});
test("repair preserves strengthening, the original comparison selection and baseline", async t => {
  const s = await fixture(t);
  s.problem.judgeInfo.subtasks = [{ points: 100, testcases: [{ inputFile: "before", outputFile: "expected" }] }];
  const old = await s.start({ ...s.base, goal: "strengthen", count: 11, candidateSubmissionIds: [7] });
  old.status = "failed";
  old.state.holdoutExclusion = { version: 1, retired: ["e".repeat(64)] };
  old.state.verificationInputs = {};
  old.state.verificationFailure = {
    file: "quality-small-make",
    role: "generator",
    owner: "oracle",
    kind: "compile",
    source: "a".repeat(64)
  };
  assert.deepEqual(repairsFor(old), []);
  Object.assign(old.state.verificationFailure, { file: "make", owner: "solution" });
  const input = { ...s.base, goal: "repair", repair: { id: old.id, revision: old.revision, artifact: "generator" } };
  await assert.rejects(s.api.estimate(s.user, { ...input, candidateSubmissionIds: [14] }));
  const next = await s.start(input);
  assert.deepEqual(next.input.candidateSubmissionIds, [7]);
  assert.equal(next.input.verification.baseline, old.input.verification.baseline);
  assert.equal(next.input.count, 11);
  assert.deepEqual(next.state.holdoutExclusion, old.state.holdoutExclusion);
  const { verificationPolicy } = require("./verification/policy.ts");
  const policy = verificationPolicy("repair", "Traditional", {
    artifact: "generator",
    restoring: "strengthen",
    review: true
  });
  assert.equal(next.input.policy.verifier, policy.digest);
  assert(policy.obligations.some(o => o.id === "existing"));
});
test("official answer corroboration is inconclusive on a mismatched alternative", async t => {
  await fixture(t);
  const state = {
    choice: { ...choice, controls: [reviewed] },
    scope: { checker: { type: "tokens", caseSensitive: true } },
    subtasks: [1],
    samples: [],
    std: solver,
    oracle,
    alternative: brute
  };
  const pack = examples(state).corroboration;
  const missing = require("./verification/coverage.ts").inspectPackage(state.scope, pack, [], "proposed");
  assert.equal(missing.confirmed, 0);
  assert(missing.missing.includes("agreement"));
});
test("empty negative examples and automatically derived float tolerances", () => {
  const { reviewedControls } = require("./verification/goals-schema.ts");
  const s = goalEstimate.parse({ ...choice, controls: [{ ...reviewed, invalidInput: "", invalidOutput: "" }] });
  const examples = reviewedControls(s, "floats", 6);
  for (const label of ["absolute", "relative"])
    assert.deepEqual(
      examples.filter(f => f.label === label).map(f => f.expected),
      [100, 0]
    );
  for (const kind of ["validator", "checker"])
    assert(
      examples.some(
        f =>
          f.item.kind === kind &&
          (f.label === "semantic" || f.semantic) &&
          (kind === "validator" ? f.item.input : f.item.actual) === ""
      )
    );
});
test("reauthorization at delivery reads verification scope from the current row", async () => {
  const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
  const coordinator = Object.create(AiJobCoordinator.prototype);
  coordinator.jobs = {
    findOne: async options => ({
      ownerId: 1,
      action: "testdata",
      status: "running",
      input: options.select.input ? { verification: { goal: "strengthen" } } : undefined
    })
  };
  coordinator.db = { getRepository: () => ({ findOneBy: async () => ({ id: 1 }) }) };
  coordinator.requirePrivilege = async () => {};
  coordinator.privileges = { permissionDecision: async () => true };
  coordinator.assertEvidenceRead = async () => {
    throw new Error("revoked");
  };
  await assert.rejects(coordinator.assertJob({ id: randomUUID() }), /revoked/);
});

test("mandatory provenance is checked at estimate and survives graph admission", async t => {
  const s = await fixture(t);
  const choice = s.base;
  s.config.sourcePolicy = "required";
  await assert.rejects(s.api.estimate(s.user, choice), e => e.response.error === "SEARCH_NOT_CONFIGURED");
  s.config.search = { type: "mcp", baseUrl: "https://example.invalid", apiKey: randomUUID() };
  const estimate = await s.api.estimate(s.user, choice);
  assert.deepEqual(estimate.obligations.slice(0, 2), ["snapshot", "source"]);
  assert.equal(estimate.models[0].role, "source");
  assert.equal(estimate.generations.maximum, 11);
  const job = await s.start(choice);
  assert.deepEqual(job.input.task.obligations, estimate.obligations);
  const { NodeRunner } = require("./graph/runner.ts");
  const { admittedConfiguration } = require("./graph/admission.ts");
  const runner = new NodeRunner(s.db, s.files, job, 1e8, async () => {});
  assert.equal((await admittedConfiguration(runner.artifacts, job, s.config)).sourcePolicy, "required");
  assert.equal(s.requests.length, 0);
});

async function packageThroughQueue(t, s, j, strengthen) {
  const { f, problem, coordinator, user, db, files } = s;
  const previous = process.env.HYHOJ_AI_STATE_DIR;
  process.env.HYHOJ_AI_STATE_DIR = f.root;
  t.after(() => {
    if (previous === undefined) delete process.env.HYHOJ_AI_STATE_DIR;
    else process.env.HYHOJ_AI_STATE_DIR = previous;
  });
  const { workflowState } = require("./ai-workflow-state.ts");
  workflowState(j.state).contract = {
    available: [AI_RUNNER_CAPABILITIES],
    value: j.input.task.contract,
    status: "verified"
  };
  db.manager.exists = async () => false;
  coordinator.assertJob = async () => user;
  coordinator.progress = async () => {};
  const { AiJobEntity } = require("./ai.entity.ts");
  const { compactState } = require("./graph/state.ts");
  coordinator.saveGraph = async job => {
    await db.manager.update(AiJobEntity, { id: job.id }, { state: compactState(job) });
  };
  let sealed = 0;
  Object.assign(f.workflow, {
    db,
    files,
    coordinator,
    publisher: { assertSnapshot: async () => user },
    privileges: { permissionDecision: async () => true },
    prepareSampleFiles: async () => ({ files: [] }),
    manifests: {
      baseline: async () => j.input.verification.baseline,
      stage: async (...args) => {
        await require("./verification/package-proof.ts").verifyPackage(db.manager, j, j.input.verification.baseline);
        assert.equal(j.state.verificationReport.state, "pass");
        if (strengthen) assert(j.state.verificationReport.changes);
        const id = randomUUID();
        args.at(-1)(id);
        j.state.graphSealed = { id, digest: "f".repeat(64) };
        sealed++;
        return id;
      },
      finish: async () => {}
    }
  });
  f.calls.legal = input =>
    /^\s*\d+\s*$/.test(input) && Number(input) > 0 && Number(input) <= 1000 && Number(input) !== 101;
  const original = s.respond;
  s.respond = ask => {
    if (s.requests.length <= 4) return original(ask);
    assert(!strengthen);
    assert.equal(ask.by, "verifier");
    const notice = JSON.parse(ask.body.messages.find(m => m.content.startsWith('{"replaceOnly"')).content);
    assert.equal(notice.replaceOnly, "quality-challenge-0");
    assert.deepEqual(notice.obligations, { repair: ["challenge"], reason: "missing-small-pass" });
    return draft(ask.by, ask.context.workspaceHead, {
      files: [{ name: notice.replaceOnly, code: brute + " // revised challenge" }]
    });
  };
  f.calls.transform = (role, out, input) => {
    if (
      !strengthen &&
      role === "quality-challenge-0" &&
      Number(input) >= 200 &&
      Number(input) < 480 &&
      s.requests.length === 4
    )
      return "wrong\n";
    const seed = Number(input.split(" ")[1]);
    if (role === "make") return String(500 + (seed % 400)) + "\n";
    // Qualification uses a random offset starting at 4096. Keep these
    // synthetic inputs disjoint even on a 256-case search for a small pass.
    if (role === "quality-small-make") return String(seed >= 4096 ? 200 + (seed % 280) : 10 + seed) + "\n";
    if (role === "quality-challenge-1") return Number(input) === 504 ? "wrong\n" : String(2 * Number(input)) + "\n";
    if (role === "quality-challenge-0") return Number(input) === 505 ? "wrong\n" : String(2 * Number(input)) + "\n";
    return out;
  };
  const groups = [];
  const remote = f.remote;
  f.remote = async (request, ...rest) => {
    if (request.operation === "qualify") groups.push(request.quality.challenges.map(c => c.id));
    return await remote(request, ...rest);
  };
  const work = () => f.workflow.runDataPath(j, user, problem, { llm: s.model }, problem, 0, 100);
  if (strengthen) {
    await assert.rejects(s.execute(j, work), e => e.code === "AI_ALLOCATION_REVIEW_REQUIRED");
    assert.equal(sealed, 0);
    assert(!f.calls.queued.includes("controls"));
    assert.equal(s.requests.length, 4);
    await require("./ai-goals.fixture.cjs").reclaim(s, j, "AI_ALLOCATION_REVIEW_REQUIRED");
  }
  await s.execute(j, work);
  assert.equal(s.requests.length, strengthen ? 4 : 5);
  assert(f.calls.queued.indexOf("controls") < f.calls.queued.indexOf("qualify"));
  // One verified replay per admitted program, plus only the replacement if any.
  assert.equal(f.calls.queued.filter(n => n === "replay").length, strengthen ? 7 : 9);
  if (!strengthen) assert.deepEqual(groups, [["target-0", "target-1"], ["target-0"]]);
  assert.equal(f.calls.queued.filter(op => op === "qualify").length, strengthen ? 1 : 2);
  const final = s
    .rows(AiVerificationReceiptEntity)
    .find(r => r.kind === "operation" && r.summary.operation === "generate");
  assert.equal(final.summary.capability.smallGeneratorSearch, 1);
  assert.equal(final.summary.capability.targetMeanings, undefined);
  assert.equal(sealed, 1);
  for (const name of ["controls", "generate", "qualify", "replay"]) assert(f.calls.queued.includes(name), name);
}

test("a pinned DATETIME survives another backend time zone and still detects a millisecond change", async t => {
  const { receiptDigest, verifyPins } = require("./verification/evidence.ts");
  const prior = process.env.TZ;
  t.after(() => {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  });
  const wall = () => new Date(2025, 5, 10, 9, 8, 7, 6);
  process.env.TZ = "Asia/Shanghai";
  const row = { id: "r", createdAt: wall() };
  const pins = [{ id: row.id, digest: receiptDigest(row) }];
  const epoch = +row.createdAt;
  process.env.TZ = "America/Los_Angeles";
  row.createdAt = wall();
  assert.notEqual(+row.createdAt, epoch);
  assert.equal(receiptDigest(row), pins[0].digest);
  const db = { findBy: async () => [row] };
  await verifyPins(db, "job", pins);
  row.createdAt.setMilliseconds(7);
  await assert.rejects(verifyPins(db, "job", pins), /OPERATION_DEPENDENCY_CONFLICT/);
});

test("manual validator with all controls still estimates the required metadata model and searches", async t => {
  const s = await fixture(t);
  const { ProblemFileEntity } = require("../problem/problem-file.entity.ts");
  const uuid = randomUUID();
  s.rows(ProblemFileEntity).push({ uuid, problemId: 23, filename: "validator.cpp", type: "TestData" });
  s.uploads.set(uuid, Buffer.from(validator));
  s.problem.judgeInfo.subtasks = [{ points: 100, testcases: [] }];
  const choice = { ...s.base, goal: "validator", controls: [reviewed] };
  assert.equal((await s.api.estimate(s.user, choice)).generations.maximum, 0);
  s.config.sourcePolicy = "required";
  s.config.modelPolicies = { metadata: { model: "reviewer", maxTokens: 1024 } };
  s.config.search = { type: "mcp", baseUrl: "https://example.invalid", apiKey: randomUUID() };
  const previous = process.env.LLMOJ_AI_PRICE_TABLE;
  t.after(() => {
    if (previous === undefined) delete process.env.LLMOJ_AI_PRICE_TABLE;
    else process.env.LLMOJ_AI_PRICE_TABLE = previous;
  });
  const prices = {
    currency: "USD",
    date: "2026-12-20",
    models: { "chat/reviewer": { input: 2, read: 1, output: 5 } },
    searchCredit: 0.25
  };
  process.env.LLMOJ_AI_PRICE_TABLE = JSON.stringify(prices);
  const estimate = await s.api.estimate(s.user, choice);
  assert.deepEqual(
    estimate.models.map(m => [m.role, m.model, m.mode, m.outputTokens]),
    [["source", "reviewer", "graph", 1024]]
  );
  assert.deepEqual(estimate.generations, { minimum: 0, ordinary: 0, maximum: 4 });
  assert.equal(
    estimate.price.maximumMicros,
    Math.ceil(1e6 * ((estimate.budget.totalTokens * 2) / 1e6 + (estimate.budget.outputTokens * 5) / 1e6 + 4))
  );
  delete prices.searchCredit;
  process.env.LLMOJ_AI_PRICE_TABLE = JSON.stringify(prices);
  assert.equal((await s.api.estimate(s.user, choice)).price, null);
  assert.equal(s.requests.length, 0);
});

test("the same short ledger proposals bind the server head, exact author, round and public prefix in both modes", async t => {
  const { problem } = await import("../../../../deploy/benchmark/ai/fixtures/index.mjs");
  const { statementOf } = await import("../../../../deploy/benchmark/ai/site.mjs");
  const { responder } = await import("../../../../deploy/benchmark/ai/provider.mjs");
  const { initialTurn } = require("./ai-model-session.ts");
  const { definitions } = require("./tools/registry.ts");
  const { parseCalls } = require("./model/validation.ts");
  const { taskSpecification, fitContext } = require("./model/context.ts");
  const { batchTaskContract } = require("./ai-task-contract.ts");
  const { authorPrompt, proposalOptions } = require("./verification/prompt.ts");
  const { authorInstructions } = require("./agent/author.ts");
  const model = { type: "chat", model: "fixture-v1", baseUrl: "https://provider.invalid/v1", maxTokens: 8192 };
  const fixture = problem("ledger");
  const script = responder({ fixture, timingPreset: "realistic" });
  const snapshot = { ...fixture, statements: statementOf(fixture).localizedContents };
  const spec = taskSpecification(snapshot, { contract: batchTaskContract() });
  assert(!JSON.parse(spec).contract);
  const declared = batchTaskContract();
  declared.scoring.metric = "a declared criterion";
  const annotated = structuredClone(snapshot);
  annotated.statements[0].contentSections[0].text += " Public header owner.hpp";
  const full = JSON.parse(
    taskSpecification(annotated, { contract: declared, headers: [{ filename: "owner.hpp", code: "int f();" }] })
  );
  assert.deepEqual(full.contract, declared);
  assert.deepEqual(JSON.parse(spec).samples, fixture.samples);
  assert.equal(full.headers["owner.hpp"], "int f();");
  const settings = { choice: { goal: "data" }, helper: {}, models: [1, 2, 3], subtasks: 0, parallel: true };
  const head = "a".repeat(64);
  const op = { workspaceHead: head, limits: { resultBytes: 6144, argumentBytes: 262144, toolCalls: 1 } };
  const sizes = {},
    times = {},
    prefix = {};
  let classify;
  for (const key of ["solution", "oracle", "alternative", "labels", "solver", "verifier", "repair", "combined"]) {
    const goal = ["solver", "verifier"].includes(key) ? "solve" : "data";
    const name = key === "labels" || key === "combined" ? "alternative" : key === "repair" ? "solution" : key;
    const role = goal === "solve" ? name : name === "solution" ? "solver" : "verifier";
    const only = key === "repair" ? "make" : undefined;
    const labels = key === "labels";
    const options = key === "combined" ? { ...settings, parallel: false } : settings;
    const tools = definitions(role, goal, true, true).filter(
      t => goal === "solve" || ["submit_artifacts", "request_review"].includes(t.name)
    );
    const step = {
      outputLimit: 8192,
      proposal: goal === "solve" ? { firstDraft: true } : proposalOptions(name, options, only, labels),
      instructions: goal === "solve" ? authorInstructions(role) : authorPrompt(name, options, only, labels),
      ...(labels || key === "combined"
        ? { notice: JSON.stringify({ classify }) }
        : only
          ? { notice: JSON.stringify({ replaceOnly: only }) }
          : {})
    };
    sizes[key] = [];
    let answer;
    for (const mode of ["action", "native"]) {
      const turn = initialTurn(model, goal, role, spec, head, tools, step, [], mode);
      const { body, context } = fitContext(model, turn, op, undefined, 49152, { stream: false, storeFalse: true });
      const wire = JSON.stringify(body);
      assert(
        !wire.includes(head) &&
          !wire.includes("workspaceHead") &&
          !wire.includes("minLength") &&
          !wire.includes("maxLength")
      );
      prefix[mode] ??= body.messages.slice(0, 2);
      assert.deepEqual(body.messages.slice(0, 2), prefix[mode]);
      sizes[key].push(context.requestBytes);
      assert(context.requestBytes <= 4500, key + " " + mode + " " + context.requestBytes);
      const submit = turn.tools.find(t => t.name === "submit_artifacts");
      assert(!("manifest" in submit.schema.properties));
      const parse = (args, name = "submit_artifacts") => parseCalls(turn, op, [{ name, id: "abc", args }])[0].args;
      if (mode === "action") {
        const reply = script.request("POST", "/chat/completions", body);
        assert.equal(reply.status, 200, key);
        times[key] = reply.waitMs;
        answer = JSON.parse(reply.data.choices[0].message.content).args;
        assert.equal(reply.row.input, Math.ceil(context.requestBytes / 4));
        if (key === "oracle")
          classify = labelQuestions(
            answer.cases,
            choice,
            fixture.plan.subtasks.length === 1 ? fixture.samples[0].inputData : undefined
          ).map(x => x.question);
      } else
        assert.deepEqual(
          body.tools.find(t => t.function.name === "submit_artifacts").function.parameters,
          submit.schema
        );
      const parsed = parse(answer);
      assert.equal(parsed.manifest, head);
      assert.throws(() => parse({ ...answer, manifest: head }), /INVALID_TOOL_CALL/);
      const ask = { ambiguity: "Which?", alternatives: ["one", "two"] };
      assert.deepEqual(parse(ask, "request_review").evidence, []);
      assert.throws(() => parse({ ...ask, evidence: [] }, "request_review"), /INVALID_TOOL_CALL/);
      if (goal === "data") {
        assert.throws(() => parse({ ...answer, files: [{ name: "checker", code: validator }] }), /INVALID_TOOL_CALL/);
        assert.throws(() => parse({ ...answer, algorithm: "A".repeat(4001) }), /INVALID_TOOL_CALL/);
        if (only) assert.deepEqual(submit.schema.properties.files.items.properties.name.enum, ["make"]);
        if (labels) assert(!("files" in submit.schema.properties));
      }
    }
  }
  const four = Math.max(times.solution, times.oracle, times.alternative) + times.labels;
  const three = Math.max(times.solution, times.oracle + times.combined);
  assert(four < three);
  t.diagnostic(JSON.stringify({ sizes, four, three }));
});

test(
  "all three author holds precede dispatch and a failed author stops and drains both peers",
  { timeout: 15000 },
  async t => {
    const s = await fixture(t);
    const j = await s.start(s.base);
    const { AiError } = require("./ai.types.ts");
    const wait = Promise.withResolvers();
    const stopped = [];
    s.respond = async ({ by, signal }) => {
      assert.equal(s.reservations[0].length, 3);
      if (s.requests.length === 3) wait.resolve();
      await wait.promise;
      if (by === "solver") throw new AiError("PROVIDER_NETWORK_ERROR");
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      stopped.push(by);
      signal.throwIfAborted();
    };
    await assert.rejects(s.execute(j), /PROVIDER_NETWORK_ERROR/);
    assert.deepEqual(stopped, ["verifier", "verifier"]);
    assert.equal(s.rows(AiOperationEntity).filter(row => ["claimed", "running"].includes(row.status)).length, 0);
    assert.equal(s.rows(AiOperationEntity).filter(row => row.budget.node === "problem.specification").length, 1);
  }
);

test(
  "a peer refusal cancels both queued and running builds without cancelling the job",
  { timeout: 15000 },
  async t => {
    const { ReadyQueue } = require("./graph/queue.ts");
    const { currentAiRuntime } = require("./ai-runtime.ts");
    const s = await fixture(t);
    const job = await s.start(s.base);
    delete job.state.graphLocal;
    require("./ai-workflow-state.ts").workflowState(job.state).contract = {
      available: [AI_RUNNER_CAPABILITIES],
      value: job.input.task.contract,
      status: "verified"
    };
    const queued = Promise.withResolvers();
    const started = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    const tickets = [];
    const take = ReadyQueue.prototype.take;
    t.mock.method(ReadyQueue.prototype, "take", function (...args) {
      if (this.pool === "judge" && tickets.push(args[2]) === 3) queued.resolve();
      return take.apply(this, args);
    });
    s.f.calls.compiler = async () => {
      const { signal } = currentAiRuntime();
      started.resolve(signal);
      signal.addEventListener("abort", stopped.resolve, { once: true });
      await stopped.promise;
      signal.throwIfAborted();
    };
    s.respond = async ({ by, context, signal }) => {
      if (by === "solver")
        return draft(by, context.workspaceHead, {
          files: [
            { name: "std", code: solver },
            { name: "validator", code: validator },
            { name: "make", code: generator }
          ],
          subtasks: [{ id: 1, points: 100, constraints: "integer in [1,100]" }]
        });
      await Promise.all([started.promise, queued.promise]);
      signal.addEventListener("abort", () => setImmediate(stopped.resolve), { once: true });
      return { name: "request_review", args: { ambiguity: "Which interval?", alternatives: ["ask owner"] } };
    };
    await assert.rejects(s.execute(job), /AI_REVIEW_REQUIRED/);
    assert((await started.promise).aborted);
    assert(tickets.every(signal => signal.aborted));
    assert.equal(s.f.calls.compiled.length, 1);
    assert(!s.cancel.signal.aborted);
    assert(!s.rows(AiOperationEntity).some(row => ["claimed", "running"].includes(row.status)));
  }
);

test(
  "a crash between waves only pays for blind labels on recovery and compilation starts while a peer writes",
  { timeout: 20000 },
  async t => {
    const { problem } = await import("../../../../deploy/benchmark/ai/fixtures/index.mjs");
    const { responder } = await import("../../../../deploy/benchmark/ai/provider.mjs");
    const fixtureProblem = problem("ledger");
    const provider = responder({ fixture: fixtureProblem });
    const s = await fixture(t);
    const j = await s.start(s.base);
    const { AiError } = require("./ai.types.ts");
    require("./ai-workflow-state.ts").workflowState(j.state).contract = {
      available: [AI_RUNNER_CAPABILITIES],
      value: j.input.task.contract,
      status: "verified"
    };
    const built = Promise.withResolvers();
    s.f.calls.compiler = async source => {
      if (source === fixtureProblem.programs.std) built.resolve();
    };
    s.respond = async ({ body, context }) => {
      if (
        context.instructions.includes("proposal alternative.") &&
        !body.messages.some(m => m.content.startsWith('{"classify"'))
      )
        await built.promise;
      const reply = provider.request("POST", "/chat/completions", body);
      return JSON.parse(reply.data.choices[0].message.content);
    };
    const previous = s.coordinator.checkpoint;
    s.coordinator.checkpoint = async (job, step) => {
      if (step === "verification.alternative") throw new AiError("JOB_LEASE_LOST");
      return previous(job, step);
    };
    await assert.rejects(s.execute(j), /JOB_LEASE_LOST/);
    assert.equal(s.requests.length, 3);
    const compiled = s.f.calls.compiled.length;
    assert(compiled > 0);
    await require("./ai-goals.fixture.cjs").reclaim(s, j, null);
    s.coordinator.checkpoint = previous;
    await s.execute(j, async () => {});
    assert.equal(s.requests.length, 4);
    const wire = JSON.stringify(s.requests.at(-1).body);
    assert(wire.includes("classify"));
    for (const source of [
      fixtureProblem.programs.std,
      fixtureProblem.programs.oracle,
      fixtureProblem.programs.alternative
    ])
      assert(!wire.includes(JSON.stringify(source).slice(1, -1)));
    assert.deepEqual(
      s.reservations.map(r => r.length),
      [3, 0]
    );
    assert.equal(s.rows(AiSessionEntity).length, 3);
  }
);

test("only explicit complete byte domains decide whitespace without a classifier", async t => {
  const s = await fixture(t);
  const row = s.problem.statements[0].contentSections[0];
  row.sectionTitle = "Input";
  const request = { ...s.base, goal: "validator" };
  row.text = "One integer n in [1,2].";
  assert.equal((await s.api.estimate(s.user, request)).generations.ordinary, 3);
  row.text = "Finite inputs: " + JSON.stringify(["1\n", "2\n", " \t2 \r\n"]);
  assert.equal((await s.api.estimate(s.user, request)).generations.minimum, 3);
  s.problem.judgeInfo.subtasks = [{ points: 100, testcases: [] }];
  const estimate = await s.api.estimate(s.user, request);
  assert.equal(estimate.generations.ordinary, 2);
  assert.deepEqual(
    estimate.models.map(m => m.role),
    ["validator", "oracle"]
  );
  delete s.problem.judgeInfo.subtasks;
  const job = await s.start(request);
  await s.execute(job);
  assert.equal(s.rows(AiSessionEntity).length, 2);
  assert.equal(s.requests.length, 2);
  assert.equal(job.state.verificationReport.state, "pass");
});

test("one provider slot can reserve three authors atomically, reclaim unsent holds and retain an uncertain debit", async t => {
  const s = await fixture(t);
  const j = await s.start(s.base);
  const { AiModelBudgetEntity } = require("./ai-model-budget.entity.ts");
  const { AiReservationEntity } = require("./ai-reservation.entity.ts");
  const { AiAdmissionService } = require("./ai-admission.service.ts");
  const { AiResponseCheckpointEntity } = require("./ai-usage.entity.ts");
  const { currentNode } = require("./graph/context.ts");
  const { taskRequest } = require("./model/budget.ts");
  const { AiError } = require("./ai.types.ts");
  const m = s.db.manager;
  m.getRepository = entity => ({
    findOneBy: where => m.findOneBy(entity, where),
    update: (w, v) => m.update(entity, w, v),
    insert: v => m.insert(entity, v),
    delete: w => m.delete(entity, w)
  });
  s.db.getRepository = m.getRepository;
  const reservations = () => s.rows(AiReservationEntity);
  const ledger = () => s.rows(AiModelBudgetEntity)[0]?.ledger.entries;
  const original = m.query;
  m.query = async (sql, args) => {
    if (sql.includes("FROM ai_usage") && sql.includes("FROM ai_reservation"))
      return [{ requests: reservations().length }];
    if (sql.includes("FROM ai_usage")) return [{ requests: 0, tokens: 0 }];
    if (sql.includes("FROM ai_reservation"))
      return [{ requests: reservations().length, tokens: reservations().reduce((a, b) => a + b.tokens, 0) }];
    return original(sql, args);
  };
  const limits = { concurrentRequests: 1, userDailyRequests: 2, jobRequests: 3 };
  const gate = new AiAdmissionService(s.db, { get: async () => limits });
  let holds;
  s.runtime.reserveAuthors = async (run, requests) => {
    holds = requests;
    return await gate.reserveAuthors(run, requests);
  };
  await assert.rejects(s.execute(j), /AI_BUDGET_EXCEEDED/);
  assert.equal(s.requests.length, 0);
  assert.equal(reservations().length, 0);
  limits.userDailyRequests = 3;
  const run = { jobId: j.id, ownerId: j.ownerId, runToken: j.runToken };
  const stale = await gate.reserveAuthors(run, holds);
  await require("./ai-goals.fixture.cjs").reclaim(s, j, null);
  assert.equal(reservations().length, 3);
  const ids = new Set(reservations().map(r => r.id));
  let error,
    dispatched = false;
  s.respond = async ({ signal }) => {
    if (dispatched) {
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      signal.throwIfAborted();
    }
    dispatched = true;
    const node = currentNode();
    const part = holds.find(p => p.request.sessionId === node.operation.sessionId);
    if (error) throw error;
    try {
      assert.equal(ledger().length, 3);
      assert.equal(reservations().length, 3);
      assert(reservations().every(r => !ids.has(r.id)));
      await m.insert(AiResponseCheckpointEntity, {
        ownerId: j.ownerId,
        jobId: j.id,
        requestHash: node.operation.logicalKey,
        generationId: part.request.generationId,
        lifecycle: "prepared"
      });
      const slot = await taskRequest.run({ ...part.request, author: true }, () =>
        gate.admit(j.ownerId, j.id, part.metadata)
      );
      slot.release();
    } catch (e) {
      error = e;
    }
    throw new AiError("PROVIDER_NETWORK_ERROR");
  };
  await assert.rejects(s.execute(j), /PROVIDER_NETWORK_ERROR|MODEL_TURN_FAILED/);
  if (error) throw error;
  await stale();
  assert.equal(ledger().length, 1);
  assert(ledger().every(e => !e.proposalHold && !e.confirmed));
  assert.equal(reservations().length, ledger().length);
  assert.equal(gate.load().running, 0);
});

test(
  "five parallel submissions start the blind vote and a rejected generator's replacement before the last author finishes",
  { timeout: 30000 },
  async t => {
    const { problem } = await import("../../../../deploy/benchmark/ai/fixtures/index.mjs");
    const { responder, answerFor } = await import("../../../../deploy/benchmark/ai/provider.mjs");
    const { statementOf } = await import("../../../../deploy/benchmark/ai/site.mjs");
    const ledger = problem("ledger");
    const provider = responder({ fixture: ledger, timingPreset: "realistic", failures: ["broken"] });
    const s = await fixture(t);
    s.problem.statements = statementOf(ledger).localizedContents;
    s.problem.samples = ledger.samples;
    s.site.jobRequests = 5;
    assert.equal((await s.api.estimate(s.user, s.base)).generations.ordinary, 4);
    s.site.jobRequests = 12;
    const estimate = await s.api.estimate(s.user, s.base);
    assert.equal(estimate.generations.ordinary, 6);
    assert.equal(estimate.budget.sessions, 3);
    const j = await s.start(s.base);
    const { workflowState } = require("./ai-workflow-state.ts");
    workflowState(j.state).contract = {
      available: [AI_RUNNER_CAPABILITIES],
      value: j.input.task.contract,
      status: "verified"
    };
    const gate = Promise.withResolvers(),
      voted = Promise.withResolvers(),
      repaired = Promise.withResolvers();
    s.f.calls.linkError = source => (source.includes("missing_symbol") ? "no declaration" : null);
    s.respond = async ({ context, body, signal }) => {
      assert.equal(s.reservations[0].length, 5);
      if (s.requests.length === 5) gate.resolve();
      await gate.promise;
      const notice = body.messages[3]?.content && JSON.parse(body.messages[3].content);
      const wire = JSON.stringify(body);
      if (notice?.classify) {
        assert.doesNotMatch(wire, /There must be at least one transaction|quality-challenge|smallInputStrategy/);
        voted.resolve();
      } else if (notice?.replaceOnly) {
        assert.equal(notice.replaceOnly, "make");
        assert.match(notice.previousSource, /missing_symbol/);
        assert.doesNotMatch(wire, /quality-challenge|smallInputStrategy/);
        repaired.resolve();
      } else if (context.instructions.includes("proposal alternative.")) {
        await Promise.race([
          Promise.all([voted.promise, repaired.promise]),
          new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
        ]);
        signal.throwIfAborted();
      }
      const reply = provider.request("POST", "/chat/completions", body);
      assert.equal(reply.status, 200);
      return reply.data.choices[0].message.content;
    };
    const verify = async () => {
      assert.equal(j.state.stdCode, ledger.programs.std);
      assert.equal(j.state.validatorCode, ledger.programs.validator);
      assert.equal(j.state.makeCode, answerFor(ledger, "Generate ONLY make.cpp private 64-character case value").value);
      assert.equal(j.state.qualityArtifacts.oracleCode, ledger.programs.oracle);
      assert.equal(j.state.qualityArtifacts.alternatives[0].code, ledger.programs.alternative);
      assert.deepEqual(
        j.state.qualityArtifacts.challenges.map(c => c.code),
        ledger.wrong.map(w => w.source)
      );
      assert.deepEqual(
        j.state.verificationCorrections.map(r => r.file),
        ["make"]
      );
    };
    await s.execute(j, verify);
    assert.equal(s.requests.length, 7);
    assert.equal(s.f.calls.compiled.length, 9);
    assert.equal(new Set(s.f.calls.compiled).size, 9);
    assert.deepEqual(
      s
        .rows(AiSessionEntity)
        .map(r => r.spent.modelTurns)
        .sort(),
      [2, 2, 3]
    );
    await require("./ai-goals.fixture.cjs").reclaim(s, j, null);
    await s.execute(j, verify);
    assert.equal(s.requests.length, 7);
    assert.equal(s.f.calls.compiled.length, 9);
  }
);

test("four compiler rejections keep the same three paid repairs across a lost worker", async t => {
  const { problem } = await import("../../../../deploy/benchmark/ai/fixtures/index.mjs");
  const { responder } = await import("../../../../deploy/benchmark/ai/provider.mjs");
  const { statementOf } = await import("../../../../deploy/benchmark/ai/site.mjs");
  const { programAction } = require("./model/program-blocks.ts");
  const { currentNode } = require("./graph/context.ts");
  const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
  const { AiError } = require("./ai.types.ts");
  const ledger = problem("ledger");
  const provider = responder({ fixture: ledger, timingPreset: "realistic" });
  const s = await fixture(t);
  s.problem.statements = statementOf(ledger).localizedContents;
  s.problem.samples = ledger.samples;
  const j = await s.start(s.base);
  assert.equal(j.input.task.budget.repairs, 3);
  require("./ai-workflow-state.ts").workflowState(j.state).contract = {
    available: [AI_RUNNER_CAPABILITIES],
    value: j.input.task.contract,
    status: "verified"
  };
  Object.assign(s.coordinator, {
    db: s.db,
    assertJob: async () => {},
    saveInTransaction: AiJobCoordinator.prototype.saveInTransaction,
    saveGraph: AiJobCoordinator.prototype.saveGraph
  });
  const failed = ["std", "validator", "quality-oracle", "quality-small-make"];
  s.f.calls.linkError = source => (source.endsWith("// broken") ? "no declaration" : null);
  const paid = new Map();
  const reserved = [];
  s.respond = ({ body }) => {
    const notice = body.messages[3]?.content && JSON.parse(body.messages[3].content);
    if (notice?.replaceOnly) {
      const file = notice.replaceOnly;
      const op = s.operations().find(o => o.id === currentNode().operation.id);
      paid.set(op.id, { file, generationId: op.generationId });
      reserved.push(s.owner[0].state.verificationCorrections?.find(r => r.file === file)?.generationId);
      const args = { files: [{ name: file, code: notice.previousSource.replace(/\/\/ broken$/, "") }] };
      if (["std", "quality-oracle"].includes(file)) Object.assign(args, { algorithm: "sum", invariants: "sum" });
      return { name: "submit_artifacts", args };
    }
    const reply = provider.request("POST", "/chat/completions", body);
    const action = programAction(reply.data.choices[0].message.content);
    for (const file of action.args.files || []) if (failed.includes(file.name)) file.code += "// broken";
    return action;
  };
  let committed = 0;
  s.after = (_, op) => {
    if (paid.has(op?.id) && ++committed === 3) throw new AiError("JOB_LEASE_LOST");
  };
  await assert.rejects(s.execute(j), /JOB_LEASE_LOST|MODEL_TURN_FAILED/);
  assert.equal(committed, 3);
  const first = Array.from(paid.values());
  assert.deepEqual(
    reserved,
    first.map(r => r.generationId)
  );
  const saved = structuredClone(s.owner[0].state.verificationCorrections);
  assert.deepEqual(new Set(saved.map(r => r.generationId)), new Set(reserved));
  await require("./ai-goals.fixture.cjs").reclaim(s, j, null);
  const remaining = failed.find(file => !first.some(r => r.file === file));
  await assert.rejects(
    s.execute(j, async () => {
      const { jobProgram } = require("./ai-replay.ts");
      assert.deepEqual(
        failed.filter(file => jobProgram(j.state, file).endsWith("// broken")),
        [remaining]
      );
      j.state.compileFailure = { role: remaining };
      throw new AiError("AI_ARTIFACT_COMPILE_FAILED");
    }),
    /AI_REVIEW_REQUIRED/
  );
  assert.deepEqual(Array.from(paid.values()), first);
  assert.deepEqual(j.state.verificationCorrections, saved);
  assert.equal(j.state.verificationFailure.file, remaining);
});

test("plain program blocks and native tools expand to the same bounded roles, examples and defect sources", async () => {
  const { problems } = await import("../../../../deploy/benchmark/ai/fixtures/index.mjs");
  const { responder, answerFor } = await import("../../../../deploy/benchmark/ai/provider.mjs");
  const { statementOf } = await import("../../../../deploy/benchmark/ai/site.mjs");
  const { programAction } = require("./model/program-blocks.ts");
  const { initialTurn } = require("./ai-model-session.ts");
  const { definitions } = require("./tools/registry.ts");
  const { fitContext, taskSpecification } = require("./model/context.ts");
  const { parseTurn } = require("./model/adapters.ts");
  const { parseCalls } = require("./model/validation.ts");
  const { authorPrompt, proposalOptions, writer } = require("./verification/prompt.ts");
  const { authorInstructions, initialVerifierTools } = require("./agent/author.ts");
  const cfg = {
    type: "chat",
    model: "fixture-v1",
    baseUrl: "https://provider.invalid/v1",
    maxTokens: 8192,
    apiKey: randomUUID()
  };
  const head = "c".repeat(64);
  const op = { workspaceHead: head, limits: { resultBytes: 6144, argumentBytes: 262144, toolCalls: 1 } };
  const settings = {
    choice: { goal: "data" },
    helper: {},
    models: [1, 2, 3],
    subtasks: 0,
    parallel: true,
    split: true
  };
  const prefixes = [];
  const tested = problems.filter(f => f.type === "Traditional");
  assert.equal(tested.length, 10);
  for (const problem of tested) {
    const script = responder({ fixture: problem, timingPreset: "realistic" });
    const statements = statementOf(problem).localizedContents;
    const spec = taskSpecification({ ...problem, statements }, {});
    assert(
      statements.flatMap(row => row.contentSections).reduce((n, c) => n + Buffer.byteLength(c.text), 0) >= 128,
      problem.id
    );
    const files = {};
    let questions;
    for (const part of ["solver", "verifier", "solution", "generator", "oracle", "targets", "alternative", "labels"]) {
      const solve = ["solver", "verifier"].includes(part);
      const labels = part === "labels";
      const key = labels ? "alternative" : part;
      const goal = solve ? "solve" : "data";
      const role = solve ? part : writer(key) === "solution" ? "solver" : "verifier";
      const tools = definitions(role, goal, true, true).filter(t =>
        solve
          ? role !== "verifier" || initialVerifierTools.includes(t.name)
          : ["submit_artifacts", "request_review"].includes(t.name)
      );
      const step = {
        outputLimit: 8192,
        proposal: solve ? { firstDraft: true, programBlocks: true } : proposalOptions(key, settings, undefined, labels),
        instructions: solve ? authorInstructions(role) : authorPrompt(key, settings, undefined, labels),
        ...(labels && { notice: JSON.stringify({ classify: questions }) })
      };
      const turn = initialTurn(cfg, goal, role, spec, head, tools, step, [], "action");
      const { body } = fitContext(cfg, turn, op, undefined, 49152, { stream: false, storeFalse: true });
      const reply = script.request("POST", "/chat/completions", body);
      const title = problem.id + " " + part;
      assert.equal(reply.status, 200, title);
      assert(reply.row.visibleOutput <= 700, title + " " + reply.row.visibleOutput);
      const text = reply.data.choices[0].message.content;
      assert.equal(reply.row.visibleOutput, Math.ceil(Buffer.byteLength(text) / 4));
      const first = parseTurn(cfg, turn, op, reply.data, []).calls[0].args;
      const native = initialTurn(cfg, goal, role, spec, head, tools, step, [], "native");
      const expanded = programAction(text);
      const parse = args => parseCalls(native, op, [{ id: "batch", name: "submit_artifacts", args }])[0].args;
      assert.deepEqual(parse(expanded.args), first);
      if (!labels) {
        prefixes.push(text);
        assert.throws(
          () => parse({ ...expanded.args, files: [{ name: "checker", code: validator }] }),
          /INVALID_TOOL_CALL/
        );
      }
      if (solve) {
        if (role === "solver") assert.equal(first.files.solution, problem.programs.std);
        else
          assert.deepEqual(first.files, {
            oracle: problem.programs.oracle,
            validator: problem.programs.validator,
            "small-generator": problem.programs["small-make"]
          });
      } else
        for (const { name, code } of first.files) {
          assert(!files[name]);
          files[name] = code;
        }
      if (part === "oracle")
        questions = labelQuestions(
          first.cases,
          settings.choice,
          problem.plan.subtasks.length === 1 ? problem.samples[0].inputData : undefined
        ).map(q => q.question);
    }
    const seeded = role => answerFor(problem, "Generate ONLY " + role + ".cpp private 64-character case value").value;
    assert.deepEqual(files, {
      std: problem.programs.std,
      validator: problem.programs.validator,
      make: seeded("make"),
      "quality-small-make": seeded("small-make"),
      "quality-oracle": problem.programs.oracle,
      "quality-alt-0": problem.programs.alternative,
      ...Object.fromEntries(problem.wrong.map(({ source }, i) => ["quality-challenge-" + i, source]))
    });
  }
  for (const text of prefixes) {
    assert.throws(() => programAction(text.slice(0, -1)));
    assert.throws(() => programAction(text.replace("\n@@end", "\n@@\nextra\n@@end")));
    assert.throws(() => programAction(text.replace('"submit_artifacts"', '"request_review"')));
  }
});
