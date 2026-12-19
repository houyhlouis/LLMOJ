import React, { useRef, useState } from "react";
import { Button, List, Message, Modal, Progress } from "semantic-ui-react";

import { JudgeDataReportView } from "@/components/JudgeDataReport";
import { aiText } from "@/pages/ai/api";
import openUploadDialog from "@/utils/openUploadDialog";
import { ArchiveUploadSession, ProblemActionError, uploadTestDataArchive } from "../files/testDataArchive";
import {
  discardProblemPackage,
  importProblemPackage,
  inspectProblemPackage,
  ProblemPackagePlan
} from "./problemPackage";

const errors: Record<string, [string, string]> = {
  PACKAGE_VERSION_UNSUPPORTED: [
    "此题目包来自更新的版本，本站点无法导入。",
    "This package comes from a newer version that this site can't import."
  ],
  INVALID_PACKAGE: ["这不是有效的题目包。", "This isn't a valid problem package."],
  PLAN_EXPIRED: ["检查结果已过期，请重新选择题目包。", "The check has expired. Select the package again."],
  PLAN_MISMATCH: [
    "检查结果与此次导入不符，请重新选择题目包。",
    "The check doesn't match this import. Select the package again."
  ],
  UPLOAD_SESSION_EXPIRED: ["上传已过期，请重新选择题目包。", "The upload has expired. Select the package again."]
};

function errorText(e: unknown, localize: (key: string) => string) {
  if (e instanceof ProblemActionError) {
    if (e.response?.requestError) return e.response.requestError(localize);
    if (errors[e.code]) return aiText(...errors[e.code]);
    return e.code;
  }
  return aiText(
    "题目包上传失败，请重试；已上传的部分会保留。",
    "The package upload failed. Retry to continue where it stopped."
  );
}

/**
 * Imports a problem package (exported by this or another LLMOJ site) as a new private problem: upload, check, create.
 * Nothing is created before the check is confirmed.
 */
export const ImportPackageDialog: React.FC<{
  localize: (key: string) => string;
  onImported: (problemId: number) => void;
  trigger: (open: () => void) => React.ReactNode;
}> = ({ localize, onImported, trigger }) => {
  const [file, setFile] = useState<File>(null),
    [plan, setPlan] = useState<ProblemPackagePlan>(null),
    [pending, setPending] = useState(false),
    [progress, setProgress] = useState<number>(null),
    [error, setError] = useState("");
  const upload = useRef<{ file: File; session?: ArchiveUploadSession; sealed?: string }>(null);
  const abort = useRef<AbortController>(null);

  function choose() {
    openUploadDialog(files => {
      if (files.length !== 1 || !/\.zip$/i.test(files[0].name)) return;
      upload.current = { file: files[0] };
      setFile(files[0]);
      setPlan(null);
      setError("");
    }, ".zip,application/zip");
  }

  async function check() {
    if (!file || pending) return;
    const current = upload.current?.file === file ? upload.current : { file };
    upload.current = current;
    const controller = new AbortController();
    abort.current = controller;
    setPending(true);
    setError("");
    try {
      if (!current.sealed) {
        setProgress(0);
        current.sealed = await uploadTestDataArchive({
          purpose: "package",
          file,
          previous: current.session,
          signal: controller.signal,
          onSession: session => (current.session = session),
          onProgress: value => setProgress(Math.round(value * 100))
        });
      }
      setProgress(null);
      setPlan(await inspectProblemPackage(current.sealed));
    } catch (e) {
      if (e instanceof ProblemActionError && e.code === "UPLOAD_SESSION_EXPIRED") upload.current = { file };
      if (e?.name !== "AbortError") setError(errorText(e, localize));
    } finally {
      abort.current = null;
      setPending(false);
      setProgress(null);
    }
  }

  async function create() {
    if (!plan || pending) return;
    setPending(true);
    setError("");
    try {
      const problemId = await importProblemPackage(plan);
      upload.current = null;
      setPlan(null);
      setFile(null);
      onImported(problemId);
    } catch (e) {
      if (e instanceof ProblemActionError && ["PLAN_EXPIRED", "PLAN_MISMATCH"].includes(e.code)) setPlan(null);
      setError(errorText(e, localize));
    } finally {
      setPending(false);
    }
  }

  function close() {
    if (pending) {
      abort.current?.abort();
      return;
    }
    if (plan) discardProblemPackage(plan.id);
    upload.current = null;
    setPlan(null);
    setFile(null);
    setError("");
  }

  const info = plan?.report.package;
  return (
    <>
      {trigger(choose)}
      <Modal open={!!file} size={plan ? "large" : "small"} closeOnDimmerClick={false} onClose={close}>
        <Modal.Header>{aiText("导入题目包", "Import a problem package")}</Modal.Header>
        <Modal.Content scrolling={!!plan}>
          <p>{file?.name}</p>
          {info ? (
            <>
              <p>
                {aiText(
                  `将创建一道只有你能看到的新题目：${info.title}（${info.type}，${info.locales.join(" / ")}）。`,
                  `This creates a new problem that only you can see: ${info.title} (${info.type}, ${info.locales.join(" / ")}).`
                )}
              </p>
              {info.omissions.length > 0 && (
                <Message warning size="small">
                  <Message.Header>{aiText("题目包中未包含的内容", "Left out of the package")}</Message.Header>
                  <List bulleted>
                    {info.omissions.map(o => (
                      <List.Item key={o.path}>
                        {o.path}: {o.reason}
                      </List.Item>
                    ))}
                  </List>
                </Message>
              )}
              <JudgeDataReportView report={plan.report} />
            </>
          ) : (
            <>
              <p>
                {aiText(
                  "题目包会先上传并检查；确认之前不会创建题目。",
                  "The package is uploaded and checked first; nothing is created until you confirm."
                )}
              </p>
              {pending && (
                <Progress
                  active
                  percent={progress ?? 100}
                  progress={progress != null}
                  label={progress != null ? aiText("上传中", "Uploading") : aiText("正在检查", "Checking")}
                />
              )}
            </>
          )}
          {error && <Message negative>{error}</Message>}
        </Modal.Content>
        <Modal.Actions>
          <Button disabled={pending && progress == null} onClick={close}>
            {pending ? aiText("停止上传", "Stop upload") : aiText("取消", "Cancel")}
          </Button>
          {plan ? (
            <Button primary loading={pending} disabled={pending} onClick={create}>
              {aiText("创建题目", "Create the problem")}
            </Button>
          ) : (
            <Button primary loading={pending} disabled={pending} onClick={check}>
              {upload.current?.session || upload.current?.sealed
                ? aiText("继续并检查", "Continue and check")
                : aiText("上传并检查", "Upload and check")}
            </Button>
          )}
        </Modal.Actions>
      </Modal>
    </>
  );
};
