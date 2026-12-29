// Isolate authorship. All three paths use the same solution coordinator, checks, runner and seal.
const { setup, submit, sha } = require("../../../apps/backend/src/ai/ai-solution.fixture.cjs");
const { Authors } = require("../../../apps/backend/src/ai/agent/author.ts");
const { GraphRun } = require("../../../apps/backend/src/ai/graph/engine.ts");
const { NodeRunner } = require("../../../apps/backend/src/ai/graph/runner.ts");
const { generateRoleText, SYSTEM } = require("../../../apps/backend/src/ai/graph/text-port.ts");
const { withWorkflowModels } = require("../../../apps/backend/src/ai/ai-model-policy.ts");
const { taskSpecification } = require("../../../apps/backend/src/ai/model/context.ts");
const { EMPTY_HEAD } = require("../../../apps/backend/src/ai/operation/job-lock.ts");
const provider = require("../../../apps/backend/src/ai/ai-provider.ts");

const prompts = {
  std: "Produce a C++17 solution, an explanation and its complexity as a JSON object.",
  oracle: "Independently derive a simple exact C++17 oracle for small inputs. Return only source.",
  validator: "Write the strict C++17 input validator. Read all stdin and exit zero only on valid inputs.",
  "small-make": "Write a deterministic small C++17 generator using the subtask and scenario arguments."
};
const roleName = { std: "solution", validator: "validator", oracle: "oracle", "small-make": "small-generator" };

// Fixed data workflows do not have a standalone solution entry point. Limit the control to the four
// pertinent role calls, using its regular serial dispatch or independent graph operations.
function control(f, arm, answers, measure) {
  // Model the row lock in the single-process SQL double. Dispatch work stays outside the transaction.
  let tail = Promise.resolve();
  for (const db of [f.db, f.db.manager]) {
    const transaction = db.transaction;
    db.transaction = (...args) => {
      const next = tail.then(() => transaction(...args));
      tail = next.catch(() => {});
      return next;
    };
  }
  const original = provider.generateText;
  const { run, startPair } = Authors.prototype;
  // These controls supply all drafts in run(). Starting the paired turns
  // as well would pay for two extra drafts and move the workspace head.
  Authors.prototype.startPair = async () => {};
  provider.generateText = async (model, system, prompt) => {
    const role = Object.keys(prompts).find(k => prompt.startsWith(prompts[k]));
    if (!role) throw new Error("Unexpected role");
    const content =
      role === "std"
        ? JSON.stringify({ solution: answers.std, explanation: answers.explanation, complexity: answers.complexity })
        : answers[role];
    measure(
      role,
      {
        ...provider.modelParameters(model),
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt }
        ]
      },
      content
    );
    return content;
  };
  Authors.prototype.run = async function (by, fault) {
    if (fault) throw new Error("Unscripted correction");
    const { session: s, model } = await this.session(by);
    const { job } = s;
    const runner = new NodeRunner(s.db, f.files, job, job.input.task.budget.storedBytes, s.authorize);
    const graph = arm === "graph" ? new GraphRun(runner) : null;
    const roles = by === "solver" ? ["std"] : ["oracle", "small-make", "validator"];
    const spec = taskSpecification(f.problem, { contract: job.input.task.contract });
    const dispatch = async () => {
      if (graph && by === "solver") {
        const plan = await graph.value("plan", "plan", Buffer.from(spec), [{ purpose: "source", input: graph.source }]);
        await graph.value("quality-plan", "plan", Buffer.from(JSON.stringify(job.input.task.obligations)), [
          { purpose: "plan", input: plan }
        ]);
      }
      const call = role => generateRoleText("testdata." + role, model, SYSTEM, prompts[role] + "\nProblem: " + spec);
      if (graph) return Promise.all(roles.map(call));
      const values = [];
      for (const role of roles) values.push(await call(role));
      return values;
    };
    const outputs = await withWorkflowModels(
      job,
      { llm: model },
      async () => {},
      () => (graph ? graph.run(dispatch) : dispatch())
    );
    const candidate = by === "solver" ? JSON.parse(outputs[0]) : null;
    const files = [];
    const { ref: proposal } = await runner.execute(
      {
        name: "proposal." + by,
        kind: "tool",
        role: "proposal",
        basis: by,
        parents: [{ purpose: "source", input: { ref: job.input.task.source } }]
      },
      async lease => {
        for (const [index, key] of roles.entries()) {
          const role = roleName[key];
          const name = "src/" + (by === "solver" ? "" : "independent-") + role + ".cpp";
          const { ref } = await runner.artifacts.put(
            lease,
            {
              name,
              role,
              origin: "model",
              visibility: by === "solver" ? "development" : "independent",
              parents: [],
              expiresAt: null
            },
            Buffer.from(candidate?.solution ?? outputs[index])
          );
          files.push({ author: by, name, role, ref });
        }
        return { bytes: Buffer.from(JSON.stringify(files)) };
      }
    );
    return {
      head: EMPTY_HEAD,
      files,
      proposal,
      explanation: candidate?.explanation,
      complexity: candidate?.complexity
    };
  };
  return () => {
    provider.generateText = original;
    Authors.prototype.startPair = startPair;
    Authors.prototype.run = run;
  };
}

async function runTrial({ problem, modelName, arm, answers, measure, prepare, strict }) {
  const cleanup = [];
  const t = { after: fn => cleanup.unshift(fn) };
  try {
    const f = await setup(t, { problem, modelName });
    if (arm === "agent") {
      f.respond = ({ by, context, notice }) => {
        if (notice) throw new Error("Unscripted correction");
        const files =
          by === "solver"
            ? { solution: answers.std }
            : { oracle: answers.oracle, validator: answers.validator, "small-generator": answers["small-make"] };
        const action = submit(context.workspaceHead, files);
        action.args.explanation =
          by === "solver" ? answers.explanation : "Compare with a direct computation on the small domain.";
        action.args.complexity = by === "solver" ? answers.complexity : "Exhaustive on small inputs";
        return action;
      };
      f.measure = (by, body, value) => measure(by === "solver" ? "std" : "oracle", body, value);
    } else cleanup.unshift(control(f, arm, answers, measure));
    prepare(f.calls);
    const inputs = [];
    f.calls.onLaunch = (name, input, options) => inputs.push(sha(JSON.stringify([name, input, options.parameters])));
    const start = performance.now();
    let error = null;
    try {
      await f.run();
    } catch (e) {
      if (strict && e.code !== "AI_REVIEW_REQUIRED") throw e;
      error = e.code === "AI_REVIEW_REQUIRED" ? "review" : "failed";
    }
    const elapsedMs = performance.now() - start;
    const report = f.job.state.solutionResult ? f.result() : null;
    const mismatch =
      report?.checks.some(
        check =>
          check.kind === "minimize_failure" &&
          check.receipt.outcome === "fail" &&
          JSON.parse(f.read(check.report)).report.failure?.verdict === "mismatch"
      ) ?? false;
    const accepted =
      !error && report?.outcome.verdict === "passed" && report.assurance === "independent-small" && !!report.accepted;
    return {
      elapsedMs,
      accepted,
      mismatch,
      executionDigest: sha(JSON.stringify([inputs, f.calls.compiled.map(sha).sort(), f.job.input.policy.profiles])),
      verdict: report?.outcome.verdict ?? error,
      checked: report?.differential?.checked ?? 0,
      samples: report?.samples ?? 0,
      solution: accepted ? f.read(report.accepted) : null,
      operations: f.calls.requests.map(r => [r.development.kind, r.development.count]),
      builds: f.calls.compiled.length,
      launches: f.calls.executed.length
    };
  } finally {
    for (const clean of cleanup) await clean();
  }
}
module.exports = { runTrial };
