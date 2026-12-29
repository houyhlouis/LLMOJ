import { headers, main, validator } from "./fixtures/builders.mjs";
import { protocolProposal } from "./protocol.mjs";
// Only material available on the authoring side of a fixture belongs here.
const examples = {
  ledger: ["1\n1\n", "1\n", "0\n", "There must be at least one transaction."],
  pairs: ["1\n1\n", "0\n", "0\n", "The sequence must be nonempty."],
  weave: ["1\n1\n", "1\n", "1\n0\n", "Thickness must be positive."],
  cairns: ["1\n1\n", "1\n", "0\n", "There must be a cairn."],
  signal: ["1\n1\n", "0\n", "1\n-1\n", "Arrival times are nonnegative."],
  summit: ["3\n2 -2 2\n", "1 1\n", "0\n", "The walk must be nonempty."],
  interval: ["0 0 1\n", "1\n", "8 7 4\n", "The right endpoint cannot precede the left."],
  transit: ["2 0\n", "-1\n", "2 1\n1 1 5\n", "A road cannot connect a vertex to itself."],
  ferry: ["1 1\n1\n", "1\n", "3 4\n1 1 1\n", "Crossings cannot exceed the crate count."],
  reservoir: ["1 1\n2 1 1\n", "0\n", "1 1\n1 1 1\n", "At least one request is required."]
};

// Encode only exact matches for the templates offered by the authoring
// endpoint. The byte-for-byte expanded program is checked by the kit.
export function blockReply(value) {
  const { files } = value.args;
  if (!files || !Object.keys(files).length) return value;
  const entries = Array.isArray(files) ? files.map(file => [file, "code"]) : Object.keys(files).map(k => [files, k]);
  const blocks = [];
  for (const [file, key] of entries) {
    const source = file[key];
    const testlib = '#include "testlib.h"\n';
    const gen = source.startsWith(testlib);
    const raw = gen ? source.slice(testlib.length) : source;
    const prefix = main("").split("\n    return 0;")[0];
    const validation = raw.slice(
      validator("").split("\n    cin >> ws;")[0].length,
      -"\n    cin >> ws;\n    ensure(cin.eof());\n    return 0;\n}\n".length
    );
    const body = raw.slice(prefix.length, -"\n    return 0;\n}\n".length);
    if ((file.name === "validator" || key === "validator") && validator(validation) === source) {
      blocks.push(validation);
      file[key] = "@ints";
    } else if (main(body) === raw) {
      blocks.push(body);
      file[key] = gen ? "@gen" : "@main";
    } else if (source.startsWith(headers)) {
      blocks.push(source.slice(headers.length));
      file[key] = "@cpp";
    } else {
      blocks.push(source);
      file[key] = "@raw";
    }
  }
  return [JSON.stringify(value), ...blocks].join("\n@@\n") + "\n@@end";
}

export function proposal(fixture, messages, seeded) {
  const states = messages.flatMap(m => {
    if (typeof m.content !== "string" || !m.content.startsWith("{")) return [];
    try {
      return [JSON.parse(m.content)];
    } catch {
      return [];
    }
  });
  const state = states.find(x => (x?.workspaceHead || x?.instructions) && x.role && x.goal);
  if (!state) return null;
  const { role, workspaceHead: manifest, goal } = state;
  const { programs: p, qualityPlan: q } = fixture;
  const envelope = (role, args) => ({
    role,
    value: {
      type: "tool",
      name: "submit_artifacts",
      callId: "propose_" + role,
      args: { ...(manifest && { manifest }), ...args }
    }
  });
  if (fixture.type !== "Traditional" && messages.some(m => /Protocol (goal |controls\.)/.test(m.content)))
    return protocolProposal(fixture, states, messages, seeded, envelope);
  if (goal === "solve")
    return envelope(role === "solver" ? "std" : "oracle", {
      explanation: role === "solver" ? q.correctAlgorithms[0] : q.oracleMethod,
      complexity: role === "solver" ? q.correctAlgorithms[0] : q.smallInputStrategy,
      files:
        role === "solver"
          ? { solution: p.std }
          : { oracle: p.oracle, "small-generator": p["small-make"], validator: p.validator }
    });
  const author = messages
    .map(m => m.content)
    .join("\n")
    .match(/Verification proposal (solution|alternative|oracle|generator|targets)\./)?.[1];
  if (!author || !["data", "strengthen", "repair"].includes(goal)) return null;
  const replace = states.find(s => s?.replaceOnly)?.replaceOnly;
  const args = {
    algorithm: author === "oracle" ? q.oracleMethod : q.correctAlgorithms[author === "solution" ? 0 : 1],
    invariants:
      author === "solution"
        ? fixture.tutorial.en_US.split("\x60\x60\x60")[0].trim()
        : author === "oracle"
          ? q.smallInputStrategy
          : q.correctAlgorithms[1]
  };
  const files = [];
  function add(name, code) {
    if (!replace || replace === name) files.push({ name, code });
  }
  const split =
    author === "targets" ||
    author === "generator" ||
    (author === "solution" && !replace && state.tools?.includes("name:std") && !state.tools.includes("|make")) ||
    (author === "oracle" &&
      !replace &&
      state.tools?.includes("smallInputStrategy") &&
      !state.tools.includes("targets:"));
  if (author === "generator") add("make", seeded(p.make));
  else if (author === "solution") {
    add("std", p.std);
    if (!split) add("make", seeded(p.make));
    add("validator", p.validator);
    if (!replace)
      args.subtasks = fixture.plan.subtasks.map(({ id, points, constraints }) => ({ id, points, constraints }));
  } else if (author === "oracle" || author === "targets") {
    const targets = !split || author === "targets";
    if (targets)
      for (const [i, t] of fixture.wrong.entries()) {
        const name = "quality-challenge-" + i;
        // An alternative endpoint error from the same public task. Processing
        // transfers in pairs overlooks an unpaired final balance.
        const code =
          fixture.id === "ledger" && i === 0 && replace === name
            ? t.source.replace(
                "for (ll x : a) { total += balance; balance += x; }",
                "for (int i=0; i+1<n; i+=2) { balance+=a[i]; total+=balance; balance+=a[i+1]; total+=balance; }"
              )
            : t.source;
        add(name, code);
      }
    if (!replace && targets) {
      args.targets = q.targets.map(({ kind, algorithm, subtasks, reason, construction }) => ({
        family:
          kind === "slow"
            ? "complexity"
            : ({
                pairs: "duplicates",
                weave: "duplicates",
                summit: "certificate",
                signal: "stability",
                transit: "graph",
                ferry: "greedy",
                reservoir: "state"
              }[fixture.id] ?? "endpoint"),
        algorithm,
        subtasks,
        reason,
        construction
      }));
    }
    if (author === "oracle") {
      add("quality-oracle", p.oracle);
      add("quality-small-make", seeded(p["small-make"]));
    }
    if (!replace && author === "oracle") {
      args.smallInputStrategy = q.smallInputStrategy;
      const [input, answer, illegal, reason] = examples[fixture.id];
      args.cases = fixture.plan.subtasks.map(({ id: subtask }) => ({
        subtask,
        input,
        answer,
        illegal,
        reason,
        whitespace: "tokens",
        ...(p.checker && { alternative: fixture.outputs[0].valid[1], invalid: fixture.outputs[0].invalid[2] })
      }));
    }
  } else {
    if (!states.some(v => v?.classify) || manifest || state.instructions?.includes("Supply quality-alt-0"))
      add("quality-alt-0", p.alternative);
    const [input, , illegal] = examples[fixture.id];
    const tokens = text => text.trim().split(/\s+/).join(" ");
    const legal = [input, ...(fixture.samples || []).map(s => s.inputData)].map(tokens);
    if (!replace && (manifest || states.some(v => v?.classify)))
      args.labels = (states.find(v => v?.classify)?.classify ?? []).map(c => ({
        id: c.id,
        reason: "Check the constraints and valid constructions.",
        accepted:
          c.output !== undefined
            ? fixture.outputs[0].valid.includes(c.output)
              ? "yes"
              : "no"
            : legal.includes(tokens(c.input))
              ? "yes"
              : c.input === illegal
                ? "no"
                : "uncertain"
      }));
  }
  if (author === "generator" || author === "targets" || (state.tools && !state.tools.includes("invariants:"))) {
    delete args.algorithm;
    delete args.invariants;
  }
  if (!files.length && args.labels) return envelope("alternative", args);
  if (!files.length) throw new Error("UNSCRIPTED_REPAIR");
  const charge = { generator: "make", targets: "challenge", solution: split ? "std" : "make" };
  return envelope(charge[author] ?? author, { ...args, files });
}
