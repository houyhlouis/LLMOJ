import { Resolver } from "dns/promises";
import type { IncomingMessage } from "http";
import https from "https";
import { Transform, Writable } from "stream";
import { pipeline } from "stream/promises";
import { createGunzip } from "zlib";

import { Injectable, OnModuleDestroy } from "@nestjs/common";

import type Redis from "ioredis";

import { interruptible, MAX_RETRY_SECONDS, PREVIEW_MS, withPreviewSlot } from "./limits";
import { PRODUCT, Robots } from "./robots";
import { type AdmittedUrl, type UrlJudge, UrlImportError } from "./types";

import { isPublicAddress } from "../../common/public-address";
import { RedisService } from "../../redis/redis.service";

const hosts: Record<UrlJudge, string> = {
  atcoder: "atcoder.jp",
  codeforces: "codeforces.com",
  luogu: "www.luogu.com.cn",
  qoj: "qoj.ac",
  uoj: "uoj.ac"
};
const MAX_BYTES = 2 * 1024 * 1024;

function destination({ judge, request }: AdmittedUrl) {
  let url: URL;
  try {
    url = new URL(request);
  } catch {
    throw new UrlImportError("URL_UNSUPPORTED", "link");
  }
  const host = hosts[judge];
  const path = url.pathname + url.search;
  // Require the literal approved authority, including before URL normalization.
  if (
    url.protocol !== "https:" ||
    url.hostname !== host ||
    url.port ||
    url.username ||
    url.password ||
    (request !== `https://${host}${path}` && request !== `https://${host}:443${path}`)
  )
    throw new UrlImportError("URL_UNSUPPORTED", "host");
  return { host, path };
}

async function addresses(host: string, signal: AbortSignal) {
  const resolver = new Resolver({ tries: 1 });
  const empty = (error: { code?: string }): string[] => {
    if (error.code === "ENODATA") return [];
    throw error;
  };
  try {
    const [a, aaaa] = await interruptible(
      signal,
      Promise.all([resolver.resolve4(host).catch(empty), resolver.resolve6(host).catch(empty)])
    );
    const records = [...a.map(address => ({ address, family: 4 })), ...aaaa.map(address => ({ address, family: 6 }))];
    if (!records.length) throw new UrlImportError("URL_TIMEOUT", "unreachable");
    if (records.some(record => !isPublicAddress(record.address)))
      throw new UrlImportError("URL_ACCESS_DENIED", "blocked");
    return records;
  } catch (error) {
    resolver.cancel();
    throw error;
  }
}

function retryAfter(value?: string) {
  const header = value?.trim() ?? "";
  const seconds = /^\d+$/.test(header)
    ? Number(header)
    : header.endsWith(" GMT")
      ? Math.ceil((Date.parse(header) - Date.now()) / 1000)
      : NaN;
  return Number.isNaN(seconds) ? 60 : Math.min(MAX_RETRY_SECONDS, Math.max(1, seconds));
}

function checkPage({ statusCode, headers }: IncomingMessage) {
  if (statusCode === 401 || statusCode === 403 || headers["cf-mitigated"] === "challenge")
    throw new UrlImportError("URL_ACCESS_DENIED", "blocked");
  if (statusCode === 404 || statusCode === 410) throw new UrlImportError("URL_NOT_FOUND", "missing");
  if (statusCode >= 300 && statusCode < 400) {
    const path = headers.location?.split(/[?#]/, 1)[0];
    if (path && /\/(?:login|log-in|sign[-_]?in|enter)(?:\/|$)/i.test(path))
      throw new UrlImportError("URL_ACCESS_DENIED", "sign_in");
    throw new UrlImportError("URL_ID_MISMATCH", "redirect");
  }
  if (statusCode !== 200) throw new UrlImportError("URL_TIMEOUT", "unreachable");
}

function challenge(text: string) {
  return /<title\b[^<>]*>\s*(?:just a moment|attention required|access denied|captcha|verify (?:you are|that you are) human)|\b_cf_chl_opt\b|(?:id|class)\s*=\s*["'](?:challenge-form|cf-challenge-running|g-recaptcha|h-captcha|cf-turnstile)["']/i.test(
    text
  );
}

async function body(response: IncomingMessage, policy: boolean, signal: AbortSignal) {
  const { headers, statusCode } = response;
  if (statusCode === 429 || (statusCode === 503 && headers["retry-after"]))
    throw new UrlImportError("URL_RATE_LIMITED", "upstream", undefined, retryAfter(headers["retry-after"]));
  if (policy) {
    if (statusCode >= 400 && statusCode < 500) return "";
    if (statusCode !== 200 || headers["cf-mitigated"] === "challenge")
      throw new UrlImportError("URL_ACCESS_DENIED", "policy_unavailable");
  } else checkPage(response);
  const type = headers["content-type"]?.trim() ?? "";
  const encoding = headers["content-encoding"]?.trim().toLowerCase() ?? "identity";
  if (
    !/^text\/(?:html|plain)(?:\s*;\s*charset\s*=\s*(?:utf-?8|"utf-?8"))?$/i.test(type) ||
    type.toLowerCase().startsWith("text/html") === policy ||
    !["gzip", "identity"].includes(encoding)
  )
    throw new UrlImportError("URL_FORMAT_UNSUPPORTED", /^application\/pdf\b/i.test(type) ? "pdf" : "layout");
  const length = headers["content-length"];
  if (length !== undefined && !/^\d+$/.test(length)) throw new UrlImportError("URL_INCOMPLETE", "truncated");
  if (Number(length) > MAX_BYTES) throw new UrlImportError("URL_FORMAT_UNSUPPORTED", "size");

  let wire = 0;
  let decoded = 0;
  const chunks: Buffer[] = [];
  const count = new Transform({
    transform(chunk: Buffer, _, done) {
      wire += chunk.length;
      if (wire > MAX_BYTES) done(new UrlImportError("URL_FORMAT_UNSUPPORTED", "size"));
      else done(null, chunk);
    }
  });
  const collect = new Writable({
    write(chunk: Buffer, _, done) {
      decoded += chunk.length;
      if (decoded > MAX_BYTES) return done(new UrlImportError("URL_FORMAT_UNSUPPORTED", "size"));
      chunks.push(chunk);
      return done();
    }
  });
  try {
    if (encoding === "gzip") await pipeline(response, count, createGunzip(), collect, { signal });
    else await pipeline(response, count, collect, { signal });
  } catch (error) {
    if (error instanceof UrlImportError) throw error;
    throw new UrlImportError("URL_INCOMPLETE", "truncated");
  }
  if (!response.complete || (length !== undefined && Number(length) !== wire))
    throw new UrlImportError("URL_INCOMPLETE", "truncated");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, decoded));
  } catch {
    throw new UrlImportError("URL_FORMAT_UNSUPPORTED", "layout");
  }
  if (challenge(text)) throw new UrlImportError("URL_ACCESS_DENIED", "blocked");
  return text;
}

async function get(host: string, path: string, policy: boolean, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const records = await addresses(host, signal);
  signal.throwIfAborted();
  const request = https.request({
    protocol: "https:",
    hostname: host,
    port: 443,
    method: "GET",
    path,
    signal,
    // A fresh socket per request, with certificate validation against the judge's name.
    agent: false,
    servername: host,
    rejectUnauthorized: true,
    lookup: (_name, options, callback) => {
      if (options.all) callback(null, records);
      else callback(null, records[0].address, records[0].family);
    },
    headers: {
      "User-Agent": `${PRODUCT}/1.0`,
      Accept: policy ? "text/plain" : "text/html",
      "Accept-Encoding": "gzip"
    }
  });
  try {
    return await interruptible(
      signal,
      new Promise<string>((resolve, reject) => {
        let received = false;
        request.once("response", response => {
          received = true;
          body(response, policy, signal)
            .then(resolve, reject)
            .finally(() => response.destroy());
        });
        request.on("error", (error: { code?: string }) => {
          if (error instanceof UrlImportError) reject(error);
          else if (received || error.code?.startsWith("HPE_"))
            reject(new UrlImportError("URL_INCOMPLETE", "truncated"));
          else reject(new UrlImportError("URL_TIMEOUT", "unreachable"));
        });
        request.end();
      })
    );
  } finally {
    request.destroy();
  }
}

/** The only place that contacts a judge: robots rules, checked and pinned addresses, one bounded response. */
@Injectable()
export class UrlTransport implements OnModuleDestroy {
  private readonly client: Redis;
  private readonly robots = new Robots();

  constructor(redisService: RedisService) {
    this.client = redisService.getClient({
      enableOfflineQueue: false,
      enableAutoPipelining: false,
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: 0,
      socketTimeout: 2000,
      commandTimeout: 2000
    });
  }

  onModuleDestroy() {
    this.client.disconnect();
  }

  async read(target: AdmittedUrl, options: { userId: number; signal?: AbortSignal }): Promise<string> {
    const { host, path } = destination(target);
    const deadline = Date.now() + PREVIEW_MS;
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort();
    const checkTime = () => {
      if (signal.aborted || Date.now() >= deadline) throw new UrlImportError("URL_TIMEOUT", "timeout");
    };
    if (options.signal?.aborted) throw new UrlImportError("URL_TIMEOUT", "timeout");
    options.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(new UrlImportError("URL_TIMEOUT", "timeout")), PREVIEW_MS);
    try {
      const html = await withPreviewSlot(this.client, options.userId, host, signal, async () => {
        checkTime();
        await this.robots.check(host, path, signal, shared => get(host, "/robots.txt", true, shared));
        checkTime();
        return await get(host, path, false, signal);
      });
      checkTime();
      return html;
    } catch (error) {
      if (error instanceof UrlImportError && error.reason === "policy_unavailable") throw error;
      checkTime();
      if (error instanceof UrlImportError) throw error;
      throw new UrlImportError("URL_TIMEOUT", "unreachable");
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    }
  }
}
