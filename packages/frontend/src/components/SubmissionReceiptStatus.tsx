import React from "react";
import { Button, Message } from "semantic-ui-react";
import { observer } from "mobx-react";

import style from "./SubmissionReceiptStatus.module.less";

import formatDateTime from "@/utils/formatDateTime";
import { Link, SubmissionReceipt, useLocalizer } from "@/utils/hooks";

interface SubmissionReceiptStatusProps {
  receipt: SubmissionReceipt;
  submissionHref: (submissionId: number) => string;
  /** The person's submissions to this problem, where an attempt without a receipt can be looked for */
  historyHref: string;
  onRepeat: () => void;
  /** Without it, new content can't be sent from here (e.g. submissions have closed) */
  onSendAsNew?: () => void;
}

/** What became of a submission whose reply got lost, and what can be done about it */
let SubmissionReceiptStatus: React.FC<SubmissionReceiptStatusProps> = props => {
  const _ = useLocalizer("components.submission_receipt");
  const { status, check, dismiss } = props.receipt;

  const history = <Link href={props.historyHref}>{_(".history")}</Link>;
  const checkAgain = <Button type="button" size="small" content={_(".check_again")} onClick={() => void check()} />;

  function content() {
    switch (status.kind) {
      case "checking":
        return <Message info size="small" content={_(".checking")} />;
      case "found":
      case "conflict":
        return (
          <Message positive={status.kind === "found"} warning={status.kind === "conflict"} size="small">
            {status.kind === "found"
              ? _(".found", { id: status.submissionId, time: formatDateTime(status.acceptedAt)[1] })
              : _(".conflict")}{" "}
            {status.submissionId ? (
              <Link href={props.submissionHref(status.submissionId)}>
                {_(".view_submission", { id: status.submissionId })}
              </Link>
            ) : (
              history
            )}
          </Message>
        );
      case "missing":
      case "unavailable":
        return (
          <Message warning size="small">
            {status.kind === "missing" && status.sentAt
              ? _(".missing_since", { time: formatDateTime(status.sentAt)[1] })
              : _(`.${status.kind}`)}{" "}
            {history}
            <div className={style.actions}>
              {checkAgain}
              {status.canRepeat ? (
                <Button type="button" size="small" primary content={_(".repeat")} onClick={props.onRepeat} />
              ) : (
                <Button type="button" size="small" content={_(".stop_checking")} onClick={dismiss} />
              )}
            </div>
          </Message>
        );
      case "owner-changed":
        return <Message warning size="small" content={_(".owner_changed")} />;
      case "changed":
      case "expired":
        return (
          <Message warning size="small">
            {_(`.${status.kind}`)} {history}
            <div className={style.actions}>
              {status.kind === "changed" && checkAgain}
              {props.onSendAsNew && (
                <Button type="button" size="small" content={_(".send_as_new")} onClick={props.onSendAsNew} />
              )}
            </div>
          </Message>
        );
    }
  }

  // The live region is there before its text, so that the text is read when it arrives
  return (
    <div className={style.receipt} role="status">
      {status && content()}
    </div>
  );
};

SubmissionReceiptStatus = observer(SubmissionReceiptStatus);

export default SubmissionReceiptStatus;
