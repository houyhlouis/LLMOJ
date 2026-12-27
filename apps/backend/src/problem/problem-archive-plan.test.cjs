const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { judgeTypes, hash, exportZip } = require("./archive-plan-harness.cjs");
const { describeJudgeData, judgeDataDigest } = require("./problem-judge-data-report.ts");
const { extractSafeZip } = require("../archive/safe-zip.ts");
const { types } = judgeTypes();
const files = names => names.map(filename => ({ filename, size: 1, sha256: hash("a") }));
const report = (type, info, names, submittable = true) =>
  describeJudgeData(type, info, submittable, files(names), "revision", types.type(type), true);

for (const [type, pairs] of Object.entries({
  Traditional: [["2.in", "2.out"], ["10.in", "10.out"]],
  SubmitAnswer: [["2.in", "2.out"], ["10.in", "10.out"], ["", "20.ans"]],
  Interaction: [["2.in", ""], ["10.in", ""]],
  Communication: [["2.in", ""], ["10.in", ""]]
})) test(type + " preflight follows its actual judge and reports missing assets", () => {
  const info = types.type(type).getDefaultJudgeInfo();
  const asset = { filename: "missing.cpp", language: "cpp", compileAndRunOptions: {} };
  if (type === "Interaction") info.interactor = { ...asset, interface: "stdio" };
  else if (type === "Communication") info.manager = { ...asset, interface: "run-twice" };
  else info.checker = { ...asset, type: "custom", interface: "testlib" };
  const names = ["10.in", "20.ans", "unused.txt", "2.out", "2.in", "10.out"];
  const before = structuredClone(info);
  const r = report(type, info, names, false);
  assert.deepEqual(info, before);
  assert.equal(r.baseRevision, "revision");
  assert.equal(r.totalPoints, 100);
  assert.equal(r.subtasks[0].testcasePointsTotal, 100);
  assert.deepEqual(r.subtasks[0].testcases.map(c => [c.inputFile, c.outputFile]), pairs);
  assert.ok(r.subtasks[0].testcases.every(c => c.source === "auto"));
  assert.deepEqual(r.subtasks[0].testcases.map(c => [c.inputFile, c.outputFile]),
    types.type(type).preprocessJudgeInfo(info, files(names)).subtasks[0].testcases.map(c => [c.inputFile || "", c.outputFile || ""]));
  const kind = ({ Communication: "manager", Interaction: "interactor" })[type] || "checker";
  assert.deepEqual(r.references, [{ kind, filename: "missing.cpp", exists: false }]);
  assert(r.problems.some(p => p.severity === "error"));
  assert(r.problems.some(p => p.code === "PROBLEM_NOT_SUBMITTABLE"));
  assert(r.files.unused.includes("unused.txt"));
  assert.equal(report(type, info, [...names].reverse()).digest, r.digest);
});

test("explicit scoring, all recorded asset references, validator codes and immutable draft input", () => {
  const info = { ...types.type("Traditional").getDefaultJudgeInfo(),
    extraSourceFiles: { cpp: { "a.hpp": "included.h" } },
    hiddenSamples: [{ inputFile: "h.in", outputFile: "h.out" }],
    subtasks: [{ scoringType: "GroupMin", points: 25, testcases: [{ inputFile: "z", outputFile: "a" }] },
      { scoringType: "Sum", testcases: [{ inputFile: "b", outputFile: "a", points: 40 }, { inputFile: "c", outputFile: "a" }] }] };
  const names = ["z","a","b","c","h.in","h.out","included.h","unused"];
  const r = report("Traditional", info, names);
  assert.equal(r.totalPoints, 100);
  assert.deepEqual(r.subtasks.map(s => [s.points, s.testcasePointsTotal, s.testcases.map(c => c.points)]), [[25,100,[100]],[75,100,[40,60]]]);
  assert(r.subtasks.every(s => s.testcases.every(c => c.source === "explicit")));
  assert.deepEqual(r.files.unused, ["unused"]);
  assert.deepEqual(r.references.map(a => [a.kind, a.filename, a.exists]), [["hiddenSample","h.in",true],["hiddenSample","h.out",true],["extra","included.h",true]]);
  assert.deepEqual(r.problems, []);
  info.subtasks[1].points = 30;
  assert.deepEqual(report("Traditional", info, names).problems, [{ severity: "error", code:"POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS", args:[55] }]);
  assert.notEqual(report("Traditional", info, names).digest, r.digest);
  assert.notEqual(judgeDataDigest("Traditional", info, files(names)), judgeDataDigest("Traditional", info, files(names).map(f => ({...f,sha256:hash("b")}))));
});

test("ambiguous sets and exact totals survive display truncation", () => {
  const info = types.type("Traditional").getDefaultJudgeInfo();
  const names = ["amb.in", "amb.out", "amb.ans"];
  for (let i = 0; i < 510; i++) names.push(i + ".in", i + ".out");
  const r = report("Traditional", info, names);
  assert.equal(r.truncated, true);
  assert.equal(r.subtasks[0].testcases.length, 500);
  assert.equal(r.subtasks[0].testcaseCount, 510);
  assert.equal(r.counts.testcases, 510);
  assert.equal(r.subtasks[0].testcasePointsTotal, 100);
  assert.equal(r.totalPoints, 100);
  assert.deepEqual(r.ambiguous, [{input:"amb.in",candidates:["amb.ans","amb.out"]}]);
});

test("the settings preview uses exact automatic weights and reports a decimal total for invalid drafts", () => {
  const info = {
    ...types.type("Traditional").getDefaultJudgeInfo(),
    subtasks: [{ scoringType: "Sum", testcases: [99.9, undefined].map((points, i) => ({
      inputFile: i + ".in", outputFile: i + ".out", points
    })) }]
  };
  const names = ["0.in", "0.out", "1.in", "1.out"];
  assert.deepEqual(report("Traditional", info, names).subtasks[0].testcases.map(c => c.points), [99.9, 0.1]);
  info.subtasks[0].testcases[0].points = 0.1;
  info.subtasks[0].testcases[1].points = 0.2;
  assert.equal(report("Traditional", info, names).subtasks[0].testcasePointsTotal, 0.3);
});

test("an old browser ZIP export opens, the review preserves its mapping and omits archive metadata", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zip-plan-"));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const zip = path.join(dir, "old.zip");
  await fs.writeFile(zip, await exportZip([["suite/one.in","7\n"], ["suite/one.out","8\n"], ["__MACOSX/._one.in","copy"]]));
  const legacy = await extractSafeZip(zip, path.join(dir, "old"));
  const reviewed = await extractSafeZip(zip, path.join(dir, "new"), {}, undefined, "review");
  assert.deepEqual(legacy.pairs, [{inputFile:"one.in", outputFile:"one.out"}]);
  assert.deepEqual(legacy.files.map(f => [f.archivePath,f.filename]), reviewed.files.map(f => [f.archivePath,f.filename]));
  assert.deepEqual(reviewed.skippedFiles, ["__MACOSX/._one.in"]);
  assert.equal(await fs.readFile(reviewed.files[0].path, "utf8"), "7\n");
});

test("inspect refuses an explicit ZIP needing more choices than can be displayed before storing a plan", async () => {
  const { ProblemArchivePlanService } = require("./problem-archive-plan.service.ts");
  const { config } = judgeTypes();
  const names = [];
  for (let i = 1; i <= 501; i++) names.push(i + ".in", i + ".out", i + ".ans");
  const rows = files(names).map(f => ({ ...f, archivePath:f.filename }));
  const judgeInfo = { ...types.type("Traditional").getDefaultJudgeInfo(),
    subtasks:[{scoringType:"Sum",testcases:[{inputFile:"1.in",outputFile:"1.out"}]}] };
  const current = {problem:{id:1,type:"Traditional"},files:[],unlimited:true,revision:"base",settings:{judgeInfo,submittable:true}};
  let stored = 0;
  const service = Object.assign(Object.create(ProblemArchivePlanService.prototype), {
    locks: {lock: async (_key, run) => await run()}, config, types,
    db: {transaction:async (_mode,run) => await run({insert:async () => {stored++;}})},
    contents:async (_actor,_problem,_session,run) => await run({uuid:"sealed",sha256:hash("sealed"),expiresAt:new Date(Date.now()+60000)},
      {files:rows,skippedFiles:[]}), snapshot:async () => current
  });
  const refused = await service.inspect({id:3},{problemId:1,uploadSessionId:"session"});
  assert.equal(refused.error,"TOO_MANY_AMBIGUOUS_TESTCASES");
  assert.deepEqual([refused.limit,refused.ambiguityCount,refused.largestCandidateCount],[500,501,2]);
  assert.match(refused.message,/Split the ZIP/);
  assert.equal(stored,0);
  current.settings.judgeInfo = types.type("Traditional").getDefaultJudgeInfo();
  const { plan } = await service.inspect({id:3},{problemId:1,uploadSessionId:"session"});
  assert(plan.report.problems.some(p => p.severity === "error" && p.code === "EXPLICIT_TESTCASES_REQUIRED"));
  assert.equal(plan.report.counts.ambiguous,501);
  assert.equal(plan.report.ambiguous.length,500);
  assert.equal(stored,1);
  // The extractor normally refuses case-colliding names even earlier. Exercise the display guard
  // independently for a reverse-direction detector set with one leader and 501 candidates.
  const prefix = "abcdefghi";
  const spellings = Array.from({length:501}, (_, n) =>
    [...prefix].map((ch,i) => (Math.floor(n / 2 ** i) % 2 ? ch.toUpperCase() : ch)).join("") + ".in");
  rows.splice(0, rows.length, ...files([prefix+".out", ...spellings]).map(f => ({...f,archivePath:f.filename})));
  current.problem.type = "SubmitAnswer";
  current.settings.judgeInfo = { ...types.type("SubmitAnswer").getDefaultJudgeInfo(), subtasks: [] };
  const tooManyCandidates = await service.inspect({id:3},{problemId:1,uploadSessionId:"session",replaceExisting:true});
  assert.deepEqual([tooManyCandidates.error,tooManyCandidates.ambiguityCount,tooManyCandidates.largestCandidateCount],
    ["TOO_MANY_AMBIGUOUS_TESTCASES",1,501]);
  assert.equal(stored,1);
});

test("malformed draft weights retain diagnostics and return finite numbers after a JSON round trip", () => {
  for (const weight of ["80", { toString: "bad" }, 1.7e308]) {
    for (const field of ["subtask", "testcase"]) {
      const c = { inputFile: "1.in", outputFile: "1.out" };
      const group = { scoringType: "Sum", testcases: [c] };
      (field === "subtask" ? group : c).points = weight;
      const raw = { ...types.type("Traditional").getDefaultJudgeInfo(), subtasks: [group] };
      const result = JSON.parse(JSON.stringify(report("Traditional", raw, ["1.in", "1.out"])));
      assert(result.problems.some(p => p.code === "INVALID_POINTS_" + field.toUpperCase()));
      const [subtask] = result.subtasks;
      for (const value of [result.totalPoints, subtask.points, subtask.testcasePointsTotal, subtask.testcases[0].points])
        assert(Number.isFinite(value), "a draft returned " + JSON.stringify(value));
    }
  }
});

test("1,000-case archive preflight resolves all inputs and answers independently of file order", {timeout:10000}, t=>{
  const {ProblemArchivePlanService}=require("./problem-archive-plan.service.ts");
  const service=Object.assign(Object.create(ProblemArchivePlanService.prototype),{types, config:judgeTypes().config});
  const info=types.type("Traditional").getDefaultJudgeInfo();
  const data={problem:{id:1,type:"Traditional"},files:[],unlimited:true,revision:"base",settings:{judgeInfo:info,submittable:true}};
  const names=Array.from({length:1000},(_,i)=>[i+1+".in",i+1+".out"]).flat();
  const rows=files(names).map(f=>({...f,archivePath:f.filename}));
  const start=performance.now();
  const proposal=service.proposal(data,{files:rows.reverse(),skippedFiles:[]},false);
  assert.equal(proposal.pairs.pairs.length,1000);
  for(const [i,pair] of proposal.pairs.pairs.entries())
    assert.deepEqual(pair,{inputFile:i+1+".in",outputFile:i+1+".out"});
  assert.equal(proposal.pairs.ambiguous.length,0);
  t.diagnostic(JSON.stringify({cases:1000,files:rows.length,ms:performance.now()-start,reportBytes:Buffer.byteLength(JSON.stringify(proposal.report))}));
});
