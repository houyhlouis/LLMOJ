import type { AiCorpusPolicy, AiWorkflowState } from "./ai-workflow-state";
import { sampleOrigin } from "./ai-sample-origin";
import type { SampleLease } from "./ai-sample-snapshot";

export function validationCorpus(
  lease: SampleLease,
  policy: AiCorpusPolicy = "private",
  sizes: number[] = []
): AiWorkflowState["corpus"] {
  return lease.files.map((file, index) =>
    sampleOrigin(lease.snapshot, file.inputFile) === "author_validation"
      ? {
          id: `author-${index + 1}`,
          class: "author_validation",
          validationChecked: true,
          modelAccess: policy,
          inputBytes: sizes[2 * index],
          outputBytes: sizes[2 * index + 1]
        }
      : { id: `protected-${index + 1}`, class: "protected_holdout", modelAccess: "private" }
  );
}

/** A policy-filtered description: no private names, sample fingerprints or bytes. */
export function corpusContext(state: AiWorkflowState, policy: AiCorpusPolicy = "private") {
  return {
    publicExamples: state.corpus.filter(c => c.class === "public_example").length,
    authorValidation:
      "Additional private validation fixtures may exist and are tested locally. Never assume visible examples are the full baseline.",
    ...(policy === "private"
      ? {}
      : {
          validationSummary: state.corpus
            .filter(c => c.class === "author_validation" && c.validationChecked)
            .map(c => ({ inputBytes: c.inputBytes, outputBytes: c.outputBytes })),
          exposedDefects: state.candidates
            .filter(c => c.role === "baseline")
            .map(c => ({ id: c.id, reason: "The existing baseline already exposes this defect." }))
        })
  };
}
