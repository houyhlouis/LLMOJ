import { useEffect, useRef, useState } from "react";
import { v4 as uuid } from "uuid";

import api, { ApiResponse } from "@/api";
import { appState } from "@/appState";
import {
  forgetOperation,
  operationExpired,
  recallOperation,
  rememberOperation,
  SubmissionOperation,
  SubmissionResource
} from "../submissionOperation";
import { submissionReplyUnknown } from "../submissionReply";
import type { TransferError } from "../transport";
import type { OperationIdentity } from "./useOperation";

export type SubmissionReply = ApiResponse<Partial<ApiTypes.SubmitResponseDto>> & {
  uploadCancelled?: boolean;
  uploadError?: TransferError;
};

/**
 * Submits as `operation`. The request that creates the submission goes through `final`, which keeps it so that it can be
 * repeated exactly: the same content and, for a file, the same upload.
 */
export type SendSubmission = (
  operation: OperationIdentity,
  final: (request: () => Promise<SubmissionReply>) => Promise<SubmissionReply>
) => Promise<SubmissionReply>;

export type SubmissionReceiptStatus =
  | { kind: "checking" }
  /** The server has the submission. "conflict": but under this ID it was sent something else. */
  | { kind: "found" | "conflict"; submissionId?: number; acceptedAt?: string }
  /** No receipt (yet), or it couldn't be asked for. `sentAt` dates an attempt from before a reload. */
  | { kind: "missing" | "unavailable"; canRepeat: boolean; sentAt?: number }
  /** Something else is to be submitted while the earlier attempt's fate is unknown */
  | { kind: "changed" }
  /** The earlier attempt is too old for the server to still know it */
  | { kind: "expired" }
  /** This browser has signed in as someone else since the page was opened, so nothing is sent */
  | { kind: "owner-changed" };

export interface SubmissionReceipt {
  status: SubmissionReceiptStatus | null;
  /**
   * Submits `content`. Resolves with the server's answer, or with null when `status` says what happened instead.
   * While an earlier attempt is unresolved, the same content repeats that attempt, and other content needs `asNew`.
   */
  submit(content: unknown, send: SendSubmission, asNew?: boolean): Promise<SubmissionReply | null>;
  /** Repeats the unresolved attempt unchanged, unless the server has it by now. Resolves like `submit`. */
  repeat(): Promise<SubmissionReply | null>;
  check(): Promise<void>;
  /** The person gives up asking what became of the unresolved attempt */
  dismiss(): void;
}

interface Attempt extends SubmissionOperation {
  ownerId: number;
  /** What was submitted. Unknown for an attempt from before a reload. */
  content?: unknown;
  repeat?: () => Promise<SubmissionReply>;
  /** A reply got lost. Until the server has a receipt, that request may still arrive, whatever a repeat is told. */
  lost?: boolean;
}

type Lookup = { submissionId: number; acceptedAt: string } | "missing" | "unavailable";

// The original request may still be running when its reply is given up
const LOOKUP_DELAYS = [0, 1500, 4000, 8000];

const received = (lookup: Lookup): lookup is Exclude<Lookup, string> => typeof lookup === "object";

interface SubmissionReceiptOptions extends Omit<SubmissionResource, "userId"> {
  /** A submission whose reply got lost turned out to be received */
  onReceived?: () => void;
}

/**
 * Finds out what became of a submission whose reply got lost, now or before a reload of the page, instead of asking the
 * person to guess whether to submit again.
 */
export function useSubmissionReceipt(options: SubmissionReceiptOptions): SubmissionReceipt {
  const { problemId, contestId } = options;
  const resource: SubmissionResource = { userId: appState.currentUser?.id, contestId, problemId };
  const [status, setStatus] = useState<SubmissionReceiptStatus | null>(null);
  const attempt = useRef<Attempt | null>(null);
  const mounted = useRef(true);

  /** Whether the page still waits for this attempt, and still belongs to its account */
  const wanted = (current: Attempt) =>
    mounted.current && attempt.current === current && current.ownerId === appState.currentUser?.id;

  /** Asks for the attempt's receipt. Null once the answer isn't wanted any more. */
  async function lookUp(current: Attempt, delays: number[]): Promise<Lookup | null> {
    let answer: Lookup = "unavailable";
    for (const delay of delays) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (!wanted(current)) return null;
      const { requestError, requestErrorStatus, response } = await api.submission.getSubmissionReceipt({
        operationId: current.operationId,
        expectedOwnerId: current.ownerId,
        problemId,
        ...(contestId == null ? {} : { contestId })
      });
      if (!wanted(current)) return null;
      if (response?.submissionId) return { submissionId: response.submissionId, acceptedAt: response.acceptedAt };
      if (response?.error === "OPERATION_OWNER_CHANGED") {
        refuseOwner(current);
        return null;
      }
      answer = !requestError && response?.error === "RECEIPT_NOT_FOUND" ? "missing" : "unavailable";
      // A refusal stays one
      if (requestErrorStatus >= 400 && requestErrorStatus < 500 && requestErrorStatus !== 429) break;
    }
    return answer;
  }

  /** The attempt's fate is known: nothing is left to ask or to repeat */
  function finish(current: Attempt, next: SubmissionReceiptStatus | null = null) {
    forgetOperation({ ...resource, userId: current.ownerId }, current.operationId);
    if (attempt.current !== current) return;
    attempt.current = null;
    setStatus(next);
  }

  /** Someone else has signed in, and this account's content must not be sent as theirs */
  function refuseOwner(current: Attempt) {
    // What became of a lost request can still be asked once its account is back
    if (current.lost) show(current, { kind: "owner-changed" });
    else finish(current, { kind: "owner-changed" });
  }

  function finishReceived(current: Attempt, receipt: Exclude<Lookup, string>) {
    finish(current, { kind: "found", ...receipt });
    options.onReceived?.();
  }

  const show = (current: Attempt, next: SubmissionReceiptStatus) => {
    if (wanted(current)) setStatus(next);
  };

  /** Whether the server may have dropped the attempt's receipt. The page then says so, and only the person can go on. */
  function expired(current: Attempt) {
    if (!operationExpired(current)) return false;
    show(current, { kind: "expired" });
    return true;
  }

  async function resolve(current: Attempt) {
    show(current, { kind: "checking" });
    const lookup = await lookUp(current, LOOKUP_DELAYS);
    if (!lookup) return;
    if (received(lookup)) finishReceived(current, lookup);
    // However old it is, a request without a receipt may still arrive. Only the person can give it up.
    else if (current.repeat) show(current, { kind: lookup, canRepeat: true });
    else show(current, { kind: lookup, canRepeat: false, sentAt: current.sentAt });
  }

  /** Notes the answer. Resolves with it only for a page that still waits for it, and still belongs to its account. */
  async function settle(current: Attempt, reply: SubmissionReply) {
    const awaited = wanted(current);
    const answer = await conclude(current, reply);
    return awaited ? answer : null;
  }

  async function conclude(current: Attempt, reply: SubmissionReply): Promise<SubmissionReply | null> {
    if (reply.response?.submissionId) {
      finish(current);
      return reply;
    }
    if (reply.response?.error === "OPERATION_OWNER_CHANGED") {
      refuseOwner(current);
      return null;
    }
    if (reply.response?.error === "OPERATION_CONFLICT") {
      const lookup = await lookUp(current, [0]);
      finish(current, { kind: "conflict", ...(lookup && received(lookup) ? lookup : {}) });
      return null;
    }
    // Only the last request creates a submission; before it, nothing can have been received
    if (current.repeat && submissionReplyUnknown(reply)) {
      current.lost = true;
      await resolve(current);
      return null;
    }
    // The server failed while answering, perhaps after it had stored the submission
    if (current.repeat && reply.requestErrorStatus === 500) {
      show(current, { kind: "checking" });
      const lookup = await lookUp(current, [0]);
      if (!lookup) return null;
      if (received(lookup)) {
        finishReceived(current, lookup);
        return null;
      }
      if (lookup === "unavailable") {
        current.lost = true;
        show(current, { kind: "unavailable", canRepeat: true });
        return null;
      }
    }
    // Why a repeat failed says nothing about the original request
    if (current.lost) show(current, { kind: "missing", canRepeat: true });
    else finish(current);
    return reply;
  }

  async function repeat() {
    const current = attempt.current;
    if (!current?.repeat || expired(current)) return null;
    setStatus({ kind: "checking" });
    const lookup = await lookUp(current, [0]);
    if (!lookup) return null;
    if (received(lookup)) {
      finishReceived(current, lookup);
      return null;
    }
    return await settle(current, await current.repeat());
  }

  async function submit(content: unknown, send: SendSubmission, asNew = false) {
    const ownerId = resource.userId;
    // An attempt of the account that was signed in here before is no business of this one
    if (attempt.current && attempt.current.ownerId !== ownerId) attempt.current = null;
    if (attempt.current && !asNew) {
      if (expired(attempt.current)) return null;
      if (attempt.current.repeat && attempt.current.content === content) return await repeat();
      setStatus({ kind: "changed" });
      return null;
    }
    if (attempt.current) finish(attempt.current);
    const now = Date.now();
    const current: Attempt = { operationId: uuid(), startedAt: now, sentAt: now, ownerId, content };
    attempt.current = current;
    setStatus(null);
    return await settle(
      current,
      await send({ operationId: current.operationId, expectedOwnerId: ownerId }, request => {
        current.repeat = () => {
          current.sentAt = Date.now();
          rememberOperation(resource, current);
          return request();
        };
        return current.repeat();
      })
    );
  }

  async function check() {
    const current = attempt.current;
    if (current && !expired(current)) await resolve(current);
  }

  function dismiss() {
    if (attempt.current) finish(attempt.current);
  }

  useEffect(() => {
    mounted.current = true;
    const remembered = resource.userId && recallOperation(resource);
    if (remembered) {
      attempt.current = { ...remembered, ownerId: resource.userId, lost: true };
      void check();
    }
    return () => {
      mounted.current = false;
    };
  }, []);

  return { status, submit, repeat, check, dismiss };
}
