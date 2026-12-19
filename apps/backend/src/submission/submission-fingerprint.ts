import { createHash } from "crypto";

import type { SubmissionEntity } from "./submission.entity";
import type { SubmissionDetailEntity } from "./submission-detail.entity";

/** The accepted attempt a challenge captured, including its immutable data and source. */
export function hackTargetFingerprint(submission: SubmissionEntity, detail: SubmissionDetailEntity): string {
  const completion = detail.result?.completion;
  return createHash("sha256")
    .update(
      JSON.stringify([
        submission.id,
        submission.submitTime,
        submission.status,
        submission.score,
        detail.content,
        submission.problemDataVersionId ?? null,
        completion?.taskId ?? completion?.judgedAt ?? null
      ])
    )
    .digest("hex");
}
