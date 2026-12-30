import type { AiSampleSnapshot } from "@libreoj/judge-protocol";

export type ValidationOrigin = "author_validation" | "protected_holdout";

// Only the backend's immutable, admitted snapshot carries this proof. A hash from an old
// execution, the worker or a serialized request cannot by itself establish authorship.
const admitted = new WeakMap<AiSampleSnapshot, ReadonlyMap<string, ValidationOrigin>>();

export function bindSampleOrigins(snapshot: AiSampleSnapshot, origins: ReadonlyMap<string, ValidationOrigin>) {
  admitted.set(snapshot, origins);
}

export function sampleOrigin(snapshot: AiSampleSnapshot, inputFile: string) {
  return admitted.get(snapshot)?.get(inputFile) ?? "unknown";
}

export function protectedInputs(snapshot?: AiSampleSnapshot): string[] {
  const origins = admitted.get(snapshot);
  return origins ? [...origins].filter(([, origin]) => origin === "protected_holdout").map(([input]) => input) : [];
}
