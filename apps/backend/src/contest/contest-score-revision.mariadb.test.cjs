/* On a disposable MariaDB database (never a production one): a contest's score revision moves on after the real
   COMMIT of a transaction that changed one of its submissions, not after a savepoint or a rollback. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2019,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
      }
    }).outputText,
    filename
  );
require("@nestjs/common").Logger.overrideLogger(false);
const { DataSource } = require("typeorm");
const { StatisticsOutboxEntity } = require("../submission/statistics-outbox.entity.ts");
const { StatisticsOutboxService } = require("../submission/statistics-outbox.service.ts");
const { ContestScoreRevisionService } = require("../submission/contest-score-revision.service.ts");
const { ContestScoreChangeEntity, ContestScoreRevisionEntity } = require("../submission/contest-score-revision.entity.ts");
const { ContestVirtualParticipationEntity } = require("./contest-virtual-participation.entity.ts");
const { ContestEntity } = require("./contest.entity.ts");
const { UserEntity } = require("../user/user.entity.ts");
const { UserAuthEntity } = require("../auth/user-auth.entity.ts");

const configPath = process.env.LLMOJ_OPERATIONS_TEST_DB_CONFIG;

test("contest score revisions follow commits", { skip: !configPath && "needs LLMOJ_OPERATIONS_TEST_DB_CONFIG" }, async t => {
  const { database } = JSON.parse(fs.readFileSync(configPath, "utf8")).services;
  const entities = [StatisticsOutboxEntity, ContestScoreRevisionEntity, ContestScoreChangeEntity, ContestVirtualParticipationEntity,
    require("./contest-publication.entity.ts").ContestGradeGenerationEntity, ContestEntity, UserEntity, UserAuthEntity];
  const ds = new DataSource({ ...database, entities, synchronize: true, dropSchema: true, logging: false });
  await ds.initialize();
  t.after(() => ds.destroy());

  const counters = new Map();
  const redis = {
    increment: async key => counters.set(key, (counters.get(key) ?? 0) + 1),
    cacheGet: async key => (counters.has(key) ? String(counters.get(key)) : null)
  };
  const revisions = new ContestScoreRevisionService(ds, redis);
  revisions.onModuleInit();
  t.after(() => revisions.onModuleDestroy());
  const outbox = Object.assign(Object.create(StatisticsOutboxService.prototype), { connection: ds, contestScores: revisions });
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const start = new Date("2026-01-01T12:00:00Z");
  const end = new Date(+start + 3600000);
  const submission = (contestId, status, submitTime = start) => ({ problemId: 1, submitterId: 2, contestId, status, submitTime });

  assert.equal(await revisions.revision(29), "0");
  await ds.transaction(async manager => {
    assert.deepEqual(await outbox.record(manager, null, submission(29, "Pending")), []);
    await settle();
    assert.equal(await revisions.revision(29), "0", "not before the commit");
  });
  await settle();
  assert.equal(await revisions.revision(29), "1");

  // Rolled back: nothing changed
  await assert.rejects(
    ds.transaction(async manager => {
      await outbox.record(manager, submission(29, "Pending"), submission(29, "Accepted"));
      throw new Error("rolled back");
    }),
    /rolled back/
  );
  await settle();
  assert.equal(await revisions.revision(29), "1");

  // A savepoint released inside the transaction isn't its commit
  await ds.transaction(async manager => {
    await manager.transaction(async inner => outbox.record(inner, submission(12, "Pending"), submission(12, "Accepted")));
    await settle();
    assert.equal(await revisions.revision(12), "0");
  });
  await settle();
  assert.equal(await revisions.revision(12), "1");

  // Non-contest submissions keep their count records, and touch no contest
  const ids = await ds.transaction(manager => outbox.record(manager, null, submission(null, "Accepted")));
  assert.equal(ids.length, 2);
  await settle();
  assert.deepEqual([...counters.keys()].sort(), ["contest-score-revision:12", "contest-score-revision:29"]);

  // A real virtual submission, including its subsequent moderation/rejudge, advances only the virtual revision.
  await ds.manager.insert(UserEntity, {
    id: 2, username: "runner", email: "runner@example.test", nickname: "", bio: "", avatarInfo: "",
    isAdmin: false, acceptedProblemCount: 0, submissionCount: 0, rating: 0, publicEmail: false
  });
  await ds.manager.insert(ContestEntity, {
    id: 29, title: "race", subtitle: "", description: "", rule: "ioi", startTime: start, endTime: end,
    ownerId: 1, adminIds: [], isPublic: true, hideStatistics: false, languages: [], createdAt: start
  });
  await ds.manager.insert(ContestVirtualParticipationEntity, {
    contestId: 29, userId: 2, startTime: end, endTime: new Date(+end + 3600000), createdAt: end
  });
  await ds.transaction(async manager => {
    await outbox.record(manager, null, submission(29, "Pending", end));
    await outbox.record(manager, submission(29, "Pending", end), submission(29, "Fake", end));
    assert.equal(await revisions.revision(29, true), "1:0");
    assert.equal(await revisions.revision(29, true, manager), "1:2");
  });
  await settle();
  assert.equal(await revisions.revision(29), "1");
  assert.equal(await revisions.revision(29, true), "1:2");
  assert.equal(counters.get("contest-virtual-score-revision:29"), 1, "coalesce only the announcement");
  await assert.rejects(ds.transaction(async manager => {
    await outbox.record(manager, submission(29, "Fake", end), submission(29, "Pending", end));
    throw new Error("rollback virtual");
  }), /rollback virtual/);
  await settle();
  assert.equal(await revisions.revision(29, true), "1:2");
  // Lose every Redis notification. Each writer already has a snapshot when the first one commits.
  redis.increment = async () => { throw new Error("notification interrupted"); };
  const writers = Array.from({ length: 4 }, () => ds.createQueryRunner());
  try {
    for (const runner of writers) {
      await runner.startTransaction("REPEATABLE READ");
      assert.equal(await revisions.revision(29, true, runner.manager), "1:2");
    }
    await Promise.all(writers.map(async runner => {
      await outbox.record(runner.manager, submission(29, "Accepted"), submission(29, "Accepted"));
      await runner.commitTransaction();
    }));
  } finally {
    for (const runner of writers) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  }
  assert.equal(await revisions.revision(29), "5");
  assert.equal(await revisions.revision(29, true), "5:2");
  assert.equal(counters.get("contest-score-revision:29"), 1);
  await ds.transaction(async manager => {
    await assert.rejects(manager.transaction(async tx => {
      await outbox.record(tx, null, submission(29, "Pending"));
      throw new Error("rollback savepoint");
    }), /rollback savepoint/);
    assert.equal(await revisions.revision(29, false, manager), "5");
    await outbox.record(manager, null, submission(29, "Pending"));
  });
  assert.equal(await revisions.revision(29), "6");

  // Control compaction explicitly below, including the ordering relative to uncommitted writers.
  await revisions.onModuleDestroy();
  await revisions.compact();
  assert.equal(await ds.manager.count(ContestScoreChangeEntity), 0);
  assert.equal(await revisions.revision(29, true), "6:2");
  assert.equal(await revisions.revision(12), "1");
  await ds.manager.insert(ContestScoreRevisionEntity, { contestId: 34, officialRevision: "9007199254740993" });
  await ds.transaction(async manager => {
    await revisions.noteChange(manager, 34);
    await revisions.noteChange(manager, 34);
  });
  assert.equal(await revisions.revision(34), "9007199254740995");
  assert.equal(await revisions.compact(), 2);
  assert.equal(await revisions.revision(34), "9007199254740995");

  const settings = await ds.query("SHOW SESSION VARIABLES LIKE 'innodb_snapshot_isolation'");
  for (const mode of settings.length ? ["OFF", "ON"] : [null]) {
    await t.test(`out-of-order commits during compaction (snapshot isolation ${mode ?? "unavailable"})`, async () => {
      const base = Number(await revisions.revision(29));
      const early = ds.createQueryRunner(), later = ds.createQueryRunner();
      try {
        for (const writer of [early, later]) {
          if (mode) await writer.query("SET SESSION innodb_snapshot_isolation=" + mode);
          await writer.startTransaction("REPEATABLE READ");
          assert.equal(await revisions.revision(29, true, writer.manager), base + ":2");
        }
        await outbox.record(early.manager, null, submission(29, "Pending"));
        await outbox.record(later.manager, null, submission(29, "Pending"));
        await later.commitTransaction();
        assert.equal(await revisions.revision(29), String(base + 1));
        await ds.transaction("REPEATABLE READ", async snapshot => {
          assert.equal(await revisions.revision(29, true, snapshot), (base + 1) + ":2");
          assert.equal(await snapshot.count(ContestScoreChangeEntity), 1);
          const moved = await Promise.all([revisions.compact(), revisions.compact()]);
          assert.equal(moved[0] + moved[1], 1);
          assert.equal(await ds.manager.count(ContestScoreChangeEntity), 0);
          assert.equal(await revisions.revision(29), String(base + 1));
          assert.equal(await revisions.revision(29, false, early.manager), String(base + 1));
          await early.commitTransaction();
          assert.equal(await revisions.revision(29), String(base + 2));
          assert.equal(await snapshot.count(ContestScoreChangeEntity), 1);
          assert.equal(await revisions.revision(29, true, snapshot), (base + 1) + ":2");
        });
        assert.equal(await revisions.compact(), 1, "the earlier ID still counts after committing later");
        assert.equal(await revisions.compact(), 0);
        assert.equal(await revisions.revision(29, true), (base + 2) + ":2");
      } finally {
        for (const writer of [early, later]) {
          if (writer.isTransactionActive) await writer.rollbackTransaction();
          if (mode) await writer.query("SET SESSION innodb_snapshot_isolation=DEFAULT");
          await writer.release();
        }
      }
    });
  }
});
