const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs/promises");
const os = require("node:os");
const execFile = require("node:util").promisify(require("node:child_process").execFile);

// Each case starts a fresh Node process and enters through main, so no test helper
// preloads UserService and accidentally changes CommonJS cycle evaluation order.
// Suppress only main's final bootstrap call: imports and decorators are real, but
// this regression never connects to a database, Redis, MinIO, or a listening port.
const inspect = String.raw`
const fs = require("node:fs"), path = require("node:path");
require("reflect-metadata");
const mode = process.argv[1];
const sourceRoot = path.resolve("dist");
const extension = ".js";
const main = path.join(sourceRoot, "main" + extension);
const gatewayFile = path.join(sourceRoot, "submission/submission-progress.gateway" + extension);
const original = require.extensions[extension];
let entrySuppressed = false, mutationApplied = false;
require.extensions[extension] = (module, filename) => {
  if (filename !== main && filename !== gatewayFile) return original(module, filename);
  let source = fs.readFileSync(filename, "utf8");
  if (filename === main) {
    const start = source.lastIndexOf("\nbootstrap().catch(");
    if (start === -1) throw Error("Cannot locate the startup-only entrypoint");
    source = source.slice(0, start);
    entrySuppressed = true;
  }
  if (filename === gatewayFile && mode === "without-forward-ref") {
    // A cyclic import: SubmissionService is still undefined when the gateway's class is defined
    const declaration = "    __param(1, (0, common_1.Inject)((0, common_1.forwardRef)(() => submission_service_1.SubmissionService))),\n";
    if (!source.includes(declaration)) throw Error("Cannot locate the known regression mutation");
    source = source.replace(declaration, "");
    mutationApplied = true;
  }
  module._compile(source, filename);
};
require(main);
const missing = [];
const inspected = new Set();
for (const module of Object.values(require.cache)) {
  if (!module.filename?.startsWith(sourceRoot + path.sep) || !module.filename.endsWith(extension)) continue;
  for (const component of Object.values(module.exports)) {
    if (typeof component !== "function" || inspected.has(component)) continue;
    const params = Reflect.getMetadata("design:paramtypes", component);
    if (!params) continue;
    inspected.add(component);
    const dependencies = [...params];
    for (const dependency of Reflect.getMetadata("self:paramtypes", component) || [])
      dependencies[dependency.index] = dependency.param;
    dependencies.forEach((dependency, index) => {
      const token = dependency?.forwardRef ? dependency.forwardRef() : dependency;
      if (token == null) missing.push({ component: component.name, index });
    });
  }
}
fs.writeFileSync(process.argv[2], JSON.stringify({ entrySuppressed, mutationApplied, checkedClasses: inspected.size, missing }), { flag: "wx" });
`;

async function inspectFreshProcess(mode) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "llmoj-import-order-"));
  try {
    const reportFile = path.join(directory, "report.json");
    await execFile(process.execPath, ["-e", inspect, mode, reportFile], {
      cwd: path.resolve(__dirname, "../.."),
      timeout: 60000
    });
    const report = JSON.parse(await fs.readFile(reportFile, "utf8"));
    assert.equal(report.entrySuppressed, true);
    assert.ok(report.checkedClasses >= 60, "must inspect the complete application import graph");
    return report;
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

// Use the emitted production graph: transpileModule can mask a missing cyclic
// runtime type with Object, so its metadata is not a substitute for a real build.
const requiresBuild = {
  skip: !require("node:fs").existsSync(path.resolve(__dirname, "../../dist/main.js")) && "needs the compiled backend (pnpm build)"
};
test("main-first production build imports resolve every constructor dependency", requiresBuild, async () => {
  assert.deepEqual((await inspectFreshProcess("compiled")).missing, []);
});

test("main-first production regression detects the omitted gateway forwardRef", requiresBuild, async () => {
  const report = await inspectFreshProcess("without-forward-ref");
  assert.equal(report.mutationApplied, true);
  assert.deepEqual(report.missing, [{ component: "SubmissionProgressGateway", index: 1 }]);
});
