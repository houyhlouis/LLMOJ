import { useEffect, useRef, useState } from "react";

import { appState } from "@/appState";
import { newOperationId } from "@/utils/operationKey";
import { aiText } from "./api";
import type { AiAttachmentReview } from "./AiAttachmentReview";
import type { AiEstimate } from "./AiEstimate";
import type { AiStartOptionValues } from "./AiStartOptions";
import { startOptionFields } from "./AiStartOptions";
import { estimateAuthoring, startAuthoring } from "./jobClient";
import { type AiUrlReviewData, type UrlProblem, urlProblemText } from "./urlImport";

/*
 * Creating a problem from a statement, and completing one: what is asked for, what the server says that means, and one
 * confirmation of exactly that. The backend's ai.service.ts decides what a goal contains, needs and may cost.
 */

type Text = [zh: string, en: string];

export type AuthoringGoal = "import" | "metadata" | "translate" | "tutorial" | "complete";
export type MetadataStep = "source" | "translate" | "tags" | "difficulty";
export const METADATA_STEPS: MetadataStep[] = ["source", "translate", "tags", "difficulty"];

export interface AuthoringOptions {
  goal: AuthoringGoal;
  steps: MetadataStep[];
  tutorial: boolean;
  problemType: "auto" | "Traditional" | "Interaction" | "Communication";
  communicationMode: "auto" | "run-twice" | "grader";
  count: number;
  /** How the test data is made; for the complete problem only */
  data: AiStartOptionValues;
  translationTarget?: "zh_CN" | "en_US";
  translationMode?: "fill_missing" | "review";
}

export interface JudgeReviewOptions {
  sourceDigest?: string;
  confirmed?: boolean;
  type?: "Traditional" | "Interaction" | "Communication";
  mode?: "grader" | "run-twice";
  timeLimit?: number;
  memoryLimit?: number;
  input?: string;
  output?: string;
  checker?: "auto" | "exact" | "tolerance" | "constructive" | "points" | "existing";
  scoring?: "source" | "Sum" | "GroupMin";
  samples?: "transcript" | "fixture" | "harness" | "none";
  fixture?: string;
}
export interface AuthoringPlan {
  judging?: {
    saved?: {
      timeLimit?: number;
      memoryLimit?: number;
      checker?: string;
      groups?: {
        points?: number;
        scoringType: string;
        timeLimit?: number;
        memoryLimit?: number;
        dependencies?: number[];
      }[];
    };
    publicInterface?: { headers: { name: string }[]; functions: { signature: string; owner: string }[] };
    cost?: { maximum: number; invocations: number };
    type: string;
    decimalInput?: { bytes: number; limit: number; possible: boolean };
    sourcePoints?: string;
    comparison: string;
    adapter: string;
    scoring: string;
    samples: string;
    gaps: string[];
  };
  engine: string;
  phases: { action: string; purpose: string; model?: string; optional: boolean }[];
  sources?: { kind: "photo" | "markdown" | "text" | "package" | "url"; attachment: boolean };
  /** The statement that was read from a problem link, exactly as the draft would get it */
  urlReview?: AiUrlReviewData;
  /** Whether the statement could be read without a model */
  extraction?: "structured" | "model";
  searchPolicy: "off" | "optional" | "required";
  expectedCases: number;
  estimatedGenerations: AiEstimate;
  attachmentReview?: AiAttachmentReview;
  materialHandle?: string;
  materialExpiresAt?: string;
  /** Of an existing problem: the statement that this is about */
  expectedRevision?: string;
  scopeDigest: string;
  scope: {
    actions: string[];
    requirements: string[];
    /** Rights that this account lacks */
    unavailable: string[];
    optionalUnavailable: string[];
    /** Why it can't be done as it was asked for */
    gaps: string[];
  };
  limits?: {
    paused: boolean;
    jobRequests: number;
    userDailyRequests: number;
    userDailyTokens: number;
    concurrentRequests: number;
  };
}

/** The request's fields for what is asked for. What a goal doesn't have isn't sent. */
export function authoringFields(options: AuthoringOptions): Record<string, unknown> {
  const { goal, steps, problemType, communicationMode } = options;
  const all = METADATA_STEPS.every(step => steps.includes(step));
  return {
    goal,
    ...(problemType !== "auto" ? { problemType } : {}),
    ...(problemType === "Communication" && communicationMode !== "auto" ? { communicationMode } : {}),
    ...((goal === "metadata" || goal === "complete") && !all
      ? { metadataSteps: METADATA_STEPS.filter(step => steps.includes(step)) }
      : {}),
    ...(goal === "complete"
      ? {
          count: options.count,
          ...(options.tutorial ? {} : { skipTutorial: true }),
          ...startOptionFields(options.data)
        }
      : {}),
    ...(goal === "translate"
      ? {
          translationTarget: options.translationTarget,
          ...(options.translationMode === "review" ? { translationMode: "review" } : {})
        }
      : {})
  };
}

const CHANGED: Text = ["范围或设置已变化，请重新确认。", "Work or settings changed. Review again."];
const STALE: Text = ["题面已更新，请刷新后重试。", "The statement changed. Refresh and retry."];
const RELEASE: Text = ["附件已变化，请重新检查公开范围。", "The ZIP changed. Review file releases again."];
const EXPIRED: Text = ["上传已过期，请重新上传。", "Upload expired. Upload again."];
const PAGE_EXPIRED: Text = [
  "预览已过期，请重新获取页面并再次核对。",
  "The preview expired. Fetch the page again and review it once more."
];
const RESOURCE: Text = ["请检查时间和内存限制及其单位。", "Check the time and memory limits and their units."];
const FILE_IO: Text = [
  "请注明标准输入输出或准确的输入输出文件名。",
  "Specify standard I/O or the exact input and output filenames."
];
const REFERENCE: Text = ["请先验证并启用兼容的参考程序。", "Verify and activate a compatible reference program first."];
const LIMIT: Text = ["已达到使用上限，请调整范围或稍后重试。", "Usage limit reached. Reduce the scope or try later."];
const UNSAFE: Text = ["已拦截不安全的回复，请检查服务设置。", "Unsafe response blocked. Check provider settings."];
const conditions: Record<string, Text> = {
  AI_LARGE_INPUT_CONFIRMATION_REQUIRED: [
    "原题含超大输入，请确认使用大文件评测。",
    "Confirm large-file judging for the source bounds."
  ],
  AI_DECIMAL_INPUT_TOO_LARGE: [
    "所需输入超出 32 MiB，请先创建私有草稿并人工设置测试数据。",
    "The input can exceed 32 MiB. Create a private draft and configure its data manually."
  ],
  AI_JUDGE_CONFIRMATION_REQUIRED: ["请确认对评测设置的修改。", "Confirm the changes to judging settings."],
  AI_CHECKER_CONFLICT: [
    "所选检查方式与题面或现有检查器冲突。请核对允许的答案与误差范围。",
    "The checker conflicts with the statement or the existing checker. Review accepted answers and the tolerance rule."
  ],
  AI_ATTACHMENT_CONFIRMATION_REQUIRED: [
    "题目列出了外部附件。请确认可脱离附件评测，或先创建私有草稿并添加评测文件。",
    "The source lists external files. Confirm judging can proceed without them or create a draft and add the required files first."
  ],
  AI_LIMIT_MAPPING_REQUIRED: [
    "原测试点限制不一致。请确认新测试点的统一限制，或在草稿中配置分组限制。",
    "Source cases have different limits. Confirm uniform limits for new cases or set group limits in a private draft."
  ],
  AI_IMPORT_TYPE_REVIEW_REQUIRED: ["请确认交互方式和题目类型。", "Choose the intended problem type and interface."],
  AI_MISSING_IO_REQUIRED: ["请填写缺失的输入输出格式。", "Fill in the missing input and output formats."],
  AI_LINKED_INTERFACE_REVIEW_REQUIRED: [
    "此函数接口需要配置适配器。请先创建私有草稿，并手动核对函数签名与评分规则。",
    "This function interface requires a compatible adapter. Save a private draft to review its signatures and scoring rules."
  ],
  AI_FIXTURE_APPROVAL_REQUIRED: [
    "请提供并明确确认评测机输入。交互记录不能作为隐藏数据。",
    "Provide and approve simulator input. A dialogue cannot act as hidden data."
  ],
  AI_PROTOCOL_HELPER_MISSING: [
    "找不到已配置的评测文件，请先上传并保存。",
    "A configured judge file is missing. Upload the file and save the settings first."
  ],
  AI_HELPER_SETTINGS_UNSUPPORTED: [
    "请核对辅助程序的编译参数和资源限制。",
    "Check the helper program’s compiler options, time and memory limits."
  ],
  AI_PROTOCOL_HELPER_UNSUPPORTED: ["当前接口需要手动配置评测程序。", "This interface requires manual judge setup."],
  AI_SCOPE_CHANGED: CHANGED,
  AI_SCOPE_CONFIRMATION_REQUIRED: CHANGED,
  PROBLEM_CHANGED_DURING_AI: STALE,
  STALE_REVISION: STALE,
  ATTACHMENT_REVIEW_CHANGED: RELEASE,
  INVALID_ATTACHMENT_SELECTION: RELEASE,
  INVALID_IMPORT_MATERIAL: EXPIRED,
  INVALID_ATTACHMENT_TOKEN: EXPIRED,
  ATTACHMENT_SIZE_MISMATCH: EXPIRED,
  INVALID_IMAGE: ["图片无法识别，请换用清晰图片或文本。", "Use a clearer image or paste text."],
  INVALID_AI_SAMPLE: ["请紧挨着放置同一组样例的输入和输出。", "Put each sample output directly after its input."],
  INVALID_AI_PROTOCOL: ["请选择程序的运行方式。", "Choose how the programs run."],
  INVALID_AI_RESOURCE_LIMITS: RESOURCE,
  INVALID_AI_FILE_IO: FILE_IO,
  UNVERIFIED_AI_FILE_IO: FILE_IO,
  TUTORIAL_CORRECTION_UNAVAILABLE: REFERENCE,
  UNSUPPORTED_AI_TASK_CONTRACT: [
    "新引擎暂不支持此类题目的数据生成。可以只创建草稿或补全题目信息。",
    "Test data for this kind of problem isn't supported here. Create the draft or complete its metadata instead."
  ],
  AI_PAUSED: ["服务已暂停，请稍后重试。", "Service paused. Try again later."],
  AI_BUDGET_EXCEEDED: LIMIT,
  AI_JOB_REQUEST_LIMIT: LIMIT,
  PROVIDER_DATA_BLOCKED: UNSAFE,
  RESPONSE_PROVIDER_BINDING_CHANGED: UNSAFE,
  PERMISSION_DENIED: ["权限已变化，请重新检查范围。", "Permissions changed. Check the selected work again."],
  AI_OPERATION_CONFLICT: [
    "此请求已用于其他内容。请先查看任务列表。",
    "This request was already used for something else. Check your jobs first."
  ]
};
/** What to tell about a code of the server, if this page has more to say than the code's usual text */
export const conditionText = (code: string): string | undefined =>
  Object.prototype.hasOwnProperty.call(conditions, code) ? aiText(...conditions[code]) : undefined;

const permissions: Record<string, Text> = {
  UseAi: ["使用 AI", "Use AI"],
  ImportProblem: ["导入题目", "Import problems"],
  CreateProblem: ["创建题目", "Create problems"],
  Modify: ["编辑题目", "Edit problem"],
  EditOwnProblem: ["编辑题目", "Edit problem"],
  ViewSite: ["访问网站和题目", "View site and problem"],
  ViewProblem: ["访问网站和题目", "View site and problem"],
  ManageProblemTags: ["管理标签", "Manage tags"],
  CreateDiscussion: ["发表讨论", "Create discussions"],
  GenerateTestdata: ["生成测试数据", "Generate test data"],
  EditProblemData: ["编辑测试数据", "Edit test data"],
  ReadProblemData: ["读取测试数据", "Read test data"]
};
/** Each right once, by the name the site gives it */
export const permissionNames = (names: string[]) => [
  ...new Set(names.map(name => (permissions[name] ? aiText(...permissions[name]) : name)))
];

const SETTLE_MS = 300;
// After these the material has to be sent once more; it's still in the page
const SEND_AGAIN = ["INVALID_IMPORT_MATERIAL", "INVALID_ATTACHMENT_TOKEN", "ATTACHMENT_SIZE_MISMATCH"];
const REVIEW_AGAIN = ["ATTACHMENT_REVIEW_CHANGED", "INVALID_ATTACHMENT_SELECTION"];
const CONFIRM_AGAIN = ["AI_SCOPE_CHANGED", "AI_SCOPE_CONFIRMATION_REQUIRED"];

/**
 * One piece of work from the first look to its job. `subject` is an existing problem; without one, `preview` sends the
 * material once, and what follows names it by the server's handle. Each change of the options asks for a new estimate,
 * and only the newest one can be confirmed.
 */
export function useAuthoring(
  fields: Record<string, unknown>,
  {
    subject,
    ready = true,
    onStarted,
    onSendAgain
  }: {
    /** With `expectedRevision`, the statement that somebody sees in the editor, and no other */
    subject?: { problemId: number; expectedRevision?: string };
    /** While it isn't, nothing is estimated and nothing can be confirmed */
    ready?: boolean;
    onStarted: (id: string) => void;
    /** The server doesn't have the upload any more */
    onSendAgain?: () => void;
  }
) {
  const [plan, setPlan] = useState<{ of: string; view: AuthoringPlan }>(null),
    [judgeReview, setJudgeReview] = useState<JudgeReviewOptions>(null),
    [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set()),
    [phase, setPhase] = useState<"" | "checking" | "starting" | "lost">(""),
    [error, setError] = useState<{ text: string; code?: string; retryAt?: number }>(null);
  // Where the material is, for as long as the server keeps it
  const material = useRef<Record<string, unknown>>(null);
  // It came from a problem link: there is nothing to upload again
  const fromUrl = useRef(false);
  const [expiresAt, setExpiresAt] = useState<string>(null);
  const reading = useRef<AbortController>(null);
  const attempt = useRef<Record<string, unknown>>(null);
  const [token] = useState(appState.token);

  const review = plan?.view.attachmentReview;
  const published = review ? review.entries.filter(({ id, selectable }) => selectable && selected.has(id)) : [];
  const selection = {
    ...(published.length && {
      attachmentSelection: { digest: review.digest, publicFileIds: published.map(({ id }) => id) }
    }),
    ...(judgeReview && { judgeReview })
  };
  const asked = JSON.stringify({ ...fields, ...selection });

  function stop() {
    reading.current?.abort();
    reading.current = null;
  }
  function discard() {
    stop();
    material.current = null;
    attempt.current = null;
    setExpiresAt(null);
    setJudgeReview(null);
    setPlan(null);
    setSelected(new Set());
    setPhase("");
  }
  const tell = (e: { code?: string; message: string; problem?: UrlProblem }) =>
    setError({
      text:
        (e.code === "INVALID_IMPORT_MATERIAL" && fromUrl.current && aiText(...PAGE_EXPIRED)) ||
        (e.code && (urlProblemText(e.code, e.problem) || conditionText(e.code))) ||
        e.message,
      code: e.code,
      ...(e.problem?.retryAfter ? { retryAt: Date.now() + e.problem.retryAfter * 1000 } : {})
    });

  async function estimate(source: Record<string, unknown>, of: string, choice: object = selection) {
    stop();
    const controller = new AbortController();
    reading.current = controller;
    setPhase("checking");
    try {
      const view = await estimateAuthoring({ ...fields, ...choice, ...source }, controller.signal);
      if (controller.signal.aborted) return null;
      if (!subject && view.materialHandle) {
        // The first answer says how long the server keeps it. Later ones don't prolong that.
        if (!material.current) setExpiresAt(view.materialExpiresAt);
        material.current = { materialHandle: view.materialHandle };
      }
      if (subject) material.current = { ...subject, expectedRevision: view.expectedRevision };
      setPlan({ of, view });
      setPhase("");
      return view;
    } catch (e) {
      if (controller.signal.aborted) return null;
      setPhase("");
      tell(e);
      if (SEND_AGAIN.includes(e.code)) {
        discard();
        onSendAgain?.();
      } else if (REVIEW_AGAIN.includes(e.code)) setSelected(new Set());
      else setPlan(null);
      return null;
    }
  }

  // What was looked at isn't what the work would be about any more. A start whose answer is missing stays what it is.
  function forget() {
    if (attempt.current) return;
    discard();
    setError(null);
  }
  const about = subject && JSON.stringify(subject);
  const known = useRef(about);
  useEffect(() => {
    if (!ready || known.current !== about) forget();
    known.current = about;
  }, [ready, about]);

  // Another choice: the last estimate counts no more, and the next one needs no upload
  const source = ready ? (material.current ?? subject) : null;
  const isCurrent = ready && !!plan && plan.of === asked;
  useEffect(() => {
    if (!source || phase === "starting" || phase === "lost") return undefined;
    // Whatever is still being estimated was for another choice, also when this one goes back to what is shown
    stop();
    if (isCurrent) {
      setPhase("");
      return undefined;
    }
    const timer = setTimeout(() => {
      setError(null);
      void estimate(source, asked);
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [asked, !!source, about]);

  useEffect(() => {
    if (!expiresAt || phase === "starting" || phase === "lost") return undefined;
    const timer = setTimeout(
      () => {
        discard();
        tell({ message: aiText(...EXPIRED), code: "INVALID_IMPORT_MATERIAL" });
      },
      Math.max(0, Date.parse(expiresAt) - Date.now())
    );
    return () => clearTimeout(timer);
  }, [expiresAt, phase]);

  useEffect(() => () => stop(), []);
  // Another account sees nothing of it, and can't confirm it
  useEffect(() => {
    if (appState.token !== token) discard();
  }, [appState.token]);

  async function send(body: Record<string, unknown>) {
    attempt.current = body;
    setPhase("starting");
    setError(null);
    try {
      const { id } = await startAuthoring(body);
      attempt.current = null;
      onStarted(id);
    } catch (e) {
      // Only the very same request can tell what became of the first one
      if (e.unconfirmed) return setPhase("lost");
      attempt.current = null;
      setPhase("");
      tell(e);
      if (SEND_AGAIN.includes(e.code)) {
        discard();
        onSendAgain?.();
      } else if (REVIEW_AGAIN.includes(e.code)) {
        setSelected(new Set());
        setPlan(null);
        void estimate(source, JSON.stringify(fields), {});
      } else if (["PROBLEM_CHANGED_DURING_AI", "STALE_REVISION"].includes(e.code) && subject) {
        // The new statement has to be looked at like the old one
        material.current = null;
        setPlan(null);
        void estimate(subject, asked);
      } else if (CONFIRM_AGAIN.includes(e.code)) void estimate(source, asked);
      // The judge isn't enabled any more: this preview can't be confirmed again
      else if (e.code?.startsWith("URL_")) discard();
    }
    return undefined;
  }

  return {
    view: plan?.view ?? null,
    judgeReview,
    setJudgeReview,
    isCurrent,
    phase,
    error,
    selected,
    published,
    expiresAt,
    setSelected,
    setError,
    discard: forget,
    /** Sends the material for the first time. Resolves to whether there is something to review. */
    async preview(first: Record<string, unknown>) {
      discard();
      setError(null);
      fromUrl.current = !!first.problemUrl;
      return !!(await estimate(first, JSON.stringify(fields), {}));
    },
    confirm: () =>
      send({
        ...fields,
        ...selection,
        ...source,
        scopeDigest: plan.view.scopeDigest,
        expectedOwnerId: appState.currentUser?.id,
        clientOperationId: newOperationId()
      }),
    /** The same request once more, after its answer got lost */
    repeat: () => attempt.current && send(attempt.current)
  };
}
export type Authoring = ReturnType<typeof useAuthoring>;
