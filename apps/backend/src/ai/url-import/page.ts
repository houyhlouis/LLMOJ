import { admitUrl } from "./admission";
import {
  checkNode,
  clean,
  documentTree,
  find,
  has,
  incomplete,
  label,
  mismatch,
  type PageNode,
  unsupported
} from "./dom";
import { atcoder } from "./judges/atcoder";
import { codeforces } from "./judges/codeforces";
import { luogu } from "./judges/luogu";
import { qoj } from "./judges/qoj";
import { uoj } from "./judges/uoj";
import { statementDigest } from "./statement";
import { type AdmittedUrl, type UrlMaterial, UrlImportError } from "./types";

import { sourceIdentity } from "../ai-source";

const readers = { atcoder, codeforces, luogu, qoj, uoj };

function checkAccess(doc: PageNode) {
  const headings = find(doc, n => n.tag === "title" || n.tag === "h1" || n.tag === "h2");
  const banner = headings.map(label).join("\n") || clean(label(doc)).slice(0, 200);
  if (
    /just a moment|attention required|captcha|challenge required|checking your browser|verify you are human|access denied|安全验证|人机验证|^(?:403|forbidden)\b/im.test(
      banner
    ) ||
    find(
      doc,
      n =>
        /^(?:challenge-form|cf-challenge-running|challenge-running|cf-wrapper|captcha)$/i.test(n.attrs.id) ||
        has(n, "cf-turnstile") ||
        has(n, "g-recaptcha") ||
        n.attrs.src?.startsWith("/cdn-cgi/challenge-platform/")
    ).length
  )
    throw new UrlImportError("URL_ACCESS_DENIED", "blocked");
  if (
    /^(?:log[ -]?in|sign[ -]?in|please (?:log|sign) in|登录|登入|ログイン)(?:$|\b|\s|[-｜|])/im.test(banner) ||
    find(
      doc,
      n =>
        (n.tag === "input" && n.attrs.type === "password") ||
        (n.tag === "form" && /\/(?:login|signin|enter)(?:[/?]|$)/i.test(n.attrs.action))
    ).length
  )
    throw new UrlImportError("URL_ACCESS_DENIED", "sign_in");
  if (/^(?:permission denied|没有权限|无权访问|contest is private)/im.test(banner))
    throw new UrlImportError("URL_ACCESS_DENIED", "restricted");
  if (
    /\b(?:not found|no such problem|does not exist|internal server error|bad gateway|service unavailable|something went wrong)\b|^(?:404|5\d\d|error)\b|(?:题目|页面)不存在|找不到该题目/im.test(
      banner
    )
  )
    throw new UrlImportError("URL_NOT_FOUND", "missing");
}

function verifyUrl(target: AdmittedUrl, value: string) {
  let actual: AdmittedUrl;
  try {
    actual = admitUrl(value.startsWith("/") ? new URL(target.request).origin + value : value, [target.judge]);
  } catch {
    mismatch();
  }
  if (target.problemKey !== actual.problemKey) mismatch();
  if (
    target.judge === "qoj" &&
    target.request.includes("/statement/") &&
    actual.request.includes("/statement/") &&
    actual.request !== target.request
  )
    unsupported("language");
  if (target.judge === "codeforces" && sourceIdentity(actual.request) !== sourceIdentity(target.request)) mismatch();
}

/** The one problem of a complete page as LLMOJ's structured statement, or the reason why it can't be one. No request. */
export function readProblemPage(target: AdmittedUrl, html: string, retrievedAt: Date): UrlMaterial {
  try {
    const doc = documentTree(html);
    checkAccess(doc);
    const roots = find(doc, n => n.tag === "html");
    if (roots.length > 1) mismatch();
    if (roots.length) checkNode(roots[0]);
    let identified = false;
    for (const node of find(
      doc,
      n => (n.tag === "link" && n.attrs.rel === "canonical") || (n.tag === "meta" && n.attrs.property === "og:url")
    )) {
      verifyUrl(target, node.tag === "link" ? node.attrs.href : node.attrs.content);
      identified = true;
    }
    const identify = (key: string) => {
      if (key !== target.problemKey) mismatch();
      identified = true;
    };
    const result = readers[target.judge]({ doc, target, identify });
    if (!identified) mismatch();
    const page = result.finish();
    return {
      version: 1,
      judge: target.judge,
      problemKey: target.problemKey,
      canonicalUrl: target.canonicalUrl,
      retrievedAt: retrievedAt.toISOString(),
      parserVersion: `${target.judge}/2`,
      ...page,
      statementDigest: statementDigest(page.statement)
    };
  } catch (error) {
    if (error instanceof UrlImportError) throw error;
    if (error instanceof SyntaxError) incomplete("truncated");
    return unsupported("layout");
  }
}
