// Execute the exact production listing and badge SELECTs from TypeORM in process.
// MariaDB integration separately exercises row locks, durable receipts, mutations and FK cascades.
const assert = require("node:assert/strict");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
require("../redis/register-typescript.cjs");
const { DataSource } = require("typeorm");
const { ContestClarificationService } = require("./contest-clarification.service.ts");
const entities = require("./contest-clarification.entity.ts");
const { ContestEntity } = require("./contest.entity.ts");
const { UserEntity } = require("../user/user.entity.ts");
const { UserAuthEntity } = require("../auth/user-auth.entity.ts");

test("private replies, moderation, translations and historical publications agree across list and count queries", async t => {
  const ds = new DataSource({ type: "mariadb", database: "llmoj_test_clarification_queries",
    entities: [UserEntity, UserAuthEntity, ContestEntity, ...Object.values(entities)] });
  await ds.buildMetadatas();
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE user (id INTEGER PRIMARY KEY, username TEXT);
    CREATE TABLE contest_clarification (id INTEGER PRIMARY KEY, contestId INT, authorId INT, kind TEXT, problemId INT,
      contents TEXT, createdAt INT, publicSince INT, hidden INT, revision INT, latestAnswerId INT);
    CREATE TABLE contest_clarification_answer (id INTEGER PRIMARY KEY, clarificationId INT, authorId INT,
      visibility TEXT, contents TEXT, answeredAt INT);
    CREATE TABLE contest_clarification_read (clarificationId INT, userId INT, revision INT, answerId INT);
    CREATE INDEX published ON contest_clarification(contestId,hidden,publicSince,id);
    CREATE INDEX personal ON contest_clarification(authorId,contestId,kind,createdAt);
    INSERT INTO user VALUES (1,'jury'), (2,'asker'), (3,'reader');
    INSERT INTO contest_clarification VALUES
      (1,7,2,'question',12,'{"en_US":"unanswered"}',1000,NULL,0,1,NULL),
      (2,7,2,'question',12,'{"en_US":"question"}',2000,5000,0,1,4),
      (3,7,1,'announcement',NULL,'{"zh_CN":"双语","en_US":"announcement"}',3000,3000,0,1,NULL),
      (4,7,1,'announcement',NULL,'{"en_US":"hidden"}',1000,NULL,1,1,NULL),
      (5,8,1,'announcement',NULL,'{"en_US":"wrong contest"}',1000,NULL,0,1,NULL);
    INSERT INTO contest_clarification_answer VALUES
      (1,2,1,'private','{"zh_CN":"private translation"}',2000),
      (2,2,1,'public','{"en_US":"first public answer"}',5000),
      (4,2,1,'public','{"en_US":"second public answer"}',6000);
    INSERT INTO contest_clarification_read VALUES (2,3,1,2);
  `);
  const runner = ds.createQueryRunner();
  const queries = [];
  runner.query = async (sql, params) => {
    const values = params.map(v => v instanceof Date ? +v : v);
    queries.push([sql, values]);
    return { records: db.prepare(sql).all(...values) };
  };
  const manager = ds.createEntityManager(runner);
  const service = new ContestClarificationService(ds, null);
  async function snapshot(userId, cutoff, canRead = true) {
    const viewer = { userId, access: { contest: { id: 7 }, manager: userId === 1,
      virtualRun: cutoff ? {} : null, now: cutoff }, canRead };
    const rows = await service.items(manager, viewer).orderBy("c.id", "DESC").getRawMany();
    const counts = await service.counts(manager, viewer);
    assert.equal(counts.total, rows.length);
    assert.equal(counts.unread, rows.filter(r => r.unread).length);
    return { rows: rows.map(r => service.present(r, viewer, "zh_CN")), counts };
  }
  assert.deepEqual((await snapshot(0, null, false)).rows, []);
  const jury = await snapshot(1);
  assert.deepEqual(jury.rows.map(r => r.id), [4,3,2,1]);
  assert.equal(jury.rows[2].author.username, "asker");
  assert.equal(jury.rows[2].answer.answeredBy.username, "jury");
  assert.deepEqual((await snapshot(2)).rows.map(r => r.id), [3,2,1]);
  const ordinary = await snapshot(3);
  assert.equal(ordinary.counts.unread, 2);
  const [sql, params] = queries.at(-1);
  assert.doesNotMatch(sql, /contents|username|submission|rank/i, "badge never fetches texts, identities or standings");
  const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...params).map(row => row.detail).join("\n");
  assert.match(plan, /INDEX published/);
  assert.match(plan, /INDEX personal/);
  assert.deepEqual(ordinary.rows.map(r => r.content), ["双语", "question"]);
  assert.equal(ordinary.rows[0].contents, undefined);
  assert.equal(ordinary.rows[1].author, null);
  assert.equal(ordinary.rows[1].answer.answeredBy, undefined);
  assert.deepEqual((await snapshot(3, 2999)).rows, []);
  assert.deepEqual((await snapshot(3, 4999)).rows.map(r => r.id), [3]);
  const step = await snapshot(3, 5000);
  assert.equal(step.rows[1].answer.content, "first public answer");
  assert.equal(step.counts.unread, 1);
  db.exec("UPDATE contest_clarification_answer SET visibility='private' WHERE id=4");
  assert.deepEqual((await snapshot(3, 5000)).rows.map(r => r.id), [3]);
  assert.deepEqual((await snapshot(3)).rows.map(r => r.id), [3]);
  assert.equal((await snapshot(2)).rows[1].answer.visibility, "private");
  db.exec("UPDATE contest_clarification SET publicSince=8000 WHERE id=2");
  db.exec("UPDATE contest_clarification_answer SET visibility='public' WHERE id=4");
  assert.deepEqual((await snapshot(3, 6000)).rows.map(r => r.id), [3], "republishing must not restore withdrawn versions");
});
