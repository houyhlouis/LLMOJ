const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
require("../redis/register-typescript.cjs");
const { DataSource } = require("typeorm");
const { ContestAccessService } = require("./contest-access.service.ts");
const { ContestClarificationService } = require("./contest-clarification.service.ts");
const { ContestService } = require("./contest.service.ts");
const { ContestEntity } = require("./contest.entity.ts");
const { ContestProblemEntity } = require("./contest-problem.entity.ts");
const { ContestVirtualParticipationEntity: Run } = require("./contest-virtual-participation.entity.ts");
const { ContestClarificationEntity: Item, ContestClarificationAnswerEntity: Answer,
  ContestClarificationReadEntity: Receipt } = require("./contest-clarification.entity.ts");
const { DiscussionEntity } = require("../discussion/discussion.entity.ts");
const { DiscussionService } = require("../discussion/discussion.service.ts");
const { ProblemEntity } = require("../problem/problem.entity.ts");
const { UserPrivilegeService } = require("../user/user-privilege.service.ts");
const { UserPrivilegeEntity } = require("../user/user-privilege.entity.ts");
const { UserPreferenceEntity } = require("../user/user-preference.entity.ts");
const { UserEntity } = require("../user/user.entity.ts");
const { AuditLogEntity } = require("../audit/audit-log.entity.ts");
const { TeamEntity, TeamResourceEntity, TeamMemberEntity } = require("../team/team.entity.ts");

const configPath = process.env.LLMOJ_CONTEST_CLARIFICATION_TEST_DB_CONFIG;
const errorCode = code => error => error.getResponse()?.error === code;

test("contest clarification write, notification and visibility transactions", {
  skip: !configPath && "needs LLMOJ_CONTEST_CLARIFICATION_TEST_DB_CONFIG", timeout: 120000
}, async t => {
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8")).services.database;
  assert.equal(cfg.database, "llmoj_test_contest_clarification");
  const db = await new DataSource({ ...cfg, entities: [path.join(__dirname, "../**/*.entity.ts")],
    synchronize: false, dropSchema: false, migrationsRun: false, logging: false }).initialize();
  let owned = false;
  t.after(async () => { try { if (owned) await db.dropDatabase(); } finally { await db.destroy(); } });
  assert.deepEqual(await db.query("SHOW TABLES"), [], "Refuse to touch an existing schema");
  owned = true;
  await db.synchronize();
  const m = db.manager;
  const privileges = new UserPrivilegeService(db, db.getRepository(UserPrivilegeEntity));
  const access = new ContestAccessService(db, privileges);
  const service = new ContestClarificationService(db, access);
  // An empty problem list keeps the real contest detail/export paths independent of a scoring fixture.
  const scores = { contestScores: async () => [], virtualScores: async () => [], hasVirtualParticipants: async () => false };
  const contestService = new ContestService(db, access, scores, { problemList: async () => [] }, null, null, service);
  const discussion = Object.assign(Object.create(DiscussionService.prototype), {
    connection: db, discussionRepository: db.getRepository(DiscussionEntity), userPrivilegeService: privileges
  });
  const base = Math.floor(Date.now() / 1000) * 1000;
  let now = base + 1000;
  t.mock.method(Date, "now", () => now);
  const user = (username, isAdmin = false) => m.save(UserEntity, { username, email: username + "@example.invalid",
    nickname: "", bio: "", avatarInfo: "", isAdmin, acceptedProblemCount: 0, submissionCount: 0, rating: 0, publicEmail: false });
  const [jury, asker, other, virtual] = await Promise.all([user("jury", true), user("asker"), user("other"), user("virtual")]);
  const contest = (title, isPublic = true) => m.save(ContestEntity, { title, subtitle: "", description: "", ownerId: jury.id,
    isPublic, hideStatistics: false, rule: "ioi", startTime: new Date(base), endTime: new Date(base + 3600000),
    adminIds: [], languages: [], createdAt: new Date(base) });
  const { id } = await contest("live event");
  const count = async actor => (await contestService.detail(actor, id)).clarifications;
  const ask = (actor, content, extra) => service.ask(actor, { id, content, ...extra });
  const answer = (clarificationId, content, visibility, locale) => service.answer(jury, { id, clarificationId, content, visibility, locale });
  const setHidden = (clarificationId, hidden) => service.setHidden(jury, { id, clarificationId, hidden });
  const prior = process.env.LLMOJ_CONTEST_CLARIFICATIONS;
  t.after(() => { if (prior === undefined) delete process.env.LLMOJ_CONTEST_CLARIFICATIONS; else process.env.LLMOJ_CONTEST_CLARIFICATIONS = prior; });
  delete process.env.LLMOJ_CONTEST_CLARIFICATIONS;
  assert.equal(await count(asker), undefined);
  await assert.rejects(service.list(asker, id), errorCode("CLARIFICATIONS_DISABLED"));
  process.env.LLMOJ_CONTEST_CLARIFICATIONS = "1";
  const privateMarker = "asker-only material";
  let questionId, announcementId;

  await t.test("concurrent asks, text limits and private replies stay scoped through listing, polling, search and export", async () => {
    await assert.rejects(ask(asker, "x".repeat(4001)), errorCode("CLARIFICATION_TOO_LONG"));
    await assert.rejects(ask(asker, "wrong slot", { problemId: 5678 }), errorCode("NO_SUCH_PROBLEM"));
    const problem = await m.save(ProblemEntity, { type: "Traditional", ownerId: jury.id, isPublic: false, locales: ["en_US"],
      submissionCount: 0, acceptedSubmissionCount: 0 });
    await m.save(ContestProblemEntity, { contestId: id, problemId: problem.id, position: 1, attachments: [] });
    const attempts = await Promise.allSettled([1, 2].map(() => ask(asker, "clarify the statement", { problemId: problem.id })));
    const winner = attempts.filter(r => r.status === "fulfilled");
    assert.equal(winner.length, 1);
    assert.equal(attempts.find(r => r.status === "rejected").reason.getStatus(), 429);
    const question = winner[0].value.clarification;
    questionId = question.id;
    assert.equal(question.problemId, problem.id);
    assert.deepEqual(await count(other), { unread: 0, total: 0 });
    assert.deepEqual(await count(jury), { unread: 1, total: 1 });
    const managerPage = await service.list(jury, id);
    assert.equal(managerPage.clarifications[0].author.id, asker.id);
    assert.equal(managerPage.unread, 0);
    await assert.rejects(service.answer(other, { id, clarificationId: questionId, visibility: "public", content: "x" }), errorCode("PERMISSION_DENIED"));
    await answer(questionId, privateMarker, "private", "zh_CN");
    assert.deepEqual(await count(asker), { unread: 1, total: 1 });
    const own = await service.list(asker, id);
    assert.deepEqual(own.clarifications[0].author, { id: asker.id, username: asker.username });
    assert.equal(own.clarifications[0].answer.content, privateMarker);
    assert.equal(own.clarifications[0].answer.answeredBy, undefined);
    assert.equal(own.clarifications[0].unread, true);
    assert.equal(own.unread, 0);
    assert.deepEqual((await service.list(other, id)).clarifications, []);
    assert.deepEqual(await count(other), { unread: 0, total: 0 });
    assert.equal((await discussion.queryDiscussionsAndCount(other, true, privateMarker, -2, null, false, 0, 50))[1], 0);
    assert.ok(!(await contestService.export(jury, id)).csv.includes(privateMarker));
    const logs = await m.find(AuditLogEntity);
    assert.deepEqual(logs.map(l => l.action).sort(), ["contest.clarification.answer", "contest.clarification.ask"]);
    assert.ok(!JSON.stringify(logs).includes(privateMarker));
  });

  await t.test("public answers, bilingual announcements and moderation report only visible unread revisions", async () => {
    now = base + 3000;
    await answer(questionId, "published in English", "public", "en_US");
    assert.equal((await service.list(other, id, undefined, "zh_CN")).clarifications[0].answer.content, "published in English");
    now = base + 4000;
    await answer(questionId, "公开回复", "public", "zh_CN");
    await m.save(UserPreferenceEntity, { userId: other.id, preference: { locale: { content: "zh_CN" } } });
    const page = await service.list(other, id);
    assert.equal(page.clarifications[0].answer.content, "公开回复");
    assert.equal(page.clarifications[0].author, null);
    assert.equal(page.clarifications[0].unread, true);
    assert.equal(page.clarifications[0].answer.answeredBy, undefined);
    const contents = { en_US: "new statement", zh_CN: "更新的题面" };
    const posted = (await service.announce(jury, { id, contents })).clarification;
    announcementId = posted.id;
    assert.deepEqual(posted.contents, contents);
    assert.deepEqual(await count(other), { unread: 1, total: 2 });
    const publicItem = (await service.list(other, id)).clarifications[0];
    assert.equal(publicItem.content, contents.zh_CN);
    assert.equal(publicItem.contents, undefined);
    await setHidden(announcementId, true);
    assert.deepEqual(await count(other), { unread: 0, total: 1 });
    assert.ok((await service.list(jury, id)).clarifications[0].hidden);
    await setHidden(announcementId, false);
    assert.deepEqual(await count(other), { unread: 1, total: 2 });
    const otherContest = await contest("other contest");
    await assert.rejects(service.setHidden(jury, { id: otherContest.id, clarificationId: questionId, hidden: true }),
      errorCode("NO_SUCH_CLARIFICATION"));
    assert.equal((await m.findOneBy(Item, { id: questionId })).hidden, false);
  });

  await t.test("team membership controls private contests, including totals and amendments after membership loss", async () => {
    const team = await m.save(TeamEntity, { name: "jury group", description: "", announcement: "", ownerId: jury.id,
      permissionGroupId: 10, createdAt: new Date(base) });
    const member = await m.save(TeamMemberEntity, { teamId: team.id, userId: asker.id, status: "member", permissions: [], joinedAt: new Date(base) });
    const teamContest = await contest("private team");
    await m.save(TeamResourceEntity, { teamId: team.id, resourceId: teamContest.id, kind: "contest", invitedUserIds: [], visibility: "private" });
    await service.ask(asker, { id: teamContest.id, content: "team question" });
    await service.announce(jury, { id: teamContest.id, contents: { en_US: "team announcement" } });
    assert.equal((await service.list(asker, teamContest.id)).clarifications.length, 2);
    await m.delete(TeamMemberEntity, member.id);
    for (const actor of [asker, other]) {
      await assert.rejects(service.list(actor, teamContest.id), e => e.getStatus() === 403);
      await assert.rejects(contestService.detail(actor, teamContest.id), e => e.getStatus() === 403);
    }
    await m.delete(ContestEntity, teamContest.id);
  });

  await t.test("virtual clock reveals historical publications exactly at cutoff, respects revocations and disables live questions", async () => {
    now = base + 4000000;
    const started = now;
    await m.save(Run, { contestId: id, userId: virtual.id, startTime: new Date(started), endTime: new Date(started + 3600000), createdAt: new Date(started) });
    now += 2999;
    assert.deepEqual(await count(virtual), { unread: 0, total: 0 });
    now++;
    const first = await service.list(virtual, id, undefined, "zh_CN");
    assert.equal(first.clarifications.length, 1);
    assert.equal(first.clarifications[0].answer.content, "published in English");
    assert.equal(first.canAsk, false);
    assert.equal(first.canAnswer, false);
    await assert.rejects(ask(virtual, "virtual"), errorCode("CLARIFICATIONS_CLOSED"));
    now = started + 4000;
    assert.deepEqual(await count(virtual), { unread: 2, total: 2 });
    const later = await service.list(virtual, id, undefined, "zh_CN");
    assert.deepEqual(later.clarifications.map(c => c.id), [announcementId, questionId]);
    assert.equal(later.clarifications[1].answer.content, "公开回复");
    await answer(questionId, "restricted", "private", "en_US");
    assert.deepEqual(await count(virtual), { unread: 0, total: 1 });
    await setHidden(announcementId, true);
    assert.deepEqual(await count(virtual), { unread: 0, total: 0 });
    await setHidden(announcementId, false);
    assert.equal((await service.list(null, id)).clarifications[0].author, null);
    assert.deepEqual(await count(null), { unread: 0, total: 1 });
    await assert.rejects(ask(asker, "event ended"), errorCode("CLARIFICATIONS_CLOSED"));
    assert.equal((await ask(jury, "jury after close")).clarification.kind, "question");
  });

  await t.test("keyset pagination marks only the visible 50 and the cap counts hidden questions", async () => {
    now = base + 60000;
    const announcements = Array.from({ length: 52 }, (_, i) => ({ kind: "announcement", authorId: jury.id, contestId: id,
      contents: { en_US: "announcement " + i }, createdAt: new Date(now), publicSince: new Date(now), hidden: false, revision: 1 }));
    await m.insert(Item, announcements);
    const before = await count(other);
    const first = await service.list(other, id);
    assert.equal(first.clarifications.length, 50);
    assert.equal(first.nextCursor, String(first.clarifications.at(-1).id));
    assert.equal(first.unread, before.unread - 50);
    const next = await service.list(other, id, first.nextCursor);
    assert.equal(next.nextCursor, null);
    assert.ok(next.clarifications.every(row => row.id < Number(first.nextCursor)));
    assert.equal(next.unread, 0);
    await m.insert(Item, Array.from({ length: 29 }, () => ({ kind: "question", authorId: asker.id, contestId: id,
      contents: { en_US: "earlier" }, createdAt: new Date(base), hidden: true, revision: 1 })));
    await assert.rejects(ask(asker, "over cap"), errorCode("CLARIFICATION_LIMIT"));
    assert.equal(await m.countBy(Item, { contestId: id, authorId: asker.id }), 30);
  });

  await t.test("account deletion cascades questions and replies, contest deletion removes remaining items and receipts", async () => {
    const retiring = await user("retiring", true);
    const pending = (await ask(jury, "another")).clarification;
    await service.answer(retiring, { id, clarificationId: pending.id, content: "reply", visibility: "private" });
    await m.delete(UserEntity, retiring.id);
    assert.equal((await m.countBy(Answer, { clarificationId: pending.id })), 0);
    assert.equal((await service.list(jury, id)).clarifications.find(c => c.id === pending.id).answer, null);
    await m.delete(UserEntity, asker.id);
    assert.equal(await m.countBy(Item, { authorId: asker.id }), 0);
    assert.equal(await m.countBy(Answer, { clarificationId: questionId }), 0);
    await m.delete(ContestEntity, id);
    assert.deepEqual(await Promise.all([Item, Answer, Receipt].map(e => m.count(e))), [0, 0, 0]);
  });
});
