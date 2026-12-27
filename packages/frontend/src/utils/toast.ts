import Noty from "noty";

import { announce } from "./announce";

/** Long enough to read it, and to note down an error ID */
const readingTime = (text: string) => Math.max(5000, text.length * 90);

function noty(type: Noty.Type, text: string, timeout: number) {
  const noty = new Noty({
    type,
    // Noty takes HTML, but a message may quote a name that someone else chose, e.g. a file's: it's shown as text
    text: text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`),
    layout: "topRight",
    theme: "semanticui"
  });

  noty.show();

  // Noty's own live region appears together with the first toast, so screen readers often miss that one. The page's
  // announcer reads every toast instead, errors at once.
  const layout = (noty as unknown as { layoutDom?: HTMLElement }).layoutDom;
  if (layout) {
    layout.removeAttribute("role");
    layout.setAttribute("aria-live", "off");
  }
  announce(text, type === "error" ? "assertive" : "polite");

  setTimeout(() => noty.close(), timeout);
}

export default {
  success(message: string, timeout: number = readingTime(message)) {
    noty("success", message, timeout);
  },
  info(message: string, timeout: number = readingTime(message)) {
    noty("alert", message, timeout);
  },
  warning(message: string, timeout: number = readingTime(message)) {
    noty("warning", message, timeout);
  },
  error(message: string, timeout: number = readingTime(message)) {
    noty("error", message, timeout);
  }
};
