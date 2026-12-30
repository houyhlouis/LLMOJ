const { test } = require("node:test");
const assert = require("node:assert/strict");
const { site, request, bare } = require("./site-query-harness.cjs");
const { AuditService } = require("../audit/audit.service.ts");
const { ContestService } = require("../contest/contest.service.ts");
const { HackService } = require("../hack/hack.service.ts");
const { SubmissionController } = require("../submission/submission.controller.ts");
const { SubmissionProgressService } = require("../submission/submission-progress.service.ts");
const { HomepageController } = require("../homepage/homepage.controller.ts");
const { HomepageService } = require("../homepage/homepage.service.ts");
const { StudyListService } = require("../study-list/study-list.service.ts");
const { TeamService } = require("../team/team.service.ts");
const { LocalizedContentService } = require("../localized-content/localized-content.service.ts");
const { LocalizedContentType } = require("../localized-content/localized-content.entity.ts");

function bounds(reads, count, rows) {
  assert.ok(reads.length <= count, reads.map(r => r.query.slice(0, 120)).join("\n"));
  const returned = reads.reduce((sum, r) => sum + r.rows, 0);
  assert.ok(returned <= rows, "returned " + returned + " rows, expected at most " + rows);
}

test("activity counts the entire first and last day without database time zone tables", async t => {
  const { add, reads, submissionService } = await site(t);
  const count = (timezone, now, days = 377) =>
    submissionService.getUserRecentlySubmissionCountPerDay({ id: 1 }, days, timezone, now);
  const now = "2026-12-24T13:08:00Z";
  const samples = [
    "2025-12-12T15:59:59Z",
    "2025-12-12T16:00:00Z",
    "2025-12-13T00:00:04Z",
    "2025-12-13T05:00:10Z",
    "2026-03-08T04:59:59Z",
    "2026-03-08T05:00:00Z",
    "2026-03-08T06:59:59Z",
    "2026-03-08T07:00:00Z",
    "2026-03-09T03:59:59Z",
    "2026-03-09T04:00:00Z",
    "2026-11-01T05:30:00Z",
    "2026-11-01T06:30:00Z",
    "2026-11-02T04:59:59Z",
    "2026-11-02T05:00:00Z",
    "2026-12-24T15:59:59Z",
    "2026-12-24T16:00:00Z",
    "2026-12-24T23:59:59Z",
    "2026-12-25T00:00:00Z",
    "2026-12-25T04:59:59Z",
    "2026-12-25T05:00:00Z"
  ];
  for (const instant of samples) add("submission", { submitTime: new Date(instant), submitterId: 1 });
  for (let i = 0; i < 3000; i++)
    add("submission", { submitTime: new Date(now), submitterId: i % 2 ? 1 : 2, contestId: i % 2 ? 1 : null });
  for (const zone of ["UTC", "Asia/Shanghai", "America/New_York", "Asia/Kathmandu"]) {
    const format = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    });
    const expected = Array(377).fill(0);
    const last = Date.parse(format.format(new Date(now)));
    for (const time of samples) {
      const index = 376 - (last - Date.parse(format.format(new Date(time)))) / 86400000;
      if (index >= 0 && index < 377) expected[index]++;
    }
    assert.deepEqual(await count(zone, now), expected, zone);
  }
  assert.deepEqual(await count("UTC", "2026-05-01T09:10:00Z", 3), [0, 0, 0]);
  assert.equal(await count("Unknown/Zone", now), null);
  assert.equal(await count("UTC", "not a date"), null);
  bounds(reads, 5, 5 * 377);
  for (const { query } of reads) assert.doesNotMatch(query, /CONVERT_TZ|DATE_SUB/);
});

test("tied lists retain every original ID once across inserted rows and support offset pages", async t => {
  const f = await site(t);
  const audit = new AuditService(f.db.getRepository("audit_log"));
  const contests = bare(ContestService, { access: f.contestAccess });
  const rows = id => {
    f.add("user", { id, username: "user" + id, rating: 1400, acceptedProblemCount: 3 });
    f.add("audit_log", { id, userId: 1, time: 100000, action: "op" + id });
    f.add("discussion", { id, isPublic: true, sortTime: 100000 });
    f.add("contest", { id, isPublic: true, startTime: 100000 });
  };
  for (let id = 1; id <= 100; id++) rows(id);
  const contestsPage = async (cursor, offset) => {
    const page = await contests.list(null, offset / 30 + 1, cursor);
    return [page.contests, page.total, page.nextCursor, page.previousCursor];
  };
  const pages = [
    (cursor, offset) => f.userService.getUserList("rating", offset, 30, cursor),
    (cursor, offset) => f.userService.getUserList("acceptedProblemCount", offset, 30, cursor),
    (cursor, offset) =>
      f.discussionService.queryDiscussionsAndCount(null, false, null, null, null, false, offset, 30, null, cursor),
    (cursor, offset) => audit.query(1, null, null, null, null, "en_US", { id: 1 }, offset, 30, cursor),
    contestsPage
  ];
  const ids = list => list.map(row => row.id ?? Number(row.action.slice(2)));
  const expected = Array.from({ length: 100 }, (_, i) => 100 - i);
  const first = [];
  for (const read of pages) {
    first.push(await read(undefined, 0));
    assert.deepEqual(ids((await read(undefined, 30))[0]), expected.slice(30, 60));
    await assert.rejects(read("invalid", 0), error => error.getStatus() === 400);
    await assert.rejects(read("before:invalid", 0), error => error.getStatus() === 400);
  }
  rows(101);
  for (const [i, read] of pages.entries()) {
    let [page, total, cursor] = first[i];
    assert.equal(total, 100);
    const found = ids(page);
    while (cursor) {
      [page, total, cursor] = await read(cursor, 0);
      assert.equal(total, 101);
      found.push(...ids(page));
      assert.ok(found.length <= 100);
    }
    assert.deepEqual(found, expected);
  }
  assert.equal(await f.userService.getUserRank({ rating: 1400 }), 1);
  for (const [i, read] of pages.entries()) {
    assert.equal(first[i][3], null);
    const second = await read(first[i][2], 90);
    const back = await read(second[3], 90);
    assert.deepEqual(ids(back[0]), expected.slice(0, 30), "a newer insert does not shift the preceding page");
    assert.ok(back[3]);
    assert.deepEqual(ids((await read(back[2], 90))[0]), ids(second[0]));
    const head = await read(back[3], 90);
    assert.deepEqual(ids(head[0]), [101]);
    assert.equal(head[3], null);
    assert.deepEqual(ids((await read(head[2], 90))[0]), ids(back[0]));
    const offset = await read(undefined, 60);
    assert.deepEqual(ids((await read(offset[3], 0))[0]), expected.slice(29, 59));
  }
  const { DiscussionController } = require("../discussion/discussion.controller.ts");
  const discussions = bare(DiscussionController, f);
  const read = cursor => request(() => discussions.queryDiscussions(null, { cursor, titleOnly: true, takeCount: 2, locale: "en_US" }));
  const second = await read((await read()).nextCursor);
  assert.ok(second.previousCursor);
  f.sql.exec("UPDATE discussion SET isPublic=0 WHERE id=100");
  const back = await read(second.previousCursor);
  assert.deepEqual(back.discussions.map(row => row.meta.id), [101]);
  assert.equal(back.count, 100);
  assert.equal(back.previousCursor, null);
});

test("each user row carries its current competition rank over the entire list on both sides of a cursor", async t => {
  const { UserController } = require("../user/user.controller.ts");
  const f = await site(t);
  const api = bare(UserController, { userService: f.userService, configService: f.userService.configService });
  const users = Array.from({ length: 1000 }, (_, i) => ({
    ...person(i + 1), rating: 3000 - Math.floor(i / 9), acceptedProblemCount: Math.floor(i / 5)
  }));
  for (const user of users) f.add("user", user);
  for (const sortBy of ["rating", "acceptedProblemCount"]) {
    const read = async (cursor, skipCount = 0) => {
      f.reads.length = 0;
      const page = await api.getUserList(null, { sortBy, cursor, takeCount: 7, skipCount });
      bounds(f.reads, 2, 9);
      assert.equal(page.count, users.length);
      for (const row of page.userMetas) {
        assert.equal(row.rank, 1 + users.filter(other => other[sortBy] > row[sortBy]).length);
        assert.equal(row.email, null);
      }
      return page;
    };
    const first = await read();
    assert.equal(first.previousCursor, null);
    const second = await read(first.nextCursor);
    assert.deepEqual(second.userMetas, (await read(undefined, 7)).userMetas);
    const third = await read(second.nextCursor);
    assert.deepEqual((await read(third.previousCursor)).userMetas, second.userMetas);
    const fresh = { ...person(users.length + 1), [sortBy]: 9999 };
    users.push(fresh);
    f.add("user", fresh);
    assert.deepEqual((await read(second.previousCursor)).userMetas.map(r => r.id), first.userMetas.map(r => r.id));
    f.sql.exec("DELETE FROM user WHERE id=" + fresh.id);
    users.pop();
    f.sql.exec("DELETE FROM user WHERE id=" + second.userMetas[0].id);
    const removed = users.splice(users.findIndex(u => u.id === second.userMetas[0].id), 1)[0];
    assert.deepEqual((await read(second.previousCursor)).userMetas, first.userMetas);
    users.push(removed);
    f.add("user", removed);
    await assert.rejects(read(sortBy === "rating" ? "before:acceptedProblemCount:5:9" : "before:rating:5:9"), e => e.getStatus() === 400);
  }
});

test("hack SQL matches individual target decisions, including team and contest revocation", async t => {
  const f = await site(t);
  const { add, sql, reads } = f;
  const service = bare(HackService, { ...f, submissions: f.submissionService });
  const users = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, isAdmin: i === 7, username: "user" + (i + 1) }));
  for (const user of users) add("user", user);
  add("team", { id: 1, ownerId: 1, archived: false });
  for (const id of [1, 2, 3, 4])
    add("team_member", {
      teamId: 1,
      userId: id,
      status: id === 4 ? "blocked" : "member",
      permissions: id === 3 ? ["problems", "contests"] : []
    });
  add("team_resource", { teamId: 1, kind: "problem", resourceId: 3, archived: false });
  add("team_resource", {
    teamId: 1,
    kind: "contest",
    resourceId: 3,
    visibility: "invite",
    invitedUserIds: [4, 5],
    archived: false
  });
  add("user_permission_rule", { userId: 6, permission: "ReadAnySubmissionCode", allowed: false });
  add("user_privilege", { userId: 6, privilegeType: "ReadCodeAfterAccepted" });
  add("user_permission_rule", { userId: 7, permission: "ViewTeam", allowed: false });
  add("user_privilege", { userId: 7, privilegeType: "ReadAnySubmissionCode" });
  add("permission_for_user", { userId: 2, objectId: 2, objectType: "Problem", permissionLevel: 2 });
  add("permission_for_group", { groupId: 9, objectId: 2, objectType: "Problem", permissionLevel: 2 });
  add("group_membership", { groupId: 9, userId: 5 });
  const now = Date.now();
  for (const id of [1, 2, 3, 4, 5]) {
    add("problem", { id, ownerId: 1, isPublic: id !== 2, isArchived: false });
    add("contest", {
      id,
      ownerId: 1,
      adminIds: [2],
      isPublic: id !== 3 && id !== 4,
      rule: id === 2 ? "acm" : "noi",
      startTime: now + (id === 5 ? 600000 : -600000),
      endTime: now + (id === 3 ? -60000 : 600000)
    });
  }
  add("contest_virtual_participation", { contestId: 3, userId: 5, startTime: now - 10000, endTime: now + 90000 });
  add("submission", { id: 900000, problemId: 1, submitterId: 6, status: "Accepted" });
  const targets = [];
  const addTarget = (id, problemId, contestId, submitterId, isPublic) => {
    const row = { id, problemId, contestId, submitterId };
    add("submission", { ...row, isPublic, status: "Accepted" });
    add("hack", {
      ...row,
      hackerId: 2,
      submissionId: id,
      status: "Failed",
      inputData: "internal",
      snapshot: { secret: true }
    });
    targets.push(id);
  };
  for (let i = 0; i < 48; i++) addTarget(i + 1, (i % 3) + 1, i < 18 ? null : (i % 5) + 1, (i % 7) + 1, i % 2 === 0);
  add("hack", { id: 49, submissionId: 49, problemId: 2, hackerId: 2, submitterId: 999, status: "Failed" });
  targets.push(49);
  const check = async user => {
    const expected = [];
    await request(async () => {
      for (const id of targets) if (await service.canView(user, { submissionId: id })) expected.unshift(id);
    });
    const seen = [];
    for (let page = 1; page <= 2; page++) {
      reads.length = 0;
      const result = await request(() => service.list(user, { page }));
      assert.equal(result.total, expected.length, "viewer " + user?.id);
      seen.push(...result.hacks.map(row => row.id));
      bounds(reads, 5, 96);
      for (const row of result.hacks) {
        assert.equal(row.hacker.username, "user2");
        assert.equal(row.submitter.username, users[row.submitter.id - 1]?.username ?? "Deleted user");
        assert.equal(row.snapshot, undefined);
      }
      assert.ok(reads.every(({ query }) => !/inputData|snapshot|targetFingerprint/.test(query)));
    }
    assert.deepEqual(seen, expected);
  };
  for (const user of [null, ...users]) await check(user);
  sql.exec(
    "DELETE FROM team_member WHERE userId = 2; DELETE FROM group_membership; UPDATE team_resource SET archived=1"
  );
  await check(users[1]);
  await check(users[2]);
  await check(users[4]);
  sql.exec("UPDATE team_resource SET archived=0; UPDATE contest SET endTime=1;");
  f.configService.config.preference.security.allowNonPrivilegedUserEditPublicProblem = true;
  await check(users[0]);
  await check(users[2]);
});

test("100, 10000 and 100000 distinct hack targets have the same bounded first page", { timeout: 60000 }, async t => {
  const f = await site(t);
  const service = bare(HackService, { ...f, submissions: f.submissionService });
  f.add("user", { id: 1, username: "owner" });
  f.add("user", { id: 2, username: "member" });
  let previous = 0;
  for (const size of [100, 10000, 100000]) {
    f.sql.exec(`WITH RECURSIVE n(x) AS (VALUES (${previous + 1}) UNION ALL SELECT x+1 FROM n WHERE x<${size})
      INSERT INTO submission (id,problemId,submitterId,isPublic) SELECT x,x,1,x%2 FROM n;
      INSERT INTO hack (id,submissionId,problemId,submitterId,hackerId) SELECT id,id,problemId,1,2 FROM submission WHERE id>${previous};`);
    previous = size;
    f.reads.length = 0;
    const start = performance.now();
    const result = await request(() => service.list(null, {}));
    const ms = performance.now() - start;
    assert.equal(result.total, size / 2);
    assert.deepEqual(
      result.hacks.map(row => row.id),
      Array.from({ length: 30 }, (_, i) => size - 1 - i * 2)
    );
    bounds(f.reads, 3, 33);
    t.diagnostic(
      `${size} targets, SQLite, ${ms.toFixed(1)} ms, ${f.reads.length} statements, ${f.reads.reduce((sum, r) => sum + r.rows, 0)} rows`
    );
  }
});

function cacheTitles(f) {
  const cache = new Map();
  const batches = [];
  const resolver = new LocalizedContentService(f.db.getRepository("localized_content"), {
    cacheGetMany: async keys => {
      if (keys.length) batches.push(keys.length);
      return keys.map(key => cache.get(key) ?? null);
    },
    cacheSetMany: async entries => {
      for (const [key, value] of entries) cache.set(key, value);
    }
  });
  f.problemService.localizedContentService = resolver;
  return { cache, batches, resolver };
}
function addProblem(f, id, extra = {}) {
  const locale = id % 2 ? "en_US" : "zh_CN";
  f.add("problem", {
    id,
    displayId: id,
    isArchived: false,
    isPublic: true,
    ownerId: 1,
    type: "Traditional",
    locales: [locale],
    publicTime: id,
    submissionCount: 50,
    acceptedSubmissionCount: 1,
    ...extra
  });
  f.add("localized_content", { objectId: id, locale, type: LocalizedContentType.ProblemTitle, data: "Title " + id });
}
function person(id) {
  return {
    id,
    username: "user" + id,
    avatarInfo: "github:example",
    email: "user" + id + "@example.invalid",
    publicEmail: false,
    rating: 100,
    isAdmin: false,
    acceptedProblemCount: 5
  };
}

test("thousand-item saves batch direct, group and team grants and protect unavailable notes and versions", async t => {
  const f = await site(t);
  const { reads, add, sql } = f;
  const items = Array.from({ length: 1000 }, (_, i) => ({ problemId: i + 1, note: "note " + i }));
  for (const { problemId: id } of items) {
    addProblem(f, id, { isPublic: id % 3 === 0 });
    if (id % 3 === 1)
      add("permission_for_group", { objectId: id, objectType: "Problem", groupId: 1, permissionLevel: 1 });
    if (id % 3 === 2)
      add("permission_for_user", { objectId: id, objectType: "Problem", userId: 2, permissionLevel: 1 });
  }
  add("group_membership", { userId: 2, groupId: 1 });
  add("team", { id: 1, ownerId: 1, archived: false });
  add("team_member", { teamId: 1, userId: 2, status: "member", permissions: [] });
  add("team_resource", { teamId: 1, kind: "problem", resourceId: 11, archived: false });
  sql.exec(
    "CREATE INDEX grants_by_problem ON permission_for_user(objectId);CREATE INDEX group_by_problem ON permission_for_group(objectId)"
  );
  let list;
  const repository = {
    create: data => data,
    save: async data => (list = { ...data, id: 9, version: 1 }),
    findOneBy: async ({ id, ownerId }) => (id === 9 && ownerId === 2 ? list : null),
    update: async ({ version }, data) => {
      if (list.version !== version) return { affected: 0 };
      list = { ...list, ...data, version: version + 1 };
      return { affected: 1 };
    }
  };
  const service = new StudyListService({ getRepository: () => repository }, f.problemService, f.problemAccess, {});
  const save = (id, version) => request(() => service.save(person(2), id, version, { title: "My list", items }));
  assert.deepEqual(await save(), { id: 9 });
  bounds(reads, 3, 1002);
  assert.equal(list.items.length, 1000);
  sql.exec("DELETE FROM team_member");
  assert.deepEqual(await save(), { error: "PROBLEM_UNAVAILABLE" });
  sql.exec("DELETE FROM group_membership;DELETE FROM problem WHERE id=1000");
  assert.deepEqual(await save(9, 1), { id: 9 });
  assert.equal(list.items.at(-1).note, "note 999");
  assert.deepEqual(await save(9, 1), { error: "CHANGED" });
});

test("paged resources and 1000 assignment items use authorized titles, one winner per pair and the same CSV", async t => {
  const f = await site(t);
  const { reads, add, sql } = f;
  const owner = person(1);
  const { batches } = cacheTitles(f);
  const service = new TeamService(
    f.db,
    f.userService,
    f.privileges,
    f.problemService,
    f.problemAccess,
    f.discussionService
  );
  add("team", { id: 1, ownerId: 1, archived: false, quotaLimit: 100, quotaUsed: 0 });
  const items = Array.from({ length: 1000 }, (_, i) => ({ problemId: i + 1, note: "note" + (i + 1) }));
  for (let i = 1; i <= 1000; i++) {
    if (i !== 1000) addProblem(f, i, { isArchived: i === 999, isPublic: i !== 998, ownerId: 2 });
    if (i < 998) add("team_resource", { teamId: 1, kind: "problem", resourceId: i, archived: false });
    if (i === 999) add("team_resource", { teamId: 1, kind: "problem", resourceId: i, archived: false });
    add("user", person(i));
    add("team_member", {
      id: i,
      teamId: 1,
      userId: i,
      status: i <= 94 ? "member" : "applicant",
      groupId: (i % 2) + 1,
      permissions: [],
      joinedAt: 100,
      note: "member" + i
    });
    add("team_member_group", { id: i, teamId: 1, name: "group" + i, archived: false });
    add("team_file", { id: i, teamId: 1, name: "file" + i, uuid: "hidden", archived: i > 80 });
    add("team_assignment", {
      id: i,
      teamId: 1,
      archived: false,
      items: i === 1 ? items : [items[0]],
      assignedUserIds: i === 1 ? [1, 3] : [2],
      assignedGroupIds: i === 1 ? [1] : [],
      deadline: 10000
    });
  }
  for (let i = 1; i <= 94; i++) {
    for (let n = 1; n <= 80; n++)
      add("submission", { problemId: 1, submitterId: i, status: "PartiallyCorrect", score: n, submitTime: 9000 });
    add("submission", { problemId: 1, submitterId: i, status: "Accepted", score: 10, submitTime: 10001 });
    add("submission", { problemId: 1, submitterId: i, status: "Accepted", score: 10, submitTime: 9000, contestId: 1 });
    add("submission", { problemId: 2, submitterId: i, status: "Accepted", score: 0, submitTime: 10000 });
    for (const problemId of [998, 999, 1000])
      add("submission", { problemId, submitterId: i, status: "Accepted", score: 100, submitTime: 10000 });
  }
  sql.exec(
    "CREATE INDEX submission_pair ON submission(problemId,submitterId);CREATE INDEX resource_by_id ON team_resource(kind,resourceId)"
  );
  const payload = { teamId: 1, id: 1 };
  const first = await request(() => service.assignment(owner, payload));
  bounds(reads, 12, 2140);
  assert.deepEqual(batches, [997]);
  assert.equal(first.total, 49);
  assert.equal(first.rows.length, 30);
  assert.deepEqual(
    first.details.slice(-3),
    items.slice(-3).map(item => ({ ...item, unavailable: true }))
  );
  assert.equal(first.details[800].title, "Title 801");
  assert.ok(
    first.rows.every(
      row => row.total === 180 && row.problems[1].score === 80 && row.problems[2].accepted && !(998 in row.problems)
    )
  );
  const second = await request(() => service.assignment(owner, { ...payload, page: 2 }));
  const all = [...first.rows, ...second.rows];
  assert.deepEqual(
    all.map(row => row.userId),
    Array.from({ length: 94 }, (_, i) => i + 1).filter(i => i % 2 === 0 || i === 1 || i === 3)
  );
  const { csv } = await request(() => service.exportAssignment(owner, { ...payload, page: 2 }));
  const lines = csv.split("\r\n");
  assert.equal(lines.length, 50);
  for (const [i, row] of all.entries()) {
    const cells = lines[i + 1].split(",");
    assert.equal(+cells[0], row.userId);
    assert.equal(+cells[4], row.total);
    assert.deepEqual(
      cells.slice(5),
      items.map(({ problemId }) => String(row.problems[problemId]?.score ?? '""'))
    );
  }
  const self = await request(() => service.assignment(person(2), payload));
  assert.deepEqual(
    self.rows.map(row => row.userId),
    [2]
  );
  await assert.rejects(
    request(() => service.assignment(person(5), payload)),
    /not assigned/
  );
  await assert.rejects(
    request(() => service.exportAssignment(person(2), payload)),
    /permission/i
  );
  reads.length = 0;
  const overview = await request(() => service.get(owner, 1, 2, 2));
  assert.equal(overview.groupTotal, 1000);
  assert.equal(overview.groups.length, 30);
  assert.equal(overview.groups[0].id, 31);
  assert.equal(overview.resources.problems.length, 30);
  assert.equal(overview.resources.problems[0].title, "Title 31");
  assert.equal(overview.resourceTotals.problems, 997);
  assert.equal(overview.resourceTotals.assignments, 1000);
  assert.equal(overview.resources.assignments[0].itemCount, 1);
  assert.equal(overview.resources.files[0].uuid, undefined);
  bounds(reads, 24, 190);
  const ordinary = await request(() => service.get(person(2), 1));
  assert.equal(ordinary.resources.assignments[0].itemCount, 1000);
  assert.equal(ordinary.resourceTotals.files, 80);
  const members = await request(() => service.members(person(2), 1, 2));
  assert.equal(members.groupTotal, 1000);
  assert.equal(members.groups[0].id, 1);
  assert.equal(members.total, 94);
  assert.equal(members.members.length, 30);
  assert.equal(members.members[0].userId, 31);
  assert.equal(members.members[0].note, undefined);
  add("user_permission_rule", { userId: 1, permission: "ViewSubmission", allowed: false });
  const denied = await request(() => service.assignment(owner, payload));
  assert.ok(denied.rows.every(r => r.total === null && !Object.keys(r.problems).length));
  assert.ok(
    (await request(() => service.exportAssignment(owner, payload))).csv
      .split("\r\n")[1]
      .split(",")
      .slice(4)
      .every(cell => cell === '""')
  );
  sql.exec("DELETE FROM team_member WHERE userId=2");
  await assert.rejects(
    request(() => service.assignment(person(2), payload)),
    /membership/
  );
});

test("team filters count visible matches before pagination and keep old tabs on the first page", async t => {
  const { ValidationPipe } = require("@nestjs/common");
  const { TeamController } = require("../team/team.controller.ts");
  const { TeamRequestDto } = require("../team/team-request.dto.ts");
  const f = await site(t);
  const { add, sql, reads } = f;
  const { cache } = cacheTitles(f);
  sql.function("JSON_VALUE", (value, path) => {
    assert.equal(path, "$[0]");
    return JSON.parse(value)[0];
  });
  const api = new TeamController(
    new TeamService(f.db, f.userService, f.privileges, f.problemService, f.problemAccess, f.discussionService)
  );
  const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
  const call = async (route, body = {}, viewer = 1) => {
    reads.length = 0;
    const dto = await pipe.transform({ teamId: 1, ...body }, { type: "body", metatype: TeamRequestDto });
    return request(() => api[route](person(viewer), dto));
  };
  const measure = (label, count, rows) => {
    t.diagnostic(`1000 members, ${label}, ${reads.length} statements, ${reads.reduce((n, r) => n + r.rows, 0)} rows`);
    bounds(reads, count, rows);
  };
  add("team", { id: 1, ownerId: 1, archived: false, memberCount: 1000 });
  for (let id = 1; id <= 1000; id++) {
    add("user", { ...person(id), nickname: id === 998 ? "Li%_\\Wei" : "Lin" });
    add("team_member", {
      id: 2000 + id,
      teamId: 1,
      userId: id,
      joinedAt: 50,
      permissions: [],
      status: "member",
      groupId: id % 2 ? null : 1,
      note: id === 990 ? "Staff Only" : "",
      application: "private"
    });
    if (id <= 201) add("team_member_group", { id, name: "group" + id, teamId: 1, archived: id === 201 });
    if (id > 35) continue;
    const title = "Title " + id;
    const archived = id === 1;
    addProblem(f, id);
    add("contest", { id, title });
    add("discussion", { id, title, problemId: id === 35 ? 9000 : null });
    for (const kind of ["contest", "discussion", "problem"])
      add("team_resource", { teamId: 1, kind, resourceId: id, archived, inviteCode: "invite", invitedUserIds: [2] });
    add("team_file", { id, teamId: 1, name: title + ".pdf", archived, uuid: "private" });
    add("team_assignment", {
      id,
      teamId: 1,
      title,
      archived,
      items: [{ problemId: 2 }],
      assignedUserIds: id === 35 ? [1] : [],
      assignedGroupIds: []
    });
  }
  addProblem(f, 9000, { isPublic: false });
  add("localized_content", {
    objectId: 2,
    type: LocalizedContentType.ProblemTitle,
    locale: "en_US",
    data: "Other locale"
  });
  const kinds = ["problems", "contests", "discussions", "assignments", "files"];
  const old = await call("get");
  measure("overview, cold titles", 21, 310);
  assert.equal(old.groups.length, 30);
  for (const name of kinds) {
    assert.equal(old.resources[name].length, 30);
    assert.equal(old.resourceTotals[name], 35);
    assert.equal(old.resources[name][0].archived, true);
  }
  assert.equal(old.resources.assignments[0].itemCount, 1);
  assert.equal(old.resources.files[0].uuid, undefined);
  const first = await call("members");
  measure("members, defaults", 9, 100);
  assert.equal(first.memberTotal, 1000);
  assert.equal(first.members.length, 30);
  assert.equal(first.groups.length, 30);
  assert.ok(!("ids" in first));
  const all = await call("members", { status: "all", ids: true });
  measure("select all", 10, 1100);
  assert.deepEqual(
    all.ids,
    Array.from({ length: 1000 }, (_, i) => i + 1)
  );
  const filters = { status: "active", search: " UsEr ", group: "none", page: 2, pageSize: 100, groupPageSize: 200 };
  const matching = await call("members", { ...filters, ids: true });
  measure("filtered members and matching IDs", 11, 910);
  assert.deepEqual(
    matching.ids,
    all.ids.filter(id => id % 2)
  );
  assert.deepEqual(
    matching.members.map(m => m.userId),
    matching.ids.slice(100, 200)
  );
  assert.deepEqual([matching.total, matching.memberTotal, matching.pageSize], [500, 1000, 100]);
  assert.deepEqual([matching.groups.length, matching.groupTotal, matching.groupPageSize], [200, 201, 200]);
  const choices = await call("members", { ...filters, group: 1 });
  measure("filtered members without IDs", 10, 410);
  assert.equal((await call("members", { groupPage: 2, groupPageSize: 200 })).groups[0].id, 201);
  assert.deepEqual(
    choices.members.map(m => m.userId),
    all.ids.filter(id => !(id % 2)).slice(100, 200)
  );
  assert.equal((await call("members", { search: "%_\\w", status: "active" })).members[0].userId, 998);
  assert.deepEqual((await call("members", { search: "STAFF", ids: true })).ids, [990]);
  const hidden = await call("members", { search: "staff", ids: true }, 2);
  assert.equal(hidden.total, 0);
  assert.ok(!("ids" in hidden));
  const assignment = await call("assignment", { id: 2 });
  measure("assignment, defaults", 10, 75);
  assert.equal(assignment.rows.length, 30);
  assert.equal(assignment.total, 1000);
  const grades = await call("assignment", { id: 2, search: "USEr", pageSize: 100, page: 2 });
  measure("filtered assignment, 100 rows", 10, 210);
  assert.deepEqual(
    grades.rows.map(r => r.userId),
    all.ids.slice(100, 200)
  );
  assert.equal(grades.pageSize, 100);
  assert.equal((await call("assignment", { id: 2, search: "li%_" })).rows[0].userId, 998);
  assert.equal((await call("assignment", { id: 2, search: "staff" })).total, 0);
  assert.equal((await call("assignment", { id: 2, search: "user998" }, 2)).total, 0);
  cache.clear();
  for (const resource of kinds) {
    const page = await call("get", { resource, search: "tITLe", archived: false, page: 1 });
    measure("filtered " + resource, resource === "problems" ? 9 : 7, resource === "problems" ? 95 : 65);
    assert.deepEqual(Object.keys(page.resources), [resource]);
    assert.deepEqual(page.resourceTotals, { [resource]: 34 });
    assert.equal(page.resources[resource][0].id, 2);
    assert.ok(!("groups" in page));
    assert.ok(!reads.some(r => r.query.includes("team_member_group")));
    const last = await call("get", { resource, search: "title", page: 2 });
    assert.deepEqual(
      last.resources[resource].map(r => r.id),
      [32, 33, 34, 35]
    );
    const include = await call("get", { resource, archived: true, search: "tItLE 1" });
    assert.equal(include.resourceTotals[resource], 11);
    const ordinary = await call("get", { resource, archived: true, search: "title 1" }, 2);
    assert.equal(ordinary.resourceTotals[resource], 10);
    if (resource === "contests") assert.equal(ordinary.resources.contests[0].inviteCode, undefined);
  }
  const empty = Object.fromEntries(kinds.map(k => [k, 0]));
  const results = await call("get", { search: "Title 35", groupPageSize: 200 }, 2);
  assert.deepEqual(results.resourceTotals, { ...empty, problems: 1, contests: 1, files: 1 });
  assert.equal(results.groups.length, 200);
  for (const search of ["%", "_", "other locale"])
    assert.deepEqual((await call("get", { search })).resourceTotals, empty);
  await t.test("numeric searches put exact resource and user IDs first while preserving visibility and literal matches", async () => {
    assert.deepEqual((await call("get", { search: " #35 " }, 2)).resourceTotals, { ...empty, problems: 1, contests: 1, files: 1 });
    assert.deepEqual((await call("get", { search: "#1", archived: true }, 2)).resourceTotals, empty);
    for (const [table, column] of [
      ["contest", "title"], ["discussion", "title"], ["localized_content", "data"],
      ["team_assignment", "title"], ["team_file", "name"]
    ]) sql.exec("UPDATE " + table + " SET " + column + "='same title 34'");
    cache.clear();
    for (const resource of kinds) {
      const exact = await call("get", { resource, search: "#34" });
      assert.deepEqual(exact.resources[resource].map(row => row.id), [34]);
      const page = await call("get", { resource, search: "34" });
      assert.equal(page.resourceTotals[resource], 34);
      assert.deepEqual(page.resources[resource].slice(0, 2).map(row => row.id), [34, 2]);
      assert.deepEqual((await call("get", { resource, search: "34", page: 2 })).resources[resource].map(row => row.id), [31, 32, 33, 35]);
      assert.equal((await call("get", { resource, search: "35" })).resources[resource][0].id, 35);
    }
    sql.exec("UPDATE user SET nickname='998' WHERE id <= 40");
    const page = await call("members", { search: "998", ids: true });
    assert.equal(page.total, 41);
    assert.deepEqual(page.ids, [998, ...all.ids.slice(0, 40)]);
    assert.equal(page.members[0].userMeta.id, 998);
    assert.deepEqual((await call("members", { search: " #998 ", ids: true })).ids, [998]);
    assert.equal((await call("members", { search: "#998", group: "none" })).total, 0);
    assert.equal((await call("members", { search: "#998", userIds: [1, 2] })).total, 0);
    assert.equal((await call("assignment", { id: 2, search: "998" })).rows[0].userId, 998);
    assert.equal((await call("assignment", { id: 2, search: "#998" }, 2)).total, 0);
    assert.deepEqual((await call("get", { search: "#34%" })).resourceTotals, empty);
    sql.exec("DELETE FROM localized_content WHERE objectId=33");
    cache.clear();
    assert.equal((await call("get", { resource: "problems", search: "#33" })).resources.problems[0].id, 33);
  });
  for (const permission of ["ViewProblem", "ViewDiscussion", "ViewContest"])
    add("user_permission_rule", { userId: 1, permission, allowed: false });
  assert.deepEqual((await call("get", { search: "title" })).resourceTotals, { ...empty, assignments: 34, files: 34 });
  assert.deepEqual((await call("get", { search: "#34" })).resourceTotals, { ...empty, assignments: 1, files: 1 });
  for (const [userId, status] of [
    [1001, "applicant"],
    [1002, "blocked"]
  ])
    add("team_member", { teamId: 1, userId, status, joinedAt: 60, permissions: [] });
  const limited = await call("members", { ids: true });
  assert.equal(limited.total, 1002);
  assert.deepEqual(limited.ids, all.ids);
  assert.deepEqual((await call("members", { status: "pending", ids: true })).ids, [1001]);
  assert.deepEqual((await call("members", { status: "blocked", ids: true })).ids, [1002]);
  const denied = await call("members", { status: "pending", ids: true }, 2);
  assert.deepEqual([denied.total, denied.memberTotal, denied.ids], [0, 1000, undefined]);
  assert.equal((await call("members", { search: "#1001" }, 2)).total, 0);
  await t.test("assignment choices page only visible matching members from the selected user IDs", async () => {
    const userIds = [1001, 1002, 7777, 5, 4, 2];
    const chosen = await call("members", { userIds, pageSize: 2, page: 2, ids: true }, 2);
    assert.deepEqual([chosen.total, chosen.memberTotal, chosen.ids], [3, 1000, undefined]);
    assert.deepEqual(chosen.members.map(row => row.userMeta.username), ["user5"]);
    const subset = await call("members", { userIds, group: 1, status: "active", search: "user4", ids: true });
    assert.deepEqual(subset.ids, [4]);
    for (const invalid of [[], [4, 4], [0], [...all.ids, 2001]])
      await assert.rejects(call("members", { userIds: invalid }), e => e.getStatus() === 400);
  });
  assert.deepEqual((await call("get", { resource: "files", search: "title" }, 1001)).resources.files, []);
  await assert.rejects(call("members", { ids: true }, 1002), /membership/);
  for (const body of [
    { pageSize: 101 },
    { pageSize: 0 },
    { groupPageSize: 201 },
    { group: "1" },
    { group: -1 },
    { status: "unknown" },
    { ids: "true" },
    { resource: "file" },
    { search: "x".repeat(201) }
  ])
    await assert.rejects(call("members", body), e => e.getStatus() === 400);
});

test("problem, submission and homepage lists batch cold and warm reads with the viewer's permissions", async t => {
  const { ProblemController } = require("../problem/problem.controller.ts");
  const { ProblemTagService } = require("../problem/problem-tag.service.ts");
  const f = await site(t);
  const { add, reads, sql } = f;
  const { cache, batches, resolver } = cacheTitles(f);
  const person2 = person(2);
  for (const id of [1, 2, 3]) add("user", person(id));
  const progressKeys = [];
  const submissionProgressService = bare(SubmissionProgressService, {
    db: f.db,
    redis: {
      mget: async (...keys) => {
        progressKeys.push(keys);
        return keys.map((key, i) => {
          const submissionId = Number(key.split(":").at(-1));
          if (i === 1) return "bad";
          return JSON.stringify({
            submissionId,
            type: 0,
            attempt: { taskId: "job" + submissionId, fence: 4, sequence: 1 },
            progress: { progressType: "Running", testcases: ["private"] },
            expiresAt: Date.now() + 60000
          });
        });
      }
    }
  });
  const subscribed = [];
  const submissionController = bare(SubmissionController, {
    ...f,
    submissionProgressService,
    submissionProgressGateway: {
      encodeSubscription: ({ submissionIds }) => {
        subscribed.push(submissionIds);
        return "subscription";
      }
    }
  });
  const problemTags = bare(ProblemTagService, {
    problemTagRepository: f.db.getRepository("problem_tag"),
    problemTagMapRepository: f.db.getRepository("problem_tag_map"),
    localizedContentService: resolver
  });
  const problemController = bare(ProblemController, { ...f, problemTags });
  const homepageService = bare(HomepageService, {
    ...f,
    getSettings: async () => ({
      notice: { contents: {}, enabled: false },
      annnouncements: { items: { en_US: [2, 1, 3, 4, 5, 6] } },
      hitokoto: {},
      countdown: {},
      friendLinks: {}
    })
  });
  const homepage = bare(HomepageController, { ...f, homepageService });
  f.configService.config.preference.pagination = { homepageProblemList: 30, homepageUserList: 2 };
  const count = 3000;
  for (let i = 1; i <= count; i++) {
    addProblem(f, i, { privateTestData: true });
    add("submission", {
      id: i,
      problemId: i,
      submitterId: 2,
      submitTime: 100,
      isPublic: true,
      status: "Accepted",
      score: 100,
      judgePriority: 91,
      judgePriorityTaskId: "internal",
      problemDataVersionId: 1
    });
    add("submission", {
      id: i + count,
      problemId: i,
      submitterId: 2,
      submitTime: 200,
      isPublic: true,
      status: i % 2 ? "WrongAnswer" : "Pending",
      taskId: "job" + (i + count),
      score: 0
    });
    if (!(i % 2))
      add("judge_job", { taskId: "job" + (i + count), state: "Leased", fence: 4, leaseUntil: Date.now() + 60000 });
    add("submission", {
      id: i + 2 * count,
      problemId: i,
      submitterId: 2,
      contestId: 1,
      submitTime: 300,
      isPublic: true,
      status: "Accepted",
      score: 100
    });
  }
  for (const i of [1, 2, 3, 4, 5])
    add("discussion", { id: i, title: "Announcement " + i, isPublic: i !== 3, problemId: i === 4 ? count : null });
  add("team", { id: 1, ownerId: 1, archived: false });
  add("team_member", { teamId: 1, userId: 2, status: "member", permissions: [] });
  add("team_resource", { kind: "problem", resourceId: count, teamId: 1, archived: false });
  add("team_resource", { kind: "discussion", resourceId: 5, teamId: 1, archived: false });
  for (const id of [1, 2]) {
    add("problem_tag", { id, color: "red", locales: ["en_US"] });
    add("localized_content", {
      objectId: id,
      locale: "en_US",
      type: LocalizedContentType.ProblemTagName,
      data: "Tag " + id
    });
  }
  for (const id of [1, 2, 3, 4]) {
    add("problem_tag_map", { problemId: id, problemTagId: 1 });
    if (id % 2 === 0) add("problem_tag_map", { problemId: id, problemTagId: 2 });
  }
  const filter = { locale: "en_US", skipCount: 0, takeCount: 30 };
  const [tagged, total] = await f.problemService.queryProblemsAndCount(null, false, "Title", [1, 2], null, false, 0, 1);
  assert.equal(total, 2);
  assert.deepEqual(
    tagged.map(p => p.id),
    [2]
  );
  for (const viewer of [null, person2, person(3)]) {
    for (const route of ["home", "submissions", "problems"]) {
      cache.clear();
      for (const cold of [true, false]) {
        reads.length = batches.length = progressKeys.length = 0;
        const start = performance.now();
        const result = await request(() =>
          route === "home"
            ? homepage.getHomepage(viewer, filter)
            : route === "submissions"
              ? submissionController.querySubmission(viewer, filter, {})
              : problemController.queryProblemSet(viewer, filter)
        );
        const ms = performance.now() - start;
        const titleQueries = reads.filter(r => r.query.includes("localized_content"));
        assert.equal(titleQueries.length, cold ? (route === "problems" ? 3 : 2) : 0);
        assert.equal(batches.length, route === "problems" ? 2 : 1);
        assert.doesNotMatch(
          JSON.stringify(result),
          /judgePriority|taskId|problemDataVersionId|privateTestData|testcases/
        );
        for (const { query } of reads)
          assert.doesNotMatch(query, /judgePriority|problemDataVersionId|privateTestData|judgeRuntimeId/);
        if (route === "home") {
          assert.equal(result.topUsers.length, 2);
          assert.deepEqual(result.topUsers.map(row => row.rank), [1, 1]);
          const member = viewer?.id === 2;
          assert.deepEqual(
            result.annnouncements.map(d => d.id),
            member ? [2, 1, 4, 5] : [2, 1]
          );
          assert.equal(result.latestUpdatedProblems.length, member ? 30 : 29);
          assert.equal(result.latestUpdatedProblems[0].title, "Title " + (member ? count : count - 1));
          if (member) assert.equal(result.latestUpdatedProblems[0].submission.id, count);
          if (!viewer) assert.equal(result.latestUpdatedProblems[0].submission, null);
          bounds(reads, 12, 160);
        } else if (route === "submissions") {
          assert.equal(result.submissions.length, 30);
          assert.equal(result.hasSmallerId, true);
          assert.equal(result.hasLargerId, false);
          assert.equal(progressKeys.length, 1);
          assert.deepEqual(
            subscribed.at(-1),
            result.submissions.filter(s => s.status === "Pending").map(s => s.id)
          );
          assert.ok(result.submissions.every(row => row.problemTitle === "Title " + row.problem.id));
          const pending = result.submissions.filter(row => row.status === "Pending");
          assert.equal(pending[0].progressType, "Running");
          assert.equal(pending[1].progressType, undefined);
          assert.equal(result.submissions[0].submitter.email, viewer?.id === 2 ? person2.email : null);
          const fences = reads.filter(r => r.query.includes("JOIN judge_job"));
          assert.equal(fences.length, 1);
          assert.equal(fences[0].rows, pending.length - 1);
          bounds(reads.filter(r => !fences.includes(r)), viewer ? 7 : 5, 105);
        } else {
          assert.equal(result.count, viewer?.id === 2 ? count : count - 1);
          assert.equal(result.result.length, 30);
          for (const row of result.result) {
            assert.equal(row.title, "Title " + row.meta.id);
            assert.equal(row.meta.submissionCount, 50);
            assert.equal(row.submission?.id, viewer?.id === 2 ? row.meta.id : undefined);
          }
          assert.deepEqual(
            result.result[1].tags.map(tag => tag.name),
            ["Tag 1", "Tag 2"]
          );
          bounds(reads, viewer ? 10 : 7, 125);
        }
        t.diagnostic(
          [
            route,
            viewer?.id ?? "guest",
            cold ? "cold" : "warm",
            reads.length + " statements",
            ms.toFixed(2) + " ms"
          ].join(" ")
        );
      }
    }
  }
  for (const [minId, maxId, first, smaller, larger] of [
    [1, null, 30, false, true],
    [null, 30, 30, false, true],
    [200, null, 229, true, true],
    [5997, null, 6000, true, false]
  ]) {
    const result = await f.submissionService.querySubmissions(null, null, null, null, minId, maxId, false, 30, person2);
    assert.equal(result.result[0].id, first);
    assert.deepEqual([result.hasSmallerId, result.hasLargerId], [smaller, larger]);
  }
  progressKeys.length = 0;
  await submissionProgressService.getPendingSubmissionProgressTypes(
    Array.from({ length: 201 }, (_, i) => ({ id: i + 1 }))
  );
  assert.deepEqual(
    progressKeys.map(keys => keys.length),
    [100, 100, 1]
  );
  sql.exec("DELETE FROM team_member");
  const revoked = await request(() => homepage.getHomepage(person2, filter));
  assert.equal(revoked.latestUpdatedProblems.length, 29);
  assert.deepEqual(
    revoked.annnouncements.map(d => d.id),
    [2, 1]
  );
  for (const permission of ["ViewUsers", "ViewProblem", "ViewDiscussion"])
    add("user_permission_rule", { userId: 2, permission, allowed: false });
  reads.length = batches.length = 0;
  const restricted = await request(() => homepage.getHomepage(person2, filter));
  for (const field of ["topUsers", "latestUpdatedProblems", "annnouncements"]) assert.deepEqual(restricted[field], []);
  assert.deepEqual(batches, []);
  bounds(reads, 2, 3);
});

test("audit date bounds, summaries, details and live object grants cover both object positions in batches", async t=>{
  const f=await site(t);
  const {UserController}=require("../user/user.controller.ts");
  const audit=new AuditService(f.db.getRepository("audit_log"));
  // Exercise the actual domain handlers with the same page repositories.
  for(const service of [f.problemService,f.discussionService,f.userService,f.submissionService]){
    const C=service.constructor;
    const args=Reflect.getMetadata("design:paramtypes",C).map(type=>type===AuditService?audit:null);
    const installed=Object.assign(new C(...args),service);
    if(service===f.problemService) f.problemService=installed;
    if(service===f.discussionService) installed.discussionReplyRepository=f.db.getRepository("discussion_reply");
  }
  cacheTitles(f);
  const viewer=person(2),admin={...person(1),isAdmin:true};
  f.configService.config.queryLimit.userAuditLogs=100;
  const controller=bare(UserController,{...f,auditService:audit,authIpLocationService:{query:()=>"local"}});
  const page=(user,data)=>request(()=>controller.queryAuditLogs(user,{locale:"en_US",userId:2,takeCount:50,...data}));
  const marker="large".repeat(10000),when=Date.UTC(2026,0,1);
  f.add("user",admin);
  f.add("user",viewer);
  for(let i=1;i<=60;i++){
    addProblem(f,i,{isPublic:i!==20});
    f.add("discussion",{id:i,isPublic:true,problemId:i,publisherId:1});
    f.add("discussion_reply",{id:i,discussionId:i,publisherId:1,isPublic:i!==21,content:marker});
    f.add("audit_log",{id:i,userId:2,action:"problem.update_statement",time:when+i*1000,ip:"127.0.0.1",
      firstObjectType:"Problem",firstObjectId:i,secondObjectType:"DiscussionReply",secondObjectId:i,details:{oldStatement:marker}});
  }
  const filter={from:new Date(when+10000).toISOString(),until:new Date(when+60000).toISOString()};
  f.reads.length=0;
  const result=await page(viewer,filter);
  assert.equal(result.count,50);
  assert.equal(result.results[0].id,59);
  assert.equal(result.results.at(-1).id,10);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.ok(f.reads.every(r=>!/[.`"](details|content)[`"]/.test(r.query)));
  bounds(f.reads,12,260);
  const at=id=>result.results.find(r=>r.id===id);
  assert.equal(at(20).firstObject,null);
  assert.equal(at(20).secondObject,null);
  assert.equal(at(21).secondObject,null);
  assert.equal(at(22).firstObject[1],"Title 22");
  assert.equal(at(22).secondObject.id,22);
  assert.equal(at(22).canViewDetails,false);
  assert.equal((await page(viewer,{detailId:22})).error,"PERMISSION_DENIED");
  assert.equal((await page(viewer,{userId:1})).error,"PERMISSION_DENIED");
  assert.equal((await page(admin,{userId:999})).error,"NO_SUCH_USER");
  const explicit=await page(admin,{detailId:22});
  assert.equal(explicit.count,1);
  assert.equal(explicit.results[0].details.oldStatement,marker);
  const more=await page(admin,{...filter,takeCount:2});
  assert.equal(more.results[0].canViewDetails,true);
  assert.ok(!JSON.stringify(more).includes(marker));
  const next=await page(admin,{...filter,cursor:more.nextCursor,takeCount:2});
  assert.deepEqual(next.results.map(r=>r.id),[57,56]);
  assert.ok(next.previousCursor);
  assert.deepEqual((await page(admin,{...filter,cursor:next.previousCursor,takeCount:2})).results,more.results);
  await assert.rejects(page(admin,{from:filter.until,until:filter.from}),e=>e.getStatus()===400);
  f.sql.exec("UPDATE problem SET isPublic=0 WHERE id=22");
  assert.equal((await page(viewer,{...filter})).results.find(r=>r.id===22).firstObject,null);
  f.sql.exec("DELETE FROM discussion_reply WHERE id=22");
  assert.equal((await page(admin,{detailId:22})).results[0].details,null);
});

test("a candidate lookup returns constant bytes as active snapshots and closed history grow",async t=>{
  const {TestDataRetentionService}=require("../problem/test-data-retention.service.ts");
  const f=await site(t);
  const db=f.sql;
  db.exec("CREATE TABLE active_task_file(uuid TEXT,taskId TEXT,PRIMARY KEY(uuid,taskId));CREATE INDEX snapshot_index ON hack(taskId)");
  const manager=f.db.getRepository("hack").manager;
  const service=bare(TestDataRetentionService,{});
  let plan,bytes,statementCount,rowsRead;
  const read={connection:manager.connection,query:async (sql,params)=>{
    const query=sql.replaceAll("CAST(p.taskId AS BINARY)","p.taskId");
    const rows=db.prepare(query).all(...params.flat());
    plan=db.prepare("EXPLAIN QUERY PLAN "+query).all(...params.flat()).map(r=>r.detail);
    bytes=Buffer.byteLength(JSON.stringify(rows));
    statementCount++;
    rowsRead+=rows.length;
    return rows;
  }};
  const insert=db.prepare("INSERT INTO active_task_file VALUES(?,?)");
  let previous=0,fixtureBytes;
  for(const n of [10,1000]){
    for(let i=previous;i<n;i++) {
      const taskId=String(i);
      f.add("hack",{id:i+1,taskId,snapshot:{testData:{case:"file"+i},code:"a".repeat(4096)}});
      insert.run("file"+i,taskId);
    }
    previous=n;
    db.exec("WITH RECURSIVE n(x) AS (VALUES (1) UNION ALL SELECT x+1 FROM n WHERE x<5000) INSERT INTO hack(id,snapshot) SELECT x+"+n*10000+",'{}' FROM n");
    const before=performance.now();
    const history=db.prepare("SELECT id,snapshot FROM hack WHERE taskId IS NOT NULL").all();
    const originalBytes=Buffer.byteLength(JSON.stringify(history));
    const oldMs=performance.now()-before;
    statementCount=rowsRead=0;
    const start=performance.now();
    const refs=await service.waitingTaskFiles(read,["file1"]);
    assert.deepEqual([...refs.get("file1")],["WaitingHack"]);
    assert.equal(statementCount,1);
    assert.equal(rowsRead,1);
    assert.ok(plan.some(row=>/SEARCH p .*INDEX.*uuid/.test(row)));
    assert.equal(bytes,fixtureBytes??bytes);
    fixtureBytes=bytes;
    t.diagnostic(JSON.stringify({active:n,originalBytes,bytes,oldMs,newMs:performance.now()-start,plan:plan.filter(r=>r.includes("SEARCH p"))}));
  }
  db.exec("UPDATE hack SET taskId=NULL WHERE id=2");
  assert.equal((await service.waitingTaskFiles(read,["file1"])).size,0);
});
