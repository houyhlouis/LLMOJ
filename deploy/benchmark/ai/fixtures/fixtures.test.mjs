import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { canonicalizeAiEditorStatement } from "../../../../apps/backend/dist/ai/ai-editor-template.js";
import { parseAiImportHints } from "../../../../apps/backend/dist/ai/ai-import-hints.js";
import { resolveAiImportType } from "../../../../apps/backend/dist/ai/ai-import-type.js";
import { allocateAiTestcases } from "../../../../apps/backend/dist/ai/ai-case-allocation.js";
import { preparePlanProposal } from "../../../../apps/backend/dist/ai/ai-plan-schema.js";
import { validateAiQualityPlan } from "../../../../apps/backend/dist/ai/ai-testdata-quality.js";
import { parseTaskContract } from "../../../../apps/backend/dist/ai/ai-task-contract.js";
import { activeTutorialFacts, aiTutorialFactViolation } from "../../../../apps/backend/dist/ai/ai-tutorial-facts.js";

import { problems, problem } from "./index.mjs";
import { heldOut } from "./held-out.mjs";
import { checkFixtures } from "./check.mjs";
import { draftSetup } from "./draft.mjs";
import { prepareJob } from "../site.mjs";

test("pilot covers twelve distinct tasks, both languages and the current judge contracts", () => {
  assert.equal(problems.length, 12);
  assert.equal(new Set(problems.map(p => p.id)).size, 12);
  assert.deepEqual(new Set(problems.map(p => p.type)), new Set(["Traditional", "Interaction", "Communication"]));
  assert.deepEqual(new Set(problems.map(p => p.difficulty)), new Set(["ordinary", "difficult"]));
  assert.deepEqual(
    new Set(
      problems.map(p =>
        p.statements
          .map(s => s.locale)
          .sort()
          .join("/")
      )
    ),
    new Set(["zh_CN", "en_US", "en_US/zh_CN"])
  );
  for (const p of problems) {
    assert.ok(p.outputs.length && p.outputs.every(example => example.valid.length && example.invalid.length));
    assert.equal(resolveAiImportType(p.markdown, p.extraction, p.type), p.type);
    const { timeLimit, memoryLimit } = p.judgeInfo;
    assert.deepEqual(parseAiImportHints(p.markdown), { timeLimit, memoryLimit });
    const imported = canonicalizeAiEditorStatement(p.extraction);
    assert.equal(imported.localizedContents.length, p.statements.length);
    assert.deepEqual(imported.samples, p.samples);
    for (const locale of ["en_US", "zh_CN"]) {
      const translated = canonicalizeAiEditorStatement({
        localizedContents: [p.translation[locale]],
        samples: p.samples
      });
      assert.equal(translated.localizedContents[0].locale, locale);
      assert.equal(aiTutorialFactViolation(p.tutorial[locale], activeTutorialFacts({}, "pending", {})), null);
      assert.ok(p.tutorial[locale].includes(p.programs.std.trim()));
    }
    if (p.type === "Traditional") {
      const { plan, issues } = validateAiQualityPlan(preparePlanProposal(p.qualityPlan), p.plan.subtasks);
      assert.deepEqual(issues, []);
      assert.deepEqual(
        plan.targets.map(t => t.kind),
        p.wrong.map(w => w.kind)
      );
      assert.equal(allocateAiTestcases(p.plan.subtasks, 10, plan.targets, "coverage").count, 10);
    } else {
      assert.deepEqual(parseTaskContract(p.contract), p.contract);
      assert.deepEqual(p.extraction.protocolSampleIndices, [0]);
    }
  }
  assert.throws(() => problem("missing"));
});

test("evaluation programs and fixed witnesses stay out of scripted material", () => {
  for (const p of problems) {
    const bank = heldOut(p.id);
    assert.deepEqual(new Set(bank.programs.map(b => b.kind)), new Set(["correct", "wrong", "slow"]));
    assert.equal(bank.inputs.length, bank.outputs.length);
    assert.ok(bank.inputs.length >= 2);
    const exposed = JSON.stringify(p);
    for (const { source } of bank.programs) assert.equal(exposed.includes(JSON.stringify(source)), false, p.id);
    for (const bytes of bank.inputs) assert.equal(exposed.includes(JSON.stringify(bytes)), false, p.id);
  }
  assert.throws(() => heldOut("missing"));
});

test("only the first empty private draft insert in its creation transaction receives the fixture setting", () => {
  const setup = draftSetup();
  const runner = { isTransactionActive: true };
  const start = (isPublic = false) =>
    setup.afterInsert({
      metadata: { tableName: "problem" },
      entity: { id: 1, isPublic, type: "Traditional" },
      queryRunner: runner
    });
  const prepare = (settings = {}, queryRunner = runner) => {
    const entity = { problemId: 1, judgeInfo: { subtasks: null }, ...settings };
    setup.beforeInsert({ metadata: { tableName: "problem_judge_info" }, entity, queryRunner });
    return entity;
  };
  assert.equal(prepare().submittable, undefined);
  start(true);
  assert.equal(prepare().submittable, undefined);
  start();
  assert.equal(prepare({ problemId: 2 }).submittable, undefined);
  start();
  assert.equal(prepare({ submittable: true }).submittable, true);
  start();
  assert.equal(prepare({ judgeInfo: { subtasks: [{ testcases: [{}] }] } }).submittable, undefined);
  start();
  assert.equal(prepare({ judgeInfo: { subtasks: null, checker: { type: "custom" } } }).submittable, undefined);
  start();
  assert.equal(
    prepare({ judgeInfo: { subtasks: null, hiddenSamples: [{ inputFile: "1.in" }] } }).submittable,
    undefined
  );
  start();
  assert.equal(prepare({}, { isTransactionActive: true }).submittable, undefined);
  assert.equal(prepare().submittable, false);
  assert.equal(prepare().submittable, undefined);
  for (const finish of ["afterTransactionRollback", "afterTransactionCommit"]) {
    start();
    setup[finish]({ queryRunner: runner });
    assert.equal(prepare().submittable, undefined);
  }
});

// Use the chosen tree's real creation, import and TypeORM save paths. Capture
// bound MariaDB inserts without a server, leaving the database default intact.
async function draftHarness(tree) {
  const root = path.resolve(tree, "apps/backend");
  const require = createRequire(path.join(root, "package.json"));
  const { types } = require("./src/problem/archive-plan-harness.cjs").judgeTypes();
  const { ProblemService } = require("./dist/problem/problem.service.js");
  const { AiWorkflowService } = require("./dist/ai/ai-workflow.service.js");
  const { DataSource } = require("typeorm");
  const ds = new DataSource({
    type: "mariadb",
    database: "llmoj_dev",
    entities: [path.join(root, "dist/**/*.entity.js")]
  });
  await ds.buildMetadatas();
  const defaultValue = ds.getMetadata("problem_judge_info").findColumnWithPropertyName("submittable").default;
  assert.equal(defaultValue, true);
  // Older trees used the raw discovery result for scoring too.
  const {
    automaticAllocationSnapshot,
    automaticScoringSnapshot = automaticAllocationSnapshot,
    allocationReview
  } = require("./src/ai/ai-allocation-review.ts");
  const { decideScoring, existingScoring } = require("./src/ai/ai-judging-contract.ts");
  const { allocateAiTestcases } = require("./src/ai/ai-case-allocation.ts");
  async function create(fixture, track, initialize) {
    ds.subscribers = initialize ? [draftSetup()] : [];
    const runner = ds.createQueryRunner();
    runner.isTransactionActive = true;
    let settings;
    runner.query = async (sql, args) => {
      if (sql.startsWith("INSERT INTO `problem_judge_info`")) {
        const [problemId, serialized, submittable = defaultValue] = args;
        settings = { problemId, judgeInfo: JSON.parse(serialized), submittable };
      }
      return { records: [], raw: { insertId: 1, affectedRows: 1 }, affected: 1 };
    };
    runner.manager.findOneBy = async () => settings;
    runner.manager.update = async (_, id, changes) => Object.assign(settings, changes);
    const service = Object.assign(Object.create(ProblemService.prototype), {
      connection: { transaction: async (_, fn) => fn(runner.manager) },
      problemTypeFactoryService: types,
      localizedContentService: { createOrUpdate: async () => {} },
      problemTags: { setProblemTags: async () => {} }
    });
    const owner = { id: 1 };
    const api = async (route, data) => {
      if (route === "ai/importPreflight") return {};
      if (route === "problem/createProblem") return service.createProblem(owner, data.type, data.statement, []);
      assert.equal(route, "problem/updateProblemJudgeInfo");
      types.type(fixture.type).validateAndFilterJudgeInfo(data.judgeInfo, [], true);
      Object.assign(settings, data);
      return {};
    };
    const params = await prepareJob(api, fixture, { track, count: track === "T5" ? 100 : track === "T2" ? 5 : 10 });
    if (params.action === "import") {
      const workflow = Object.assign(Object.create(AiWorkflowService.prototype), {
        problems: service,
        roleModel: async () => structuredClone(fixture.extraction),
        coordinator: {
          assertImportAuthorization: async () => owner,
          recordAiAudit: async () => {},
          saveInTransaction: async () => {},
          checkpoint: async () => {}
        },
        installAttachment: async () => {}
      });
      await workflow.importProblem({ state: {}, input: params }, owner, {});
    }
    assert.ok(settings);
    return settings;
  }
  function inspect(fixture, { judgeInfo, submittable }) {
    const batch = fixture.type === "Traditional";
    const scoring =
      submittable && !Array.isArray(judgeInfo.subtasks)
        ? automaticScoringSnapshot(judgeInfo, [], !batch).judgeInfo
        : judgeInfo;
    const { subtasks } = fixture.plan;
    const { review } = decideScoring(existingScoring(scoring), subtasks, batch);
    return count => {
      const allocation = allocateAiTestcases(subtasks, count, batch ? fixture.qualityPlan.targets : [], "coverage");
      assert.ok(allocation.count >= count);
      return review || allocationReview(scoring, allocation);
    };
  }
  return { create, inspect };
}

test("every supported fixture, track and count has an allocation without an owner decision", async t => {
  const base = process.env.LLMOJ_BENCHMARK_BASE_TREE;
  const { create, inspect } = await draftHarness(base || path.resolve(import.meta.dirname, "../../../.."));
  const all = Array.from({ length: 996 }, (_, i) => i + 5);
  const large = all.filter(n => (n >= 100 && n <= 300) || n === 1000);
  let combinations = 0,
    defaultsBlocked = 0;
  for (const fixture of problems) {
    for (const track of ["T2", "T4", "T5", "T7", "T8", "T9"]) {
      if (track === "T2" && fixture.type !== "Traditional") continue;
      const draft = await create(fixture, track, true);
      assert.equal(draft.submittable, false);
      const check = inspect(fixture, draft);
      const original = await create(fixture, track, false);
      assert.equal(original.submittable, track === "T8" || fixture.type !== "Traditional");
      const uninitialized = inspect(fixture, original);
      let blocked = false;
      for (const count of track === "T4" ? [10, 20] : track === "T5" ? large : all) {
        assert.equal(check(count), null, fixture.id + " " + track + " " + count);
        const needsDecision = !!uninitialized(count);
        assert.equal(needsDecision, !!base && original.submittable);
        if (needsDecision) blocked = true;
        combinations++;
      }
      if (blocked) defaultsBlocked++;
    }
  }
  assert.equal(combinations, 48264);
  assert.equal(defaultsBlocked, base ? 20 : 0);
  t.diagnostic(combinations + " allocations, " + defaultsBlocked + " blocked contexts without fixture initialization");
});

test("g++ validates the standard, testlib, interactive and two-process fixtures", async () => {
  const rows = await checkFixtures(["ledger", "summit", "lantern", "relay"]);
  for (const row of rows) {
    assert.ok(row.programs >= 11);
    assert.ok(row.legal > 12);
    assert.ok(row.illegal >= 6);
    assert.equal(row.wrongRejected, 2);
    assert.ok(row.comparisons > 40);
    assert.ok(row.outputTests >= 5);
  }
});
