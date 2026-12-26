import React, { useState } from "react";
import { Button, Label, List, Message, Modal } from "semantic-ui-react";

import { aiText, stepText } from "./api";
import { AiAttachmentReview, AiAttachmentReviewList, selectedFiles } from "./AiAttachmentReview";
import { AiEstimate, AiEstimateView } from "./AiEstimate";

/** What an import would do, computed before anything starts (`ai/importPreflight`); no model is called for it. */
export interface AiImportPreflightResult {
  phases: { action: string; purpose: string; model?: string; optional: boolean }[];
  sources: { kind: "photo" | "markdown" | "text"; attachment: boolean };
  searchPolicy: "off" | "optional" | "required";
  expectedCases: number;
  estimatedGenerations: AiEstimate;
  /** Absent without an archive, and on older servers */
  attachmentReview?: AiAttachmentReview;
}

/** The files the author makes public, bound to the archive they were shown */
export interface AiAttachmentSelection {
  digest: string;
  publicFileIds: string[];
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
  /** The archive wasn't the one shown before: nothing is selected any more */
  changed?: boolean;
  error?: string;
  onConfirm: (selection?: AiAttachmentSelection) => void;
  onCancel: () => void;
}> = ({ plan, pending, changed, error, onConfirm, onCancel }) => {
  const review = plan.attachmentReview;
  // Nothing is public until the author says so
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const confirm = () =>
    onConfirm(review && { digest: review.digest, publicFileIds: selectedFiles(review, selected).map(({ id }) => id) });
  const source = sourceKinds[plan.sources.kind] ?? [plan.sources.kind, plan.sources.kind];
  return (
    <Modal open size="small" closeOnDimmerClick={false} onClose={() => !pending && onCancel()}>
      <Modal.Header>{aiText("确认导入", "Confirm the import")}</Modal.Header>
      <Modal.Content scrolling>
        {error && <Message negative>{error}</Message>}
        {changed && (
          <Message warning>
            {aiText(
              "压缩包的内容或选择已变更。请重新检查并选择。",
              "The archive or the selection has changed. Review the files and select them again."
            )}
          </Message>
        )}
        <p>
          {plan.sources.attachment
            ? aiText(`来源：${source[0]}，附带压缩包。`, `Source: ${source[1]} with an archive.`)
            : aiText(`来源：${source[0]}。`, `Source: ${source[1]}.`)}{" "}
          {aiText(`预计生成 ${plan.expectedCases} 个测试点。`, `About ${plan.expectedCases} test cases will be made.`)}{" "}
          {searchPolicies[plan.searchPolicy] && aiText(...searchPolicies[plan.searchPolicy])}
        </p>
        {review && (
          <AiAttachmentReviewList review={review} selected={selected} disabled={pending} onSelect={setSelected} />
        )}
        <AiEstimateView estimate={plan.estimatedGenerations} />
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
              <List.Content>{stepText(phase.action)}</List.Content>
            </List.Item>
          ))}
        </List>
        <p>
          {aiText(
            "开始后才会调用模型并产生费用。你之后的重试会另外计算。",
            "Models are called, and costs arise, only after you start. Retries that you ask for later come on top."
          )}
        </p>
      </Modal.Content>
      <Modal.Actions>
        <Button type="button" disabled={pending} onClick={onCancel}>
          {aiText("返回", "Back")}
        </Button>
        <Button type="button" primary loading={pending} disabled={pending} onClick={confirm}>
          {aiText("开始导入", "Start the import")}
        </Button>
      </Modal.Actions>
    </Modal>
  );
};
