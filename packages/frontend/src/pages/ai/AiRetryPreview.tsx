import React, { useEffect, useState } from "react";
import { Button, List, Loader, Message, Modal } from "semantic-ui-react";

import { aiCall, aiText, stepText } from "./api";
import { AiEstimate, AiEstimateView } from "./AiEstimate";

interface RetryPreview {
  repeats: { step: string; reason: string }[];
  reuses: { step: string }[];
  requestMatch?: "identical" | "unknown" | "changed" | "correction";
  newGenerations: AiEstimate;
}

const reasons: Record<string, [string, string]> = {
  owner_requested: ["你选择了重做这一步", "you chose to redo it"],
  optional: ["可能需要", "it may be needed"],
  existing_author_source: ["作者已填写来源", "the author named the source"],
  missing_artifact: ["还没有可用的结果", "it has no accepted result yet"],
  unverified_dependencies: ["无法确认它依赖的程序未变", "its dependencies can't be confirmed unchanged"],
  verify_runtime: ["需要在评测机上重新检查编译", "the compile is rechecked on the judge"],
  validate_inputs: ["需要用当前样例和数据重新检查", "it's rechecked against the current samples and data"],
  revalidate_witnesses: [
    "需要用本次的程序重新检验反例",
    "its counterexamples are rechecked against this run's programs"
  ],
  finish_publication: ["完成未完成的发布", "the publication is finished"],
  plan_pending: ["数量取决于数据计划", "the data plan decides how many"],
  resume_provider: ["继续被中断的模型请求", "an interrupted model request resumes"],
  unfinished: ["尚未完成，可能需要调用模型", "it isn't finished and may call a model"]
};

/** Before a retry: which steps run again and why, which are reused, and how many new model generations it needs. */
export const AiRetryPreview: React.FC<{
  jobId: string;
  body: Record<string, unknown>;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ jobId, body, onConfirm, onCancel }) => {
  const [preview, setPreview] = useState<RetryPreview>(null),
    [error, setError] = useState("");
  useEffect(() => {
    aiCall<RetryPreview>("retryPreview", { id: jobId, ...body })
      .then(setPreview)
      .catch(e => setError(e.message));
  }, [jobId, JSON.stringify(body)]);
  return (
    <Modal open size="small" onClose={onCancel}>
      <Modal.Header>{aiText("重试", "Retry")}</Modal.Header>
      <Modal.Content>
        {error && <Message negative>{error}</Message>}
        {!preview && !error && <Loader active inline="centered" />}
        {preview && (
          <>
            {preview.requestMatch === "identical" && (
              <Message
                warning
                visible
                content={aiText(
                  "请求与上次被拒绝的请求相同，可能重复计费。",
                  "This repeats the rejected request and may incur another charge."
                )}
              />
            )}
            <AiEstimateView estimate={preview.newGenerations} />
            {preview.repeats.length > 0 && (
              <>
                <p>{aiText("将重新执行：", "These steps run again:")}</p>
                <List bulleted>
                  {preview.repeats.map((r, i) => (
                    <List.Item key={i}>
                      {stepText(r.step)}: {reasons[r.reason] ? aiText(...reasons[r.reason]) : r.reason}
                    </List.Item>
                  ))}
                </List>
              </>
            )}
            {preview.reuses.length > 0 && (
              <p>
                {aiText("将直接复用：", "Reused as they are: ")}
                {preview.reuses.map(r => stepText(r.step)).join(", ")}
              </p>
            )}
            <p>
              {aiText(
                "这是根据当前状态的估计；之后的修改或失败可能改变实际次数。",
                "This estimate reflects the current state; later edits or failures can change the actual number."
              )}
            </p>
          </>
        )}
      </Modal.Content>
      <Modal.Actions>
        <Button type="button" onClick={onCancel}>
          {aiText("返回", "Back")}
        </Button>
        <Button type="button" primary disabled={!preview} onClick={onConfirm}>
          {aiText("重试", "Retry")}
        </Button>
      </Modal.Actions>
    </Modal>
  );
};
