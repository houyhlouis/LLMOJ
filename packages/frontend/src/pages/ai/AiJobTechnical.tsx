import React from "react";
import { Header, Table } from "semantic-ui-react";

import formatDateTime from "@/utils/formatDateTime";
import formatFileSize from "@/utils/formatFileSize";
import { aiText, AiJobDetail } from "./api";
import style from "./Ai.module.less";

/** Limits, compilers, where it ran and which requests failed: for finding out why something went wrong */
export default function AiJobTechnical({ detail }: { detail: AiJobDetail }) {
  const t = detail.technical;
  const roles = t.profiles?.roles ? Object.entries(t.profiles.roles as Record<string, any>) : [];
  return (
    <>
      <dl className={style.facts}>
        {t.problemType && (
          <>
            <dt>{aiText("题目类型", "Problem type")}</dt>
            <dd>
              {t.problemType}
              {t.protocolMode && ` · ${t.protocolMode}`}
            </dd>
          </>
        )}
        {t.executionMode && (
          <>
            <dt>{aiText("运行位置", "Runs on")}</dt>
            <dd>{t.executionMode === "local" ? aiText("本机", "this server") : aiText("评测机", "judges")}</dd>
          </>
        )}
        {t.limits && (
          <>
            <dt>{aiText("限制", "Limits")}</dt>
            <dd>
              {t.limits.timeLimitMs ?? "—"} ms · {t.limits.memoryLimitMiB ?? "—"} MiB
            </dd>
          </>
        )}
        {t.allocationMode && (
          <>
            <dt>{aiText("测试点分配", "Case allocation")}</dt>
            <dd>
              {t.allocationMode === "coverage"
                ? aiText("按覆盖需要", "by coverage")
                : aiText("按分值比例（旧方式）", "by score ratio (older jobs)")}
            </dd>
          </>
        )}
        {t.sourceRevision?.digest && (
          <>
            <dt>{aiText("程序版本", "Program revision")}</dt>
            <dd>
              <code>{String(t.sourceRevision.digest).slice(0, 16)}</code>
              {Array.isArray(t.sourceRevision.repairs)
                ? aiText(`，${t.sourceRevision.repairs.length} 次修复`, `, ${t.sourceRevision.repairs.length} repairs`)
                : typeof t.sourceRevision.repairs === "number" &&
                  aiText(`，${t.sourceRevision.repairs} 次修复`, `, ${t.sourceRevision.repairs} repairs`)}
            </dd>
          </>
        )}
        {t.execution?.runtime && (
          <>
            <dt>{aiText("执行环境", "Executed by")}</dt>
            <dd>
              {t.execution.origin === "local" ? aiText("本机", "this server") : aiText("评测机", "a judge")} ·{" "}
              {t.execution.runtime.arch}
              {t.execution.qualityPolicy != null &&
                aiText(` · 质量规则 v${t.execution.qualityPolicy}`, ` · quality policy v${t.execution.qualityPolicy}`)}
            </dd>
          </>
        )}
        {t.finalCorpus?.length > 0 && (
          <>
            <dt>{aiText("最终数据", "Final data")}</dt>
            <dd>
              {aiText(
                `${t.finalCorpus.length} 个测试点，共 ${formatFileSize(
                  t.finalCorpus.reduce((s, c) => s + c.input.size, 0),
                  1
                )} 输入`,
                `${t.finalCorpus.length} cases, ${formatFileSize(
                  t.finalCorpus.reduce((s, c) => s + c.input.size, 0),
                  1
                )} of input`
              )}
            </dd>
          </>
        )}
        {detail.ioProfile && (
          <>
            <dt>{aiText("保存数据", "Saving data")}</dt>
            <dd>
              {aiText(
                `校验 ${detail.ioProfile.verificationMs} ms，发布 ${detail.ioProfile.publicationMs} ms，${detail.ioProfile.files} 个文件，${formatFileSize(detail.ioProfile.bytes, 1)}`,
                `verified in ${detail.ioProfile.verificationMs} ms, published in ${detail.ioProfile.publicationMs} ms, ${detail.ioProfile.files} files, ${formatFileSize(detail.ioProfile.bytes, 1)}`
              )}
              {!detail.ioProfile.complete && aiText("（不完整）", " (incomplete)")}
            </dd>
          </>
        )}
      </dl>
      {roles.length > 0 && (
        <div className={style.tableScroll}>
          <Table compact="very" unstackable size="small">
            <Table.Header>
              <Table.Row>
                <Table.HeaderCell>{aiText("程序", "Program")}</Table.HeaderCell>
                <Table.HeaderCell>{aiText("编译", "Compiler")}</Table.HeaderCell>
                <Table.HeaderCell>{aiText("时间", "Time")}</Table.HeaderCell>
                <Table.HeaderCell>{aiText("内存", "Memory")}</Table.HeaderCell>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {roles.map(([role, profile]) => (
                <Table.Row key={role}>
                  <Table.Cell>{role}</Table.Cell>
                  <Table.Cell>
                    {profile.compileAndRunOptions
                      ? `${profile.compileAndRunOptions.compiler} ${profile.compileAndRunOptions.std} -O${profile.compileAndRunOptions.O}`
                      : "—"}
                  </Table.Cell>
                  <Table.Cell>{profile.timeLimitMs} ms</Table.Cell>
                  <Table.Cell>{profile.memoryLimitMiB} MiB</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </div>
      )}
      {detail.requestFailures.length > 0 && (
        <>
          <Header as="h4">{aiText("失败的服务请求", "Failed provider requests")}</Header>
          <ul className={style.runList}>
            {detail.requestFailures.map(failure => (
              <li key={failure.id}>
                {failure.target === "search" ? aiText("搜索", "Search") : aiText("模型", "Model")} · {failure.host}
                {failure.model && ` · ${failure.model}`}
                {failure.diagnostics?.httpStatus && ` · HTTP ${failure.diagnostics.httpStatus}`}
                {failure.diagnostics?.providerCode && ` · ${failure.diagnostics.providerCode}`}
                {failure.errorCode && ` · ${failure.errorCode}`}
                {failure.diagnostics?.requestId && (
                  <span className={style.notes}>
                    {aiText(" · 请求 ID ", " · request ID ")}
                    <code>{failure.diagnostics.requestId}</code>
                  </span>
                )}
                <span className={style.notes}> · {formatDateTime(failure.createdAt)[1]}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {detail.usage.limitations.length > 0 && (
        <ul className={style.runList}>
          {detail.usage.limitations.map(limitation => (
            <li key={limitation} className={style.notes}>
              {limitation}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
