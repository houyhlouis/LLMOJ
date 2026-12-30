// Opt-in workflows use a disposable database, actual TypeORM entities/services, and a local object-storage substitute.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const crypto = require('node:crypto');
const ts = require('typescript');
require('reflect-metadata');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2019, module: ts.ModuleKind.CommonJS, esModuleInterop: true, experimentalDecorators: true, emitDecoratorMetadata: true }
}).outputText, filename);
String.prototype.format ||= function (...args) { return require('node:util').format(this, ...args); };
const { DataSource } = require('typeorm');
const { TeamService, teamCsvCell } = require('./team.service.ts');
const { teamResourceAccess } = require('./team-access.ts');
const { TeamEntity, TeamMemberEntity, TeamResourceEntity, TeamFileEntity, TeamInvitationEntity, TeamFileUploadEntity, TEAM_FILE_QUOTA, TEAM_FILE_PART_SIZE } = require('./team.entity.ts');
const { UserEntity } = require('../user/user.entity.ts');
const { UserPrivilegeService, UserPrivilegeType: P } = require('../user/user-privilege.service.ts');
const { UserPrivilegeEntity } = require('../user/user-privilege.entity.ts');
const { UserPermissionRuleEntity } = require('../access/user-permission-rule.entity.ts');
const { GroupEntity } = require('../group/group.entity.ts');
const { GroupMembershipEntity } = require('../group/group-membership.entity.ts');
const { GroupService } = require('../group/group.service.ts');
const { PermissionForUserEntity } = require('../permission/permission-for-user.entity.ts');
const { PermissionForGroupEntity } = require('../permission/permission-for-group.entity.ts');
const { PermissionService } = require('../permission/permission.service.ts');
const { ProblemEntity, ProblemType } = require('../problem/problem.entity.ts');
const { ProblemController } = require('../problem/problem.controller.ts');
const { ProblemPermissionType } = require('../problem/problem-access.service.ts');
const { bareProblemServices } = require("../problem/problem-test-services.cjs");
const { ProblemFileEntity, ProblemFileType } = require('../problem/problem-file.entity.ts');
const { ProblemJudgeInfoEntity } = require('../problem/problem-judge-info.entity.ts');
const { ProblemSampleEntity } = require('../problem/problem-sample.entity.ts');
const { ProblemTagMapEntity } = require('../problem/problem-tag-map.entity.ts');
const { ProblemTagEntity } = require('../problem/problem-tag.entity.ts');
const { LocalizedContentEntity } = require('../localized-content/localized-content.entity.ts');
const { DiscussionService, DiscussionPermissionType } = require('../discussion/discussion.service.ts');
const { DiscussionController } = require('../discussion/discussion.controller.ts');
const { DiscussionEntity } = require('../discussion/discussion.entity.ts');
const { DiscussionContentEntity } = require('../discussion/discussion-content.entity.ts');
const { DiscussionReplyEntity } = require('../discussion/discussion-reply.entity.ts');
const { DiscussionReactionEntity } = require('../discussion/discussion-reaction.entity.ts');
const { DiscussionReplyReactionEntity } = require('../discussion/discussion-reply-reaction.entity.ts');
const { ContestService } = require('../contest/contest.service.ts');
const { ContestAccessService } = require('../contest/contest-access.service.ts');
const { ContestProblemService } = require('../contest/contest-problem.service.ts');
const { ContestScoreService } = require('../contest/contest-score.service.ts');
const { ContestProblemEntity } = require('../contest/contest-problem.entity.ts');
const { ContestEntity } = require('../contest/contest.entity.ts');
const { SubmissionEntity } = require('../submission/submission.entity.ts');
const { FileService, MinioSignFor } = require('../file/file.service.ts');
const { FileEntity } = require('../file/file.entity.ts');

test('team creation, membership, private resources, assignments and files (real MariaDB)', {
  skip: !process.env.LLMOJ_TEAM_TEST_DB_CONFIG && "needs LLMOJ_TEAM_TEST_DB_CONFIG", timeout: 120000
}, async t => {
  const cfg = require('js-yaml').load(fs.readFileSync(process.env.LLMOJ_TEAM_TEST_DB_CONFIG, 'utf8')).services.database;
  if (!/^llmoj_(?:features|test)_/.test(cfg.database)) throw new Error('This test resets a disposable llmoj_features_* or llmoj_test_* database only.');
  const db = new DataSource({ ...cfg, entities: [path.join(__dirname, '../**/*.entity.ts')], synchronize: false, logging: false });
  const report = { cases: [] };
  try {
    await db.initialize(); await db.dropDatabase(); await db.synchronize();
    const userRepo = db.getRepository(UserEntity), ruleRepo = db.getRepository(UserPermissionRuleEntity);
    const users = [];
    for (let i = 0; i < 8; i++) users.push(await userRepo.save(userRepo.create({ username: 'team-user-' + i, email: 'team' + i + '@example.invalid', nickname: '', bio: '', avatarInfo: 'gravatar:', isAdmin: false, acceptedProblemCount: 0, submissionCount: 0, rating: 0, publicEmail: false, registrationTime: new Date() })));
    const [owner, applicant, member, moderator, outsider, invited, newcomer, banned] = users;
    const privilege = Object.create(UserPrivilegeService.prototype);
    Object.assign(privilege, { connection: db, userPrivilegeRepository: db.getRepository(UserPrivilegeEntity) });
    const objectData = new Map(), objectSizes = new Map(), signedSizes = new Map(), storageHooks = {};
    // Forms write staging/<upload UUID>; a completed file is a sealed copy with a UUID of its own
    const staged = id => 'staging/' + id;
    let linkSeconds = 60;
    const storage = {
      statObject: async (_bucket, id) => { if (!objectData.has(id) && !objectSizes.has(id)) throw new Error('The specified key does not exist.'); return { size: objectSizes.get(id) ?? objectData.get(id).length, etag: 'test-etag' }; },
      getObject: async (_bucket, id) => Readable.from(objectData.get(id)),
      fPutObject: async (_bucket, id, local) => objectData.set(id, await fsp.readFile(local)),
      putObject: async (_bucket, id, value) => { if (Buffer.isBuffer(value)) objectData.set(id, value); else { const chunks = []; for await (const chunk of value) chunks.push(chunk); objectData.set(id, Buffer.concat(chunks)); } },
      removeObject: async (_bucket, id) => { objectData.delete(id); objectSizes.delete(id); },
      removeObjects: async (_bucket, ids) => ids.forEach(id => { objectData.delete(id); objectSizes.delete(id); }),
      composeObject: async (destination, sources) => {
        await storageHooks.compose?.();
        if (sources.some(source => !objectData.has(source.Object) && !objectSizes.has(source.Object))) throw new Error('The specified key does not exist.');
        objectSizes.set(destination.Object, sources.reduce((sum, source) => sum + (objectSizes.get(source.Object) ?? objectData.get(source.Object).length), 0));
      },
      presignedGetObject: async (_bucket, id, seconds) => { assert.equal(seconds, linkSeconds); return 'https://storage.example.invalid/' + id; }
    };
    const files = Object.create(FileService.prototype);
    Object.assign(files, { fileRepository: db.getRepository(FileEntity), bucket: 'test', minioClient: storage, minioSigner: { [MinioSignFor.UserDownload]: { client: storage, replaceUrl: url => url } } });
    files.signUploadRequest = async (min, max, objectUuid = crypto.randomUUID()) => { signedSizes.set(objectUuid, [min, max]); return { uuid: objectUuid, method: 'POST', url: 'https://storage.example.invalid/upload', extraFormData: {}, fileFieldName: 'file' }; };
    const localizedRepo = db.getRepository(LocalizedContentEntity);
    const localized = {
      getMany: async items => Promise.all(items.map(({objectId,type,locale}) => localized.get(objectId,type,locale))),
      get: async (objectId, type, locale) => (await localizedRepo.findOneBy({ objectId, type, locale }))?.data,
      getOfAllLocales: async (objectId, type) => Object.fromEntries((await localizedRepo.findBy({ objectId, type })).map(row => [row.locale, row.data])),
      createOrUpdate: async (objectId, type, locale, data, manager) => manager.save(LocalizedContentEntity, { objectId, type, locale, data })
    };
    const config = { config: { preference: { security: { allowEveryoneCreateDiscussion: true, discussionDefaultPublic: true, discussionReplyDefaultPublic: true, allowNonPrivilegedUserEditPublicProblem: false } } } };
    const problems = bareProblemServices();
    Object.assign(problems, { connection: db, problemRepository: db.getRepository(ProblemEntity), problemJudgeInfoRepository: db.getRepository(ProblemJudgeInfoEntity), problemSampleRepository: db.getRepository(ProblemSampleEntity), problemFileRepository: db.getRepository(ProblemFileEntity), problemTagMapRepository: db.getRepository(ProblemTagMapEntity), userPrivilegeService: privilege, configService: config, localizedContentService: localized, permissionService: { userOrItsGroupsHavePermission: async () => false }, problemTypeFactoryService: { type: () => ({ getDefaultJudgeInfo: () => ({ timeLimit: 1000, memoryLimit: 128000 }) }) } });
    const discussions = Object.create(DiscussionService.prototype);
    Object.assign(discussions, { connection: db, discussionRepository: db.getRepository(DiscussionEntity), discussionContentRepository: db.getRepository(DiscussionContentEntity), discussionReplyRepository: db.getRepository(DiscussionReplyEntity), userPrivilegeService: privilege, problemService: problems, problemAccess: problems, problemFiles: problems, problemTags: problems, problemLocks: problems, configService: config, permissionService: { userOrItsGroupsHavePermission: async () => false } });
    const userService = {
      findUsersByExistingIds: async ids => { const found = await userRepo.find(); return ids.map(id => found.find(user => user.id === id)); },
      getUserMeta: async user => ({ id: user.id, username: user.username, nickname: user.nickname })
    };
    const committed = [];
    const audit = {
      log: async () => {},
      logInTransaction: async (manager, userId, action, details, object) => {
        assert(manager.queryRunner.isTransactionActive, 'the record belongs to the change it is about');
        committed.push({ userId, action, details, object });
      }
    };
    const contestAccess = new ContestAccessService(db, privilege);
    const teams = new TeamService(db, userService, privilege, problems, problems, discussions, files, audit, contestAccess);
    const contestProblems = new ContestProblemService(db, contestAccess, problems, problems, problems, files);
    const contests = new ContestService(db, contestAccess, new ContestScoreService(db), contestProblems, {}, files);
    const groups = Object.create(GroupService.prototype);
    Object.assign(groups, { groupRepository: db.getRepository(GroupEntity), groupMembershipRepository: db.getRepository(GroupMembershipEntity) });
    const teamRepo = db.getRepository(TeamEntity), membershipRepo = db.getRepository(TeamMemberEntity);
    let teamId, privateProblemId, assignmentId, fileId, copiedProblemId;
    // Each section goes on with what the ones before it created
    async function run(name, callback) {
      let passed = false;
      await t.test(name, async () => { await callback(); report.cases.push({ name, passed: true }); passed = true; });
      assert(passed, `Later sections need: ${name}`);
    }
    const savedSettings = async extras => { const team = await teamRepo.findOneBy({ id: teamId }); return teams.save(owner, { teamId, name: team.name, description: team.description, announcement: team.announcement, joinPolicy: team.joinPolicy, groupChangeLocked: team.groupChangeLocked, ...extras }); };
    await run('create a team and atomically hide its permission group from generic group management', async () => {
      const request={name:'Workflow Team',description:'Private description',joinPolicy:'approval',operationId:crypto.randomUUID(),expectedOwnerId:owner.id};
      const creates=await Promise.all([teams.create(owner,request),teams.create(owner,request)]);
      assert.deepEqual(creates[0],creates[1]);
      teamId=creates[0].teamId;
      assert.equal(committed.filter(entry=>entry.action==='team.create').length,1);
      await assert.rejects(teams.create(owner,{...request,name:'Another'}),e=>e.getResponse()?.error==='OPERATION_CONFLICT');
      await assert.rejects(teams.create(owner,{...request,expectedOwnerId:applicant.id}),e=>e.getResponse()?.error==='OPERATION_OWNER_CHANGED');
      const team = await teamRepo.findOneBy({ id: teamId });
      assert.equal(team.memberCount, 1);
      assert.equal(await groups.findGroupById(team.permissionGroupId), null);
      assert.equal((await groups.getUserJoinedGroups(owner))[0].length, 0);
      assert.equal((await groups.getAllGroups()).length, 0);
      assert.equal((await groups.searchGroup('team:', 'Both', 20)).length, 0);
      assert.deepEqual((await teams.get(owner, teamId)).permissions, ['settings', 'members', 'problems', 'contests', 'assignments', 'discussions', 'files']);
      await assert.rejects(teams.get(outsider, teamId), /membership required/);
      await assert.rejects(teams.get(null, teamId), /membership required/);
      await assert.rejects(teams.list(null), /Login required/);
      assert.equal((await teams.list(outsider, false)).total, 0);
      assert.equal((await teams.list(owner, false)).total, 1);
      const preview = await teams.joinPreview(outsider, teamId);
      assert.deepEqual(preview, { team: { id: teamId, name: 'Workflow Team', joinPolicy: 'approval' }, membership: null });
      await assert.rejects(teams.joinPreview(null, teamId), /Login required/);
      await assert.rejects(teams.create(applicant, { name: 'Workflow Team' }), /already exists/);
    });
    await run('apply, approve, and keep membership/count/group grants consistent under duplicate concurrent joins', async () => {
      assert.deepEqual(await teams.join(applicant, { teamId, message: 'Please approve' }), { status: 'applicant' });
      const pending = await teams.get(applicant, teamId);
      assert.deepEqual(Object.keys(pending.team).sort(), ['id', 'joinPolicy', 'name']);
      assert.deepEqual(pending.membership, { status: 'applicant', userId: applicant.id, application: 'Please approve' });
      assert.deepEqual(pending.groups, []); assert.deepEqual(pending.permissions, []);
      assert(Object.values(pending.resources).every(resources => resources.length === 0));
      const pendingList = await teams.list(applicant, false, 'Workflow');
      assert.equal(pendingList.total, 1);
      assert.deepEqual(Object.keys(pendingList.teams[0]).sort(), ['id', 'joinPolicy', 'membershipStatus', 'name']);
      assert.equal((await teams.joinPreview(applicant, teamId)).membership.application, 'Please approve');
      await assert.rejects(teams.members(applicant, teamId), /membership required/);
      await teams.join(banned, { teamId, message: 'Temporary application' });
      await teams.leave(banned, teamId);
      assert.equal((await teams.list(banned, false)).total, 0);
      await assert.rejects(teams.get(banned, teamId), /membership required/);
      await teams.manageMembers(owner, { teamId, userIds: [applicant.id], action: 'approve' });
      await savedSettings({ joinPolicy: 'open' });
      const joins = await Promise.allSettled([teams.join(member, { teamId }), teams.join(member, { teamId })]);
      assert(joins.every(result => result.status === 'fulfilled'));
      await teams.join(moderator, { teamId });
      const team = await teamRepo.findOneBy({ id: teamId });
      assert.equal(team.memberCount, 4);
      assert.equal(await db.getRepository(GroupMembershipEntity).countBy({ groupId: team.permissionGroupId }), 4);
      assert.equal(await membershipRepo.countBy({ teamId, userId: member.id }), 1);
      assert.equal((await teams.list(newcomer, false, 'Workflow')).total, 0);
      await assert.rejects(teams.get(newcomer, teamId), /membership required/);
      assert.equal((await teams.joinPreview(newcomer, teamId)).team.joinPolicy, 'open');
    });
    await run('only the owner delegates administration; blacklist, groups, notes and locked group changes are atomic', async () => {
      await teams.manageMembers(owner, { teamId, userIds: [moderator.id], action: 'permissions', permissions: ['members', 'problems'] });
      await assert.rejects(teams.manageMembers(moderator, { teamId, userIds: [member.id], action: 'permissions', permissions: ['settings'] }), /Only the owner/);
      await assert.rejects(teams.manageMembers(moderator, { teamId, userIds: [owner.id], action: 'remove' }), /owner cannot/);
      const groupId = (await teams.saveGroup(owner, { teamId, name: 'Group A' })).id;
      await teams.changeGroup(member, { teamId, groupId });
      await teams.manageMembers(owner, { teamId, userIds: [applicant.id, member.id], action: 'note', note: '=external-link' });
      await savedSettings({ groupChangeLocked: true });
      await assert.rejects(teams.changeGroup(member, { teamId, groupId: null }), /locked/);
      await teams.manageMembers(moderator, { teamId, userIds: [applicant.id], action: 'setGroup', groupId });
      await teams.manageMembers(owner, { teamId, userIds: [outsider.id], action: 'block' });
      await assert.rejects(teams.join(outsider, { teamId }), /blacklist/);
      await assert.rejects(teams.joinPreview(outsider, teamId), /blacklist/);
      await teams.manageMembers(owner, { teamId, userIds: [outsider.id], action: 'unblock' });
      await assert.rejects(teams.manageMembers(owner, { teamId, userIds: [applicant.id, 999999], action: 'remove' }), /not found/);
      assert.equal((await membershipRepo.findOneBy({ teamId, userId: applicant.id })).status, 'member');
    });
    await run('targeted and shared invitations bypass closed joins but enforce recipient, blacklist and use counts', async () => {
      await savedSettings({ joinPolicy: 'closed' });
      await assert.rejects(teams.join(invited, { teamId }), /not accepting/);
      const single = (await teams.createInvitation(owner, { teamId, userId: invited.id })).invitation;
      await assert.rejects(teams.acceptInvitation(newcomer, single.token), /another user/);
      await teams.acceptInvitation(invited, single.token);
      assert.equal((await db.getRepository(TeamInvitationEntity).findOneBy({ id: single.id })).uses, 1);
      const shared = (await teams.createInvitation(owner, { teamId, maxUses: 1 })).invitation;
      const joins = await Promise.allSettled([teams.acceptInvitation(outsider, shared.token), teams.acceptInvitation(newcomer, shared.token)]);
      assert.equal(joins.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal((await db.getRepository(TeamInvitationEntity).findOneBy({ id: shared.id })).uses, 1);
      await teams.manageMembers(owner, { teamId, userIds: [banned.id], action: 'block' });
      const blocked = (await teams.createInvitation(owner, { teamId, userId: banned.id })).invitation;
      await assert.rejects(teams.acceptInvitation(banned, blocked.token), /blacklist/);
      await teams.deactivateInvitation(owner, { teamId, id: blocked.id });
      await assert.rejects(teams.acceptInvitation(banned, blocked.token), /expired/);
    });
    await run('create and fully copy private problem statements, samples, judge metadata, tags and independent objects', async () => {
      privateProblemId = (await teams.createProblem(owner, { teamId })).problemId;
      const source = await problems.findProblemById(privateProblemId);
      const objectId = crypto.randomUUID(); objectData.set(objectId, Buffer.from('judge-input'));
      await db.getRepository(FileEntity).save({ uuid: objectId, size: 11, uploadTime: new Date() });
      await db.getRepository(ProblemFileEntity).save({ problemId: source.id, type: ProblemFileType.TestData, filename: '1.in', uuid: objectId });
      await db.getRepository(ProblemSampleEntity).update(source.id, { data: [{ inputData: '1', outputData: '2' }] });
      await db.getRepository(ProblemJudgeInfoEntity).update(source.id, { judgeInfo: { timeLimit: 2000, memoryLimit: 256000, testcases: ['1.in'] }, submittable: true });
      const tag = await db.getRepository(ProblemTagEntity).save({ locales: ['zh_CN'], color: 'red' });
      await db.getRepository(ProblemTagMapEntity).save({ problemId: source.id, problemTagId: tag.id });
      await db.getRepository(ProblemEntity).update(source.id, { privateTestData: true });
      const versions=await require("../problem/problem-test-services.cjs").trackJudgingData(db);
      try {
        copiedProblemId = (await teams.createProblem(owner, { teamId, sourceProblemId: source.id })).problemId;
      } finally { versions.onModuleDestroy(); }
      const copy = await problems.findProblemById(copiedProblemId);
      assert.equal(copy.isPublic, false); assert.equal(copy.displayId, null); assert.equal(copy.submissionCount, 0);
      assert.deepEqual((await db.getRepository(ProblemSampleEntity).findOneBy({ problemId: copy.id })).data, [{ inputData: '1', outputData: '2' }]);
      assert.deepEqual((await db.getRepository(ProblemJudgeInfoEntity).findOneBy({ problemId: copy.id })).judgeInfo, { timeLimit: 2000, memoryLimit: 256000, testcases: ['1.in'] });
      assert.equal((await db.getRepository(ProblemTagMapEntity).findOneBy({ problemId: copy.id })).problemTagId, tag.id);
      assert.deepEqual(await problems.getProblemAllLocalizedContents(copy), await problems.getProblemAllLocalizedContents(source));
      const copiedFile = await db.getRepository(ProblemFileEntity).findOneBy({ problemId: copy.id, filename: '1.in' });
      const active=await db.getRepository("problem_active_data").findOneByOrFail({problemId:copy.id});
      const pinned=await versions.findById(active.versionId);
      assert.equal(active.digest,(await versions.current(copy)).digest);
      assert.equal(pinned.testData[0].uuid,copiedFile.uuid);
      assert.notEqual(copiedFile.uuid, objectId); assert.deepEqual(objectData.get(copiedFile.uuid), objectData.get(objectId));
      assert.equal(copy.privateTestData, true);
      const originalUpload = files.uploadFile.bind(files);
      let denied = false;
      files.uploadFile = async (...args) => {
        const hash = await originalUpload(...args);
        await ruleRepo.save({ userId: owner.id, permission: P.ReadProblemData, allowed: false });
        denied = true;
        return hash;
      };
      try {
        const before = await db.getRepository(ProblemEntity).count();
        await assert.rejects(teams.createProblem(owner, { teamId, sourceProblemId: source.id }), e => e.getStatus?.() === 403);
        assert(denied);
        assert.equal(await db.getRepository(ProblemEntity).count(), before);
      } finally {
        files.uploadFile = originalUpload;
        await ruleRepo.delete({ userId: owner.id, permission: P.ReadProblemData });
      }
      const { backfillPrivateTestData } = await import('../../../../deploy/problem-authoring-schema.mjs');
      await backfillPrivateTestData(db);
      await backfillPrivateTestData(db);
      assert.equal((await problems.findProblemById(copy.id)).privateTestData, true);
      assert.equal(await problems.userHasPermission(member, copy, ProblemPermissionType.View), true);
      const downloads = Object.assign(Object.create(ProblemController.prototype), {
        problemService: problems, problemAccess: problems, problemFiles: problems, fileService: files
      });
      const download = actor => downloads.downloadProblemFiles(actor, { problemId: copy.id, type: 'TestData', filenameList: [] });
      assert.deepEqual(await download(member), { error: 'PERMISSION_DENIED' });
      // Links to a problem's files last longer than those to a team's
      linkSeconds = 20 * 60 * 60;
      try { assert.equal((await download(owner)).downloadInfo[0].filename, '1.in'); }
      finally { linkSeconds = 60; }
      assert.equal(await problems.userHasPermission(banned, copy, ProblemPermissionType.View), false);
      assert.equal(await problems.userHasPermission(member, copy, ProblemPermissionType.Modify), false);
      await assert.rejects(teams.createProblem(member, { teamId, sourceProblemId: source.id }), /permission required/);
      const outside = await db.getRepository(ProblemEntity).save({ ...source, id: undefined, ownerId: banned.id });
      const archiveAs = (user, resourceId) => teams.archiveResource(user, { teamId, kind: 'problem', resourceId, archived: true });
      for (const resourceId of [outside.id, 2147483647])
        await assert.rejects(archiveAs(member, resourceId), error => error.getStatus() === 403 && error.message === 'Team permission required');
      for (const resourceId of [outside.id, 2147483647])
        await assert.rejects(archiveAs(owner, resourceId), error => error.getStatus() === 404);
      assert.equal(await problems.userHasPermission(member, copy, ProblemPermissionType.View), true);
      assert.deepEqual(await download(member), { error: 'PERMISSION_DENIED' });
      await teams.archiveResource(owner, { teamId, kind: 'problem', resourceId: copy.id, archived: true });
      assert.equal(await problems.userHasPermission(member, copy, ProblemPermissionType.View), false);
      await teams.archiveResource(owner, { teamId, kind: 'problem', resourceId: copy.id, archived: false });
      assert.equal(await problems.userHasPermission(member, copy, ProblemPermissionType.View), true);
      assert.deepEqual(await download(member), { error: 'PERMISSION_DENIED' });
    });
    await run('team contests support private, public, explicit invite and shared invitations without exposing source problems', async () => {
      const contestId = (await teams.createContest(owner, { teamId, title: 'Team Contest', rule: 'ioi', startTime: '2026-01-01T00:00:00Z', endTime: '2099-01-01T00:00:00Z', visibility: 'private' })).contestId;
      assert.equal((await contestAccess.get(member, contestId)).manager, false);
      await assert.rejects(contestAccess.get(banned, contestId));
      await contestProblems.saveProblem(owner, contestId, { problemId: privateProblemId, position: 1, weight: 100 });
      await teams.updateContestAccess(owner, { teamId, contestId, visibility: 'public', invitedUserIds: [] });
      assert.equal((await contestAccess.get(null, contestId)).manager, false);
      const cp = await db.getRepository(ContestProblemEntity).findOneBy({ contestId, problemId: privateProblemId });
      assert.equal((await contestProblems.problem(null, contestId, cp.id, 'zh_CN')).title, '新建团队题目');
      assert.equal(await problems.userHasPermission(null, await problems.findProblemById(privateProblemId), ProblemPermissionType.View), false);
      const code = (await teams.updateContestAccess(owner, { teamId, contestId, visibility: 'invite', invitedUserIds: [] })).inviteCode;
      await assert.rejects(contestAccess.get(banned, contestId));
      const stranger = await membershipRepo.findOneBy({ teamId, userId: outsider.id }) ? newcomer : outsider;
      await teams.acceptContestInvitation(stranger, code);
      assert.equal((await contestAccess.get(stranger, contestId)).manager, false);
      await assert.rejects(teams.acceptContestInvitation(banned, code));
      // Review N08: a summary stays its writer's, but the contest's current title only while they may open it
      await contests.summary(stranger, contestId, { content: 'My notes', problems: [{ contestProblemId: cp.id, content: 'Idea', minutes: 12 }] });
      assert.equal((await contests.summaries(stranger)).summaries[0].title, 'Team Contest');
      await teams.updateContestAccess(owner, { teamId, contestId, visibility: 'private', invitedUserIds: [] });
      await db.getRepository(ContestEntity).update(contestId, { title: 'Renamed while private' });
      const hidden = (await contests.summaries(stranger)).summaries[0];
      assert.equal(hidden.title, null); assert.equal(hidden.unavailable, true);
      assert.equal(hidden.content, 'My notes'); assert.equal(hidden.problems[0].content, 'Idea');
      assert(!JSON.stringify(hidden).includes('Renamed'), 'nothing of the contest as it is now');
      await assert.rejects(contests.summary(stranger, contestId));
      await teams.updateContestAccess(owner, { teamId, contestId, visibility: 'invite', invitedUserIds: [stranger.id] });
      const restored = (await contests.summaries(stranger)).summaries[0];
      assert.equal(restored.title, 'Renamed while private'); assert.equal(restored.unavailable, undefined);
      await assert.rejects(contests.delete(owner, contestId), /Archive team contests/);
    });
    await run('team copy preserves removed and active generated hashes through validation and repair', async () => {
      const {seedValidation,checkTransferredValidation} = require('../ai/ai-transfer-validation.fixture.cjs');
      const {AiGeneratedFileEntity} = require('../ai/ai-generated-file.entity.ts');
      const source = await teams.createProblem(owner, {teamId});
      const expected = await seedValidation(db,source.problemId,objectData);
      const copy = await teams.createProblem(owner, {teamId,sourceProblemId:source.problemId});
      const history = await db.getRepository(AiGeneratedFileEntity).findBy(copy);
      assert.deepEqual(history.map(row=>row.sha256).sort(),expected.sort());
      await checkTransferredValidation(db,copy.problemId,objectData);
    });
    await run('copy and source editing keep one lock order and safely retry serialization conflicts', async () => {
      const transaction = db.transaction.bind(db);
      let editorReady, copyAttempt;
      const ready = new Promise(resolve => { editorReady = resolve; });
      const attempted = new Promise(resolve => { copyAttempt = resolve; });
      db.transaction = async (isolation, callback) => transaction(isolation, async manager => {
        const find = manager.findOne.bind(manager);
        manager.findOne = (entity, options) => {
          if (entity === ProblemEntity && options?.where?.id === privateProblemId && options?.lock?.mode === 'pessimistic_read') copyAttempt();
          return find(entity, options);
        };
        return callback(manager);
      });
      try {
        const editing = transaction('READ COMMITTED', async manager => {
          await manager.findOne(ProblemEntity, { where: { id: privateProblemId }, lock: { mode: 'pessimistic_write' } });
          editorReady();
          await attempted;
          assert.equal(await teamResourceAccess(manager, owner, 'problem', privateProblemId, 'problems'), true);
          await manager.update(ProblemEntity, privateProblemId, { difficulty: 3000 });
        });
        await ready;
        const copying = teams.createProblem(owner, { teamId, sourceProblemId: privateProblemId });
        const result = await Promise.allSettled([editing, copying]);
        assert.equal(result[0].status, 'fulfilled', 'Source editor must complete without the former copy/team lock cycle.');
        let copied;
        if (result[1].status === 'rejected') {
          assert.equal(result[1].reason.getStatus?.(), 409, 'A serialization conflict must be safely retryable.');
          copied = await teams.createProblem(owner, { teamId, sourceProblemId: privateProblemId });
        } else copied = result[1].value;
        const copy = await problems.findProblemById(copied.problemId);
        assert.equal(copy.difficulty, 3000);
      } finally { db.transaction = transaction; }
    });
    await run('team discussions share existing discussion/reply infrastructure and obey site posting bans', async () => {
      const discussionId = (await teams.createDiscussion(member, { teamId, title: 'Private topic', content: 'Body', problemId: privateProblemId })).discussionId;
      const discussion = await discussions.findDiscussionById(discussionId);
      assert.equal(discussion.isPublic, false);
      assert.equal(await discussions.userHasPermission(member, discussion, DiscussionPermissionType.View), true);
      assert.equal(await discussions.userHasPermission(banned, discussion, DiscussionPermissionType.View), false);
      const reply = await discussions.addReply(member, discussion, 'Reply');
      await discussions.updateReplyContent(reply, 'Updated', member);
      assert.equal((await discussions.findDiscussionReplyById(reply.id)).content, 'Updated');
      await ruleRepo.save({ userId: member.id, permission: P.CreateDiscussion, allowed: false });
      await assert.rejects(teams.createDiscussion(member, { teamId, title: 'Denied', content: '' }), /disabled/);
      await ruleRepo.delete({ userId: member.id, permission: P.CreateDiscussion });
      await teams.archiveResource(owner, { teamId, kind: 'discussion', resourceId: discussionId, archived: true });
      await assert.rejects(discussions.addReply(member, discussion, 'Must not commit'));
      await assert.rejects(discussions.updateReplyContent(reply, 'Must not commit', member));
      await teams.archiveResource(owner, { teamId, kind: 'discussion', resourceId: discussionId, archived: false });
    });
    await run('ordered homework, targeted groups, deadline scoring, Fake zero and formula-safe CSV', async () => {
      const memberGroup = (await membershipRepo.findOneBy({ teamId, userId: member.id })).groupId;
      assignmentId = (await teams.saveAssignment(owner, { teamId, title: 'Homework', description: 'Ordered problems', items: [{ problemId: copiedProblemId, section: 'First', note: '' }, { problemId: privateProblemId, section: 'Second', note: 'Practice' }], assignedUserIds: [], assignedGroupIds: [memberGroup], deadline: '2026-10-01T00:00:00Z' })).id;
      const submit = async (problemId, status, score, time, contestId = null) => db.getRepository(SubmissionEntity).save({ problemId, submitterId: member.id, contestId, isPublic: false, status, score, submitTime: new Date(time) });
      await submit(copiedProblemId, 'PartiallyCorrect', 60, '2026-09-01T00:00:00Z');
      await submit(copiedProblemId, 'Accepted', 100, '2026-10-02T00:00:00Z');
      await submit(privateProblemId, 'Fake', 0, '2026-09-01T00:00:00Z');
      await submit(privateProblemId, 'Accepted', 100, '2026-09-01T00:00:00Z', 999);
      const own = await teams.assignment(member, { teamId, id: assignmentId });
      assert.deepEqual(own.assignment.items.map(item => item.problemId), [copiedProblemId, privateProblemId]);
      assert.equal(own.rows.length, 1); assert.equal(own.rows[0].total, 60); assert.equal(own.rows[0].problems[privateProblemId].score, 0);
      await assert.rejects(teams.assignment(invited, { teamId, id: assignmentId }), /not assigned/);
      const csv = (await teams.exportAssignment(owner, { teamId, id: assignmentId })).csv;
      assert(csv.startsWith('\ufeff')); assert(csv.includes("'=external-link"));
      assert.equal(teamCsvCell(' \t=1+1'), '"\' \t=1+1"');
    });
    await run('site-wide denials hold in team assignments, their export and the team overview (review N07)', async () => {
      const deny = permission => ruleRepo.save({ userId: member.id, permission, allowed: false });
      const allow = permission => ruleRepo.delete({ userId: member.id, permission });
      const before = await teams.assignment(member, { teamId, id: assignmentId });
      assert.equal(before.resultsVisible, true); assert.equal(before.rows[0].total, 60);
      // Without the right to view submissions: the assignment, but no results
      await deny(P.ViewSubmission);
      const hidden = await teams.assignment(member, { teamId, id: assignmentId });
      assert.equal(hidden.resultsVisible, false); assert.equal(hidden.rows[0].total, null); assert.deepEqual(hidden.rows[0].problems, {});
      assert.deepEqual(hidden.details.map(item => !!item.unavailable), [false, false], 'the problems themselves stay');
      const overviewWithoutResults = await teams.get(member, teamId);
      assert(overviewWithoutResults.resources.problems.every(problem => problem.title), 'problem titles need only the right to view problems');
      await allow(P.ViewSubmission);
      // Without the right to view problems: the assignment's problems are unavailable, without titles or results
      await deny(P.ViewProblem);
      const noProblems = await teams.assignment(member, { teamId, id: assignmentId });
      assert.deepEqual(noProblems.details.map(item => [!!item.unavailable, item.title]), [[true, undefined], [true, undefined]]);
      assert.equal(noProblems.rows[0].total, 0); assert.deepEqual(noProblems.rows[0].problems, {});
      assert.deepEqual(noProblems.details.map(item => item.note), ['', 'Practice'], "the assignment's own notes stay");
      const noProblemTitles = await teams.get(member, teamId);
      assert(noProblemTitles.resources.problems.length > 0);
      for (const problem of noProblemTitles.resources.problems) { assert.equal(problem.title, undefined); assert.equal(problem.unavailable, true); }
      await allow(P.ViewProblem);
      // Contests and discussions follow their own rights
      await deny(P.ViewContest); await deny(P.ViewDiscussion);
      const overview = await teams.get(member, teamId);
      assert(overview.resources.contests.length > 0 && overview.resources.discussions.length > 0);
      for (const kind of ['contests', 'discussions']) for (const resource of overview.resources[kind]) { assert.equal(resource.title, undefined, kind); assert.equal(resource.unavailable, true, kind); }
      assert(overview.resources.problems.every(problem => problem.title && !problem.unavailable));
      await allow(P.ViewContest); await allow(P.ViewDiscussion);
      const restored = await teams.get(member, teamId);
      for (const kind of ['problems', 'contests', 'discussions']) assert(restored.resources[kind].every(resource => resource.title && !resource.unavailable), kind);
      // The manager's export leaves blank what the manager may not see
      await ruleRepo.save({ userId: owner.id, permission: P.ViewSubmission, allowed: false });
      const csv = (await teams.exportAssignment(owner, { teamId, id: assignmentId })).csv;
      await ruleRepo.delete({ userId: owner.id, permission: P.ViewSubmission });
      const memberRow = csv.split('\r\n').find(line => line.startsWith(`${member.id},`));
      assert(memberRow.endsWith(',"","",""'), memberRow);
      assert((await teams.exportAssignment(owner, { teamId, id: assignmentId })).csv.split('\r\n').find(line => line.startsWith(`${member.id},`)).includes(',60,'));
    });
    await run('member uploads and downloads, private links, quota checks and recoverable file archives', async () => {
      const prepared = await teams.prepareFileUpload(member, { teamId, size: 4 });
      objectData.set(staged(prepared.signedUploadRequest.uuid), Buffer.from('data'));
      fileId = (await teams.uploadFile(member, { teamId, name: 'notes.txt', uploadInfo: { uuid: prepared.signedUploadRequest.uuid, size: 4 } })).fileId;
      assert.equal((await teamRepo.findOneBy({ id: teamId })).quotaUsed, '4');
      const sealedUuid = (await db.getRepository(TeamFileEntity).findOneBy({ id: fileId })).uuid;
      assert.notEqual(sealedUuid, prepared.signedUploadRequest.uuid);
      assert.equal((await db.getRepository(FileEntity).findOneBy({ uuid: sealedUuid })).uploadUuid, prepared.signedUploadRequest.uuid);
      assert.equal(objectData.has(staged(prepared.signedUploadRequest.uuid)), false, 'staging is cleaned up');
      const link = (await teams.downloadFile(member, { teamId, id: fileId })).url;
      assert(link.includes(sealedUuid) && !link.includes(prepared.signedUploadRequest.uuid));
      await assert.rejects(teams.downloadFile(banned, { teamId, id: fileId }), /membership required/);
      const large = await teams.prepareFileUpload(member, { teamId, size: 64 * 1024 * 1024 + 1 });
      assert.equal(large.uploadSession.partCount, 3);
      await teams.cancelFileUpload(member, { teamId, uuid: large.uploadSession.uuid });
      await teamRepo.update(teamId, { quotaLimit: 4 });
      await assert.rejects(teams.prepareFileUpload(member, { teamId, size: 1 }), /TEAM_QUOTA_EXCEEDED/);
      await teams.archiveFile(owner, { teamId, id: fileId, archived: true });
      assert.equal((await teamRepo.findOneBy({ id: teamId })).quotaUsed, '4');
      await assert.rejects(teams.downloadFile(member, { teamId, id: fileId }));
      await teams.archiveFile(owner, { teamId, id: fileId, archived: false });
      assert.equal((await db.getRepository(TeamFileEntity).findOneBy({ id: fileId })).archived, false);
    });
    let fileTeamId;
    await run('team total quota is 10 GiB and reservations serialize concurrent capacity claims', async () => {
      fileTeamId = (await teams.create(owner, { name: 'Large File Team', joinPolicy: 'open' })).teamId;
      await teams.join(member, { teamId: fileTeamId });
      assert.equal(Number((await teamRepo.findOneBy({ id: fileTeamId })).quotaLimit), TEAM_FILE_QUOTA);
      const reservations = await Promise.allSettled([0, 1].map(() => teams.prepareFileUpload(owner, { teamId: fileTeamId, size: 6 * 1024 ** 3 })));
      assert.equal(reservations.filter(r => r.status === 'fulfilled').length, 1);
      assert.match(reservations.find(r => r.status === 'rejected').reason.message, /TEAM_QUOTA_EXCEEDED/);
      await teams.cancelFileUpload(owner, { teamId: fileTeamId, uuid: reservations.find(r => r.status === 'fulfilled').value.uploadSession.uuid });
      const exact = await teams.prepareFileUpload(owner, { teamId: fileTeamId, size: TEAM_FILE_QUOTA });
      assert.equal(exact.uploadSession.partCount, 320);
      await assert.rejects(teams.prepareFileUpload(member, { teamId: fileTeamId, size: 1 }), /TEAM_QUOTA_EXCEEDED/);
      await teams.cancelFileUpload(owner, { teamId: fileTeamId, uuid: exact.uploadSession.uuid });
    });
    await run('chunk policies and completion bind UUIDs to their team, user, size and active membership', async () => {
      const size = TEAM_FILE_PART_SIZE + 7;
      const prepared = await teams.prepareFileUpload(owner, { teamId: fileTeamId, size });
      const objectUuid = prepared.uploadSession.uuid;
      const first = await teams.prepareFileUploadPart(owner, { teamId: fileTeamId, uuid: objectUuid, part: 1 });
      const last = await teams.prepareFileUploadPart(owner, { teamId: fileTeamId, uuid: objectUuid, part: 2 });
      assert.deepEqual(signedSizes.get(first.signedUploadRequest.uuid), [TEAM_FILE_PART_SIZE, TEAM_FILE_PART_SIZE]);
      assert.deepEqual(signedSizes.get(last.signedUploadRequest.uuid), [7, 7]);
      await assert.rejects(teams.prepareFileUploadPart(member, { teamId: fileTeamId, uuid: objectUuid, part: 1 }), /FILE_UPLOAD_EXPIRED/);
      await teams.cancelFileUpload(member, { teamId: fileTeamId, uuid: objectUuid });
      assert(await db.getRepository(TeamFileUploadEntity).findOneBy({ uuid: objectUuid }));
      await assert.rejects(teams.prepareFileUploadPart(owner, { teamId, uuid: objectUuid, part: 1 }), /FILE_UPLOAD_EXPIRED/);
      await assert.rejects(teams.uploadFile(owner, { teamId: fileTeamId, name: 'wrong-size', uploadInfo: { uuid: objectUuid, size: size + 1 } }), /FILE_SIZE_MISMATCH/);
      objectSizes.set(staged(first.signedUploadRequest.uuid), TEAM_FILE_PART_SIZE);
      objectSizes.set(staged(last.signedUploadRequest.uuid), 8);
      await assert.rejects(teams.uploadFile(owner, { teamId: fileTeamId, name: 'wrong-bytes', uploadInfo: { uuid: objectUuid, size } }), /FILE_SIZE_MISMATCH/);
      assert.equal(Number((await teamRepo.findOneBy({ id: fileTeamId })).quotaUsed), 0);
      await teams.cancelFileUpload(owner, { teamId: fileTeamId, uuid: objectUuid });
      assert.equal(objectSizes.has(staged(first.signedUploadRequest.uuid)), false);
      const own = await teams.prepareFileUpload(member, { teamId: fileTeamId, size });
      await teams.manageMembers(owner, { teamId: fileTeamId, userIds: [member.id], action: 'remove' });
      await assert.rejects(teams.prepareFileUploadPart(member, { teamId: fileTeamId, uuid: own.uploadSession.uuid, part: 1 }), /membership required/);
      await assert.rejects(teams.uploadFile(member, { teamId: fileTeamId, name: 'revoked', uploadInfo: { uuid: own.uploadSession.uuid, size } }), /membership required/);
      await teams.join(member, { teamId: fileTeamId });
      await teams.cancelFileUpload(member, { teamId: fileTeamId, uuid: own.uploadSession.uuid });
    });
    await run('expired reservations release capacity and cannot complete or expose registered objects', async () => {
      const prepared = await teams.prepareFileUpload(owner, { teamId: fileTeamId, size: TEAM_FILE_QUOTA });
      const reservation = await db.getRepository(TeamFileUploadEntity).findOneBy({ uuid: prepared.uploadSession.uuid });
      objectSizes.set(staged(reservation.parts[0]), TEAM_FILE_PART_SIZE);
      await db.getRepository(TeamFileUploadEntity).update(reservation.uuid, { expiresAt: new Date(Date.now() - 1000) });
      await assert.rejects(teams.uploadFile(owner, { teamId: fileTeamId, name: 'expired', uploadInfo: { uuid: reservation.uuid, size: reservation.size } }), /FILE_UPLOAD_EXPIRED/);
      const next = await teams.prepareFileUpload(member, { teamId: fileTeamId, size: 1 });
      assert.equal(await db.getRepository(TeamFileUploadEntity).findOneBy({ uuid: reservation.uuid }), null);
      assert.equal(objectSizes.has(staged(reservation.parts[0])), false);
      await teams.cancelFileUpload(member, { teamId: fileTeamId, uuid: next.uploadSession.uuid });
      const protectedFile = await db.getRepository(FileEntity).findOneBy({ uuid: (await db.getRepository(TeamFileEntity).findOneBy({ id: fileId })).uuid });
      await assert.rejects(teams.uploadFile(owner, { teamId: fileTeamId, name: 'forged', uploadInfo: { uuid: protectedFile.uuid, size: protectedFile.size } }), /FILE_UPLOAD_EXPIRED/);
      assert(await db.getRepository(FileEntity).findOneBy({ uuid: protectedFile.uuid }));
    });
    await run('a file larger than 5 GiB persists as numeric bigint without buffering its bytes', async () => {
      const size = 6 * 1024 ** 3 + 1;
      const prepared = await teams.prepareFileUpload(member, { teamId: fileTeamId, size });
      const reservation = await db.getRepository(TeamFileUploadEntity).findOneBy({ uuid: prepared.uploadSession.uuid });
      reservation.parts.forEach((part, index) => objectSizes.set(staged(part), Math.min(TEAM_FILE_PART_SIZE, size - index * TEAM_FILE_PART_SIZE)));
      const completed = await teams.uploadFile(member, { teamId: fileTeamId, name: 'large-data.bin', uploadInfo: { uuid: reservation.uuid, size } });
      assert.equal((await db.getRepository(TeamFileEntity).findOneBy({ id: completed.fileId })).size, size);
      const sealed = await db.getRepository(FileEntity).findOneBy({ uploadUuid: reservation.uuid });
      assert.equal(sealed.size, size);
      assert.equal(objectSizes.get(sealed.uuid), size);
      assert.equal(Number((await teamRepo.findOneBy({ id: fileTeamId })).quotaUsed), size);
      assert.equal(reservation.parts.some(part => objectSizes.has(staged(part))), false);
      assert.equal(await db.getRepository(TeamFileUploadEntity).findOneBy({ uuid: reservation.uuid }), null);
      await assert.rejects(teams.uploadFile(member, { teamId: fileTeamId, name: 'duplicate', uploadInfo: { uuid: reservation.uuid, size } }), /FILE_UPLOAD_EXPIRED/);
      assert.equal(Number((await teamRepo.findOneBy({ id: fileTeamId })).quotaUsed), size);
      assert((await teams.downloadFile(member, { teamId: fileTeamId, id: completed.fileId })).url.includes(sealed.uuid));
      await teams.archiveFile(owner, { teamId: fileTeamId, id: completed.fileId, archived: true });
      assert.equal(Number((await teamRepo.findOneBy({ id: fileTeamId })).quotaUsed), size);
    });
    await run('an upload is sealed without the team lock; changes meanwhile are checked before it becomes a file', async () => {
      const sealedCopies = () => [...objectSizes.keys(), ...objectData.keys()].filter(name => !name.startsWith('staging/') && !name.startsWith('temporary/'));
      const before = new Set(sealedCopies());
      const quota = async () => Number((await teamRepo.findOneBy({ id: fileTeamId })).quotaUsed);
      const used = await quota();
      const stage = async () => {
        const prepared = await teams.prepareFileUpload(member, { teamId: fileTeamId, size: 9 });
        objectData.set(staged(prepared.signedUploadRequest.uuid), Buffer.from('nine byte'));
        return prepared.signedUploadRequest.uuid;
      };
      // The object store takes 3 seconds; meanwhile another member changes the team, which takes its lock
      let upload = await stage();
      let release;
      storageHooks.compose = () => new Promise(resolve => { release = resolve; });
      const completing = teams.uploadFile(member, { teamId: fileTeamId, name: 'slow.bin', uploadInfo: { uuid: upload, size: 9 } });
      while (!release) await new Promise(resolve => setTimeout(resolve, 20));
      const started = Date.now();
      const other = await teams.prepareFileUpload(owner, { teamId: fileTeamId, size: 1 });
      const waited = Date.now() - started;
      assert(waited < 2000, `the team was locked for ${waited} ms while the upload was sealed`);
      await teams.cancelFileUpload(owner, { teamId: fileTeamId, uuid: other.uploadSession.uuid });
      setTimeout(release, 3000);
      const slow = await completing;
      assert(slow.fileId);
      assert.equal(await quota(), used + 9);
      // A member removed while the file is sealed gets no file; the copy is deleted
      upload = await stage();
      storageHooks.compose = async () => teams.manageMembers(owner, { teamId: fileTeamId, userIds: [member.id], action: 'remove' });
      await assert.rejects(teams.uploadFile(member, { teamId: fileTeamId, name: 'revoked.bin', uploadInfo: { uuid: upload, size: 9 } }), /membership required/);
      storageHooks.compose = undefined;
      await teams.join(member, { teamId: fileTeamId });
      assert.equal(await db.getRepository(FileEntity).countBy({ uploadUuid: upload }), 0);
      // Its reservation stays until cancelled or expired
      await teams.cancelFileUpload(member, { teamId: fileTeamId, uuid: upload });
      assert.equal(await db.getRepository(TeamFileEntity).countBy({ teamId: fileTeamId, name: 'revoked.bin' }), 0);
      // An upload cancelled while it's sealed doesn't become a file either
      upload = await stage();
      storageHooks.compose = async () => teams.cancelFileUpload(member, { teamId: fileTeamId, uuid: upload });
      await assert.rejects(teams.uploadFile(member, { teamId: fileTeamId, name: 'cancelled.bin', uploadInfo: { uuid: upload, size: 9 } }), /FILE_UPLOAD_EXPIRED|FILE_NOT_UPLOADED/);
      storageHooks.compose = undefined;
      assert.equal(await db.getRepository(FileEntity).countBy({ uploadUuid: upload }), 0);
      // Two simultaneous completions of one upload make one file
      upload = await stage();
      const twice = await Promise.allSettled([1, 2].map(() => teams.uploadFile(member, { teamId: fileTeamId, name: 'twice.bin', uploadInfo: { uuid: upload, size: 9 } })));
      assert.equal(twice.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(await db.getRepository(FileEntity).countBy({ uploadUuid: upload }), 1);
      assert.equal(await quota(), used + 18);
      // Only the two files' copies remain: the refused ones were deleted
      const kept = (await db.getRepository(TeamFileEntity).findBy({ teamId: fileTeamId })).filter(file => ['slow.bin', 'twice.bin'].includes(file.name));
      assert.deepEqual(sealedCopies().filter(name => !before.has(name)).sort(), kept.map(file => file.uuid).sort());
    });
    await run('concurrent completions consume their reservations exactly once and finish at the total quota', async () => {
      const used = Number((await teamRepo.findOneBy({ id: fileTeamId })).quotaUsed);
      const sizes = [2 * 1024 ** 3, TEAM_FILE_QUOTA - used - 2 * 1024 ** 3];
      const prepared = await Promise.all(sizes.map(size => teams.prepareFileUpload(member, { teamId: fileTeamId, size })));
      const pending = await Promise.all(prepared.map(result => db.getRepository(TeamFileUploadEntity).findOneBy({ uuid: result.uploadSession.uuid })));
      pending.forEach(upload => upload.parts.forEach((part, index) => objectSizes.set(staged(part), Math.min(TEAM_FILE_PART_SIZE, upload.size - index * TEAM_FILE_PART_SIZE))));
      const completed = await Promise.all(pending.map((upload, index) => teams.uploadFile(member, { teamId: fileTeamId, name: 'parallel-' + index + '.bin', uploadInfo: { uuid: upload.uuid, size: upload.size } })));
      assert.equal(completed.length, 2);
      assert.equal(Number((await teamRepo.findOneBy({ id: fileTeamId })).quotaUsed), TEAM_FILE_QUOTA);
      assert.equal(await db.getRepository(TeamFileUploadEntity).countBy({ teamId: fileTeamId }), 0);
      await assert.rejects(teams.prepareFileUpload(owner, { teamId: fileTeamId, size: 1 }), /TEAM_QUOTA_EXCEEDED/);
    });
    await run('ViewSite revocation blocks all team entry points and transferring ownership removes old-owner shortcuts', async () => {
      const pending = await teams.prepareFileUpload(member, { teamId: fileTeamId, size: 0 });
      await ruleRepo.save({ userId: member.id, permission: P.ViewSite, allowed: false });
      for (const action of [() => teams.get(member, teamId), () => teams.list(member, true), () => teams.create(member, { name: 'Forbidden' }), () => teams.join(member, { teamId }), () => teams.prepareFileUpload(member, { teamId, size: 0 })]) await assert.rejects(action());
      for (const action of [() => teams.prepareFileUploadPart(member, { teamId: fileTeamId, uuid: pending.uploadSession.uuid, part: 1 }),
        () => teams.uploadFile(member, { teamId: fileTeamId, name: 'banned', uploadInfo: { uuid: pending.uploadSession.uuid, size: 0 } }),
        () => teams.cancelFileUpload(member, { teamId: fileTeamId, uuid: pending.uploadSession.uuid })]) await assert.rejects(action());
      await ruleRepo.delete({ userId: member.id, permission: P.ViewSite });
      await teams.cancelFileUpload(member, { teamId: fileTeamId, uuid: pending.uploadSession.uuid });
      await teams.transfer(owner, { teamId, userId: applicant.id });
      await assert.rejects(teams.manageMembers(owner, { teamId, userIds: [member.id], action: 'permissions', permissions: ['settings'] }));
      await teams.leave(owner, teamId);
      assert.equal(await teamResourceAccess(db, owner, 'problem', privateProblemId), false);
      await assert.rejects(teams.downloadFile(owner, { teamId, id: fileId }));
      await teams.save(applicant, { teamId, name: 'Workflow Team', description: '', announcement: '', joinPolicy: 'closed', groupChangeLocked: true, archived: true });
      await assert.rejects(teams.list(null), /Login required/);
      await assert.rejects(teams.get(member, teamId));
      await teams.save(applicant, { teamId, name: 'Workflow Team', description: '', announcement: '', joinPolicy: 'closed', groupChangeLocked: true, archived: false });
      assert.equal((await teams.get(member, teamId)).team.archived, false);
    });
    await run('hidden-by-default team replies follow the viewer through posting, paging, moderation and archival', async () => {
      const { teamId: reviewTeamId } = await teams.create(owner, { name: 'Reply review', joinPolicy: 'open' });
      for (const user of [member, applicant, moderator]) await teams.join(user, { teamId: reviewTeamId });
      await teams.manageMembers(owner, { teamId: reviewTeamId, action: 'permissions', userIds: [moderator.id], permissions: ['discussions'] });
      const { discussionId } = await teams.createDiscussion(member, { teamId: reviewTeamId, title: 'Review fixture', content: 'Topic' });
      const discussion = await discussions.findDiscussionById(discussionId);
      await userRepo.update(newcomer.id, { isAdmin: true });
      const admin = await userRepo.findOneBy({ id: newcomer.id });
      config.config.preference.security.discussionReplyDefaultPublic = false;
      discussions.discussionReactionRepository = db.getRepository(DiscussionReactionEntity);
      discussions.discussionReplyReactionRepository = db.getRepository(DiscussionReplyReactionEntity);
      const controller = Object.assign(Object.create(DiscussionController.prototype), {
        discussionService: discussions, userPrivilegeService: privilege, auditService: audit,
        userService: { ...userService, findUserById: id => userRepo.findOneBy({ id }) },
        configService: { config: { queryLimit: { discussionReplies: 10 }, preference: { misc: { discussionReactionEmojis: ['👍'] } } } }
      });
      const { reply } = await controller.createDiscussionReply(member, { discussionId, content: 'Pending reply' });
      assert.equal(reply.isPublic, false);
      assert(!reply.permissions.includes('ManagePublicness'));
      const setPublic = (user, isPublic) => controller.setDiscussionReplyPublic(user, { discussionReplyId: reply.id, isPublic });
      const react = (user, reaction, type = 'DiscussionReply') =>
        controller.toggleReaction(user, { type, id: type === 'DiscussionReply' ? reply.id : discussionId, emoji: '👍', reaction });
      const denied = { error: 'PERMISSION_DENIED' };
      const page = (user, request) => controller.getDiscussionAndReplies(user, { discussionId, locale: 'en_US', ...request });
      const headTail = { queryRepliesType: 'HeadTail', headTakeCount: 1, tailTakeCount: 1, getDiscussion: true };
      async function checkReply(user, visible, mayModerate) {
        const head = await page(user, headTail);
        const range = await page(user, { queryRepliesType: 'IdRange', beforeId: reply.id + 1, afterId: reply.id - 1, idRangeTakeCount: 1 });
        assert.equal(head.repliesTotalCount, visible ? 1 : 0);
        assert.equal(range.repliesCountInRange, visible ? 1 : 0);
        assert.deepEqual([...head.repliesHead, ...head.repliesTail], range.repliesInRange);
        assert.deepEqual(range.repliesInRange.map(row => row.id), visible ? [reply.id] : []);
        if (visible) assert.equal(range.repliesInRange[0].permissions.includes('ManagePublicness'), mayModerate);
        assert.equal(head.discussion.meta.replyCount, 1);
        assert.equal(head.discussion.meta.isPublic, false);
        assert(!head.discussion.permissions.includes('ManagePublicness'));
        const stored = await discussions.findDiscussionReplyById(reply.id);
        assert.equal(await discussions.userHasViewDiscussionReplyPermission(user, stored, discussion), visible);
      }
      await checkReply(member, true, false);       // author
      await checkReply(applicant, false, false);   // ordinary peer
      await checkReply(moderator, true, true);
      await checkReply(owner, true, true);
      await checkReply(admin, true, true);
      for (const reaction of [true, false]) {
        assert.deepEqual(await react(moderator, reaction), denied);
        assert.deepEqual(await react(member, reaction), {});
      }
      for (const user of [member, applicant, outsider]) assert.deepEqual(await setPublic(user, true), denied);
      assert.deepEqual(await page(outsider, headTail), denied);
      for (const permission of [P.ManageDiscussion, P.ManageDiscussionReplies]) {
        await ruleRepo.save({ userId: moderator.id, permission, allowed: false });
        await checkReply(moderator, false, false);
        assert.deepEqual(await setPublic(moderator, true), denied);
        await ruleRepo.delete({ userId: moderator.id, permission });
      }
      await ruleRepo.save({ userId: moderator.id, permission: P.ViewTeam, allowed: false });
      assert.deepEqual(await page(moderator, headTail), denied);
      assert.deepEqual(await setPublic(moderator, true), denied);
      await ruleRepo.delete({ userId: moderator.id, permission: P.ViewTeam });

      const grants = db.getRepository(UserPrivilegeEntity);
      await grants.save({ userId: outsider.id, privilegeType: P.ManageDiscussion });
      assert.deepEqual(await page(outsider, headTail), denied);
      assert.deepEqual(await setPublic(outsider, true), denied);
      await grants.save({ userId: applicant.id, privilegeType: P.ManageDiscussion });
      await checkReply(applicant, true, true);
      await grants.delete({ userId: applicant.id, privilegeType: P.ManageDiscussion });
      await grants.save({ userId: outsider.id, privilegeType: P.ManageTeams });
      await checkReply(outsider, true, true);
      await grants.delete({ userId: outsider.id });

      assert.deepEqual(await setPublic(moderator, true), {});
      await checkReply(applicant, true, false);
      for (const reaction of [true, false]) assert.deepEqual(await react(applicant, reaction), {});
      assert.deepEqual(await page(outsider, headTail), denied);
      assert.deepEqual(await setPublic(owner, false), {});
      await checkReply(applicant, false, false);
      assert.deepEqual(await setPublic(admin, true), {});
      assert.deepEqual(await setPublic(admin, false), {});
      assert.deepEqual(await controller.setDiscussionPublic(admin, { discussionId, isPublic: true }), denied);
      const team = await teamRepo.findOneBy({ id: reviewTeamId });
      assert.equal(await groups.findGroupById(team.permissionGroupId), null);

      // Commit the archive between approval's ordinary resource lookup and its subsequent locked reread.
      const resourceLocated = Promise.withResolvers();
      let pending;
      try {
        discussions.connection = { transaction: (level, write) => db.transaction(level, manager => {
          const resources = manager.getRepository(TeamResourceEntity);
          const findOne = resources.findOne.bind(resources);
          resources.findOne = async options => {
            const resource = await findOne(options);
            if (!options.lock) resourceLocated.resolve(resource);
            return resource;
          };
          return write(manager);
        }) };
        await db.transaction(async manager => {
          await manager.findOne(TeamEntity, { where: { id: reviewTeamId }, lock: { mode: 'pessimistic_write' } });
          await manager.update(TeamResourceEntity, { teamId: reviewTeamId, kind: 'discussion', resourceId: discussionId }, { archived: true });
          pending = setPublic(moderator, true);
          const located = await Promise.race([resourceLocated.promise, pending]);
          assert.equal(located?.resourceId, discussionId, 'approval must locate this resource before the archive commits');
          assert.equal(located.archived, false, 'the uncommitted archive must still be invisible to the locator');
        });
        assert.deepEqual(await pending, denied);
        assert.equal((await discussions.findDiscussionReplyById(reply.id)).isPublic, false);
      } finally {
        discussions.connection = db;
        if (pending) await Promise.allSettled([pending]);
        await teams.archiveResource(owner, { teamId: reviewTeamId, kind: 'discussion', resourceId: discussionId, archived: false });
      }

      for (const archived of [
        value => teams.archiveResource(owner, { teamId: reviewTeamId, kind: 'discussion', resourceId: discussionId, archived: value }),
        value => teams.save(owner, { teamId: reviewTeamId, name: team.name, joinPolicy: team.joinPolicy, archived: value })
      ]) {
        await archived(true);
        for (const reviewer of [moderator, owner, admin]) {
          await checkReply(reviewer, true, false);
          assert.deepEqual(await setPublic(reviewer, true), denied);
        }
        for (const reaction of [true, false]) {
          assert.deepEqual(await react(moderator, reaction), denied);
          assert.deepEqual(await react(admin, reaction), {});
          assert.deepEqual(await react(moderator, reaction, 'Discussion'), {});
        }
        assert.deepEqual(await page(applicant, headTail), denied);
        await archived(false);
      }
      // Removal commits after the UI received its flag. The later write must read membership again.
      await checkReply(moderator, true, true);
      const membership = { teamId: reviewTeamId, userId: moderator.id };
      await membershipRepo.update(membership, { status: 'applicant' });  // stale delegated permissions still present
      assert.deepEqual(await page(moderator, headTail), denied);
      assert.deepEqual(await setPublic(moderator, true), denied);
      await membershipRepo.update(membership, { status: 'member' });
      await teams.manageMembers(owner, { teamId: reviewTeamId, action: 'remove', userIds: [moderator.id] });
      assert.deepEqual(await page(moderator, headTail), denied);
      assert.deepEqual(await setPublic(moderator, true), denied);
      assert.equal((await discussions.findDiscussionReplyById(reply.id)).isPublic, false);
    });
    await run('legacy permission views hide team grants and cannot replace them', async () => {
      const { teamId } = await teams.create(owner, { name: 'Permission views', joinPolicy: 'open' });
      await teams.join(member, { teamId });
      const { problemId } = await teams.createProblem(owner, { teamId });
      const { discussionId } = await teams.createDiscussion(member, { teamId, title: 'Private topic', problemId });
      const team = await teamRepo.findOneBy({ id: teamId });
      await userRepo.update(newcomer.id, { isAdmin: true });
      const admin = await userRepo.findOneBy({ id: newcomer.id });

      const permissionService = new PermissionService(db, db.getRepository(PermissionForUserEntity),
        db.getRepository(PermissionForGroupEntity), groups);
      const lockService = { lockReadWrite: (_key, _mode, read) => read() };
      Object.assign(problems, { permissionService, lockService, userService, groupService: groups });
      Object.assign(discussions, { permissionService, lockService, userService, groupService: groups });
      const problemController = Object.assign(Object.create(ProblemController.prototype), {
        problemService: problems, problemAccess: problems, problemLocks: problems, groupService: groups, userService
      });
      const discussionController = Object.assign(Object.create(DiscussionController.prototype), {
        discussionService: discussions, groupService: groups, userService
      });

      const empty = { userPermissions: [], groupPermissions: [] };
      const denied = { error: 'PERMISSION_DENIED' };
      const readProblem = user => problemController.getProblem(user, { id: problemId, permissions: true });
      const readDiscussion = user => discussionController.getDiscussionPermissions(user, { id: discussionId });
      for (const viewer of [owner, member, admin]) {
        assert.deepEqual((await readProblem(viewer)).permissions, empty);
        assert.deepEqual(await readDiscussion(viewer), { permissions: empty, haveManagePermissionsPermission: false });
      }
      assert.deepEqual(await readProblem(outsider), denied);
      assert.deepEqual(await readDiscussion(outsider), denied);
      for (const user of [owner, member, admin, outsider]) {
        assert.deepEqual(await problemController.setProblemPermissions(user, { problemId, ...empty }), denied);
        assert.deepEqual(await discussionController.setDiscussionPermissions(user, { discussionId, ...empty }), denied);
      }
      for (const [kind, id] of [['Problem', problemId], ['Discussion', discussionId]]) {
        assert.deepEqual(await permissionService.getUserAndGroupPermissionListOfObject(id, kind),
          [[], [[team.permissionGroupId, 1]]], 'team registration must retain its actual read grant');
      }
    });
    if (process.env.LLMOJ_TEAM_TEST_REPORT) fs.writeFileSync(process.env.LLMOJ_TEAM_TEST_REPORT, JSON.stringify(report, null, 2));
  } finally {
    if (db.isInitialized) { await db.dropDatabase(); await db.destroy(); }
  }
});
