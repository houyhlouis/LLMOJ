import React, { useEffect, useRef, useState } from "react";
import { Button, Form, Header, Message, Progress } from "semantic-ui-react";
import formatFileSize from "@/utils/formatFileSize";
import { observer } from "mobx-react";
import { appState } from "@/appState";
import { defineRoute } from "@/AppRouter";
import { Link, useNavigationChecked } from "@/utils/hooks";
import { readBrowserFile } from "@/utils/readBrowserFile";
import { aiText, uploadAiAttachment } from "./api";
import AiAuthoringFields from "./AiAuthoringFields";
import AiAuthoringReview from "./AiAuthoringReview";
import AiJobs from "./AiJobs";
import { defaultStartOptions, labelledBy } from "./AiStartOptions";
import { authoringFields, AuthoringOptions, METADATA_STEPS, useAuthoring } from "./authoring";
import { judgeNames, urlExample, urlJudges } from "./urlImport";
import style from "./Ai.module.less";

interface ImportPhoto {
  name: string;
  size: number;
  data: string;
}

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

type FileKind = "statement" | "attachment" | "package";
const MAX_ZIP = 64 * 1024 * 1024;
const MAX_IMAGE = 10 * 1024 * 1024;

export const AiImportPage = observer(function AiImportPage() {
  const navigation = useNavigationChecked();
  const [mode, setMode] = useState<"text" | "url" | "package">("text");
  // Written or pasted, a link does nothing. The server reads it once when somebody asks for the preview.
  const [url, setUrl] = useState("");
  // The sources of the import, each shown and removable on its own. `text` is the statement or the notes; when it came
  // from a file, `textFile` remembers the file and what it held, so edited text is told apart from the file's text.
  const [text, setText] = useState(""),
    [textFile, setTextFile] = useState<{ name: string; original: string }>(null),
    [photo, setPhoto] = useState<ImportPhoto>(null);
  const [attachment, setAttachment] = useState<File>(null),
    [packageFile, setPackageFile] = useState<File>(null);
  // An archive is uploaded once, however often the work around it is changed
  const uploads = useRef(new Map<File, string>());
  const [upload, setUpload] = useState<{ percent: number; status: string }>(null),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [reading, setReading] = useState<Partial<Record<FileKind, boolean>>>({});
  const [options, setOptions] = useState<AuthoringOptions>({
    ...{ goal: "import", steps: METADATA_STEPS, tutorial: true, count: 20, data: defaultStartOptions },
    ...{ problemType: "auto", communicationMode: "auto" }
  });
  // A package and a problem's page say themselves what they are
  const fields = authoringFields(mode === "text" ? options : { ...options, problemType: "auto" });
  const authoring = useAuthoring(fields, {
    onStarted: id => navigation.navigate(`/ai/jobs/${id}`),
    onSendAgain: () => uploads.current.clear()
  });
  const mounted = useRef(false);
  // The newest sources, for the reads that finish after the person has changed something
  const latest = useRef({ text, textFile });
  latest.current = { text, textFile };
  const reads = useRef<Partial<Record<FileKind, AbortController>>>({});
  const checking = useRef<AbortController>(null);
  const goals = useRef<HTMLDivElement>(null);
  useEffect(() => {
    mounted.current = true;
    appState.enterNewPage(aiText("导入题目", "Import a problem"), "problem_set");
    const cancel = () => {
      checking.current?.abort();
      Object.values(reads.current).forEach(controller => controller?.abort());
    };
    window.addEventListener("pagehide", cancel);
    return () => {
      mounted.current = false;
      cancel();
      window.removeEventListener("pagehide", cancel);
    };
  }, []);
  // What was looked at isn't what would be imported any more, nor is what is still being read
  useEffect(() => {
    checking.current?.abort();
    authoring.discard();
  }, [mode, text, photo, attachment, packageFile, url]);
  const toText = useRef(false);
  useEffect(() => {
    if (toText.current) document.getElementById("ai-import-markdown")?.focus();
    toText.current = false;
  }, [mode]);
  // A judge that asked to wait gets no request before that
  const retryAt = mode === "url" ? (authoring.error?.retryAt ?? 0) : 0;
  const [, setNow] = useState(0);
  useEffect(() => {
    if (retryAt <= Date.now()) return undefined;
    const timer = setTimeout(() => setNow(Date.now()), retryAt - Date.now());
    return () => clearTimeout(timer);
  }, [retryAt]);

  const readFile = async (input: HTMLInputElement, kind: FileKind) => {
    const file = input.files?.[0];
    if (!file) return;
    reads.current[kind]?.abort();
    const controller = new AbortController();
    reads.current[kind] = controller;
    const isCurrent = () => mounted.current && !controller.signal.aborted && reads.current[kind] === controller;
    setReading(previous => ({ ...previous, [kind]: true }));
    setError("");
    try {
      if (kind !== "statement") {
        // The last usable archive stays until the replacement has been checked and read: a wrong choice, an
        // unreadable file or a cancelled chooser loses nothing.
        if (!/\.zip$/i.test(file.name) || file.size > MAX_ZIP) {
          setError(aiText("请选择不超过 64 MiB 的 ZIP 压缩包。", "Select a ZIP archive no larger than 64 MiB."));
          return;
        }
        // Keep the input mounted and unchanged until Firefox has read the File.
        // A memory-backed copy remains valid after clearing/replacing the input.
        const bytes = await readBrowserFile(file, "arrayBuffer", { signal: controller.signal });
        if (isCurrent())
          (kind === "package" ? setPackageFile : setAttachment)(
            new File([bytes], file.name, { type: file.type, lastModified: file.lastModified })
          );
        return;
      }
      if (file.size > MAX_IMAGE) {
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
        if (mounted.current) setReading(previous => ({ ...previous, [kind]: false }));
      }
    }
  };

  /** Uploads what isn't there yet and asks what the import would do. Nothing starts before that is confirmed. */
  const check = async () => {
    // A ref also prevents a second click before React renders the loading state.
    if (checking.current || Object.values(reads.current).some(Boolean)) return;
    const controller = new AbortController();
    checking.current = controller;
    const isCurrent = () => mounted.current && !controller.signal.aborted && checking.current === controller;
    setPending(true);
    setError("");
    try {
      if (mode === "url") {
        await authoring.preview({ problemUrl: url.trim() });
        return;
      }
      const file = mode === "package" ? packageFile : attachment;
      if (file && !uploads.current.has(file)) {
        const token = await uploadAiAttachment(
          file,
          value => {
            if (isCurrent()) setUpload({ percent: Math.round(value.progress * 100), status: value.status });
          },
          controller.signal
        );
        if (!isCurrent()) return;
        uploads.current.set(file, token);
      }
      if (!isCurrent()) return;
      setUpload(null);
      const archive = file ? { attachmentToken: uploads.current.get(file) } : {};
      await authoring.preview(
        mode === "package"
          ? archive
          : { ...(text.trim() ? { markdown: text } : {}), ...(photo ? { image: photo.data } : {}), ...archive }
      );
    } catch (e) {
      if (isCurrent()) setError(e.message);
    } finally {
      if (checking.current === controller) {
        checking.current = null;
        if (mounted.current) {
          setPending(false);
          setUpload(null);
        }
      }
    }
  };

  const locked = ["starting", "lost"].includes(authoring.phase);
  const busy = pending || locked;
  const judges = urlJudges();
  const waiting = retryAt > Date.now();
  const isReading = Object.values(reading).some(Boolean);
  const { goal, steps, count } = options;
  const provided = {
    text: !!text.trim() || !!photo,
    url: /^https:\/\/\S+$/i.test(url.trim()),
    package: !!packageFile
  }[mode];
  const usable =
    provided &&
    (goal !== "metadata" || steps.length > 0) &&
    (goal !== "complete" || (Number.isInteger(count) && count >= 5 && count <= 1000));
  const zipInput = (id: string, label: string, kind: FileKind) => (
    <Form.Input
      type="file"
      accept=".zip,application/zip"
      {...labelledBy(id, label)}
      disabled={busy || reading[kind]}
      onChange={event => void readFile(event.currentTarget, kind)}
    />
  );
  return (
    <>
      <Header as="h1">
        {aiText("导入题目", "Import a problem")}
        <Header.Subheader>
          {aiText("先创建私有草稿。你决定还要做什么。", "Start with a private draft. Choose any extra work.")}
        </Header.Subheader>
      </Header>
      <p>
        <Link href="/ai/configuration">{aiText("AI API 配置", "AI API Configuration")}</Link>
      </p>
      <Form className={style.importLayout} onSubmit={e => e.preventDefault()}>
        <div>
          <Header as="h2" size="small">
            {aiText("1. 题面", "1. Statement")}
          </Header>
          <fieldset className={style.choices} disabled={mode === "url" ? locked : busy}>
            <legend>{aiText("来源", "Source")}</legend>
            {(
              [
                ["text", aiText("文本或图片", "Text or image")],
                ...(judges.length ? [["url", aiText("题目链接", "Problem URL")] as const] : []),
                ["package", aiText("本站题目包", "Site problem package")]
              ] as const
            ).map(([value, name]) => (
              <label key={value}>
                <input type="radio" name="ai-source" checked={mode === value} onChange={() => setMode(value)} />
                {name}
              </label>
            ))}
          </fieldset>
          {error && <Message negative visible role="alert" content={error} />}
          {isReading && <p role="status">{aiText("正在读取…", "Reading…")}</p>}
          {mode === "url" ? (
            <>
              <Form.Input
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                maxLength={2048}
                {...labelledBy("ai-import-url", aiText("题目链接（https）", "Problem link (https)"))}
                aria-describedby="ai-import-url-help"
                placeholder={urlExample()}
                disabled={locked}
                value={url}
                onChange={(_e, { value }) => setUrl(value)}
                onKeyDown={(event: React.KeyboardEvent) => {
                  if (event.key === "Enter" && usable && !busy && !waiting && !authoring.view) void check();
                }}
              />
              <div id="ai-import-url-help" className={`${style.notes} ${style.urlHelp}`}>
                <p>
                  {aiText(`支持：${judgeNames()}。例如：`, `Supported: ${judgeNames()}. Example: `)}
                  <code>{urlExample()}</code>
                </p>
                <p>
                  {aiText(
                    "检查时，服务器会向该网站请求一次此页面。请确保你有权使用该题面。",
                    "Checking requests this page once from the judge. Make sure that you may reuse the statement."
                  )}
                </p>
              </div>
            </>
          ) : mode === "package" ? (
            <>
              {zipInput(
                "ai-import-package",
                aiText("题目包 ZIP（最多 64 MiB）", "Package ZIP (up to 64 MiB)"),
                "package"
              )}
              <p className={style.notes}>
                {aiText(
                  "只导入题面、样例和限制。完整迁移请使用题目包导入。",
                  "Imports the statement, samples and limits. Use package import for a full transfer."
                )}
              </p>
            </>
          ) : (
            <>
              <Form.Input
                type="file"
                {...labelledBy("ai-import-statement", aiText("题面文件", "Statement file"))}
                accept=".md,.markdown,.txt,image/png,image/jpeg,image/webp,image/gif"
                disabled={busy || reading.statement}
                onChange={event => void readFile(event.currentTarget, "statement")}
              />
              <Form.TextArea
                rows={photo ? 5 : 14}
                disabled={busy || reading.statement}
                {...labelledBy(
                  "ai-import-markdown",
                  photo ? aiText("补充说明（可选）", "Notes (optional)") : aiText("题面", "Statement")
                )}
                placeholder={
                  photo ? "" : aiText("粘贴题面，可使用 Markdown", "Paste a statement, optionally in Markdown")
                }
                value={text}
                onChange={(_e, { value }) => setText(String(value))}
              />
              <p className={style.notes}>
                {aiText(
                  "可在题面中注明 time limit: 2 s、memory limit: 256 MiB、fileio: a（表示 a.in / a.out）。",
                  "You can include time limit: 2 s, memory limit: 256 MiB, and fileio: a (meaning a.in / a.out) in the statement."
                )}
              </p>
              {zipInput(
                "ai-import-attachment",
                aiText("附件 ZIP（可选，最多 64 MiB）", "Attachment ZIP (optional, up to 64 MiB)"),
                "attachment"
              )}
              <p className={style.notes}>
                {aiText(
                  "可包含官方评测程序、接口头文件和大样例。原压缩包保持私有。只公开你勾选的文件。",
                  "May include official judging programs, interface headers and large samples. The original ZIP stays private. Only files you select are released."
                )}
              </p>
            </>
          )}
          {mode !== "url" && (
            <InputList
              text={mode === "text" ? text : ""}
              textFile={textFile}
              photo={mode === "text" ? photo : null}
              attachment={mode === "text" ? attachment : packageFile}
              disabled={busy || isReading}
              onRemoveText={() => {
                setText("");
                setTextFile(null);
              }}
              onRemovePhoto={() => setPhoto(null)}
              onRemoveAttachment={() => (mode === "text" ? setAttachment : setPackageFile)(null)}
            />
          )}

          <div ref={goals} tabIndex={-1} className={style.importGoals}>
            <Header as="h2" size="small">
              {aiText("2. 要做的事", "2. Work")}
            </Header>
            <AiAuthoringFields
              value={options}
              goals={["import", "metadata", "complete"]}
              sourceRequired={authoring.view?.searchPolicy === "required"}
              disabled={busy}
              onChange={setOptions}
            />
          </div>
          {mode === "text" && (
            <>
              <Form.Select
                {...labelledBy("ai-import-type", aiText("题目类型", "Problem type"))}
                disabled={busy}
                value={options.problemType}
                options={[
                  { value: "auto", text: aiText("自动识别", "Detect automatically") },
                  { value: "Traditional", text: aiText("传统题", "Traditional") },
                  { value: "Interaction", text: aiText("交互题", "Interactive") },
                  { value: "Communication", text: aiText("通信题", "Communication") }
                ]}
                onChange={(_event, { value }) =>
                  setOptions({ ...options, problemType: value as AuthoringOptions["problemType"] })
                }
              />
              {options.problemType === "Communication" && (
                <Form.Select
                  {...labelledBy("ai-import-communication", aiText("通信方式", "Communication mode"))}
                  disabled={busy}
                  value={options.communicationMode}
                  options={[
                    { value: "auto", text: aiText("自动识别", "Detect automatically") },
                    { value: "run-twice", text: aiText("独立运行两轮（run-twice）", "Two separate runs (run-twice)") },
                    {
                      value: "grader",
                      text: aiText("函数接口 grader（Alice/Bob，仅 C++）", "Function grader (Alice/Bob, C++ only)")
                    }
                  ]}
                  onChange={(_event, { value }) =>
                    setOptions({ ...options, communicationMode: value as AuthoringOptions["communicationMode"] })
                  }
                />
              )}
            </>
          )}
        </div>
        <div>
          <Header as="h2" size="small">
            {aiText("3. 检查并确认", "3. Review and confirm")}
          </Header>
          {upload && (
            <>
              <Progress
                active
                percent={upload.percent}
                progress={upload.status === "Uploading"}
                label={aiText("正在上传…", "Uploading…")}
              />
              <Button type="button" size="small" onClick={() => checking.current?.abort()}>
                {aiText("取消上传", "Cancel upload")}
              </Button>
            </>
          )}
          {pending && mode === "url" && !authoring.view && (
            <div className={style.urlReading}>
              <span role="status">{aiText("正在获取并检查题目…", "Retrieving and checking the problem…")}</span>
              <Button
                type="button"
                size="small"
                onClick={() => {
                  checking.current?.abort();
                  authoring.discard();
                }}
              >
                {aiText("取消", "Cancel")}
              </Button>
            </div>
          )}
          {!authoring.view && authoring.phase !== "lost" && (
            <>
              <Button
                type="button"
                primary
                fluid
                loading={pending && !upload}
                disabled={busy || isReading || !usable || waiting}
                onClick={() => void check()}
              >
                {mode === "url" && authoring.error?.code === "INVALID_IMPORT_MATERIAL"
                  ? aiText("重新获取", "Fetch again")
                  : aiText("检查并预览", "Check and preview")}
              </Button>
              <p className={style.notes}>
                {usable
                  ? aiText("这一步不调用模型，也不产生费用。", "This step calls no model and costs nothing.")
                  : provided
                    ? aiText("请先选择要做的事。", "Choose the work first.")
                    : mode === "url"
                      ? aiText(
                          "请先填写以 https:// 开头的题目链接。",
                          "Enter a problem link that starts with https:// first."
                        )
                      : aiText("请先提供题面。", "Provide a statement first.")}
              </p>
            </>
          )}
          <AiAuthoringReview
            goal={goal}
            authoring={authoring}
            held={isReading}
            onChangeScope={() => goals.current?.focus()}
            onManualEntry={() => {
              toText.current = true;
              setMode("text");
            }}
          />
        </div>
      </Form>
      <AiJobs refreshKey={0} heading={aiText("我的 AI 任务", "My AI jobs")} />
    </>
  );
});
export default defineRoute(async () => <AiImportPage />);
