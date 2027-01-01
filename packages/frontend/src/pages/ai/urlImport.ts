import { appState } from "@/appState";
import { aiText } from "./api";

/*
 * Importing a problem by its link: the judges it works with, what the server has read, and what to tell when a page
 * can't be taken over. The backend's ai/url-import/types.ts has the same judges, codes and reasons.
 */

type Text = [zh: string, en: string];

export type UrlJudge = "atcoder" | "codeforces" | "luogu" | "qoj" | "uoj";
const JUDGES: Record<UrlJudge, { name: Text; example: string }> = {
  atcoder: { name: ["AtCoder", "AtCoder"], example: "https://atcoder.jp/contests/abc300/tasks/abc300_a" },
  codeforces: { name: ["Codeforces", "Codeforces"], example: "https://codeforces.com/problemset/problem/4/A" },
  luogu: { name: ["洛谷", "Luogu"], example: "https://www.luogu.com.cn/problem/P1001" },
  qoj: { name: ["QOJ", "QOJ"], example: "https://qoj.ac/problem/4224" },
  uoj: { name: ["UOJ", "UOJ"], example: "https://uoj.ac/problem/1" }
};
export const judgeName = (judge: string) =>
  Object.prototype.hasOwnProperty.call(JUDGES, judge) ? aiText(...JUDGES[judge as UrlJudge].name) : judge;
/** The judges that this site has enabled, for an account that may import */
export const urlJudges = (): UrlJudge[] =>
  (appState.serverPreference?.misc.aiUrlImportJudges ?? []).filter((judge): judge is UrlJudge =>
    Object.prototype.hasOwnProperty.call(JUDGES, judge)
  );
export const judgeNames = () => urlJudges().map(judgeName).join(aiText("、", ", "));
export const urlExample = () => JUDGES[urlJudges()[0] ?? "atcoder"].example;

/** What the server read, exactly as the draft would get it */
export interface AiUrlReviewData {
  judge: string;
  problemKey: string;
  statementDigest?: string;
  review?: {
    sourceDigest?: string;
    attachments?: string[];
    missing?: ("input" | "output" | "type" | "samples")[];
    samples?: "dialogue" | "unclassified" | "absent" | "harness";
    linked?: boolean;
    limits?: { timeMs: number; memoryMiB: number; count: number }[];
  };
  canonicalUrl: string;
  retrievedAt: string;
  /** The limits in the page's own words */
  resourceLabels: { time: string; memory: string };
  statement: {
    problemType: "Traditional" | "Interaction" | "Communication";
    communicationMode?: "run-twice" | "grader";
    localizedContents: {
      locale: string;
      title: string;
      contentSections: { type: "Text" | "Sample"; sectionTitle: string; sampleId?: number; text?: string }[];
    }[];
    samples: { inputData: string; outputData: string }[];
    judgeInfo: {
      timeLimit?: number;
      memoryLimit?: number;
      fileIo?: { inputFilename: string; outputFilename: string } | null;
    };
  };
}

/** Why a link brought nothing, as the server's error answer names it */
export interface UrlProblem {
  reason?: string;
  /** Counted from 1 */
  sample?: number;
  /** Seconds */
  retryAfter?: number;
}

const problems: Record<string, Record<string, (problem: UrlProblem) => Text>> = {
  URL_UNSUPPORTED: {
    link: () => ["请填写一道题目的完整 https 链接。", "Enter a complete https link to one problem."],
    host: () => [
      `本站不能从该网站读取题目。可用：${judgeNames()}。`,
      `Problems can't be read from there. Supported: ${judgeNames()}.`
    ],
    path: () => [
      `这不是题目页面的直接链接。例如：${urlExample()}`,
      `This isn't a direct link to a problem. Example: ${urlExample()}`
    ],
    judge_disabled: () => [
      `本站未启用该网站。可用：${judgeNames()}。`,
      `This site hasn't enabled that judge. Supported: ${judgeNames()}.`
    ]
  },
  URL_ACCESS_DENIED: {
    blocked: () => ["该网站不允许自动读取此页面。", "The judge blocks automated retrieval of this page."],
    sign_in: () => ["该网站要求登录后才能查看此页面。", "The judge asks for a sign-in on this page."],
    robots: () => [
      "该网站的规则不允许自动读取此页面。",
      "The judge's rules don't allow reading this page automatically."
    ],
    policy_unavailable: () => [
      "无法核对该网站的自动访问规则，请稍后重试。",
      "The judge's rules for automated access couldn't be checked. Try again later."
    ],
    restricted: () => ["此页面未公开。", "This page isn't public."]
  },
  URL_NOT_FOUND: {
    missing: () => ["没有找到这道题，请检查链接。", "There is no such problem. Check the link."]
  },
  URL_ID_MISMATCH: {
    identity: () => [
      "页面上的题目与链接不一致，请检查链接。",
      "The page doesn't match the requested problem. Check the link."
    ],
    redirect: () => [
      "链接跳转到了其他页面，请使用题目的直接链接。",
      "The link leads to another page. Use the problem's direct link."
    ]
  },
  URL_INCOMPLETE: {
    title: () => ["页面中没有题目标题。", "The page has no problem title."],
    description: () => ["页面中没有题目描述。", "The task description is missing."],
    input_format: () => ["页面中没有输入格式。", "The input format is missing."],
    output_format: () => ["页面中没有输出格式。", "The output format is missing."],
    samples: () => ["页面没有完整给出样例。", "The page doesn't show its samples completely."],
    sample_input: ({ sample }) => [`样例 ${sample} 缺少对应的输入。`, `Sample ${sample} has no matching input.`],
    sample_output: ({ sample }) => [`样例 ${sample} 缺少对应的输出。`, `Sample ${sample} has no matching output.`],
    sample_pairing: ({ sample }) => [
      `无法确定样例 ${sample} 的输入与输出。`,
      `The input and output of sample ${sample} can't be told apart.`
    ],
    time_limit: () => ["页面中的时间限制缺失或不明确。", "The time limit is missing or unclear."],
    memory_limit: () => ["页面中的内存限制缺失或不明确。", "The memory limit is missing or unclear."],
    truncated: () => ["收到的页面不完整，请重试。", "The page arrived incomplete. Try again."],
    unknown_content: () => ["页面中有无法可靠转换的内容。", "The page has content that can't be taken over reliably."]
  },
  URL_FORMAT_UNSUPPORTED: {
    layout: () => ["暂不支持此页面的版式。", "This page's layout isn't supported."],
    language: () => ["题面没有可用的中文或英文版本。", "The statement isn't available in English or Chinese."],
    translated: () => [
      "页面显示的是机器翻译，而不是原始题面。",
      "The page shows a machine translation, not the original statement."
    ],
    pdf: () => ["题面需要 PDF 文件。", "The statement requires a PDF."],
    image: () => ["题面需要图片才能理解。", "The statement requires an image."],
    attachment: ({ sample }) =>
      sample
        ? [`样例 ${sample} 需要可下载的附件。`, `Sample ${sample} requires a downloadable file.`]
        : ["题面需要可下载的附件。", "The statement requires a downloadable file."],
    type: () => ["无法可靠地确定题目类型。", "The problem type can't be determined reliably."],
    answer_only: () => ["不支持用链接导入提交答案题。", "Output-only problems can't be imported by link."],
    limits: () => [
      "各测试点的限制不同、超出允许范围，或不是整数毫秒与 MiB。",
      "The limits differ between tests, are out of range, or aren't whole milliseconds and MiB."
    ],
    file_io: () => ["无法确定输入输出文件名。", "The input and output filenames can't be determined."],
    formula: () => ["有公式无法识别。", "A formula can't be read."],
    table: () => ["有表格无法转换。", "A table can't be taken over."],
    size: () => ["页面过大。", "The page is too large."]
  },
  URL_TIMEOUT: {
    timeout: () => ["该网站未及时响应，请重试。", "The judge didn't answer in time. Try again."],
    unreachable: () => ["暂时无法访问该网站，请稍后重试。", "The judge can't be reached now. Try again later."]
  },
  URL_RATE_LIMITED: {
    account: () => ["你读取链接过于频繁。", "You are checking links too quickly."],
    judge: () => ["当前从该网站读取的人较多。", "Many people are reading from this judge right now."],
    upstream: () => ["该网站要求稍候再读取。", "The judge asks to wait before the next request."]
  }
};
const anyReason: Record<string, Text> = {
  URL_UNSUPPORTED: ["请使用受支持网站的题目直接链接。", "Use a direct HTTPS problem link from a supported judge."],
  URL_ACCESS_DENIED: ["此页面需要权限，或禁止自动读取。", "This page requires access or blocks automated retrieval."],
  URL_NOT_FOUND: problems.URL_NOT_FOUND.missing({}),
  URL_ID_MISMATCH: problems.URL_ID_MISMATCH.identity({}),
  URL_INCOMPLETE: ["页面中的题面不完整。", "The statement on this page is incomplete."],
  URL_FORMAT_UNSUPPORTED: problems.URL_FORMAT_UNSUPPORTED.layout({}),
  URL_TIMEOUT: problems.URL_TIMEOUT.timeout({}),
  URL_RATE_LIMITED: ["读取过于频繁。", "Too many requests."]
};

/** A sentence for a refused link, or nothing for any other code */
export function urlProblemText(code: string, problem: UrlProblem = {}): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(problems, code)) return undefined;
  const known = Object.prototype.hasOwnProperty.call(problems[code], problem.reason) && problems[code][problem.reason];
  // A sentence about a sample needs its number
  const text = known && (problem.sample || !/^sample_/.test(problem.reason)) ? known(problem) : anyReason[code];
  const wait = code === "URL_RATE_LIMITED" && problem.retryAfter;
  return (
    aiText(...text) +
    (wait
      ? aiText(`请在 ${wait} 秒后重试。`, ` Try again in ${wait} seconds.`)
      : code === "URL_RATE_LIMITED"
        ? aiText("请稍后重试。", " Try again later.")
        : "")
  );
}

/** After these, the author can still enter the statement, if they may */
export const offersManualEntry = (code: string) =>
  ["URL_ACCESS_DENIED", "URL_INCOMPLETE", "URL_FORMAT_UNSUPPORTED"].includes(code);
