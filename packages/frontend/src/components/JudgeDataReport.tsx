import React from "react";
import { Form, Icon, Label, List, Message, Table } from "semantic-ui-react";

import { aiText } from "@/pages/ai/api";
import { useLocalizer } from "@/utils/hooks";
import formatFileSize from "@/utils/formatFileSize";

/** What the judge would do with a problem's test data and judge settings (see `problem/validateJudgeData`). */
export interface JudgeDataReport {
  digest: string;
  baseRevision: string;
  files?: {
    added?: { filename: string; size: number }[];
    replaced?: { filename: string; oldSize: number; size: number }[];
    skipped?: { filename: string; reason: string }[];
    renamed?: { from: string; to: string }[];
    unused?: string[];
  };
  subtasks: {
    index: number;
    scoringType: string;
    points: number;
    testcasePointsTotal: number;
    testcaseCount?: number;
    testcases: { inputFile: string; outputFile: string; points: number; source: "explicit" | "auto" }[];
  }[];
  totalPoints: number;
  ambiguous: { input: string; candidates: string[] }[];
  references: { kind: string; filename: string; exists: boolean }[];
  problems: { severity: "error" | "warning"; code: string; args: (string | number)[] }[];
  truncated: boolean;
  counts?: { testcases: number };
}

// Codes of the report itself (the type validators' codes have their messages in the judge settings page)
const reportProblems: Record<string, [string, string]> = {
  NO_TESTCASES: ["没有任何测试点。", "There are no test cases."],
  PROBLEM_NOT_SUBMITTABLE: ["题目当前不可提交。", "The problem doesn't accept submissions."],
  EXPLICIT_TESTCASES_REQUIRED: [
    "自动配对仍有歧义：请先在评测设置中明确列出测试点，或改用不会混淆的文件名。",
    "Automatic pairing is still ambiguous: list the test cases explicitly in Judge settings first, or use filenames that can't be confused."
  ],
  ARCHIVE_METADATA: ["压缩包中的系统元数据文件已忽略：{0}", "System metadata files in the archive were ignored: {0}"]
};

const SHOWN = 20;

function ShortList<T>(props: { title: string; items: T[]; render: (item: T) => React.ReactNode }) {
  if (!props.items?.length) return null;
  return (
    <details>
      <summary>
        {props.title} ({props.items.length})
      </summary>
      <List bulleted>
        {props.items.slice(0, SHOWN).map((item, i) => (
          <List.Item key={i}>{props.render(item)}</List.Item>
        ))}
        {props.items.length > SHOWN && (
          <List.Item>{aiText(`另有 ${props.items.length - SHOWN} 项`, `${props.items.length - SHOWN} more`)}</List.Item>
        )}
      </List>
    </details>
  );
}

export function useJudgeDataProblemText() {
  const _ = useLocalizer("problem_judge_settings");
  return (code: string, args: (string | number)[] = []) => {
    if (reportProblems[code]) return aiText(...reportProblems[code]).replace("{0}", args.join(", "));
    const id = `problem_judge_settings.error.INVALID_JUDGE_INFO.${code}`;
    if ((_ as any).messages?.[id]) return _(id, [code, ...args.map(String)] as any);
    return args.length ? `${code}: ${args.join(", ")}` : code;
  };
}

/**
 * Shows a judge data report. With `choices`, each ambiguous input gets a choice of its output file (an apply needs
 * one for each); without, the ambiguous sets are listed as problems to fix in the files.
 */
export const JudgeDataReportView: React.FC<{
  report: JudgeDataReport;
  choices?: Record<string, string>;
  onChoose?: (input: string, output: string) => void;
}> = ({ report, choices, onChoose }) => {
  const problemText = useJudgeDataProblemText();
  const errors = report.problems.filter(p => p.severity === "error");
  const warnings = report.problems.filter(p => p.severity !== "error");
  const missing = report.references.filter(r => !r.exists);
  const testcaseCount =
    report.counts?.testcases ?? report.subtasks.reduce((sum, s) => sum + (s.testcaseCount ?? s.testcases.length), 0);
  const files = report.files || {};

  return (
    <div>
      {errors.length + missing.length === 0 && report.ambiguous.length === 0 ? (
        <Message positive size="small">
          <Icon name="check" />
          {aiText("没有发现会阻止评测的问题。", "No problem that would stop judging was found.")}
        </Message>
      ) : (
        <Message negative size="small">
          <Message.List>
            {errors.map((p, i) => (
              <Message.Item key={i}>{problemText(p.code, p.args)}</Message.Item>
            ))}
            {missing.map((r, i) => (
              <Message.Item key={`m${i}`}>
                {aiText(`缺少 ${r.kind} 文件：${r.filename}`, `Missing ${r.kind} file: ${r.filename}`)}
              </Message.Item>
            ))}
            {!onChoose && report.ambiguous.length > 0 && (
              <Message.Item>
                {aiText(
                  `${report.ambiguous.length} 个输入文件有多个可能的输出文件。`,
                  `${report.ambiguous.length} input files have more than one possible output file.`
                )}
              </Message.Item>
            )}
          </Message.List>
        </Message>
      )}
      {warnings.length > 0 && (
        <Message warning size="small">
          <Message.List>
            {warnings.map((p, i) => (
              <Message.Item key={i}>{problemText(p.code, p.args)}</Message.Item>
            ))}
          </Message.List>
        </Message>
      )}
      {report.ambiguous.length > 0 && (
        <>
          <p>
            <strong>{aiText("选择输出文件", "Choose the output files")}</strong>
          </p>
          <Form as="div">
            {report.ambiguous.map(set => (
              <Form.Group inline key={set.input}>
                <label>{set.input}</label>
                {set.candidates.map(candidate => (
                  <Form.Radio
                    key={candidate}
                    label={candidate}
                    disabled={!onChoose}
                    checked={choices?.[set.input] === candidate}
                    onChange={() => onChoose?.(set.input, candidate)}
                  />
                ))}
              </Form.Group>
            ))}
          </Form>
        </>
      )}
      <p>
        {aiText(
          `${report.subtasks.length} 个子任务，${testcaseCount} 个测试点，总分 ${report.totalPoints}。`,
          `${report.subtasks.length} subtasks, ${testcaseCount} test cases, ${report.totalPoints} points in total.`
        )}
      </p>
      {report.subtasks.length > 0 && (
        <Table compact="very" unstackable size="small">
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>{aiText("子任务", "Subtask")}</Table.HeaderCell>
              <Table.HeaderCell>{aiText("计分", "Scoring")}</Table.HeaderCell>
              <Table.HeaderCell>{aiText("分值", "Points")}</Table.HeaderCell>
              <Table.HeaderCell>{aiText("测试点", "Test cases")}</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {report.subtasks.map(subtask => (
              <Table.Row key={subtask.index}>
                <Table.Cell>#{subtask.index + 1}</Table.Cell>
                <Table.Cell>{subtask.scoringType}</Table.Cell>
                <Table.Cell>{subtask.points}</Table.Cell>
                <Table.Cell>
                  <ShortList
                    title={String(subtask.testcaseCount ?? subtask.testcases.length)}
                    items={subtask.testcases}
                    render={t => (
                      <>
                        {t.inputFile || "-"} → {t.outputFile || "-"}
                        {t.source === "auto" && (
                          <Label size="mini" basic>
                            {aiText("自动", "auto")}
                          </Label>
                        )}
                      </>
                    )}
                  />
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      )}
      <ShortList
        title={aiText("新增文件", "Added files")}
        items={files.added}
        render={f => `${f.filename} (${formatFileSize(f.size, 1)})`}
      />
      <ShortList
        title={aiText("替换文件", "Replaced files")}
        items={files.replaced}
        render={f => `${f.filename} (${formatFileSize(f.oldSize, 1)} → ${formatFileSize(f.size, 1)})`}
      />
      <ShortList
        title={aiText("跳过的文件", "Skipped files")}
        items={files.skipped}
        render={f => `${f.filename}: ${f.reason}`}
      />
      <ShortList
        title={aiText("重命名的文件", "Renamed files")}
        items={files.renamed}
        render={f => `${f.from} → ${f.to}`}
      />
      <ShortList title={aiText("未使用的文件", "Unused files")} items={files.unused} render={f => f} />
      {report.truncated && (
        <p>
          <em>
            {aiText(
              "列表较长，只显示了前 500 行；数量是准确的。",
              "Long lists show their first 500 rows; the counts are exact."
            )}
          </em>
        </p>
      )}
    </div>
  );
};
