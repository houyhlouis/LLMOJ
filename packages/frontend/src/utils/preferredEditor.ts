/** Which editor a person types source code in: the code editor (Monaco), or a plain text box. */
export type PreferredEditor = "rich" | "plain";

const KEY = "llmoj.sourceEditor";

/** Monaco's own FAQ doesn't list mobile browsers as supported, so a small touch screen starts with plain text. */
function smallTouchScreen(): boolean {
  try {
    return window.matchMedia("(max-width: 767px) and (pointer: coarse)").matches;
  } catch {
    return false;
  }
}

/** The person's own choice, if they made one in this browser; otherwise the better default for this screen. */
export function readPreferredEditor(): PreferredEditor {
  try {
    const stored = window.localStorage?.getItem(KEY);
    if (stored === "rich" || stored === "plain") return stored;
  } catch {
    // Storage blocked: the default is used
  }
  return smallTouchScreen() ? "plain" : "rich";
}

/** Remembers the choice in this browser; a browser that can't store it keeps the choice for this page only. */
export function writePreferredEditor(value: PreferredEditor) {
  try {
    window.localStorage?.setItem(KEY, value);
  } catch {
    // Nothing more to do
  }
}
