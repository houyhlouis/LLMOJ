import { AiError } from "../ai.types";
import type { ImportedStatement } from "../ai-import-extraction";

/** Judges whose problem pages can be read. A site enables them one by one with LLMOJ_AI_URL_IMPORT_JUDGES. */
export const URL_JUDGES = ["atcoder", "codeforces", "luogu", "qoj", "uoj"] as const;
export type UrlJudge = (typeof URL_JUDGES)[number];

/** A link to one problem of a supported judge, taken apart and put together again. No request has been made for it. */
export interface AdmittedUrl {
  judge: UrlJudge;
  /** As the judge writes it: abc300/abc300_a, 4/A, P1001, 4224, 1 */
  problemKey: string;
  canonicalUrl: string;
  /** The page to read: https, the judge's own host, and nothing from the user but validated parts */
  request: string;
}

/** What was read, exactly as the author reviews it and the draft gets it. Only the server creates it. */
export type UrlMaterial = {
  version: 1;
  judge: UrlJudge;
  problemKey: string;
  canonicalUrl: string;
  retrievedAt: string;
  parserVersion: string;
  /** The limits in the page's own words */
  resourceLabels: { time: string; memory: string };
  /** Page metadata that cannot be silently assigned to generated cases or executed. */
  review?: {
    attachments?: string[];
    limits?: { timeMs: number; memoryMiB: number; count: number }[];
    missing?: ("input" | "output" | "samples" | "type")[];
    samples?: "dialogue" | "unclassified" | "absent" | "harness";
    linked?: boolean;
    sourceDigest?: string;
  };
  statement: ImportedStatement;
  statementDigest: string;
  sourceTags?: string[];
};

/** What the owner sees of it before confirming */
export type UrlReview = Omit<UrlMaterial, "version" | "parserVersion">;

/** Why a link can't be imported. The page has a text for each code and reason, so nothing of the judge's page is told. */
export const URL_PROBLEMS = {
  URL_UNSUPPORTED: ["link", "host", "path", "judge_disabled"],
  URL_ACCESS_DENIED: ["blocked", "sign_in", "robots", "policy_unavailable", "restricted"],
  URL_NOT_FOUND: ["missing"],
  URL_ID_MISMATCH: ["identity", "redirect"],
  URL_INCOMPLETE: [
    "title",
    "description",
    "input_format",
    "output_format",
    "samples",
    "sample_input",
    "sample_output",
    "sample_pairing",
    "time_limit",
    "memory_limit",
    "truncated",
    "unknown_content"
  ],
  URL_FORMAT_UNSUPPORTED: [
    "layout",
    "language",
    "translated",
    "pdf",
    "image",
    "attachment",
    "type",
    "answer_only",
    "limits",
    "file_io",
    "formula",
    "table",
    "size"
  ],
  URL_TIMEOUT: ["timeout", "unreachable"],
  URL_RATE_LIMITED: ["account", "judge", "upstream"]
} as const;
export type UrlCode = keyof typeof URL_PROBLEMS;
export type UrlReason<C extends UrlCode = UrlCode> = (typeof URL_PROBLEMS)[C][number];

export class UrlImportError<C extends UrlCode = UrlCode> extends AiError {
  constructor(
    code: C,
    readonly reason: UrlReason<C>,
    /** The sample it is about, counted from 1 */
    readonly sample?: number,
    /** Seconds until another try makes sense, for URL_RATE_LIMITED */
    retryAfterSeconds?: number
  ) {
    super(code);
    if (retryAfterSeconds != null) this.retryAfterSeconds = retryAfterSeconds;
  }
}
