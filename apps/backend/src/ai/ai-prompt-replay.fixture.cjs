/* Version 1. Offline request recorder. Run directly with node --test; no database, judge, HTTP or paid provider. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2019,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
      }
    }).outputText,
    filename
  );
const { aiServices } = require("./ai-test-services.cjs");
const { qualityState } = require("./ai-quality.fixture.cjs");
const provider = require("./ai-provider.ts");
const constraints = "Read two integers a,b with -1000000000 <= a,b <= 1000000000. Output the exact integer a+b.";
const sentinel = "PRIVATE_SENTINEL";
const services = () =>
  aiServices(
    { getRepository: () => ({ find: async () => [] }) },
    {},
    {},
    { userHasPrivilege: async () => true, permissionDecision: async () => true },
    { getProblemFiles: async () => [] },
    {},
    {}
  );
function snapshot(variant) {
  const type = variant === "interaction" ? "Interaction" : "Traditional";
  const text =
    type === "Interaction"
      ? "Guess a hidden integer in [1,100] with at most 7 comparison queries. Flush each query."
      : constraints;
  const en = {
    locale: "en_US",
    title: type === "Interaction" ? "Guess" : "Addition",
    contentSections: [
      { type: "Text", sectionTitle: "Description", text: text + (variant === "long" ? "x".repeat(4096) : "") }
    ]
  };
  return {
    type,
    id: sentinel,
    ownerId: sentinel,
    statements:
      variant === "bilingual"
        ? [
            en,
            {
              locale: "zh_CN",
              title: "相加",
              contentSections: [
                { type: "Text", sectionTitle: "题目描述", text: "输入 $a,b$，满足 $-10^9 \\le a,b \\le 10^9$，求和。" }
              ]
            }
          ]
        : [en],
    samples: [{ inputData: "1 2", outputData: "3" }],
    judgeInfo: {
      timeLimit: 1000,
      memoryLimit: 256,
      fileIo: null,
      hiddenSamples: [{ inputFile: sentinel + ".in", outputFile: sentinel + ".out" }]
    }
  };
}
function stopped() {
  throw Error("FIXTURE_STOP");
}
function generationFixture(variant, features) {
  const source = snapshot(variant);
  const svc = services();
  const job = {
    id: "recorder",
    input: { count: variant === "300" ? 300 : 10, features },
    state: { completed: [] },
    progress: 0
  };
  const plan = {
    subtasks: [
      { id: 1, points: 100, constraints: "All legal inputs", coverage: ["minimum", "maximum", "mixed signs"] }
    ],
    needsSpj: false,
    spjReason: "Exact token",
    caseSensitive: true,
    outputComparison: "tokens",
    timeLimitMs: 1000,
    memoryLimitMiB: 256,
    fileIo: null,
    ...(variant === "interaction"
      ? { protocolInputFormat: "One hidden integer", protocolDescription: "At most seven flushed comparisons" }
      : {})
  };
  const quality = qualityState().qualityPlan;
  quality.targets.push({
    ...quality.targets[0],
    id: "misses_negative",
    reason: "Drops the negative operand",
    algorithm: "Assume an operand is positive",
    construction: "Include a negative second operand"
  });
  svc.checkpoint = async (j, step, progress) => Object.assign(j, { step, progress });
  svc.runGenerationSandbox = stopped;
  svc.prepareSampleFiles = async () => ({ files: [], directory: null });
  async function run() {
    const calls = [];
    const old = provider.generateText;
    provider.generateText = async (_config, system, prompt) => {
      const role = prompt.startsWith("Design a test-data plan")
        ? "plan"
        : prompt.startsWith("Independently analyze")
          ? "quality-plan"
          : prompt.match(/^Generate ONLY ([\w-]+)\.cpp/)?.[1];
      assert(role, "unknown dispatch");
      calls.push({ role, bytes: Buffer.byteLength(system) + Buffer.byteLength(prompt), prompt, system });
      return role === "plan"
        ? JSON.stringify(plan)
        : role === "quality-plan"
          ? JSON.stringify(quality)
          : "int main(){return 0;}";
    };
    try {
      await assert.rejects(
        svc.testdata(
          job,
          { id: 1 },
          { id: 1, type: source.type },
          { llm: { type: "chat", structuredOutput: "json_schema" } },
          source,
          0,
          100
        ),
        /FIXTURE_STOP/
      );
    } finally {
      provider.generateText = old;
    }
    return calls;
  }
  return { run, job, svc, source, plan, quality };
}
module.exports = { constraints, sentinel, snapshot, services, generationFixture };
