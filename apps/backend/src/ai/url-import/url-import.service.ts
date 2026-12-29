import { Injectable } from "@nestjs/common";

import { admitUrl } from "./admission";
import { readProblemPage } from "./page";
import { UrlTransport } from "./transport";
import { URL_JUDGES, URL_PROBLEMS, UrlImportError, type UrlJudge, type UrlMaterial } from "./types";

import { aiSite } from "../configuration/site";
import { MetricsService } from "../../metrics/metrics.service";

const labels = ["judge", "code", "parser_version"] as const;

function refusal(error: unknown, fallback: UrlImportError) {
  if (!(error instanceof UrlImportError) || !Object.keys(URL_PROBLEMS).includes(error.code)) return fallback;
  const reasons: readonly string[] = URL_PROBLEMS[error.code];
  if (!reasons.includes(error.reason)) return fallback;
  return new UrlImportError(
    error.code as keyof typeof URL_PROBLEMS,
    error.reason,
    Number.isSafeInteger(error.sample) ? error.sample : undefined,
    Number.isSafeInteger(error.retryAfterSeconds) ? error.retryAfterSeconds : undefined
  );
}

/** Reads one public problem page. The caller has checked before that the account may import problems. */
@Injectable()
export class UrlImportService {
  constructor(
    private readonly transport: UrlTransport,
    private readonly metrics: MetricsService
  ) {}

  private readonly duration = this.metrics?.histogram(
    "libreoj_ai_url_import_seconds",
    [0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 7, 9, 10],
    labels
  );
  private readonly bytes = this.metrics?.histogram(
    "libreoj_ai_url_import_decoded_bytes",
    [4096, 16384, 65536, 262144, 524288, 1048576, 2097152],
    labels
  );
  private readonly outcomes = this.metrics?.counter("libreoj_ai_url_import_total", labels);

  /** The judges that this site has enabled, in a fixed order */
  enabled(): readonly UrlJudge[] {
    return aiSite().urlJudges;
  }

  async read(userId: number, url: string, signal?: AbortSignal): Promise<UrlMaterial> {
    const start = performance.now();
    const outcome = { judge: "unknown", code: "ok", parser_version: "none" };
    let bytes: number;
    let fallback: UrlImportError = new UrlImportError("URL_UNSUPPORTED", "link");
    try {
      if (signal?.aborted) throw new UrlImportError("URL_TIMEOUT", "timeout");
      const target = admitUrl(url, this.enabled());
      if (URL_JUDGES.includes(target.judge)) outcome.judge = target.judge;
      fallback = new UrlImportError("URL_TIMEOUT", "unreachable");
      const html = await this.transport.read(target, { userId, signal });
      bytes = Buffer.byteLength(html);
      if (signal?.aborted) throw new UrlImportError("URL_TIMEOUT", "timeout");
      fallback = new UrlImportError("URL_FORMAT_UNSUPPORTED", "layout");
      const material = readProblemPage(target, html, new Date());
      if (material.parserVersion.startsWith(`${outcome.judge}/`) && /^[a-z]+\/\d{1,8}$/.test(material.parserVersion))
        outcome.parser_version = material.parserVersion;
      return material;
    } catch (error) {
      const failure = refusal(error, fallback);
      outcome.code = failure.code;
      throw failure;
    } finally {
      this.duration?.observe(outcome, (performance.now() - start) / 1000);
      if (bytes !== undefined) this.bytes?.observe(outcome, bytes);
      this.outcomes?.inc(outcome);
    }
  }
}
