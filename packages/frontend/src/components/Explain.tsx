import React, { useState } from "react";

import style from "./Explain.module.less";

interface ExplainProps {
  /** What the mark is called for someone who can't see it (the mark itself is usually a symbol) */
  label: string;
  /** The explanation, shown below the mark while it is open */
  text: string;
  /** What is shown to press, e.g. an asterisk or a small label */
  children: React.ReactNode;
}

/**
 * A mark with an explanation. Pressing it (by mouse, touch or keyboard) shows the explanation below it, and pressing it
 * again hides it: unlike a title attribute, it works without hovering.
 */
const Explain: React.FC<ExplainProps> = props => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={style.explain}
        aria-label={props.label}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {props.children}
      </button>
      {open && (
        <span role="note" className={style.explanation}>
          {props.text}
        </span>
      )}
    </>
  );
};

export default Explain;
