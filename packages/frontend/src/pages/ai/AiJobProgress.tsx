import React, { useEffect, useState } from "react";
import { Icon, SemanticICONS } from "semantic-ui-react";

import { actionName, aiText } from "./api";
import { elapsedText } from "./AiJobs";
import type { AiJobPhase, AiJobStatus } from "./jobClient";
import type { AiJobCount } from "./jobFeed";
import { counted } from "./modelSettings";
import style from "./Ai.module.less";

// What a job works on, and what it keeps of that
const names: Record<string, [string, string]> = {
  snapshot: ["题目", "Problem"],
  statement: ["题目", "Problem"],
  specification: ["题目", "Problem"],
  plan: ["方案", "Plan"],
  solution: ["标程", "Reference solution"],
  std: ["标程", "Reference solution"],
  alternative: ["另一份解法", "Second solution"],
  "quality-alt": ["另一份解法", "Second solution"],
  oracle: ["小数据解法", "Small-case solution"],
  "quality-oracle": ["小数据解法", "Small-case solution"],
  generator: ["生成器", "Generator"],
  make: ["生成器", "Generator"],
  "small-generator": ["小数据生成器", "Small-case generator"],
  "quality-small-make": ["小数据生成器", "Small-case generator"],
  validator: ["输入校验器", "Input validator"],
  checker: ["答案检查器", "Answer checker"],
  challenge: ["错误解法", "Incorrect solution"],
  "quality-challenge": ["错误解法", "Incorrect solution"],
  compile: ["编译", "Compilation"],
  build: ["编译", "Compilation"],
  samples: ["样例", "Samples"],
  sample: ["样例", "Samples"],
  legality: ["输入合法性", "Input validity"],
  differential: ["小数据对拍", "Small-case comparisons"],
  agreement: ["答案一致性", "Answer agreement"],
  comparison: ["答案一致性", "Answer agreement"],
  controls: ["反例检查", "Negative tests"],
  coverage: ["覆盖情况", "Coverage"],
  performance: ["性能", "Performance"],
  qualification: ["数据检查", "Case checks"],
  final: ["最终数据", "Final cases"],
  seal: ["保存数据", "Save cases"],
  manifest: ["保存数据", "Save cases"],
  review: ["确认变更", "Review changes"],
  publication: ["启用数据", "Activate data"],
  tutorial: ["题解", "Tutorial"],
  metadata: ["题目信息", "Problem details"],
  import: ["读取题面", "Reading the statement"],
  translate: ["翻译", "Translation"],
  source: ["来源", "Source"],
  tags: ["标签", "Tags"],
  difficulty: ["难度", "Difficulty"],
  repair: ["修复", "Repair"],
  patch: ["修复", "Repair"],
  settings: ["设置", "Settings"],
  context: ["设置", "Settings"],
  header: ["辅助程序", "Helper"],
  grader: ["辅助程序", "Helper"],
  interactor: ["辅助程序", "Helper"],
  manager: ["辅助程序", "Helper"],
  input: ["输入和答案", "Input and answers"],
  answer: ["输入和答案", "Input and answers"],
  evidence: ["检查记录", "Check report"],
  report: ["检查记录", "Check report"],
  proposal: ["草稿", "Draft"],
  workspace: ["草稿", "Draft"]
};

/** The name of a kind of work, a program's role or a kept file; the second alternative is "Second solution 2" */
export function workName(key: string): string {
  const [, kind, index] = /^(.*?)(?:-(\d+))?$/.exec(key);
  const name = names[kind] ? aiText(...names[kind]) : key;
  return index ? `${name} ${Number(index) + 1}` : name;
}
export const workNames = (keys: string[]) => keys.map(workName).join(aiText("、", ", ")) || aiText("无", "None");

interface Step {
  key: string;
  name: () => string;
  phases: AiJobPhase[];
  /** What is done in it. This tells more than the phase, e.g. while the job waits for a model. */
  work: string[];
}

const DRAFT: Step = {
  key: "draft",
  name: () => aiText("创建私有草稿", "Create private draft"),
  phases: ["created", "admitted"],
  work: ["import"]
};
const PROBLEM: Step = {
  key: "problem",
  name: () => aiText("整理题目", "Prepare problem"),
  phases: ["created", "admitted", "snapshot"],
  work: ["snapshot", "metadata", "translate", "source", "tags", "difficulty"]
};
const TUTORIAL: Step = {
  key: "tutorial",
  name: () => aiText("编写题解", "Write tutorial"),
  phases: [],
  work: ["tutorial"]
};
const REVIEW: Step = {
  key: "review",
  name: () => aiText("等你确认", "Your review"),
  phases: ["review"],
  work: ["review"]
};
const DATA: Step[] = [
  {
    key: "plan",
    name: () => aiText("规划测试数据", "Plan test data"),
    phases: ["created", "admitted", "snapshot", "prepare"],
    work: ["snapshot", "plan"]
  },
  {
    key: "write",
    name: () => aiText("编写程序", "Write programs"),
    phases: ["develop"],
    work: ["solution", "oracle", "generator", "validator", "checker", "challenge", "compile"]
  },
  {
    key: "check",
    name: () => aiText("核对答案", "Check answers"),
    phases: ["verify"],
    work: ["samples", "differential", "agreement", "controls", "performance"]
  },
  {
    key: "cases",
    name: () => aiText("生成并检查数据", "Generate and check cases"),
    phases: ["qualify", "sealed"],
    work: ["legality", "coverage", "qualification", "final", "seal"]
  },
  {
    key: "activate",
    name: () => aiText("启用数据", "Activate data"),
    phases: ["activate"],
    work: ["publication"]
  }
];

/** A validator or a checker, held against examples whose verdict is known */
const HELPER: Step[] = [
  {
    key: "plan",
    name: () => aiText("读取题目", "Read problem"),
    phases: ["created", "admitted", "snapshot", "prepare"],
    work: ["snapshot", "plan"]
  },
  {
    key: "write",
    name: () => aiText("编写程序", "Write programs"),
    phases: ["develop"],
    work: ["validator", "checker", "helper", "solution", "oracle", "compile"]
  },
  {
    key: "check",
    name: () => aiText("检查正反例", "Check examples"),
    phases: ["verify"],
    work: ["controls", "samples", "legality"]
  },
  { key: "save", name: () => aiText("保存结果", "Save result"), phases: ["sealed"], work: ["final", "seal"] }
];

/** The steps of work on a solution. Its programs are written and checked in turns, so it goes back and forth. */
function solutionSteps({ action, solution }: AiJobStatus): Step[] {
  const steps: Step[] = [
    {
      key: "write",
      name: () => (action === "verify" ? aiText("读取解法", "Read solution") : aiText("编写解法", "Write solution")),
      phases: ["created", "admitted", "snapshot", "prepare", "develop"],
      work: ["snapshot", "plan", "solution"]
    },
    {
      key: "compile",
      name: () => aiText("编译和样例", "Compile and check samples"),
      phases: [],
      work: ["samples"]
    }
  ];
  if (solution.plannedCases)
    steps.push({
      key: "check",
      name: () => aiText("独立核对答案", "Check answers independently"),
      phases: ["verify"],
      work: ["oracle", "generator", "validator", "legality", "differential", "agreement"]
    });
  // The programs that check the solution are compiled too, once it is
  steps[solution.compiled ? steps.length - 1 : 1].work.push("compile");
  steps[steps.length - 1].work.push("final", "seal");
  return steps;
}

/** Whether the job waits for its author's decision */
export const awaitsReview = ({ phase, publication, status, blocker }: AiJobStatus) =>
  phase === "review" || publication.state === "pending" || (status === "failed" && blocker === "review");

const makesCases = ({ goal, counters, publication }: AiJobStatus) =>
  ["data", "strengthen", "complete"].includes(goal) || counters.planned != null || publication.state !== "none";

/** The parts of this job in the order they usually come. Later checks can go back to an earlier one. */
function stepsOf(job: AiJobStatus): Step[] {
  if (job.solution) return solutionSteps(job);
  if (job.engine === "hybrid" && !makesCases(job)) return HELPER;
  // The draft that an import creates is there before the rest of the work
  const draft = job.action === "import" ? [DRAFT] : [];
  if (!makesCases(job) && draft.length && ["import", "metadata"].includes(job.goal))
    return job.goal === "metadata" ? [...draft, PROBLEM] : draft;
  if (!makesCases(job))
    return [
      { key: "only", name: () => actionName(job.action), phases: [], work: job.obligation ? [job.obligation] : [] }
    ];
  const reviewed = awaitsReview(job) || job.milestones.some(({ phase }) => phase === "review");
  const data = reviewed ? [...DATA.slice(0, -1), REVIEW, ...DATA.slice(-1)] : DATA;
  if (["data", "strengthen", "repair"].includes(job.goal)) return data;
  return [...draft, PROBLEM, ...(job.obligation === "tutorial" ? [TUTORIAL] : []), ...data];
}

export type StepState = "done" | "visited" | "current" | "next" | "stopped" | "unknown";

/** Where the job is among its steps, from what was observed. What wasn't recorded isn't claimed. */
export function jobSteps(job: AiJobStatus): { key: string; name: string; state: StepState }[] {
  const steps = stepsOf(job);
  const at = (key: string) => steps.findIndex(step => step.key === key);
  const inPhase = (phase: AiJobPhase) => steps.findIndex(({ phases }) => phases.includes(phase));
  const seen = new Set(job.milestones.map(({ phase }) => inPhase(phase)).filter(index => index >= 0));
  let current = steps.findIndex(({ work }) => work.includes(job.obligation));
  if (current < 0) current = inPhase(job.phase);
  if (awaitsReview(job)) current = at("review");
  // A repair, or a wait that names no work, belongs to what was last seen
  if (current < 0) current = seen.size ? Math.max(...seen) : Math.max(0, job.phase === "repair" ? at("write") : 0);
  const over = !["queued", "running"].includes(job.status);
  if (job.solution) {
    const { result, compiled, sessions } = job.solution;
    // The session that checks the answers is the last one to begin
    const reached = !compiled ? 1 : sessions > (job.action === "solve" ? 1 : 0) ? steps.length - 1 : 1;
    const end = result?.verdict === "passed" ? steps.length : over ? (job.solution.checks ? reached : 0) : current;
    return steps.map(({ key, name }, index) => ({
      key,
      name: name(),
      state:
        index < end
          ? compiled || over
            ? "done"
            : "visited"
          : index > end
            ? over
              ? "unknown"
              : "next"
            : over
              ? "stopped"
              : "current"
    }));
  }
  const { qualified, planned } = job.counters;
  const allChecked = qualified != null && planned != null && planned > 0 && qualified >= planned;
  const cases = at("cases");
  return steps.map(({ key, name }, index) => {
    let state: StepState;
    if (key === "activate" && job.publication.state === "active") state = "done";
    else if (job.status === "completed" && key !== "activate" && index !== current) state = "done";
    else if (index === current && !awaitsReview(job) && over)
      state = job.status !== "completed" ? "stopped" : key === "activate" ? "unknown" : "done";
    else if (index === current) state = "current";
    else if (index < current) state = allChecked && index <= cases ? "done" : seen.has(index) ? "visited" : "unknown";
    else state = over && !awaitsReview(job) ? "unknown" : "next";
    return { key, name: name(), state };
  });
}

type Tone = "queued" | "running" | "waiting" | "attention" | "failed" | "completed" | "cancelled";

/** The one thing to say about the job, most important first */
export function jobHeadline(job: AiJobStatus): { tone: Tone; text: string } {
  const { status, phase, paused, cancellation } = job;
  if (cancellation?.state === "requested")
    return { tone: "cancelled", text: aiText("已请求取消", "Cancellation requested") };
  if (cancellation?.state === "stopping") return { tone: "cancelled", text: aiText("正在停止", "Stopping") };
  if (status === "cancelled")
    return {
      tone: "cancelled",
      text:
        cancellation?.state === "unknown"
          ? aiText("已取消，停止详情未知", "Cancelled. Stop details unavailable.")
          : aiText("已取消", "Cancelled")
    };
  if (awaitsReview(job)) return { tone: "attention", text: aiText("等你确认", "Your review") };
  if (status === "failed") return { tone: "failed", text: aiText("任务失败", "Job failed") };
  if (status === "completed") return { tone: "completed", text: aiText("已完成", "Finished") };
  if (status === "queued")
    return paused
      ? { tone: "waiting", text: aiText("站点已暂停任务", "Jobs paused by the site") }
      : { tone: "queued", text: aiText("排队中", "Queued") };
  if (phase === "wait-model") return { tone: "waiting", text: aiText("等待模型回复", "Waiting for the model") };
  if (phase === "wait-tool") return { tone: "waiting", text: aiText("等待评测资源", "Waiting for a judge") };
  if (phase === "repair") return { tone: "running", text: aiText("正在修复程序", "Fixing a program") };
  return { tone: "running", text: aiText("进行中", "Running") };
}

/** Why the job doesn't go on, unless its headline has said so */
export function blockerText({ status, blocker, phase, engine, publication }: AiJobStatus): string {
  if (!blocker || (status === "running" && ["wait-model", "wait-tool"].includes(phase)) || status === "queued")
    return "";
  return {
    configuration: aiText("请检查 AI 设置。", "Check your AI settings."),
    ambiguity: aiText("请查看未通过的检查。", "Review the failed checks."),
    permission: aiText("权限已变更。", "Permissions changed."),
    budget:
      publication.state === "pending"
        ? aiText(
            "已达到用量上限。仍可审核已暂存的数据。如果题解还未完成，请在启用数据后单独生成题解。",
            "The usage limit was reached. You can still review the staged data. If a tutorial is pending, start it separately after activation."
          )
        : aiText("已达到用量上限。", "The usage limit was reached."),
    "stale-input": aiText("题目已变更，请重新核对。", "The problem changed. Review it again."),
    provider: aiText("模型服务暂不可用。", "The model service is unavailable."),
    judge: aiText("评测资源暂不可用。", "Judge capacity is unavailable."),
    review:
      engine === "hybrid" && publication.state !== "pending"
        ? aiText("请查看下面的结果。", "See the result below.")
        : aiText("请确认下面的变更。", "Review the changes below."),
    uncertain: aiText("上次请求可能已计费。", "The last request may have been billed.")
  }[blocker];
}

function activityText(job: AiJobStatus, step: string): string {
  if (job.status !== "running") return "";
  if (job.phase === "snapshot") return aiText("正在读取题目", "Reading the problem");
  if (job.solution) {
    if (job.obligation === "seal" || job.phase === "sealed") return aiText("正在保存结果", "Saving result");
    if (job.phase === "repair") return aiText("正在修复并复查", "Repairing and rechecking");
    return step;
  }
  if (job.phase === "prepare") return aiText("正在规划测试点", "Planning cases");
  if (job.phase === "sealed") return aiText("数据已准备好", "Cases ready");
  return job.obligation ? workName(job.obligation) : step;
}

function solutionWork(solution: AiJobStatus["solution"]): string[] {
  const { turns, tools, checks, repairs, compiled, samples, differential, plannedCases } = solution;
  return [
    turns || checks
      ? aiText(
          `已生成 ${turns} 轮，调用工具 ${tools} 次，完成检查 ${checks} 项`,
          `${counted(turns, "turn")} · ${counted(tools, "tool call")} · ${counted(checks, "check")}`
        )
      : aiText("尚未检查", "No checks yet"),
    repairs > 0 && aiText(`已修复 ${repairs} 次`, counted(repairs, "repair")),
    compiled && aiText("编译通过", "Compiled"),
    samples > 0 && aiText(`通过 ${samples} 个公开样例`, `${counted(samples, "public sample")} passed`),
    differential > 0 &&
      aiText(`独立对拍 ${differential} / ${plannedCases}`, `Independent comparisons ${differential} / ${plannedCases}`)
  ].filter(Boolean) as string[];
}

/** Counts as they were reported, for the work in progress only */
function workDone(
  { counters, obligation, status, attempt, solution }: AiJobStatus,
  counts: ReadonlyMap<string, AiJobCount>
) {
  if (status !== "running") return [];
  if (solution) return solutionWork(solution);
  const lines: string[] = [];
  const reported = counts.get(obligation);
  const of = (count: number, total: number | null) =>
    count.toLocaleString() + (total == null ? "" : ` / ${total.toLocaleString()}`);
  const live = reported?.attempt === attempt ? reported : undefined;
  if (live && obligation !== "final") lines.push(`${workName(obligation)} · ${of(live.count, live.total)}`);
  else if (live || counters.generated)
    lines.push(
      aiText(
        `已生成 ${live ? of(live.count, live.total) : of(counters.generated, counters.planned)} 个测试点`,
        `Cases generated ${live ? of(live.count, live.total) : of(counters.generated, counters.planned)}`
      )
    );
  if (counters.models || counters.judges)
    lines.push(
      aiText(
        `生成任务 ${counters.models} 项，评测任务 ${counters.judges} 项`,
        `Generation tasks ${counters.models} · Judge tasks ${counters.judges}`
      )
    );
  return lines;
}

const stateName = (state: StepState) =>
  ({
    done: aiText("已完成", "Done"),
    visited: aiText("已进行", "Visited"),
    current: aiText("当前", "Current"),
    next: aiText("待处理", "Next"),
    stopped: aiText("停在这里", "Stopped here"),
    unknown: ""
  })[state];
const stateIcon: Record<StepState, SemanticICONS> = {
  done: "check circle",
  visited: "check",
  current: "dot circle",
  next: "circle outline",
  stopped: "remove circle",
  unknown: "circle outline"
};

function useNow(running: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

/** Takes the focus once a decision has taken effect */
export const JOB_STATUS_ID = "ai-job-status";

/** What the job is doing now, how far it is, and which steps it has */
export default function JobProgress({
  job,
  counts,
  blocked
}: {
  job: AiJobStatus;
  counts: ReadonlyMap<string, AiJobCount>;
  /** Something below already says why the job doesn't go on */
  blocked: boolean;
}) {
  const active = job.status === "queued" || job.status === "running";
  const now = useNow(active);
  const headline = jobHeadline(job);
  const steps = jobSteps(job);
  const activity = activityText(job, steps.find(({ state }) => state === "current")?.name || "");
  const measured = workDone(job, counts);
  const reason = blocked ? "" : blockerText(job);
  return (
    <section className={style.jobProgress} aria-label={aiText("进度", "Progress")}>
      {/* Said once when it changes. What only counts up isn't announced. */}
      <p role="status" aria-atomic="true" id={JOB_STATUS_ID} tabIndex={-1} className={style.jobHeadline}>
        <span className={style.jobBadge} data-tone={headline.tone}>
          {headline.text}
        </span>
        {activity && activity !== headline.text && <span> {activity}</span>}
      </p>
      {(measured.length > 0 || active) && (
        <p className={style.jobMeasured}>
          {measured.map(line => (
            <span key={line}>{line}</span>
          ))}
          {active && (
            <span>
              {aiText("已用时 ", "Elapsed ")}
              {elapsedText(Math.max(0, now - Date.parse(job.createdAt)))}
            </span>
          )}
        </p>
      )}
      <ol className={style.jobSteps}>
        {steps.map(({ key, name, state }) => (
          <li key={key} data-state={state} aria-current={state === "current" ? "step" : undefined}>
            <Icon name={stateIcon[state]} aria-hidden="true" />
            <span>
              {name}
              {stateName(state) && <small>{stateName(state)}</small>}
            </span>
          </li>
        ))}
      </ol>
      {reason && <p className={style.jobBlocker}>{reason}</p>}
    </section>
  );
}
