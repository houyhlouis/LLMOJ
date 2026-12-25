export interface SubmissionReplyError {
  requestError?: unknown;
  requestErrorStatus?: number;
  /** The request never left this page, e.g. because its proof of work couldn't be fetched */
  requestNotSent?: boolean;
}

/**
 * Whether a submission's reply is unknown: no answer came back (a lost connection), or a gateway gave up waiting for
 * one. The server may have received and kept the submission, so showing this as a rejection would invite a duplicate.
 */
export function submissionReplyUnknown(result: SubmissionReplyError) {
  return (
    !!result.requestError &&
    !result.requestNotSent &&
    (result.requestErrorStatus === undefined || [502, 503, 504].includes(result.requestErrorStatus))
  );
}
