import React, { useEffect, useRef, useState } from "react";
import { Button, Form, Header, Message, Progress } from "semantic-ui-react";
import formatFileSize from "@/utils/formatFileSize";
import { observer } from "mobx-react";
import { appState } from "@/appState";
import { defineRoute } from "@/AppRouter";
import { Link } from "@/utils/hooks";
import { readBrowserFile } from "@/utils/readBrowserFile";
import CapacityHint from "@/components/CapacityHint";
import { aiCall, aiText, uploadAiAttachment, startAiJob } from "./api";
import AiJobs from "./AiJobs";
import { AiAttachmentSelection, AiImportPreflight, AiImportPreflightResult } from "./AiImportPreflight";
import AiStartOptions, { defaultStartOptions, labelledBy, startOptionFields } from "./AiStartOptions";
import style from "./Ai.module.less";

interface ImportPhoto {
  name: string;
  size: number;
  data: string;
}

// Errors after which the archive has to be uploaded once more, or reviewed once more
const UPLOAD_AGAIN = ["INVALID_ATTACHMENT_TOKEN", "ATTACHMENT_SIZE_LIMIT", "ATTACHMENT_SIZE_MISMATCH"];
const REVIEW_AGAIN = ["ATTACHMENT_REVIEW_CHANGED", "INVALID_ATTACHMENT_SELECTION"];

/**
 * Exactly what the import will be given, each with a way to take it back, before anything is paid for. Text from a file
 * says so (and whether it was changed since), so a forgotten file can't quietly shape the job.
 */
function InputList(props: {
  text: string;
  textFile: { name: string; original: string };
  photo: ImportPhoto;
  attachment: File;
  disabled: boolean;
  onRemoveText: () => void;
  onRemovePhoto: () => void;
  onRemoveAttachment: () => void;
}) {
  const rows: { key: string; name: string; detail: React.ReactNode; onRemove: () => void }[] = [];
  if (props.photo)
    rows.push({
      key: "photo",
      name: aiText("题面图片", "Statement photo"),
      detail: (
        <>
          {props.photo.name} ({formatFileSize(props.photo.size, 1)})
          <img
            className={style.inputPreview}
            src={props.photo.data}
            alt={aiText("所选题面图片的预览", "Preview of the chosen statement photo")}
          />
        </>
      ),
      onRemove: props.onRemovePhoto
    });
  if (props.text.trim())
    rows.push({
      key: "text",
      name: !props.textFile
        ? props.photo
          ? aiText("你的文字说明", "Your typed notes")
          : aiText("你填写的题面", "Your typed statement")
        : props.text === props.textFile.original
          ? aiText("题面文件", "Statement file")
          : aiText("题面文件（已修改）", "Statement file (edited)"),
      detail: (
        <>
          {props.textFile ? `${props.textFile.name}, ` : ""}
          {aiText(`${props.text.length} 个字符`, `${props.text.length} characters`)}
        </>
      ),
      onRemove: props.onRemoveText
    });
  if (props.attachment)
    rows.push({
      key: "attachment",
      name: aiText("附加文件", "Attachment"),
      detail: `${props.attachment.name} (${formatFileSize(props.attachment.size, 1)})`,
      onRemove: props.onRemoveAttachment
    });
  return (
    <section className={style.inputList} aria-label={aiText("此任务将使用的内容", "What this job will use")}>
      <Header as="h4">{aiText("此任务将使用", "This job will use")}</Header>
      {rows.length ? (
        <ul>
          {rows.map(row => (
            <li key={row.key}>
              <strong>{row.name}</strong>: {row.detail}{" "}
              <Button
                size="mini"
                basic
                type="button"
                disabled={props.disabled}
                aria-label={`${aiText("移除", "Remove")}: ${row.name}`}
                onClick={row.onRemove}
              >
                {aiText("移除", "Remove")}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className={style.notes}>
          {aiText("尚未选择题面或填写题面文字。", "No statement yet: choose a file or type one.")}
        </p>
      )}
    </section>
  );
}

export const AiImportPage = observer(function AiImportPage() {
  // The sources of the import, each shown and removable on its own. `text` is the statement or the notes; when it came
  // from a file, `textFile` remembers the file and what it held, so edited text is told apart from the file's text.
  const [text, setText] = useState(""),
    [textFile, setTextFile] = useState<{ name: string; original: string }>(null),
    [photo, setPhoto] = useState<{ name: string; size: number; data: string }>(null);
  const [attachment, setAttachment] = useState<File>(null),
    [attachmentToken, setAttachmentToken] = useState<string>(null),
    [uploadProgress, setUploadProgress] = useState<number>(null),
    [uploadPhase, setUploadPhase] = useState("");
  const [problemType, setProblemType] = useState<"auto" | "Traditional" | "Interaction" | "Communication">("auto");
  const [communicationMode, setCommunicationMode] = useState<"auto" | "run-twice" | "grader">("auto");
  const [count, setCount] = useState(20),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [refreshKey, setRefreshKey] = useState(0);
  const [readingStatement, setReadingStatement] = useState(false),
    [readingAttachment, setReadingAttachment] = useState(false);
  const mounted = useRef(false);
  // The newest sources, for the reads that finish after the person has changed something
  const latest = useRef({ text, textFile });
  latest.current = { text, textFile };
  const reads = useRef<{ statement?: AbortController; attachment?: AbortController }>({});
  const activeImport = useRef<AbortController>(null);
  useEffect(() => {
    mounted.current = true;
    appState.enterNewPage(aiText("一键导入题目", "Import problem with AI"), "problem_set");
    const cancel = () => {
      activeImport.current?.abort();
      reads.current.statement?.abort();
      reads.current.attachment?.abort();
    };
    window.addEventListener("pagehide", cancel);
    return () => {
      mounted.current = false;
      cancel();
      window.removeEventListener("pagehide", cancel);
    };
  }, []);
  const readFile = async (input: HTMLInputElement, kind: "statement" | "attachment") => {
    const file = input.files?.[0];
    if (!file) return;
    reads.current[kind]?.abort();
    const controller = new AbortController();
    reads.current[kind] = controller;
    const isCurrent = () => mounted.current && !controller.signal.aborted && reads.current[kind] === controller;
    const setReading = kind === "statement" ? setReadingStatement : setReadingAttachment;
    setReading(true);
    setError("");
    try {
      if (kind === "attachment") {
        // The last usable attachment stays until the replacement has been checked and read: a wrong choice, an
        // unreadable file or a cancelled chooser loses nothing.
        if (!/\.zip$/i.test(file.name) || file.size > 64 * 1024 * 1024) {
          setError(aiText("请选择不超过 64 MiB 的 ZIP 压缩包。", "Select a ZIP archive no larger than 64 MiB."));
          return;
        }
        // Keep the input mounted and unchanged until Firefox has read the File.
        // A memory-backed copy remains valid after clearing/replacing the input.
        const bytes = await readBrowserFile(file, "arrayBuffer", { signal: controller.signal });
        if (isCurrent()) {
          setAttachment(new File([bytes], file.name, { type: file.type, lastModified: file.lastModified }));
          setAttachmentToken(null);
        }
        return;
      }
      if (file.size > 10 * 1024 * 1024) {
        setError(aiText("文件不能超过 10 MiB。", "File must not exceed 10 MiB."));
        return;
      }
      if (/\.(md|markdown|txt)$/i.test(file.name)) {
        const content = await readBrowserFile(file, "text", { signal: controller.signal });
        if (isCurrent()) {
          // A text file replaces the statement, including a photo; it's shown as a file of its own
          setText(content);
          setTextFile({ name: file.name, original: content });
          setPhoto(null);
        }
        return;
      }
      if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
        setError(
          aiText(
            "仅支持 Markdown 和 PNG/JPEG/WebP/GIF 图片。",
            "Only Markdown and PNG/JPEG/WebP/GIF images are supported."
          )
        );
        return;
      }
      const imageData = await readBrowserFile(file, "dataURL", { signal: controller.signal });
      if (isCurrent()) {
        setPhoto({ name: file.name, size: file.size, data: imageData });
        // Text taken from a file that the photo now replaces goes with it; text written here (or changed after the
        // file was read) stays, as notes
        const { text: currentText, textFile: currentFile } = latest.current;
        if (currentFile && currentText === currentFile.original) setText("");
        setTextFile(null);
      }
    } catch {
      if (isCurrent())
        setError(aiText("无法读取文件，请重新选择文件后重试。", "Unable to read the file. Select it again and retry."));
    } finally {
      if (reads.current[kind] === controller) {
        reads.current[kind] = undefined;
        // Do not invalidate the original File while a read is in progress.
        input.value = "";
        if (mounted.current) setReading(false);
      }
    }
  };
  const [startOptions, setStartOptions] = useState(defaultStartOptions);
  // What the import would do: shown before anything starts (and before anything is paid for)
  const [preflight, setPreflight] = useState<{
      fields: Record<string, unknown>;
      plan: AiImportPreflightResult;
      /** How often the archive had to be shown again */
      again: number;
    }>(null),
    [checking, setChecking] = useState(false);
  const check = async (fields: Record<string, unknown>, signal: AbortSignal) => {
    setChecking(!!fields.attachmentToken);
    try {
      // The server reads all of the archive for it
      return await aiCall<AiImportPreflightResult>("importPreflight", fields, {
        signal,
        timeout: fields.attachmentToken ? 120000 : 30000
      });
    } finally {
      if (mounted.current) setChecking(false);
    }
  };
  const start = async (confirmed?: { fields: Record<string, unknown>; selection?: AiAttachmentSelection }) => {
    // A ref also prevents a second click before React renders the loading state.
    if (activeImport.current || reads.current.statement || reads.current.attachment) return;
    const controller = new AbortController();
    activeImport.current = controller;
    const isCurrent = () => mounted.current && !controller.signal.aborted && activeImport.current === controller;
    setPending(true);
    setError("");
    try {
      let token = attachmentToken;
      if (!confirmed && attachment && !token) {
        token = await uploadAiAttachment(
          attachment,
          value => {
            if (isCurrent()) {
              setUploadProgress(Math.round(value.progress * 100));
              setUploadPhase(value.status);
            }
          },
          controller.signal
        );
        if (!isCurrent()) return;
        setAttachmentToken(token);
      }
      if (!isCurrent()) return;
      setUploadProgress(null);
      if (!confirmed) {
        const fields = {
          action: "import",
          markdown: text,
          image: photo?.data,
          count,
          ...(problemType !== "auto" ? { problemType } : {}),
          ...(problemType === "Communication" && communicationMode !== "auto" ? { communicationMode } : {}),
          ...(token ? { attachmentToken: token } : {}),
          ...startOptionFields(startOptions)
        };
        const plan = await check(fields, controller.signal);
        if (isCurrent()) setPreflight({ fields, plan, again: 0 });
        return;
      }
      const { fields, selection } = confirmed;
      try {
        await startAiJob(selection ? { ...fields, attachmentSelection: selection } : fields, {
          signal: controller.signal,
          timeout: 30000
        });
      } catch (error) {
        if (!REVIEW_AGAIN.includes(error.code) || !isCurrent()) throw error;
        // Nothing was started. The files are shown as they are now, and none of them is selected.
        const plan = await check(fields, controller.signal);
        if (isCurrent()) setPreflight(({ again }) => ({ fields, plan, again: again + 1 }));
        return;
      }
      if (!isCurrent()) return;
      setPreflight(null);
      setRefreshKey(value => value + 1);
      setText("");
      setTextFile(null);
      setPhoto(null);
      setAttachment(null);
      setAttachmentToken(null);
    } catch (error) {
      if (isCurrent()) {
        setError(error.message);
        if (UPLOAD_AGAIN.includes(error.code)) {
          setAttachmentToken(null);
          setPreflight(null);
        }
      }
    } finally {
      if (activeImport.current === controller) {
        activeImport.current = null;
        if (mounted.current) {
          setPending(false);
          setUploadProgress(null);
        }
      }
    }
  };
  return (
    <>
      <Header as="h1">{aiText("一键导入题目", "Import problem with AI")}</Header>
      <p className={style.description}>
        {aiText(
          "上传题面图片或 Markdown，创建私人传统题、交互题或通信题，随后检索原题、翻译、生成标签、难度、题解和测试数据。图片识别需要支持图像输入的模型。",
          "Upload an image or Markdown to create a private traditional, interactive or communication problem, then find its source, translate, tag, rate, write a tutorial and generate test data. Images require a vision-capable model."
        )}
      </p>
      <p>
        <Link href="/ai/configuration">{aiText("AI API 配置", "AI API Configuration")}</Link>
      </p>
      {error && !preflight && <Message negative>{error}</Message>}
      {preflight && (
        <AiImportPreflight
          key={preflight.again}
          plan={preflight.plan}
          pending={pending}
          changed={preflight.again > 0}
          error={error}
          onConfirm={selection => start({ fields: preflight.fields, selection })}
          onCancel={() => {
            setPreflight(null);
            setError("");
          }}
        />
      )}
      {(readingStatement || readingAttachment) && <Message info>{aiText("正在读取文件…", "Reading file…")}</Message>}
      {pending && checking && <Message info>{aiText("正在检查压缩包…", "Checking the archive…")}</Message>}
      {pending && uploadProgress != null && (
        <Button type="button" onClick={() => activeImport.current?.abort()}>
          {aiText("取消上传", "Cancel upload")}
        </Button>
      )}
      {pending && uploadProgress != null && (
        <Progress
          active
          percent={uploadProgress}
          progress={uploadPhase === "Uploading"}
          label={
            uploadPhase === "Uploading"
              ? aiText("上传附加文件", "Uploading attachments")
              : aiText("准备导入", "Preparing import")
          }
        />
      )}
      <Form onSubmit={e => e.preventDefault()} loading={pending}>
        <Form.Select
          {...labelledBy("ai-import-type", aiText("题型", "Problem type"))}
          value={problemType}
          options={[
            { value: "auto", text: aiText("自动识别", "Detect automatically") },
            { value: "Traditional", text: aiText("传统题", "Traditional") },
            { value: "Interaction", text: aiText("交互题", "Interactive") },
            { value: "Communication", text: aiText("通信题", "Communication") }
          ]}
          onChange={(_event, { value }) => setProblemType(value as typeof problemType)}
        />
        {problemType === "Communication" && (
          <Form.Select
            {...labelledBy("ai-import-communication", aiText("通信方式", "Communication mode"))}
            value={communicationMode}
            options={[
              { value: "auto", text: aiText("自动识别", "Detect automatically") },
              { value: "run-twice", text: aiText("独立运行两轮（run-twice）", "Two separate runs (run-twice)") },
              {
                value: "grader",
                text: aiText("函数接口 grader（Alice/Bob，仅 C++）", "Function grader (Alice/Bob, C++ only)")
              }
            ]}
            onChange={(_event, { value }) => setCommunicationMode(value as typeof communicationMode)}
          />
        )}
        <p className={style.notes}>
          {aiText(
            "SPJ 是传统题的判题规则，会按题面和附件配置。交互题需要明确问答协议；通信题需要明确两轮协议或函数接口。请在附件中提供官方 checker、interactor、manager、grader 和头文件（如有）。",
            "SPJ is a checker for traditional problems and is configured from the statement and attachments. Interactive tasks need a query protocol; communication tasks need a two-run protocol or function interface. Attach official checker, interactor, manager, grader and header files when available."
          )}
        </p>
        <Form.Input
          type="file"
          {...labelledBy("ai-import-statement", aiText("题面文件", "Statement file"))}
          accept=".md,.markdown,.txt,image/png,image/jpeg,image/webp,image/gif"
          disabled={pending || readingStatement}
          onChange={event => void readFile(event.currentTarget, "statement")}
        />
        <Form.TextArea
          rows={14}
          disabled={pending || readingStatement}
          {...labelledBy("ai-import-markdown", aiText("Markdown 题面", "Markdown statement"))}
          value={text}
          onChange={(_e, { value }) => setText(String(value))}
        />
        <p className={style.notes}>
          {aiText(
            "可在题面中注明 time limit: 2 s、memory limit: 256 MiB、fileio: a（表示 a.in / a.out）。",
            "You can include time limit: 2 s, memory limit: 256 MiB, and fileio: a (meaning a.in / a.out) in the statement."
          )}
        </p>
        <Form.Input
          type="file"
          accept=".zip,application/zip"
          {...labelledBy(
            "ai-import-attachment",
            aiText("附加文件 ZIP（可选，最多 64 MiB）", "Attachment ZIP (optional, up to 64 MiB)")
          )}
          disabled={pending || readingAttachment}
          onChange={event => void readFile(event.currentTarget, "attachment")}
        />
        <p className={style.notes}>
          {aiText(
            "可包含官方评测程序、接口头文件和大样例。适用的样例会用于标程校验和提交时的样例评测，题面页面不会直接展开大样例。压缩包中的内容默认保密，开始导入前你可以选择公开哪些文件。",
            "May include official judging programs, interface headers and large samples. Applicable samples validate the reference solution and are used in submission sample tests; large samples are not expanded in the statement. Everything in the ZIP stays private, except for the files that you choose to make public before the import starts."
          )}
        </p>
        <AiStartOptions value={startOptions} onChange={setStartOptions} disabled={pending} />
        <Form.Input
          className={style.importCount}
          type="number"
          min={5}
          max={1000}
          {...labelledBy("ai-import-count", aiText("测试数据组数（5–1000）", "Test cases (5–1000)"))}
          value={count}
          onChange={(_e, { value }) => setCount(Number(value))}
        />
        <InputList
          text={text}
          textFile={textFile}
          photo={photo}
          attachment={attachment}
          disabled={pending || readingStatement || readingAttachment}
          onRemoveText={() => {
            setText("");
            setTextFile(null);
          }}
          onRemovePhoto={() => setPhoto(null)}
          onRemoveAttachment={() => {
            setAttachment(null);
            setAttachmentToken(null);
          }}
        />
        <CapacityHint role="AiExecution" />
        <Button
          primary
          type="button"
          disabled={
            pending ||
            readingStatement ||
            readingAttachment ||
            (!text.trim() && !photo) ||
            !Number.isInteger(count) ||
            count < 5 ||
            count > 1000
          }
          onClick={() => start()}
        >
          {aiText("导入并一键执行", "Import and run all")}
        </Button>
      </Form>
      <AiJobs refreshKey={refreshKey} heading={aiText("我的 AI 任务", "My AI jobs")} />
    </>
  );
});
export default defineRoute(async () => <AiImportPage />);
