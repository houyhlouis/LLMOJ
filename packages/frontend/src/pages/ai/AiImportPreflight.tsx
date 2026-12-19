import React from "react";
import { Button, Label, List, Modal } from "semantic-ui-react";

import { aiText } from "./api";

/** What an import would do, computed before anything starts (`ai/importPreflight`); no model is called for it. */
export interface AiImportPreflightResult {
  phases: { action: string; purpose: string; model?: string; optional: boolean }[];
  sources: { kind: "photo" | "markdown" | "text"; attachment: boolean };
  searchPolicy: "off" | "optional" | "required";
  expectedCases: number;
  estimatedGenerations: { min: number; max: number };
}

const searchPolicies: Record<string, [string, string]> = {
  off: ["不联网检索。", "No web search."],
  optional: ["需要时会联网检索。", "It searches the web if needed."],
  required: ["会联网检索。", "It searches the web."]
};

const sourceKinds: Record<string, [string, string]> = {
  photo: ["题面图片", "a statement image"],
  markdown: ["Markdown 题面", "a Markdown statement"],
  text: ["文本题面", "a text statement"]
};

export const AiImportPreflight: React.FC<{
  plan: AiImportPreflightResult;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ plan, pending, onConfirm, onCancel }) => {
  const { min, max } = plan.estimatedGenerations;
  const source = sourceKinds[plan.sources.kind] ?? [plan.sources.kind, plan.sources.kind];
  return (
    <Modal open size="small" closeOnDimmerClick={false} onClose={() => !pending && onCancel()}>
      <Modal.Header>{aiText("确认导入", "Confirm the import")}</Modal.Header>
      <Modal.Content>
        <p>
          {plan.sources.attachment
            ? aiText(`来源：${source[0]}，附带测试数据附件。`, `Source: ${source[1]} with a test data attachment.`)
            : aiText(`来源：${source[0]}。`, `Source: ${source[1]}.`)}{" "}
          {aiText(`预计生成 ${plan.expectedCases} 个测试点。`, `About ${plan.expectedCases} test cases will be made.`)}{" "}
          {searchPolicies[plan.searchPolicy] && aiText(...searchPolicies[plan.searchPolicy])}
        </p>
        <p>
          <strong>
            {min === max
              ? aiText(`预计调用模型生成 ${min} 次。`, `Expected model generations: ${min}.`)
              : aiText(`预计调用模型生成 ${min}–${max} 次。`, `Expected model generations: ${min}–${max}.`)}
          </strong>
        </p>
        <List divided relaxed>
          {plan.phases.map((phase, i) => (
            <List.Item key={i}>
              <List.Content floated="right">
                {phase.model && <Label size="small">{phase.model}</Label>}
                {phase.optional && (
                  <Label size="small" basic>
                    {aiText("按需", "if needed")}
                  </Label>
                )}
              </List.Content>
              <List.Content>
                {phase.action}
                {phase.purpose && phase.purpose !== phase.action && ` · ${phase.purpose}`}
              </List.Content>
            </List.Item>
          ))}
        </List>
        <p>
          {aiText(
            "开始后才会调用模型并产生费用；实际次数可能因重试或检索结果而不同。",
            "Models are called, and costs arise, only after you start; the actual number can differ with retries and search results."
          )}
        </p>
      </Modal.Content>
      <Modal.Actions>
        <Button type="button" disabled={pending} onClick={onCancel}>
          {aiText("返回", "Back")}
        </Button>
        <Button type="button" primary loading={pending} disabled={pending} onClick={onConfirm}>
          {aiText("开始导入", "Start the import")}
        </Button>
      </Modal.Actions>
    </Modal>
  );
};
