const assert = require("node:assert/strict");
const { test } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs/promises");
const { createHash } = require("node:crypto");
require("../redis/register-typescript.cjs");
const { TeamService } = require("./team.service.ts");
const { AiGeneratedFileEntity } = require("../ai/ai-generated-file.entity.ts");
const { ProblemFileEntity } = require("../problem/problem-file.entity.ts");
const { ProblemJudgeInfoEntity } = require("../problem/problem-judge-info.entity.ts");
const { seedValidation, checkTransferredValidation } = require("../ai/ai-transfer-validation.fixture.cjs");

test("a team copy copies active and retired identities under the lock in one statement before validation and repair", async t => {
  const store = new DatabaseSync(":memory:");
  t.after(() => store.close());
  store.exec("CREATE TABLE fixture_history (problemId INTEGER,sha256 TEXT,PRIMARY KEY(problemId,sha256))");
  const source = { id: 11, privateTestData: true, type: "Traditional" };
  const objects = new Map();
  const mappings = [];
  const settings = new Map([[source.id, { judgeInfo: {} }]]);
  const history = problemId => store.prepare("SELECT sha256 FROM fixture_history WHERE problemId=?").all(problemId);
  let locked = false,
    copied = 0;
  const manager = {
    getRepository(entity) {
      assert.equal(entity, AiGeneratedFileEntity);
      return {
        metadata: { connection: { driver: { escape: name => "`" + name + "`" } }, tableName: "fixture_history" }
      };
    },
    query: async (sql, args) => {
      assert(locked && store.isTransaction);
      assert.deepEqual(args, [12, source.id]);
      copied++;
      store.prepare(sql).run(...args);
    },
    upsert: async (entity, rows) => {
      assert.equal(entity, AiGeneratedFileEntity);
      for (const row of rows) store.prepare("INSERT INTO fixture_history VALUES(?,?)").run(row.problemId, row.sha256);
    },
    create: (_entity, row) => row,
    save: async (entity, row) => {
      if (entity.name === "ProblemEntity") return { ...row, id: 12 };
      if (entity === ProblemFileEntity) mappings.push(row);
      if (entity === ProblemJudgeInfoEntity) settings.set(row.problemId, row);
      return row;
    },
    insert: async (entity, row) => manager.save(entity, row),
    update: async (entity, { problemId }, row) => {
      assert.equal(entity, ProblemJudgeInfoEntity);
      settings.set(problemId, row);
    },
    findOne: async (entity, options) => {
      if (entity.name === "ProblemEntity") {
        assert.equal(options.lock.mode, "pessimistic_read");
        assert.equal(options.where.id, source.id);
        locked = true;
        return source;
      }
      return { id: 1 };
    },
    findOneBy: async (entity, { problemId }) => (entity === ProblemJudgeInfoEntity ? settings.get(problemId) : null),
    findOneByOrFail: async (entity, query) => manager.findOneBy(entity, query),
    findBy: async (entity, { problemId }) => {
      if (entity === ProblemFileEntity) return mappings.filter(file => file.problemId === problemId);
      if (entity === AiGeneratedFileEntity) return history(problemId);
      assert.equal(entity.name, "AiManifestFileEntity");
      return [];
    }
  };
  const db = {
    manager,
    getRepository: entity => ({ findBy: where => manager.findBy(entity, where) }),
    transaction: async (level, work) => {
      assert.equal(level, "SERIALIZABLE");
      store.exec("BEGIN");
      const id = await work(manager);
      store.exec("COMMIT");
      locked = false;
      return id;
    }
  };
  const team = { id: 5 };
  const service = Object.assign(Object.create(TeamService.prototype), {
    db,
    access: async () => ({ team }),
    activeAccess: async () => ({ team }),
    privileges: { permissionDecision: async () => true },
    problemAccess: { userHasPermission: async () => true },
    problems: { findProblemById: async () => source, copyStatement: async () => ({}) },
    audit: { logInTransaction: async () => {} },
    registerResource: async () => {},
    files: {
      downloadFileToPath: async (uuid, target) => {
        await fs.writeFile(target, objects.get(uuid));
        return objects.get(uuid).length;
      },
      uploadFile: async (uuid, local) => {
        const bytes = await fs.readFile(local);
        objects.set(uuid, bytes);
        return createHash("sha256").update(bytes).digest("hex");
      },
      deleteUnfinishedUploadedFile: uuid => objects.delete(uuid)
    }
  });
  const expected = await seedValidation(db, source.id, objects);
  const { problemId } = await service.createProblem({ id: 1 }, { teamId: team.id, sourceProblemId: source.id });
  assert.equal(copied, 1);
  assert.deepEqual(
    history(problemId)
      .map(row => row.sha256)
      .sort(),
    expected.sort()
  );
  assert.equal(new Set(mappings.map(row => row.uuid)).size, 8);
  await checkTransferredValidation(db, problemId, objects);
});
