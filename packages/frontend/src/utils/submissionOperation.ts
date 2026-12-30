/**
 * Each submission carries a random operation ID. The server answers a repeated request with the submission it already
 * has under that ID, so a request whose reply got lost can be sent again without creating a second attempt.
 *
 * The ID is kept in this tab while a reply is outstanding, for one account and problem, so that a reload can still ask
 * whether the submission was received. Its code, files, captcha and proof of work are never kept.
 */
const PREFIX = "llmoj.submissionOperation.v1:";
/** The server keeps receipts for 30 days. One day less allows for clocks that disagree. */
const RETENTION_MS = 29 * 24 * 60 * 60 * 1000;

export interface SubmissionResource {
  userId: number;
  /** In a contest, `problemId` is the problem's ID within the contest */
  contestId?: number;
  problemId: number;
}

export interface SubmissionOperation {
  operationId: string;
  startedAt: number;
  /** When the attempt was last sent, which is later than `startedAt` for a repeated one */
  sentAt: number;
}

/** The tab's storage, or null where it's blocked (e.g. some private windows) */
function storage(): Storage | null {
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

const storageKey = ({ userId, contestId, problemId }: SubmissionResource) =>
  `${PREFIX}${userId}:${contestId ?? ""}:${problemId}`;

/** Whether the server may have dropped the operation's receipt, so that repeating it could submit twice */
export const operationExpired = (operation: SubmissionOperation) => Date.now() - operation.startedAt > RETENTION_MS;

export function rememberOperation(resource: SubmissionResource, operation: SubmissionOperation) {
  const { operationId, startedAt, sentAt } = operation;
  try {
    storage()?.setItem(storageKey(resource), JSON.stringify({ operationId, startedAt, sentAt }));
  } catch {
    // Without storage the page still knows the operation until it is reloaded
  }
}

export function forgetOperation(resource: SubmissionResource, operationId: string) {
  try {
    if (recallOperation(resource)?.operationId === operationId) storage()?.removeItem(storageKey(resource));
  } catch {
    // Nothing was kept
  }
}

export function recallOperation(resource: SubmissionResource): SubmissionOperation | null {
  try {
    const value = JSON.parse(storage()?.getItem(storageKey(resource)) ?? "null");
    if (typeof value?.operationId !== "string" || ![value.startedAt, value.sentAt].every(Number.isFinite)) return null;
    return { operationId: value.operationId, startedAt: value.startedAt, sentAt: value.sentAt };
  } catch {
    return null;
  }
}
