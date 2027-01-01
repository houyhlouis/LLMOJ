import React from "react";
import { aiText } from "./api";
import type { Authoring, JudgeReviewOptions } from "./authoring";
import style from "./Ai.module.less";

const adapters: Record<string, [string, string]> = {
  "apio-hack": ["单函数交互，保留 hack() 和 collisions()", "Linked C++ interface using hack() and collisions()"],
  "linked-cpp": ["单进程 C++ 函数与回调", "Linked C++ entry point and callbacks"],
  linked: ["单函数交互，需要核对接口", "Linked grader requiring interface review"],
  stdio: ["标准输入输出交互", "Interactive standard streams"],
  "run-twice": ["通信题，两次独立运行", "Two separate communication runs"],
  grader: ["两个函数接口与评测程序", "Two-entry function grader"],
  unresolved: ["需要确认通信方式", "Communication mode requires review"],
  checker: ["标准输入输出或指定文件", "Batch input and output"]
};
const choices: Record<string, [string, string]> = {
  auto: ["自动判断", "Detect automatically"],
  exact: ["精确匹配", "Exact answer"],
  tolerance: ["按题面误差判定", "Stated numeric tolerance"],
  points: ["按题面打分的特殊评测", "Partial-credit special judge"],
  special: ["特殊评测", "Special judge"],
  constructive: ["特殊评测，多种正确答案", "Special judge for multiple valid answers"],
  existing: ["保留现有检查器", "Use existing checker"],
  source: ["按原题规则", "Source scoring"],
  Sum: ["测试点加权求和", "Weighted case scores"],
  GroupMin: ["组内最低分", "Minimum score in each group"],
  transcript: ["仅作为交互记录", "Dialogue for display only"],
  fixture: ["已核对的评测机输入", "Approved simulator input"],
  harness: ["样例评测程序说明", "Sample grader instructions"],
  none: ["没有可执行的样例", "No executable example"],
  Traditional: ["传统题", "Traditional"],
  Interaction: ["交互题", "Interactive"],
  Communication: ["通信题", "Communication"]
};

export default function AiJudgeReview({ authoring, disabled }: { authoring: Authoring; disabled: boolean }) {
  const { view, judgeReview: edits, setJudgeReview } = authoring;
  const { judging, urlReview } = view;
  if (!judging) return null;
  const meta = urlReview?.review;
  const saved = judging.saved;
  const defaults = urlReview?.statement.judgeInfo;
  const mixed = !!meta?.limits?.length;
  const options = edits || {};
  const change = (patch: JudgeReviewOptions) => {
    setJudgeReview({
      ...options,
      ...(urlReview && { sourceDigest: meta?.sourceDigest || urlReview.statementDigest }),
      ...(mixed && {
        timeLimit: options.timeLimit || defaults.timeLimit,
        memoryLimit: options.memoryLimit || defaults.memoryLimit
      }),
      confirmed: false,
      ...patch
    });
  };
  function select(field: keyof JudgeReviewOptions, label: string, values: string[], fallback: string) {
    return (
      <label>
        {label}
        <select
          name={`judge-${field}`}
          value={String(options[field] ?? fallback)}
          onChange={event =>
            change({ [field]: event.target.value === "auto" && field === "type" ? undefined : event.target.value })
          }
        >
          {values.map(key => (
            <option key={key} value={key}>
              {aiText(...(choices[key] || adapters[key]))}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const traditional = judging.type === "Traditional";
  const needsConfirmation = !!(
    mixed ||
    judging.decimalInput?.possible ||
    meta?.attachments?.length ||
    meta?.missing?.length ||
    options.samples === "fixture" ||
    options.timeLimit ||
    options.memoryLimit ||
    (options.scoring && options.scoring !== "source") ||
    (options.checker && options.checker !== "auto")
  );
  const hasDialogue = judging.samples === "dialogue";
  return (
    <fieldset className={style.judgeReview} disabled={disabled}>
      <legend>{aiText("评测设置", "Judging settings")}</legend>
      <p>
        <strong>{aiText(...(adapters[judging.adapter] || adapters.unresolved))}</strong>
      </p>
      {judging.sourcePoints && (
        <p>
          {aiText("原比赛满分", "Contest points")} · {judging.sourcePoints}　{aiText("本站满分", "Local maximum")} · 100
        </p>
      )}
      {judging.decimalInput && (
        <p>
          {aiText("最大十进制输入至少需要", "A maximum decimal input can require at least")}{" "}
          {judging.decimalInput.bytes.toLocaleString()} {aiText("字节", "bytes")}.{" "}
          {aiText("每个输入文件上限", "Input file limit")} · {judging.decimalInput.limit / 1048576} MiB
        </p>
      )}
      {saved && (
        <>
          <p>
            {aiText("当前设置", "Saved settings")} · {saved.timeLimit} ms · {saved.memoryLimit} MiB{" "}
            {saved.checker ? ` · ${saved.checker}` : ""}
          </p>
          {!!saved.groups?.length && (
            <details>
              <summary>{aiText("查看当前的计分和限制", "View current scoring and limits")}</summary>
              <ol>
                {saved.groups.map((g, i) => (
                  <li key={i}>
                    {g.points ?? aiText("自动分配", "Automatic")} · {g.scoringType} · {g.timeLimit || saved.timeLimit}{" "}
                    ms · {g.memoryLimit || saved.memoryLimit} MiB
                    {!!g.dependencies?.length && (
                      <>
                        {" "}
                        · {aiText("依赖", "Requires")} {g.dependencies.map(n => n + 1).join(", ")}
                      </>
                    )}
                  </li>
                ))}
              </ol>
            </details>
          )}
        </>
      )}
      {judging.publicInterface && (
        <div>
          <p>
            {aiText("公开头文件", "Public header")}{" "}
            <code>{judging.publicInterface.headers.map(h => h.name).join(", ")}</code>
          </p>
          {judging.publicInterface.functions.map(fn => (
            <p key={fn.signature}>
              {fn.owner === "contestant"
                ? aiText("选手实现", "Implement")
                : aiText("评测程序提供", "Provided by the grader")}{" "}
              <code>{fn.signature}</code>
            </p>
          ))}
          {judging.cost && (
            <p>
              {aiText(
                "每次调用的查询元素总数上限为 1,000,000。三组分值为 8、17、75，按组内最差结果计分。最后一组的最大花费 q 不超过 110,000 时获得满分。超过该阈值时，按原赛题公式使用 q − 90,000 作为分母。",
                "Each invocation allows 1,000,000 query elements. Groups worth 8, 17 and 75 points use their lowest case score. The last group earns full credit up to a maximum cost q of 110,000. Above that threshold the original formula uses q − 90,000 as the denominator."
              )}
            </p>
          )}
        </div>
      )}
      {meta?.attachments?.length > 0 && (
        <p>
          {aiText("原题附件未下载或执行。", "Source files were left on the original site.")}{" "}
          {meta.attachments.join(", ")}
        </p>
      )}
      {mixed && (
        <table className="ui compact unstackable table">
          <thead>
            <tr>
              <th>{aiText("原时间限制", "Source time")}</th>
              <th>{aiText("原内存限制", "Source memory")}</th>
              <th>{aiText("测试点数", "Cases")}</th>
            </tr>
          </thead>
          <tbody>
            {meta.limits.map((row, i) => (
              <tr key={i}>
                <td>{row.timeMs} ms</td>
                <td>{row.memoryMiB} MiB</td>
                <td>{row.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {meta?.missing?.includes("samples") && (
        <p>{aiText("原题没有成对的样例。", "The source has no paired examples.")}</p>
      )}
      {meta?.missing?.includes("type") &&
        select(
          "type",
          aiText("确认题型", "Confirm type"),
          ["auto", "Traditional", "Interaction", "Communication"],
          "auto"
        )}
      {options.type === "Communication" &&
        select("mode", aiText("通信方式", "Communication mode"), ["run-twice", "grader"], "run-twice")}
      {urlReview && (
        <div className={style.judgeColumns}>
          {(["timeLimit", "memoryLimit"] as const).map(key => {
            const time = key === "timeLimit",
              max = time ? 60000 : 4096;
            return (
              <label key={key}>
                {time
                  ? aiText("本地时间限制（毫秒）", "Local time (ms)")
                  : aiText("本地内存限制（MiB）", "Local memory (MiB)")}
                <input
                  type="number"
                  name={`judge-${key}`}
                  min="1"
                  max={max}
                  step="1"
                  defaultValue={options[key] ?? defaults[key]}
                  onBlur={e => {
                    const n = e.target.valueAsNumber;
                    if (!Number.isInteger(n) || n < 1 || n > max)
                      e.target.value = String(options[key] ?? defaults[key]);
                    else if (n !== (options[key] ?? defaults[key])) change({ [key]: n });
                  }}
                />
              </label>
            );
          })}
        </div>
      )}
      {meta?.missing
        ?.filter(id => id === "input" || id === "output")
        .map(id => (
          <label key={id}>
            {id === "input"
              ? aiText("补充输入格式", "Missing input format")
              : aiText("补充输出格式", "Missing output format")}
            <textarea
              rows={2}
              maxLength={10000}
              value={String(options[id] || "")}
              onChange={e => change({ [id]: e.target.value || undefined })}
            />
          </label>
        ))}
      {traditional ? (
        <>
          {select(
            "checker",
            aiText("答案检查方式", "Output checker"),
            ["auto", "exact", "tolerance", "constructive", "points", ...(saved?.checker ? ["existing"] : [])],
            "auto"
          )}
          {choices[judging.comparison] && judging.comparison !== "auto" && (
            <small>
              {aiText("根据题面建议使用", "The statement suggests")} {aiText(...choices[judging.comparison])}
            </small>
          )}
          {!saved?.groups?.length &&
            select("scoring", aiText("分组计分方式", "Group scoring"), ["source", "Sum", "GroupMin"], "source")}
          {judging.scoring === "GroupMin" && (
            <small>
              {aiText("原题要求组内所有测试点通过。", "The source requires every case in a group to pass.")}
            </small>
          )}
        </>
      ) : (
        <>
          {select(
            "samples",
            aiText("样例用途", "Examples"),
            hasDialogue ? ["transcript", "none", "fixture"] : ["transcript", "harness", "none", "fixture"],
            hasDialogue
              ? "transcript"
              : judging.samples === "harness"
                ? "harness"
                : judging.samples === "absent"
                  ? "none"
                  : "transcript"
          )}
          {options.samples === "fixture" && (
            <label>
              {hasDialogue
                ? aiText(
                    "请单独提供评测机输入。交互记录仅用于展示。",
                    "Enter separate simulator input. Dialogue is for display only."
                  )
                : aiText(
                    "评测机输入。留空表示使用所有成对样例的输入。",
                    "Simulator input. Leave empty to approve all paired sample inputs."
                  )}
              <textarea
                name="judge-fixture"
                rows={3}
                value={options.fixture || ""}
                maxLength={500000}
                onChange={e => change({ fixture: e.target.value || undefined })}
              />
            </label>
          )}
        </>
      )}
      {needsConfirmation && (
        <label>
          <input
            type="checkbox"
            name="judge-confirmed"
            checked={!!options.confirmed}
            onChange={e => change({ confirmed: e.target.checked })}
          />{" "}
          {aiText(
            "已核对接口、样例和本地限制，评测无需未导入的文件。",
            "I reviewed the interface, examples and local limits. Judging can proceed without external files."
          )}
        </label>
      )}
    </fieldset>
  );
}
