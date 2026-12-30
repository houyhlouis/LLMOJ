import axios from "axios";
import { v4 as uuid } from "uuid";

import { appState } from "@/appState";
import { isForgotten } from "@/utils/operationKey";
import { confirmIdentity, needsReauthentication } from "@/utils/reauthentication";
import { apiSameOrigin, noteSessionEnded, responseRequestId, sessionHeaders } from "@/utils/session";

/*
 * The one way from the pages to the API: api.ts, extensionApi.ts and pages/ai/api.ts send their requests through `send`.
 * It gives every request a deadline, lets its caller cancel it, and says what is known when no answer comes back.
 *
 * Headers, parameters and bodies hold sessions, passwords, private statements and test data, and the error objects of
 * the HTTP client hold all of these. So no such error leaves this file, and the console gets nothing but the fields of
 * `RequestFailure`.
 */

export interface RequestOptions {
  /** Cancels the request. This doesn't undo a change: the server may have made it already. */
  signal?: AbortSignal;
  /** How long the server may stay silent. By default as long as the route may need. */
  timeoutMs?: number;
}

export interface ApiRequest extends RequestOptions {
  /** The route below `api/`, e.g. "problem/getProblem" */
  path: string;
  method: "get" | "post";
  params?: unknown;
  body?: unknown;
  /** In addition to the session's */
  headers?: Record<string, string>;
  /** The headers hold an answer to a captcha or a proof of work, so the same request can't be sent again */
  singleUse?: boolean;
}

/**
 * Why there's no answer: the caller cancelled the request, the server stayed silent too long, the connection failed,
 * something came back that no route of the API answers, or the request wasn't sent because its key is too old to tell
 * whether an earlier try has succeeded.
 */
export type RequestLoss = "cancelled" | "timeout" | "connection" | "unreadable" | "outdated";

export interface ApiReply {
  lost?: RequestLoss;
  /** With an answer: its HTTP status and its content, or `undefined` for an error page that isn't the API's */
  status?: number;
  data?: any;
  /** The ID under which the server's log knows the request */
  requestId?: string;
  /** The change may have been made although nothing confirms it, and sending it again could make it twice */
  unconfirmed: boolean;
}

/** What the browser's console is told about a failed request: nothing that was sent, and no text from the answer */
interface RequestFailure {
  route: string;
  outcome: number | RequestLoss;
  /** The server's error code */
  code?: string;
  requestId?: string;
  elapsedMs: number;
}

// Most routes are POST requests, so what a request does shows in its name only. These read, prepare something that means
// nothing until it's used, or sign in or out: sending them again does no harm. Every other one counts as a change.
// test/transport.test.cjs checks that each route of the generated client is known here or named like a change.
const HARMLESS_ACTION = /^((get|list|query|search|download|export|inspect|validate)($|[A-Z])|prepare[A-Z])/;
const HARMLESS_ROUTES = new Set([
  "ai/candidate",
  "ai/deploymentIdentity",
  "ai/failureArtifact",
  "ai/failures",
  "ai/importPreflight",
  "ai/jobDetail",
  "ai/jobs",
  "ai/jobsSummary",
  "ai/modelSettings",
  "ai/models",
  "ai/previewModelCheck",
  "ai/retryPreview",
  "ai/test",
  "ai/tutorialStatus",
  "ai/usage",
  "ai/v2/estimate",
  "auth/login",
  "auth/logout",
  "auth/moveSessionToCookie",
  "auth/sendEmailVerificationCode",
  "capacity/hint",
  "capacity/status",
  "contest/archive",
  "contest/clarifications",
  "contest/detail",
  "contest/problem",
  "contest/ranklist",
  "contest/rejudgeBatch",
  "contest/rejudgeBatches",
  "contest/rejudgeCandidate",
  "contest/statement",
  "contest/submission",
  "contest/submissions",
  "contest/summaries",
  "contest/summary",
  "hack/config",
  "hack/eligibility",
  "problem/archiveUpload/part",
  "problem/archiveUpload/prepare",
  "problem/archiveUpload/status",
  "proofOfWork/issueChallenge",
  "selfEval/info",
  "site-management/diagnosticBundle",
  "team/assignment",
  "team/invitations",
  "team/joinPreview",
  "team/members",
  "twoFactor/beginPasskeyRegistration",
  "twoFactor/beginTotpSetup",
  "twoFactor/completeLogin",
  "twoFactor/reauthenticate"
]);

/** Whether a request may change something on the server, so that sending it twice could change it twice */
export function isChange(path: string, method: "get" | "post"): boolean {
  return method !== "get" && !HARMLESS_ROUTES.has(path) && !HARMLESS_ACTION.test(path.slice(path.lastIndexOf("/") + 1));
}

const READING_TIMEOUT_MS = 60 * 1000;
const CHANGE_TIMEOUT_MS = 5 * 60 * 1000;
// Packages, archives, whole contests and AI providers: these answers wait for a lot of work, so they get the hour that
// the reverse proxy gives them (config/nginx.conf.example).
const WORK_TIMEOUT_MS = 60 * 60 * 1000;
const WORK_ROUTES = new Set([
  "ai/models",
  "ai/test",
  "contest/applyRejudge",
  "contest/archive",
  "contest/download",
  "contest/export",
  "contest/rejudge",
  "contest/rejudgeCandidate",
  "contest/resumeRejudge",
  "contest/revertRejudge",
  "contest/startRejudge",
  "contest/statement",
  "migration/migrateUser",
  "problem/addProblemFile",
  "problem/applyTestDataZip",
  "problem/archiveUpload/complete",
  "problem/deleteProblem",
  "problem/downloadProblemFiles",
  "problem/exportPackage",
  "problem/importPackage",
  "problem/importTestDataZip",
  "problem/inspectPackage",
  "problem/inspectTestDataZip",
  "problem/validateJudgeData",
  "site-management/diagnosticBundle",
  "team/exportAssignment",
  "team/uploadFile"
]);

const defaultTimeout = (path: string, change: boolean) =>
  WORK_ROUTES.has(path) ? WORK_TIMEOUT_MS : change ? CHANGE_TIMEOUT_MS : READING_TIMEOUT_MS;

const REPEAT_AFTER_MS = 60 * 1000;
const MAX_REMEMBERED = 50;
/** When each kind of failure was last written to the console: a page that polls doesn't fill it with the same line */
const written = new Map<string, number>();

function report(failure: RequestFailure) {
  const kind = [failure.route, failure.outcome, failure.code].join(" ");
  const now = Date.now();
  if (now - written.get(kind) < REPEAT_AFTER_MS) return;
  written.delete(kind);
  written.set(kind, now);
  if (written.size > MAX_REMEMBERED) written.delete(written.keys().next().value);
  console.warn("API request failed:", failure);
}

/** The server's error code in an answer. Other text there, e.g. of a proxy, isn't one. */
export const errorCode = (data: any): string | undefined =>
  typeof data?.error === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(data.error) ? data.error : undefined;

/** Sends a request and always resolves. Whatever goes wrong is in the reply. */
export async function send(request: ApiRequest, confirmed = false): Promise<ApiReply> {
  const { path, method, params, body, signal } = request;
  if (signal?.aborted) return { lost: "cancelled", unconfirmed: false };
  const change = isChange(path, method);
  // A change that names its operation, or the revision it was made from, is made once however often it's sent
  const { revision, clientOperationId, operationId = clientOperationId } = (body ?? {}) as Record<string, unknown>;
  const countsTwice = change && typeof operationId !== "string" && typeof revision !== "string";
  if (typeof operationId === "string" && isForgotten(operationId)) return { lost: "outdated", unconfirmed: false };
  const timeoutMs = request.timeoutMs || defaultTimeout(path, change);
  const { token } = appState;
  // The server takes over this ID, so that a request without an answer can be found in its log too. Another origin gets
  // no header that a preflight would have to allow.
  const ownId = apiSameOrigin() ? uuid() : undefined;
  const started = Date.now();

  const controller = new AbortController();
  let lost: RequestLoss;
  let settled = false;
  let timer: ReturnType<typeof setTimeout>;
  const giveUp = (reason: RequestLoss) => {
    if (settled) return;
    lost ??= reason;
    controller.abort();
  };
  const cancel = () => giveUp("cancelled");
  // A large answer over a slow connection takes its time, but it shows signs of life
  const heardFrom = () => {
    clearTimeout(timer);
    if (!settled) timer = setTimeout(() => giveUp("timeout"), timeoutMs);
  };

  let response: { status: number; headers?: any; data?: any };
  signal?.addEventListener("abort", cancel, { once: true });
  heardFrom();
  try {
    response = await axios(`${window.apiEndpoint}api/${path}`, {
      method,
      params,
      data: body == null ? undefined : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        ...sessionHeaders(token),
        ...(ownId ? { "X-Request-Id": ownId } : {}),
        ...request.headers
      },
      signal: controller.signal,
      onDownloadProgress: heardFrom,
      validateStatus: () => true
    });
  } catch {
    lost ??= "connection";
  } finally {
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }

  if (response?.headers?.["x-session-ended"]) noteSessionEnded(token);
  if (!(response?.status > 0)) lost ??= "connection";
  if (lost === "cancelled") return { lost, unconfirmed: countsTwice };

  const succeeded = !lost && [200, 201].includes(response.status);
  // The client leaves an answer that isn't JSON as text, e.g. a gateway's error page. An empty one says it's done.
  const data = lost
    ? undefined
    : typeof response.data !== "string"
      ? response.data
      : succeeded && !response.data
        ? {}
        : undefined;
  // A sensitive change refused for want of a recent password entry changed nothing: confirm and send it again
  if (!confirmed && !request.singleUse && needsReauthentication(data) && (await confirmIdentity()))
    return await send(request, true);
  if (succeeded && data === undefined) lost = "unreadable";
  // Nobody but this page knows how a request without an answer is called. An answer brings the ID it was logged under,
  // unless it comes from a gateway.
  const requestId = responseRequestId(response?.headers, data);
  if (lost || !succeeded)
    report({
      // Without what a path names or searches for
      route: path.replace(/\?.*$/s, "").replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "{id}"),
      outcome: lost ?? response.status,
      code: errorCode(data),
      requestId: requestId ?? ownId,
      elapsedMs: Date.now() - started
    });
  if (lost) return { lost, requestId: requestId ?? ownId, unconfirmed: countsTwice };
  // A gateway that gives up waiting doesn't stop the server's work
  const unconfirmed = countsTwice && [502, 504].includes(response.status) && !errorCode(data);
  return { status: response.status, data, requestId: requestId ?? (unconfirmed ? ownId : undefined), unconfirmed };
}

const withId = (requestId: string | undefined, text: [zh: string, en: string]): [string, string] =>
  requestId
    ? [
        `${text[0]}如果一直出现，请把错误编号告诉管理员：${requestId}`,
        `${text[1]} If it keeps happening, give the administrator this error ID: ${requestId}`
      ]
    : text;

/**
 * Tells the person, in the site's current language, about a failure that isn't the server's refusal: no usable answer,
 * or an error inside the server. `undefined` for any other reply.
 */
export function describeFailure({ lost, status, requestId, unconfirmed }: ApiReply): string | undefined {
  if (!lost && !unconfirmed && !(status >= 500 && requestId)) return undefined;
  const [zh, en] = unconfirmed
    ? withId(lost === "timeout" || status === 504 ? requestId : undefined, [
        "没有收到服务器的确认，这次更改可能已经生效。请先查看结果，再决定是否重试。",
        "The server's confirmation didn't arrive, so this change may already have been made. Check before you try again."
      ])
    : lost === "timeout"
      ? withId(requestId, [
          "服务器长时间没有响应，请稍后重试。",
          "The server took too long to answer. Please try again later."
        ])
      : lost === "unreadable"
        ? ["服务器返回了无法识别的内容，请稍后重试。", "The server's answer couldn't be read. Please try again later."]
        : lost === "outdated"
          ? [
              "上次提交是几周前的事了。请先查看是否已经创建，如果没有，再提交一次。",
              "You first sent this weeks ago. Check whether it was created then, and if not, send it once more."
            ]
          : lost
            ? ["网络连接中断，请重试。", "The connection was lost. Please try again."]
            : withId(requestId, ["服务器错误，请稍后重试。", "Server error. Please try again later."]);
  return appState.locale === "zh_CN" ? zh : en;
}

export interface TransferError {
  /** The HTTP client's own code for it, e.g. for a timeout */
  code?: string;
  /** The storage server's HTTP status, when it refused the file */
  status?: number;
  /** What to tell the person, in the site's current language */
  text: string;
}

/** What may be known about a file that didn't reach the storage: its signed address and form fields may not */
export function describeTransferError(error: any): TransferError {
  const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,31}$/.test(error.code) ? error.code : undefined;
  const status = Number.isInteger(error?.response?.status) && error.response.status ? error.response.status : undefined;
  const [zh, en] = ["ECONNABORTED", "ETIMEDOUT"].includes(code)
    ? ["上传超时，请检查网络后重试。", "The upload timed out. Check your connection and try again."]
    : status
      ? [`存储服务器拒绝了文件（HTTP ${status}）。`, `The storage server refused the file (HTTP ${status}).`]
      : ["上传时网络连接中断，请重试。", "The connection was lost during the upload. Please try again."];
  return { code, status, text: appState.locale === "zh_CN" ? zh : en };
}
