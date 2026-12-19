import {
  compareTestcaseFilenames,
  pairTestcaseFiles,
  PairingOptions,
  TestcaseFilePair,
  TestcasePairing
} from "@judge-protocol/testcase-pairing";

interface DetectionOptions {
  enableInputFile: boolean | "optional";
  enableOutputFile: boolean | "optional";
}

export interface DetectedTestcases {
  pairing: TestcasePairing;
  options: PairingOptions;
  /** The same for the same files in any order */
  key: string;
}

// The test cases that the server finds in the test data when the settings list none
export function detectTestcases(testData: ApiTypes.ProblemFileDto[], options: DetectionOptions): DetectedTestcases {
  const pairingOptions: PairingOptions =
    options.enableInputFile === true || (options.enableInputFile === "optional" && options.enableOutputFile !== true)
      ? { direction: "inputToOutput", counterpartOptional: options.enableOutputFile !== true }
      : { direction: "outputToInput", counterpartOptional: true };
  const filenames = testData
    .map(file => file.filename)
    // Outputs that the problem type doesn't use leave nothing to choose
    .filter(filename => options.enableOutputFile || !/\.(?:out|ans)$/i.test(filename));
  return {
    pairing: pairTestcaseFiles(filenames, pairingOptions),
    options: pairingOptions,
    key: [...filenames].sort().join("/")
  };
}

// Test cases in the order of automatic detection; those without files come last
export function sortByFilename<T extends TestcaseFilePair>(testcases: T[]): T[] {
  return [...testcases].sort((a, b) => {
    const x = a.inputFile || a.outputFile,
      y = b.inputFile || b.outputFile;
    return x && y ? compareTestcaseFilenames(x, y) : Number(!x) - Number(!y);
  });
}
