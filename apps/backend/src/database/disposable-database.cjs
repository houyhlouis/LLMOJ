const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DataSource, getMetadataArgsStorage } = require("typeorm");
const { LockLeaseSubscriber } = require("../redis/lock-lease.subscriber.ts");

function applicationEntities() {
  for (const entity of fs.globSync("**/*.entity.ts", { cwd: path.join(__dirname, "..") }))
    require(path.join(__dirname, "..", entity));
  return getMetadataArgsStorage().tables.map(t => t.target);
}

// These tests use real FK cascades, raw SQL and transaction locks, so require a dedicated empty database.
async function disposableDatabase(t, configPath, name) {
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")).services.database;
  assert.equal(config.database, "llmoj_test_" + name);
  const entities = applicationEntities();
  const db = await new DataSource({ ...config, entities, subscribers: [LockLeaseSubscriber],
    synchronize: false, dropSchema: false, migrationsRun: false, logging: false }).initialize();
  let owns = false;
  t.after(async () => {
    try {
      if (!owns) return;
      const runner = db.createQueryRunner();
      try {
        await runner.query("SET FOREIGN_KEY_CHECKS=0");
        for (const entity of db.entityMetadatas)
          await runner.query("DROP TABLE IF EXISTS " + db.driver.escape(entity.tableName));
      } finally {
        await runner.query("SET FOREIGN_KEY_CHECKS=1");
        await runner.release();
      }
    } finally { await db.destroy(); }
  });
  assert.deepEqual(await db.query("SHOW TABLES"), [], "The dedicated database must be empty");
  owns = true;
  await db.synchronize();
  return db;
}

function createUser(db, username, isAdmin = false) {
  return db.getRepository("user").save({ username, email: username + "@example.invalid",
    nickname: "", bio: "", avatarInfo: "", isAdmin, acceptedProblemCount: 0, submissionCount: 0, rating: 0, publicEmail: false });
}

function createContest(db, owner, start = Date.now() - 60000, end = Date.now() + 60000) {
  return db.getRepository("contest").save({ title: "Competition", rule: "strictioi", isPublic: true, adminIds: [],
    description: "", subtitle: "", languages: ["cpp:c++17"], ownerId: owner.id,
    startTime: new Date(start), endTime: new Date(end), createdAt: new Date() });
}

module.exports = { applicationEntities, disposableDatabase, createUser, createContest };
