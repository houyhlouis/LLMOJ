// This module is safe to load on the scripted provider. The independent
// evaluation bank and digest generator live outside its import graph.
import { sequences } from "./sequences.mjs";
import { structured } from "./structured.mjs";
import { protocols } from "./protocol.mjs";

function localized(locale, [title, description, input, output, limitsAndHints]) {
  return { locale, title, description, input, output, limitsAndHints };
}

function markdown({ locale, title, description, input, output, limitsAndHints }) {
  const headings =
    locale === "zh_CN" ? ["输入格式", "输出格式", "数据范围与提示"] : ["Input", "Output", "Limits and hints"];
  return [
    "# " + title,
    description,
    "## " + headings[0],
    input,
    "## " + headings[1],
    output,
    "## " + headings[2],
    limitsAndHints
  ].join("\n\n");
}

function build(spec) {
  const { id, difficulty = "ordinary", type = "Traditional", communicationMode, contract, grader } = spec;
  const translation = { en_US: localized("en_US", spec.en), zh_CN: localized("zh_CN", spec.zh) };
  const statements = spec.locales.map(locale => translation[locale]);
  const samples = [{ inputData: spec.sample, outputData: spec.answer }];
  const judgeInfo = { timeLimit: 1000, memoryLimit: 256, fileIo: null };
  const sampleText = statements[0].locale === "zh_CN" ? ["样例输入", "样例输出"] : ["Sample input", "Sample output"];
  const source = [
    ...statements.map(markdown),
    "## " + sampleText[0],
    "```\n" + spec.sample + "```",
    "## " + sampleText[1],
    "```\n" + spec.answer + "```",
    "Time limit: 1000 ms\nMemory limit: 256 MiB"
  ].join("\n\n");
  const extraction = {
    problemType: type,
    communicationMode,
    protocolSampleIndices: type === "Traditional" ? [] : [0],
    localizedContents: statements,
    samples,
    sourceTags: [],
    judgeInfo: { ...judgeInfo, fileIoEvidence: "" }
  };
  const [family, algorithm, reason, construction] = spec.defect;
  const wrong = [
    { family, kind: "wrong", algorithm, reason, construction, source: spec.wrong },
    {
      family: "complexity",
      kind: "slow",
      algorithm: spec.complexity,
      reason: "Worst-case work exceeds the time limit at the full bound",
      construction: spec.stressReason || "Maximum size with the worst-case order",
      source: spec.slow
    }
  ];
  const plan = {
    subtasks: spec.subtasks || [{ id: 1, points: 100, constraints: spec.en[4], coverage: spec.coverage || [] }],
    needsSpj: !!spec.checker,
    spjReason: spec.checker ? "Several different endpoint pairs can be optimal." : "",
    caseSensitive: true,
    outputComparison: "tokens",
    timeLimitMs: judgeInfo.timeLimit,
    memoryLimitMiB: judgeInfo.memoryLimit,
    fileIo: null,
    ...spec.protocol,
    communicationMode
  };
  const qualityPlan = {
    version: 1,
    correctAlgorithms: spec.methods.slice(0, 2),
    oracleMethod: spec.methods[2],
    smallInputStrategy:
      spec.smallStrategy || "Use at most ten items, including singleton, extreme values, repeats and varying order.",
    targets: wrong.map(({ kind, algorithm, reason, construction }, i) => ({
      id: "defect_" + i,
      kind,
      algorithm,
      reason,
      subtasks: kind === "slow" ? [plan.subtasks.at(-1).id] : plan.subtasks.map(s => s.id),
      construction
    }))
  };
  const programs = {
    make: spec.make,
    validator: spec.validator,
    std: spec.std,
    "small-make": spec.smallMake,
    oracle: spec.oracle,
    alternative: spec.alternative,
    challenge: spec.wrong,
    ...(spec.checker ? { checker: spec.checker } : {}),
    ...(spec.interactor ? { interactor: spec.interactor } : {}),
    ...(spec.manager ? { manager: spec.manager } : {})
  };
  const code = "\n\n```cpp\n" + spec.std.trim() + "\n```";
  const tutorial = { en_US: spec.proof[0] + code, zh_CN: spec.proof[1] + code };
  const tags = [{ id: null, en_US: spec.tag[0], zh_CN: spec.tag[1] }];
  const legal = [...new Set([spec.sample, ...spec.legal])];
  const illegal = [
    ...new Set(["", "a\n", "+-1\n", "999999999999999999999999999\n", spec.sample + "42\n", ...spec.illegal])
  ];
  return {
    id,
    difficulty,
    type,
    communicationMode,
    markdown: source,
    statements,
    samples,
    judgeInfo,
    extraction,
    translation,
    tags,
    tutorial,
    plan,
    qualityPlan,
    contract,
    programs,
    grader,
    wrong,
    legal,
    illegal,
    outputs: spec.outputs || [
      {
        input: spec.sample,
        valid: [spec.answer, "\t" + spec.answer.trim() + " \r\n"],
        invalid: ["", spec.answer + "42\n", "0" + spec.answer]
      }
    ]
  };
}

export const problems = [...sequences, ...structured, ...protocols].map(build);

export function problem(id) {
  const found = problems.find(p => p.id === id);
  if (!found) throw new Error("Unknown benchmark problem");
  return found;
}
