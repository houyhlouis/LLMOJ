import React, { useState } from "react";
import { Button, Checkbox, Modal, Ref } from "semantic-ui-react";

import style from "./StatementReviewDialog.module.less";

import { useLocalizer, useModalFocus } from "@/utils/hooks";
import ComparedText from "./ComparedText";
import type { Suggestion } from "./suggestions";

interface SuggestionReviewDialogProps {
  open: boolean;
  /** The language of the texts, and its name in the site's language */
  locale: string;
  language: string;
  suggestions: Suggestion[];
  onApply: (chosen: Suggestion[]) => void;
  onClose: () => void;
}

const SuggestionReview: React.FC<SuggestionReviewDialogProps> = props => {
  const _ = useLocalizer("problem_edit");
  // A suggestion replaces what someone wrote, so none is taken unless it's asked for
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  const choose = (id: string, checked: boolean) =>
    setChosen(new Set(checked ? [...chosen, id] : [...chosen].filter(other => other !== id)));

  function nameOf({ field, index, heading }: Suggestion) {
    if (field === "title") return _(".review.part.title", { language: props.language });
    const section = heading?.trim() || _(".review.part.no_heading", { number: String(index + 1) });
    return _(field === "text" ? ".review.part.text" : ".suggestions.part_heading", {
      language: props.language,
      heading: section
    });
  }

  return (
    <>
      <Modal.Content scrolling className={style.content}>
        <p>{_(".suggestions.intro")}</p>
        {props.suggestions.length > 1 && (
          <div className={style.all}>
            <Button
              type="button"
              size="small"
              content={_(".suggestions.all")}
              onClick={() => setChosen(new Set(props.suggestions.map(({ id }) => id)))}
            />
            <Button
              type="button"
              size="small"
              content={_(".suggestions.none_selected")}
              onClick={() => setChosen(new Set())}
            />
          </div>
        )}
        {props.suggestions.map(suggestion => {
          const { id, mine, proposed, edited } = suggestion;
          const name = nameOf(suggestion);
          const text = (version: "mine" | "theirs", title: string) => (
            <div className={style.version} data-chosen={chosen.has(id) === (version === "theirs") || undefined}>
              {title}
              <div lang={props.locale.replace("_", "-")}>
                <ComparedText mine={mine} theirs={proposed} version={version} label={`${name}: ${title}`} />
              </div>
            </div>
          );
          return (
            <fieldset key={id} className={style.difference}>
              <legend>
                {name} {edited && <span className={style.bothChanged}>{_(".suggestions.edited")}</span>}
              </legend>
              <div className={style.versions}>
                {text("mine", _(".suggestions.now"))}
                {text("theirs", _(".suggestions.proposed"))}
              </div>
              <Checkbox
                id={`suggestion-${id}`}
                className={style.choice}
                label={_(".suggestions.use")}
                checked={chosen.has(id)}
                onChange={(_event, { checked }) => choose(id, checked)}
              />
            </fieldset>
          );
        })}
      </Modal.Content>
      <Modal.Actions className={style.actions}>
        <Button type="button" content={_(".review.cancel")} onClick={props.onClose} />
        <Button
          type="button"
          primary
          disabled={!chosen.size}
          content={_(".suggestions.apply", { count: String(chosen.size) })}
          onClick={() => props.onApply(props.suggestions.filter(({ id }) => chosen.has(id)))}
        />
      </Modal.Actions>
    </>
  );
};

/** Shows what a translation task proposes beside the present text, and asks which of it to take over */
const SuggestionReviewDialog: React.FC<SuggestionReviewDialogProps> = props => {
  const _ = useLocalizer("problem_edit");
  const refInside = useModalFocus<HTMLDivElement>(props.open);
  return (
    <Modal
      open={props.open}
      onClose={props.onClose}
      closeOnDimmerClick={false}
      role="dialog"
      aria-modal="true"
      aria-labelledby="suggestion-review-title"
    >
      <Ref innerRef={refInside}>
        <Modal.Header id="suggestion-review-title">
          {_(".suggestions.header", { language: props.language })}
        </Modal.Header>
      </Ref>
      {props.open && <SuggestionReview {...props} />}
    </Modal>
  );
};
export default SuggestionReviewDialog;
