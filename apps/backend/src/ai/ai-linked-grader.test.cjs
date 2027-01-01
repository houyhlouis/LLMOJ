const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
require("../problem/archive-plan-harness.cjs");
const { AI_RUNNER_CAPABILITIES, taskCapabilityGaps } = require("@libreoj/judge-protocol");
const { parseTaskContract } = require("./ai-task-contract.ts");
const {
  hackContract,
  hackPlan,
  hackInteractor,
  hackGrader,
  hackHeader,
  hackGenerator,
  hackValidator
} = require("./adapters/apio-hack.ts");

const source =
  "Do not write main. Implement int hack(). You may call long long collisions(std::vector<long long> x). " +
  "For 8, 17 and 75 points. 500000, 1000000, 10^9, 10^18. Largest cost up to 110000 earns full credit, then use log base 50 with q - 90000.";

test("callback selection requires an explicit ABI and preserves signed scalar entry and callback signatures", () => {
  const { recognizeLinked } = require("./adapters/linked.ts");
  const { judgePreview } = require("./ai-judge-review.ts");
  assert.equal(recognizeLinked(source).kind, "apio-hack");
  assert.equal(recognizeLinked(source + " Each call to `hack()` can make a call to `collisions()`.").kind, "apio-hack");
  const text =
    "This is an interactive problem. Do not write main. Public header api.h. You must implement int solve(int n). You may call long long ask(int i, long long x).";
  const a = recognizeLinked(text);
  assert.equal(a.kind, "linked-cpp");
  assert.deepEqual(a.contract.linked.callbacks, ["ask"]);
  assert.equal(a.contract.linked.entryPoint, "solve");
  assert.match(a.grader, /const auto answer = solve\(a0\)/);
  assert.match(a.header, /long long ask\(int, long long\);/);
  assert.deepEqual(taskCapabilityGaps(parseTaskContract(a.contract), AI_RUNNER_CAPABILITIES), []);
  for (const markdown of [
    source.replace("110000", "90000"),
    text.replace("api.h", ""),
    text.replace("int n", "int* n"),
    text + " Partial credit."
  ]) {
    assert(!recognizeLinked(markdown));
    assert(judgePreview({ markdown }).gaps.includes("AI_LINKED_INTERFACE_REVIEW_REQUIRED"));
  }
});

test("admission and publication use one linked interface without generated manager, grader or scoring", async t => {
  const { dataFixture } = require("./ai-job-graph.fixture.cjs");
  const { withAiRuntime } = require("./ai-runtime.ts");
  const { planAttempt } = require("./ai-task-plan.ts");
  const f = await dataFixture(t, {
    engine: "legacy",
    protocolType: "Interaction",
    authoring: true,
    program: name => (name === "turn.std" ? '#include "hack.h"\nint hack(){return 2;}' : null),
    inspectInstallation: (info, sources) => {
      assert.deepEqual(
        info.subtasks.map(s => s.points),
        [8, 17, 75]
      );
      assert(info.subtasks.every(s => s.scoringType === "GroupMin" && s.testcases.length > 0));
      assert.equal(info.runSamples, false);
      assert.equal(info.interactor.interface, "stdio");
      assert.notEqual(info.grader.filename, info.interactor.filename);
      for (const filename of [info.interactor.filename, info.grader.filename, info.extraSourceFiles.cpp["hack.h"]]) {
        assert(sources.some(s => s.filename === filename));
      }
    }
  });
  const { job, service, config } = f;
  delete job.input.task;
  delete job.input.policy;
  Object.assign(job.input, { problemType: "Interaction", scoringPlanVersion: 2, markdown: source });
  const snapshot = {
    ...f.source,
    type: "Interaction",
    statements: [
      { locale: "en_US", title: "APIO", contentSections: [{ sectionTitle: "Description", text: source, type: "Text" }] }
    ],
    samples: [],
    judgeInfo: { timeLimit: 3000, memoryLimit: 1024 }
  };
  const phases = planAttempt({ action: "testdata", input: job.input, snapshot, config }).phases;
  assert(
    !phases.some(p => /^testdata\.(contract|plan|make|validator|interactor|grader)$/.test(p.action)),
    JSON.stringify(phases)
  );
  const problem = { id: 8, type: "Interaction" };
  delete service.ensureTaskContract;
  service.execution.availableCapabilities = async () => [AI_RUNNER_CAPABILITIES];
  await withAiRuntime(
    { ownerId: 1, claimResponse: async () => {}, admit: async () => {}, record: async () => {} },
    async () => {
      await service.ensureTaskContract(job, config, problem, snapshot);
      await service.testdata(job, { id: 1 }, problem, config, snapshot, 0, 100);
    }
  );
  assert.deepEqual(
    f.calls.map(c => c.name),
    ["turn.std"]
  );
  assert.equal(f.checks.at(-1).graderCode, hackGrader);
  assert.deepEqual(f.checks.at(-1).extraSourceFiles, { "hack.h": hackHeader });
  assert.deepEqual(f.counts(), [1, 1]);
});

test("linked contract binds roles, costs, API and aggregation to a compatible worker", () => {
  const c = parseTaskContract(hackContract);
  assert.deepEqual(taskCapabilityGaps(c, AI_RUNNER_CAPABILITIES), []);
  for (const feature of ["linkedCpp", "groupCost"]) {
    assert(taskCapabilityGaps(c, { ...AI_RUNNER_CAPABILITIES, [feature]: undefined }).length);
  }
  assert.throws(() => parseTaskContract({ ...c, linked: { ...c.linked, entryPoint: "unknown" } }));
  assert.throws(() =>
    parseTaskContract({ ...c, linked: { ...c.linked, cost: { ...c.linked.cost, maximum: 1000001 } } })
  );
  assert(taskCapabilityGaps({ ...c, linked: undefined }, AI_RUNNER_CAPABILITIES).length);
  assert.deepEqual(
    hackPlan({}).subtasks.map(({ points, scoringType }) => [points, scoringType]),
    [
      [8, "GroupMin"],
      [17, "GroupMin"],
      [75, "GroupMin"]
    ]
  );
});

const contestant = String.raw`#include "hack.h"
#include <cstdlib>
#include <numeric>
int hack() {
    static int call = 0;
    const int q = std::atoi(std::getenv(++call == 1 ? "FIRST" : "SECOND"));
    if(q==-1) collisions({1,1});
    else if(q==-2) collisions({0});
    else if(q==-3) collisions({1000000000000000001LL});
    else if(q==-4) return 0;
    else if(q==-5) {
        if(call==1 && (collisions({2,15,7,27,8,30}) != 4 || collisions({1,2,3}) != 0 ||
                        collisions({10,20,30,40,50}) != 10)) return 0;
        if(call==2 && (collisions({1,3})!=1 || collisions({2,4})!=1)) return 0;
        if(collisions({})!=0 || collisions({1,1000000000000000000LL}) != 0) return 0;
    } else if(q==-6) {
        std::vector<long long> x(500001);
        std::iota(x.begin(),x.end(),1LL);
        collisions(x);
        collisions(x);
    } else {
        std::vector<long long> x(q);
        std::iota(x.begin(),x.end(),1LL);
        auto result=collisions(x);
        if(q==1000000 && call==1 && result!=99999500000LL) return 0;
    }
    return call==1?5:2;
}`;

test(
  "compiled APIO bridge enforces each call and preserves partial scores through the last valid query",
  { timeout: 120000 },
  async t => {
    if (spawnSync("g++", ["--version"]).error) return t.skip("C++ compiler unavailable");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-linked-"));
    t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
    for (const [filename, body] of Object.entries({
      "hack.h": hackHeader,
      "grader.cpp": hackGrader,
      "interactor.cpp": hackInteractor,
      "main.cpp": contestant,
      "generator.cpp": hackGenerator,
      "validator.cpp": hackValidator
    })) {
      fs.writeFileSync(path.join(cwd, filename), body);
    }
    for (const name of ["main", "validator", "generator", "interactor"])
      execFileSync(
        "g++",
        ["-std=c++17", "-O2", name + ".cpp", ...(name === "main" ? ["grader.cpp"] : []), "-o", name],
        { cwd }
      );
    for (const group of [1, 2, 3]) {
      const make = () => execFileSync("./generator", [group + "", "1"], { cwd, input: "private test assignment\n" });
      const bytes = make();
      assert.deepEqual(bytes, make());
      assert.equal(spawnSync("./validator", [group + ""], { cwd, input: bytes }).status, 0);
      assert.notEqual(spawnSync("./validator", [(group % 3) + 1 + ""], { cwd, input: bytes }).status, 0);
      const [t, ...values] = bytes.toString().trim().split(/\s+/).map(Number);
      assert.equal(t, 10);
      assert.equal(values.pop(), group);
      assert.equal(Math.max(...values), [0, 500000, 1000000, 1000000000][group]);
    }
    for (const input of ["11\n5\n", "1\n0\n1\n", "1\n500001\n1\n", "1\n5\n1\njunk", "1\n5\n"]) {
      assert.notEqual(spawnSync("./validator", ["1"], { cwd, input }).status, 0);
    }

    async function run(first, second, group = 3) {
      fs.writeFileSync(path.join(cwd, "case"), "2\n5\n2\n" + group + "\n");
      const solver = spawn("./main", [], {
        cwd,
        timeout: 10000,
        env: { FIRST: String(first), SECOND: String(second) }
      });
      const judge = spawn("./interactor", ["case", "/dev/null"], { cwd, timeout: 10000 });
      const done = Promise.all([once(solver, "close"), once(judge, "close")]);
      for (const child of [solver, judge]) child.stdin.on("error", err => assert.equal(err.code, "EPIPE"));
      solver.stdout.pipe(judge.stdin);
      judge.stdout.pipe(solver.stdin);
      let msg = "";
      judge.stderr.on("data", chunk => {
        msg += chunk;
      });
      const [, [code, signal]] = await done;
      assert.equal(signal, null);
      if (code === 1) {
        assert.match(msg, /^wrong answer/);
        return 0;
      }
      if (code === 0) {
        assert.match(msg, /^ok/);
        return 100;
      }
      assert.equal(code, 7);
      assert.match(msg, /^points \d+\.\d+\n$/);
      return Number(msg.split(" ")[1]);
    }
    assert.equal(await run(-5, -5), 100);
    for (const bad of [-1, -2, -3, -4, -6, 1000001]) {
      assert.equal(await run(0, bad), 0);
    }
    for (const cost of [109999, 110000, 110001, 999999, 1000000]) {
      const expected = cost <= 110000 ? 100 : (100 * Math.log(1e6 / (cost - 90000))) / Math.log(50);
      const percent = await run(cost, Math.max(cost - 1, 0));
      assert(Math.abs(percent - expected) < 1e-10, [percent, expected]);
    }
    assert.equal(await run(1000000, 1000000, 1), 100);
    assert.equal(await run(1000000, 1000000, 2), 100);
    assert.equal(await run(110000, 110000), 100);
    const worst = await run(1, 999999);
    assert.equal(worst, await run(999999, 1));
    assert.equal(Math.min(worst, await run(1, 110001)), worst);
  }
);

test("confirmed linked previews preserve provenance and normalize only the known scoring expression", () => {
  const { reviewedUrl } = require("./ai-judge-review.ts");
  const { statementDigest } = require("./url-import/statement.ts");
  const { linkedStatement } = require("./adapters/linked-statement.ts");
  const { translationPlan, translateFragments } = require("./ai-translation.ts");
  const row = "| $110\\,000 < q \\leq 1\\,000\\,000$ | $75 \\cdot \\log_{50} \\left( \\frac{10^6}{x - 90000} \\right)$ |";
  const text = (sectionTitle, text) => ({type:"Text",sectionTitle,text});
  const statement = {problemType:"Interaction",samples:[],judgeInfo:{timeLimit:3000,memoryLimit:1024},localizedContents:[{
    locale:"zh_CN",title:"Hack!",contentSections:[
      text("题目背景","只允许 C++。"),text("题目描述",source),text("说明/提示",row+"\n\n```\n"+row+"\n```\n\n$x - 90000$")
    ]
  }]};
  const original = structuredClone(statement);
  const material = {statement,statementDigest:statementDigest(statement),review:{missing:["input","output"]}};
  const change = {confirmed:true,sourceDigest:material.statementDigest};
  assert.deepEqual(reviewedUrl(material,{...change,confirmed:false}).statement,original);
  const revised = reviewedUrl(material,change);
  assert.deepEqual(material.statement,original);
  assert.equal(revised.review.sourceDigest,material.statementDigest);
  assert.equal(revised.statementDigest,statementDigest(revised.statement));
  assert.notEqual(revised.statementDigest,material.statementDigest);
  const contents = revised.statement.localizedContents;
  assert.deepEqual(linkedStatement(contents),contents);
  const sections=contents[0].contentSections;
  assert.deepEqual(sections.map(s=>s.sectionTitle),["题目背景","题目描述","输入格式","输出格式","说明/提示"]);
  assert.match(sections[2].text,/hack\.h/);
  assert.match(sections[3].text,/hack\(\)/);
  assert.equal(sections[4].text,row.replace("{x -","{q -")+"\n\n```\n"+row+"\n```\n\n$x - 90000$");
  const plan=translationPlan(contents,0,"en_US");
  assert.deepEqual(plan.fragments.get("description"),[0,1]);
  const reply={locale:"en_US",title:"Hack!",description:source,input:"wrong",output:"wrong",limitsAndHints:row.replace("{x -","{q -")};
  const {content}=translateFragments(plan,reply);
  assert.match(content.contentSections[1].text,/C\+\+.*main.*hack\.h/);
  assert.match(content.contentSections[2].text,/Return the hidden bucket count/);
  const edit=reviewedUrl(material,{...change,input:"Keep this local note."});
  assert.equal(edit.statement.localizedContents[0].contentSections[2].text,"Keep this local note.");
  const unrelated=[{...contents[0],contentSections:[text("题目描述","A different task"),text("说明/提示",row)]}];
  assert.deepEqual(linkedStatement(unrelated),unrelated);
});

test("review the complete C++ interface before converting it, including unsupported result and argument types", () => {
  const { recognizeLinked } = require("./adapters/linked.ts");
  const { judgePreview } = require("./ai-judge-review.ts");
  const { resolveAiImportType } = require("./ai-import-type.ts");
  const plain = "No main. Public header api.h. You must implement int solve(int n). You may call int ask(int i).";
  for (const markdown of [
    ...[
      "unsigned int",
      "unsigned long long",
      "short int",
      "long int",
      "uint64_t",
      "std::int64_t",
      "size_t",
      "int *",
      "int &",
      "const int"
    ].map(type => plain.replace("int solve", type + " solve")),
    plain.replace("int ask", "unsigned int ask"),
    plain.replace("int i", "int unsigned"),
    plain + " You may call int64_t ask_long().",
    plain + " You may call std::optional<int> get(int i).",
    plain + " You may call Reply extra(int i);",
    plain + " You may call int **extra(int i);",
    plain.replace("int ask(int i)", "void ask(int (*fn)(int))"),
    source.replace("int hack", "unsigned int hack"),
    source.replace("long long collisions", "unsigned long long collisions"),
    source.replace("long> x", "long> &x"),
    source.replace("long> x", "long> x, int other")
  ]) {
    assert.equal(resolveAiImportType(markdown), "Interaction", markdown);
    assert.equal(recognizeLinked(markdown), undefined, markdown);
    assert(judgePreview({ markdown }).gaps.includes("AI_LINKED_INTERFACE_REVIEW_REQUIRED"), markdown);
  }
});

test("a bilingual scalar grader compiles and relays multiple signed results, parameters and a void callback", t => {
  const { recognizeLinked } = require("./adapters/linked.ts");
  const en =
    "Do not write main. Public header api.hpp. You must implement signed long long int solve(int i). " +
    "You can call long long get(int i, long long int value) and void note(int x).";
  const zh =
    "无需编写 main。头文件 api.hpp。你需要实现 long long solve(int n)。你可以调用 long long get(int n, long long x) 和 void note(int x)。";
  const adapter = recognizeLinked(en);
  assert.equal(adapter?.kind, "linked-cpp");
  assert.deepEqual(recognizeLinked(zh), adapter);
  assert.deepEqual(
    recognizeLinked(zh.replace("无需编写 main。", "").replace("你需要", "请").replace("你可以", "可以")),
    adapter
  );
  const { resolveAiImportType } = require("./ai-import-type.ts");
  const split = {
    description: "Public header api.hpp.",
    input: "You must implement long long solve(int n).",
    output: "You can call long long get(int n, long long x) and void note(int x)."
  };
  assert.equal(resolveAiImportType("", { problemType: "Traditional", localizedContents: [split] }), "Interaction");
  assert.deepEqual(recognizeLinked(Object.values(split).join("\n")), adapter);
  assert.deepEqual(recognizeLinked(en + "\n" + zh), adapter);
  assert.equal(
    adapter.header,
    "#pragma once\nlong long solve(int);\nlong long get(int, long long);\nvoid note(int);\n"
  );
  if (spawnSync("g++", ["--version"]).error) return t.skip("C++ compiler unavailable");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-callback-"));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  fs.writeFileSync(path.join(cwd, "api.hpp"), adapter.header);
  fs.writeFileSync(path.join(cwd, "grader.cpp"), adapter.grader);
  fs.writeFileSync(
    path.join(cwd, "entry.cpp"),
    '#include "api.hpp"\nsigned long long int solve(int i) { auto v = get(i, 5000000000LL); note(i); return v; }\n'
  );
  execFileSync("g++", ["-std=c++17", "grader.cpp", "entry.cpp", "-o", "test"], { cwd, timeout: 30000 });
  const run = input => execFileSync("./test", { cwd, input, encoding: "utf8", timeout: 2000 });
  assert.equal(
    run("1 -2\n-6000000000\n1\n1 7\n9000000000\n1\n0\n"),
    "1 -2 5000000000\n2 -2\n0 -6000000000\n1 7 5000000000\n2 7\n0 9000000000\n"
  );
  assert.equal(run("1 6\n12\n0\n"), "1 6 5000000000\n2 6\n");
});
