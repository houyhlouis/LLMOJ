// SQL and Redis doubles shared by the state-machine tests and the real MinIO form/compose test.
const { ProblemArchiveUploadService } = require("../src/problem/problem-archive-upload.service.ts");
const { ProblemArchiveUploadController } = require("../src/problem/problem-archive-upload.controller.ts");
const { ProblemArchiveUploadEntity } = require("../src/problem/problem-archive-upload.entity.ts");
const { ProblemEntity } = require("../src/problem/problem.entity.ts");
const { ProblemAccessService } = require("../src/problem/problem-access.service.ts");
const { FileEntity } = require("../src/file/file.entity.ts");
const { UserEntity } = require("../src/user/user.entity.ts");

function archiveFixture(files, registered = []) {
  const owner = { id: 14 }, problem = { id: 38, type: "Traditional" };
  const sessions = new Map(), plans = new Set(), locks = new Map();
  const control = { allowed: true, delegated: true, manager: false, lostCommit: false };
  const manager = {
    async insert(entity, row) {
      if (entity === FileEntity) {
        if (registered.some(f => f.uploadUuid === row.uploadUuid || f.uuid === row.uuid))
          throw Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" });
        registered.push({...row});
      } else if (entity === ProblemArchiveUploadEntity) sessions.set(row.uuid, structuredClone(row));
      else throw Error("unexpected insert");
    },
    async findOneBy(entity, where) {
      if (entity === ProblemArchiveUploadEntity) return structuredClone(sessions.get(where.uuid) ?? null);
      if (entity === UserEntity) return where.id === owner.id ? owner : null;
      if (entity === ProblemEntity) return where.id === problem.id ? problem : null;
      if (entity === FileEntity) return registered.find(f => f.uuid === where.uuid && f.uploadUuid === where.uploadUuid);
      throw Error("unexpected read");
    },
    findOne(entity, {where}) { return this.findOneBy(entity,where); },
    async update(entity, {uuid}, patch) {
      if (entity !== ProblemArchiveUploadEntity || !sessions.has(uuid)) throw Error("unexpected update");
      Object.assign(sessions.get(uuid), patch);
    },
    async find(entity, {where,take}) {
      if (entity !== ProblemArchiveUploadEntity) throw Error("unexpected range");
      return [...sessions.values()].filter(r => r.expiresAt <= where.expiresAt.value).slice(0,take);
    },
    async countBy(entity, where) {
      if (entity === "problem_archive_plan") return Number(plans.has(where.uploadSessionId));
      if (entity === ProblemArchiveUploadEntity) return Number(sessions.has(where.uuid));
      throw Error("unexpected count");
    },
    async delete(entity, where) {
      if (entity === FileEntity) {
        const i = registered.findIndex(f => f.uuid === where.uuid && f.uploadUuid === where.uploadUuid);
        if (i >= 0) registered.splice(i,1);
      } else if (entity === ProblemArchiveUploadEntity) sessions.delete(where.uuid);
      else throw Error("unexpected delete");
    }
  };
  const db = { manager, transaction:async (_isolation,work) => {
    const sealedBefore = [...sessions.values()].filter(row => row.state === "sealed").length;
    const result = await work(manager);
    if (control.lostCommit && [...sessions.values()].filter(row=>row.state === "sealed").length > sealedBefore) { control.lostCommit = false; throw Error("commit acknowledgement lost"); }
    return result;
  } };
  const lock = { async lock(key, work) {
    const run = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    locks.set(key, run);
    try { return await run; } finally { if (locks.get(key) === run) locks.delete(key); }
  } };
  const privileges = {
    userHasPrivilege:async (_actor, permission) => control.allowed && (permission !== "ManageProblem" || control.manager),
    permissionDecision:async (_actor, permission, fallback) => control.allowed && (fallback || (permission === "CreateProblem" && control.delegated))
  };
  const access = new ProblemAccessService(db, privileges, null, {config:{preference:{security:{allowEveryoneCreateProblem:true}}}});
  access.userHasPermission = async () => control.allowed;
  const service = new ProblemArchiveUploadService(db, access, privileges, files, lock);
  const api = new ProblemArchiveUploadController(service);
  return { service, api, owner, problem, sessions, plans, registered, control, lock };
}
module.exports = { archiveFixture };
