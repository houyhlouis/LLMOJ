// Shared by the offline report/export cases and the MariaDB activation fixture.
const fs = require("node:fs");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const path = require("node:path");
const crypto = require("node:crypto");
const ts = require("typescript");
require("reflect-metadata");
require.extensions[".ts"] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    experimentalDecorators: true, emitDecoratorMetadata: true }
}).outputText, filename);

const { ProblemTypeFactoryService } = require("../problem-type/problem-type-factory.service.ts");
const { ProblemTypeTraditionalService } = require("../problem-type/types/traditional/problem-type.service.ts");
const { ProblemTypeInteractionService } = require("../problem-type/types/interaction/problem-type.service.ts");
const { ProblemTypeCommunicationService } = require("../problem-type/types/communication/problem-type.service.ts");
const { ProblemTypeSubmitAnswerService } = require("../problem-type/types/submit-answer/problem-type.service.ts");
const { CodeLanguageService } = require("../code-language/code-language.service.ts");

function judgeTypes() {
  const config = { config: { resourceLimit: { problemTimeLimit: 3000, problemMemoryLimit: 1024,
    problemTestcases: 4096, problemTestdataFiles: 4096, problemTestdataSize: 8 * 1024 ** 3 } } };
  const languages = new CodeLanguageService();
  const interaction = new ProblemTypeInteractionService(config, languages);
  const types = new ProblemTypeFactoryService(new ProblemTypeTraditionalService(config, languages), interaction,
    new ProblemTypeCommunicationService(interaction), new ProblemTypeSubmitAnswerService(config, languages));
  return { config, types };
}

const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

async function exportZip(entries) {
  // This is the writer loaded by the existing problem file download button, with the same streaming entries.
  const frontend = createRequire(path.join(__dirname, "../../../../packages/frontend/package.json"));
  const browser = { window: {}, ReadableStream, Uint8Array, TextEncoder, DataView, Date, Promise };
  vm.runInNewContext(fs.readFileSync(frontend.resolve("streamsaver/examples/zip-stream"), "utf8"), browser);
  let i = 0;
  const stream = browser.window.ZIP({ pull(controller) {
    if (i === entries.length) return controller.close();
    const [name, content] = entries[i++];
    controller.enqueue({ name, lastModified: Date.UTC(2021, 1, 10), stream: () => new Response(content).body });
  } });
  return Buffer.from(await new Response(stream).arrayBuffer());
}

module.exports = { judgeTypes, hash, exportZip };
