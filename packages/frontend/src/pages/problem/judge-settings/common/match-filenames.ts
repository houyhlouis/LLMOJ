import { compareTestcaseFilenames } from "@judge-protocol/testcase-pairing";

export interface FilenameMatches {
  pairs: [input: string, output: string | null][];
  /** Inputs that match several outputs, or an output that another input matches too */
  ambiguous: [input: string, outputs: string[]][];
  /** The numbers of capturing groups, when they can't tell which files belong together */
  groups?: { input: number; output: number };
}

// The test cases that regular expressions for the input and the output file find, in any order of the files. Two files
// belong together when the expressions' capturing groups have the same text. No output expression: inputs only.
export function matchFilenames(filenames: string[], input: RegExp, output: RegExp | null): FilenameMatches {
  const sorted = [...filenames].sort(compareTestcaseFilenames);
  const inputs = sorted.map(filename => filename.match(input)).filter(match => match);
  if (!output) return { pairs: inputs.map(match => [match.input, null]), ambiguous: [] };

  const outputs = sorted.map(filename => filename.match(output)).filter(match => match);
  if (inputs.length === 0 || outputs.length === 0) return { pairs: [], ambiguous: [] };
  const groups = { input: inputs[0].length - 1, output: outputs[0].length - 1 };
  if (groups.input !== groups.output || groups.input === 0) return { pairs: [], ambiguous: [], groups };

  const captured = (match: RegExpMatchArray) => JSON.stringify(match.slice(1).map(text => text ?? null));
  const outputsOf = new Map<string, string[]>(),
    inputCounts = new Map<string, number>();
  for (const match of outputs) {
    const key = captured(match);
    outputsOf.set(key, [...(outputsOf.get(key) || []), match.input]);
  }
  for (const match of inputs) inputCounts.set(captured(match), (inputCounts.get(captured(match)) || 0) + 1);

  const result: FilenameMatches = { pairs: [], ambiguous: [] };
  for (const match of inputs) {
    const key = captured(match),
      candidates = outputsOf.get(key) || [];
    if (candidates.length === 1 && inputCounts.get(key) === 1) result.pairs.push([match.input, candidates[0]]);
    else if (candidates.length > 0) result.ambiguous.push([match.input, candidates]);
  }
  return result;
}
