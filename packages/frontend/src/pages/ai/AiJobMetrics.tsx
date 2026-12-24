import React from "react";
import { Table } from "semantic-ui-react";

import { aiText } from "./api";
import style from "./Ai.module.less";

export interface AiJobMetricsData {
  roles: {
    role: string;
    purpose: string;
    model: string | null;
    generations: number;
    resumptions: number;
    searches: number;
    polls: number;
    retries: number;
    tokens: { input: number; cachedInput: number; output: number } | null;
    reportedTokens: { input: number | null; cachedInput: number | null; output: number | null };
  }[];
  phases: {
    queueWaitMs: number | null;
    providerMs: number | null;
    compilations: { fresh: number; reused: number };
    seedRuns: { fresh: number; reused: number };
    objectBytes: number | null;
    firstDraftMs: number | null;
    activationMs: number | null;
    unmeasuredRuns: number;
  };
  priceTableVersion: string | null;
}

const seconds = (ms: number | null) => (ms == null ? aiText("未知", "unknown") : `${(ms / 1000).toFixed(1)} s`);

/** Complete counts, else the components the provider did report ("?" for the rest). */
function tokenText({ tokens, reportedTokens }: AiJobMetricsData["roles"][number]) {
  if (tokens) return `${tokens.input} / ${tokens.cachedInput} / ${tokens.output}`;
  const parts = [reportedTokens?.input, reportedTokens?.cachedInput, reportedTokens?.output];
  if (parts.every(n => n == null)) return aiText("服务商未报告", "not reported");
  return parts.map(n => n ?? "?").join(" / ");
}

/** What a job used: model requests per role and the time and work of its phases. */
export const AiJobMetrics: React.FC<{ metrics: AiJobMetricsData }> = ({ metrics }) => {
  const { phases } = metrics;
  return (
    <details>
      <summary>{aiText("用量", "Usage")}</summary>
      <div className={style.tableScroll}>
        <Table compact="very" unstackable size="small">
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>{aiText("角色", "Role")}</Table.HeaderCell>
              <Table.HeaderCell>{aiText("模型", "Model")}</Table.HeaderCell>
              <Table.HeaderCell>{aiText("生成 / 续写 / 重试", "Generations / resumed / retried")}</Table.HeaderCell>
              <Table.HeaderCell>{aiText("检索 / 轮询", "Searches / polls")}</Table.HeaderCell>
              <Table.HeaderCell>
                {aiText("Token（输入 / 缓存 / 输出）", "Tokens (input / cached / output)")}
              </Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {metrics.roles.map(role => (
              <Table.Row key={`${role.role}:${role.purpose}:${role.model}`}>
                <Table.Cell>
                  {role.role}
                  {role.purpose && role.purpose !== role.role && ` · ${role.purpose}`}
                </Table.Cell>
                <Table.Cell>{role.model ?? "-"}</Table.Cell>
                <Table.Cell>
                  {role.generations} / {role.resumptions} / {role.retries}
                </Table.Cell>
                <Table.Cell>
                  {role.searches} / {role.polls}
                </Table.Cell>
                <Table.Cell>{tokenText(role)}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </div>
      <p>
        {aiText(
          `排队 ${seconds(phases.queueWaitMs)}，模型 ${seconds(phases.providerMs)}，首个可用草稿 ${seconds(phases.firstDraftMs)}，启用设置 ${seconds(phases.activationMs)}；编译 ${phases.compilations.fresh} 次（复用 ${phases.compilations.reused}），数据生成运行 ${phases.seedRuns.fresh} 次（复用 ${phases.seedRuns.reused}）。`,
          `Queued ${seconds(phases.queueWaitMs)}, model ${seconds(phases.providerMs)}, first usable draft ${seconds(phases.firstDraftMs)}, settings activation ${seconds(phases.activationMs)}; ${phases.compilations.fresh} compilations (${phases.compilations.reused} reused), ${phases.seedRuns.fresh} data generation runs (${phases.seedRuns.reused} reused).`
        )}
        {phases.unmeasuredRuns > 0 &&
          aiText(
            ` 另有 ${phases.unmeasuredRuns} 次运行来自旧版评测机，未计入。`,
            ` ${phases.unmeasuredRuns} runs on older judges aren't counted.`
          )}
      </p>
      <p>
        {aiText(
          "模型时间按每次请求累加，并行的角色会重叠。",
          "Model time adds up each request, so roles that ran in parallel overlap."
        )}
      </p>
    </details>
  );
};
