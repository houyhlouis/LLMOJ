// The statement editor's modules without its page, for tests of their rules
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const ts = require("typescript");

const src = path.join(__dirname, "../../src");
const protocol = path.join(src, "../../judge-protocol/src");

function statementModules() {
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} };
    modules.set(filename, module);
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    });
    const require = name => {
      if (name === "uuid") return { v4: randomUUID };
      if (name.startsWith("@judge-protocol/"))
        return load(path.join(protocol, `${name.slice("@judge-protocol/".length)}.ts`));
      return load(path.join(path.dirname(filename), `${name}.ts`));
    };
    new Function("module", "exports", "require", outputText)(module, module.exports, require);
    return module.exports;
  }
  const edit = name => load(path.join(src, "pages/problem/edit", `${name}.ts`));
  return {
    statement: edit("statement"),
    review: edit("statementReview"),
    suggestions: edit("suggestions"),
    template: load(path.join(protocol, "statement-template.ts"))
  };
}

module.exports = { statementModules };
