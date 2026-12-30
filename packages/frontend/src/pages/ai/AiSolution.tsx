import React, { useEffect, useRef, useState } from "react";
import { Button, Message } from "semantic-ui-react";
import { observer } from "mobx-react";

import { appState } from "@/appState";
import formatFileSize from "@/utils/formatFileSize";
import { saveBlob } from "@/utils/downloadFile";
import { aiText } from "./api";
import { JobPart, Reading } from "./AiJobPanels";
import { workName } from "./AiJobProgress";
import AiProtocolReport from "./AiProtocolReport";
import { DiffText } from "./AiRepairs";
import AiWorkDialog from "./AiWorkDialog";
import {
  AiProtocol,
  AiJobStatus,
  AiJobVerification,
  AiSolutionCheck,
  AiSolutionReport,
  readSolution
} from "./jobClient";
import { counted, formatCount, formatMoney } from "./modelSettings";
import style from "./Ai.module.less";

/*
 * What came of a job that wrote or checked a solution. The server decides what its author may see of the checks: what is
 * missing is said to be missing, and a checked solution is never called proven.
 */

type Text = [zh: string, en: string];
type Report = JobPart<AiJobVerification>;

const verdicts: Record<AiSolutionReport["verdict"], Text> = {
  passed: ["解法通过所选检查", "Solution passed the selected checks"],
  counterexample: ["找到反例", "Counterexample found"],
  rejected: ["编译未通过", "Compilation failed"],
  review: ["需要你核对", "Your review is needed"]
};
const assurances: Record<string, Text> = {
  protocol: ["通过两个独立模拟器的核对", "Passed with two independent simulators"],
  "independent-small": ["通过独立小数据对拍", "Passed independent small-case checks"],
  samples: ["仅通过公开样例", "Passed public samples only"],
  none: ["尚未验证通过", "Unverified"]
};
const reasons: Record<AiSolutionReport["reason"], Text> = {
  attribution: [
    "两份解法未能互相验证，请核对答案。",
    "The two solutions could not confirm each other. Check the answers."
  ],
  similar: ["两份解法未能互相验证，请核对答案。", "The two solutions could not confirm each other. Check the answers."],
  unstable: ["多次运行的结果不一致。", "Repeated runs gave different results."],
  repeat: ["修复已停止，请检查代码。", "Repairs stopped. Review the code."],
  limit: ["修复已停止，请检查代码。", "Repairs stopped. Review the code."],
  request: ["请确认题意后再试。", "Check the statement before trying again."],
  coverage: ["检查不足，无法判断。", "Too little evidence to decide."],
  inconclusive: ["检查不足，无法判断。", "Too little evidence to decide."]
};
const kinds: Record<AiSolutionCheck["kind"], Text> = {
  compile: ["编译", "Compile"],
  run_samples: ["样例", "Samples"],
  validate_cases: ["输入校验", "Input validation"],
  differential_test: ["对拍", "Comparison"],
  minimize_failure: ["缩小反例", "Minimize counterexample"],
  replay_failure: ["重放", "Replay"]
};
// Of these, the number of cases was fixed beforehand
const BATCHES: AiSolutionCheck["kind"][] = ["run_samples", "validate_cases", "differential_test"];
const failures: Record<AiSolutionCheck["failure"]["verdict"], Text> = {
  compile: ["编译失败", "Compilation failed"],
  mismatch: ["答案不同", "Answers differ"],
  runtime: ["运行错误", "Runtime error"],
  time: ["超时", "Time limit"],
  memory: ["内存超限", "Memory limit"],
  invalid: ["输入无效", "Invalid input"],
  generator: ["生成失败", "Generation failed"],
  oracle: ["独立解法失败", "Independent solution failed"]
};
const outcomes: Record<AiSolutionCheck["outcome"], Text> = {
  pass: ["通过", "Passed"],
  fail: ["失败", "Failed"],
  inconclusive: ["无法确定", "Inconclusive"]
};

const protocolOf = (solution: AiSolutionReport) => (solution as { protocol?: AiProtocol }).protocol;

/** What a failed check is about, literally. Whether the other solution or the statement is right may be open. */
function Witness({ failure, disputed }: { failure: AiSolutionCheck["failure"]; disputed: boolean }) {
  const parts = (
    [
      [aiText("输入", "Input"), failure.input],
      [disputed ? aiText("另一份输出", "Other output") : aiText("预期输出", "Expected output"), failure.expected],
      [aiText("实际输出", "Actual output"), failure.actual],
      [aiText("编译信息", "Compiler message"), failure.diagnostic]
    ] as [string, string | null][]
  ).filter(([, text]) => text != null);
  return (
    <div className={style.witness}>
      <strong>{aiText(...failures[failure.verdict])}</strong>
      {parts.map(([name, text]) => (
        <React.Fragment key={name}>
          <span>{name}</span>
          <pre tabIndex={0} aria-label={name}>
            {text}
          </pre>
        </React.Fragment>
      ))}
      {failure.truncated && <small>{aiText("内容已截断", "Content truncated")}</small>}
      {failure.withheld && <small>{aiText("受保护的内容已隐藏", "Protected details hidden")}</small>}
    </div>
  );
}

/** The failure to show first: the smallest one of the program as it is now */
function mainFailure({ checks }: AiSolutionReport): AiSolutionCheck | undefined {
  const failed = checks.filter(({ subject, failure }) => subject === "solution" && failure);
  const now = failed.filter(({ current }) => current);
  return (
    (now.length ? now : failed).findLast(({ kind }) => kind === "minimize_failure") ??
    (now.length ? now : failed).at(-1)
  );
}
// Neither side has been shown to be wrong
const isDisputed = ({ verdict }: AiSolutionReport) => verdict === "review";

/** What the checked program can be used for */
const Actions = observer(function Actions({
  job,
  digest,
  children
}: {
  job: AiJobStatus;
  digest: string;
  children: React.ReactNode;
}) {
  const [saving, setSaving] = useState(false),
    [error, setError] = useState(""),
    [generating, setGenerating] = useState(false);
  const reading = useRef<AbortController>(null);
  // Whoever signs in next gets nothing of what was asked for before
  useEffect(() => () => reading.current?.abort(), [appState.token]);
  async function download() {
    setSaving(true);
    setError("");
    const controller = new AbortController();
    reading.current = controller;
    try {
      saveBlob(await readSolution(job.id, digest, controller.signal), "solution.cpp");
    } catch (e) {
      if (!controller.signal.aborted && e.name !== "AbortError") setError(e.message);
    }
    setSaving(false);
  }
  return (
    <>
      <div className={style.jobPageActions}>
        <Button type="button" size="small" primary loading={saving} disabled={saving} onClick={download}>
          {aiText("下载解法", "Download solution")}
        </Button>
        {appState.currentUserHasPrivilege("GenerateTestdata" as any) && (
          <Button type="button" size="small" onClick={() => setGenerating(true)}>
            {aiText("用作标程并生成数据", "Use as reference and generate data")}
          </Button>
        )}
        {children}
      </div>
      {error && <Message negative size="small" role="alert" content={error} />}
      {generating && (
        <AiWorkDialog
          problemId={job.problemId}
          order={{ goal: "data", fromSolution: { id: job.id, revision: job.revision, digest } }}
          onClose={() => setGenerating(false)}
        />
      )}
    </>
  );
});

/** What the statement leaves open. Only its owner can say how it's meant, and a new job goes on from there. */
function Ambiguity({ job, decision }: { job: AiJobStatus; decision: AiSolutionReport["decision"] }) {
  const [chosen, setChosen] = useState<number>(null),
    [solving, setSolving] = useState(false);
  return (
    <section className={style.ambiguity}>
      <h3>{aiText("需要确认的题意", "Question about the statement")}</h3>
      <p>{decision.question}</p>
      <fieldset className={style.choices}>
        <legend>{aiText("请选择一种理解", "Choose a reading")}</legend>
        {decision.alternatives.map((text, index) => (
          <label key={index}>
            <input
              type="radio"
              name="ai-solution-reading"
              checked={chosen === index}
              onChange={() => setChosen(index)}
            />
            <span>{text}</span>
          </label>
        ))}
      </fieldset>
      <Button type="button" size="small" primary disabled={chosen == null} onClick={() => setSolving(true)}>
        {aiText("按此理解重新求解", "Solve again with this reading")}
      </Button>
      {solving && (
        <AiWorkDialog
          problemId={job.problemId}
          order={{ goal: "solve", reading: decision.alternatives[chosen] }}
          onClose={() => setSolving(false)}
        />
      )}
    </section>
  );
}

/** The result first, how far it can be relied on, and what can be done with it */
export function SolutionOutcome({
  job,
  report: { part, failed, again },
  onViewChecks
}: {
  job: AiJobStatus;
  report: Report;
  onViewChecks: () => void;
}) {
  const { result } = job.solution;
  if (!result) return null;
  const { verdict, assurance } = result;
  const solution = part?.solution;
  const failure = solution && mainFailure(solution);
  const viewChecks = solution?.checks.length > 0 && (
    <Button type="button" size="small" basic onClick={onViewChecks}>
      {aiText("查看检查结果", "View checks")}
    </Button>
  );
  return (
    <section className={style.solutionOutcome} data-verdict={verdict}>
      <h2>{aiText(...verdicts[verdict])}</h2>
      {verdict === "review" && solution?.reason && <p>{aiText(...reasons[solution.reason])}</p>}
      {(verdict === "passed" || assurance !== "none") && (
        <p>
          <strong>{aiText(...assurances[assurance])}</strong>
          {assurance === "independent-small" && (
            <>
              {" "}
              {aiText(
                "另一会话未看过此解法，独立计算了小数据答案。",
                "A separate session computed small-case answers without seeing this solution."
              )}
            </>
          )}{" "}
          {aiText("未检查正式数据，仍可能有误。", "Official data was not checked. Errors may remain.")}
        </p>
      )}
      {!part && <Reading failed={failed} again={again} />}
      {solution?.reading && (
        <p className={style.solutionReading}>
          <strong>{aiText("本次采用的题意", "Reading for this solve")}</strong> {solution.reading}
        </p>
      )}
      {solution?.decision && <Ambiguity key={appState.token} job={job} decision={solution.decision} />}
      {part && !solution && (
        <p>{aiText("工作文件已过期，仅保留结果摘要。", "Working files expired. Only the result summary remains.")}</p>
      )}
      {solution && protocolOf(solution) && <AiProtocolReport protocol={protocolOf(solution)} />}
      {verdict !== "passed" && failure && <Witness failure={failure.failure} disputed={isDisputed(solution)} />}
      {verdict === "passed" && solution?.digest && !part.expired ? (
        <Actions job={job} digest={solution.digest}>
          {viewChecks}
        </Actions>
      ) : (
        viewChecks
      )}
    </section>
  );
}

function CheckList({ solution, checks }: { solution: AiSolutionReport; checks: [index: number, AiSolutionCheck][] }) {
  return (
    <ol className={style.solutionChecks}>
      {checks.map(([index, { kind, subject, outcome, passed, requested, cases, failure }]) => (
        <li key={index} value={index + 1} data-outcome={outcome}>
          <strong>{aiText(...kinds[kind])}</strong>
          {[
            subject === "solution" ? aiText("解法", "Solution") : workName(subject),
            aiText(...outcomes[outcome]),
            BATCHES.includes(kind) && requested > 0
              ? `${formatCount(passed)} / ${formatCount(requested)}`
              : cases > 0 && aiText(`${formatCount(cases)} 组`, counted(cases, "case"))
          ]
            .filter(Boolean)
            .map(text => ` · ${text}`)}
          {failure && <Witness failure={failure} disputed={isDisputed(solution)} />}
        </li>
      ))}
    </ol>
  );
}

/** Every check in the order it was made. Those of programs that were replaced since are folded away. */
export function SolutionChecks({ report: { part, failed, again } }: { report: Report }) {
  if (!part) return <Reading failed={failed} again={again} />;
  const { solution } = part;
  if (!solution)
    return (
      <p>
        {part.expired
          ? aiText("工作文件已过期，仅保留结果摘要。", "Working files expired. Only the result summary remains.")
          : aiText("尚未检查", "No checks yet")}
      </p>
    );
  const { differential, samples, confirmations, explanation, complexity, explanationCurrent } = solution;
  const all = solution.checks.map((check, index): [number, AiSolutionCheck] => [index, check]);
  const now = all.filter(([, { current }]) => current);
  const earlier = now.length ? all.filter(([, { current }]) => !current) : [];
  return (
    <>
      <ul className={style.runList}>
        {samples > 0 && <li>{aiText(`通过 ${samples} 个公开样例`, `${counted(samples, "public sample")} passed`)}</li>}
        {differential && (
          <li>
            {aiText(
              `已核对 ${differential.checked} 组，其中 ${differential.distinct} 组输入不同`,
              `${counted(differential.checked, "case")} checked · ${counted(differential.distinct, "distinct input")}`
            )}
          </li>
        )}
        {confirmations > 0 && (
          <li>{aiText(`额外复查 ${confirmations} 次`, counted(confirmations, "extra confirmation"))}</li>
        )}
      </ul>
      {(explanation || complexity) && (
        <section className={style.solutionNotes}>
          <h3>{aiText("解法说明", "Solution explanation")}</h3>
          <p className={style.notes}>
            {aiText("由模型撰写，未经证明。", "Model-written, unproven.")}
            {!explanationCurrent &&
              ` ${aiText(
                "说明对应修复前的版本，请重新核对。",
                "The explanation covers an earlier version. Check it again."
              )}`}
          </p>
          {explanation && <p>{explanation}</p>}
          {complexity && (
            <p>
              <strong>{aiText("复杂度", "Complexity")}</strong> {complexity}
            </p>
          )}
        </section>
      )}
      {all.length ? (
        <CheckList solution={solution} checks={now.length ? now : all} />
      ) : (
        <p>{aiText("尚未检查", "No checks yet")}</p>
      )}
      {earlier.length > 0 && (
        <details>
          <summary>{aiText("此前的检查", "Earlier checks")}</summary>
          <CheckList solution={solution} checks={earlier} />
        </details>
      )}
    </>
  );
}

/** How the solution was changed after a check that it failed */
export function SolutionChanges({ report: { part } }: { report: Report }) {
  if (!part?.solution?.repairs.length) return null;
  return (
    <section>
      <h3>{aiText("解法改动", "Solution changes")}</h3>
      {part.solution.repairs.map(({ check, diff, added, removed, truncated }, index) => (
        <details key={index}>
          <summary>
            {aiText(
              `检查 ${check + 1} 之后：新增 ${added} 行，删除 ${removed} 行`,
              `After check ${check + 1}: ${counted(added, "line")} added · ${removed} removed`
            )}
          </summary>
          {diff ? (
            <DiffText text={diff} truncated={truncated} />
          ) : (
            <p>{aiText("受保护的内容已隐藏", "Protected details hidden")}</p>
          )}
        </details>
      ))}
    </section>
  );
}

const seconds = (ms: number | null) =>
  ms == null ? aiText("未知", "Unknown") : aiText(`${formatCount(ms / 1000)} 秒`, `${formatCount(ms / 1000)} s`);

/** What the job has used besides tokens, as far as it was reported */
export function SolutionResources({ job, report: { part, failed, again } }: { job: AiJobStatus; report: Report }) {
  const { sessions, operations, maxOperations } = job.solution;
  const used = part?.resources;
  const bytes = (value: number | null) => (value == null ? aiText("未知", "Unknown") : formatFileSize(value, 1));
  const facts: [Text, string][] = [
    [["会话", "Sessions"], formatCount(sessions)],
    [["操作", "Operations"], `${formatCount(operations)} / ${formatCount(maxOperations)}`],
    ...((used
      ? [
          [["评测任务", "Judge assignments"], formatCount(used.assignments)],
          [["运行次数", "Launches"], formatCount(used.launches)],
          [["比较次数", "Comparisons"], formatCount(used.comparisons)],
          [["执行用时", "CPU time"], seconds(used.cpuMs)],
          [["执行数据量", "Execution bytes"], bytes(used.bytes)],
          [["保存大小", "Stored size"], bytes(used.storedBytes)],
          [
            ["费用", "Cost"],
            used.costMicros == null || !used.currency
              ? aiText("未知", "Unknown")
              : formatMoney(used.costMicros / 1e6, used.currency)
          ]
        ]
      : []) as [Text, string][])
  ];
  return (
    <>
      <dl className={`${style.facts} ${style.shortFacts}`}>
        {facts.map(([name, value]) => (
          <React.Fragment key={name[1]}>
            <dt>{aiText(...name)}</dt>
            <dd>{value}</dd>
          </React.Fragment>
        ))}
      </dl>
      {!part && <Reading failed={failed} again={again} />}
    </>
  );
}
