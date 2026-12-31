import { appState } from "@/appState";
import { noteSessionEnded, sessionHeaders } from "@/utils/session";
import { describeFailure, errorCode, send } from "@/utils/transport";
import { aiError } from "./api";
import type { AuthoringPlan } from "./authoring";
import type { UrlProblem } from "./urlImport";

/*
 * One AI job for its author (`api/ai/v2/jobs/{id}`): its current state, what happens to it while it runs, and the two
 * things its author can do to it; and how work on a solution starts (`api/ai/v2/estimate` and `/jobs`). The backend's
 * ai/v2/views.ts, ai/v2/contracts.ts and ai/agent/admission-schema.ts define what these routes answer.
 */

// The types are generated with the API's client, so a page that disagrees with the server doesn't compile. A count that
// is null is unknown, and never shown as zero.
export type AiJobStatus = Omit<ApiTypes.AiJobStatusV2Dto, "unchanged" | "version">;
export type AiJobPhase = AiJobStatus["phase"];
export type AiJobStop = AiJobStatus["cancellation"];
export type AiRetryChoice = AiJobStatus["resume"][number];
export type AiJobArtifacts = ApiTypes.AiArtifactsV2Dto;
export type AiJobVerification = ApiTypes.AiVerificationV2Dto;
export type AiRetryPlan = ApiTypes.AiRetryPreviewV2Dto;
export type AiJobEvent = ApiTypes.AiJobEventDto;
export type AiSolutionReport = AiJobVerification["solution"];
export type AiSolutionCheck = AiSolutionReport["checks"][number];
export type AiWorkScope = ApiTypes.AiSolveEstimateV2Dto | ApiTypes.AiVerifyEstimateV2Dto | ApiTypes.AiDataEstimateV2Dto;
export type AiWorkEstimate = ApiTypes.AiEstimateViewV2Dto;
export type AiWorkConfirmation = ApiTypes.AiStartV2Dto;

/** How the programs of an interactive or a communication problem got on with each other, without what they wrote */
export interface AiProtocol {
  version: 1;
  pin: string;
  /** What nobody declared enough about to check it */
  unchecked: string[];
  roles: string[];
  assurance: "independent" | "author-only" | "none";
  agreement: "agree" | "disagree" | "unknown";
  checks: {
    kind: "inspect" | "link" | "simulate" | "malformed";
    simulator: "author" | "draft" | "independent" | "none";
    example: number | null;
    fault: string | null;
    stage: 1 | 2 | null;
    status: "passed" | "failed";
    diagnosis: { role: string; cause: string; declaration?: number } | null;
    truncated: boolean;
    transcript: {
      stage: 1 | 2;
      direction: "to_solution" | "to_helper";
      atMs: number;
      bytes: number;
      frame: "message" | "query" | "answer" | "invalid";
    }[];
  }[];
  omitted: number;
}

type VerificationOutcome = "pass" | "fail" | "inconclusive";
/** What the site's own checks say about test data or a helper program that a job has made or looked at */
export interface AiVerificationReport {
  version: 1;
  id: string;
  revision: number;
  goal: "data" | "strengthen" | "validator" | "checker" | "helper" | "repair";
  /** None while nothing is decided */
  report: {
    protocol?: AiProtocol;
    state: VerificationOutcome;
    /** Solutions that should be independent look alike */
    similar: boolean;
    obligations: { id: string; outcome: VerificationOutcome; evidence?: string[]; missing?: string }[];
    coverage: { id: number; cases: number; distinct: number }[];
    targets: {
      family: string;
      kind: "wrong" | "slow";
      applicable: number;
      tested: number;
      unknown: number;
      kills: number;
      /** Whether the type of defect was confirmed on its own, not only that the program fails */
      familyVerified?: boolean;
    }[];
    /** Kinds of defects for which there was no realistic wrong solution */
    uncoveredFamilies?: string[];
    /** Small changes of the reference: a hint only, never evidence */
    mutations?: { family: string; tested: number; rejected: number; unknown: number }[];
    /** Numbers of cases, and of defects in the order of `targets`, both from 1 */
    changes: {
      added: number[];
      removed: number[];
      replaced: number[];
      newlyDetected: number[];
      surviving: number[];
      lost: number[];
      unknown: number;
    } | null;
    helper: { role: "validator" | "checker" | "interactor" | "manager"; source: string } | null;
  } | null;
  /** The programs that caused a failure and that a new job may repair */
  repairs: ("validator" | "checker" | "generator" | "solution")[];
}

/** Why a request brought nothing. `code` is the server's; without one, no answer arrived. */
export class AiJobError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    /** The change may have been made all the same: read the job before sending the same confirmation again */
    readonly unconfirmed = false,
    /** More about a problem link that brought nothing */
    readonly problem?: UrlProblem
  ) {
    super(message);
  }

  /** The job isn't there for this account any more */
  get denied() {
    return ["PERMISSION_DENIED", "NO_SUCH_JOB", "NO_SUCH_PROBLEM"].includes(this.code);
  }
}

const jobPath = (id: string, part = "") => `ai/v2/jobs/${encodeURIComponent(id)}${part}`;

interface JobRequest {
  method: "get" | "post";
  params?: unknown;
  body?: unknown;
  signal?: AbortSignal;
}

/** Only a name and two numbers: the texts are the page's own */
function urlProblem(data: { reason?: unknown; sample?: unknown; retryAfter?: unknown }): UrlProblem {
  const count = (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined;
  return {
    reason: typeof data.reason === "string" ? data.reason : undefined,
    sample: count(data.sample),
    retryAfter: count(data.retryAfter)
  };
}

async function request<T>(path: string, options: JobRequest): Promise<T> {
  const reply = await send({ path, ...options });
  if (reply.lost === "cancelled") throw new DOMException("Cancelled.", "AbortError");
  const code = errorCode(reply.data);
  // Some refusals come with a status of success
  if (reply.lost || code || ![200, 201].includes(reply.status))
    throw new AiJobError(
      code ? aiError(code) : describeFailure(reply),
      code ?? { 403: "PERMISSION_DENIED", 404: "NO_SUCH_JOB" }[reply.status],
      options.method === "post" &&
        reply.lost !== "outdated" &&
        (reply.unconfirmed || !!reply.lost || reply.status >= 500),
      code?.startsWith("URL_") ? urlProblem(reply.data) : undefined
    );
  return reply.data;
}
const call = <T>(id: string, part: string, options: JobRequest) => request<T>(jobPath(id, part), options);

type Unchanged = { unchanged: true; revision: number };
type Current = AiJobStatus & { unchanged: false };

export const readJob = (id: string, signal: AbortSignal, ifRevision?: number) =>
  call<Unchanged | Current>(id, "", { method: "get", signal, params: ifRevision ? { ifRevision } : undefined });
export const readJobArtifacts = (id: string, signal: AbortSignal) =>
  call<AiJobArtifacts>(id, "/artifacts", { method: "get", signal });
export const readJobVerification = (id: string, signal: AbortSignal) =>
  call<AiJobVerification>(id, "/verification", { method: "get", signal });
export const readVerificationReport = (id: string, signal: AbortSignal) =>
  call<AiVerificationReport>(id, "/verification-report", { method: "get", signal });
export const previewRetry = (id: string, { mode, role, review }: AiRetryChoice, signal: AbortSignal) =>
  call<AiRetryPlan>(id, "/retry", {
    method: "get",
    signal,
    params: { mode, ...(role ? { role } : {}), ...(review && { review }) }
  });
/** Sent again with the same body, a confirmed retry is still the same one */
export const confirmRetry = (id: string, { choice: { mode, role, review }, revision, previewDigest }: AiRetryPlan) =>
  call<unknown>(id, "/retry", {
    method: "post",
    body: { mode, ...(role ? { role } : {}), ...(review && { review }), expectedRevision: revision, previewDigest }
  });
/** Stops this attempt, however far it has got meanwhile */
export const cancelJob = (id: string, expectedRevision: number, attempt: number) =>
  call<unknown>(id, "/cancel", { method: "post", body: { expectedRevision, attempt } });

/** What a piece of work would do and use. Nothing is started or paid for. */
export const estimateWork = (body: AiWorkScope, signal: AbortSignal) =>
  request<AiWorkEstimate>("ai/v2/estimate", { method: "post", body, signal });
/** Sent again with the same body, it's still the same job */
export const startWork = (body: AiWorkConfirmation) =>
  request<ApiTypes.AiAdmittedV2Dto>("ai/v2/jobs", { method: "post", body });

/** What creating or completing a problem would do. Nothing is started or paid for; an upload is kept for a while. */
export const estimateAuthoring = (body: Record<string, unknown>, signal: AbortSignal) =>
  request<AuthoringPlan>("ai/v2/estimate", { method: "post", body, signal });
/** Sent again with the same body, it's still the same job */
export const startAuthoring = (body: Record<string, unknown>) =>
  request<ApiTypes.AiAdmittedV2Dto>("ai/v2/jobs", { method: "post", body });

/** The program that passed its checks, as it was checked. It's only for the account that asked for it. */
export async function readSolution(id: string, digest: string, signal: AbortSignal): Promise<Blob> {
  const { token } = appState;
  const response = await fetch(`${window.apiEndpoint}api/${jobPath(id, "/solution")}?digest=${digest}`, {
    headers: sessionHeaders(token),
    credentials: "same-origin",
    cache: "no-store",
    signal
  }).catch((): null => null);
  if (response?.headers.get("x-session-ended")) noteSessionEnded(token);
  const file = response?.status === 200 ? await response.blob().catch((): null => null) : null;
  if (signal.aborted || appState.token !== token) throw new DOMException("Cancelled.", "AbortError");
  if (file) return file;
  const code = response && !file ? errorCode(await response.json().catch(() => undefined)) : undefined;
  throw new AiJobError(
    code ? aiError(code) : describeFailure({ lost: "connection", unconfirmed: false }),
    code ?? { 403: "PERMISSION_DENIED", 404: "NO_SUCH_JOB" }[response?.status]
  );
}

interface StreamEvent {
  id?: string;
  event: string;
  data: string;
}

/** Splits a text/event-stream into its events, however the connection cuts it into pieces. */
export class EventStreamParser {
  /** In milliseconds, once the server has named one */
  retry?: number;

  private rest = "";

  private fields: Partial<StreamEvent> = {};

  private data: string[] = [];

  push(text: string): StreamEvent[] {
    this.rest += text;
    const events: StreamEvent[] = [];
    for (;;) {
      const end = this.rest.search(/[\r\n]/);
      // A CR at the end may be the first half of a CRLF
      if (end < 0 || (this.rest[end] === "\r" && end === this.rest.length - 1)) return events;
      const line = this.rest.slice(0, end);
      this.rest = this.rest.slice(end + (this.rest.startsWith("\r\n", end) ? 2 : 1));
      if (line) this.field(line);
      else {
        if (this.data.length) events.push({ event: "message", ...this.fields, data: this.data.join("\n") });
        this.fields = {};
        this.data = [];
      }
    }
  }

  private field(line: string) {
    // A line that starts with a colon is a comment, e.g. a heartbeat
    const colon = line.indexOf(":");
    if (colon === 0) return;
    const name = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (name === "data") this.data.push(value);
    else if (name === "event" || name === "id") this.fields[name] = value;
    else if (name === "retry" && /^\d+$/.test(value)) this.retry = Number(value);
  }
}

export interface StreamHandlers {
  onEvent(event: StreamEvent): void;
  /** Anything at all arrived, e.g. a heartbeat */
  onAlive(): void;
}

/**
 * Reads a job's events until the connection ends, and throws an `AiJobError` if there was none. Returns how long the
 * server wants to be left alone, in milliseconds.
 */
export async function followJob(
  id: string,
  cursor: string,
  signal: AbortSignal,
  { onEvent, onAlive }: StreamHandlers
): Promise<number> {
  const { token } = appState;
  let response: Response;
  try {
    // `EventSource` can't send the session's headers. The cursor goes in the address, since another origin would have
    // to allow the header for it.
    response = await fetch(
      `${window.apiEndpoint}api/${jobPath(id, "/events")}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
      {
        headers: { Accept: "text/event-stream", ...sessionHeaders(token) },
        credentials: "same-origin",
        cache: "no-store",
        signal
      }
    );
  } catch {
    throw new AiJobError("");
  }
  if (response.headers.get("x-session-ended")) noteSessionEnded(token);
  if (response.status !== 200 || !/^text\/event-stream/.test(response.headers.get("content-type") || "")) {
    const code = errorCode(await response.json().catch(() => undefined));
    throw new AiJobError(
      "",
      code ?? { 403: "PERMISSION_DENIED", 404: "NO_SUCH_JOB", 429: "STREAM_LIMIT" }[response.status]
    );
  }
  const reader = response.body.getReader(),
    decoder = new TextDecoder(),
    parser = new EventStreamParser();
  try {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- One piece after the other
      const { done, value } = await reader.read();
      if (done) break;
      onAlive();
      parser.push(decoder.decode(value, { stream: true })).forEach(onEvent);
    }
  } catch {
    // The connection broke, or brought something unreadable: that ends it like any other end
  } finally {
    reader.cancel().catch(() => {});
  }
  return parser.retry ?? 0;
}
