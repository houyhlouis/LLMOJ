// The built site in a browser tab, for tests that use its pages as a person does: opening, touching and typing, and
// whether everything fits the screen.
const assert = require("node:assert/strict");

// In the page: how wide it is, what can't be reached, and what scrolls sideways by itself
const measure = () => {
  const width = document.documentElement.clientWidth;
  const name = element =>
    `${element.tagName.toLowerCase()}${typeof element.className === "string" ? `.${element.className.trim().replace(/\s+/g, ".")}` : ""} "${(element.innerText || element.value || "").trim().slice(0, 40)}"`;
  const visible = element =>
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    element.getClientRects().length > 0 &&
    element.getBoundingClientRect().width > 1;
  // The nearest box that cuts off or scrolls what is too wide for it
  const box = element => {
    for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowX !== "visible") return parent;
      if (getComputedStyle(parent).position === "fixed") return null;
    }
    return null;
  };
  const scrolls = element => ["auto", "scroll"].includes(getComputedStyle(element).overflowX);
  // Off the screen on purpose: the closed drawer, the skip link, what only screen readers see, the editor's helpers
  const aside =
    ".ui.sidebar, [class*='skipLink'], .visually-hidden, .monaco-editor, .monaco-aria-container, input[type=file]";
  const unreachable = [
    ...document.querySelectorAll("a, button, input, select, textarea, [role=button], [tabindex='0']")
  ]
    .filter(element => visible(element) && !element.closest(aside))
    .filter(element => {
      const { left, right } = element.getBoundingClientRect();
      const around = box(element);
      if (around && scrolls(around)) return false;
      const limits = around ? around.getBoundingClientRect() : { left: 0, right: width };
      // A link shortened with "…" can still be followed
      const shortened = around && getComputedStyle(around).textOverflow === "ellipsis" && left < limits.right - 16;
      return left < Math.max(limits.left, 0) - 2 || (!shortened && right > Math.min(limits.right, width) + 2);
    })
    .map(name);
  const sideways = [...document.querySelectorAll("body *")]
    .filter(element => visible(element) && scrolls(element) && element.scrollWidth > element.clientWidth + 1)
    .filter(element => !element.closest(".monaco-editor"))
    // Two-dimensional content, or a text box
    .filter(
      element =>
        !element.matches("pre, textarea, table, mjx-container") && !element.querySelector("pre, table, mjx-container")
    )
    .map(name);
  // Rows of a table whose cells reach into the next one
  const colliding = [...document.querySelectorAll("tr")]
    .filter(visible)
    .filter(row => {
      const { bottom } = row.getBoundingClientRect();
      return [...row.cells].some(
        cell => cell.rowSpan === 1 && visible(cell) && cell.getBoundingClientRect().bottom > bottom + 3
      );
    })
    .map(name);
  return {
    ...{ width, inner: innerWidth, document: document.documentElement.scrollWidth },
    ...{ unreachable, sideways, colliding }
  };
};

/** A tab of the site in one language, used with a finger or, without `touch`, with a mouse */
async function openTab(browser, site, locale, { touch = true } = {}) {
  const tab = await browser.newTab();
  tab.touch = touch;
  await tab.send("Runtime.enable");
  if (touch) await tab.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `if (location.protocol === "http:" && !localStorage.appState)
      localStorage.appState = ${JSON.stringify(JSON.stringify({ token: "cookie:test", localLocale: locale }))};
      window.pageErrors = [];
      addEventListener("error", event => pageErrors.push(String(event.message)));
      addEventListener("unhandledrejection", event => pageErrors.push(String(event.reason?.stack || event.reason)));`
  });
  // The browser's own questions, e.g. whether to leave a page with unsaved changes, are noted and answered with yes
  tab.asked = [];
  tab.on("Page.javascriptDialogOpening", ({ type }) => {
    tab.asked.push(type);
    void tab.send("Page.handleJavaScriptDialog", { accept: true });
  });
  tab.reload = async () => {
    await tab.evaluate("window.beforeReload = true");
    await tab.send("Page.reload");
    await tab.until(`!window.beforeReload && document.readyState === "complete"`, true);
  };
  tab.resize = (width, height, mobile = true) =>
    tab.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  tab.visit = async (page, shown) => {
    await tab.open(site.origin + page);
    await tab.until(`${shown}.test(document.getElementById("root").innerText)`, true);
    // A statement takes the place of its grey lines when it's ready, and what is beside it moves
    await tab.until(`!!document.querySelector(".ui.placeholder:not(.segment)")`, false);
    // Its folded parts are part of the page too
    await tab.evaluate(`document.querySelectorAll("details").forEach(element => (element.open = true))`);
  };
  // The size the page settles at, once what depends on the screen's width has been laid out again
  tab.settled = async () => {
    let before;
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setTimeout(resolve, 60));
      const measured = await tab.evaluate(`(${measure})()`);
      if (before && JSON.stringify(measured) === JSON.stringify(before)) return measured;
      before = measured;
    }
    return before;
  };
  return tab;
}

// What is wrong with a page's layout
const misfits = ({ width, inner, document, unreachable, sideways, colliding }, where) => [
  ...(document === width ? [] : [`${where}: ${document} wide`]),
  // A phone shows a page that's too wide smaller: what it lays out is then wider than the screen
  ...(inner - width <= 20 ? [] : [`${where}: laid out ${inner} wide`]),
  ...unreachable.map(element => `${where}: out of reach: ${element}`),
  ...sideways.map(element => `${where}: scrolls sideways: ${element}`),
  ...colliding.map(element => `${where}: runs into the next row: ${element}`)
];
const fits = (measured, where) => assert.deepEqual(misfits(measured, where), []);

/** Waits for a request that `matches`, and returns it. */
async function received(site, matches) {
  for (let i = 0; i < 300; i++) {
    const request = site.requests.find(matches);
    if (request) return request;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Not among the requests: ${JSON.stringify(site.requests)}`);
}

const press = async (tab, key, keyCode, modifiers = 0) => {
  for (const type of ["keyDown", "keyUp"])
    await tab.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: keyCode, modifiers });
};
// Taps or clicks the middle of the element `find` evaluates to; it must be what is touched there
const tap = async (tab, find) => {
  const spot = await tab.evaluate(`(async () => {
    const element = ${find};
    // Until it stands still: a phone also scrolls to a text box that just got the focus
    let before, spot;
    for (let i = 0; i < 30 && (!before || before.top !== spot.top || before.left !== spot.left); i++) {
      before = spot;
      element.scrollIntoView({ block: "center" });
      await new Promise(resolve => setTimeout(resolve, 100));
      spot = element.getBoundingClientRect();
    }
    const { left, top, width, height } = spot;
    const x = left + width / 2, y = top + height / 2;
    const hit = document.elementFromPoint(x, y);
    // Between the lines of a link, the element around it is hit
    const around = [element.parentElement, element.parentElement?.parentElement];
    const seen = element.checkVisibility({ checkVisibilityCSS: true }) && (element.contains(hit) || around.includes(hit));
    return { x, y, width, height, seen, over: hit?.outerHTML.slice(0, 120) };
  })()`);
  assert.ok(spot.seen, `${find} is hidden or covered by ${spot.over}`);
  const { x, y } = spot;
  if (tab.touch)
    // Both at once: on a busy machine the pause between two steps would make it a long press
    await Promise.all([
      tab.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }),
      tab.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    ]);
  else
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
      await tab.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  return spot;
};
/** Replaces what is in the text box */
const fill = async (tab, find, text) => {
  await tap(tab, find);
  await tab.until(`document.activeElement === ${find}`, true);
  await tab.evaluate("document.activeElement.select()");
  if (text) await tab.send("Input.insertText", { text });
  else await press(tab, "Backspace", 8);
};
const byText = (selector, text) =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].find(element => element.innerText.trim() === ${JSON.stringify(text)} && element.checkVisibility())`;

module.exports = { byText, fill, fits, misfits, openTab, press, received, tap };
