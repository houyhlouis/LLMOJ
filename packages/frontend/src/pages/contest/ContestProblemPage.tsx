import { isVisibleProblemSection } from "../problem/visibleSections";
import React, { useEffect, useRef, useState } from "react";
import { Button, Divider, Form, Header, List, Message, Progress } from "semantic-ui-react";
import { defineRoute } from "@/AppRouter";
import { appState } from "@/appState";
import { useNavigationChecked, Link, useLocalizer, useSubmissionReceipt, SubmissionReply } from "@/utils/hooks";
import MarkdownContent from "@/markdown/MarkdownContent";
import SampleView from "@/components/SampleView";
import SourceEditor from "@/components/SourceEditor";
import SubmissionReceiptStatus from "@/components/SubmissionReceiptStatus";
import copyToClipboard from "@/utils/copyToClipboard";
import { callApiWithFileUpload } from "@/utils/callApiWithFileUpload";
import {
  CodeLanguage,
  compileAndRunOptions,
  filterValidCompileAndRunOptions,
  getPreferredCompileAndRunOptions,
  normalizeContestLanguages
} from "@/interfaces/CodeLanguage";
import {
  DRAFT_RETENTION_DAYS,
  DraftOwner,
  DraftSaveResult,
  DraftWriter,
  createDraftWriter,
  currentDraftSession,
  latestDraftLanguage,
  loadDraft
} from "@/utils/contestDrafts";
import formatDateTime from "@/utils/formatDateTime";
import { callContest, contestRequest, submitContest, prepareContestUpload, tr } from "./api";
import ContestFrame from "./ContestFrame";
import { virtualRunActive } from "./VirtualRun";
import style from "./ContestPages.module.less";
import SelfEvalButton from "@/pages/self-eval/SelfEvalButton";
import { saveBlob } from "@/utils/downloadFile";

function initialOptions(value: string) {
  const [language, variant] = value.split(":");
  return {
    ...getPreferredCompileAndRunOptions(language as CodeLanguage),
    ...(variant ? { [language === "cpp" ? "std" : "version"]: variant } : {})
  };
}
function problemLanguages(data: any) {
  const languages = normalizeContestLanguages(data.contest.languages);
  return (data.type === "Communication" || data.type === "Interaction") && data.hasGrader
    ? languages.filter(language => language.split(":")[0] === CodeLanguage.Cpp)
    : languages;
}
/** The values of an option this contest allows: C++ standards and Python versions are chosen per contest. */
function allowedOptionValues(selectedLanguages: string[], language: string, name: string, values: string[]) {
  if (
    selectedLanguages.includes(language) ||
    !((language === "cpp" && name === "std") || (language === "python" && name === "version"))
  )
    return values;
  return values.filter(v => selectedLanguages.includes(`${language}:${v}`));
}
/** A draft's options, where they are still valid and allowed in this contest; the defaults otherwise. */
function draftOptions(selectedLanguages: string[], language: CodeLanguage, saved: Record<string, unknown>) {
  const defaults = initialOptions(selectedLanguages.find(l => l.split(":")[0] === language) || language);
  const valid = filterValidCompileAndRunOptions(language, saved);
  return Object.fromEntries(
    Object.entries(defaults).map(([name, value]) => {
      const option = compileAndRunOptions[language]?.find(o => o.name === name);
      const allowed = option ? allowedOptionValues(selectedLanguages, language, name, option.values) : [];
      return [name, name in saved && allowed.includes(valid[name] as string) ? valid[name] : value];
    })
  );
}
const archivedNotice = () =>
  tr(
    "此题已归档，无法提交新答案。已有记录仍可查看。",
    "This problem is archived. New submissions are closed. You can still view existing records."
  );
type DraftStatus = { savedAt: number; restored?: boolean } | "not-kept" | "ended" | null;

export function ContestProblemPage({ detail, initial }: { detail: any; initial: any }) {
  const navigation = useNavigationChecked(),
    _ = useLocalizer("code_language");
  const initialLanguages = problemLanguages(initial);
  // Code is kept as a draft in this browser, per account, contest, problem and language, while the browser's draft
  // session the page opened in lasts
  const [draftOwner] = useState<DraftOwner>(() =>
    appState.currentUser && initial.type !== "SubmitAnswer"
      ? {
          userId: appState.currentUser.id,
          contestId: initial.contest.id,
          problemId: initial.problem.id,
          session: currentDraftSession()
        }
      : null
  );
  // The page opens with the draft changed last, in a language the contest still allows
  const [start] = useState(() => {
    const languages = [...new Set(initialLanguages.map(l => l.split(":")[0]))];
    const draftLanguage = latestDraftLanguage(draftOwner, languages) as CodeLanguage;
    const draft = draftLanguage && loadDraft(draftOwner, draftLanguage);
    if (draft)
      return {
        language: draftLanguage,
        code: draft.code,
        options: draftOptions(initialLanguages, draftLanguage, draft.options),
        status: { savedAt: draft.savedAt, restored: true } as DraftStatus
      };
    return {
      language: (initialLanguages[0] || CodeLanguage.Cpp).split(":")[0] as CodeLanguage,
      code: "",
      options: initialOptions(initialLanguages[0] || CodeLanguage.Cpp),
      status: null as DraftStatus
    };
  });
  const [data, setData] = useState(initial),
    [code, setCode] = useState(start.code),
    [language, setLanguage] = useState<CodeLanguage>(start.language),
    [options, setOptions] = useState<Record<string, unknown>>(start.options),
    [draftStatus, setDraftStatus] = useState<DraftStatus>(start.status);
  const [error, setError] = useState(""),
    [pending, setPending] = useState(false),
    [file, setFile] = useState<File>(null),
    [attachment, setAttachment] = useState<File>(null),
    [progress, setProgress] = useState<number>(null);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const id = data.contest.id,
    problemId = data.problem.id;
  const selectedLanguages = problemLanguages(data);
  const allowedLanguages = [...new Set<string>(selectedLanguages.map(l => l.split(":")[0]))];

  // Typing saves the draft after a pause, hiding the tab or leaving the page at once, and signing out (here or in
  // another tab) drops what was still waiting
  const draftWriter = useRef<DraftWriter>(null);
  useEffect(() => {
    const writer = createDraftWriter(draftOwner, (result: DraftSaveResult) =>
      setDraftStatus(
        result === "saved" ? { savedAt: Date.now() } : result === "not-kept" || result === "ended" ? result : null
      )
    );
    draftWriter.current = writer;
    return () => {
      writer.close();
      if (draftWriter.current === writer) draftWriter.current = null;
    };
  }, []);

  function changeCode(value: string) {
    setCode(value);
    draftWriter.current?.keep(language, value, options);
  }
  function changeOptions(value: Record<string, unknown>) {
    setOptions(value);
    if (code) draftWriter.current?.keep(language, code, value);
  }
  // Each language has its own draft. Choosing a language without one keeps the code in the editor, and its draft moves
  // to that language.
  function changeLanguage(next: CodeLanguage) {
    if (next === language) return;
    draftWriter.current?.flush();
    const draft = loadDraft(draftOwner, next);
    setLanguage(next);
    if (draft) {
      setCode(draft.code);
      setOptions(draftOptions(selectedLanguages, next, draft.options));
      setDraftStatus({ savedAt: draft.savedAt, restored: true });
      return;
    }
    const nextOptions = initialOptions(selectedLanguages.find(l => l.split(":")[0] === next) || next);
    setOptions(nextOptions);
    if (draftOwner && code) draftWriter.current?.move(language, next, code, nextOptions);
  }
  function discardDraft() {
    if (!window.confirm(tr("删除这份草稿并清空编辑器？", "Delete this draft and empty the editor?"))) return;
    draftWriter.current?.discard(language);
    setCode("");
    setDraftStatus(status => (status === "ended" ? status : null));
  }

  useEffect(() => {
    if (allowedLanguages.length && !allowedLanguages.includes(language))
      changeLanguage(allowedLanguages[0] as CodeLanguage);
  }, [language, selectedLanguages.join(",")]);
  const allowedOptions = (name: string, values: string[]) =>
    allowedOptionValues(selectedLanguages, language, name, values);
  const refresh = async () =>
    setData(await callContest("problem", { id, problemId, data: { locale: appState.locale } }));
  // A submission whose reply got lost is looked up, instead of being sent a second time
  const receipt = useSubmissionReceipt({ contestId: id, problemId });
  async function sendSubmission(send: () => Promise<SubmissionReply>) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const result = await send();
      // The receipt's status says what happened
      if (!result || result.uploadCancelled) return;
      if (result.response?.error === "PROBLEM_ARCHIVED") throw new Error(archivedNotice());
      if (result.uploadError || result.requestError || result.response?.error || !result.response?.submissionId)
        throw new Error(
          tr(
            "提交失败，请检查代码语言或文件后重试。",
            "Submission failed. Check the language or answer file and retry."
          )
        );
      // The draft stays, to fix after a wrong answer
      draftWriter.current?.flush();
      await navigation.navigate(`/contest/${id}/submission/${result.response.submissionId}`);
    } catch (e) {
      setError(e.message);
    } finally {
      setPending(false);
      setProgress(null);
    }
  }
  const submit = (asNew = false) =>
    sendSubmission(async () => {
      const answer = data.type === "SubmitAnswer";
      const content = answer ? {} : { language, code, compileAndRunOptions: options };
      return await receipt.submit(
        answer ? file : JSON.stringify(content),
        (operation, final) =>
          answer
            ? callApiWithFileUpload<any, any>({
                api: request =>
                  final(() =>
                    submitContest({ id, problemId, data: { content, uploadInfo: request.uploadInfo, ...operation } })
                  ),
                prepareUploadApi: (_, blob) =>
                  prepareContestUpload({ id, problemId, data: { content, fileSize: blob.size } }),
                request: {},
                file,
                onProgress: p => setProgress(p.progress * 100)
              })
            : final(() => submitContest({ id, problemId, data: { content, ...operation } })),
        asNew
      );
    });
  async function upload() {
    if (!attachment) return;
    setPending(true);
    setError("");
    try {
      const result = await callApiWithFileUpload<any, any>({
        api: request =>
          contestRequest("attachment")({
            id,
            problemId,
            data: { filename: attachment.name, uploadInfo: request.uploadInfo }
          }),
        request: {},
        file: attachment,
        onProgress: p => setProgress(p.progress * 100)
      });
      if (result.requestError || result.response?.error || !result.response)
        throw new Error(tr("上传失败", "Upload failed"));
      setAttachment(null);
      if (attachmentInput.current) attachmentInput.current.value = "";
      await refresh();
    } catch (e) {
      setError(e.message);
    } finally {
      setPending(false);
      setProgress(null);
    }
  }
  const receiptStatus = (sendAsNew?: () => void) => (
    <SubmissionReceiptStatus
      receipt={receipt}
      submissionHref={submissionId => `/contest/${id}/submission/${submissionId}`}
      historyHref={`/contest/${id}/submissions`}
      onRepeat={() => sendSubmission(receipt.repeat)}
      onSendAsNew={sendAsNew}
    />
  );
  const [statementPending, setStatementPending] = useState(false);
  async function downloadStatement() {
    setStatementPending(true);
    try {
      const result = await callContest("statement", { id, problemId, data: { locale: data.locale } });
      saveBlob(new Blob([result.markdown], { type: "text/markdown;charset=utf-8" }), result.filename);
    } catch (e) {
      setError(e.message);
    } finally {
      setStatementPending(false);
    }
  }
  async function download(filename: string) {
    try {
      const r = await callContest("download", { id, problemId, data: { filename } });
      window.location.href = r.url;
    } catch (e) {
      setError(e.message);
    }
  }
  return (
    <ContestFrame detail={detail} tab="overview">
      <div className={style.sectionToolbar}>
        <Header as="h2">{data.title}</Header>
        <div className={style.headerRightControls}>
          <Button
            basic
            className="labeled icon"
            icon="download"
            loading={statementPending}
            disabled={statementPending}
            onClick={downloadStatement}
            content={tr("下载题面（Markdown）", "Download statement (Markdown)")}
          />
        </div>
      </div>
      <Form>
        <Form.Select
          label={tr("题面语言", "Statement language")}
          value={data.locale}
          options={data.locales.map((locale: string) => ({
            value: locale,
            text: locale === "zh_CN" ? "简体中文" : "English"
          }))}
          onChange={async (_, v) => {
            try {
              setData(await callContest("problem", { id, problemId, data: { locale: v.value } }));
            } catch (e) {
              setError(e.message);
            }
          }}
        />
      </Form>
      <p>
        {tr("时间限制", "Time limit")}: {data.limits.timeLimit} ms · {tr("内存限制", "Memory limit")}:{" "}
        {data.limits.memoryLimit} MiB
      </p>
      <p>
        {data.hasGrader
          ? tr("函数接口（C++ grader）", "Function interface (C++ grader)")
          : data.type === "Communication"
            ? tr("通信（两次独立运行）", "Communication (two separate runs)")
            : data.type === "Interaction"
              ? tr("交互（标准输入输出）", "Interaction (standard streams)")
              : data.problem.inputFilename
                ? `${tr("文件输入输出", "File I/O")}: ${data.problem.inputFilename} / ${data.problem.outputFilename}`
                : tr("标准输入输出", "Standard I/O")}
      </p>
      {data.content
        .filter((section: any) => isVisibleProblemSection(section, data.samples))
        .map((section: any, index: number) => (
          <React.Fragment key={index}>
            <Header as="h3">{section.sectionTitle}</Header>
            {section.type === "Sample" && data.samples?.[section.sampleId] && (
              <SampleView
                input={data.samples[section.sampleId].inputData}
                output={data.samples[section.sampleId].outputData}
              />
            )}
            <MarkdownContent content={section.text || ""} />
          </React.Fragment>
        ))}
      {!!data.problem.attachments.length && (
        <>
          <Header as="h3">{tr("附加文件", "Attachments")}</Header>
          <List>
            {data.problem.attachments.map((a: any) => (
              <List.Item key={a.uuid}>
                <Button basic size="small" onClick={() => download(a.filename)}>
                  {a.filename}
                </Button>
                {data.manager && !a.derived && (
                  <Button
                    basic
                    size="small"
                    onClick={async () => {
                      try {
                        await callContest("removeAttachment", { id, problemId, data: { filename: a.filename } });
                        await refresh();
                      } catch (e) {
                        setError(e.message);
                      }
                    }}
                  >
                    {tr("删除", "Delete")}
                  </Button>
                )}
              </List.Item>
            ))}
          </List>
        </>
      )}
      {data.manager && (
        <div className={style.preview}>
          <Header as="h3">{tr("上传比赛专用附件", "Upload contest attachment")}</Header>
          <input ref={attachmentInput} type="file" onChange={e => setAttachment(e.target.files?.[0] ?? null)} />
          <Button disabled={!attachment || pending} onClick={upload}>
            {tr("上传", "Upload")}
          </Button>
        </div>
      )}
      {progress != null && pending && <Progress percent={Math.round(progress)} progress />}
      {error && <Message negative>{error}</Message>}
      <Divider />
      <Header as="h2">{tr("提交", "Submit")}</Header>
      {data.type === "Traditional" &&
        data.contest.rule === "noi" &&
        data.contest.ruleOptions?.selfEvalEnabled === true &&
        !virtualRunActive(detail) && (
          <SelfEvalButton
            problemId={data.problem.problemId}
            contestId={id}
            initialContent={{ language, code, compileAndRunOptions: options }}
          />
        )}
      {data.type === "Interaction" && data.hasGrader && (
        <Message info>
          {tr(
            "请按题面和头文件用 C++ 实现指定函数。入口和回调函数由 grader 提供，请勿定义 main。",
            "Implement the requested C++ function using the signature and header in the statement. The grader supplies main and the callbacks."
          )}
        </Message>
      )}
      {data.type === "Communication" && data.hasGrader && (
        <Message info>
          {tr(
            "请提交同时实现双方通信函数的 C++ 代码，不要定义 main；入口由 grader 提供。函数签名和头文件以题面及附件为准。",
            "Submit C++ implementations of both communication functions without main; the grader provides the entry point. Follow the function signatures and headers in the statement and attachments."
          )}
        </Message>
      )}
      {!appState.currentUser ? (
        <Message>
          <Link href="/login">{tr("请先登录", "Please sign in")}</Link>
        </Message>
      ) : !data.submittable || !allowedLanguages.length ? (
        <>
          <Message>
            {data.isArchived ? archivedNotice() : tr("当前不能提交此题", "Submissions are currently unavailable")}
          </Message>
          {receiptStatus()}
          {draftOwner && code && (
            // A draft written before submissions closed can still be read and copied
            <Form>
              <Form.Field>
                <label htmlFor="contest-source-code">
                  {tr("你在此浏览器中的草稿", "Your draft in this browser")} ({_(`.${language}.name`)})
                </label>
                <div className={style.codeEditor}>
                  <SourceEditor
                    id="contest-source-code"
                    language={language}
                    value={code}
                    readOnly
                    label={tr("你的草稿", "Your draft")}
                  />
                </div>
              </Form.Field>
              <DraftNotice status={draftStatus} code={code} onDiscard={discardDraft} />
            </Form>
          )}
        </>
      ) : (
        <Form onSubmit={() => submit()} loading={pending}>
          {data.type === "SubmitAnswer" ? (
            <Form.Field required>
              <label>{tr("答案 ZIP 文件", "Answer ZIP file")}</label>
              <input type="file" accept=".zip" onChange={e => setFile(e.target.files?.[0] ?? null)} />
            </Form.Field>
          ) : (
            <>
              <Form.Select
                label={tr("语言", "Language")}
                value={language}
                options={allowedLanguages.map((l: string) => ({ value: l, text: _(`.${l}.name`) }))}
                onChange={(_, v) => changeLanguage(v.value as CodeLanguage)}
              />
              <Form.Group widths="equal">
                {compileAndRunOptions[language]?.map(option => (
                  <Form.Select
                    key={option.name}
                    label={_(`.${language}.options.${option.name}.name`)}
                    value={options[option.name] as string}
                    options={allowedOptions(option.name, option.values).map(value => ({
                      value,
                      text: _(`.${language}.options.${option.name}.values.${value}`)
                    }))}
                    onChange={(_, v) => changeOptions({ ...options, [option.name]: v.value })}
                  />
                ))}
              </Form.Group>
              <Form.Field required>
                <label htmlFor="contest-source-code">{tr("源代码", "Source code")}</label>
                <div className={style.codeEditor}>
                  <SourceEditor
                    id="contest-source-code"
                    language={language}
                    value={code}
                    onChange={changeCode}
                    label={tr("源代码", "Source code")}
                  />
                </div>
              </Form.Field>
              <DraftNotice status={draftStatus} code={code} onDiscard={discardDraft} />
            </>
          )}
          <Button primary type="submit" disabled={data.type === "SubmitAnswer" ? !file : !code}>
            {tr("提交", "Submit")}
          </Button>
          {receiptStatus(() => submit(true))}
        </Form>
      )}
    </ContestFrame>
  );
}
/** Copies the code of an editor whose text can't be kept, so it can be pasted elsewhere before the page goes */
function CopyCodeButton(props: { code: string }) {
  const [copied, setCopied] = useState<boolean>(null);
  return (
    <Button
      type="button"
      basic
      compact
      size="mini"
      disabled={!props.code}
      onClick={async () => setCopied(await copyToClipboard(props.code))}
    >
      {copied
        ? tr("已复制代码", "Code copied")
        : copied === false
          ? tr("复制失败，请手动选择代码复制", "Couldn't copy: select the code and copy it")
          : tr("复制代码", "Copy code")}
    </Button>
  );
}

/** Where the code is kept: its draft in this browser, with the rules for deleting it and a way to delete it now */
function DraftNotice(props: { status: DraftStatus; code: string; onDiscard: () => void }) {
  if (!props.status) return null;
  if (props.status === "ended")
    return (
      <Message info size="small">
        {tr(
          "此页面已停止保存草稿：此浏览器中已退出登录，或有其他账号登录。请刷新页面。",
          "This page has stopped keeping drafts: someone signed out, or another account signed in, on this browser. Reload the page."
        )}
      </Message>
    );
  if (props.status === "not-kept")
    return (
      <Message warning size="small">
        {tr(
          "此浏览器无法保存这段代码的草稿：代码超过 1 MiB，或浏览器的存储已满或已停用。",
          "This browser can't keep a draft of this code: it's over 1 MiB, or the browser's storage is full or turned off."
        )}{" "}
        <CopyCodeButton code={props.code} />
      </Message>
    );
  const time = formatDateTime(props.status.savedAt)[1];
  return (
    <p className={style.draftNotice}>
      {props.status.restored
        ? tr(`已恢复你在此浏览器中保存的草稿（${time}）。`, `Restored your draft from this browser (saved ${time}).`)
        : tr(`草稿已保存在此浏览器中（${time}）。`, `Draft saved in this browser at ${time}.`)}{" "}
      {tr(
        `退出登录、其他账号在此浏览器登录，或 ${DRAFT_RETENTION_DAYS} 天未修改时，草稿会被删除。`,
        `It's deleted when you sign out, when another account signs in on this browser, or after ${DRAFT_RETENTION_DAYS} days without changes.`
      )}{" "}
      <Button type="button" basic compact size="mini" onClick={props.onDiscard}>
        {tr("删除草稿", "Discard draft")}
      </Button>
    </p>
  );
}

export default defineRoute(async req => {
  const id = Number(req.params.contestId),
    problemId = Number(req.params.problemId);
  const [detail, initial] = await Promise.all([
    callContest("detail", { id }),
    callContest("problem", { id, problemId, data: { locale: appState.locale } })
  ]);
  return <ContestProblemPage key={`${id}-${problemId}`} detail={detail} initial={initial} />;
});
