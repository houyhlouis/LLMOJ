import React, { useEffect, useState } from "react";
import { Button, Form, Message, Modal } from "semantic-ui-react";
import { observer } from "mobx-react";

import api from "@/api";
import { appState } from "@/appState";
import { useModalFocus, useNavigationChecked } from "@/utils/hooks";
import { newOperationId } from "@/utils/operationKey";
import { readBrowserFile } from "@/utils/readBrowserFile";
import { aiText } from "./api";
import { requirementName } from "./AiBlocking";
import { workName } from "./AiJobProgress";
import AiProtocolFields, { AiProtocolStage, emptyStage, protocolToSend } from "./AiProtocolFields";
import { uncheckedList } from "./AiProtocolReport";
import AiWorkExamples, { AiExample, AiExampleKinds, examplesToSend } from "./AiWorkExamples";
import { AiWorkConfirmation, AiWorkEstimate, AiWorkScope, estimateWork, startWork } from "./jobClient";
import { counted, formatCount, formatMoney, retentions } from "./modelSettings";
import style from "./Ai.module.less";

export type AiRepairable = "validator" | "checker" | "generator" | "solution";

/** What somebody can have done with a problem's programs and test data, and what it's about besides the problem */
export type AiWorkOrder =
  /** `reading` is how the owner wants an unclear statement to be understood */
  | { goal: "solve"; reading?: string }
  | { goal: "verify" }
  /** Test data, around a solution that has passed its checks or with all programs written for it */
  | { goal: "data"; fromSolution?: ApiTypes.AiDataEstimateV2Dto["fromSolution"] }
  | { goal: "strengthen" | "validator" | "checker" }
  /** The interactor or manager of an interactive or a communication problem */
  | { goal: "helper" }
  /** A program that a job's own checks have refused */
  | { goal: "repair"; repair: { id: string; revision: number; artifact: AiRepairable } };
type Kind = AiWorkOrder["goal"] | "official";
const kindOf = (order: AiWorkOrder): Kind => (order.goal === "data" && !order.fromSolution ? "official" : order.goal);

type Text = [zh: string, en: string];
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_READING = 512;

export const workGoals: Record<Kind, { name: Text; scope: Text; start: Text }> = {
  solve: {
    name: ["求解并验证", "Solve and verify"],
    scope: [
      "编写 C++17 解法并检查答案。题目不会更改。",
      "Write and check a C++17 solution. The problem stays unchanged."
    ],
    start: ["开始求解", "Start solving"]
  },
  verify: {
    name: ["验证已有解法", "Verify existing solution"],
    scope: ["检查你的代码，不会修改它。", "Check your code without changing it."],
    start: ["开始验证", "Start checking"]
  },
  data: {
    name: ["用作标程并生成数据", "Use as reference and generate data"],
    scope: [
      "先生成候选数据。审核通过后，标程和数据才会一起启用。",
      "Prepare candidate data first. The reference and data take effect together only after approval."
    ],
    start: ["确认生成候选数据", "Generate candidate data"]
  },
  official: {
    name: ["生成正式数据", "Generate official data"],
    scope: [
      "编写数据和程序，并独立核验。你批准后才会启用。",
      "Write the data and its programs and verify them independently. Nothing takes effect before you approve it."
    ],
    start: ["开始生成", "Start generating"]
  },
  strengthen: {
    name: ["加强现有数据", "Strengthen existing data"],
    scope: [
      "检查现有数据能检出哪些错误，并提出新增或替换的测试点。你批准前，现有数据保持不变。",
      "Check which defects the present data catches, and propose cases to add or replace. The present data stays as it is until you approve."
    ],
    start: ["开始加强", "Start strengthening"]
  },
  validator: {
    name: ["检查或生成输入校验器", "Check or generate a validator"],
    scope: [
      "已有程序只会被检查，不会改写。没有时会编写一份草稿，题目不会更改。",
      "An existing program is only checked, never rewritten. Without one, a draft is written. The problem stays unchanged."
    ],
    start: ["开始检查", "Start checking"]
  },
  checker: {
    name: ["检查或生成答案检查器", "Check or generate a checker"],
    scope: [
      "已有程序只会被检查，不会改写。没有时会编写一份草稿，题目不会更改。",
      "An existing program is only checked, never rewritten. Without one, a draft is written. The problem stays unchanged."
    ],
    start: ["开始检查", "Start checking"]
  },
  helper: {
    name: ["检查或起草交互程序", "Check or draft the helper"],
    scope: [
      "已有程序只会被检查，不会改写。没有时会编写一份草稿，题目不会更改。",
      "An existing program is only checked, never rewritten. Without one, a draft is written. The problem stays unchanged."
    ],
    start: ["开始检查", "Start checking"]
  },
  repair: {
    name: ["修复此文件", "Repair this file"],
    scope: [
      "修复未通过核验的程序，然后重新完成全部核验。题目不会更改。",
      "Repair the program that failed, then run every check again. The problem stays unchanged."
    ],
    start: ["开始修复", "Start the repair"]
  }
};
/** Which examples of the author's own help with it */
const exampleKinds: Partial<Record<Kind, AiExampleKinds>> = {
  official: { validator: true, checker: true },
  strengthen: { validator: true, checker: true },
  validator: { validator: true, checker: false },
  checker: { validator: false, checker: true }
};
const MAX_SUBMISSIONS = 10;

// Why nothing can be started. The job's page has texts of its own for some of these.
/** What a solution can be written or checked for */
const solutionRefusals: Record<string, Text> = {
  INVALID_AI_CONTRACT: ["请检查选项和源码。", "Check the options and source."],
  ...Object.fromEntries(
    ["UNSUPPORTED_AI_TASK_CONTRACT", "AI_HELPER_SETTINGS_UNSUPPORTED", "INVALID_AI_FILE_IO"].map(
      (code): [string, Text] => [
        code,
        [
          "请使用统一限制和内置比较器的传统题。仅检查样例时需有公开样例。",
          "Use a batch problem with uniform limits and a built-in comparator. Sample-only checks need a public sample."
        ]
      ]
    )
  )
};
const refusals: Record<string, Text> = {
  INVALID_AI_CONTRACT: ["请检查选项和样例。", "Check the options and examples."],
  ...Object.fromEntries(
    ["AI_TASK_NEEDS_CONFIGURATION", "INVALID_SITE_MODEL_POLICY", "AI_MANIFEST_DISABLED"].map((code): [string, Text] => [
      code,
      ["需要管理员检查本站的 AI 设置。", "Ask an administrator to check the site's AI settings."]
    ])
  ),
  LLM_NOT_CONFIGURED: [
    "请在 AI 设置中选择可用的模型和服务商。",
    "Select an allowed provider and model in AI settings."
  ],
  AI_CAPABILITY_REQUIRED: [
    "请在 AI 设置中检查模型兼容性和保存选项。",
    "Check model compatibility and retention in AI settings."
  ],
  AI_CAPABILITY_UNSUPPORTED: ["暂无支持这些检查的评测机。", "No judge currently supports these checks."],
  AI_BUDGET_EXCEEDED: ["剩余额度不足，请检查用量和上限。", "Insufficient budget. Check usage and limits."],
  AI_JOB_REQUEST_LIMIT: ["剩余额度不足，请检查用量和上限。", "Insufficient budget. Check usage and limits."],
  WORKSPACE_QUOTA: ["可用存储空间不足。", "Insufficient workspace storage."],
  STALE_REVISION: ["题目、解法或设置已变化，请重新确认。", "The problem, solution or settings changed. Review again."]
};
const CHANGED = ["AI_SCOPE_CHANGED", "STALE_REVISION"];

const roleNames: Record<string, Text> = {
  solver: ["解题", "Solver"],
  verifier: ["独立核对", "Independent check"],
  data: ["生成数据", "Data generation"],
  contract: ["提取协议", "Protocol extraction"]
};

type Estimate = Omit<AiWorkEstimate, "assurance"> & {
  assurance: string;
  existingHelper?: boolean;
  reviewedSubtasks?: number[];
};

/** What somebody agrees to, line by line, so that a changed line can be told from the others */
function agreement(estimate: Estimate): Record<string, string> {
  const { goal, samples, cases, generations, price, existingHelper, reviewedSubtasks, assurance, models } = estimate;
  const { unchecked = [] } = estimate;
  const { minimum, ordinary, maximum } = generations;
  const solution = ["solve", "verify"].includes(goal);
  const scope = () => {
    if (assurance === "protocol" && unchecked.includes("simulation"))
      return aiText(
        "没有可运行的样例，只检查程序能否与题目接口一起编译，不会模拟运行，也无法独立核验。",
        "There's no example to run. Only compiling with the problem's interface is checked. Nothing is simulated or verified independently."
      );
    if (assurance === "protocol" && !cases)
      return existingHelper
        ? aiText(
            "使用题目现有的交互程序，并与另一会话独立编写的模拟器核对。",
            "Checked with the problem's helper and with a simulator that a separate session writes."
          )
        : aiText("由独立的会话编写模拟器并核对。", "Checked with a simulator that a separate session writes.");
    if (!solution)
      return cases
        ? aiText(`${formatCount(cases)} 个测试点`, counted(cases, "test case"))
        : existingHelper
          ? aiText("检查已有程序，不改写它。", "The existing program will be checked and left unchanged.")
          : aiText("根据题面编写并检查。", "Written from the statement and checked.");
    if (!cases)
      return aiText(
        `只检查 ${formatCount(samples)} 个公开样例。`,
        `Only ${counted(samples, "public sample")} will be checked.`
      );
    return samples
      ? aiText(
          `公开样例 ${formatCount(samples)} 个，独立对拍 ${formatCount(cases)} 组`,
          `${counted(samples, "public sample")} · ${counted(cases, "independent comparison")}`
        )
      : aiText("没有公开样例，将进行独立对拍。", "No public samples. Independent comparisons will run.");
  };
  // Without an example the first line says both already
  const left = unchecked.includes("simulation")
    ? unchecked.filter(key => !["simulation", "independence"].includes(key))
    : unchecked;
  return {
    scope: scope(),
    ...(left.length
      ? { unchecked: aiText(`未检查：${uncheckedList(left)}`, `Not checked: ${uncheckedList(left)}`) }
      : {}),
    ...((models as { role: string }[]).some(({ role }) => role === "contract")
      ? { contract: aiText("先提取协议，计入一次生成。", "Extracting the protocol uses one generation.") }
      : {}),
    ...(reviewedSubtasks?.length
      ? {
          examples: aiText(
            `${reviewedSubtasks.length} 个子任务使用你的样例`,
            `Your examples for ${counted(reviewedSubtasks.length, "subtask")}`
          )
        }
      : {}),
    generations: maximum
      ? aiText(
          `预计生成 ${minimum === ordinary ? ordinary : `${minimum}–${ordinary}`} 次，最多 ${maximum} 次。`,
          `Expect ${minimum === ordinary ? counted(ordinary, "generation") : `${minimum}–${ordinary} generations`}. Up to ${maximum}.`
        )
      : aiText("不需要调用模型。", "No model call is needed."),
    ...(maximum
      ? {
          price: price
            ? aiText(
                `按当前价格估算，最多 ${formatMoney(price.maximumMicros / 1e6, price.currency)}。`,
                `At current prices, up to ${formatMoney(price.maximumMicros / 1e6, price.currency)}.`
              )
            : aiText("费用未知，服务商可能收费。", "Cost unknown. Provider charges may apply.")
        }
      : {})
  };
}

/** A limit somebody typed: `undefined` for none, `null` if it can't be one */
function ownLimit(text: string, unit: number): number | null | undefined {
  if (!text.trim()) return undefined;
  const value = Math.round(Number(text) * unit);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

async function readSource(file: File): Promise<string> {
  if (!file.size || file.size > MAX_SOURCE_BYTES) throw new Error();
  return new TextDecoder("utf-8", { fatal: true }).decode(await readBrowserFile(file, "arrayBuffer"));
}
const isSource = (text: string) =>
  !!text.trim() && !text.includes("\0") && new TextEncoder().encode(text).length <= MAX_SOURCE_BYTES;

/** The source to verify, typed, pasted or from a file. Nothing in it is changed. */
function SourceEditor({
  value,
  disabled,
  onChange
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  // A file that would replace what's there already
  const [waiting, setWaiting] = useState<string>(null),
    [invalid, setInvalid] = useState(false);
  const take = (text: string) => {
    setWaiting(null);
    onChange(text);
  };
  async function choose(file: File) {
    if (!file) return;
    setInvalid(false);
    try {
      const text = await readSource(file);
      if (!isSource(text)) throw new Error();
      if (value.trim() && value !== text) setWaiting(text);
      else take(text);
    } catch {
      setInvalid(true);
    }
  }
  return (
    <>
      <Form.TextArea
        id="ai-work-source"
        className={style.workSource}
        label={aiText("C++17 源码", "C++17 source")}
        placeholder={aiText("粘贴代码或选择 .cpp 文件。", "Paste code or choose a .cpp file.")}
        rows={12}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        value={value}
        disabled={disabled}
        onChange={(_e, { value }) => onChange(String(value))}
      />
      <Form.Field>
        <label htmlFor="ai-work-file">{aiText("选择文件", "Choose file")}</label>
        <input
          id="ai-work-file"
          type="file"
          accept=".cpp,.cc,.cxx,text/x-c++src"
          disabled={disabled}
          onChange={event => {
            void choose(event.target.files[0]);
            // The same file can be chosen again
            event.target.value = "";
          }}
        />
      </Form.Field>
      {waiting != null && (
        <Message warning visible>
          <p>{aiText("用文件内容替换现有代码？", "Replace the code above with the file's?")}</p>
          <Button type="button" size="small" onClick={() => take(waiting)}>
            {aiText("替换", "Replace")}
          </Button>
          <Button type="button" size="small" basic onClick={() => setWaiting(null)}>
            {aiText("保留现有代码", "Keep mine")}
          </Button>
        </Message>
      )}
      {(invalid || (!!value && !isSource(value))) && (
        <Message
          negative
          role="alert"
          content={aiText("请选择非空的 UTF-8 源码，最大 256 KiB。", "Choose nonempty UTF-8 source up to 256 KiB.")}
        />
      )}
    </>
  );
}

/** The numbers of submissions somebody typed, or null if they can't be that */
function submissionIds(text: string): number[] | null {
  const ids = text
    .split(/[\s,，、]+/)
    .filter(Boolean)
    .map(part => Number(part.replace(/^#/, "")));
  return ids.length <= MAX_SUBMISSIONS &&
    new Set(ids).size === ids.length &&
    ids.every(id => Number.isSafeInteger(id) && id > 0)
    ? ids
    : null;
}

/**
 * Asks for one deliberate go-ahead: what will be done with the problem, what the providers get to see and what it may
 * cost, as the server counts it. Nothing is paid for before that, and afterwards nothing else than what was shown.
 */
export default observer(function AiWorkDialog({
  problemId,
  problemType = "Traditional",
  order,
  unsaved,
  onClose
}: {
  problemId: number;
  problemType?: string;
  order: AiWorkOrder;
  /** The page has changes of the problem that aren't saved, and the work is about the saved one */
  unsaved?: boolean;
  onClose: () => void;
}) {
  const { goal } = order;
  const kind = kindOf(order);
  const navigation = useNavigationChecked();
  const inside = useModalFocus<HTMLDivElement>(true);
  const [token] = useState(appState.token);
  const [problem, setProblem] = useState<{ title: string; revision: string }>(null),
    [source, setSource] = useState(""),
    // Without a number, existing data keeps its own and gets what it needs
    [count, setCount] = useState(kind === "strengthen" ? "" : "20"),
    [examples, setExamples] = useState<AiExample[]>([]),
    [submissions, setSubmissions] = useState(""),
    // One for the solution of an interactive problem, two for the two runs of a communication problem
    [stages, setStages] = useState<AiProtocolStage[]>(() =>
      Array.from({ length: { Interaction: 1, Communication: 2 }[problemType] ?? 0 }, emptyStage)
    ),
    [reading, setReading] = useState((order.goal === "solve" && order.reading) || ""),
    [samplesOnly, setSamplesOnly] = useState(false),
    [limits, setLimits] = useState({ turns: "", minutes: "", cost: "" });
  // The code to verify is asked about only when somebody says that it's complete
  const [ready, setReady] = useState(goal !== "verify"),
    [estimate, setEstimate] = useState<{ of: string; view: AiWorkEstimate }>(null),
    // What was agreed to before it changed
    [previous, setPrevious] = useState<AiWorkEstimate>(null),
    [estimating, setEstimating] = useState(false),
    [attempt, setAttempt] = useState<{ body: AiWorkConfirmation; lost: boolean }>(null),
    [error, setError] = useState("");

  const own = {
    turns: ownLimit(limits.turns, 1),
    wallSeconds: ownLimit(limits.minutes, 60),
    costMicros: ownLimit(limits.cost, 1e6)
  };
  const chosen = Object.fromEntries(Object.entries(own).filter(([, value]) => value != null));
  const cases = Number(count);
  const asksReading = order.goal === "solve" && order.reading !== undefined;
  const wrongReading = asksReading && (!reading.trim() || reading.length > MAX_READING || reading.includes("\0"));
  const talks = stages.length > 0;
  const declared = protocolToSend(stages);
  const makesData = ["data", "official", "strengthen"].includes(kind);
  const compared = submissionIds(submissions);
  const ownExamples = exampleKinds[kind] ? examplesToSend(examples, exampleKinds[kind]) : [];
  const invalid =
    Object.values(own).includes(null) ||
    wrongReading ||
    (goal === "verify" && !isSource(source)) ||
    (makesData &&
      !(Number.isInteger(cases) && cases >= 5 && cases <= 1000) &&
      !(kind === "strengthen" && !count.trim())) ||
    !compared ||
    !declared ||
    !ownExamples;
  const scope = (problem &&
    !invalid && {
      goal,
      problemId,
      expectedOwnerId: appState.currentUser?.id,
      expectedRevision: problem.revision,
      ...(goal === "solve" && !talks ? { independent: !samplesOnly } : {}),
      ...(talks ? declared : {}),
      ...(asksReading ? { reading } : {}),
      ...(goal === "verify" ? { source } : {}),
      ...(order.goal === "data" && order.fromSolution ? { fromSolution: order.fromSolution } : {}),
      ...(makesData && count.trim() ? { count: cases } : {}),
      ...(order.goal === "repair" ? { repair: order.repair } : {}),
      ...(ownExamples.length ? { controls: ownExamples } : {}),
      ...(compared.length ? { candidateSubmissionIds: compared } : {}),
      ...(Object.keys(chosen).length ? { limits: chosen } : {})
    }) as AiWorkScope;
  const asked = scope && !unsaved ? JSON.stringify(scope) : "";
  const current = estimate && estimate.of === asked ? estimate.view : null;

  const explain = (e: { code?: string; message: string }) => {
    const known = { ...refusals, ...(["solve", "verify"].includes(goal) ? solutionRefusals : {}) };
    return Object.prototype.hasOwnProperty.call(known, e.code) ? aiText(...known[e.code]) : e.message;
  };

  async function readProblem(signal?: AbortSignal) {
    const { requestCancelled, requestFailure, requestError, response } = await api.problem.getProblem(
      { id: problemId, localizedContentsOfAllLocales: true },
      { signal }
    );
    if (requestCancelled) return;
    if (requestError || response.error || !response.statementRevision)
      return void setError(
        requestFailure || aiText("无法读取题目，请刷新页面。", "Could not read the problem. Refresh the page.")
      );
    const contents = response.localizedContentsOfAllLocales;
    const { title } = contents.find(({ locale }) => locale === appState.locale) ?? contents[0];
    setProblem({ title, revision: response.statementRevision });
  }
  useEffect(() => {
    const controller = new AbortController();
    void readProblem(controller.signal);
    return () => controller.abort();
  }, [problemId]);

  // An estimate costs nothing, and every change of what it's about makes a new one
  useEffect(() => {
    if (!asked || !ready || current || attempt) return undefined;
    const controller = new AbortController();
    setEstimating(true);
    const timer = setTimeout(
      async () => {
        try {
          const view = await estimateWork(JSON.parse(asked), controller.signal);
          setEstimate({ of: asked, view });
          if (!previous) setError("");
        } catch (e) {
          if (controller.signal.aborted) return;
          setError(explain(e));
          if (goal === "verify") setReady(false);
          if (CHANGED.includes(e.code)) void readProblem(controller.signal);
        }
        setEstimating(false);
      },
      estimate ? 500 : 0
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
      setEstimating(false);
    };
  }, [asked, ready, !!attempt]);

  // The code and the choices belong to the account that entered them
  useEffect(() => {
    if (appState.token !== token) onClose();
  }, [appState.token]);

  async function start(body: AiWorkConfirmation) {
    setAttempt({ body, lost: false });
    setError("");
    try {
      const { id } = await startWork(body);
      onClose();
      navigation.navigate(`/ai/jobs/${id}`);
    } catch (e) {
      // Only the very same request can tell whether the first one has made the job
      if (e.unconfirmed) return setAttempt({ body, lost: true });
      setAttempt(null);
      setError(explain(e));
      if (CHANGED.includes(e.code)) {
        setPrevious(current);
        setEstimate(null);
        void readProblem();
      }
    }
    return undefined;
  }
  const confirm = () =>
    start({ ...scope, optIn: true, clientOperationId: newOperationId(), scopeDigest: current.scopeDigest } as never);

  const sending = !!attempt && !attempt.lost;
  const frozen = !!attempt || !!unsaved;
  // While another estimate is made, the last one stays where it is, dimmed
  const last = estimate?.view;
  const lines = last && agreement(last);
  const before = previous && agreement(previous);
  const limitField = (
    key: keyof typeof limits,
    label: string,
    value: number | null | undefined,
    hint: number | null
  ) => (
    <Form.Input
      {...{ id: `ai-work-${key}`, label, value: limits[key], disabled: frozen, error: value === null }}
      inputMode="decimal"
      autoComplete="off"
      placeholder={hint == null ? "" : aiText(`至多 ${formatCount(hint)}`, `At most ${formatCount(hint)}`)}
      onChange={(_e, { value }) => setLimits({ ...limits, [key]: value })}
    />
  );

  return (
    <Modal open size="small" closeOnDimmerClick={false} onClose={() => !sending && onClose()} aria-labelledby="ai-work">
      <Modal.Header id="ai-work">
        {aiText(...workGoals[kind].name)}
        {order.goal === "repair" &&
          aiText(`：${workName(order.repair.artifact)}`, `: ${workName(order.repair.artifact)}`)}
        {problem && <div className={style.workProblem}>{problem.title}</div>}
      </Modal.Header>
      <Modal.Content scrolling>
        <div ref={inside}>
          <p>
            {talks && goal === "solve"
              ? aiText(
                  "编写 C++17 解法，并与交互程序一起运行检查。题目不会更改。",
                  "Write a C++17 solution and run it against the helper. The problem stays unchanged."
                )
              : aiText(...workGoals[kind].scope)}
          </p>
          {unsaved && <Message warning content={aiText("请先保存题目。", "Save the problem first.")} />}
          <Form onSubmit={event => event.preventDefault()}>
            {goal === "verify" && (
              <SourceEditor
                value={source}
                disabled={frozen}
                onChange={value => {
                  setSource(value);
                  setReady(false);
                }}
              />
            )}
            {asksReading && (
              <>
                <Form.TextArea
                  id="ai-work-reading"
                  label={aiText("本次采用的题意", "Reading for this solve")}
                  rows={3}
                  value={reading}
                  disabled={frozen}
                  error={wrongReading}
                  aria-describedby="ai-work-reading-note"
                  onChange={(_e, { value }) => setReading(String(value))}
                />
                <p id="ai-work-reading-note" className={style.notes}>
                  {wrongReading
                    ? aiText("请输入题意，最多 512 个字符。", "Enter a reading of up to 512 characters.")
                    : aiText(
                        "所选题意将发给模型。新任务单独计费，不会修改原题。",
                        "The models will receive this reading. The new job is billed separately. The statement stays unchanged."
                      )}
                </p>
              </>
            )}
            {makesData && (
              <Form.Input
                id="ai-work-count"
                className={style.workCount}
                label={
                  kind === "strengthen"
                    ? aiText("测试点总数（5–1000，可不填）", "Total cases (5–1000, may be left empty)")
                    : aiText("测试点数量（5–1000）", "Case count (5–1000)")
                }
                placeholder={kind === "strengthen" && last?.cases ? String(last.cases) : ""}
                type="number"
                min={5}
                max={1000}
                value={count}
                disabled={frozen}
                onChange={(_e, { value }) => setCount(value)}
              />
            )}
            <p className={style.notes}>
              {aiText("服务商会收到题面和公开样例。", "The provider receives the statement and public samples.")}{" "}
              {goal === "verify" &&
                aiText(
                  "你的代码由评测机运行，不会发给模型。",
                  "The judge runs your code. The model never receives it."
                )}
              {kind === "data" && aiText("生成数据会另行计费。", "Data generation can incur additional charges.")}
              {!["solve", "verify", "data"].includes(kind) &&
                aiText(
                  "隐藏数据、提交和你填写的样例不会发给模型。",
                  "Hidden data, submissions and your own examples are never sent to a model."
                )}
            </p>

            <div aria-live="polite">
              {estimating && !attempt && <p>{aiText("正在检查设置和评测机…", "Checking settings and judges…")}</p>}
              {lines && (
                <ul className={style.workEstimate} aria-busy={!current}>
                  {Object.entries(lines).map(([key, line]) => (
                    <li key={key}>
                      {line}
                      {before && before[key] !== line && (
                        <small>
                          {aiText("之前：", "Before: ")}
                          {before[key]}
                        </small>
                      )}
                    </li>
                  ))}
                  {goal === "verify" && (
                    <li>
                      {aiText(
                        "如果编译或样例未通过，可能无需调用模型。",
                        "A compile or sample failure may need no model call."
                      )}
                    </li>
                  )}
                </ul>
              )}
            </div>
            {error && <Message negative visible role="alert" content={error} />}
            {attempt?.lost && (
              <Message warning visible role="alert">
                {aiText("正在确认是否已创建任务。", "Checking whether the job was created.")}
              </Message>
            )}

            {talks && <AiProtocolFields value={stages} disabled={frozen} onChange={setStages} />}
            {exampleKinds[kind] && !talks && (
              <AiWorkExamples value={examples} kinds={exampleKinds[kind]} disabled={frozen} onChange={setExamples} />
            )}
            <details className={style.startOptionsToggle}>
              <summary>{aiText("更多设置", "More options")}</summary>
              {(kind === "official" || kind === "strengthen") && !talks && (
                <Form.Input
                  id="ai-work-submissions"
                  label={aiText(
                    "启用前要比较的提交编号（可选，至多 10 个）",
                    "Submissions to compare before the data is used (optional, up to 10)"
                  )}
                  inputMode="numeric"
                  autoComplete="off"
                  value={submissions}
                  disabled={frozen}
                  error={!compared}
                  onChange={(_e, { value }) => setSubmissions(value)}
                />
              )}
              {goal === "solve" && !talks && (
                <>
                  <Form.Checkbox
                    id="ai-work-samples"
                    label={aiText("仅检查样例", "Check samples only")}
                    checked={samplesOnly}
                    disabled={frozen}
                    onChange={(_e, { checked }) => setSamplesOnly(checked)}
                  />
                  {samplesOnly && (
                    <p className={style.notes}>
                      {aiText("不会进行独立对拍。", "Independent comparisons will be skipped.")}
                    </p>
                  )}
                </>
              )}
              {["solve", "verify"].includes(goal) && !talks && (
                <Form.Group widths="equal">
                  {limitField(
                    "turns",
                    aiText("最多生成次数", "Generation limit"),
                    own.turns,
                    last && last.budget.modelTurns
                  )}
                  {limitField(
                    "minutes",
                    aiText("最长用时（分钟）", "Time limit (minutes)"),
                    own.wallSeconds,
                    last && Math.round(last.budget.wallMs / 60000)
                  )}
                  {/* A spending limit needs prices to count with */}
                  {(last?.price || limits.cost) &&
                    limitField(
                      "cost",
                      aiText("费用上限", "Spending limit") + (last?.price ? ` (${last.price.currency})` : ""),
                      own.costMicros,
                      null
                    )}
                </Form.Group>
              )}
              {last && (
                <>
                  <p>
                    {aiText(
                      `${last.budget.modelTurns} 轮，${last.budget.tools} 项操作，${Math.round(last.budget.wallMs / 60000)} 分钟`,
                      `${counted(last.budget.modelTurns, "turn")} · ${counted(last.budget.tools, "operation")} · ${Math.round(last.budget.wallMs / 60000)} min`
                    )}
                  </p>
                  <dl className={style.facts}>
                    {last.models.map(({ role, model, mode, reasoning, retention }) => (
                      <React.Fragment key={role}>
                        <dt>{roleNames[role] ? aiText(...roleNames[role]) : workName(role)}</dt>
                        <dd>
                          {[
                            model,
                            mode === "native" && aiText("工具调用", "Tool calls"),
                            mode === "action" && aiText("每次一个操作", "One action at a time"),
                            reasoning,
                            retention && aiText(...retentions[retention].name)
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </dd>
                      </React.Fragment>
                    ))}
                    <dt>{last.execution === "local" ? aiText("本机", "Local") : aiText("评测集群", "Judge pool")}</dt>
                    <dd>
                      {[
                        ...last.requires.map(requirementName),
                        aiText(`保留 ${last.retentionDays} 天`, `Kept for ${last.retentionDays} days`)
                      ].join(" · ")}
                    </dd>
                  </dl>
                </>
              )}
              <p>
                <a href="/ai/configuration" target="_blank" rel="noreferrer">
                  {aiText("AI 设置", "AI settings")}
                </a>
              </p>
            </details>
          </Form>
        </div>
      </Modal.Content>
      <Modal.Actions>
        <Button type="button" disabled={sending} onClick={onClose}>
          {aiText("返回", "Back")}
        </Button>
        {attempt?.lost ? (
          <Button type="button" primary onClick={() => start(attempt.body)}>
            {aiText("确认创建结果", "Check creation")}
          </Button>
        ) : goal === "verify" && !current && !sending ? (
          <Button
            type="button"
            primary
            disabled={!asked || estimating}
            loading={estimating}
            onClick={() => setReady(true)}
          >
            {aiText("查看预计用量", "Estimate usage")}
          </Button>
        ) : (
          <Button type="button" primary disabled={!current || !!attempt} loading={sending} onClick={confirm}>
            {sending ? aiText("正在创建任务…", "Creating job…") : aiText(...workGoals[kind].start)}
          </Button>
        )}
      </Modal.Actions>
    </Modal>
  );
});
