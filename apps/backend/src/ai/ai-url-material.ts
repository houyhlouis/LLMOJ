import { AiError } from "./ai.types";
import { siteDefaults } from "./configuration/site";
import { statementDigest } from "./url-import/statement";
import { URL_JUDGES, UrlImportError, type UrlJudge, type UrlMaterial, type UrlReview } from "./url-import/types";
import { choice, digest, flag, instant, integer, list, nullable, object, optional, string, version } from "./v2/schema";

import { Locale } from "../common/locale.type";
import { ProblemContentSectionType } from "../problem/problem-content.interface";

const originFields = {
  judge: choice(...URL_JUDGES),
  problemKey: string(2048),
  canonicalUrl: string(2048),
  retrievedAt: instant
};
const section = object({
  type: choice(ProblemContentSectionType.Text, ProblemContentSectionType.Sample),
  sectionTitle: string(120),
  text: string(500000, undefined, undefined, 0),
  sampleId: optional(integer(0, 99))
});
const literal = string(1000000, undefined, undefined, 0);
const reviewFields = {
  ...originFields,
  resourceLabels: object({ time: string(2048), memory: string(2048) }),
  statementDigest: digest,
  review: optional(
    object({
      attachments: optional(list(string(140), 100)),
      limits: optional(
        list(object({ timeMs: integer(1, 60000), memoryMiB: integer(1, 4096), count: integer(1, 10000) }), 1000)
      ),
      missing: optional(list(choice("input", "output", "samples", "type"), 4)),
      samples: optional(choice("dialogue", "unclassified", "absent", "harness")),
      linked: optional(flag),
      sourceDigest: optional(digest)
    })
  ),
  sourceTags: optional(list(string(500000, undefined, undefined, 0), 4096)),
  statement: object({
    localizedContents: list(
      object({
        locale: choice(Locale.en_US, Locale.zh_CN),
        title: string(120),
        contentSections: list(section, 120, 1)
      }),
      2,
      1
    ),
    samples: list(object({ inputData: literal, outputData: literal }), 100),
    problemType: choice("Traditional", "Interaction", "Communication"),
    communicationMode: optional(choice("run-twice", "grader")),
    judgeInfo: object({
      timeLimit: integer(1, 60000),
      memoryLimit: integer(1, 4096),
      fileIo: optional(nullable(object({ inputFilename: string(255), outputFilename: string(255) })))
    })
  })
};
export const urlOriginView = object(originFields);
export const urlReviewView = object(reviewFields);
const snapshot = object({ version, parserVersion: string(64), ...reviewFields });
export type ImportOrigin = Pick<UrlMaterial, keyof typeof originFields | "parserVersion" | "statementDigest">;

export function originView({ judge, problemKey, canonicalUrl, retrievedAt }: ImportOrigin) {
  return { judge, problemKey, canonicalUrl, retrievedAt };
}

export function importOrigin(material: UrlMaterial): ImportOrigin {
  return { ...originView(material), parserVersion: material.parserVersion, statementDigest: material.statementDigest };
}

export function urlReview(material: UrlMaterial): UrlReview {
  const { statement, resourceLabels, statementDigest: hash, sourceTags } = material;
  return {
    ...originView(material),
    statement,
    resourceLabels,
    statementDigest: hash,
    sourceTags: sourceTags ?? [],
    ...(material.review && { review: material.review })
  };
}

export function requireEnabledJudge(judge: UrlJudge) {
  if (!siteDefaults().urlJudges.includes(judge)) throw new UrlImportError("URL_UNSUPPORTED", "judge_disabled");
}

// This is only an early site-policy check. The reader admits the original link and constructs the request itself.
const hosts = new Map<string, UrlJudge>([
  ["atcoder.jp", "atcoder"],
  ["codeforces.com", "codeforces"],
  ["www.luogu.com.cn", "luogu"],
  ["qoj.ac", "qoj"],
  ["uoj.ac", "uoj"]
]);
export function enabledUrlJudge(value: string) {
  if (typeof value !== "string" || !value || value.length > 2048) throw new UrlImportError("URL_UNSUPPORTED", "link");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UrlImportError("URL_UNSUPPORTED", "link");
  }
  const judge = hosts.get(url.hostname);
  if (!judge) throw new UrlImportError("URL_UNSUPPORTED", "host");
  requireEnabledJudge(judge);
  return judge;
}

// Private material can outlive a deployment. Never interpret an unknown format as free-form input.
export function checkedSnapshot(value: unknown): UrlMaterial {
  try {
    const material = snapshot.parse(value);
    const { statement, judge, parserVersion } = material;
    const canonical = new URL(material.canonicalUrl);
    if (
      canonical.protocol !== "https:" ||
      canonical.username ||
      canonical.password ||
      canonical.port ||
      canonical.hash ||
      hosts.get(canonical.hostname) !== judge ||
      (parserVersion !== `${judge}/1` && parserVersion !== `${judge}/2`) ||
      (statement.problemType === "Communication") !== !!statement.communicationMode ||
      (statement.problemType !== "Traditional" && statement.judgeInfo.fileIo) ||
      statementDigest(statement) !== material.statementDigest
    )
      throw new Error();
    return material;
  } catch {
    throw new AiError("INVALID_IMPORT_MATERIAL");
  }
}
