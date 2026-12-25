const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { judgeTypes, hash, exportZip } = require("./archive-plan-harness.cjs");
const { readPackageZip, packageDigest, writePackageZip, packageManifest } = require("./problem-package.ts");

const {types} = judgeTypes();
const fixtures = path.join(__dirname, "../../test/fixtures/problem-package");

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "native-package-test-"));
  t.after(() => fs.rm(dir, {recursive:true,force:true}));
  return dir;
}

async function golden(name, dir) {
  const zip = path.join(dir, "golden.zip");
  await fs.writeFile(zip, Buffer.from(await fs.readFile(path.join(fixtures, name + ".zip.b64"), "ascii"), "base64"));
  return await readPackageZip(zip, path.join(dir, "first"), types, false);
}

test("decimal subtask and testcase weights survive export and import", async t => {
  const dir = await workspace(t);
  const {data, paths, info} = await golden("traditional", dir);
  const [a, b] = data.judgeInfo.subtasks;
  a.points = 14.5;
  b.points = 85.5;
  a.scoringType = "Sum";
  const testcase = a.testcases[0];
  a.testcases = [{ ...testcase, points: 4.25 }, { ...testcase, points: 95.75 }];
  await fs.mkdir(path.join(dir, "assets"));
  for (const [i, file] of paths.entries()) await fs.copyFile(file, path.join(dir, "assets", String(i)));
  const exported = await writePackageZip(dir, data, info.omissions);
  const imported = await readPackageZip(exported, path.join(dir, "second"), types, false);
  const subtasks = imported.data.judgeInfo.subtasks;
  assert.deepEqual(subtasks.map(s => s.points), [14.5, 85.5]);
  assert.deepEqual(subtasks[0].testcases.map(c => c.points), [4.25, 95.75]);
  assert.equal(packageDigest(imported.data), packageDigest(data));
});

for (const [name, type, program] of [
  ["traditional", "Traditional", "checker"], ["interaction", "Interaction", "interactor"],
  ["communication", "Communication", "manager"], ["submit-answer", "SubmitAnswer", null]
]) test(type + " golden ZIP preserves statements, samples, units, score weights and immutable assets", async t => {
  const dir = await workspace(t);
  const {data, paths, info} = await golden(name, dir);
  assert.equal(info.version, 1);
  assert.equal(info.type, type);
  assert.equal(info.title, "Identity");
  assert.deepEqual(info.locales, ["en_US","zh_CN"]);
  assert.deepEqual(data.statement.localizedContents.map(s=>s.title), ["Identity","恒等"]);
  assert.deepEqual(data.statement.samples, [{inputData:"5\n",outputData:"5\n"}]);
  assert.equal(data.statement.localizedContents[1].contentSections[1].sampleId,0);
  assert.ok(info.omissions.some(o=>o.path === "site"));
  assert.deepEqual(data.judgeInfo.subtasks.map(s=>s.points), [25,75]);
  if (program) {
    assert.equal(data.judgeInfo.memoryLimit, 64);
    assert.equal(data.judgeInfo.timeLimit, 1200);
    assert.equal(data.judgeInfo.subtasks[0].testcases[0].memoryLimit, 32);
    assert.equal(data.judgeInfo[program].memoryLimit, 32);
    assert(data.files.some(f => f.filename === data.judgeInfo[program].filename));
  }
  if (type === "Communication") assert(data.files.some(f => f.filename === data.judgeInfo.grader.filename));
  assert(data.files.some(f=>f.type === "AdditionalFile" && f.filename === "题意.txt"));
  const bytes = await Promise.all(paths.map(p => fs.readFile(p)));
  assert.deepEqual(bytes.map(hash), data.files.map(f=>f.sha256));
  await fs.mkdir(path.join(dir, "assets"));
  for (const [i, content] of bytes.entries()) await fs.writeFile(path.join(dir, "assets", String(i)), content);
  const exported = await writePackageZip(dir, data, info.omissions);
  const unpacked = await readPackageZip(exported, path.join(dir, "second"), types, false);
  assert.deepEqual(unpacked.data, data);
  assert.equal(packageDigest(unpacked.data), packageDigest(data));
  // The D2 digest covers just judge data. Approval additionally binds statements, samples and attachments.
  for (const edit of [
    d => d.statement.localizedContents[1].title += "!",
    d => d.statement.samples[0].inputData += "!",
    d => d.files.find(f => f.type === "AdditionalFile").sha256 = hash("other")
  ]) {
    const changed = structuredClone(data);
    edit(changed);
    assert.notEqual(packageDigest(changed), packageDigest(data));
  }
});

test("unrecognized manifests, unsafe names, undeclared bytes, wrong units and mismatched hashes fail before registration", async t => {
  const dir = await workspace(t);
  const {data, paths, info} = await golden("traditional", dir);
  const original = packageManifest(data, info.omissions);
  const files = await Promise.all(paths.map(async (p, i) => ["assets/" + i, await fs.readFile(p)]));
  const variants = [
    ["PACKAGE_VERSION_UNSUPPORTED", m => {m.version++;}],
    ["INVALID_PACKAGE", m => {m.files[0].sha256 = hash("wrong");}],
    ["INVALID_PACKAGE", m => {m.files[0].filename = "../file";}],
    ["INVALID_PACKAGE", m => {m.judgeInfo.memoryLimit = 42;}],
    ["INVALID_PACKAGE", m => {m.units.time = "s";}],
    ["INVALID_PACKAGE", m => {m.judgeInfo.apiKey = "unexpected";}],
    ["INVALID_PACKAGE", m => {m.statement.localizedContents[0].contentSections[1].sampleId = 999;}],
    ["INVALID_PACKAGE", m => {m.statement.ownerId = 17;}],
    ["INVALID_PACKAGE", m => {m.files.pop();}],
    ["ZIP_FILENAME_CONFLICT", m => {m.files[2].filename = m.files[1].filename.toUpperCase();}],
    ["UNSAFE_ZIP_PATH", () => {}, "../illegal"]
  ];
  for (const [i,[error, mutate, extra]] of variants.entries()) {
    const manifest = structuredClone(original);
    mutate(manifest);
    const zip = path.join(dir, "bad.zip");
    await fs.writeFile(zip, await exportZip([["manifest.json", JSON.stringify(manifest)], ...files, ...(extra ? [[extra,""]] : [])]));
    await assert.rejects(readPackageZip(zip, path.join(dir,"bad" + i),types,false), {code:error});
  }
});
