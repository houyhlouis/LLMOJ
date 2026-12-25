import { useEffect, useRef } from "react";

/**
 * Keeps the focus in an open modal dialog: it moves into the dialog, the page behind can't be reached by keyboard or
 * screen reader, and closing the dialog returns the focus to the control that opened it. The returned ref belongs to any
 * element inside the dialog.
 */
export function useModalFocus<T extends HTMLElement = HTMLElement>(open: boolean) {
  const inside = useRef<T>(null);
  useEffect(() => {
    // Dialogs are children of the body, beside the page
    const dialog = open ? inside.current?.closest<HTMLElement>(".ui.modal") : null;
    if (!dialog) return undefined;
    const page = document.getElementById("root");
    const opener = document.activeElement as HTMLElement | null;
    page.inert = true;
    dialog.tabIndex = -1;
    // The dialog itself is no control, so it needs no ring; its controls keep theirs
    dialog.style.outline = "none";
    dialog.focus({ preventScroll: true });
    return () => {
      page.inert = false;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);
  return inside;
}
