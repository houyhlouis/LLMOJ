const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { DataSource } = require("typeorm");

const { UserPrivilegeService } = require("../auth/registration-test-helpers.cjs");
const { AuthMiddleware } = require("../auth/auth.middleware.ts");
const { AuthSessionService } = require("../auth/auth-session.service.ts");
const { AccessGuard } = require("./access.guard.ts");
const { requestContext } = require("../common/request-context.ts");
const { ContestAccessService } = require("../contest/contest-access.service.ts");
const { ContestController } = require("../contest/contest.controller.ts");
const { ContestProblemService } = require("../contest/contest-problem.service.ts");
const { ContestScoreService } = require("../contest/contest-score.service.ts");
const { ContestService } = require("../contest/contest.service.ts");
const { ContestScoreRevisionService } = require("../submission/contest-score-revision.service.ts");
const { DiscussionService } = require("../discussion/discussion.service.ts");
const { GroupService } = require("../group/group.service.ts");
const { LocalizedContentService } = require("../localized-content/localized-content.service.ts");
const { PermissionService } = require("../permission/permission.service.ts");
const { ProblemController } = require("../problem/problem.controller.ts");
const { ProblemLockService } = require("../problem/problem-lock.service.ts");
const { bareProblemServices } = require("../problem/problem-test-services.cjs");
const { SubmissionAccessService } = require("../submission/submission-access.service.ts");
const { SubmissionController } = require("../submission/submission.controller.ts");
const { SubmissionProgressSubscriptionType } = require("../submission/submission-progress.gateway.ts");
const { SubmissionService } = require("../submission/submission.service.ts");
const { UserService } = require("../user/user.service.ts");
const { teamResourceAccess } = require("../team/team-access.ts");

const config = process.env.LLMOJ_PAGE_READS_TEST_DB_CONFIG;
const entities = [path.join(__dirname, "../**/*.entity.ts")];

// Run the MariaDB driver's actual statements against SQLite too. Only adapt
// transaction control, parameter types and TypeORM's structured result.
async function storage(t, maria, queries, entityPrefix = "") {
  if (maria) {
    const options = require("js-yaml").load(fs.readFileSync(config, "utf8")).services.database;
    assert.equal(options.database, "llmoj_test_page_reads");
    const db = await new DataSource({
      ...options,
      entities,
      synchronize: false,
      dropSchema: false,
      migrationsRun: false,
      logging: false
    }).initialize();
    let empty = false;
    t.after(async () => {
      try {
        if (empty) await db.dropDatabase();
      } finally {
        await db.destroy();
      }
    });
    assert.equal((await db.query("SHOW TABLES")).length, 0, "start with an empty test database");
    empty = true;
    await db.synchronize();
    db.subscribers.push({ beforeQuery: ({ query }) => queries.push(query) });
    return db;
  }
  const db = new DataSource({ type: "mariadb", database: "page_reads", entities, entityPrefix });
  await db.buildMetadatas();
  const rows = new DatabaseSync(":memory:");
  t.after(() => rows.close());
  rows.function("JSON_CONTAINS", (json, needle) => Number(JSON.parse(json)?.includes(JSON.parse(needle)) ?? false));
  for (const table of db.entityMetadatas) {
    const fields = table.columns.map(column => '"' + column.databaseName + '"').join(",");
    rows.exec('CREATE TABLE "' + table.tableName + '" (' + fields + ")");
  }
  const runner = db.createQueryRunner();
  db.createQueryRunner = () => runner;
  runner.release = async () => {};
  runner.query = async (sql, values = [], structured) => {
    queries.push(sql);
    if (sql === "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ") return;
    if (sql === "START TRANSACTION") return rows.exec("BEGIN");
    const args = values.map(value =>
      value instanceof Date ? timestamp(value) : typeof value === "boolean" ? +value : value
    );
    const records = rows.prepare(sql).all(...args);
    return structured ? { records } : records;
  };
  return db;
}

const timestamp = value => new Date(value).toISOString().slice(0, 19).replace("T", " ");

async function seed(db) {
  const insert = (table, row) =>
    db.query(
      "INSERT INTO `" +
        table +
        "` (`" +
        Object.keys(row).join("`,`") +
        "`) VALUES (" +
        Object.keys(row)
          .map(() => "?")
          .join(",") +
        ")",
      Object.values(row)
    );
  const now = Date.now();
  for (const id of [1, 2])
    await insert("user", {
      id,
      username: "reader" + id,
      email: "reader" + id + "@example.invalid",
      publicEmail: 0,
      avatarInfo: "",
      nickname: "",
      bio: "",
      isAdmin: Number(id === 1),
      acceptedProblemCount: 1,
      submissionCount: 1,
      rating: 0,
      registrationTime: timestamp(now)
    });
  await insert("problem", {
    id: 1,
    displayId: 1,
    type: "Traditional",
    isPublic: 1,
    ownerId: 1,
    locales: '["en_US"]',
    acceptedSubmissionCount: 1,
    submissionCount: 1
  });
  await insert("problem_sample", { problemId: 1, data: "[]" });
  await insert("problem_judge_info", {
    problemId: 1,
    judgeInfo: '{"timeLimit":1000,"private":"hidden"}',
    submittable: 1
  });
  await insert("localized_content", { objectId: 1, locale: "en_US", type: "ProblemTitle", data: "Double" });
  await insert("localized_content", { objectId: 1, locale: "en_US", type: "ProblemContent", data: "[]" });
  await insert("contest", {
    id: 1,
    title: "Running",
    subtitle: "",
    description: "",
    rule: "ioi",
    ruleOptions: "{}",
    ownerId: 1,
    adminIds: "[]",
    languages: "[]",
    isPublic: 1,
    hideStatistics: 0,
    startTime: timestamp(now - 60000),
    endTime: timestamp(now + 600000),
    createdAt: timestamp(now - 60000)
  });
  await insert("contest_problem", {
    id: 1,
    problemId: 1,
    contestId: 1,
    title: "Double",
    weight: 1,
    position: 1,
    attachments: "[]"
  });
  for (const id of [1, 2, 3])
    await insert("submission", {
      id,
      problemId: 1,
      contestId: id === 1 ? null : 1,
      contestProblemId: id === 1 ? null : 1,
      submitterId: id === 2 ? 2 : 1,
      submitTime: timestamp(now - 1000),
      status: "Accepted",
      score: 100,
      isPublic: 1
    });
  await insert("submission_detail", { submissionId: 1, content: '{"code":"answer"}', result: null });
  return insert;
}

function controllers(db) {
  const repo = name => db.getRepository(name);
  const service = (Service, members) => Object.assign(Object.create(Service.prototype), members);
  const userPrivilegeService = new UserPrivilegeService(db, repo("user_privilege"));
  const userService = service(UserService, { userRepository: repo("user"), userPrivilegeService });
  const groupService = service(GroupService, { groupMembershipRepository: repo("group_membership") });
  const permissionService = new PermissionService(
    db,
    repo("permission_for_user"),
    repo("permission_for_group"),
    groupService
  );
  const problemService = Object.assign(bareProblemServices(), {
    connection: db,
    userPrivilegeService,
    permissionService,
    configService: { config: { preference: { security: { allowNonPrivilegedUserEditPublicProblem: true } } } },
    problemRepository: repo("problem"),
    problemTagMapRepository: repo("problem_tag_map"),
    problemSampleRepository: repo("problem_sample"),
    problemFileRepository: repo("problem_file"),
    problemTypeFactoryService: { type: () => ({ preprocessJudgeInfo: info => info }) },
    localizedContentService: new LocalizedContentService(repo("localized_content"), {
      cacheGet: async () => null,
      cacheSet: async () => {}
    })
  });
  const discussionService = service(DiscussionService, {
    discussionRepository: repo("discussion"),
    userPrivilegeService
  });
  const submissionService = service(SubmissionService, {
    connection: db,
    submissionRepository: repo("submission"),
    submissionDetailRepository: repo("submission_detail"),
    userPrivilegeService
  });
  const submissionAccessService = new SubmissionAccessService(
    db,
    repo("submission"),
    problemService,
    problemService,
    userPrivilegeService
  );
  const shared = {
    problemService,
    problemAccess: problemService,
    userPrivilegeService,
    submissionService,
    userService
  };
  const scores = Object.assign(new ContestScoreService(db), { scoreRevisions: new ContestScoreRevisionService(db) });
  const contestService = new ContestService(
    db,
    new ContestAccessService(db, userPrivilegeService),
    scores,
    new ContestProblemService(db)
  );
  return {
    middleware: new AuthMiddleware(
      service(AuthSessionService, {
        userService,
        decodeSessionKey: key => [Number(key), 1],
        pending: { existsBy: async () => false },
        configService: { config: { security: {} } },
        redis: { callSessionManager: async () => 1 },
        registrationReviews: { requireApproved: async () => {} }
      }),
      userPrivilegeService
    ),
    guard: new AccessGuard(userPrivilegeService),
    privileges: userPrivilegeService,
    contest: new ContestController(contestService),
    problem: service(ProblemController, {
      ...shared,
      discussionService,
      problemTags: problemService,
      problemFiles: problemService
    }),
    submission: service(SubmissionController, { ...shared, submissionAccessService })
  };
}

for (const maria of [false, true])
  test(
    "page query budgets and access boundaries on " + (maria ? "MariaDB" : "SQLite"),
    { skip: maria && !config && "needs LLMOJ_PAGE_READS_TEST_DB_CONFIG" },
    async t => {
      const queries = [];
      const db = await storage(t, maria, queries);
      const insert = await seed(db);
      const { middleware, guard, privileges, contest, problem, submission } = controllers(db);
      const user = await db.getRepository("user").findOneByOrFail({ id: 2 });
      const admin = await db.getRepository("user").findOneByOrFail({ id: 1 });
      const page = async (route, actor, controller, body, limit) => {
        queries.length = 0;
        const req = { headers: actor ? { authorization: "Bearer " + actor.id } : {}, path: "/api/" + route, body };
        let response;
        await middleware.use(req, {}, () => {
          assert.equal(queries.length, actor ? 1 : 0, "only the existing session user lookup precedes request metrics");
          queries.length = 0;
          response = (async () => {
            await guard.canActivate({ getType: () => "http", switchToHttp: () => ({ getRequest: () => req }) });
            return controller[route.split("/")[1]](req.session?.user ?? null, body, req);
          })();
        });
        const result = await response;
        const tables = queries.map(sql => /FROM `(\w+)`/.exec(sql)?.[1] ?? sql.slice(0, 12));
        t.diagnostic(route + " " + (actor?.username ?? "guest") + " " + queries.length + " statements");
        assert.ok(queries.length <= limit, route + ": " + queries.length + " queries " + tables.join(", "));
        const refresh = route === "problem/getProblem" || route === "submission/getSubmissionDetail";
        assert.equal(queries.filter(sql => /(?:FROM|JOIN) `team_resource`/.test(sql)).length, refresh ? 2 : 1);
        assert.equal(result.error, undefined);
        return result;
      };

      await t.test("running contest overview and ranklist share only snapshot-local reads", async () => {
        const detail = () => page("contest/detail", user, contest, { id: 1 }, 6);
        assert.equal((await detail()).ownResults[1].score, 100);
        const board = await detail();
        assert.equal(board.canSubmit, true);
        assert.equal("resource" in board.contest || "viewer" in board.contest, false);
        assert.equal(queries.length, 5);
        assert.equal(queries.filter(sql => sql.includes("FROM `user_privilege`")).length, 0);
        const rank = await page("contest/ranklist", user, contest, { id: 1 }, 6);
        assert.deepEqual(rank.rows.map(row => row.username).sort(), ["reader1", "reader2"]);
        const guest = await page("contest/detail", null, contest, { id: 1 }, 5);
        assert.equal(guest.canSubmit, false);
        assert.equal(guest.ownResults[1], null);
        await db.query("UPDATE submission SET status='PartiallyCorrect', score=35 WHERE id=2");
        await insert("contest_score_change", { contestId: 1, isVirtual: 0 });
        assert.equal((await detail()).ownResults[1].score, 35, "a changed revision must retire the old board");
        assert.equal((await detail()).ownResults[1].score, 35);
        assert.equal(queries.length, 5, "the new revision is reusable on the next snapshot");
      });

      const joinedRevisions = async () => {
        const revisions = new ContestScoreRevisionService(db);
        const view = { snapshot: db.manager };
        const before = queries.length;
        const slots = await new ContestProblemService(db).problemList(1, view);
        assert.deepEqual(
          slots.map(slot => slot.title),
          ["Double"]
        );
        const official = await revisions.revision(1, false, view);
        const virtual = await revisions.revision(1, true, view);
        assert.equal(queries.length - before, 1, "both revisions must come from the slot query");
        assert.equal(official, await revisions.revision(1));
        assert.equal(virtual, await revisions.revision(1, true));
        return { official, virtual };
      };
      await t.test("joined slot revisions preserve integers above 2^53 including visible increments", async () => {
        await db.query(
          "INSERT INTO contest_score_revision (contestId, officialRevision, virtualRevision) VALUES (1,9007199254740992,9007199254740995)"
        );
        assert.deepEqual(await joinedRevisions(), {
          official: "9007199254740993",
          virtual: "9007199254740993:9007199254740995"
        });
      });
      await t.test("a virtual-only grade change leaves the joined official revision unchanged", async () => {
        const event = await db.getRepository("contest").findOneByOrFail({ id: 1 });
        const start = +event.endTime + 60000;
        const grade = await db.getRepository("submission").findOneByOrFail({ id: 2 });
        await insert("contest_virtual_participation", {
          id: 1,
          contestId: 1,
          userId: grade.submitterId,
          startTime: timestamp(start),
          endTime: timestamp(start + 60000),
          createdAt: timestamp(start)
        });
        await db.query("UPDATE submission SET submitTime=? WHERE id=2", [timestamp(start + 1000)]);
        const scores = Object.assign(new ContestScoreService(db), {
          scoreRevisions: new ContestScoreRevisionService(db)
        });
        const read = () =>
          db.transaction("REPEATABLE READ", async snapshot => {
            const view = { snapshot };
            const slots = await new ContestProblemService(db).problemList(1, view);
            const before = queries.length;
            const official = await scores.contestScores(event, slots, undefined, view);
            const merged = await scores.virtualScores(event, slots, Infinity, true, undefined, view);
            assert.equal(
              official.some(row => row.userId === grade.submitterId),
              false
            );
            const virtual = merged.find(row => row.userId === grade.submitterId);
            assert.equal(virtual.virtual, true);
            return [virtual.score, queries.length - before];
          });
        assert.deepEqual(await read(), [35, 2]);
        const previous = await joinedRevisions();
        await db.query("UPDATE submission SET score=75 WHERE id=2");
        await insert("contest_score_change", { contestId: 1, isVirtual: 1 });
        assert.deepEqual(await read(), [75, 1], "only the virtual timeline should be reloaded");
        assert.deepEqual(await read(), [75, 0], "both boards can now be reused");
        assert.deepEqual(await joinedRevisions(), {
          official: previous.official,
          virtual: previous.official + ":9007199254740996"
        });
        await db.query("UPDATE submission SET submitTime=?, score=? WHERE id=2", [grade.submitTime, grade.score]);
        await db.query("DELETE FROM contest_virtual_participation WHERE id=1");
        await db.query("DELETE FROM contest_score_revision WHERE contestId=1");
        await db.query("DELETE FROM contest_score_change WHERE contestId=1 AND isVirtual=1");
      });

      await t.test(
        "ordinary problem and submission details share team ownership reads until the final recheck",
        async () => {
          const result = await page(
            "problem/getProblem",
            user,
            problem,
            {
              id: 1,
              localizedContentsOfLocale: "en_US",
              tagsOfLocale: "en_US",
              samples: true,
              judgeInfo: true,
              judgeInfoToBePreprocessed: true,
              statistics: true,
              discussionCount: true,
              permissionOfCurrentUser: true,
              lastSubmissionAndLastAcceptedSubmission: true
            },
            24
          );
          assert.equal(result.localizedContentsOfLocale.title, "Double");
          assert.equal(result.judgeInfo.private, undefined);
          assert.equal(result.judgeInfo.timeLimit, 1000);
          const detail = await page(
            "submission/getSubmissionDetail",
            user,
            submission,
            { submissionId: "1", locale: "en_US" },
            15
          );
          assert.equal(detail.meta.problemTitle, "Double");
          assert.equal(detail.permissionRejudge, false);
        }
      );

      await t.test(
        "a fresh request reflects group changes, even when the public problem remains readable",
        async () => {
          await insert("group", { id: 1, name: "Editors", memberCount: 1 });
          await insert("group_membership", { userId: user.id, groupId: 1, isGroupAdmin: 0 });
          await insert("permission_for_group", { objectType: "Problem", objectId: 1, groupId: 1, permissionLevel: 2 });
          const read = () => page("problem/getProblem", user, problem, { id: 1, permissionOfCurrentUser: true }, 9);
          assert.ok((await read()).permissionOfCurrentUser.includes("Modify"));
          await db.query("UPDATE permission_for_group SET permissionLevel=1 WHERE groupId=1");
          assert.ok(!(await read()).permissionOfCurrentUser.includes("Modify"));
        }
      );

      await t.test("an explicit rule or a legacy grant requires both lists, once per board", async () => {
        await insert("user_privilege", { userId: user.id, privilegeType: "ManageContest" });
        const detail = () => page("contest/detail", user, contest, { id: 1 }, 7);
        assert.equal((await detail()).manager, true);
        await insert("user_permission_rule", { userId: user.id, permission: "ManageContest", allowed: 0 });
        assert.equal((await detail()).manager, false);
        assert.equal(queries.filter(sql => sql.includes("FROM `user_privilege`")).length, 1);
        assert.equal(queries.filter(sql => sql.includes("FROM `user_permission_rule`")).length, 1);
        await insert("user_permission_rule", { userId: user.id, permission: "ViewSite", allowed: 0 });
        await assert.rejects(detail(), e => e.getStatus() === 403);
        assert.equal(queries.length, 0, "the site guard denied entry before opening a board");
        await assert.rejects(contest.detail(user, { id: 1 }), e => e.getStatus() === 403);
        await db.query("DELETE FROM user_permission_rule WHERE userId=?", [user.id]);
        await db.query("DELETE FROM user_privilege WHERE userId=?", [user.id]);
      });

      await t.test("an administrator's own deny rule does not override the refreshed administrator flag", async () => {
        await insert("user_permission_rule", { userId: admin.id, permission: "ViewContestScoreboard", allowed: 0 });
        assert.equal((await page("contest/ranklist", admin, contest, { id: 1 }, 6)).rows.length, 2);
      });

      await t.test("a second snapshot in the same request honors revocation, including a stale session", async () => {
        await requestContext.run({}, async () => {
          assert.equal((await contest.ranklist(user, { id: 1 })).rows.length, 2);
          await insert("user_permission_rule", { userId: user.id, permission: "ViewContestScoreboard", allowed: 0 });
          await assert.rejects(contest.ranklist(user, { id: 1 }), e => e.getStatus() === 403);
          await db.query("UPDATE user SET isAdmin=0 WHERE id=1");
          await assert.rejects(contest.ranklist(admin, { id: 1 }), e => e.getStatus() === 403);
        });
      });

      await t.test(
        "a team resource added after an earlier miss takes precedence on the next request and snapshot",
        async () => {
          const read = () => requestContext.run({}, () => teamResourceAccess(db, user, "contest", 1));
          assert.equal(await read(), null);
          await insert("team", {
            id: 1,
            ownerId: admin.id,
            name: "Private",
            permissionGroupId: 1,
            description: "",
            announcement: "",
            createdAt: timestamp(Date.now())
          });
          await insert("team_resource", {
            id: 1,
            kind: "contest",
            resourceId: 1,
            teamId: 1,
            archived: 0,
            invitedUserIds: "[]",
            visibility: "private"
          });
          assert.equal(await read(), false);
          await assert.rejects(contest.detail(user, { id: 1 }), e => e.getStatus() === 403);
        }
      );

      await t.test("private data is authorized again after loading", async t => {
        await db.query("UPDATE problem SET privateTestData=1 WHERE id=1");
        await insert("problem_file", {
          problemId: 1,
          type: "TestData",
          filename: "hidden.in",
          uuid: "00000000-0000-4000-8000-000000000001"
        });
        await db.query("UPDATE submission_detail SET result=? WHERE submissionId=1", [
          JSON.stringify({ status: "Accepted", compile: { success: true, message: "hidden.in" } })
        ]);
        await insert("team_resource", {
          id: 2,
          kind: "problem",
          resourceId: 1,
          teamId: 1,
          archived: 0,
          invitedUserIds: "[]",
          visibility: "private"
        });
        const member = () =>
          insert("team_member", {
            teamId: 1,
            userId: 2,
            status: "member",
            permissions: '["problems"]',
            joinedAt: timestamp(Date.now())
          });
        const reset = async () => {
          await db.query("DELETE FROM team_member WHERE teamId=1 AND userId=2");
          await db.query("UPDATE team_resource SET archived=0 WHERE id=2");
          await db.query("UPDATE user SET isAdmin=0 WHERE id=2");
          await db.query("DELETE FROM user_permission_rule WHERE userId=2");
          await db.query("DELETE FROM user_privilege WHERE userId=2 AND privilegeType='ReadProblemData'");
          await member();
        };
        const removePermission = () => db.query("UPDATE team_member SET permissions='[]' WHERE userId=2");
        const revoke = {
          "removed team permission": removePermission,
          "archived resource": () => db.query("UPDATE team_resource SET archived=1 WHERE id=2"),
          "removed member": () => db.query("DELETE FROM team_member WHERE userId=2"),
          "new personal denial": () =>
            insert("user_permission_rule", { userId: 2, permission: "ReadProblemData", allowed: 0 }),
          "revoked personal grant": () => db.query("DELETE FROM user_privilege WHERE userId=2"),
          "demoted administrator": () => db.query("UPDATE user SET isAdmin=0 WHERE id=2")
        };
        for (const route of ["problem", "submission"]) {
          for (const [reason, change] of Object.entries(revoke)) {
            await t.test(route + " with " + reason, async () => {
              await reset();
              if (reason === "demoted administrator") {
                await removePermission();
                await db.query("UPDATE user SET isAdmin=1 WHERE id=2");
              }
              if (reason === "revoked personal grant") {
                await removePermission();
                await insert("user_privilege", { userId: 2, privilegeType: "ReadProblemData" });
              }
              const actor = await db.getRepository("user").findOneByOrFail({ id: 2 });
              const page = controllers(db)[route];
              const access = page.problemAccess;
              access.fileService = { getFileSizes: async () => [1], getContentHashes: async () => ({}) };
              page.submissionService.getSubmissionDataVersion = async () => ({ version: 1 });
              page.submissionService.getEarlierResults = async () => [{ result: "hidden.in" }];
              const data = route === "problem" ? page.problemService : page.submissionService;
              const method = route === "problem" ? "getProblemJudgeSettings" : "getSubmissionDetail";
              const load = data[method].bind(data);
              const check = access.canReadTestData;
              let changed = false;
              data[method] = async (...args) => {
                const result = await load(...args);
                assert.ok(JSON.stringify(result).includes("hidden.in"));
                assert.equal(await check(actor, await access.findProblemById(1)), true);
                await change();
                changed = true;
                return result;
              };
              await requestContext.run({}, async () => {
                const result =
                  route === "problem"
                    ? await page.getProblem(actor, { id: 1, judgeInfo: true, testData: true })
                    : await page.getSubmissionDetail(actor, { submissionId: "1", locale: "en_US" }, {});
                assert.ok(changed);
                if (route === "problem" || reason === "removed member")
                  assert.deepEqual(result, { error: "PERMISSION_DENIED" });
                else {
                  assert.deepEqual(result.progress.compile, { success: true, message: "" });
                  assert.equal(result.dataVersion, undefined);
                  assert.equal(result.earlierResults, undefined);
                }
                const current = await access.findProblemById(1);
                assert.equal(await check(actor, current), false, "later checks share the refreshed data");
              });
            });
          }
        }
        for (const right of ["ViewSubmission", "RejudgeSubmission", "ViewProblem"]) {
          await t.test("revoking " + right + " during the detail load changes the whole response", async () => {
            await reset();
            const page = controllers(db).submission;
            const data = page.submissionService;
            data.getSubmissionDataVersion = async () => ({ version: 1 });
            data.getEarlierResults = async () => [{ result: "earlier" }];
            data.getSubmissionJudgeRuntime = async () => ({ version: "runtime" });
            const read = () =>
              requestContext.run({}, () => page.getSubmissionDetail(user, { submissionId: "1", locale: "en_US" }, {}));
            const original = await read();
            assert.ok(
              original.permissionRejudge && original.earlierResults && original.judgeRuntime && original.dataVersion
            );
            assert.equal(original.content.code, "answer");
            const load = data.getSubmissionDetail.bind(data);
            data.getSubmissionDetail = async (...args) => {
              const detail = await load(...args);
              await insert("user_permission_rule", { userId: 2, permission: right, allowed: 0 });
              data.getSubmissionDetail = load;
              return detail;
            };
            const result = await read();
            assert.deepEqual(result, await read());
            if (right === "ViewSubmission") assert.deepEqual(result, { error: "PERMISSION_DENIED" });
            else {
              assert.equal(result.permissionRejudge, false);
              assert.equal(result.permissionCancel, right === "RejudgeSubmission");
              assert.equal(result.progress.compile.message, right === "ViewProblem" ? "" : "hidden.in");
              assert.equal(result.earlierResults, undefined);
              assert.equal(result.judgeRuntime, undefined);
              assert.equal(result.dataVersion, undefined);
            }
          });
        }
        await t.test("answer file signing rechecks submission visibility after loading the file", async () => {
          await reset();
          const page = controllers(db).submission;
          page.submissionService.getSubmissionDetail = async () => {
            await revoke["removed member"]();
            return { fileUuid: "answer" };
          };
          page.fileService = { signDownloadLink: () => "unexpected" };
          const result = await requestContext.run({}, () => page.downloadSubmissionFile(user, { submissionId: 1 }));
          assert.deepEqual(result, { error: "PERMISSION_DENIED" });
        });
        await t.test("making a submission private during the load also hides its code", async () => {
          await reset();
          await removePermission();
          const page = controllers(db).submission;
          const load = page.submissionService.getSubmissionDetail.bind(page.submissionService);
          page.submissionService.getSubmissionDetail = async (...args) => {
            const detail = await load(...args);
            await db.query("UPDATE submission SET isPublic=0 WHERE id=1");
            return detail;
          };
          try {
            const result = await requestContext.run({}, () =>
              page.getSubmissionDetail(user, { submissionId: "1" }, {})
            );
            assert.deepEqual(result, { error: "PERMISSION_DENIED" });
          } finally {
            await db.query("UPDATE submission SET isPublic=1 WHERE id=1");
          }
        });
        await t.test("a demotion during history loading also removes administrator actions", async () => {
          await reset();
          await removePermission();
          await db.query("UPDATE user SET isAdmin=1 WHERE id=2");
          const actor = { ...user, isAdmin: true };
          const page = controllers(db).submission;
          page.submissionService.getSubmissionDataVersion = async () => ({ version: 1 });
          page.submissionService.getEarlierResults = async () => {
            await revoke["demoted administrator"]();
            return [{ result: "earlier" }];
          };
          const result = await requestContext.run({}, () => page.getSubmissionDetail(actor, { submissionId: "1" }, {}));
          assert.equal(actor.isAdmin, false);
          assert.equal(result.content.code, "answer");
          for (const action of ["Rejudge", "Cancel", "SetPublic", "Delete", "Fake"])
            assert.equal(result["permission" + action], false, action);
          assert.equal(result.earlierResults, undefined);
        });
        await t.test("a statement download checks membership again after reading the statement", async () => {
          await reset();
          const page = controllers(db).problem;
          page.problemService.getProblemPreprocessedJudgeInfo = async () => {
            await revoke["removed member"]();
            return [{}];
          };
          const result = await requestContext.run({}, () =>
            page.downloadProblemStatement(user, { problemId: 1, locale: "en_US" })
          );
          assert.deepEqual(result, { error: "PERMISSION_DENIED" });
        });
        await t.test("ownership and ACL loads finish before deciding problem visibility", async () => {
          await reset();
          const page = controllers(db).problem;
          page.problemService.getProblemPermissions = async () => {
            await revoke["removed member"]();
            return [[], []];
          };
          const result = await requestContext.run({}, () =>
            page.getProblem(user, { id: 1, owner: true, permissions: true })
          );
          assert.deepEqual(result, { error: "PERMISSION_DENIED" });
        });
        for (const remove of [true, false]) {
          await t.test(
            "a problem page rechecks " + (remove ? "visibility" : "editor rights") + " after loading samples",
            async () => {
              await reset();
              const page = controllers(db).problem;
              page.problemService.getProblemSamples = async () => {
                await (remove ? revoke["removed member"]() : removePermission());
                return [];
              };
              const result = await requestContext.run({}, () =>
                page.getProblem(user, { id: 1, samples: true, permissionOfCurrentUser: true })
              );
              if (remove) assert.deepEqual(result, { error: "PERMISSION_DENIED" });
              else assert.deepEqual(result.permissionOfCurrentUser, ["View"]);
            }
          );
        }
        await t.test(
          "a submitter losing ViewProblem keeps their code and only gets a redacted subscription",
          async () => {
            await reset();
            await db.query("UPDATE problem SET privateTestData=0 WHERE id=1");
            await db.query("UPDATE submission SET status='Pending', submitterId=2 WHERE id=1");
            const page = controllers(db).submission;
            page.submissionProgressService = {
              getPendingSubmissionProgress: async () => {
                await insert("user_permission_rule", { userId: 2, permission: "ViewProblem", allowed: 0 });
                return { compile: { success: true, message: "hidden.in" } };
              }
            };
            page.submissionProgressGateway = { encodeSubscription: subscription => subscription.type };
            page.submissionService.getSubmissionDataVersion = async () => null;
            page.submissionService.getEarlierResults = async () => [];
            try {
              const result = await requestContext.run({}, () =>
                page.getSubmissionDetail(user, { submissionId: "1", locale: "en_US" }, {})
              );
              assert.equal(result.content.code, "answer");
              assert.equal(result.progress.compile.message, "");
              assert.equal(result.progressSubscriptionKey, SubmissionProgressSubscriptionType.DetailWithoutTestData);
            } finally {
              await db.query("UPDATE submission SET status='Accepted', submitterId=1 WHERE id=1");
              await db.query("UPDATE problem SET privateTestData=1 WHERE id=1");
            }
          }
        );
        await t.test("a new private classification persists for later checks with the same problem", async () => {
          await reset();
          await removePermission();
          await db.query("UPDATE problem SET privateTestData=0 WHERE id=1");
          const access = controllers(db).problem.problemAccess;
          await requestContext.run({}, async () => {
            const current = await access.findProblemById(1);
            assert.equal(await access.canReadTestData(user, current), true);
            await db.query("UPDATE problem SET privateTestData=1 WHERE id=1");
            assert.equal(await access.canReadTestData(user, current, true), false);
            assert.equal(await access.canReadTestData(user, current), false);
          });
        });
        await t.test("a settings-only response loses private fields and the revision after revocation", async () => {
          await reset();
          const page = controllers(db).problem;
          const load = page.problemService.getProblemJudgeSettings;
          page.problemService.getProblemJudgeSettings = async (...args) => {
            const settings = await load(...args);
            assert.equal(settings.judgeInfo.private, "hidden");
            assert.ok(settings.judgeInfoRevision);
            await removePermission();
            return settings;
          };
          const result = await requestContext.run({}, () => page.getProblem(user, { id: 1, judgeInfo: true }));
          assert.equal(result.judgeInfo.timeLimit, 1000);
          assert.equal(result.judgeInfo.private, undefined);
          assert.equal(result.judgeInfoRevision, undefined);
        });
        for (const type of ["TestData", "AdditionalFile"]) {
          await t.test("no " + type + " download is signed after losing access to the problem", async () => {
            await reset();
            if (type === "AdditionalFile")
              await insert("problem_file", {
                problemId: 1,
                type,
                filename: "guide.pdf",
                uuid: "00000000-0000-4000-8000-000000000002"
              });
            const page = controllers(db).problem;
            const list = page.problemFiles.listProblemFiles;
            page.problemFiles.listProblemFiles = async (...args) => {
              const files = await list(...args);
              assert.equal(files.length, 1);
              await revoke["removed member"]();
              return files;
            };
            page.fileService = { signDownloadLink: () => assert.fail("issued a link after removal") };
            const result = await requestContext.run({}, () =>
              page.downloadProblemFiles(user, { problemId: 1, type, filenameList: [] })
            );
            assert.deepEqual(result, { error: "PERMISSION_DENIED" });
          });
        }
        for (const abort of [false, true])
          await t.test(
            "a submission upload rechecks the viewer after the lock wait" + (abort ? " even after close" : ""),
            async () => {
              await reset();
              const page = controllers(db).submission;
              const actor = { ...user, isAdmin: true };
              const res = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false });
              await db.query("UPDATE user SET isAdmin=1 WHERE id=2");
              page.problemLocks = new ProblemLockService(db.getRepository("problem"), {
                lockReadWrite: async (_key, _mode, run) => {
                  if (abort) res.emit("close");
                  await revoke["demoted administrator"]();
                  await revoke["removed member"]();
                  return run();
                }
              });
              page.problemService.problemJudgeInfoRepository = db.getRepository("problem_judge_info");
              page.submissionService.validateSubmissionContent = async () => [];
              page.submissionService.prepareSubmissionFileUpload = async () => ({ url: "unexpected" });
              const result = await requestContext.run({ session: { user: actor }, res }, () =>
                page.prepareFileUpload(actor, { problemId: 1, fileSize: 1 })
              );
              assert.deepEqual(result, { error: "PERMISSION_DENIED" });
            }
          );
        for (const event of ["close", "finish"]) {
          await t.test(event + " retires inherited membership and grants even before res.end()", async () => {
            await reset();
            const res = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false });
            const check = () => teamResourceAccess(db, user, "problem", 1, "problems");
            await requestContext.run({ res }, async () => {
              assert.equal(await check(), true);
              assert.equal(await privileges.permissionDecision(user, "ReadProblemData", true), true);
              res.emit(event);
              await removePermission();
              await revoke["new personal denial"]();
              assert.deepEqual(
                await Promise.all([check(), privileges.permissionDecision(user, "ReadProblemData", true)]),
                [false, false]
              );
              await reset();
              assert.equal(await check(), true, "inherited work cannot start another request cache");
            });
          });
        }
        await t.test("an abort before the first access read cannot create a late request cache", async () => {
          await reset();
          const res = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false, closed: true });
          await requestContext.run({ res }, async () => {
            assert.equal(await teamResourceAccess(db, user, "problem", 1), true);
            await revoke["removed member"]();
            assert.equal(await teamResourceAccess(db, user, "problem", 1), false);
          });
        });
        await reset();
        await db.query("DELETE FROM team_resource WHERE id=2");
        await db.query("DELETE FROM team_member WHERE teamId=1 AND userId=2");
      });

      if (maria)
        await t.test(
          "a locking transaction rechecks a changed grant and ownership, ignoring request caches",
          async () => {
            await requestContext.run({}, async () => {
              assert.equal(await privileges.userHasPrivilege(user, "ViewProblem"), true);
              assert.equal(await teamResourceAccess(db, user, "problem", 1), null);
              await db.transaction("READ COMMITTED", async tx => {
                assert.equal(await privileges.userHasPrivilege(user, "ViewProblem", tx), true);
                await tx.insert("user_permission_rule", { userId: user.id, permission: "ViewProblem", allowed: false });
                assert.equal(await privileges.userHasPrivilege(user, "ViewProblem", tx), false);
                await tx.insert("team_resource", {
                  kind: "problem",
                  resourceId: 1,
                  teamId: 1,
                  archived: true,
                  invitedUserIds: []
                });
                assert.equal(await teamResourceAccess(tx, user, "problem", 1), false);
                assert.ok(queries.some(sql => sql.includes("team_resource") && sql.includes("LOCK IN SHARE MODE")));
              });
            });
          }
        );
    }
  );

test("the combined ACL query uses the registered tables for direct and group revocation", async t => {
  const queries = [];
  const db = await storage(t, false, queries, "isolated_");
  const service = new PermissionService(db);
  const check = async expected => {
    const before = queries.length;
    assert.equal(await service.userOrItsGroupsHavePermission({ id: 2 }, 1, "Problem", 2), expected);
    assert.equal(queries.length - before, 1);
  };
  await db.query(
    "INSERT INTO isolated_permission_for_user (objectId,objectType,userId,permissionLevel) VALUES (1,'Problem',2,2)"
  );
  await check(true);
  await db.query("DELETE FROM isolated_permission_for_user");
  await check(false);
  await db.query("INSERT INTO isolated_group_membership (userId,groupId) VALUES (2,7)");
  const grant = () =>
    db.query(
      "INSERT INTO isolated_permission_for_group (objectId,objectType,groupId,permissionLevel) VALUES (1,'Problem',7,2)"
    );
  await grant();
  await check(true);
  await db.query("DELETE FROM isolated_permission_for_group");
  await check(false);
  await grant();
  await check(true);
  await db.query("DELETE FROM isolated_group_membership");
  await check(false);
});
