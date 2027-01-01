import { aiContractDigest, type AiTaskContract } from "@libreoj/judge-protocol";

import { hackContract, hackGrader, hackHeader } from "./apio-hack";

import { cppDeclarations, cppInterfaceText, linkedInterface } from "../ai-judge-detection";
import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import type { TaskInput } from "../ai-task-definition";

interface Adapter {
  kind: "apio-hack" | "linked-cpp";
  contract: AiTaskContract;
  header: string;
  grader: string;
}
const scalarType = (type: string) =>
  type
    .replace(/\s+/g, " ")
    .replace(/^signed /, "")
    .replace(/^long long int$/, "long long");
type Scalar = { name: string; args: string[]; result: string; signature: string; owner: "contestant" | "grader" };

/** Only plain, unambiguous, signed scalar declarations are rendered here.
 * Do not splice surrounding prose, parameter names or supplied code into a source file. */
function scalarAdapter(text: string): Adapter | undefined {
  const source = cppInterfaceText(text);
  const headers = [
    ...new Set(
      [
        ...source.matchAll(
          /(?:#include\s*["<]|public header\s*[:：]?\s*|头文件\s*[:：]?\s*)([A-Za-z][A-Za-z0-9_]{0,64}\.h(?:pp)?)(?=[">\s.,，。]|$)/gi
        )
      ].map(m => m[1])
    )
  ];
  if (
    headers.length !== 1 ||
    headers[0] === "testlib.h" ||
    /partial (?:credit|score)|group[- ]wide|部分分|共享内存|多个角色|shared memory|run twice|concurrent|simultaneous|通信题/i.test(
      source
    )
  )
    return undefined;
  const functions: Scalar[] = [];
  let owner: Scalar["owner"];
  let offset = 0;
  const roles =
    /(?:you (?:must|should|need to) (?:implement|write)|(?:(?:你|选手)(?:需要|应当|必须|应该|需)|请(?:你|选手)?)(?:实现|编写))|(?:you (?:can|may) call|(?:你|选手)?(?:可以|可)调用|(?:交互库|评测程序|评测库)提供)/gi;
  for (const declaration of cppDeclarations(source)) {
    for (const m of source.slice(offset, declaration.index).matchAll(roles))
      owner = /call|调用|提供/i.test(m[0]) ? "grader" : "contestant";
    offset = declaration.index;
    const { name } = declaration;
    if (
      !owner ||
      !/^[A-Za-z]\w{0,63}$/.test(name) ||
      name === "main" ||
      name.startsWith("llmoj_") ||
      declaration.args === undefined
    )
      return undefined;
    const args: string[] = [];
    for (const part of declaration.args ? declaration.args.split(",") : []) {
      const arg = /^((?:signed\s+)?(?:int|long\s+long(?:\s+int)?))(?:\s+([A-Za-z_]\w*))?$/.exec(part.trim());
      if (!arg || /^(?:unsigned|signed|long|short|int|char|double|void|const|volatile)$/.test(arg[2])) return undefined;
      args.push(scalarType(arg[1]));
    }
    const result = scalarType(declaration.result);
    if (!["int", "long long", "void"].includes(result) || args.length > 16) return undefined;
    const signature = `${result} ${name}(${args.join(", ")})`;
    const prior = functions.find(f => f.name === name);
    if (prior && (prior.owner !== owner || prior.signature !== signature)) return undefined;
    if (!prior) functions.push({ signature, name, result, args, owner });
  }
  const entry = functions.filter(fn => fn.owner === "contestant");
  const callbacks = functions.filter(fn => fn.owner === "grader");
  if (entry.length !== 1 || !callbacks.length || functions.length > 16 || entry[0].result === "void") return undefined;
  const header = `#pragma once\n${functions.map(f => `${f.signature};`).join("\n")}\n`;
  const role = "contestant";
  const main = entry[0];
  const framing = [
    "All messages are whitespace-separated signed decimal integers on a single line, flushed immediately.",
    `For each invocation the interactor sends 1 followed by the arguments of ${main.signature} in order.`,
    ...callbacks.map(
      (fn, i) =>
        `For ${fn.signature} the bridge sends ${i + 1} followed by its arguments. The interactor replies with ${fn.result === "void" ? "the integer 1 as acknowledgement" : `one ${fn.result} value`}.`
    ),
    "When the function returns, the bridge sends 0 followed by the result. After the final valid invocation send 0 alone, finish reading to EOF, and report the verdict. Enforce all private limits and reject malformed, out-of-range, excess or missing values independently."
  ].join(" ");
  const contract: AiTaskContract = {
    version: 1,
    mode: "interactive_stdio",
    lifetime: "single_session",
    linked: {
      version: 1,
      style: "linked_cpp",
      entryPoint: main.name,
      callbacks: callbacks.map(fn => fn.name),
      result: "binary"
    },
    roles: [{ name: role, permittedInformation: ["Only declared function arguments and callback results."] }],
    interface: {
      headers: [{ name: headers[0], identity: aiContractDigest(header) }],
      functions: functions.map(({ name, signature, owner: who }) => ({ name, signature, owner: who, role }))
    },
    scoring: { scope: "case", reduction: "binary", metric: "The judge accepts all calls and the returned result." },
    framing
  };
  const grader = `#include "${headers[0]}"
#include <iostream>
#include <cstdlib>
${callbacks
  .map(
    (fn, i) => `${fn.result} ${fn.name}(${fn.args.map((type, j) => `${type} a${j}`).join(", ")}) {
    std::cout << ${i + 1}${fn.args.map((_, j) => ` << ' ' << a${j}`).join("")} << std::endl;
    ${fn.result === "void" ? "int" : fn.result} answer;
    if (!(std::cin >> answer)) std::_Exit(0);
    ${fn.result === "void" ? "if (answer != 1) std::_Exit(0);" : "return answer;"}
}`
  )
  .join("\n")}
int main() {
    int command;
    while (std::cin >> command && command == 1) {
        ${main.args.map((type, i) => `${type} a${i}; if (!(std::cin >> a${i})) return 0;`).join("\n        ")}
        const auto answer = ${main.name}(${main.args.map((_, i) => `a${i}`).join(", ")});
        std::cout << 0 << ' ' << answer << std::endl;
    }
    return 0;
}
`;
  return { kind: "linked-cpp", contract, header, grader };
}

export function recognizeLinked(text: string): Adapter | undefined {
  const style = linkedInterface(text);
  if (style === "apio-hack") {
    for (const fn of cppDeclarations(cppInterfaceText(text))) {
      if (fn.name === "main") continue;
      if (fn.name === "hack" && fn.result === "int" && fn.args === "") continue;
      if (
        fn.name === "collisions" &&
        fn.result === "long long" &&
        fn.args !== undefined &&
        /^(?:std\s*::\s*)?vector\s*<\s*long\s+long\s*>(?:\s*[A-Za-z_]\w*)?$/.test(fn.args)
      )
        continue;
      return undefined;
    }
    const normalized = text.replace(/\\[,;! ]|[\s,{}_$]/g, "");
    if (
      ["500000", "1000000", "110000", "90000", "75"].every(n => normalized.includes(n)) &&
      /10\^9|1000000000/.test(normalized) &&
      /10\^18|1000000000000000000/.test(normalized)
    )
      return { kind: style, contract: hackContract, header: hackHeader, grader: hackGrader };
    return undefined;
  }
  return style === "linked" ? scalarAdapter(text) : undefined;
}

export function plannedAdapter(input: TaskInput, snapshot?: AiProblemSnapshot) {
  if (
    !input ||
    input.protocol ||
    input.verification ||
    input.task ||
    !input.features?.groupScoring ||
    !input.features?.authoringRecovery
  )
    return undefined;
  const statement = input.urlMaterial?.statement || input.nativeStatement;
  if ((snapshot?.type || statement?.problemType || input.problemType) !== "Interaction") return undefined;
  const contents = snapshot?.statements || statement?.localizedContents;
  const original = contents?.flatMap(s => s.contentSections?.map(c => c.text) || []).join("\n");
  return recognizeLinked(original || input.markdown || "");
}
