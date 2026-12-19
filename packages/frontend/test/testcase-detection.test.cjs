// Run with: node --test packages/frontend/test/testcase-detection.test.cjs
// Roadmap F10: the judge settings editor finds the same test cases whatever order the files come in, by the rule
// it shares with the backend, and asks instead of guessing when files can be paired in more than one way.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");
const { componentHarness } = require("./helpers/component-harness.cjs");

const src = path.join(__dirname, "../src");
const common = "pages/problem/judge-settings/common";
const plain = value => JSON.parse(JSON.stringify(value));
// Every order of a few names
const orders = list =>
  list.length < 2
    ? [list]
    : list.flatMap((item, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map(rest => [item, ...rest]));
const file = filename => ({ uuid: filename, filename, size: 1 });

const modules = new Map();
function load(filename) {
  if (modules.has(filename)) return modules.get(filename).exports;
  const module = { exports: {} };
  modules.set(filename, module);
  vm.runInNewContext(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
    }).outputText,
    {
      module,
      exports: module.exports,
      require(name) {
        if (name.startsWith("@judge-protocol/"))
          return load(path.join(src, "../../judge-protocol/src", `${name.slice("@judge-protocol/".length)}.ts`));
        throw new Error(`Unexpected import ${name}`);
      }
    },
    { filename }
  );
  return module.exports;
}
const { detectTestcases, sortByFilename } = load(path.join(src, common, "detect-testcases.ts"));
const { matchFilenames } = load(path.join(src, common, "match-filenames.ts"));

// What each problem type's editor passes
const traditional = { enableInputFile: true, enableOutputFile: true },
  interaction = { enableInputFile: true, enableOutputFile: false },
  submitAnswer = { enableInputFile: "optional", enableOutputFile: true };
const detect = (names, options) => plain(detectTestcases(names.map(file), options));

test("detected test cases don't depend on the order of the files", () => {
  for (const names of orders(["x.in", "x.out", "x2.in", "x2.ans", "x10.in", "x10.out"])) {
    const { pairing } = detect(names, traditional);
    assert.deepEqual(pairing.pairs, [
      { inputFile: "x.in", outputFile: "x.out" },
      { inputFile: "x2.in", outputFile: "x2.ans" },
      { inputFile: "x10.in", outputFile: "x10.out" }
    ]);
    assert.deepEqual(pairing.ambiguous, []);
  }
});

test("an input with two answers is a question, not a guess", () => {
  const keys = new Set();
  for (const names of orders(["x.in", "x.ans", "x.out", "y.in", "y.out"])) {
    const { pairing, key } = detect(names, traditional);
    assert.deepEqual(pairing.pairs, [{ inputFile: "y.in", outputFile: "y.out" }]);
    assert.deepEqual(
      pairing.ambiguous.map(({ file, candidates }) => [file, candidates]),
      [["x.in", ["x.ans", "x.out"]]]
    );
    keys.add(key);
  }
  assert.equal(keys.size, 1, "the same files keep the choices made so far");
});

test("answers that a problem type doesn't use leave nothing to choose", () => {
  for (const names of orders(["x.in", "x.ans", "x.out", "y.in"]))
    assert.deepEqual(detect(names, interaction).pairing, {
      pairs: [{ inputFile: "x.in" }, { inputFile: "y.in" }],
      ambiguous: [],
      unpairedInputs: ["x.in", "y.in"],
      unpairedOutputs: []
    });
  // Answer files stand alone where the input is optional
  assert.deepEqual(detect(["1.out", "2.out", "2.in"], submitAnswer).pairing.pairs, [
    { outputFile: "1.out" },
    { inputFile: "2.in", outputFile: "2.out" }
  ]);
});

test("generated and sample files aren't detected", () => {
  const id = "01234567-0123-0123-0123-0123456789ab",
    managed = `ai-managed-${id}-1`,
    sample = `sample-managed-${id}-1`;
  assert.deepEqual(detect([`${managed}.in`, `${managed}.out`, `${sample}.in`, `${sample}.out`], traditional).pairing, {
    pairs: [],
    ambiguous: [],
    unpairedInputs: [],
    unpairedOutputs: []
  });
});

test("regular expressions pair each input with the one answer whose captured text is equal", () => {
  const names = ["a2.in", "a10.in", "a2.out", "a10.ans", "b.in", "c.out"];
  for (const order of [names, [...names].reverse()])
    assert.deepEqual(plain(matchFilenames(order, /^(.*)\.in$/, /^(.*)\.(?:out|ans)$/)), {
      pairs: [
        ["a2.in", "a2.out"],
        ["a10.in", "a10.ans"]
      ],
      ambiguous: []
    });
  assert.deepEqual(plain(matchFilenames(names, /^(.*)\.in$/, null).pairs), [
    ["b.in", null],
    ["a2.in", null],
    ["a10.in", null]
  ]);
});

test("regular expressions that match several ways add nothing for those files", () => {
  for (const names of orders(["1.in", "1.out", "1.ans", "2.in", "2.out"])) {
    const match = plain(matchFilenames(names, /^(\d+)\.in$/, /^(\d+)\.(?:out|ans)$/));
    assert.deepEqual(match.pairs, [["2.in", "2.out"]]);
    assert.deepEqual(match.ambiguous, [["1.in", ["1.ans", "1.out"]]]);
  }
  // One answer that two inputs match
  const match = plain(matchFilenames(["a-1.in", "b-1.in", "1.out"], /-(\d+)\.in$/, /^(\d+)\.out$/));
  assert.deepEqual(match.pairs, []);
  assert.deepEqual(match.ambiguous, [
    ["a-1.in", ["1.out"]],
    ["b-1.in", ["1.out"]]
  ]);
});

test("regular expressions without usable capturing groups say so", () => {
  assert.deepEqual(plain(matchFilenames(["1.in", "1.out"], /\.in$/, /\.out$/).groups), { input: 0, output: 0 });
  assert.deepEqual(plain(matchFilenames(["1.in", "1.out"], /^(.*)\.in$/, /^(.)(.*)\.out$/).groups), {
    input: 1,
    output: 2
  });
  assert.equal(matchFilenames(["1.in"], /^(.*)\.in$/, /\.out$/).groups, undefined, "no answer file matches yet");
});

test("sorting puts test cases in the order of detection, those without files last", () => {
  for (const names of orders(["x.in", "x2.in", "x2-1.in", "x10.in", null]))
    assert.deepEqual(
      plain(sortByFilename(names.map(inputFile => ({ inputFile, outputFile: inputFile && "z.out" })))).map(
        testcase => testcase.inputFile
      ),
      ["x.in", "x2.in", "x2-1.in", "x10.in", null]
    );
  // Submitted answers may have no input
  assert.deepEqual(
    plain(sortByFilename([{ outputFile: "10.out" }, { inputFile: "", outputFile: "9.out" }])).map(t => t.outputFile),
    ["9.out", "10.out"]
  );
});

function chooser(names, options = traditional) {
  const chosen = [];
  const h = componentHarness(`${common}/AmbiguousTestcases.tsx`, {
    localize: (id, values) => (values ? `${id} ${JSON.stringify(values)}` : id),
    props: { ...detectTestcases(names.map(file), options), onChoose: pairs => chosen.push(plain(pairs)) }
  });
  const use = p => p.content === ".subtasks.ambiguous.use";
  return {
    ...h,
    chosen,
    dropdowns: () => h.all(node => node.type === h.widgets.Dropdown).map(node => node.props),
    async choose(filename, value) {
      const dropdown = this.dropdowns().find(p => p["aria-label"].includes(`"${filename}"`));
      dropdown.onChange(null, { value });
      await h.settle();
    },
    kinds: () =>
      h.all(node => node.type === h.widgets.Button && node.props.size === "mini").map(node => node.props.content),
    ready: () => !h.find("Button", use).props.disabled,
    use: () => h.click("Button", use)
  };
}

test("each file needs an answer before the test cases are used", async () => {
  const h = chooser(["2.in", "2.out", "10.in", "10.ans", "10.out", "1.in", "1.ans", "1.out"]);
  assert.deepEqual(
    h.dropdowns().map(p => plain(p.options.map(option => option.value))),
    [
      ["1.ans", "1.out", ""],
      ["10.ans", "10.out", ""]
    ]
  );
  assert.equal(h.ready(), false);
  await h.choose("10.in", "10.out");
  assert.equal(h.ready(), false);
  await h.choose("1.in", "1.ans");
  assert.equal(h.ready(), true);
  await h.use();
  assert.deepEqual(h.chosen, [
    [
      { inputFile: "1.in", outputFile: "1.ans" },
      { inputFile: "2.in", outputFile: "2.out" },
      { inputFile: "10.in", outputFile: "10.out" }
    ]
  ]);
});

test("one kind of answer file can be chosen for all", async () => {
  const h = chooser(["1.in", "1.ans", "1.out", "2.in", "2.ans", "2.out"]);
  assert.deepEqual(
    h.kinds(),
    [".ans", ".out"].map(extension => `.subtasks.ambiguous.choose_for_all ${JSON.stringify({ extension })}`)
  );
  await h.click("Button", p => p.content?.includes(".out"));
  assert.deepEqual(
    h.dropdowns().map(p => p.value),
    ["1.out", "2.out"]
  );
  await h.use();
  assert.deepEqual(h.chosen[0], [
    { inputFile: "1.in", outputFile: "1.out" },
    { inputFile: "2.in", outputFile: "2.out" }
  ]);
  // Not where some set has no such file, or two of them
  assert.deepEqual(chooser(["1.in", "1.ans", "1.out", "2.in", "2.out", "2.OUT"]).kinds(), []);
});

test("a test case can be left out, but not all of them", async () => {
  const h = chooser(["1.in", "1.ans", "1.out", "2.in", "2.out"]);
  await h.choose("1.in", "");
  await h.use();
  assert.deepEqual(h.chosen, [[{ inputFile: "2.in", outputFile: "2.out" }]]);

  const none = chooser(["1.in", "1.ans", "1.out"]);
  await none.choose("1.in", "");
  assert.equal(none.ready(), false);
});

test("answer files that lead choose their input, or are left out", async () => {
  const h = chooser(["1.in", "1.ans", "1.out", "2.out"], submitAnswer);
  assert.deepEqual(
    h.dropdowns().map(p => plain(p.options.map(option => option.value))),
    [
      ["1.in", ""],
      ["1.in", ""]
    ]
  );
  await h.click("Button", p => p.content?.includes('".ans"'));
  await h.use();
  assert.deepEqual(h.chosen, [[{ inputFile: "1.in", outputFile: "1.ans" }, { outputFile: "2.out" }]]);
});

function editor(names, judgeInfo = { subtasks: null }, options = traditional) {
  const updates = [];
  const h = componentHarness(`${common}/SubtasksEditor.tsx`, {
    dialogs: true,
    localize: (id, values) => (values ? `${id} ${JSON.stringify(values)}` : id),
    props: {
      options: { enableTimeMemoryLimit: true, enableUserOutputFilename: false, ...options },
      judgeInfo,
      testData: names.map(file),
      pending: false,
      onUpdateJudgeInfo: value => updates.push(plain(value))
    },
    deps: {
      uuid: { v4: () => "uuid" },
      "immutability-helper": require("immutability-helper"),
      "./TestDataFileSelector": { __esModule: true, default: { name: "TestDataFileSelector" } }
    }
  });
  return { ...h, updates };
}

test("the editor shows what is detected for sure, and stores the choices as explicit test cases", async () => {
  const h = editor(["2.in", "2.out", "1.in", "1.ans", "1.out"]);
  const chooser = h.all(node => node.props?.onChoose)[0];
  assert.deepEqual(plain(chooser.props.pairing.ambiguous.map(({ file }) => file)), ["1.in"]);
  chooser.props.onChoose([
    { inputFile: "1.in", outputFile: "1.out" },
    { inputFile: "2.in", outputFile: "2.out" }
  ]);
  assert.deepEqual(h.updates, [
    {
      subtasks: [
        {
          uuid: "uuid",
          scoringType: "Sum",
          testcases: [
            { uuid: "uuid", inputFile: "1.in", outputFile: "1.out" },
            { uuid: "uuid", inputFile: "2.in", outputFile: "2.out" }
          ],
          dependencies: []
        }
      ]
    }
  ]);
  assert.equal(editor(["1.in", "1.out"]).all(node => node.props?.onChoose).length, 0);
  // Explicit test cases keep what they name
  const explicit = { subtasks: [{ uuid: "s", scoringType: "Sum", testcases: [], dependencies: [] }] };
  assert.equal(editor(["1.in", "1.ans", "1.out"], explicit).all(node => node.props?.onChoose).length, 0);
});
