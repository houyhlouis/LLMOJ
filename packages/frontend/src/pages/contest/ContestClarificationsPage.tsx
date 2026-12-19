import React, { useEffect, useState } from "react";
import { Button, Comment, Dropdown, Form, Header, Label, Message, Segment } from "semantic-ui-react";

import { appState } from "@/appState";
import { defineRoute } from "@/AppRouter";
import { actsAsButton } from "@/utils/keyboard";
import ContestFrame from "./ContestFrame";
import { callContest, contestRequest, formatDate, problemLetter, tr } from "./api";

interface Clarification {
  id: number;
  kind: "question" | "announcement";
  problemId: number | null;
  author: { id: number; username: string } | null;
  content: string;
  contents?: Record<string, string>;
  createdAt: string;
  answer: {
    content: string;
    visibility: "private" | "public";
    answeredAt: string;
    answeredBy?: { id: number; username: string };
  } | null;
  hidden: boolean;
  unread: boolean;
}

interface ClarificationList {
  clarifications: Clarification[];
  nextCursor: string | null;
  canAsk: boolean;
  canAnswer: boolean;
  unread: number;
}

const errors: Record<string, [string, string]> = {
  CLARIFICATIONS_DISABLED: ["这场比赛没有开放提问。", "Questions aren't enabled for this contest."],
  CLARIFICATIONS_CLOSED: ["现在不能提问。", "You can't ask questions now."],
  CLARIFICATION_LIMIT: ["你的提问已达到上限。", "You've reached the limit of questions."],
  CLARIFICATION_TOO_LONG: ["内容太长。", "The text is too long."],
  RATE_LIMITED: ["操作太频繁，请稍后再试。", "Too many requests. Try again in a moment."],
  NO_SUCH_CLARIFICATION: ["这条提问不存在或已被隐藏。", "This question doesn't exist or was hidden."],
  NO_SUCH_PROBLEM: ["这道题不属于本场比赛。", "That problem isn't part of this contest."]
};

async function call(action: string, body: unknown) {
  const { requestError, requestErrorCode, response } = await contestRequest(action)(body);
  const code = requestErrorCode ?? response?.error;
  if (requestError || code)
    throw new Error(
      errors[code]
        ? tr(...errors[code])
        : code || tr("请求失败，请稍后重试。", "Request failed. Please try again later.")
    );
  return response;
}

function AnswerForm({
  contestId,
  item,
  onDone
}: {
  contestId: number;
  item: Clarification;
  onDone: (item: Clarification) => void;
}) {
  const [content, setContent] = useState(item.answer?.content ?? ""),
    [visibility, setVisibility] = useState<"private" | "public">(item.answer?.visibility ?? "private"),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  async function submit() {
    if (!content.trim() || pending) return;
    setPending(true);
    setError("");
    try {
      onDone(
        (
          await call("answerClarification", {
            id: contestId,
            clarificationId: item.id,
            content,
            visibility,
            locale: appState.locale
          })
        ).clarification
      );
    } catch (e) {
      setError(e.message);
    } finally {
      setPending(false);
    }
  }
  return (
    <Form reply onSubmit={submit} error={!!error}>
      <Form.TextArea rows={3} value={content} onChange={(_e, { value }) => setContent(String(value))} />
      <Form.Group inline>
        <Form.Radio
          label={tr("只回复提问者", "Reply to the asker only")}
          checked={visibility === "private"}
          onChange={() => setVisibility("private")}
        />
        <Form.Radio
          label={tr("公开给所有参赛者", "Publish to every participant")}
          checked={visibility === "public"}
          onChange={() => setVisibility("public")}
        />
        <Button primary size="small" loading={pending} disabled={pending || !content.trim()}>
          {tr("回复", "Reply")}
        </Button>
      </Form.Group>
      <Message error size="small" content={error} />
    </Form>
  );
}

function ContestClarificationsPage({ detail }: { detail: any }) {
  const contestId: number = detail.contest.id;
  const problems: any[] = detail.problems ?? [];
  const [list, setList] = useState<ClarificationList>(null),
    [error, setError] = useState(""),
    [question, setQuestion] = useState(""),
    [questionProblem, setQuestionProblem] = useState<number>(null),
    [announcement, setAnnouncement] = useState({ en_US: "", zh_CN: "" }),
    [pending, setPending] = useState(false),
    [answering, setAnswering] = useState<number>(null);

  async function load(cursor?: string) {
    try {
      const page: ClarificationList = await call("clarifications", {
        id: contestId,
        locale: appState.locale,
        ...(cursor ? { cursor } : {})
      });
      setList(current =>
        cursor && current ? { ...page, clarifications: current.clarifications.concat(page.clarifications) } : page
      );
    } catch (e) {
      setError(e.message);
    }
  }
  useEffect(() => {
    load();
    const timer = setInterval(() => load(), 30000);
    return () => clearInterval(timer);
  }, [contestId, appState.locale]);

  const replace = (item: Clarification) =>
    setList(current => ({
      ...current,
      clarifications: current.clarifications.map(old => (old.id === item.id ? item : old))
    }));

  async function act(action: () => Promise<void>) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e.message);
    } finally {
      setPending(false);
    }
  }

  const problemName = (problemId: number) => {
    const index = problems.findIndex(p => p.problemId === problemId);
    return index < 0 ? `#${problemId}` : `${problemLetter(index)}. ${problems[index].title}`;
  };

  return (
    <ContestFrame detail={detail} tab="clarifications">
      {error && <Message negative>{error}</Message>}
      {list?.canAnswer && (
        <Segment>
          <Header as="h4">{tr("发布公告", "Post an announcement")}</Header>
          <Form
            onSubmit={() =>
              act(async () => {
                const contents = Object.fromEntries(Object.entries(announcement).filter(([, text]) => text.trim()));
                await call("announce", { id: contestId, contents });
                setAnnouncement({ en_US: "", zh_CN: "" });
                await load();
              })
            }
          >
            <Form.TextArea
              rows={2}
              label="English"
              value={announcement.en_US}
              onChange={(_e, { value }) => setAnnouncement({ ...announcement, en_US: String(value) })}
            />
            <Form.TextArea
              rows={2}
              label="中文"
              value={announcement.zh_CN}
              onChange={(_e, { value }) => setAnnouncement({ ...announcement, zh_CN: String(value) })}
            />
            <Button
              primary
              size="small"
              loading={pending}
              disabled={pending || !(announcement.en_US.trim() || announcement.zh_CN.trim())}
            >
              {tr("发布", "Publish")}
            </Button>
          </Form>
        </Segment>
      )}
      {list?.canAsk && (
        <Segment>
          <Header as="h4">{tr("向裁判提问", "Ask the jury")}</Header>
          <Form
            onSubmit={() =>
              act(async () => {
                await call("ask", {
                  id: contestId,
                  content: question,
                  ...(questionProblem ? { problemId: questionProblem } : {})
                });
                setQuestion("");
                await load();
              })
            }
          >
            <Dropdown
              selection
              clearable
              placeholder={tr("一般问题", "General question")}
              value={questionProblem ?? ""}
              options={problems.map((p, i) => ({
                key: p.id,
                value: p.problemId,
                text: `${problemLetter(i)}. ${p.title}`
              }))}
              onChange={(_e, { value }) => setQuestionProblem((value as number) || null)}
            />
            <Form.TextArea rows={3} value={question} onChange={(_e, { value }) => setQuestion(String(value))} />
            <Button primary size="small" loading={pending} disabled={pending || !question.trim()}>
              {tr("提问", "Ask")}
            </Button>
          </Form>
        </Segment>
      )}
      {list && list.clarifications.length === 0 && (
        <Message info>{tr("还没有提问或公告。", "No questions or announcements yet.")}</Message>
      )}
      <Comment.Group style={{ maxWidth: "none" }}>
        {list?.clarifications.map(item => (
          <Comment key={item.id}>
            <Comment.Content>
              <Comment.Author as="span">
                {item.kind === "announcement" ? (
                  <Label color="blue" size="small">
                    {tr("公告", "Announcement")}
                  </Label>
                ) : (
                  (item.author?.username ?? tr("参赛者", "A participant"))
                )}
              </Comment.Author>
              <Comment.Metadata>
                {formatDate(item.createdAt)}
                {item.problemId && <span> · {problemName(item.problemId)}</span>}
                {item.unread && (
                  <Label size="mini" color="red">
                    {tr("新", "New")}
                  </Label>
                )}
                {item.hidden && (
                  <Label size="mini" basic>
                    {tr("已隐藏", "Hidden")}
                  </Label>
                )}
              </Comment.Metadata>
              <Comment.Text style={{ whiteSpace: "pre-wrap" }}>{item.content}</Comment.Text>
              {list.canAnswer && (
                <Comment.Actions>
                  {item.kind === "question" && (
                    <a {...actsAsButton} onClick={() => setAnswering(answering === item.id ? null : item.id)}>
                      {item.answer ? tr("修改回复", "Edit reply") : tr("回复", "Reply")}
                    </a>
                  )}
                  <a
                    {...actsAsButton}
                    onClick={() =>
                      act(async () =>
                        replace(
                          (
                            await call("setClarificationHidden", {
                              id: contestId,
                              clarificationId: item.id,
                              hidden: !item.hidden
                            })
                          ).clarification
                        )
                      )
                    }
                  >
                    {item.hidden ? tr("取消隐藏", "Show") : tr("隐藏", "Hide")}
                  </a>
                </Comment.Actions>
              )}
            </Comment.Content>
            {item.answer && (
              <Comment.Group>
                <Comment>
                  <Comment.Content>
                    <Comment.Author as="span">
                      {tr("裁判", "Jury")}
                      {item.answer.answeredBy && ` (${item.answer.answeredBy.username})`}
                    </Comment.Author>
                    <Comment.Metadata>
                      {formatDate(item.answer.answeredAt)} ·{" "}
                      {item.answer.visibility === "public" ? tr("公开", "Public") : tr("仅提问者可见", "Private")}
                    </Comment.Metadata>
                    <Comment.Text style={{ whiteSpace: "pre-wrap" }}>{item.answer.content}</Comment.Text>
                  </Comment.Content>
                </Comment>
              </Comment.Group>
            )}
            {answering === item.id && (
              <AnswerForm
                contestId={contestId}
                item={item}
                onDone={answered => {
                  replace(answered);
                  setAnswering(null);
                }}
              />
            )}
          </Comment>
        ))}
      </Comment.Group>
      {list?.nextCursor && (
        <Button size="small" onClick={() => load(list.nextCursor)}>
          {tr("更多", "More")}
        </Button>
      )}
    </ContestFrame>
  );
}

export default defineRoute(async req => {
  const id = Number(req.params.contestId);
  const detail = await callContest("detail", { id });
  return <ContestClarificationsPage key={id} detail={detail} />;
});
