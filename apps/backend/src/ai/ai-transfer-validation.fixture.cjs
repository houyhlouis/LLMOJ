const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { AiEvidenceService } = require("./ai-evidence.service.ts");
const { AiWorkflowService } = require("./ai-workflow.service.ts");
const { rememberProtectedFiles } = require("./ai-sample-provenance.ts");
const { FileEntity } = require("../file/file.entity.ts");
const { ProblemJudgeInfoEntity } = require("../problem/problem-judge-info.entity.ts");
const { ProblemFileEntity } = require("../problem/problem-file.entity.ts");
const provider = require("./ai-provider.ts");

const hash = value => createHash("sha256").update(value).digest("hex");
const pairs = ["original", "author"].map(name => ({ inputFile: name + ".in", outputFile: name + ".out" }));

// Only the first pair has a generated side. An unrelated, already removed identity should
// survive a team copy, but must not appear in a portable package.
async function seedValidation(db, problemId, objects) {
  const { judgeInfo } = await db.manager.findOneByOrFail(ProblemJudgeInfoEntity, { problemId });
  await db.manager.update(ProblemJudgeInfoEntity, { problemId }, { judgeInfo: { ...judgeInfo, hiddenSamples: pairs } });
  const hashes = [hash(randomUUID())];
  for (const { inputFile, outputFile } of pairs) {
    for (const filename of [inputFile, outputFile]) {
      const uuid = randomUUID();
      const bytes = Buffer.from(randomUUID());
      objects.set(uuid, bytes);
      await db.manager.insert(FileEntity, { uuid, sha256: hash(bytes), size: bytes.length, uploadTime: new Date() });
      await db.manager.insert(ProblemFileEntity, { problemId, type: "TestData", filename, uuid });
      if (filename === pairs[0].outputFile) hashes.push(hash(bytes));
    }
  }
  await rememberProtectedFiles(db.manager, problemId, hashes);
  return hashes;
}

async function checkTransferredValidation(db, problemId, objects) {
  const { judgeInfo } = await db.manager.findOneByOrFail(ProblemJudgeInfoEntity, { problemId });
  assert.deepEqual(judgeInfo.hiddenSamples, pairs);
  const files = await db.manager.findBy(ProblemFileEntity, { problemId, type: "TestData" });
  await checkValidation(db.manager, problemId, judgeInfo, files, objects, [true, false]);
}

// Drive the actual lease, observation writer, owner view and repair dispatch with a legacy
// judge reporting an author validation failure, even for a pair the server must withhold.
async function checkValidation(manager, problemId, judgeInfo, files, objects, expected) {
  const job = {
    id: randomUUID(),
    ownerId: 1,
    problemId,
    runToken: randomUUID(),
    status: "failed",
    input: { corpusPolicy: "model_visible" },
    state: { completed: [], plan: {} }
  };
  const snapshot = { judgeInfo, statements: [], samples: [] };
  const problem = { id: problemId, type: "Traditional" };
  const rows = [];
  const repository = {
    existsBy: async () => false,
    find: async () => rows,
    createQueryBuilder: () => ({
      insert() {
        return this;
      },
      into() {
        return this;
      },
      values(values) {
        this.pending = values;
        return this;
      },
      orIgnore() {
        return this;
      },
      execute() {
        rows.push(...this.pending);
      }
    })
  };
  const evidence = new AiEvidenceService({ query: async () => [{}], getRepository: () => repository }, {});
  const workflow = Object.assign(Object.create(AiWorkflowService.prototype), {
    db: { manager },
    evidence,
    execution: { mode: () => "judges" },
    files: {
      getContentHashes: async ids => Object.fromEntries(ids.map(id => [id, hash(objects.get(id))])),
      getFileSizes: async ids => ids.map(id => objects.get(id).length)
    },
    coordinator: {
      assertJob: async () => ({}),
      requirePrivilege: async () => {},
      assertEvidenceRead: async () => {},
      checkpoint: async () => {},
      recordAiAudit: async () => {}
    },
    publisher: { assertSnapshot: async () => ({}) },
    privileges: { permissionDecision: async () => true },
    compileArtifact: async () => {},
    testKeptFailure: async () => "passed"
  });
  const lease = await workflow.prepareSampleFiles(job, problem, snapshot, files);
  const original = provider.generateText;
  try {
    assert.equal(lease.files.length, expected.length);
    for (const [i, pair] of lease.files.entries()) {
      const input = objects.get(pair.inputUuid).toString();
      const output = objects.get(pair.outputUuid).toString();
      job.state.validatorCode = "int main(){return 1;}";
      const observation = {
        caseOrigin: "author_validation",
        kind: "validator_rejection",
        phase: "validate-samples",
        role: "validator",
        summary: "rejected " + input,
        artifacts: [
          ["input", input],
          ["expected", output]
        ].map(([role, content]) => ({
          role,
          name: "0." + role,
          caseOrigin: "author_validation",
          classification: "author-private",
          size: Buffer.byteLength(content),
          originalSize: Buffer.byteLength(content),
          sha256: hash(content),
          preview: content
        }))
      };
      const id = await evidence.record(
        job,
        { attemptId: randomUUID(), operation: "generate", observations: [observation], sourceHashes: {} },
        { origin: "judge", fetch: async () => null },
        { runToken: job.runToken, request: { sampleSnapshot: lease.snapshot, sampleFiles: lease.files } }
      );
      const row = rows.find(r => r.id === id);
      const view = (await evidence.list(job)).find(r => r.id === id);
      let prompt;
      provider.generateText = async (_config, _system, text) => {
        prompt = text;
        return "int main(){return 0;}";
      };
      const revision = await workflow.repairProgram(job, { llm: {} }, problem, snapshot, "validator", row, "automatic");
      assert.equal(revision.caseOrigin, expected[i] ? "protected_holdout" : "author_validation");
      assert.match(prompt, /validator_rejection/);
      if (expected[i]) {
        assert.equal(view.protected, true);
        assert.deepEqual(view.artifacts, []);
        assert.equal(revision.diff, undefined);
        for (const marker of [input, output, hash(input), hash(output)])
          assert(!JSON.stringify([view, prompt]).includes(marker));
      } else {
        assert.equal(view.artifacts[0].preview, input);
        assert(prompt.includes(input) && prompt.includes(output));
      }
    }
  } finally {
    provider.generateText = original;
    await lease.release();
  }
}

module.exports = { seedValidation, checkTransferredValidation, checkValidation };
