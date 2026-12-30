export interface SubmissionSample {
  inputData?: string;
  outputData?: string;
  inputFileUuid?: string;
  outputFileUuid?: string;
  hidden?: boolean;
}

/** The assignment already contains the capped statement samples and any hidden file pairs.
 * Ignore an empty editor row, but keep empty-input examples with an expected output. */
export function submissionSamples(
  samples: readonly SubmissionSample[] | null | undefined,
  runSamples?: boolean,
  skipSamples?: boolean
) {
  if (!runSamples || skipSamples) return [];
  return (samples ?? []).filter(
    sample =>
      sample &&
      (sample.inputFileUuid ||
        sample.outputFileUuid ||
        (typeof sample.inputData === "string" && sample.inputData.trim()) ||
        (typeof sample.outputData === "string" && sample.outputData.trim()))
  );
}

/** Sample references keep their indexes. Only the tail after a recorded failure can be empty. */
export function failedSample<Reference, Status extends string>(
  count: number,
  references: readonly Reference[] | undefined,
  statusOf: (ref: Reference, index: number) => Status
): Status | undefined {
  if (!count && references == null) return undefined;
  if (!Array.isArray(references) || references.length !== count) throw new Error("Incomplete sample references");
  for (let i = 0; i < count; i++) {
    const status = statusOf(references[i], i);
    if (status !== "Accepted") return status;
  }
  return undefined;
}
