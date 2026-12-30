import React, { useEffect, useRef, useState } from "react";
import { Button, Form, Loader, Message, Modal, Ref } from "semantic-ui-react";
import { observer } from "mobx-react";

import style from "./ProblemLifecycleDialog.module.less";

import api from "@/api";
import { useLocalizer, useModalFocus } from "@/utils/hooks";
import toast from "@/utils/toast";

type Summary = ApiTypes.ProblemDeletionSummaryDto;

// What prevents deletion comes first
const BLOCKING = ["contests", "retainedGrades", "keptVersions", "pendingWork"] as const;
const OTHERS = [
  "practiceSubmissions",
  "hacks",
  "selfEvals",
  "selfEvalSets",
  "aiJobs",
  "teams",
  "studyLists",
  "discussions",
  "files"
] as const;

interface ProblemLifecycleDialogProps {
  problemId: number;
  /** The problem's number and title, as its page shows them */
  name: string;
  /** What has to be typed before the problem is deleted for good */
  confirmation: string;
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
  onDeleted: () => void;
}

/** Archives, restores or deletes a problem, after showing what is linked to it */
let ProblemLifecycleDialog: React.FC<ProblemLifecycleDialogProps> = props => {
  const _ = useLocalizer("problem.lifecycle");
  const [summary, setSummary] = useState<Summary>(null),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [confirming, setConfirming] = useState(false),
    [typed, setTyped] = useState(""),
    [pending, setPending] = useState<"load" | "archive" | "restore" | "delete">(null);
  const refInside = useModalFocus<HTMLDivElement>(props.open);
  const refCancel = useRef<HTMLButtonElement>(null);

  function show(value: Summary) {
    setSummary(value);
    setConfirming(false);
    setTyped("");
  }

  async function load() {
    setPending("load");
    setError("");
    setNotice("");
    const { requestError, response } = await api.problem.getProblemDeletionSummary({ problemId: props.problemId });
    setPending(null);
    if (requestError || response.error || !response.summary) {
      show(null);
      setError(response?.error ? _(`problem.error.${response.error}`) : _(".load_failed"));
    } else show(response.summary);
  }

  useEffect(() => {
    if (props.open) void load();
    else show(null);
  }, [props.open]);

  // The safe choice has the focus when the last question appears
  useEffect(() => {
    if (confirming) refCancel.current?.focus();
  }, [confirming]);

  async function act(action: "archive" | "restore" | "delete") {
    setPending(action);
    setError("");
    setNotice("");
    const call = {
      archive: api.problem.archiveProblem,
      restore: api.problem.restoreProblem,
      delete: api.problem.deleteProblem
    }[action];
    const { requestError, response } = await call({ problemId: props.problemId });
    setPending(null);
    if (requestError) setError(requestError(_));
    else if (response.error === "PROBLEM_IN_USE" && response.summary) {
      show(response.summary);
      setNotice(_(".changed"));
    } else if (response.error) setError(_(`problem.error.${response.error}`));
    else {
      toast.success(_(`.done.${action}`));
      props.onClose();
      if (action === "delete") props.onDeleted();
      else props.onChanged();
    }
  }

  const busy = pending != null;
  const archived = summary?.isArchived;
  const nothingLinked = summary && [...BLOCKING, ...OTHERS].every(field => !summary[field]);
  const sameId = (value: string) => value.trim().replace(/^#/, "").toLowerCase();
  const confirmed = sameId(typed) === sameId(props.confirmation);
  const count = (field: (typeof BLOCKING)[number] | (typeof OTHERS)[number]) => (
    <div key={field} className={BLOCKING.includes(field as never) && summary[field] ? style.blocking : undefined}>
      <dt>{_(`.linked.${field}`)}</dt>
      <dd>{summary[field]}</dd>
    </div>
  );

  return (
    <Modal
      open={props.open}
      size="small"
      onClose={() => !busy && props.onClose()}
      closeOnDimmerClick={!busy}
      closeOnEscape={!busy}
      role="dialog"
      aria-modal="true"
      aria-labelledby="problem-lifecycle-title"
    >
      <Modal.Header id="problem-lifecycle-title">
        {confirming
          ? _(".delete")
          : archived
            ? _(".title_archived")
            : summary && !summary.canDelete
              ? _(".archive")
              : _(".title")}
        <div className={style.name}>{props.name}</div>
      </Modal.Header>
      <Ref innerRef={refInside}>
        <Modal.Content scrolling className={style.content}>
          {error && <Message negative role="alert" content={error} />}
          <div role="status">
            {notice && <Message warning content={notice} />}
            {pending === "load" && (
              <>
                <Loader active inline size="small" /> {_(".loading")}
              </>
            )}
          </div>
          {summary && !confirming && (
            <>
              <p>{archived ? _(".restore_effect") : _(".archive_effect")}</p>
              {nothingLinked ? (
                <p>{_(".nothing_linked")}</p>
              ) : (
                <dl className={style.linked}>
                  {BLOCKING.map(count)}
                  {OTHERS.map(count)}
                </dl>
              )}
              {!summary.canDelete && <Message info content={_(".delete_blocked")} />}
            </>
          )}
          {summary && confirming && (
            <Form as="div">
              <p>{_(".delete_effect", { id: props.confirmation })}</p>
              <Form.Input
                id="problem-delete-confirmation"
                label={_(".delete_confirmation")}
                value={typed}
                autoComplete="off"
                disabled={busy}
                onChange={(e, { value }) => setTyped(value)}
              />
            </Form>
          )}
        </Modal.Content>
      </Ref>
      <Modal.Actions className={style.actions}>
        {!summary && error && <Button type="button" content={_(".retry")} disabled={busy} onClick={load} />}
        {summary?.canDelete && !confirming && (
          <Button
            type="button"
            basic
            negative
            className={style.dangerous}
            content={_(".delete")}
            disabled={busy}
            onClick={() => setConfirming(true)}
          />
        )}
        <Ref innerRef={refCancel}>
          <Button
            type="button"
            content={_(".cancel")}
            disabled={busy && pending !== "load"}
            onClick={() => (confirming ? show(summary) : props.onClose())}
          />
        </Ref>
        {summary && !confirming && (
          <Button
            type="button"
            primary
            content={archived ? _(".restore") : _(".archive")}
            loading={pending === "archive" || pending === "restore"}
            disabled={busy}
            onClick={() => act(archived ? "restore" : "archive")}
          />
        )}
        {confirming && (
          <Button
            type="button"
            negative
            content={_(".delete")}
            loading={pending === "delete"}
            disabled={busy || !confirmed}
            onClick={() => act("delete")}
          />
        )}
      </Modal.Actions>
    </Modal>
  );
};

ProblemLifecycleDialog = observer(ProblemLifecycleDialog);

export default ProblemLifecycleDialog;
