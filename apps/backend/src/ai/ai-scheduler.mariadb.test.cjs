// The coordinator executes the same TypeORM projections against an in-memory SQL fixture and a dedicated MariaDB.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
require("reflect-metadata");
const { DataSource } = require("typeorm");
const { AiJobEntity } = require("../../dist/ai/ai.entity");
const main = require.resolve("../../dist/main");
require.cache[main] = { id: main, filename: main, loaded: true, exports: { appGitRepoInfo: {} } };
const { AiJobCoordinator } = require("../../dist/ai/ai-job-coordinator.service");
const { aiWorkerLockName } = require("../../dist/ai/ai-runtime");

const configPath = process.env.LLMOJ_AI_SCHEDULER_TEST_DB_CONFIG;
const deadline = ms => new Promise(resolve => setTimeout(resolve, ms));

async function database(t, maria) {
  const options = maria ? JSON.parse(fs.readFileSync(configPath)).services.database : { type: "mariadb", database: "llmoj_test_ai_scheduler" };
  assert.equal(options.database, "llmoj_test_ai_scheduler");
  const db = new DataSource({ ...options, entities: [AiJobEntity], logging: false });
  const executed = [];
  if (maria) {
    await db.initialize();
    let ownsTable = false;
    t.after(async () => {
      try { if (ownsTable) await db.query("DROP TABLE IF EXISTS ai_job"); }
      finally { await db.destroy(); }
    });
    assert.deepEqual(await db.query("SHOW TABLES"), [], "refuse a populated database");
    ownsTable = true;
    await db.synchronize();
    db.subscribers.push({ beforeQuery: event => executed.push({ sql: event.query, params: event.parameters }) });
  } else {
    await db.buildMetadatas();
    const sql = new DatabaseSync(":memory:");
    t.after(() => sql.close());
    const fields = db.getMetadata(AiJobEntity).columns.map(col => {
      if (col.propertyName === "id") return "id TEXT PRIMARY KEY";
      return '"' + col.databaseName + '"';
    });
    sql.exec("CREATE TABLE ai_job (" + fields.join(",") + ")");
    let held = false;
    sql.function("GET_LOCK", (_name, _seconds) => Number(held = true));
    sql.function("RELEASE_LOCK", _name => { held = false; return 1; });
    sql.function("IS_USED_LOCK", _name => held ? 1 : null);
    sql.function("CONNECTION_ID", () => 1);
    const create = db.createQueryRunner.bind(db);
    db.createQueryRunner = () => {
      const runner = create();
      runner.connect = async () => {};
      runner.release = async () => {};
      runner.query = async (query, params = [], structured = false) => {
        executed.push({ sql: query, params });
        const statement = sql.prepare(query.replace(/CURRENT_TIMESTAMP\(6\)/g, "CURRENT_TIMESTAMP").replace(/ FOR (UPDATE|SHARE)$/, ""));
        const values = params.map(v => v instanceof Date ? v.toISOString() : v);
        if (/^(?:SELECT|EXPLAIN)/i.test(query)) {
          const records = statement.all(...values);
          return structured ? { records } : records;
        }
        const { changes } = statement.run(...values);
        return structured ? { affected: changes, raw: {}, records: [] } : [];
      };
      return runner;
    };
  }
  return { db, executed };
}

for (const maria of [false, true]) {
  test("queue scan, hydration and heartbeats preserve fenced claim order in " + (maria ? "MariaDB" : "SQLite"), {
    skip: maria && !configPath && "needs LLMOJ_AI_SCHEDULER_TEST_DB_CONFIG", timeout: 60000
  }, async t => {
    const { db, executed } = await database(t, maria);
    const jobs = db.getRepository(AiJobEntity);
    const ids = Array.from({ length: 4 }, () => randomUUID());
    const image = "i".repeat(24 * 1024);
    const seed = async () => {
      for (const [i, id] of ids.entries()) {
        const when = new Date(1700000000000 + i * 1000);
        await db.query("INSERT INTO ai_job (id,ownerId,problemId,action,status,step,progress,attempt,revision,input,state,timeline,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [id, [1,1,2,3][i], [10,20,30,40][i], "tags", "queued", "queued", 0, 0, 1,
            JSON.stringify({ count: 5, ...(i % 2 ? { image } : {}) }), '{"completed":[]}',
            '{"entries":[],"omitted":0}', when, when]);
      }
    };
    await seed();
    const starts = [];
    let scope = true;
    const coordinator = new AiJobCoordinator(db, jobs, { userHasPrivilege: async () => true },
      { findProblemById: async id => ({ id }) }, { userHasPermission: async () => true }, {
        config: async () => ({ maxConcurrentJobs: 1 })
      });
    // Scope the user fixture to identity reads. Job reads and updates go through the database driver.
    const getRepository = db.getRepository.bind(db);
    db.getRepository = entity => entity.name === "UserEntity" ? { findOneBy: async ({ id }) => ({ id }) } : getRepository(entity);
    coordinator.withRuntime = (_owner, _job, work) => work();
    coordinator.registerWorkflow({
      async execute(job) {
        starts.push(job.id);
        assert.equal(job.input.image, ids.indexOf(job.id) % 2 ? image : undefined, "full winner");
        assert.equal(job.attempt, 1);
        if (scope) {
          scope = false;
          await coordinator.assertJob(job);
          await deadline(620); // one real heartbeat while the slot stays occupied
        }
        if (job.id === ids[0]) await deadline(40);
      }
    });
    executed.length = 0;
    await coordinator.work();
    assert.deepEqual(starts, [ids[0], ids[2], ids[3], ids[1]]);
    const reads = executed.filter(({ sql }) => /^SELECT.*FROM `ai_job`/i.test(sql));
    const scans = reads.filter(r => /ORDER BY/.test(r.sql));
    const heartbeats = reads.filter(r => !/ORDER BY/.test(r.sql) && !/`action`/.test(r.sql));
    assert(scans.length >= 2);
    assert(heartbeats.length > 0);
    const heavy = /\.(?:`input`|`state`|`timeline`)/;
    const hydrations = reads.filter(r => heavy.test(r.sql));
    assert.equal(hydrations.length, ids.length, "only the four owned winners are hydrated");
    for (const read of hydrations) {
      assert.match(read.sql.split(" WHERE ")[1], /`status` = \?.*`runToken` = \?/);
      const earlier = executed.slice(0, executed.indexOf(read));
      assert(earlier.some(r => /^UPDATE `ai_job`/.test(r.sql) && r.params?.includes(read.params.at(-1))));
    }
    for (const { sql } of scans) assert.doesNotMatch(sql, /\.`(?:input|state|timeline|projection|error|progress)`/);
    for (const { sql } of heartbeats) assert.doesNotMatch(sql.split(" FROM ")[0], /\.`(?:ownerId|problemId|createdAt|input|state|timeline|projection)`/);
    assert.deepEqual((await jobs.find()).map(row => row.status), Array(4).fill("completed"));

    for (const race of ["cancel", "loseLock"]) {
      await jobs.update(ids[0], { status: "queued", runToken: null, attempt: 0 });
      const lockRunner = db.createQueryRunner();
      const dbForWork = { options: db.options, createQueryRunner: () => lockRunner };
      let opened = false;
      const original = coordinator.configuration.config;
      coordinator.configuration.config = async () => {
        if (!opened) {
          opened = true;
          if (race === "cancel") await jobs.update(ids[0], { status: "cancelled" });
          else await lockRunner.query("SELECT RELEASE_LOCK(?)", [aiWorkerLockName(db.options.database)]);
        }
        return { maxConcurrentJobs: 1 };
      };
      coordinator.db = dbForWork;
      await coordinator.work();
      coordinator.configuration.config = original;
      assert.equal(starts.length, 4);
      const row = await jobs.findOneByOrFail({ id: ids[0] });
      assert.equal(row.attempt, 0);
      assert.equal(row.status, race === "cancel" ? "cancelled" : "queued");
    }
  });
}
