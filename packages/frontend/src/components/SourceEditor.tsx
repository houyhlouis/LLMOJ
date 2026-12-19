import React, { useState } from "react";
import { Button, Message } from "semantic-ui-react";
import { observer } from "mobx-react";

import style from "./SourceEditor.module.less";

import CodeEditor from "./LazyCodeEditor";
import { useLocalizer } from "@/utils/hooks";
import { PreferredEditor, readPreferredEditor, writePreferredEditor } from "@/utils/preferredEditor";

/** A failed download of the code editor must not take the page down: its children go, and the caller hears of it. */
class EditorErrorBoundary extends React.Component<
  { onFail: () => void; children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    this.props.onFail();
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

interface SourceEditorProps {
  value: string;
  language: string;
  /** Called with exactly what is in the editor, whichever kind it is: never trimmed or re-wrapped. */
  onChange?: (value: string) => void;
  readOnly?: boolean;
  /** Named by the page's label, if it has one; otherwise a generic name. */
  id?: string;
  label?: string;
}

/**
 * Source code, typed either in the code editor (Monaco) or in a plain text box. Both edit the same value, so switching
 * keeps the text. The choice is remembered in this browser; small touch screens start with plain text, which also works
 * before the code editor has loaded (or when it can't be).
 */
let SourceEditor: React.FC<SourceEditorProps> = props => {
  const _ = useLocalizer("components.source_editor");
  const [editor, setEditor] = useState<PreferredEditor>(readPreferredEditor);
  const [loadFailed, setLoadFailed] = useState(false);
  const plain = editor === "plain" || loadFailed;

  function choose(next: PreferredEditor) {
    setEditor(next);
    writePreferredEditor(next);
  }

  return (
    <div className={style.sourceEditor}>
      <div className={style.toolbar} role="group" aria-label={_(".choose")}>
        <Button.Group basic compact size="mini">
          <Button
            type="button"
            active={!plain}
            aria-pressed={!plain}
            disabled={loadFailed}
            onClick={() => choose("rich")}
          >
            {_(".rich")}
          </Button>
          <Button type="button" active={plain} aria-pressed={plain} onClick={() => choose("plain")}>
            {_(".plain")}
          </Button>
        </Button.Group>
      </div>
      {loadFailed && <Message className={style.failed} warning size="small" content={_(".load_failed")} />}
      <div className={style.body}>
        {plain ? (
          <textarea
            id={props.id}
            className={style.plainText}
            aria-label={props.label ?? _(".label")}
            readOnly={props.readOnly}
            value={props.value}
            // The text is source code: nothing may "correct" it
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            wrap="off"
            onChange={event => props.onChange?.(event.target.value)}
          />
        ) : (
          <EditorErrorBoundary onFail={() => setLoadFailed(true)}>
            <CodeEditor
              language={props.language}
              value={props.value}
              onChange={props.onChange}
              options={props.readOnly ? { readOnly: true } : undefined}
            />
          </EditorErrorBoundary>
        )}
      </div>
    </div>
  );
};

SourceEditor = observer(SourceEditor);

export default SourceEditor;
