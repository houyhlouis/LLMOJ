import React, { useState } from "react";
import { Button, Modal, Radio, Ref } from "semantic-ui-react";

import style from "./StatementReviewDialog.module.less";

import { useLocalizer, useModalFocus } from "@/utils/hooks";
import type { Localizer } from "@/locales";
import type { SavedStatement, Statement } from "./statement";
import ComparedText from "./ComparedText";
import { compareStatements, Difference } from "./statementReview";

interface StatementReviewDialogProps {
  open: boolean;
  /** The version that was opened, mine, and the one saved since */
  base: SavedStatement;
  mine: Statement;
  theirs: SavedStatement;
  tagName: (id: number) => string;
  onApply: (differences: Difference[], taken: ReadonlySet<string>) => void;
  onClose: () => void;
}
type Version = "mine" | "theirs";

const lines = (...parts: string[]) => parts.filter(part => part !== "").join("\n");

/** What a version has in this place, as text. Null: it doesn't have the language. */
function textOf(difference: Difference, version: Version, _: Localizer, tagName: (id: number) => string) {
  const sampleName = (sampleId: number) => _(".sample_editor.name", { number: String(sampleId + 1) });
  const sections = ({ contentSections }: ApiTypes.ProblemLocalizedContentDto) =>
    contentSections
      .map(({ type, sectionTitle, sampleId, text }) =>
        lines(`## ${sectionTitle}`, type === "Sample" ? `[${sampleName(sampleId)}]` : "", text ?? "")
      )
      .join("\n\n");
  switch (difference.part) {
    case "language": {
      const content = difference[version];
      return content ? `# ${content.title}\n\n${sections(content)}` : null;
    }
    case "sections":
      return sections(difference[version]);
    case "samples":
      return difference[version]
        .map(({ inputData, outputData }, sampleId) =>
          lines(
            `## ${sampleName(sampleId)}: ${_(".content_editor.sample_input")}`,
            inputData,
            `## ${sampleName(sampleId)}: ${_(".content_editor.sample_output")}`,
            outputData
          )
        )
        .join("\n\n");
    case "tags":
      return difference[version].map(tagName).join("\n");
    case "difficulty":
      return difference[version]?.toString() ?? "";
    case "defaultLocale":
      return _(`language.${difference[version]}`);
    default:
      return difference[version];
  }
}

const StatementReview: React.FC<StatementReviewDialogProps> = props => {
  const _ = useLocalizer("problem_edit");
  const [differences] = useState(() => compareStatements(props.base, props.mine, props.theirs));
  // Taking what only they changed loses nothing. Everything else is the person's choice.
  const [choices, setChoices] = useState<Record<string, Version>>(() =>
    Object.fromEntries(differences.filter(({ onlyTheirs }) => onlyTheirs).map(({ id }) => [id, "theirs"]))
  );
  const undecided = differences.filter(({ id }) => !choices[id]).length;
  const chooseAll = (version: Version) => setChoices(Object.fromEntries(differences.map(({ id }) => [id, version])));

  function nameOf({ part, locale, section, heading }: Difference) {
    return _(`.review.part.${part}`, {
      language: locale && _(`language.${locale}`),
      heading: heading?.trim() || _(".review.part.no_heading", { number: String(section + 1) })
    });
  }

  function renderVersion(difference: Difference, version: Version) {
    const { id } = difference;
    const [mine, theirs] = (["mine", "theirs"] as const).map(name => textOf(difference, name, _, props.tagName));
    const label = _(`.review.${version}`);
    return (
      <div className={style.version} data-chosen={choices[id] === version || undefined}>
        <Radio
          id={`review-${id}-${version}`}
          name={`review-${id}`}
          label={label}
          checked={choices[id] === version}
          onChange={() => setChoices({ ...choices, [id]: version })}
        />
        <ComparedText mine={mine} theirs={theirs} version={version} label={`${nameOf(difference)}: ${label}`} />
      </div>
    );
  }

  return (
    <>
      <Modal.Content scrolling className={style.content}>
        <p>{_(".review.intro")}</p>
        {differences.length > 1 && (
          <div className={style.all}>
            <Button type="button" size="small" content={_(".review.all_mine")} onClick={() => chooseAll("mine")} />
            <Button type="button" size="small" content={_(".review.all_theirs")} onClick={() => chooseAll("theirs")} />
          </div>
        )}
        {differences.map(difference => (
          <fieldset key={difference.id} className={style.difference}>
            <legend>
              {nameOf(difference)}{" "}
              <span className={difference.onlyTheirs ? style.onlyTheirs : style.bothChanged}>
                {_(difference.onlyTheirs ? ".review.only_theirs" : ".review.both_changed")}
              </span>
            </legend>
            <div className={style.versions}>
              {renderVersion(difference, "mine")}
              {renderVersion(difference, "theirs")}
            </div>
          </fieldset>
        ))}
      </Modal.Content>
      <Modal.Actions className={style.actions}>
        <span role="status" className={style.undecided}>
          {undecided > 0 && _(".review.undecided", { count: String(undecided) })}
        </span>
        <Button type="button" content={_(".review.cancel")} onClick={props.onClose} />
        <Button
          type="button"
          primary
          disabled={undecided > 0}
          content={_(".review.apply")}
          onClick={() =>
            props.onApply(differences, new Set(Object.keys(choices).filter(id => choices[id] === "theirs")))
          }
        />
      </Modal.Actions>
    </>
  );
};

/** Asks which version to keep of what someone else changed while the statement was being edited */
const StatementReviewDialog: React.FC<StatementReviewDialogProps> = props => {
  const _ = useLocalizer("problem_edit");
  const refInside = useModalFocus<HTMLDivElement>(props.open);
  return (
    <Modal
      open={props.open}
      onClose={props.onClose}
      closeOnDimmerClick={false}
      role="dialog"
      aria-modal="true"
      aria-labelledby="statement-review-title"
    >
      <Ref innerRef={refInside}>
        <Modal.Header id="statement-review-title">{_(".review.header")}</Modal.Header>
      </Ref>
      {props.open && <StatementReview {...props} />}
    </Modal>
  );
};
export default StatementReviewDialog;
