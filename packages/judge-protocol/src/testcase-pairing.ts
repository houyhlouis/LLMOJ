export interface TestcaseFilePair {
  inputFile?: string;
  outputFile?: string;
}

export interface AmbiguousTestcaseFile {
  file: string;
  candidates: string[];
  group: string;
}

export interface TestcasePairing {
  pairs: TestcaseFilePair[];
  ambiguous: AmbiguousTestcaseFile[];
  unpairedInputs: string[];
  unpairedOutputs: string[];
}

export interface PairingOptions {
  direction: "inputToOutput" | "outputToInput";
  counterpartOptional?: boolean;
}

// ZIP import flattens nested paths with "__". The reserved namespace must still be recognized in
// the stored name, which is all later automatic discovery (including the editor) receives.
export function isAutomaticTestcaseFile(filename: string): boolean {
  const basename = filename.slice(filename.lastIndexOf("/") + 1);
  return !(
    /(?:^|__)ai-managed-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[1-9]\d*\.(?:in|out)$/i.test(
      basename
    ) || /(?:^|__)sample-managed-[0-9a-f-]{36}-/i.test(basename)
  );
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

/** Compare all decimal runs in the full path as integers, then the full name by UTF-16 code unit. */
export function compareTestcaseFilenames(a: string, b: string): number {
  const left = a.match(/\d+/g) || [];
  const right = b.match(/\d+/g) || [];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = left[i].replace(/^0+/, "");
    const y = right[i].replace(/^0+/, "");
    const order = x.length - y.length || compareText(x, y);
    if (order) return order;
  }
  return left.length - right.length || compareText(a, b);
}

function testcase(file: string, counterpart: string | undefined, options: PairingOptions): TestcaseFilePair {
  if (options.direction === "inputToOutput")
    return counterpart === undefined ? { inputFile: file } : { inputFile: file, outputFile: counterpart };
  return counterpart === undefined ? { outputFile: file } : { inputFile: counterpart, outputFile: file };
}

export function pairTestcaseFiles(filenames: Iterable<string>, options: PairingOptions): TestcasePairing {
  const result: TestcasePairing = { pairs: [], ambiguous: [], unpairedInputs: [], unpairedOutputs: [] };
  const groups = new Map<string, { inputs: string[]; outputs: string[] }>();
  const inputsLead = options.direction === "inputToOutput";
  const inputOnly = inputsLead && options.counterpartOptional;
  const files = [...new Set(filenames)].filter(isAutomaticTestcaseFile).sort(compareTestcaseFilenames);
  for (const file of files) {
    const extension = /\.(in|ans|out)$/i.exec(file);
    if (!extension) continue;
    const input = extension[1].toLowerCase() === "in";
    if (!input && inputOnly) continue;
    const key = file.slice(0, extension.index).toLowerCase();
    const group = groups.get(key) || { inputs: [], outputs: [] };
    (input ? group.inputs : group.outputs).push(file);
    groups.set(key, group);
  }
  for (const [group, { inputs, outputs }] of groups) {
    if (!outputs.length) result.unpairedInputs.push(...inputs);
    if (!inputs.length) result.unpairedOutputs.push(...outputs);
    const leaders = inputsLead ? inputs : outputs;
    const candidates = inputsLead ? outputs : inputs;
    for (const file of leaders) {
      if (candidates.length && (candidates.length > 1 || leaders.length > 1))
        result.ambiguous.push({ file, candidates: [...candidates], group });
      else if (candidates.length || options.counterpartOptional)
        result.pairs.push(testcase(file, candidates[0], options));
    }
  }
  const leading = inputsLead ? "inputFile" : "outputFile";
  result.pairs.sort((a, b) => compareTestcaseFilenames(a[leading]!, b[leading]!));
  result.ambiguous.sort((a, b) => compareTestcaseFilenames(a.file, b.file));
  result.unpairedInputs.sort(compareTestcaseFilenames);
  result.unpairedOutputs.sort(compareTestcaseFilenames);
  return result;
}

export function resolvePairing(
  pairing: TestcasePairing,
  choices: Readonly<Record<string, string | null | undefined>>,
  options: PairingOptions
): TestcaseFilePair[] {
  const pairs = [...pairing.pairs];
  for (const { file, candidates } of pairing.ambiguous) {
    const choice = choices[file];
    if (typeof choice === "string" && candidates.includes(choice)) pairs.push(testcase(file, choice, options));
  }
  const leading = options.direction === "inputToOutput" ? "inputFile" : "outputFile";
  return pairs.sort((a, b) => compareTestcaseFilenames(a[leading]!, b[leading]!));
}
