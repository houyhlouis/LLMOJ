import { randomUUID } from "crypto";

import { ExceptionFilter, Catch, ArgumentsHost, HttpException, Logger } from "@nestjs/common";

import { Response } from "express"; // eslint-disable-line import/no-extraneous-dependencies

import { RequestWithSession } from "./auth/auth.middleware";
import { RequestWithId } from "./common/request-id.middleware";
import { EventReportService, EventReportType } from "./event-report/event-report.service";
import { MetricsService } from "./metrics/metrics.service";
import { isAiRequest, AI_ERROR_REPORT_MESSAGE } from "./ai/ai-security";
import { urlErrorBody } from "./ai/ai-error-code";
import { UrlImportError } from "./ai/url-import/types";
import { localErrorDiagnostics, reportErrorClass, reportErrorMessage } from "./event-report/report-redaction";

import { unexpectedErrors } from "./event-report/unexpected-errors";
import { LockLeaseLostError } from "./redis/lock-lease";

const logger = new Logger("ErrorFilter");

const CONNECTION_ERROR_LOG_INTERVAL = 60 * 1000;

const statusCodes: Record<number, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  429: "RATE_LIMITED",
  500: "INTERNAL_ERROR",
  503: "SERVICE_UNAVAILABLE"
};

function publicError(exception: HttpException, requestId: string) {
  const statusCode = exception.getStatus();
  if (exception.cause instanceof UrlImportError) return { statusCode, requestId, ...urlErrorBody(exception.cause) };
  const response = exception.getResponse();
  const data = typeof response === "object" && response ? (response as Record<string, unknown>) : {};
  const code = data.error;
  const error =
    typeof code === "string" && code.length <= 80 && /^[A-Z][A-Z0-9_]*$/.test(code)
      ? code
      : (statusCodes[statusCode] ?? "HTTP_ERROR");
  return {
    statusCode,
    error,
    requestId,
    ...(error === "REJUDGE_IN_PROGRESS" && Number.isSafeInteger(data.batchId) ? { batchId: data.batchId } : {}),
    ...(error === "SESSION_REVOCATION_UNAVAILABLE" && data.outcome === "pending" ? { outcome: "pending" } : {})
  };
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  constructor(
    private readonly eventReportService: EventReportService,
    private readonly metricsService: MetricsService
  ) {}

  private readonly metricErrorCount = this.metricsService.counter("libreoj_error_count", ["error"]);

  private connectionErrorLoggedAt = -Infinity;

  catch(error: unknown, host: ArgumentsHost) {
    const contextType = host.getType();
    let request: RequestWithSession & RequestWithId;
    // Unhandled errors are only described in server logs; clients get a stable code and an ID to quote.
    let requestId: string = randomUUID();
    if (contextType === "http") {
      request = host.switchToHttp().getRequest<RequestWithSession & RequestWithId>();
      requestId = request.requestId ?? requestId;
      const response = host.switchToHttp().getResponse<Response>();
      if (!response.headersSent) {
        response.setHeader?.("X-Request-Id", requestId);
        if (error instanceof HttpException) {
          const body = publicError(error, requestId);
          if ("retryAfter" in body && body.retryAfter !== undefined)
            response.setHeader("Retry-After", String(body.retryAfter));
          response.status(error.getStatus()).send(body);
        } else if (error instanceof LockLeaseLostError) response.status(500).send({ error: error.code, requestId });
        else response.status(500).send({ error: "INTERNAL_ERROR", requestId });
      } else if (!response.writableEnded) response.end();
    }

    if (!(error instanceof HttpException)) {
      this.metricErrorCount.inc({ error: unexpectedErrors.record(error, requestId, request) });
      if (LockLeaseLostError.isShutdown(error)) return;
      if (error instanceof Error) {
        // Lost or refused connections (a dependency restarting or overloaded) are counted and logged at most once a
        // minute, without event reports.
        if (this.isignoredError(error)) {
          if (Date.now() - this.connectionErrorLoggedAt >= CONNECTION_ERROR_LOG_INTERVAL) {
            this.connectionErrorLoggedAt = Date.now();
            const description = isAiRequest(request?.originalUrl)
              ? reportErrorClass(error)
              : localErrorDiagnostics(error, request).message;
            logger.warn(`[${requestId}] Connection error, not logged again for a minute: ${description}`);
          }
          return;
        }

        // The error's class (never its message) is safe to log for AI requests.
        if (isAiRequest(request?.originalUrl))
          logger.error(`[${requestId}] ${AI_ERROR_REPORT_MESSAGE} (${reportErrorClass(error)})`);
        else {
          const { message, stack } = localErrorDiagnostics(error, request);
          logger.error(`[${requestId}] ${message}`, stack);
        }
      } else logger.error(`[${requestId}] ${reportErrorMessage(error, request)} (${reportErrorClass(error)})`);

      this.eventReportService.report({
        type: EventReportType.Error,
        error,
        request,
        requestId,
        message: "ErrorFilter caught an unexpected exception."
      });
    }
  }

  isignoredError(error: Error) {
    if (error.message.includes("Too many connections")) return true;
    if (error.message === "connect ETIMEDOUT") return true;
    if (error.message === "Connection lost: The server closed the connection.") return true;
    if (error.message === "read ECONNRESET") return true;

    return false;
  }
}
