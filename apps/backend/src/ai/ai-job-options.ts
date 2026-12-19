// These switches are read only when a new job is enqueued. Missing versions on an older job mean legacy behavior.
export function aiJobFeatures(env: Record<string, string | undefined> = process.env) {
  const version = (key: string, enabled: boolean): 0 | 1 =>
    (env[key] === undefined ? enabled : env[key] === "1") ? 1 : 0;
  const dispatch = version("LLMOJ_AI_DISPATCH_IDENTITY", true);
  const reviewBytes = Number(env.LLMOJ_AI_SOURCE_REVIEW_BYTES);
  return {
    dispatch,
    prompts: version("LLMOJ_AI_PROJECT_PROMPTS", true),
    tutorialFacts: version("LLMOJ_AI_TUTORIAL_SCORING", true),
    compactCalibration: version("LLMOJ_AI_COMPACT_CALIBRATION", true),
    shortlist: version("LLMOJ_AI_CALIBRATION_SHORTLIST", false),
    sourceReviews: version("LLMOJ_AI_BOUNDED_SOURCE_REVIEWS", true),
    sourceReviewBytes:
      Number.isSafeInteger(reviewBytes) && reviewBytes >= 8192 && reviewBytes <= 131072 ? reviewBytes : 49152,
    dependencyReceipts: dispatch && version("LLMOJ_AI_DEPENDENCY_RECEIPTS", false),
    sharedQualification: dispatch && version("LLMOJ_AI_SHARED_QUALIFICATION", false)
  };
}
