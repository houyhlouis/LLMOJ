import React from "react";
import { Checkbox } from "semantic-ui-react";
import formatFileSize from "@/utils/formatFileSize";

import { aiText } from "./api";
import style from "./Ai.module.less";

type Kind = "public_attachment" | "public_header" | "private_helper" | "validation_pair" | "unknown";

interface Entry {
  id: string;
  archivePath: string;
  /** Its name in the problem, where the archive's folders are gone */
  filename: string;
  size: number;
  kind: Kind;
  /** Whether the author may make it public */
  selectable: boolean;
  pairId?: string;
  role?: "input" | "output";
}

/** What is in the uploaded archive (`ai/importPreflight`). Everything stays private unless the author selects it. */
export interface AiAttachmentReview {
  digest: string;
  entries: Entry[];
  skippedFiles: string[];
  originalPrivate: true;
}

const KINDS: Kind[] = ["public_attachment", "public_header", "private_helper", "validation_pair", "unknown"];

const kindName = (kind: Kind, selectable: boolean) =>
  ({
    public_attachment: selectable
      ? aiText("可作为附件公开的文件", "Can become attachments")
      : aiText("不能公开的文件", "Can't be made public"),
    public_header: selectable
      ? aiText("接口头文件", "Interface headers")
      : aiText("不能公开的接口头文件", "Interface headers that can't be made public"),
    private_helper: aiText("评测用程序，保持私有", "Judging programs, kept private"),
    validation_pair: aiText("验证数据，保持私有", "Validation data, kept private"),
    unknown: aiText("用途不明的文件，保持私有", "Files of unknown purpose, kept private")
  })[kind];

/** Its place in the archive, and its new name if that is another one */
const pathOf = ({ archivePath, filename }: Entry) =>
  archivePath === filename ? filename : `${archivePath} → ${filename}`;
const sizeOf = ({ size }: Entry) => formatFileSize(size, 1);

/** The input and the output of a pair in one line */
function pairsOf(entries: Entry[]): Entry[][] {
  const pairs = new Map<string, Entry[]>();
  for (const entry of entries) {
    const key = entry.pairId ?? entry.id;
    pairs.set(key, [...(pairs.get(key) ?? []), entry]);
  }
  return [...pairs.values()].map(pair => pair.sort((a, b) => (a.role ?? "").localeCompare(b.role ?? "")));
}

/** The files to publish, in the archive's order */
export const selectedFiles = ({ entries }: AiAttachmentReview, selected: ReadonlySet<string>) =>
  entries.filter(({ id, selectable }) => selectable && selected.has(id));

/** Sorts an archive's files by what they are, and lets the author pick the ones that everyone may download */
export const AiAttachmentReviewList: React.FC<{
  review: AiAttachmentReview;
  selected: ReadonlySet<string>;
  disabled: boolean;
  onSelect: (selected: ReadonlySet<string>) => void;
}> = ({ review, selected, disabled, onSelect }) => {
  const groups = KINDS.map(kind => ({ kind, entries: review.entries.filter(entry => entry.kind === kind) })).filter(
    ({ entries }) => entries.length
  );
  const toggle = (id: string, checked: boolean) =>
    onSelect(new Set(checked ? [...selected, id] : [...selected].filter(other => other !== id)));
  const publicFiles = selectedFiles(review, selected);
  return (
    <section className={style.attachmentReview} aria-labelledby="ai-attachment-review">
      <h4 id="ai-attachment-review">{aiText("选择可公开的文件", "Choose files to make public")}</h4>
      <p>
        {aiText(
          "原始压缩包始终保密。只有勾选的文件会成为题目附件，能看到题目的人都可以下载。",
          "The original ZIP stays private. Only the files you select become attachments, which everyone who sees the problem can download."
        )}
      </p>
      {!review.entries.some(({ selectable }) => selectable) && (
        <p>{aiText("没有可公开的文件。", "None of the files can be made public.")}</p>
      )}
      {groups.map(({ kind, entries }) => {
        const choices = entries.filter(({ selectable }) => selectable);
        const others = entries.filter(({ selectable }) => !selectable);
        return (
          <React.Fragment key={kind}>
            {choices.length > 0 && (
              <fieldset>
                <legend>{`${kindName(kind, true)} (${choices.length})`}</legend>
                {kind === "public_header" && (
                  <p className={style.notes}>
                    {aiText(
                      "勾选的接口头文件也可能会发送给模型。",
                      "Interface headers that you select may also be sent to the model."
                    )}
                  </p>
                )}
                {choices.map(entry => (
                  <Checkbox
                    key={entry.id}
                    id={`ai-attachment-${entry.id}`}
                    label={`${pathOf(entry)} (${sizeOf(entry)})`}
                    checked={selected.has(entry.id)}
                    disabled={disabled}
                    onChange={(_event, { checked }) => toggle(entry.id, checked)}
                  />
                ))}
              </fieldset>
            )}
            {others.length > 0 && (
              <details>
                <summary>{`${kindName(kind, false)} (${others.length})`}</summary>
                <ul>
                  {pairsOf(others).map(pair => (
                    <li key={pair[0].id}>{pair.map(entry => `${pathOf(entry)} (${sizeOf(entry)})`).join(" + ")}</li>
                  ))}
                </ul>
              </details>
            )}
          </React.Fragment>
        );
      })}
      {review.skippedFiles.length > 0 && (
        <details>
          <summary>{`${aiText("未使用的文件", "Files that aren't used")} (${review.skippedFiles.length})`}</summary>
          <ul>
            {review.skippedFiles.map(name => (
              <li key={name}>{name}</li>
            ))}
          </ul>
        </details>
      )}
      <p role="status">
        <strong>
          {publicFiles.length
            ? aiText(
                `将公开 ${publicFiles.length} 个文件：${publicFiles.map(({ filename }) => filename).join("、")}`,
                `To be made public (${publicFiles.length}): ${publicFiles.map(({ filename }) => filename).join(", ")}`
              )
            : aiText("所有文件都将保持私有。", "All files will stay private.")}
        </strong>
      </p>
    </section>
  );
};
