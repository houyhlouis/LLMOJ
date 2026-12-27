// Offline matched replay. Run under an external timeout with --expose-gc.
// Arguments are a read-only reference checkout and either "pages" or a history size.
const { createRequire } = require("node:module");
const { join, resolve } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createHash } = require("node:crypto");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const sha = value =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_key, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
          : v
      )
    )
    .digest("hex");
const ref = process.argv[2];
const mode = process.argv[3];
assert.ok(ref && ["pages", "24000", "32000"].includes(mode));
assert.ok(global.gc);
const startTime = new Date("2026-01-02T12:00:00Z");
const endTime = new Date(+startTime + 7200000);
const stamp = value => new Date(value).toISOString().slice(0, 19).replace("T", " ");
const size = mode === "pages" ? 300 : Number(mode);
const names = ["guest", "participant", "jury", "member", "revoked"];
const quantile = (values, p) =>
  +values
    .slice()
    .sort((a, b) => a - b)
    [Math.ceil(values.length * p) - 1].toFixed(2);
process.env.LLMOJ_CONTEST_CLARIFICATIONS = "0";
process.env.LLMOJ_CONTEST_REJUDGE_CANDIDATES = "0";
String.prototype.format ||= function (...args) {
  return require("node:util").format(String(this), ...args);
};

async function fixture(root, current) {
  const label = current ? "current" : "reference";
  const load = createRequire(join(resolve(root), "apps/backend/package.json"));
  load("reflect-metadata");
  const main = load.resolve("./dist/main");
  require.cache[main] = { id: main, filename: main, loaded: true, exports: { appGitRepoInfo: {} } };
  load("@nestjs/common").Logger.overrideLogger(false);
  const { DataSource } = load("typeorm");
  const { ContestService } = load("./dist/contest/contest.service");
  const { ContestAccessService } = load("./dist/contest/contest-access.service");
  const { ContestProblemService } = load("./dist/contest/contest-problem.service");
  const { ContestScoreService } = load("./dist/contest/contest-score.service");
  const { ContestScoreRevisionService } = load("./dist/submission/contest-score-revision.service");
  const { UserPrivilegeService } = load("./dist/user/user-privilege.service");
  const { SubmissionProgressGateway } = load("./dist/submission/submission-progress.gateway");
  const { SubmissionService } = load("./dist/submission/submission.service");
  const { requestContext } = load("./dist/common/request-context");
  const db = new DataSource({
    type: "mariadb",
    database: "contest_fixture",
    entities: [join(resolve(root), "apps/backend/dist/**/*.entity.js")]
  });
  await db.buildMetadatas();
  const sql = new DatabaseSync(":memory:");
  sql.function("JSON_CONTAINS", (json, v) => Number(JSON.parse(json)?.includes(JSON.parse(v)) ?? false));
  const tables = [
    "contest",
    "contest_problem",
    "user",
    "team",
    "team_member",
    "team_resource",
    "user_privilege",
    "user_permission_rule",
    "submission",
    "submission_detail",
    "contest_virtual_participation",
    "judge_job",
    "contest_rejudge_batch",
    "contest_rejudge_candidate"
  ];
  if (current)
    tables.push(
      "contest_score_revision",
      "contest_score_change",
      "submission_subtask_score",
      "contest_grade_release",
      "contest_grade_delta"
    );
  for (const name of tables) {
    const meta = db.getMetadata(name);
    const columns = meta.columns.map(
      c =>
        '"' +
        c.databaseName +
        '"' +
        (c.type === Number || c.type === "int" || c.type === "integer" || c.type === "bigint" ? " INTEGER" : "")
    );
    sql.exec(
      'CREATE TABLE "' +
        name +
        '" (' +
        columns.join(",") +
        ", PRIMARY KEY(" +
        meta.primaryColumns.map(c => '"' + c.databaseName + '"').join(",") +
        "))"
    );
    for (const index of meta.indices) {
      sql.exec(
        'CREATE INDEX "' +
          index.name +
          '" ON "' +
          name +
          '" (' +
          index.columns.map(c => '"' + c.databaseName + '"').join(",") +
          ")"
      );
    }
  }
  const users = [
    null,
    ...Array.from({ length: 4 }, (_, i) => ({ id: i + 1, username: "user" + (i + 1), isAdmin: i === 1 }))
  ];
  sql.exec(`INSERT INTO contest(id,title,subtitle,description,rule,ruleOptions,startTime,endTime,ownerId,adminIds,isPublic,hideStatistics,languages,createdAt)
    VALUES (1,'Final','','','strictioi','{}','${stamp(startTime)}','${stamp(endTime)}',2,'[]',1,0,'[]','${stamp(startTime)}');
    INSERT INTO user_permission_rule(userId,permission,allowed) VALUES(4,'ViewContestScoreboard',0);
    INSERT INTO team(id,ownerId,archived) VALUES(1,2,0);
    INSERT INTO team_member(id,teamId,userId,status,permissions) VALUES(1,1,3,'member','[]');
    INSERT INTO contest_virtual_participation(id,userId,contestId,startTime,endTime,createdAt)
      VALUES(1,5,1,'2026-01-03 12:00:00','2026-01-03 14:00:00','2026-01-03 12:00:00');`);
  const addUser = sql.prepare("INSERT INTO user(id,username,isAdmin) VALUES(?,?,?)");
  const userCount = mode === "pages" ? 100 : 500;
  for (let i = 1; i <= userCount; i++) addUser.run(i, "user" + i, Number(i === 2));
  const problems = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, weight: 1 }));
  for (const p of problems)
    sql
      .prepare(
        "INSERT INTO contest_problem(id,contestId,problemId,position,title,weight,subtaskAllOrNothing,inputFilename,outputFilename,attachments) VALUES(?,1,?,?,?,1,0,'','','[]')"
      )
      .run(p.id, p.id, p.id, "Slot " + p.id);
  const submit = sql.prepare(
    "INSERT INTO submission(id,contestId,contestProblemId,submitterId,problemId,isPublic,status,score,submitTime,problemDataVersionId) VALUES(?,1,?,?,?,1,?,?,?,?)"
  );
  const addDetail = sql.prepare("INSERT INTO submission_detail(submissionId,result) VALUES(?,?)");
  const projection =
    current &&
    sql.prepare(
      "INSERT INTO submission_subtask_score(submissionId,versionId,status,grade,resultDigest) VALUES(?,?,?,?,?)"
    );
  const { scoreProjection } = current ? load("./dist/submission/contest-score-projection") : {};
  sql.exec("BEGIN");
  for (let i = 1; i <= size; i++) {
    const user = 1 + (i % userCount);
    const slot = 1 + (i % 6);
    const version = 1 + (i % 3);
    const earned = (i % 5) * 10;
    const status = ["Hacked", "Fake", "WrongAnswer"][i % 29] ?? "PartiallyCorrect";
    submit.run(
      i,
      slot,
      user,
      slot,
      status,
      earned,
      stamp(+startTime + (user === 5 ? 86400000 : 0) + (i % 7200) * 1000),
      version
    );
    const result = {
      subtasks: [
        { score: earned, fullScore: 50 },
        { score: 0, fullScore: 50 }
      ],
      compile: { message: "x".repeat(256) },
      testcaseResult: { a: { status: "WrongAnswer" } }
    };
    addDetail.run(i, JSON.stringify(result));
    if (current) {
      const projected = scoreProjection({ id: i, status, problemDataVersionId: version }, result);
      projection.run(i, version, status, JSON.stringify(projected.grade), projected.resultDigest);
    }
  }
  sql.exec("COMMIT");
  if (mode !== "pages") console.error(label, "seeded", size);
  const runner = db.createQueryRunner();
  db.createQueryRunner = () => runner;
  runner.release = async () => {};
  let bytes = 0,
    queries = 0,
    peak = 0;
  const sample = () => (peak = Math.max(peak, process.memoryUsage().heapUsed));
  const plans = new Map();
  runner.query = async (text, params = [], structured) => {
    queries++;
    if (text.startsWith("SET TRANSACTION")) return;
    if (text === "START TRANSACTION") return sql.exec("BEGIN");
    const args = params.map(v => (v instanceof Date ? stamp(v) : typeof v === "boolean" ? Number(v) : v));
    const statement = text.replace(/BINARY /g, "").replaceAll("NOW(3)", "CURRENT_TIMESTAMP");
    if (statement.includes("FROM `submission` `s`") && !plans.has(statement)) {
      plans.set(
        statement,
        sql
          .prepare("EXPLAIN QUERY PLAN " + statement)
          .all(...args)
          .map(row => row.detail)
      );
    }
    const records = sql.prepare(statement).all(...args);
    if (mode !== "pages") {
      sample();
      for (const row of records) bytes += Buffer.byteLength(JSON.stringify(row));
    }
    return structured ? { records } : records;
  };
  const scores = new ContestScoreService(db);
  const privileges = new UserPrivilegeService(db, db.getRepository("user_privilege"));
  const access = new ContestAccessService(db, privileges);
  const service = new ContestService(db, access, scores, new ContestProblemService(db));
  let revision = 0;
  scores.scoreRevisions = current ? new ContestScoreRevisionService(db) : { revision: async () => String(revision) };
  function change() {
    revision++;
    const id = 1 + revision;
    const user = (id % userCount) + 1;
    sql.prepare("UPDATE submission SET score=50 WHERE id=?").run(id);
    if (current)
      sql.prepare("INSERT INTO contest_score_change(contestId,isVirtual,submitterId) VALUES(1,0,?)").run(user);
  }
  const contest = { id: 1, startTime, endTime, rule: "strictioi" };
  const clear = () => {
    queries = 0;
    peak = 0;
    bytes = 0;
  };
  async function timed(run, n) {
    const latencies = [],
      lags = [],
      memory = [],
      payloads = [],
      counts = [];
    for (let i = 0; i < n; i++) {
      if (mode !== "pages") global.gc();
      clear();
      const before = process.memoryUsage().heapUsed;
      const start = performance.now();
      const lag = sleep(1).then(() => performance.now() - start - 1);
      const value = await run();
      assert.ok(value);
      latencies.push(performance.now() - start);
      sample();
      memory.push(peak - before);
      counts.push(queries);
      payloads.push(bytes);
      lags.push(await lag);
    }
    return {
      n,
      p50: quantile(latencies, 0.5),
      p95: quantile(latencies, 0.95),
      sql: quantile(counts, 0.5),
      ...(mode !== "pages"
        ? { sqlJSON: quantile(payloads, 0.5), sampledHeapDelta: Math.max(...memory), timerLag95: quantile(lags, 0.95) }
        : {})
    };
  }
  async function pages() {
    const evidence = {};
    const call = (actor, action) =>
      requestContext.run({}, async () => {
        try {
          const result = await service[action](actor, 1);
          delete result.serverTime;
          return JSON.parse(JSON.stringify(result));
        } catch (error) {
          if (error.getStatus?.() === 403) return 403;
          throw error;
        }
      });
    for (const scope of ["closed", "live", "team", "removed"]) {
      if (scope === "team")
        sql.exec(
          "INSERT INTO team_resource(id,teamId,kind,resourceId,visibility,archived,invitedUserIds) VALUES(1,1,'contest',1,'private',0,'[]')"
        );
      if (scope === "removed") sql.exec("DELETE FROM team_member");
      for (const rule of ["acm", "ioi", "strictioi", "noi"]) {
        sql
          .prepare("UPDATE contest SET rule=?,endTime=?")
          .run(rule, scope === "live" ? "2099-01-01 00:00:00" : stamp(endTime));
        for (const [i, actor] of users.entries()) {
          for (const action of ["detail", "ranklist", "export"]) {
            const result = await call(actor, action);
            evidence[[scope, rule, names[i], action].join("/")] = typeof result === "number" ? result : sha(result);
          }
        }
      }
    }
    assert.equal(evidence["removed/ioi/member/detail"], 403);
    assert.equal(evidence["closed/ioi/revoked/ranklist"], 403);
    assert.notEqual(evidence["team/ioi/member/ranklist"], 403);
    assert.notEqual(evidence["closed/ioi/jury/export"], 403);
    sql.exec("DELETE FROM team_resource;UPDATE contest SET rule='ioi',endTime='2099-01-01 00:00:00'");
    const timing = {};
    change();
    sql.exec(
      "UPDATE submission SET submitTime='2026-01-02 12:00:00',status='Accepted',score=100;DELETE FROM contest_virtual_participation"
    );
    if (current) sql.exec("INSERT INTO contest_score_change(contestId,isVirtual,submitterId) VALUES(1,0,NULL)");
    const tied = (await service.ranklist(users[1], 1)).rows;
    assert.equal(tied.length, 100);
    assert.equal(new Set(tied.map(row => row.rank)).size, 1);
    if (current) {
      const chunks = [];
      for (let i = 1; i <= 6; i++) chunks.push(...(await service.ranklist(users[1], 1, false, i, 17)).rows);
      assert.deepEqual(chunks, tied);
    }
    evidence.ties = sha(tied);
    sql.exec("UPDATE submission SET status='Pending',contestId=NULL");
    const ids = Array.from({ length: 100 }, (_, i) => i + 1);
    const metric = { inc() {}, dec() {} };
    const submissions = Object.assign(Object.create(SubmissionService.prototype), {
      submissionRepository: db.getRepository("submission")
    });
    const gateway = new SubmissionProgressGateway(
      { config: { security: { sessionSecret: require("node:crypto").randomUUID() } } },
      submissions,
      { gauge: () => metric, counter: () => metric },
      {},
      privileges,
      {},
      {},
      { userHasTeamResourceAccess: async () => true }
    );
    gateway.server = { sockets: new Map() };
    const subscriptionKey = gateway.encodeSubscription({ submissionIds: ids, type: 0, userId: null, sessionId: null });
    const client = {
      id: "fixture",
      connected: true,
      handshake: { query: { subscriptionKey } },
      disconnect() {
        this.connected = false;
      }
    };
    timing.progress = await timed(async () => {
      await gateway.handleConnection(client);
      assert.equal(gateway.rooms.size, 100);
      gateway.handleDisconnect(client);
      return true;
    }, 10);
    sql.exec("UPDATE submission SET contestId=1,status='Accepted';UPDATE contest SET rule='ioi'");
    return {
      timing,
      evidence,
      run: async action => {
        clear();
        const start = performance.now();
        const result = await call(users[1], action);
        const ms = performance.now() - start;
        assert.notEqual(result, 403);
        return { ms, queries };
      },
      close: () => sql.close()
    };
  }
  async function history() {
    const evidence = {},
      timing = {};
    for (const rule of process.argv[4] ? [process.argv[4]] : ["ioi", "strictioi"]) {
      contest.rule = rule;
      const cold = async () => {
        scores.scoreCache?.clear();
        return scores.contestScores(contest, problems);
      };
      evidence[rule] = sha(await cold());
      timing[rule] = await timed(cold, 5);
      console.error(label, rule, "cold", JSON.stringify(timing[rule]));
      timing[rule + "Refresh"] = await timed(async () => {
        change();
        return scores.contestScores(contest, problems);
      }, 5);
      console.error(label, rule, "refresh", JSON.stringify(timing[rule + "Refresh"]));
      evidence[rule + "Refresh"] = sha(await scores.contestScores(contest, problems));
      evidence[rule + "Virtual"] = sha(await scores.virtualScores(contest, problems, 29999));
      let second = 30;
      timing[rule + "Virtual"] = await timed(async () => scores.virtualScores(contest, problems, 1000 * second++), 5);
    }
    return { evidence, timing, plans: [...plans.values()].slice(0, 4) };
  }
  if (mode === "pages") return pages();
  try {
    return await history();
  } finally {
    sql.close();
  }
}
(async () => {
  const reference = await fixture(ref, false);
  global.gc();
  const current = await fixture(join(__dirname, "../../../.."), true);
  assert.deepEqual(current.evidence, reference.evidence);
  if (mode === "pages") {
    for (const action of ["detail", "ranklist"]) {
      const samples = new Map([
        [reference, []],
        [current, []]
      ]);
      for (let i = 0; i < 130; i++) {
        for (const fixture of i % 2 ? [reference, current] : [current, reference]) {
          const run = await fixture.run(action);
          if (i >= 10) samples.get(fixture).push(run);
        }
        await sleep(1);
      }
      for (const [fixture, rows] of samples) {
        const latencies = rows.map(r => r.ms);
        fixture.timing[action] = {
          n: rows.length,
          p50: quantile(latencies, 0.5),
          p95: quantile(latencies, 0.95),
          sql: quantile(
            rows.map(r => r.queries),
            0.5
          )
        };
      }
    }
    reference.close();
    current.close();
  }
  console.log(
    JSON.stringify({
      size,
      matched: Object.keys(reference.evidence).length,
      before: reference.timing,
      after: current.timing,
      plans: [reference.plans, current.plans]
    })
  );
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
