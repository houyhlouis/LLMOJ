import { ProblemFileType } from "./problem-file.entity";

// ZIP imports can flatten several folders into a single name separated by "__".
// These prefixes cover both the original archive and individual managed cases.
export function managedTestDataName(filename: string): boolean {
  return /(?:^|__)(?:(?:sample|ai)-managed-|original-[0-9a-f-]{36}[.]zip$)/i.test(filename);
}

export function privateDataForCopy(
  classification: boolean | null | undefined,
  files: readonly { type: ProblemFileType; filename: string }[]
): boolean {
  return (
    classification !== false ||
    files.some(file => file.type === ProblemFileType.TestData && managedTestDataName(file.filename))
  );
}
