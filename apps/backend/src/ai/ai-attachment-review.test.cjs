const { test } = require("node:test");
const assert = require("node:assert/strict");
const { fixture, material, privateMarker, header } = require("./ai-attachment.fixture.cjs");
const { signAiAttachment } = require("./ai-attachment.ts");
const { releasedHeaders, generatedPublicHeaders } = require("./ai-attachment-review.ts");
const { publicPromptHeaders } = require("./ai-prompt-projection.ts");
const { serializeAiJob } = require("./ai-job-serialization.ts");
const { boundedDiagnosticExport } = require("./ai-diagnostic-export.ts");
const { failureContext } = require("./ai-repair.ts");
const { ProblemController } = require("../problem/problem.controller.ts");
const { zip } = require("../archive/zip.fixture.cjs");
const clean = value =>
  assert.doesNotMatch(
    JSON.stringify(value),
    /HIDDEN_SENTINEL|private\.h|checker\.cpp|unknown\.bin|UNRELEASED|original\.zip/
  );

test("owner review classifies every extracted entry, shows flattened names, skips metadata and writes nothing", async t => {
  const { preview, state } = fixture(t);
  const review = await preview();
  assert.deepEqual(await preview(), review);
  assert.equal(review.originalPrivate, true);
  assert.deepEqual(review.skippedFiles, ["task/mac/__MACOSX/skip"]);
  assert.equal(review.entries.length, 15);
  const entries = Object.fromEntries(review.entries.map(e => [e.filename, e]));
  assert.equal(entries["z__diagram.png"].archivePath, "task/z/diagram.png");
  assert.equal(entries["api.h"].size, Buffer.byteLength(header));
  assert.equal(entries["api.h"].kind, "public_header");
  assert.equal(entries["guide.pdf"].kind, "public_attachment");
  assert.equal(entries["checker.cpp"].kind, "private_helper");
  const pair = review.entries.filter(e => e.kind === "validation_pair");
  assert.deepEqual(
    pair.map(e => e.role),
    ["input", "output"]
  );
  assert(pair[0].pairId && pair[0].pairId === pair[1].pairId);
  for (const name of ["amb.in", "amb.out", "amb.ans", "archive.zip", "unknown.bin", "lone.out"])
    assert.equal(entries[name].kind, "unknown");
  assert.deepEqual(
    review.entries.filter(e => e.selectable).map(e => e.filename),
    ["guide.pdf", "api.h", "z__diagram.png"]
  );
  assert.deepEqual([state.registered, state.enqueued, state.audit], [[], [], []]);
});

test("a ZIP stays pinned past form cleanup until confirmation or its signed deadline", async t => {
  const { svc, input, user, attachment, state } = fixture(t);
  const { FileService } = require("../file/file.service.ts");
  const { deletionFixture } = require("../file/deletion-fixture.cjs");
  const { Readable } = require("node:stream");
  const uuid = attachment.uuid;
  const expires = Date.now() + 23 * 3600000;
  input.attachmentToken = signAiAttachment(svc.key, { ...attachment, expires });
  const key = "staging/" + uuid;
  const deleted = [];
  const service = Object.assign(Object.create(FileService.prototype), {
    minioClient: {
      listObjectsV2: () => Readable.from([{ name: key, lastModified: new Date(Date.now() - 3600000) }]),
      removeObjects: async (_, names) => {
        deleted.push(...names);
        return [];
      }
    },
    fileRepository: { manager: { findBy: async () => [] }, find: async () => [] }
  });
  const { pins } = deletionFixture(service, new Set());
  const manager = service.fileRepository.manager;
  const rows = new Map();
  manager.upsert = async (_, row) => {
    rows.set(row.holderHash, row);
    pins.add(row.uuid);
  };
  svc.files.previewAiUpload = service.previewAiUpload.bind(service);
  const read = svc.files.downloadUploadToPath;
  svc.files.downloadUploadToPath = (...args) => {
    assert(pins.has(uuid));
    return read(...args);
  };
  const view = await svc.importPreflight(user, input);
  assert.equal(view.materialExpiresAt, new Date(expires).toISOString());
  await service.runMaintainceTasks();
  assert.deepEqual(deleted, []);
  const selection = await svc.importPreflight(user, input);
  assert.equal(rows.size, 1);
  const [pin] = rows.values();
  assert.equal(+pin.expiresAt, expires);
  assert.equal(pin.kind, "ai-upload");
  assert.equal(selection.attachmentReview.digest, view.attachmentReview.digest);
  const staged = new Map();
  svc.loadKey = async () => svc.key;
  svc.previewScope = async () => ({});
  svc.files.uploadFile = async (id, bytes) => staged.set(id, bytes);
  svc.files.readObject = async id => staged.get(id);
  const handle = await svc.importPreflight(user, { ...input, stageMaterial: true });
  assert(Date.parse(handle.materialExpiresAt) < expires);
  const again = await svc.importPreflight(user, { action: "import", materialHandle: handle.materialHandle });
  assert.equal(again.materialExpiresAt, handle.materialExpiresAt);
  const short = signAiAttachment(svc.key, attachment);
  const near = await svc.importPreflight(user, { ...input, attachmentToken: short, stageMaterial: true });
  assert.equal(Date.parse(near.materialExpiresAt), attachment.expires);
  assert.equal(state.enqueued.length, 0);
  manager.insert = async (_, held) => {
    for (const row of held) rows.set(row.holderHash + row.uuid, row);
  };
  manager.delete = async (_, where) => {
    for (const [id, row] of rows) if (row.holderHash === where.holderHash) rows.delete(id);
  };
  manager.find = async (_, { where }) => [...rows.values()].filter(row => row.holderHash === where.holderHash);
  const failed = await service.holdAiUpload(uuid);
  await failed.release();
  assert.equal(rows.size, 1);
  const admitted = await service.holdAiUpload(uuid);
  await admitted.transfer(manager);
  assert.equal(rows.size, 0);
});

function archive(t, files) {
  const f = fixture(t);
  f.state.bytes = zip(files.map(([name, data]) => ({ name, data })));
  f.attachment.size = f.state.bytes.length;
  f.input.attachmentToken = signAiAttachment(f.svc.key, f.attachment);
  return f;
}

test("unique interface basenames and spaced directives survive review, registration and prompt selection", async t => {
  const code = "# pragma once\n#  include <vector>\nint add(int, int);";
  const { preview, select, svc, input, user, job, state, install } = archive(t, [
    ["task/add.h", code],
    ["task/grader.h", header],
    ["other/task_grader.hpp", header],
    ["other/interactor.h", header],
    ["manager/judge.h", header],
    ["other/guide.pdf", "PUBLIC_CONTROL"]
  ]);
  const review = await preview();
  assert.deepEqual(
    review.entries.filter(e => e.kind === "public_header" && e.selectable).map(e => [e.archivePath, e.filename]),
    [
      ["task/add.h", "add.h"],
      ["task/grader.h", "grader.h"],
      ["other/task_grader.hpp", "task_grader.hpp"],
      ["other/interactor.h", "interactor.h"],
      ["manager/judge.h", "judge.h"]
    ]
  );
  await svc.start(user, input);
  assert.deepEqual(job.input.attachmentSelection.publicFileIds, []);
  await svc.start(user, { ...input, attachmentSelection: await select(["add.h"]) });
  await install();
  assert.deepEqual(
    state.registered.filter(f => f.type === "AdditionalFile").map(f => [f.filename, f.data.toString()]),
    [["add.h", code]]
  );
  assert.deepEqual(releasedHeaders(job), [{ filename: "add.h", code }]);
});

test("case-folded duplicates, private folders, implementations and private includes stay private", async t => {
  const { preview, svc, input, user } = archive(t, [
    ["task/add.h", header],
    ["other/ADD.h", header],
    ["api.h", header],
    ["__MACOSX/API.H", header],
    ["task/grader.h", "int f() { return 1; }"],
    ["task/task_grader.h", '# include "private.h"\n' + header],
    ["task/grader.hpp", "#include <private.h>\n" + header],
    ["task/interactor.h", "int answer = 12;\n" + header],
    ["manager.cpp", header],
    ["secret/name.h", header],
    ["data/valid.hpp", header],
    ["public/private.hpp", header],
    ...["private", "secret", "hidden", "solution", "checker", "testlib", "validator", "generator", "std", "oracle"].map(
      name => [name + "/grader_" + name + ".hpp", header]
    )
  ]);
  const { digest, entries } = await preview();
  assert.equal(entries.length, 21);
  for (const e of entries) {
    assert.equal(e.selectable, false, e.archivePath);
    await assert.rejects(
      svc.start(user, { ...input, attachmentSelection: { digest, publicFileIds: [e.id] } }),
      /INVALID_ATTACHMENT_SELECTION/
    );
  }
});

test("a private problem file with the same basename blocks header publication at registration", async t => {
  const { svc, input, user, job, select, install, state } = archive(t, [
    ["task/add.h", header],
    ["other/data.bin", "x"]
  ]);
  await svc.start(user, { ...input, attachmentSelection: await select(["add.h"]) });
  svc.problemFiles.getProblemFiles = async (problem, type, manager) => {
    assert.ok(manager);
    assert.equal(type, "TestData");
    return [{ filename: "ADD.H" }];
  };
  await assert.rejects(install(), /FILE_ALREADY_EXISTS/);
  assert.deepEqual(
    state.registered.map(f => f.type),
    ["TestData"]
  );
  assert.deepEqual(releasedHeaders(job), []);
});

test("foreign or expired token, duplicate or private selection, wrong upload and stale bytes are refused before queueing", async t => {
  const { svc, user, attachment, input, preview, select, state } = fixture(t);
  const selection = await select();
  for (const publicFileIds of [
    [selection.publicFileIds[0], selection.publicFileIds[0]],
    ["forged"],
    (await select(["checker.cpp"])).publicFileIds
  ])
    await assert.rejects(
      svc.start(user, { ...input, attachmentSelection: { ...selection, publicFileIds } }),
      /INVALID_ATTACHMENT_SELECTION/
    );
  await assert.rejects(
    svc.start(user, { ...input, attachmentSelection: selection, attachmentToken: undefined }),
    /INVALID_ATTACHMENT_SELECTION/
  );
  await assert.rejects(svc.importPreflight({ id: 99 }, input), /INVALID_ATTACHMENT_TOKEN/);
  await assert.rejects(
    svc.importPreflight(user, { ...input, attachmentToken: signAiAttachment(svc.key, { ...attachment, expires: 1 }) }),
    /INVALID_ATTACHMENT_TOKEN/
  );
  await assert.rejects(
    svc.start(user, { ...input, problemType: "Interaction", attachmentSelection: selection }),
    /ATTACHMENT_REVIEW_CHANGED/
  );
  state.bytes = zip([{ name: "guide.pdf", data: "tiny" }]);
  await assert.rejects(preview(), /ATTACHMENT_SIZE_MISMATCH/);
  state.bytes = material([["../bad", privateMarker]]);
  const bad = signAiAttachment(svc.key, { ...attachment, size: state.bytes.length });
  await assert.rejects(svc.importPreflight(user, { ...input, attachmentToken: bad }), error => {
    clean(String(error));
    return error.code === "UNSAFE_ZIP_PATH";
  });
  assert.equal(state.enqueued.length, 0);
});

test("a new operation reviews private selections before admitting an import, only its receipt skips a reread", async t => {
  const { svc, input, user, select, state } = fixture(t);
  const operationId = require("node:crypto").randomUUID();
  const request = { ...input, operationId, expectedOwnerId: user.id };
  await assert.rejects(svc.start(user, { ...request, attachmentSelection: await select(["checker.cpp"]) }),
    /INVALID_ATTACHMENT_SELECTION/);
  assert.deepEqual(state.enqueued, []);
  const valid = { ...request, attachmentSelection: await select(["guide.pdf"]) };
  const accepted = await svc.start(user, valid);
  assert.deepEqual(state.enqueued[0].attachmentSelection, valid.attachmentSelection);
  const copies = state.copies;
  state.bytes = Buffer.alloc(0);
  assert.equal((await svc.start(user, valid)).job.id, accepted.job.id);
  assert.equal(state.copies, copies);
  assert.equal(state.enqueued.length, 1);
});

test("a same-size substitution between review, start and execution cannot release files or register private bytes", async t => {
  const { svc, input, user, select, state, install } = fixture(t);
  const selection = await select();
  const original = state.bytes;
  const changed = Buffer.from(original);
  // ZIP time metadata changes without changing extracted bytes or size.
  changed[10] ^= 1;
  state.bytes = changed;
  await assert.rejects(svc.start(user, { ...input, attachmentSelection: selection }), /ATTACHMENT_REVIEW_CHANGED/);
  state.bytes = original;
  await svc.start(user, { ...input, attachmentSelection: selection });
  selection.publicFileIds.length = 0;
  assert.equal(state.enqueued[0].attachmentSelection.publicFileIds.length, 2);
  state.bytes = changed;
  // Replace the bytes that installation actually opens, including the private sealed copy.
  state.archives.set(state.enqueued[0].attachmentArchive, changed);
  await assert.rejects(install(), /ATTACHMENT_REVIEW_CHANGED/);
  assert.deepEqual(state.registered, []);
  assert(!state.discarded);
});

test("the reviewed copy outlives staging cleanup and restart and retires with the installation", async t => {
  const { svc, user, input, job, state, select, install } = fixture(t);
  const selection = await select(["guide.pdf"]);
  await svc.start(user, { ...input, attachmentSelection: selection });
  const uuid = job.input.attachmentArchive;
  const reviewed = Buffer.from(state.bytes);
  assert.deepEqual(state.archives.get(uuid), reviewed);
  const copies = state.copies;
  state.bytes = Buffer.alloc(0);
  job.input = structuredClone(state.enqueued[0]);
  job.createdAt = new Date(Date.now() - 12 * 3600000);
  state.lose = "TestData";
  await assert.rejects(install(), /lost reply/);
  assert.deepEqual(state.cleanup, []);
  job.state = structuredClone(state.saved);
  await install();
  assert.equal(state.copies, copies);
  assert.deepEqual(state.registered[0].data, reviewed);
  assert.equal(state.saved.attachmentInstalled, true);
  assert.deepEqual(state.cleanup.map(r => [r.kind, r.uuid]), [["file", uuid]]);
});

test("lost registration reply resumes once, while unreviewed and protocol imports retain a private original", async t => {
  const { svc, user, input, select, state, install, job } = fixture(t, "Communication");
  await svc.start(user, { ...input, attachmentSelection: await select() });
  state.lose = "AdditionalFile";
  await assert.rejects(install(), /lost reply/);
  assert(!state.discarded);
  job.state = structuredClone(state.saved);
  await install();
  await install();
  assert(state.discarded);
  assert.equal(state.registered.length, 3);
  assert.equal(state.registered.filter(f => f.type === "TestData").length, 1);
  assert.deepEqual(state.registered[0].data, state.bytes);
  assert.deepEqual(job.state.warnings, ["PROTOCOL_ATTACHMENT_SAMPLES_NOT_APPLICABLE"]);
  assert.deepEqual(releasedHeaders(job), [{ filename: "api.h", code: header }]);
});

test("old requests release nothing and legacy checkpoints never qualify as public sources", async t => {
  const { svc, user, input, job, state, install } = fixture(t);
  await svc.start(user, input);
  assert.deepEqual(job.input.attachmentSelection.publicFileIds, []);
  delete job.input.attachmentSelection;
  job.state.attachmentContext = { referenceCode: [{ filename: "api.h", code: privateMarker }] };
  assert.deepEqual(releasedHeaders(job), []);
  await install();
  assert.equal(state.registered.length, 3);
  assert(state.registered.every(f => f.type === "TestData" && f.filename.startsWith("sample-managed-")));
  assert.deepEqual(state.registered[0].data, state.bytes);
  assert.equal(state.registered[1].data.toString(), privateMarker + " input");
  assert.equal(state.registered[2].data.toString(), privateMarker + " expected");
  clean(job.state);
});

test("public page, signed file bytes, Markdown, job, audit, diagnostic, repair and projected header surfaces exclude private material", async t => {
  const { svc, user, input, problem, job, select, state, install } = fixture(t);
  clean(await svc.start(user, { ...input, attachmentSelection: await select() }));
  await install();
  problem.isPublic = true;
  const visible = state.registered.filter(x => x.type === "AdditionalFile");
  const controller = Object.create(ProblemController.prototype);
  controller.problemAccess = { userHasPermission: async () => true, canReadTestData: async () => false };
  controller.userPrivilegeService = { userHasPrivilege: async p => true, permissionDecision: async () => false };
  controller.problemService = {
    findProblemById: async () => problem,
    getProblemMeta: async () => ({ id: problem.id }),
    getProblemLocalizedContent: async () => [{ type: "Text", text: "Public statement" }],
    getProblemLocalizedTitle: async () => "Task",
    getProblemSamples: async () => [],
    getProblemJudgeSettings: async () => ({type:problem.type, judgeInfoRevision:privateMarker,
      judgeInfo:{timeLimit:1000, memoryLimit:128, hiddenSamples:[{inputFile:privateMarker}],
        subtasks:[{testcases:[{inputFile:privateMarker,outputFile:privateMarker}]}],
        selfEval:{generatorFile:privateMarker,validatorSha256:privateMarker}}}),
    getProblemPreprocessedJudgeInfo: async () => [{}]
  };
  controller.problemFiles = {
    listProblemFiles: async (p, type) =>
      state.registered.filter(f => f.type === type).map(({ uuid, filename }) => ({ uuid, filename }))
  };
  controller.fileService = { signDownloadLink: async ({ uuid }) => visible.find(f => f.uuid === uuid).data.toString() };
  const reader = { id: 77 };
  const page = await controller.getProblem(reader, { id: problem.id, additionalFiles: true, judgeInfo:true, judgeInfoToBePreprocessed:true });
  assert.equal(page.judgeInfo.timeLimit,1000);
  assert.equal(page.judgeInfo.subtasks[0].testcases.length,1);
  assert(!page.judgeInfoRevision);
  assert.equal((await controller.downloadProblemFiles(reader,{problemId:problem.id,type:"TestData",filenameList:[]})).error,"PERMISSION_DENIED");
  assert.deepEqual(
    page.additionalFiles.map(f => f.filename),
    ["guide.pdf", "api.h"]
  );
  assert.equal((await controller.getProblem(reader, { id: problem.id, testData: true })).error, "PERMISSION_DENIED");
  const download = await controller.downloadProblemFiles(reader, {
    problemId: problem.id,
    type: "AdditionalFile",
    filenameList: []
  });
  assert.deepEqual(
    download.downloadInfo.map(f => f.downloadUrl),
    ["PUBLIC_CONTROL", header]
  );
  const markdown = await controller.downloadProblemStatement(reader, { problemId: problem.id, locale: "en_US" });
  assert.match(markdown.markdown, /guide\.pdf/);
  controller.userPrivilegeService.userHasPrivilege = async () => false;
  assert.equal((await controller.downloadProblemFiles(reader,{problemId:problem.id,type:"AdditionalFile",filenameList:[]})).error,"PERMISSION_DENIED");
  const denied = await controller.downloadProblemStatement(reader,{problemId:problem.id,locale:"en_US"});
  assert(!denied.markdown.includes("guide.pdf"));
  clean(denied);
  const source = { statements: [{ contentSections: [{ type: "Text", text: "Public header: api.h" }] }] };
  job.state.protocolExtraSourceFiles = { "api.h": privateMarker };
  job.state.protocolPublicHeaderNames = ["api.h"];
  const extra = generatedPublicHeaders(job, { judgeInfo: { extraSourceFiles: { Cpp: { "api.h": "private.h" } } } });
  const projection = publicPromptHeaders(source, releasedHeaders(job), extra);
  assert.deepEqual(projection, { "api.h": header });
  const view = serializeAiJob(job, svc);
  assert(!JSON.stringify(view).includes(input.attachmentToken));
  const failure = failureContext(
    {
      phase: "validate-samples",
      kind: "wrong_answer",
      summary: privateMarker,
      difference: { unit: "byte", index: 3, expected: privateMarker },
      artifacts: [{ role: "expected", classification: "author-private", preview: privateMarker }]
    },
    privateMarker
  );
  const diagnostic = boundedDiagnosticExport({ job: view, attachmentContext: { referenceCode: privateMarker } });
  assert.deepEqual(
    state.audit.map(entry => entry[1]),
    ["ai.job.queue", "ai.attachment.import"]
  );
  clean([page, download, markdown, projection, state.audit, view, failure, diagnostic]);
});

test("private references never enter legacy or projected protocol plan, helper, solver or generator messages", async t => {
  const { generationFixture } = require("./ai-prompt-replay.fixture.cjs");
  const { input, user, select, svc, install, job } = fixture(t, "Interaction");
  await svc.start(user, { ...input, attachmentSelection: await select() });
  await install();
  for (const features of [{}, { prompts: 1 }]) {
    const recorded = generationFixture("interaction", features);
    Object.assign(recorded.job.input, { attachmentSelection: job.input.attachmentSelection });
    recorded.job.state.generationFailure = "SAMPLE_MISMATCH: " + privateMarker + ".in";
    recorded.job.state.attachmentContext = {
      ...job.state.attachmentContext,
      referenceCode: [
        { filename: "api.h", code: privateMarker },
        { filename: "checker.cpp", code: privateMarker }
      ]
    };
    recorded.source.statements[0].contentSections[0].text += " Public header: api.h";
    recorded.source.judgeInfo.extraSourceFiles = { cpp: { "api.h": "private.h" } };
    recorded.svc.readExistingAiHelpers = async () => ({ extraSourceFiles: { "api.h": privateMarker } });
    const calls = await recorded.run();
    assert(calls.some(c => c.role === "plan"));
    assert(calls.some(c => c.role === "interactor"));
    assert(calls.some(c => c.role === "std"));
    assert(calls.some(c => c.prompt.includes(header)));
    assert(calls.some(c => c.prompt.includes("SAMPLE_MISMATCH")));
    clean(calls);
  }
});

test("legacy and projected editorial prompts exclude private judging filenames", async t => {
  const { svc, user, job, problem } = fixture(t);
  const snapshot = {
    type: problem.type,
    samples: [],
    statements: [{ locale: "en_US", title: "CONTROL_TITLE", contentSections: [] }],
    judgeInfo: {
      hiddenSamples: [{ inputFile: privateMarker, outputFile: "unknown.bin" }],
      extraSourceFiles: { cpp: { "api.h": "private.h" } },
      checker: { type: "custom", filename: "checker.cpp" }
    }
  };
  for (const features of [undefined, { prompts: 1 }]) {
    job.input.features = features;
    let calls = 0;
    svc.model = async (_, prompt) => {
      calls++;
      assert.match(prompt, /CONTROL_TITLE/);
      clean(prompt);
      throw new Error("recorded");
    };
    await assert.rejects(svc.edit(job, user, problem, {}, snapshot, "difficulty"), /recorded/);
    assert.equal(calls, 1);
  }
});

test("changed upload identity, a changed discovered type and conflicting names cannot release files", async t => {
  const { input, user, attachment, select, svc, install, problem, state } = fixture(t);
  const selection = await select();
  const id = require("node:crypto").randomUUID();
  const download = svc.files.downloadUploadToPath;
  svc.files.downloadUploadToPath = (_, target) => download(attachment.uuid, target);
  const token = signAiAttachment(svc.key, { ...attachment, uuid: id });
  await assert.rejects(
    svc.start(user, { ...input, attachmentToken: token, attachmentSelection: selection }),
    /ATTACHMENT_REVIEW_CHANGED/
  );
  await svc.start(user, { ...input, attachmentSelection: selection });
  problem.type = "Communication";
  await assert.rejects(install(), /ATTACHMENT_REVIEW_CHANGED/);
  state.bytes = material([["z__diagram.png", privateMarker]]);
  const conflict = signAiAttachment(svc.key, { ...attachment, size: state.bytes.length });
  await assert.rejects(svc.importPreflight(user, { ...input, attachmentToken: conflict }), /ZIP_FILENAME_CONFLICT/);
  assert.deepEqual(state.registered, []);
});

test("a reviewed upload is held through registration and released even on rollback", async t=>{
  const {svc,user,input,state,select} = fixture(t);
  const selection=await select();
  const request={...input,attachmentSelection:selection};
  const download=svc.files.downloadUploadToPath;
  svc.files.downloadUploadToPath=(...args)=>{assert(state.holding);return download(...args);};
  const register=svc.files.registerSealedUpload;
  svc.files.registerSealedUpload=async()=>{assert(state.holding);throw new Error("abort");};
  await assert.rejects(svc.start(user,request),/abort/);
  assert.equal(state.holding,false);
  svc.files.registerSealedUpload=register;
  await svc.start(user,request);
  assert(state.transferred);
  assert.equal(state.holding,false);
});
