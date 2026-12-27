import { randomUUID } from "crypto";

import { Injectable, Logger, NestMiddleware } from "@nestjs/common";

import { Request, Response } from "express"; // eslint-disable-line import/no-extraneous-dependencies

const logger = new Logger("RequestId");
const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface RequestWithId extends Request {
  requestId?: string;
}

/**
 * Every API response carries an `X-Request-Id`. Error responses and server logs quote the same ID, so a user can
 * report it and an administrator can find the matching log line.
 */
@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: RequestWithId, res: Response, next: () => void): void {
    const supplied = req.headers["x-request-id"];
    const id =
      typeof supplied === "string" &&
      supplied.length === 36 &&
      validId.test(supplied) &&
      (req.headersDistinct?.["x-request-id"]?.length ?? 1) === 1
        ? supplied
        : randomUUID();
    req.requestId = id;
    res.setHeader("X-Request-Id", id);
    const started = performance.now();
    let done = false;
    const record = (gone: boolean) => {
      if (done) return;
      done = true;
      const elapsed = Math.round(performance.now() - started);
      if (!gone && elapsed < 60000) return;
      // Express's route template is server-defined. Never fall back to the incoming URL.
      const path = req.route?.path;
      const route = typeof path === "string" && /^\/[a-zA-Z0-9/_:-]{1,120}$/.test(path) ? path : "unmatched";
      logger.warn(`[${id}] ${route} ${gone ? "client gone" : res.statusCode} ${elapsed}ms`);
    };
    res.once("finish", () => record(false));
    res.once("close", () => record(!res.writableFinished));
    next();
  }
}
