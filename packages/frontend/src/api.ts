import { appState } from "./appState";
import { makeToBeLocalizedText, ToBeLocalizedText } from "./locales";
import type { CaptchaAction, CaptchaController, CaptchaResult } from "./utils/hooks/useCaptcha";
import { ProofOfWorkAction, ProofOfWorkResult, solveProofOfWork } from "./utils/proofOfWork";
import { REAUTHENTICATION_REQUIRED } from "./utils/reauthentication";
import { ApiReply, describeFailure, errorCode, RequestOptions, send } from "./utils/transport";

// Refusals that say more than their HTTP status: each has its own message (common.request_error.code)
const CODED_REQUEST_ERRORS = new Set([
  "DATA_VERSION_UNAVAILABLE",
  "HACK_TARGET_DATA_UNAVAILABLE",
  "SESSION_STORE_UNAVAILABLE",
  "SESSION_REVOCATION_UNAVAILABLE"
]);

export interface ApiResponse<T> {
  /** Only with a captcha, which the person can close, or with a `signal` */
  requestCancelled?: boolean;
  requestError?: ToBeLocalizedText;
  requestErrorStatus?: number;
  requestErrorCode?: string;
  /** The server's ID for a failed request; its error log quotes the same ID. */
  requestId?: string;
  /** The request never left this page: its captcha or proof of work couldn't be fetched. */
  requestNotSent?: boolean;
  /** The change may have been made although nothing confirms it: sending it again could make it twice. */
  requestUnconfirmed?: boolean;
  /**
   * For a failure that isn't the server's refusal (no usable answer, or an error inside the server): what to tell the
   * person, as finished text in the site's current language, for code that has no localizer at hand
   */
  requestFailure?: string;
  response?: T;
}

// Failures that have a message for their HTTP status (common.request_error)
const DESCRIBED_STATUSES = new Set([400, 401, 403, 404, 409, 413, 429, 500, 502, 503, 504]);

/** What to tell the person about an answer that is an error, or about a missing one */
function localizeFailure(reply: ApiReply, code: string): ToBeLocalizedText {
  const { lost, status, requestId, unconfirmed } = reply;
  if (lost || unconfirmed) return Object.assign(() => describeFailure(reply), { isToBeLocalizedText: true as true });
  if (code === REAUTHENTICATION_REQUIRED)
    return makeToBeLocalizedText("common.request_error.reauthentication_required");
  if (CODED_REQUEST_ERRORS.has(code)) return makeToBeLocalizedText(`common.request_error.code.${code}`);
  if (status >= 500 && requestId)
    return makeToBeLocalizedText("common.request_error.server_error_with_id", { id: requestId });
  if (DESCRIBED_STATUSES.has(status)) return makeToBeLocalizedText(`common.request_error.${status}`);
  return makeToBeLocalizedText("common.request_error.unknown", { text: `HTTP ${status}` });
}

async function request<T>(
  path: string,
  method: "get" | "post",
  params?: any,
  body?: any,
  captchaResult?: CaptchaResult,
  proofOfWorkResult?: ProofOfWorkResult,
  options?: RequestOptions
): Promise<ApiResponse<T>> {
  const reply = await send({
    path,
    method,
    params,
    body,
    headers: {
      ...(captchaResult ? { "X-Captcha-Result": JSON.stringify(captchaResult) } : {}),
      ...(proofOfWorkResult ? { "X-Proof-Of-Work": JSON.stringify(proofOfWorkResult) } : {})
    },
    singleUse: !!(captchaResult || proofOfWorkResult),
    signal: options?.signal,
    timeoutMs: options?.timeoutMs
  });
  if (reply.lost === "cancelled") return { requestCancelled: true };
  if (!reply.lost && [200, 201].includes(reply.status)) return { response: reply.data };
  const code = errorCode(reply.data);
  return {
    requestErrorStatus: reply.status,
    requestErrorCode: code,
    requestId: reply.requestId,
    ...(reply.unconfirmed ? { requestUnconfirmed: true } : {}),
    requestFailure: describeFailure(reply),
    requestError: localizeFailure(reply, code)
  };
}

import * as api from "./api-generated";
export default api;

interface PostApiOptions {
  captchaAction?: CaptchaAction;
  proofOfWorkAction?: ProofOfWorkAction;
}

type CaptchaActionFromOptions<Options extends PostApiOptions> = Options extends { captchaAction: infer Action }
  ? Extract<Action, CaptchaAction>
  : never;

type PlainApi<RequestType, ResponseType> = (
  request: RequestType,
  requestOptions?: RequestOptions
) => Promise<ApiResponse<ResponseType>>;

type PostApi<BodyType, ResponseType, Options extends PostApiOptions> = Options extends {
  captchaAction: CaptchaAction;
}
  ? (
      requestBody: BodyType,
      captcha: CaptchaController<CaptchaActionFromOptions<Options>>,
      requestOptions?: RequestOptions
    ) => Promise<ApiResponse<ResponseType>>
  : PlainApi<BodyType, ResponseType>;

class ProofOfWorkAcquisitionError extends Error {
  constructor(readonly requestError: ToBeLocalizedText) {
    super("Failed to acquire proof of work");
  }
}

let proofOfWorkAcquisitionQueue = Promise.resolve();

const acquireProofOfWork = async (action: ProofOfWorkAction): Promise<ProofOfWorkResult> => {
  const previousAcquisition = proofOfWorkAcquisitionQueue;
  let releaseAcquisition: () => void;
  proofOfWorkAcquisitionQueue = new Promise(resolve => {
    releaseAcquisition = resolve;
  });
  await previousAcquisition;

  try {
    const { requestError, response } = await request<ApiTypes.IssueProofOfWorkChallengeResponseDto>(
      "proofOfWork/issueChallenge",
      "post",
      null,
      { action }
    );
    if (requestError) throw new ProofOfWorkAcquisitionError(requestError);
    if (!response) throw new Error("Proof-of-work challenge endpoint returned no response");
    return await solveProofOfWork(response);
  } finally {
    releaseAcquisition();
  }
};

export function createPostApi<BodyType, ResponseType, Options extends PostApiOptions = {}>(
  path: string,
  options: Options
): PostApi<BodyType, ResponseType, Options>;

export function createPostApi<BodyType, ResponseType>(path: string, options: PostApiOptions) {
  return async (requestBody: BodyType, ...rest: unknown[]): Promise<ApiResponse<ResponseType>> => {
    const captcha = options.captchaAction && (rest.shift() as CaptchaController<CaptchaAction>);
    const requestOptions = rest[0] as RequestOptions;
    if (options.captchaAction && (!captcha || captcha.action !== options.captchaAction)) {
      throw new Error(`API ${path} requires captcha action ${options.captchaAction}`);
    }

    let acquisition;
    if (options.captchaAction) {
      try {
        acquisition = await captcha.acquireToken();
      } catch (error) {
        console.error("Captcha acquisition failed:", String(error));
        return {
          requestError: makeToBeLocalizedText("common.request_error.403"),
          requestNotSent: true
        };
      }
    }

    try {
      if (acquisition && acquisition.status === "cancelled") return { requestCancelled: true };

      let proofOfWorkResult: ProofOfWorkResult | undefined;
      try {
        if (options.proofOfWorkAction && !appState.currentUserHasPrivilege("SkipRecaptcha")) {
          proofOfWorkResult = await acquireProofOfWork(options.proofOfWorkAction);
        }
      } catch (error) {
        console.error("Proof-of-work acquisition failed:", String(error));
        if (error instanceof ProofOfWorkAcquisitionError)
          return { requestError: error.requestError, requestNotSent: true };
        throw error;
      }

      return await request<ResponseType>(
        path,
        "post",
        null,
        requestBody,
        acquisition && acquisition.status === "success" ? acquisition.result : undefined,
        proofOfWorkResult,
        requestOptions
      );
    } finally {
      if (acquisition) acquisition.consume();
    }
  };
}

export function createGetApi<QueryType, ResponseType>(path: string): PlainApi<QueryType, ResponseType> {
  return async (requestQuery: QueryType, requestOptions?: RequestOptions): Promise<ApiResponse<ResponseType>> =>
    await request<ResponseType>(path, "get", requestQuery, null, undefined, undefined, requestOptions);
}
