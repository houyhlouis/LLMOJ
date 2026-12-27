const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { aiContractDigest } = require("@libreoj/judge-protocol");
const api = require("../../dist/ai/v2/contracts");
const { batchTaskContract } = require("../../dist/ai/ai-task-contract");
const { dependencies, logicalKey, resolve } = require("../../dist/ai/operation/dependencies");
const { transitions } = require("../../dist/ai/operation/operation-store");
const { readProof } = require("../../dist/ai/operation/receipts");
const { AiArtifactStore, visible } = require("../../dist/ai/artifact/artifact-store");
const { AiOperationDependencyEntity, AiOperationEntity } = require("../../dist/ai/operation/operation.entity");

const digest = value => createHash("sha256").update(value).digest("hex");
const makeRef = () => ({ id: randomUUID(), revision: 1, digest: digest(randomUUID()) });
const source = makeRef(),
  settings = makeRef(),
  policy = digest("policy"),
  id = randomUUID(),
  jobId = randomUUID();
const scope = { jobId, ownerId: 1 };
const time = "2030-04-01T12:00:00.000Z";
const limits = {
  version: 1,
  wallMs: 1000,
  modelTurns: 4,
  tools: 40,
  sessions: 1,
  repairs: 3,
  cpuMs: 5000,
  networkBytes: 1024,
  storedBytes: 8192,
  artifacts: 8,
  cases: 16,
  outputTokens: 100,
  totalTokens: 500,
  repeatedFailures: 1,
  costMicros: null
};
const task = {
  version: 1,
  id: jobId,
  ownerId: 1,
  goal: "data",
  problemId: 17,
  expectedRevision: "4",
  source,
  contract: batchTaskContract(),
  snapshot: digest("statement"),
  settings,
  obligations: ["samples", "legality", "agreement", "qualification"],
  budget: limits,
  policy: {
    version: 1,
    engine: "graph",
    features: policy,
    modelBinding: policy,
    capabilities: policy,
    capabilityExpiry: time,
    execution: "judges",
    profiles: policy,
    verifier: policy,
    candidateReview: true,
    comparisons: policy,
    corpus: policy,
    provenance: policy,
    promotion: true,
    retentionDays: 30
  }
};
const artifact = {
  version: 1,
  ...scope,
  ref: source,
  role: "solution",
  size: 10,
  origin: "model",
  parents: [settings],
  visibility: "development",
  expiresAt: null
};
const plan = {
  version: 1,
  jobId,
  node: "check.samples",
  kind: "judge",
  inputs: [source],
  requires: [
    { purpose: "prerequisite", upstreamId: randomUUID(), requiredDigest: digest("upstream"), compatibilityHash: policy }
  ],
  workspaceHead: digest("head"),
  policy,
  deadline: time,
  limits
};
const operation = { ...plan, id, attempt: 1, fence: "9007199254740993", logicalKey: logicalKey(plan) };
const receipt = {
  version: 1,
  operationId: id,
  attemptId: randomUUID(),
  kind: "performance",
  subject: source,
  basis: settings.digest,
  profile: policy,
  runtime: { judgeProgram: digest("judge"), arch: "x64", sandboxImage: "test" },
  policy,
  fresh: true,
  outcome: "pass",
  counters: { cases: 3, passed: 3 },
  createdAt: time
};
const payload = { version: 1, revision: 10, attempt: 1, kind: "progress", obligation: "samples", count: 4, total: 5 };
const jobEvent = { id: "9007199254740993", jobId, createdAt: time, payload };

test("task, artifact, operation, receipt and event DTOs have the exact parser field definitions", async () => {
  const { Module } = require("@nestjs/common");
  const { NestFactory } = require("@nestjs/core");
  const { SwaggerModule, DocumentBuilder } = require("@nestjs/swagger");
  const models = [
    [api.AiTaskDto, api.task, task],
    [api.AiArtifactDto, api.artifact, artifact],
    [api.AiOperationDto, api.operation, operation],
    [api.AiReceiptDto, api.receipt, receipt],
    [api.AiJobEventDto, api.jobEvent, jobEvent],
    [api.AiRefDto, api.ref, source]
  ];
  class Fixture {}
  Module({})(Fixture);
  const app = await NestFactory.create(Fixture, { abortOnError: false });
  try {
    const { components } = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle("Contracts").build(), {
      extraModels: models.map(([model]) => model)
    });
    for (const [model, schema, example] of models) {
      assert.deepEqual(components.schemas[model.name], schema.spec);
      assert.deepEqual(schema.parse(example), example);
      assert.throws(() => schema.parse({ ...example, unexpected: true }));
      assert.throws(() => schema.parse({ ...example, version: 2 }));
      for (const field of schema.spec.required) {
        const copy = { ...example };
        delete copy[field];
        assert.throws(() => schema.parse(copy), field);
      }
    }
  } finally {
    await app.close();
  }
});

test("graph tasks reject unsupported mode, scoring, scope and settings before work", () => {
  const upload = { ...task, goal: "import", obligations: ["snapshot", "import"] };
  delete upload.problemId;
  delete upload.expectedRevision;
  assert.deepEqual(api.task.parse(upload), upload);
  for (const goal of ["data", "tutorial", "solve", "verify"]) assert.throws(() => api.task.parse({ ...upload, goal }));
  for (const bad of [
    { goal: "solve" },
    { goal: "unknown" },
    { problemId: null },
    { expectedRevision: "-2" },
    { ownerId: 0 },
    { obligations: ["samples", "samples"] },
    { obligations: [] },
    { policy: { ...task.policy, credentials: "forbidden" } },
    { contract: { ...task.contract, mode: "interactive_stdio", lifetime: "single_session" } },
    { contract: { ...task.contract, scoring: { ...task.contract.scoring, reduction: "sum" } } },
    { budget: { ...limits, wallMs: 0 } },
    { budget: { ...limits, modelTurns: 0.1 } }
  ])
    assert.throws(() => api.task.parse({ ...task, ...bad }));
});

test("reject unbound edges, unsafe IDs, unknown runtime fields and stale performance evidence", () => {
  for (const bad of [
    { visibility: "private" },
    { parents: [settings, settings] },
    { parents: Array(257).fill(settings) },
    { ref: { ...source, revision: 0 } },
    { ref: { ...source, digest: source.digest.toUpperCase() } },
    { size: Infinity },
    { expiresAt: "2030-02-30T12:00:00.000Z" }
  ])
    assert.throws(() => api.artifact.parse({ ...artifact, ...bad }));
  for (const bad of [
    { kind: "other" },
    { fence: 1 },
    { fence: "01" },
    { fence: "9223372036854775808" },
    { deadline: "2030-01-02" },
    { requires: [{ purpose: "source", requiredDigest: source.digest, compatibilityHash: policy }] },
    { requires: [{ ...plan.requires[0], artifact: source }] }
  ])
    assert.throws(() => api.operation.parse({ ...operation, ...bad }));
  for (const bad of [
    { fresh: false },
    { outcome: "accepted" },
    { runtime: { ...receipt.runtime, arch: "../../" } },
    { counters: { passed: 5, cases: 2 } },
    { counters: { bytes: -1 } },
    { runtime: { ...receipt.runtime, details: "hidden" } }
  ])
    assert.throws(() => api.receipt.parse({ ...receipt, ...bad }));
  const row = {
    kind: "proof.performance",
    subjectDigest: source.digest,
    basisDigest: settings.digest,
    operationId: id,
    attemptId: receipt.attemptId,
    policyHash: policy,
    profileHash: policy,
    runtimeHash: aiContractDigest(receipt.runtime),
    outcome: "pass",
    fresh: 1,
    evidenceArtifactId: null,
    createdAt: new Date(time),
    summary: { version: 1, kind: "proof", receipt }
  };
  assert.deepEqual(readProof(row), receipt);
  for (const bad of [
    { subjectDigest: settings.digest },
    { attemptId: randomUUID() },
    { fresh: 0 },
    { runtimeHash: policy },
    { evidenceArtifactId: id }
  ])
    assert.throws(() => readProof({ ...row, ...bad }));
});

test("user event variants are closed and never accept trace or free-form content", () => {
  const base = { version: 1, revision: 3, attempt: 2 };
  for (const variant of [
    payload,
    { ...base, kind: "operation", operationId: id, operationKind: "judge", status: "completed" },
    { ...base, kind: "workspace", revisionNumber: 4 },
    { ...base, kind: "phase", phase: "wait-model", blocker: "budget", resumable: true },
    { ...base, kind: "cancellation", fact: "provider-unknown" }
  ]) {
    assert.deepEqual(api.eventPayload.parse(variant), variant);
    assert.throws(() => api.eventPayload.parse({ ...variant, details: "hidden" }));
  }
  for (const bad of [
    { kind: "trace" },
    { kind: "toString" },
    { kind: "external" },
    { count: 6 },
    { obligation: "free form" },
    { revision: 0 }
  ])
    assert.throws(() => api.eventPayload.parse({ ...payload, ...bad }));
});

test("logical work ignores delivery timing and includes each proof input and policy", async () => {
  assert.equal(logicalKey({ ...plan, deadline: "2031-01-01T00:00:00.000Z" }), operation.logicalKey);
  for (const change of [
    { inputs: [settings] },
    { requires: [] },
    { node: "check.final" },
    { workspaceHead: policy },
    { policy: settings.digest },
    { limits: { ...limits, cases: 17 } },
    { requires: [{ ...plan.requires[0], compatibilityHash: settings.digest }] }
  ])
    assert.notEqual(logicalKey({ ...plan, ...change }), operation.logicalKey);
  const row = {
    ...scope,
    id,
    kind: plan.kind,
    logicalKey: operation.logicalKey,
    policyHash: policy,
    budget: { version: 1, node: plan.node, limits, inputs: 1 },
    inputArtifactId: source.id,
    workspaceHead: plan.workspaceHead,
    deadline: new Date(time),
    attempt: 1,
    fence: operation.fence
  };
  const edges = dependencies(id, plan);
  const upstream = {
    id: plan.requires[0].upstreamId,
    status: "completed",
    logicalKey: plan.requires[0].requiredDigest
  };
  const file = {
    ...scope,
    ...source,
    size: "10",
    origin: "model",
    role: "solution",
    visibility: "development",
    parentIds: { version: 1, refs: [] }
  };
  const manager = {
    find: async target => {
      assert.equal(target, AiOperationDependencyEntity);
      return edges;
    },
    findBy: async target => (target === AiOperationEntity ? [upstream] : [file])
  };
  assert.deepEqual(await resolve(manager, row), operation);
  upstream.status = "running";
  await assert.rejects(resolve(manager, row));
  assert.deepEqual(await resolve(manager, row, false), operation);
  upstream.status = "completed";
  file.revision++;
  await assert.rejects(resolve(manager, row));
  file.revision--;
  edges[1].compatibilityHash = settings.digest;
  await assert.rejects(resolve(manager, row));
  edges.pop();
  await assert.rejects(resolve(manager, row));
});

test("no terminal operation can be claimed again and only running work can complete", () => {
  for (const status of ["completed", "failed", "expired", "cancelled"]) assert.deepEqual(transitions[status], []);
  for (const [status, next] of Object.entries(transitions))
    assert.equal(next.includes("completed"), status === "running");
  assert.deepEqual(transitions.blocked, ["ready", "cancelled", "expired"]);
  assert.ok(transitions.running.includes("blocked"));
  assert.ok(transitions.claimed.includes("running"));
});

test("protected artifacts stay out of model and author views, and reading verifies exact bytes", async () => {
  for (const visibility of ["holdout", "shadow"])
    for (const view of ["public", "author", "independent", "development"])
      assert.equal(visible({ role: "report", visibility }, view), false);
  assert.equal(visible({ role: "solution", visibility: "independent" }, "development"), false);
  assert.equal(visible({ role: "solution", visibility: "development" }, "independent"), false);
  const body = Buffer.from("evidence");
  const handle = { ...source, digest: digest(body) };
  const row = {
    ...scope,
    ...handle,
    role: "input",
    origin: "judge",
    size: String(body.length),
    visibility: "holdout",
    objectUuid: randomUUID(),
    parentIds: { version: 1, refs: [] }
  };
  const query = {
    where(value) {
      assert.equal(value.ownerId, scope.ownerId);
      assert.equal(value.jobId, jobId);
      return this;
    },
    andWhere() {
      return this;
    },
    getMany: async () => [row]
  };
  let reads = 0;
  const store = new AiArtifactStore(
    { manager: { createQueryBuilder: () => query } },
    {
      readObject: async (key, max) => {
        reads++;
        assert.equal(key, row.objectUuid);
        assert.equal(max, body.length);
        return body;
      }
    },
    128
  );
  await assert.rejects(store.read(scope, handle, "author"), /UNAVAILABLE/);
  await assert.rejects(store.read(scope, { ...handle, revision: 2 }, "verifier"), /UNAVAILABLE/);
  assert.equal(reads, 0);
  const { info } = await store.read(scope, handle, "verifier");
  assert.equal(info.objectUuid, undefined);
  body[0] ^= 1;
  await assert.rejects(store.read(scope, handle, "verifier"), /DIGEST_MISMATCH/);
});

test("database conflicts retry only a rolled-back attempt, with a bound and one post-commit callback", async () => {
  const { transactionWithRetry } = require("../../dist/database/transaction-retry");
  const conflict = errno => Object.assign(Error("lock conflict"), { driverError: { errno } });
  const commits = [];
  let runs = 0;
  const db = {
    transaction: async (isolation, work) => {
      assert.equal(isolation, "READ COMMITTED");
      const n = ++runs;
      const result = await work({ n });
      if (n < 3) throw conflict(n === 1 ? 1213 : 1205);
      return result;
    }
  };
  await transactionWithRetry(db, "READ COMMITTED", async ({ n }, committed) => {
    committed(() => commits.push(n));
  });
  assert.deepEqual(commits, [3]);
  await assert.rejects(
    transactionWithRetry(db, "READ COMMITTED", async (_, committed) => {
      committed(() => {
        throw conflict(1213);
      });
    }),
    /lock conflict/
  );
  assert.equal(runs, 4);
  await assert.rejects(
    transactionWithRetry(db, "READ COMMITTED", async () => {
      throw conflict(1205);
    }),
    /lock conflict/
  );
  assert.equal(runs, 8);
  await assert.rejects(
    transactionWithRetry(db, "READ COMMITTED", async () => {
      throw conflict(1062);
    }),
    /lock conflict/
  );
  assert.equal(runs, 9);
});
