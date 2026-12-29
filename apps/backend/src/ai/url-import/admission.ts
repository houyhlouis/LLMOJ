import { type AdmittedUrl, type UrlJudge, UrlImportError } from "./types";

function refuse(reason: "link" | "host" | "path" | "judge_disabled"): never {
  throw new UrlImportError("URL_UNSUPPORTED", reason);
}

/** Validate the original spelling before a URL parser can resolve dot segments or normalize an authority. */
export function admitUrl(value: string, enabled: readonly UrlJudge[]): AdmittedUrl {
  if (typeof value !== "string" || value.length > 2048 || /[^!-~]|[%\\#@]/.test(value)) refuse("link");
  const parts = /^https:\/\/([a-z0-9.-]+)(?::443)?(\/[^?]*)?(\?[^?]*)?$/i.exec(value);
  if (!parts) refuse("link");
  const host = parts[1].toLowerCase();
  const path = (parts[2] || "").replace(/\/$/, "");
  const query = parts[3] || "";
  let judge: UrlJudge;
  let problemKey: string;
  let route: string;
  switch (host) {
    case "atcoder.jp": {
      const match = /^\/contests\/([a-z0-9][a-z0-9_-]{0,63})\/tasks\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,95})$/.exec(path);
      if (!match || (query && query !== "?lang=en")) refuse("path");
      judge = "atcoder";
      problemKey = `${match[1]}/${match[2]}`;
      route = `/contests/${match[1]}/tasks/${match[2]}${query}`;
      break;
    }
    case "codeforces.com": {
      const match =
        /^\/problemset\/problem\/([1-9]\d{0,8})\/([A-Za-z]\d{0,3})$/.exec(path) ||
        /^\/contest\/([1-9]\d{0,8})\/problem\/([A-Za-z]\d{0,3})$/.exec(path);
      if (!match || (query && query !== "?locale=en")) refuse("path");
      judge = "codeforces";
      const index = match[2].toUpperCase();
      problemKey = `${match[1]}/${index}`;
      // Preserve the requested scope even when the two links identify the same problem.
      route =
        (path.startsWith("/contest/") ? `/contest/${match[1]}/problem/${index}` : `/problemset/problem/${problemKey}`) +
        query;
      break;
    }
    case "www.luogu.com.cn": {
      const match = /^\/problem\/([A-Z][A-Za-z0-9_-]{0,63})$/.exec(path);
      if (!match || !/\d/.test(match[1]) || (query && !/^\?lang=(?:zh-CN|en-US)$/.test(query))) refuse("path");
      judge = "luogu";
      [, problemKey] = match;
      route = `/problem/${problemKey}${query}`;
      break;
    }
    case "qoj.ac":
    case "uoj.ac": {
      const match = /^\/problem\/([1-9]\d{0,8})(\/statement\/(?:en|zh|zh-cn))?$/.exec(path);
      if (!match || query || (host === "uoj.ac" && match[2])) refuse("path");
      judge = host === "uoj.ac" ? "uoj" : "qoj";
      [, problemKey] = match;
      route = `/problem/${problemKey}${match[2] || ""}`;
      break;
    }
    default:
      refuse("host");
  }
  if (!enabled.includes(judge)) refuse("judge_disabled");
  const canonicalUrl = `https://${host}${route}`;
  return { judge, problemKey, canonicalUrl, request: canonicalUrl };
}
