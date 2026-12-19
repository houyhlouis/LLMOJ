/**
 * Whether a submission's reply is unknown: no answer came back (a lost connection), or a gateway gave up waiting for
 * one. The server may have received and kept the submission, so showing this as a rejection would invite a duplicate.
 */
export function submissionReplyUnknown(result: { requestError?: unknown; requestErrorStatus?: number }) {
  return (
    !!result.requestError &&
    (result.requestErrorStatus === undefined || [502, 503, 504].includes(result.requestErrorStatus))
  );
}
