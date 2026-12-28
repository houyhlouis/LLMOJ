import {
  protocolProbe,
  type ProtocolDiagnosis,
  type ProtocolRequest,
  type AiTaskInterface
} from "@libreoj/judge-protocol";

// A separate translation unit for a diagnostic retry only. No changes to the
// candidate, the grader, ordinary judging or official verification builds.
const flushProbe = `#include <cstdio>
#include <cstdlib>
#include <iostream>
namespace {
struct FlushProbe {
  FlushProbe() {
    if (std::getenv("LLMOJ_DIAGNOSTIC_FLUSH")) {
      std::setvbuf(stdout, nullptr, _IONBF, 0);
      std::cout << std::unitbuf;
    }
  }
} probe;
}`;

export class ProtocolCompileError extends Error {
  constructor(readonly diagnosis: ProtocolDiagnosis) {
    super("Protocol compilation failed");
  }
}

export function protocolCompileFailure(step: string, role: string, output: string, abi: AiTaskInterface) {
  let responsible = role as ProtocolDiagnosis["role"];
  if (step === "grader") responsible = "grader";
  else if (output.includes("__abi.cpp:")) responsible = "interface";
  let cause: ProtocolDiagnosis["cause"] = "compile_error";
  if (
    /conflicting declaration|ambiguating new declaration|differ only in their return type|overloaded function|overload(ed)? .*contextual type|incompatible.*type/.test(
      output
    )
  )
    cause = "wrong_signature";
  else if (/undefined reference|undefined symbol/.test(output)) cause = "missing_symbol";
  const declaration = abi?.functions.findIndex(fn => output.includes(fn.name));
  return new ProtocolCompileError({ role: responsible, cause, ...(declaration >= 0 && { declaration }) });
}

export function protocolLinkSources(request: ProtocolRequest, role: string, source: string) {
  const graded = role === "std" && !!request.graderCode;
  // Itanium C++ symbol names alone do not encode an ordinary return type.
  // Redeclare after the definition even if the solution forgot the header.
  const declarations = (owner: "contestant" | "grader") =>
    request.taskContract.interface.functions
      .filter(f => f.owner === owner)
      .map(f => `${f.signature.replace(/;\s*$/, "")};\nstatic_assert(sizeof(&${f.name}) > 0, "signature");`)
      .join("\n");
  return {
    "main.cpp": graded ? `${source}\n${declarations("contestant")}` : source,
    "__flush.cpp": flushProbe,
    ...(graded && {
      "__grader.cpp": `${request.graderCode}\n${declarations("grader")}`,
      "__abi.cpp": protocolProbe(request.taskContract)
    })
  };
}

export function protocolLinkSteps(source: string, binary: string, flags: string[], name: string, graded: boolean) {
  const target = ["-o", `${binary}/a.out`];
  const flush = `${source}/__flush.cpp`;
  if (!graded)
    return [{ label: name, candidate: name === "std", parameters: [...flags, `${source}/main.cpp`, flush, ...target] }];
  const grader = `${binary}/grader.o`;
  const solution = `${binary}/std.o`;
  return [
    { label: "std", candidate: true, parameters: [...flags, "-c", `${source}/main.cpp`, "-o", solution] },
    { label: "grader", candidate: false, parameters: [...flags, "-c", `${source}/__grader.cpp`, "-o", grader] },
    {
      label: "symbols",
      candidate: false,
      parameters: ["-P", "-g", "-A", "--defined-only", "--no-demangle", solution, grader]
    },
    {
      label: "std link",
      candidate: true,
      parameters: [...flags, grader, solution, `${source}/__abi.cpp`, flush, ...target]
    }
  ];
}

// GNU nm -P -A. Inspect global callable definitions, ignoring private linkage and
// the standard library's weak template instantiations. The final ABI link checks
// the exact mangled parameter types, including overloads and C++ ABI tags.
export function checkProtocolSymbols(abi: AiTaskInterface, output: string) {
  const definitions = { grader: new Set<string>(), std: new Set<string>() };
  for (const line of output.split("\n")) {
    if (!line) continue;
    const parsed = /\/(grader|std)\.o:\s+(\S+)\s+(\S)\s/.exec(line);
    if (!parsed) throw new Error("Invalid protocol symbol table");
    const [, unit, symbol, kind] = parsed;
    if (!["T", "W", "i"].includes(kind)) continue;
    const encoded = /^_Z(\d+)(.*)/.exec(symbol);
    const name = encoded ? encoded[2].slice(0, Number(encoded[1])) : symbol;
    const role = unit as "std" | "grader";
    if (name === "main" && role === "std") throw new ProtocolCompileError({ role, cause: "own_main" });
    const declaration = abi.functions.findIndex(f => f.name === name);
    if (declaration < 0 && name !== "main") {
      if (kind === "W" || /^_Z(?:St|N(?:K)?St)/.test(symbol)) continue;
      throw new ProtocolCompileError({ role, cause: "extra_symbol" });
    }
    if (declaration >= 0 && (abi.functions[declaration].owner === "contestant") !== (role === "std"))
      throw new ProtocolCompileError({ role, cause: "wrong_owner", declaration });
    if (definitions[role].has(name)) throw new ProtocolCompileError({ role, cause: "wrong_signature", declaration });
    definitions[role].add(name);
  }
  if (!definitions.grader.has("main")) throw new ProtocolCompileError({ role: "grader", cause: "missing_symbol" });
  for (const [declaration, fn] of abi.functions.entries()) {
    const role = fn.owner === "grader" ? "grader" : "std";
    if (!definitions[role].has(fn.name))
      throw new ProtocolCompileError({
        role,
        cause: role === "grader" ? "missing_callback" : "missing_symbol",
        declaration
      });
  }
}
