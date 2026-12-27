// Storage tests exercise the same queue as the worker across service instances.
// The disposable database suite covers SQL, row locks and real commits.
const assert = require("node:assert/strict");
const { ObjectDeletionEntity, FilePinEntity } = require("./object-deletion.entity.ts");
const { FileEntity } = require("./file.entity.ts");

exports.deletionFixture = function (service, files = new Set()) {
  const repo = service.fileRepository, manager = repo.manager;
  const queue = new Map(), pins = new Set();
  const find = manager.find ?? (async () => []);
  const locked = [];
  const runner = {
    connection: { hasMetadata: () => false },
    transaction: async (_isolation, run) => run(runner),
    getRepository: () => ({
      find: async ({where}) => {
        locked.push(where.uuid.value);
        return where.uuid.value.filter(uuid => files.has(uuid)).map(uuid => ({uuid}));
      }
    }),
    query: async (sql, [values]=[]) => {
      if (sql.startsWith("SELECT ")) return [];
      assert.match(sql, /^INSERT INTO object_deletion /);
      for (const [storage,uuid,objectName,expectedDigest,requestedAt,nextEligibleAt] of values) {
        if (queue.has(uuid) && !queue.get(uuid).completedAt) continue;
        queue.set(uuid, {storage,uuid,objectName,expectedDigest,requestedAt,nextEligibleAt,
          fence:"0",attempt:0,completedAt:null,leaseUntil:null,errorCode:null});
      }
    },
    find: async (entity, options) => {
      const where = options.where;
      if (entity === FileEntity) return runner.getRepository().find(options);
      if (entity === FilePinEntity) return where.uuid.value.filter(id => pins.has(id)).map(uuid => ({uuid}));
      if (entity !== ObjectDeletionEntity) return find(entity, options);
      const filter = Array.isArray(where) ? where[0] : where;
      const due = filter.nextEligibleAt?.value;
      return [...queue.values()].filter(row => (!filter.uuid || filter.uuid.value.includes(row.uuid)) &&
        (filter.completedAt.type === "isNull" ? !row.completedAt : row.completedAt && row.completedAt < filter.completedAt.value) &&
        (!due || (row.nextEligibleAt <= due && (!row.leaseUntil || row.leaseUntil <= due))))
        .slice(0, options.take).map(row => ({...row}));
    },
    createQueryBuilder(entity) {
      return {
        select() { return this; },
        where(_query, {names}) { this.names = names; return this; },
        setLock() { return this; },
        async getRawMany() {
          return entity === FilePinEntity ? this.names.filter(id => pins.has(id)).map(uuid => ({uuid})) : [];
        }
      };
    },
    update: async (entity, where, values) => {
      assert.equal(entity, ObjectDeletionEntity);
      for (const uuid of where.uuid.value) {
        const row = queue.get(uuid);
        for (const [name,value] of Object.entries(values)) {
          if (typeof value !== "function") row[name] = value;
          else if (name === "nextEligibleAt") row[name] = new Date(Date.now()+30000);
          else row[name] = String(Number(row[name])+1);
        }
      }
    },
    delete: async (entity, where) => {
      if(entity===FilePinEntity && where.kind==="ai-upload")return;
      for (const id of where.uuid.value) (entity === FileEntity ? files : queue).delete(id);
    }
  };
  Object.assign(manager, { query: runner.query, transaction: runner.transaction, getRepository: () => repo, delete: runner.delete,
    find: (entity, options) => entity === ObjectDeletionEntity ? runner.find(entity, options) : find(entity, options) });
  return { queue, pins, runner, locked };
};
