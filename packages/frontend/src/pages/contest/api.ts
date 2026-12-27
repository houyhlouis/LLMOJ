import { createPostApi } from "@/api";
import type { RequestOptions } from "@/utils/transport";
import { appState } from "@/appState";
import { RouteError } from "@/AppRouter";
import { CodeLanguage, normalizeContestLanguages } from "@/interfaces/CodeLanguage";

export const tr = (zh: string, en: string) => (appState.locale === "zh_CN" ? zh : en);
export const contestRequest = (action: string) => createPostApi<any, any>(`contest/${action}`, {});
export const submitContest = createPostApi<any, any>("contest/submit", { proofOfWorkAction: "submit_problem" });
export const prepareContestUpload = createPostApi<any, any>("contest/prepareUpload", {
  proofOfWorkAction: "prepare_submission_file_upload"
});
// Why a virtual run can't start, or why a contest's times can't change once virtual runs exist
const virtualRunMessages: Record<string, () => string> = {
  VIRTUAL_ALREADY_USED: () =>
    tr("你已经用过这场比赛的虚拟参赛机会。", "You've already taken this contest as a virtual run."),
  VIRTUAL_PARTICIPATED: () =>
    tr("你参加过这场比赛，不能再虚拟参赛。", "You took part in this contest, so you can't take it as a virtual run."),
  VIRTUAL_NOT_ENDED: () => tr("比赛结束后才能开始虚拟参赛。", "Virtual runs start after the contest has ended."),
  VIRTUAL_MANAGER: () => tr("比赛管理者不能虚拟参赛。", "Contest managers can't take a virtual run."),
  VIRTUAL_NO_PERMISSION: () =>
    tr(
      "你没有参加比赛的权限，不能虚拟参赛。",
      "You don't have permission to enter contests, so you can't take a virtual run."
    ),
  VIRTUAL_RUNS_EXIST: () =>
    tr(
      "这场比赛已有虚拟参赛，不能再修改开始和结束时间。",
      "Virtual runs have started for this contest, so its start and end can't change."
    )
};

/** What went wrong with a contest request, when its error code says nothing about it */
export const contestFailure = (result: { requestFailure?: string }) =>
  result.requestFailure ?? tr("请求失败，请稍后重试。", "Request failed. Please try again later.");

/** Whether the account may not see something (any more), so that what it saw before has to go */
export const isDenied = (result: { requestErrorStatus?: number; requestErrorCode?: string; response?: any }) =>
  [401, 403, 404].includes(result.requestErrorStatus) ||
  ["LOGIN_REQUIRED", "PERMISSION_DENIED"].includes(result.requestErrorCode ?? result.response?.error);

/** Aborting `signal` rejects with an `AbortError`. Other errors say whether the access is `denied`. */
export async function callContest(action: string, request: any = {}, options?: RequestOptions) {
  const result = await contestRequest(action)(request, options);
  if (result.requestCancelled) throw new DOMException("Request cancelled.", "AbortError");
  if (result.requestError || result.response?.error) {
    const code = result.requestErrorCode ?? result.response?.error;
    const message = Object.prototype.hasOwnProperty.call(virtualRunMessages, code)
      ? virtualRunMessages[code]()
      : code === "CONTEST_NOT_STARTED"
        ? tr("比赛尚未开始，题目将在开始后公开。", "Problems will become available when the contest starts.")
        : code === "STATEMENTS_BUSY"
          ? tr(
              "正在为很多人准备题面，请稍后再试。",
              "Statements are being prepared for many people. Try again in a minute."
            )
          : code === "STATEMENTS_TIMEOUT" || code === "STATEMENTS_FAILED"
            ? tr("题面 PDF 生成失败，请稍后重试。", "The statements PDF couldn't be made. Try again later.")
            : code === "NO_PROBLEMS"
              ? tr("比赛中还没有题目。", "The contest has no problems yet.")
              : code === "LOGIN_REQUIRED" || result.requestErrorStatus === 401
                ? tr("请先登录。", "Please sign in.")
                : code === "PERMISSION_DENIED" || result.requestErrorStatus === 403
                  ? tr(
                      "没有访问此内容或执行此操作的权限。",
                      "You do not have permission to access this content or perform this action."
                    )
                  : result.requestErrorStatus === 404
                    ? tr("内容不存在或无权访问。", "Not found or unavailable.")
                    : result.requestErrorStatus === 400
                      ? tr("输入不合法，请检查内容后重试。", "Invalid input. Check the form and try again.")
                      : contestFailure(result);
    throw Object.assign(new RouteError(message, { showRefresh: true, showBack: true }), { denied: isDenied(result) });
  }
  return result.response;
}
export const formatDate = (value: string) => new Date(value).toLocaleString(appState.locale.replace("_", "-"));
export const problemLetter = (index: number) => (index < 26 ? String.fromCharCode(65 + index) : String(index + 1));

export function languageChoices(languages: string[], localize: (key: string) => string) {
  return normalizeContestLanguages(languages).map(value => {
    const [language, version] = value.split(":");
    const text =
      language === "cpp"
        ? `${localize(`.cpp.options.std.values.${version}`)} (${localize(".cpp.options.compiler.values.g++")})`
        : language === "python"
          ? `${localize(".python.name")} ${localize(`.python.options.version.values.${version}`)}`
          : localize(`.${language}.name`);
    return { value, text };
  });
}

const chineseStatuses: Record<string, string> = {
  Pending: "等待评测",
  Waiting: "等待评测",
  Preparing: "准备评测",
  Compiling: "正在编译",
  Compiled: "编译成功",
  Running: "正在运行",
  Accepted: "通过",
  PartiallyCorrect: "部分正确",
  WrongAnswer: "答案错误",
  RuntimeError: "运行错误",
  TimeLimitExceeded: "超出时间限制",
  MemoryLimitExceeded: "超出内存限制",
  OutputLimitExceeded: "超出输出限制",
  CompilationError: "编译错误",
  FileError: "文件错误",
  JudgementFailed: "评测失败",
  ConfigurationError: "配置错误",
  SystemError: "系统错误",
  Canceled: "已取消",
  Fake: "作弊作废",
  Hacked: "被 Hack",
  Skipped: "已跳过"
};

export const contestStatusText = (status?: string) =>
  status ? tr(chineseStatuses[status] ?? status, status.replace(/([A-Z])/g, " $1").trimStart()) : "—";

export const contestLanguageName = (language: string, localize: (key: string) => string) =>
  Object.values(CodeLanguage).includes(language as CodeLanguage) ? localize(`.${language}.name`) : language || "—";
