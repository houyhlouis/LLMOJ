const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID, randomBytes } = require("node:crypto");
const assert = require("node:assert/strict");
const { services } = require("./ai-prompt-replay.fixture.cjs");
const { zip } = require("../archive/zip.fixture.cjs");
const { signAiAttachment } = require("./ai-attachment.ts");
const { UserEntity } = require("../user/user.entity.ts");
const { AiJobEntity } = require("./ai.entity.ts");
const { CreateOperationEntity } = require("../common/create-operation.entity.ts");

const privateMarker = "HIDDEN_SENTINEL";
const header = "int api_call(int);";
function material(extra = []) {
  return zip(
    [
      ["guide.pdf", "PUBLIC_CONTROL"],
      ["api.h", header],
      ["checker.cpp", privateMarker],
      ["private.h", "int " + privateMarker + "();"],
      ["unknown.bin", privateMarker],
      ["HIDDEN_SENTINEL.in", privateMarker + " input"],
      ["HIDDEN_SENTINEL.ans", privateMarker + " expected"],
      ["mac/__MACOSX/skip", privateMarker],
      ["archive.zip", privateMarker],
      ["z/diagram.png", "UNRELEASED"],
      ["amb.in", privateMarker],
      ["amb.out", privateMarker],
      ["amb.ans", privateMarker],
      ["solver/private.pdf", privateMarker],
      ["lone.out", privateMarker],
      ["internal.h", "int x(){return 0;}"],
      ...extra
    ].map(([name, data]) => ({ name: "task/" + name, data }))
  );
}
function fixture(t, type = "Traditional", ownerId = 42) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "attachment-review-"));
  const old = process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY;
  process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY = root;
  t.after(() => {
    if (old === undefined) delete process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY;
    else process.env.HYHOJ_ARCHIVE_WORK_DIRECTORY = old;
    try {
      assert.deepEqual(fs.readdirSync(root), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const svc = services(),
    user = { id: ownerId },
    problem = { id: 8, type, isPublic: false, locales: ["en_US"] };
  svc.key = randomBytes(32);
  const state = { bytes: material(), saved: {}, registered: [], audit: [], enqueued: [], copies: 0 };
  const attachment = {
    ownerId: user.id,
    uuid: randomUUID(),
    filename: "private.zip",
    size: state.bytes.length,
    expires: Date.now() + 60000
  };
  const token = signAiAttachment(svc.key, attachment);
  const input = { action: "import", problemType: type, markdown: "Public header: api.h", attachmentToken: token };
  const job = {
    id: randomUUID(),
    ownerId: user.id,
    problemId: problem.id,
    action: "import",
    input,
    state: {},
    status: "running",
    createdAt: new Date()
  };
  svc.requirePrivilege = svc.wake = () => {};
  svc.assertJob = async () => user;
  svc.problemAccess = {
    userHasCreateProblemPermission: async () => true,
    userHasPermission: async (actor, draft, permission, _, manager) =>
      actor.id === user.id && draft === problem && permission === "Modify" && manager === tx
  };
  svc.config = async () => ({ llm: { model: "fixture", apiKey: randomUUID() }, search: {} });
  // Exercise the coordinator's actual receipt lookup and review callback. The
  // installation fixture owns a separate, already attached running draft.
  const receipts = new Map();
  const jobs = {
    findOne: async ({ where, lock }) => {
      assert.equal(lock.mode, "pessimistic_write");
      assert.equal(where.ownerId, user.id);
      return receipts.has(where.clientOperationId) ? { id: job.id } : null;
    },
    countBy: async () => 0,
    findOneBy: async ({ id, ownerId }) => id === job.id && ownerId === job.ownerId ? job : null,
    save: async row => {
      state.enqueued.push(row.input);
      job.id = row.id;
      job.input = row.input;
      return job;
    }
  };
  const sealed = new Set();
  state.archives = new Map();
  state.cleanup = [];
  let locked = false;
  const tx = {
    async delete(entity, {uuid}) {
      assert.equal(entity.name, "FileEntity");
      assert(locked);
      return { affected: Number(sealed.delete(uuid)) };
    },
    createQueryBuilder() {
      return {
        insert() { return this; }, into() { return this; }, orIgnore() { return this; },
        values(rows) { state.cleanup.push(...rows); return this; },
        execute: async () => {}
      };
    },
    getRepository(entity) { assert.equal(entity, AiJobEntity); return jobs; },
    async findOneBy(entity, { id }) {
      assert.equal(entity, require("../problem/problem.entity.ts").ProblemEntity);
      return id === problem.id ? problem : null;
    },
    async findOne(entity, { where, lock }) {
      assert.equal(lock.mode, "pessimistic_write");
      if (entity === UserEntity) {
        assert.equal(where.id, user.id);
        return user;
      }
      assert.equal(entity, CreateOperationEntity);
      assert.equal(where.ownerId, user.id);
      return receipts.get(where.operationId);
    },
    async insert(entity, row) {
      assert.equal(entity, CreateOperationEntity);
      receipts.set(row.operationId, row);
    }
  };
  const admission = Object.create(svc.services.coordinator);
  svc.db = { transaction: async (_level, work) => {
    assert(!locked);
    locked = true;
    try { return await work(tx); } finally { locked = false; }
  } };
  admission.db = svc.db;
  admission.canReadEvidence = async () => true;
  admission.workflow = { canDiscuss: async () => true };
  svc.enqueue = admission.enqueue.bind(admission);
  svc.existingImport = admission.existingImport.bind(admission);
  svc.aiAudit = {
    log: async (...entry) => state.audit.push(entry),
    logInTransaction: async (_tx, ...entry) => state.audit.push(entry)
  };
  svc.files = {
    async previewAiUpload(uuid, expires) {
      assert(!locked);
      state.previewPin = { uuid, expires };
    },
    async holdAiUpload() {
      assert(!locked);
      assert(!state.holding);
      state.holding = true;
      return {archive: randomUUID(), transfer: async manager => {
        assert(locked && manager===tx && state.holding);
        state.transferred = true;
      }, release: async () => {assert(!locked);state.holding=false;}};
    },
    uploadFile: async (uuid, path) => {
      assert(!locked);
      state.archives.set(uuid, fs.readFileSync(path));
    },
    hashStoredObject: async uuid => {
      assert(!locked);
      const bytes = state.archives.get(uuid);
      return { size: bytes.length, sha256: require("node:crypto").createHash("sha256").update(bytes).digest("hex") };
    },
    registerSealedUpload: async ({ uuid }, m) => {
      assert.equal(tx, m);
      assert(locked);
      sealed.add(uuid);
    },
    discardSealedUpload: async ({ uuid }) => {
      assert(!locked);
      if (!sealed.has(uuid)) state.archives.delete(uuid);
    },
    downloadFileToPath: async (uuid, target) => {
      assert(!locked);
      assert(sealed.has(uuid));
      const data = state.archives.get(uuid);
      fs.writeFileSync(target, data);
      return data.length;
    },
    downloadUploadToPath: async (id, target) => {
      assert.equal(id, attachment.uuid);
      state.copies++;
      fs.writeFileSync(target, state.bytes);
      return state.bytes.length;
    },
    discardUploads: async () => {
      state.discarded = true;
    }
  };
  svc.editable = async () => problem;
  svc.snapshot = async () => ({ ...problem, judgeInfo: {} });
  svc.assertImportAuthorization = svc.authorizeProblemCommit = async () => {};
  svc.saveInTransaction = async (_, current, patch) => {
    state.saved = structuredClone(patch.state);
  };
  svc.checkpoint = async () => {
    state.saved = structuredClone(job.state);
  };
  svc.problemFiles = {
    getProblemFiles: async (_, type) => state.registered.filter(file => file.type === type),
    async addProblemFilesFromDisk(p, type, files, options) {
      await options.authorize();
      await options.authorizeCommit({}, p);
      const rows = files.map(file => ({
        filename: file.filename,
        type,
        uuid: randomUUID(),
        data: fs.readFileSync(file.path)
      }));
      await options.onRegistered({
        async update(_, id, patch) {
          assert.equal(id, p.id);
          Object.assign(p, patch);
        }
      }, rows);
      state.registered.push(...rows);
      if (state.lose === type) {
        state.lose = null;
        throw new Error("lost reply");
      }
    },
    installHiddenSamples: require("../problem/problem-file.service.ts").ProblemFileService.prototype
      .installHiddenSamples
  };
  const preview = async () => (await svc.importPreflight(user, input)).attachmentReview;
  const select = async (names = ["guide.pdf", "api.h"]) => {
    const { digest, entries } = await preview();
    return { digest, publicFileIds: names.map(name => entries.find(e => e.filename === name).id) };
  };
  return {
    svc,
    user,
    job,
    problem,
    attachment,
    input,
    state,
    preview,
    select,
    install: () => svc.installAttachment(job, user)
  };
}
module.exports = { fixture, material, privateMarker, header };
