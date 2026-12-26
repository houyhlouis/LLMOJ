// Run with: node --test packages/frontend/test/ai-review.test.cjs
// What an author decides about an AI job before it goes on: which files of an archive become public, how much work it
// may take, and whether generated test data replaces the present data. Real component code; widgets and the API are
// mocked.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { componentHarness } = require("./helpers/component-harness.cjs");

const JOB = "11111111-2222-4333-8444-555555555555";
const plain = value => JSON.parse(JSON.stringify(value));
/** The text of a tree, with the function components in it that have no state of their own */
const text = node => {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node !== "object") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node.type === "function") return text(node.type(node.props));
  const { label, children } = node.props ?? {};
  return [typeof label === "string" ? label : label?.content, text(children)].filter(Boolean).join(" ");
};
const named = name => node => node.type?.name === name;

/** The real module `./api` with these answers. A function gets the request, and may throw a refusal. */
function apiDeps(answers = {}, requests = []) {
  return {
    axios: {
      post: async (url, body) => {
        const method = url.replace(/^.*api\/ai\//, "");
        requests.push({ method, body: plain(body) });
        const answer = answers[method];
        return { status: 200, data: (typeof answer === "function" ? await answer(body) : answer) ?? {}, headers: {} };
      },
      isCancel: () => false
    },
    "@/utils/callApiWithFileUpload": { callApiWithFileUpload: async () => ({}) },
    "@/utils/session": { noteSessionEnded() {}, responseRequestId() {}, sessionHeaders: () => ({}) }
  };
}

const entry = (id, kind, archivePath, extra = {}) => ({
  id,
  kind,
  archivePath,
  filename: archivePath.split("/").at(-1),
  size: 100,
  selectable: kind === "public_attachment" || kind === "public_header",
  ...extra
});
const review = () => ({
  digest: "review-1",
  originalPrivate: true,
  entries: [
    entry("a", "public_attachment", "task/guide.pdf"),
    entry("b", "public_header", "grader.h"),
    entry("c", "private_helper", "task/checker.cpp"),
    entry("d", "validation_pair", "big/1.ans", { pairId: "1", role: "output" }),
    entry("e", "validation_pair", "big/1.in", { pairId: "1", role: "input" }),
    entry("f", "unknown", "notes/solution idea.txt"),
    entry("g", "public_attachment", "copy/guide.pdf", { selectable: false })
  ],
  skippedFiles: ["__MACOSX/task"]
});
const estimate = {
  min: 13,
  max: 18,
  ordinary: { min: 13, max: 13 },
  contingent: { min: 0, max: 5 },
  maximum: 18,
  contingencies: [
    { step: "testdata.checker", max: 1 },
    { step: "source", max: 4 }
  ]
};
const plan = attachmentReview => ({
  phases: [],
  sources: { kind: "markdown", attachment: !!attachmentReview },
  searchPolicy: "off",
  expectedCases: 20,
  estimatedGenerations: estimate,
  ...(attachmentReview ? { attachmentReview } : {})
});

function preflight(props = {}) {
  const confirmed = [];
  const h = componentHarness("pages/ai/AiImportPreflight.tsx", {
    component: "AiImportPreflight",
    deps: apiDeps(),
    props: {
      plan: plan(review()),
      pending: false,
      onConfirm: selection => confirmed.push(selection && plain(selection)),
      onCancel() {},
      ...props
    }
  });
  return {
    h,
    confirmed,
    list: () => h.all(named("AiAttachmentReviewList"))[0],
    text: () => text(h.all(named("Modal.Content"))[0]),
    start: () => h.find("Button", ({ primary }) => primary).props.onClick()
  };
}

test("nothing of an archive is public unless its author selects it, file by file", async () => {
  const page = preflight();
  assert.equal(page.list().props.selected.size, 0);
  assert.match(page.text(), /The original ZIP stays private/);
  assert.match(page.text(), /All files will stay private\./);
  page.start();
  assert.deepEqual(page.confirmed.pop(), { digest: "review-1", publicFileIds: [] });

  page.list().props.onSelect(new Set(["b", "a"]));
  await page.h.settle();
  assert.match(page.text(), /To be made public \(2\): guide\.pdf, grader\.h/);
  page.start();
  assert.deepEqual(page.confirmed.pop(), { digest: "review-1", publicFileIds: ["a", "b"] });

  // Whatever was selected, only a file that may be public is sent
  page.list().props.onSelect(new Set(["a", "c", "e", "f", "g"]));
  await page.h.settle();
  page.start();
  assert.deepEqual(page.confirmed.pop(), { digest: "review-1", publicFileIds: ["a"] });
});

test("private files are listed without a box to tick, and pairs stay together", () => {
  const selections = [];
  const h = componentHarness("pages/ai/AiAttachmentReview.tsx", {
    component: "AiAttachmentReviewList",
    deps: apiDeps(),
    props: { review: review(), selected: new Set(["b"]), disabled: false, onSelect: next => selections.push([...next]) }
  });
  const boxes = h.all(named("Checkbox"));
  assert.deepEqual(
    boxes.map(({ props }) => [props.label, props.checked]),
    [
      ["task/guide.pdf → guide.pdf (100 B)", false],
      ["grader.h (100 B)", true]
    ]
  );
  // Each box has its label: with an ID, Semantic UI ties the two together
  assert.equal(new Set(boxes.map(({ props }) => props.id)).size, 2);
  boxes[0].props.onChange(null, { checked: true });
  boxes[1].props.onChange(null, { checked: false });
  assert.deepEqual(selections, [["b", "a"], []]);
  assert.match(text(h.all(node => node.type === "fieldset")[1]), /may also be sent to the model/);
  assert.deepEqual(
    h.all(node => node.type === "details").map(text),
    [
      "Can't be made public (1) copy/guide.pdf → guide.pdf (100 B)",
      "Judging programs, kept private (1) task/checker.cpp → checker.cpp (100 B)",
      "Validation data, kept private (2) big/1.in → 1.in (100 B) + big/1.ans → 1.ans (100 B)",
      "Files of unknown purpose, kept private (1) notes/solution idea.txt → solution idea.txt (100 B)",
      "Files that aren't used (1) __MACOSX/task"
    ].map(line => line.replace(") ", ")"))
  );
});

test("an import without an archive, or from an older server, confirms without a selection", () => {
  const page = preflight({ plan: plan() });
  assert.equal(page.list(), undefined);
  page.start();
  assert.deepEqual(page.confirmed, [undefined]);
});

test("the estimate shows routine work, what may be added, and the most an attempt can take", () => {
  const shown = preflight().text();
  assert.match(shown, /Routine steps ?13/);
  assert.match(shown, /Added if needed ?0–5/);
  assert.match(shown, /Test data · Generate SPJ, up to 1/);
  assert.match(shown, /Find original problem, up to 4/);
  assert.match(shown, /At most, this attempt ?18/);
  // An older server tells only the range. The page doesn't make up the rest.
  const old = preflight({ plan: { ...plan(), estimatedGenerations: { min: 3, max: 5 } } }).text();
  assert.match(old, /Estimated model generations: 3–5/);
  assert.doesNotMatch(old, /Routine|At most/);
});

test("every step that an estimate or a retry names is readable in both languages", () => {
  const steps = [
    ...["import.extract", "import.file-io", "source", "source.review", "translate", "tags", "difficulty", "tutorial"],
    "tutorial.correct",
    ...["contract", "plan", "quality-plan", "field-repair", "make", "validator", "checker", "interactor", "manager"],
    ...["grader", "std", "small-make", "oracle", "alternative", "challenge", "compiler-fix", "repair", "publish"],
    ...["reference-validate", "validate-samples", "qualify", "generate-data"],
    ...["make", "validator", "std", "checker", "interactor", "manager", "grader"].map(role => `compile.${role}`)
  ].map(step => (/^(import|source|t|difficulty|compile)/.test(step) ? step : `testdata.${step}`));
  const h = componentHarness("pages/ai/AiEstimate.tsx", {
    component: "AiEstimateView",
    deps: apiDeps(),
    props: { estimate: { ...estimate, contingencies: steps.map(step => ({ step, max: 1 })) } }
  });
  for (const locale of ["en_US", "zh_CN"]) {
    h.state.locale = locale;
    h.render();
    const names = h.all(node => node.type === "li").map(text);
    assert.equal(new Set(names).size, steps.length);
    // An identifier that has no name is shown as it is: in lower case, or with a hyphen
    for (const name of names) assert.doesNotMatch(name, /^[a-z]|· [a-z]|[a-z]-(plan|io|fix|make|repair)\b/);
  }
});

// The import page

function importPage(answers) {
  const requests = [];
  let uploads = 0;
  const h = componentHarness("pages/ai/AiImportPage.tsx", {
    component: "AiImportPage",
    window: { addEventListener() {}, removeEventListener() {} },
    globals: {
      AbortController,
      File: class {
        constructor(parts, name) {
          Object.assign(this, { name, size: 100, type: "application/zip" });
        }
      }
    },
    deps: {
      ...apiDeps(answers, requests),
      "@/utils/callApiWithFileUpload": {
        async callApiWithFileUpload({ api }) {
          uploads++;
          await api({});
          return api({ uploadInfo: { uuid: "u" } });
        }
      },
      "@/utils/readBrowserFile": { readBrowserFile: async () => new ArrayBuffer(3) },
      "./AiJobs": { __esModule: true, default: { name: "AiJobs" } }
    }
  });
  const settle = async () => {
    for (let round = 0; round < 6; round++) await h.settle();
  };
  return {
    h,
    requests,
    settle,
    uploads: () => uploads,
    starts: () => requests.filter(({ method }) => method === "start").map(({ body }) => body),
    dialog: () => h.all(named("AiImportPreflight"))[0],
    error: () => h.all(node => named("Message")(node) && node.props.negative).map(text)[0],
    async prepare() {
      await h.settle();
      h.find("Form.TextArea").props.onChange(null, { value: "Add two numbers." });
      h.find("Form.Input", ({ id }) => id === "ai-import-attachment").props.onChange({
        currentTarget: { files: [{ name: "task.zip", size: 100, type: "application/zip" }], value: "x" }
      });
      await settle();
    },
    async press() {
      h.all(node => named("Button")(node) && node.props.primary)[0].props.onClick();
      await settle();
    }
  };
}
const upload = {
  prepareAttachment: () => ({ signedUploadRequest: {}, attachmentToken: `token-${Math.random()}` })
};

test("the selection goes with the start of the import, for exactly the archive that was shown", async () => {
  const page = importPage({ ...upload, importPreflight: plan(review()), start: { job: {} } });
  await page.prepare();
  await page.press();
  const selection = { digest: "review-1", publicFileIds: ["a"] };
  page.dialog().props.onConfirm(selection);
  await page.settle();
  const [preview] = page.requests.filter(({ method }) => method === "importPreflight");
  assert.equal(preview.body.attachmentSelection, undefined);
  assert.deepEqual(page.starts(), [{ ...preview.body, attachmentSelection: selection }]);
  assert.equal(page.dialog(), undefined);
});

test("an archive that isn't the one shown any more is reviewed again, with nothing selected", async () => {
  let previews = 0;
  const page = importPage({
    ...upload,
    importPreflight: () => plan({ ...review(), digest: `review-${++previews}` }),
    start: ({ attachmentSelection }) =>
      attachmentSelection.digest === "review-3" ? { job: {} } : { error: "ATTACHMENT_REVIEW_CHANGED" }
  });
  await page.prepare();
  await page.press();
  const keys = [];
  for (const digest of ["review-1", "review-2"]) {
    const dialog = page.dialog();
    keys.push(dialog.props.key);
    assert.equal(dialog.props.plan.attachmentReview.digest, digest);
    assert.equal(dialog.props.changed, digest !== "review-1");
    dialog.props.onConfirm({ digest, publicFileIds: ["a"] });
    await page.settle();
  }
  keys.push(page.dialog().props.key);
  // A new dialog each time, so what was selected in the last one is gone
  assert.equal(new Set(keys).size, 3);
  page.dialog().props.onConfirm({ digest: "review-3", publicFileIds: [] });
  await page.settle();
  assert.equal(page.starts().length, 3);
  assert.equal(page.dialog(), undefined);
  assert.equal(page.uploads(), 1);
});

test("an expired upload is made again. Other refusals are shown in the dialog that they are about.", async () => {
  let refusal = "INVALID_ATTACHMENT_TOKEN";
  const page = importPage({ ...upload, importPreflight: plan(review()), start: () => ({ error: refusal }) });
  await page.prepare();
  await page.press();
  page.dialog().props.onConfirm({ digest: "review-1", publicFileIds: [] });
  await page.settle();
  assert.equal(page.dialog(), undefined);
  assert.match(page.error(), /upload token is invalid or expired/);
  await page.press();
  assert.equal(page.uploads(), 2);

  refusal = "TOO_MANY_ACTIVE_JOBS";
  page.dialog().props.onConfirm({ digest: "review-1", publicFileIds: [] });
  await page.settle();
  assert.ok(page.dialog().props.error);
  assert.equal(page.error(), undefined);
  page.dialog().props.onCancel();
  await page.settle();
  assert.equal(page.dialog(), undefined);
  assert.equal(page.error(), undefined);
});

// Generated test data that waits for a decision

const comparisons = (status, counts = {}) => ({
  status,
  requested: 3,
  authorized: 3,
  completed: 3,
  failed: 0,
  skipped: 0,
  revoked: 0,
  running: 0,
  digest: "outcomes-1",
  canWaive: true,
  ...counts
});
const candidate = (values = {}) => ({
  state: "pending",
  digest: "candidate-1",
  createdAt: "2026-12-26T01:00:00.000Z",
  expiresAt: "2027-01-02T01:00:00.000Z",
  publication: { state: "pending", activated: 0 },
  cases: { added: 20, removed: 5, kept: 0 },
  referenceAgreement: { agreed: 20, total: 20 },
  rejectedPrograms: [],
  scoreChanges: { inspected: 3, changed: 0, rows: [] },
  comparisons: comparisons("complete"),
  cost: null,
  ...values
});

async function candidatePanel(answers) {
  const requests = [];
  let polling;
  const h = componentHarness("pages/ai/AiCandidatePanel.tsx", {
    user: true,
    component: "AiCandidatePanel",
    props: { jobId: JOB, onDecided() {} },
    deps: {
      ...apiDeps(answers, requests),
      "./AiJobMetrics": {},
      "@/utils/hooks/usePoll": {
        usePoll(run, deps, options) {
          polling = { run, deps, options };
          return () => void run(new AbortController().signal, false);
        }
      }
    }
  });
  const poll = first => polling.run(new AbortController().signal, first);
  await poll(true);
  const settle = async () => {
    for (let round = 0; round < 4; round++) await h.settle();
  };
  await settle();
  const button = name => h.all(node => named("Button")(node) && text(node) === name)[0];
  return {
    h,
    requests,
    settle,
    button,
    polling: () => polling,
    tick: async () => {
      await poll(false);
      await settle();
    },
    approve: () => button("Approve and activate"),
    dialog: () => h.all(named("WaiverDialog"))[0],
    text: () => text(h.all(named("Segment")))
  };
}

test("data can be approved when every requested comparison is complete, or none was requested", async () => {
  for (const [status, counts, approvable, shown] of [
    ["complete", {}, true, /No score or verdict changes in 3 completed comparisons/],
    [
      "none",
      { requested: 0, authorized: 0, completed: 0 },
      true,
      /No comparison with existing submissions was requested/
    ],
    ["running", { completed: 1, running: 2 }, false, /Comparing \(1 of 3 done\)/],
    ["incomplete", { completed: 2, failed: 1 }, false, /couldn't be completed, so this data can't simply be approved/]
  ]) {
    const panel = await candidatePanel({
      candidate: { candidate: candidate({ comparisons: comparisons(status, counts) }) }
    });
    assert.equal(!panel.approve().props.disabled, approvable, status);
    assert.match(panel.text(), shown);
    assert.equal(!!panel.button("Waive the incomplete comparisons…"), status === "incomplete");
  }
  // Without a completed comparison, "no changes" would be a guess
  const failed = await candidatePanel({
    candidate: { candidate: candidate({ comparisons: comparisons("incomplete", { completed: 0, failed: 3 }) }) }
  });
  assert.doesNotMatch(failed.text(), /No score or verdict changes/);
  assert.match(failed.text(), /failed 3/);
  // An older server doesn't tell about comparisons, and decides by itself
  const old = await candidatePanel({ candidate: { candidate: candidate({ comparisons: undefined }) } });
  assert.equal(old.approve().props.disabled, false);
  assert.match(old.text(), /Of 3 submissions you can inspect, 0 would change score/);
});

test("a waiver names the outcomes that were shown and the reason, and only who may manage the problem can give it", async () => {
  const incomplete = values =>
    candidate({ comparisons: comparisons("incomplete", { completed: 2, failed: 1, ...values }) });
  const other = await candidatePanel({ candidate: { candidate: incomplete({ canWaive: false }) } });
  assert.equal(other.button("Waive the incomplete comparisons…"), undefined);
  assert.match(other.text(), /who may manage the problem can waive them/);

  const panel = await candidatePanel({
    candidate: { candidate: incomplete() },
    approveCandidate: {
      candidate: candidate({
        state: "approved",
        publication: { state: "active", activated: 20 },
        comparisons: comparisons("waived", { completed: 2, failed: 1 })
      })
    }
  });
  panel.button("Waive the incomplete comparisons…").props.onClick();
  await panel.settle();
  const dialog = panel.dialog();
  assert.equal(dialog.props.comparisons.digest, "outcomes-1");
  dialog.props.onWaive("The worker failed. I checked the rule by hand.");
  await panel.settle();
  assert.deepEqual(panel.requests.find(({ method }) => method === "approveCandidate").body, {
    jobId: JOB,
    digest: "candidate-1",
    waiver: { digest: "outcomes-1", reason: "The worker failed. I checked the rule by hand." }
  });
  assert.match(panel.text(), /Approved, and used for judging now/);
  assert.match(panel.text(), /The incomplete comparisons were waived/);
  assert.equal(panel.approve(), undefined);
});

test("the waiver needs a reason, and says what isn't complete and what follows", () => {
  const waived = [];
  const h = componentHarness("pages/ai/AiCandidatePanel.tsx", {
    component: "WaiverDialog",
    deps: { ...apiDeps(), "./AiJobMetrics": {}, "@/utils/hooks/usePoll": {} },
    props: {
      comparisons: comparisons("incomplete", { completed: 0, failed: 1, revoked: 2 }),
      busy: false,
      error: "",
      onWaive: reason => waived.push(reason),
      onClose() {}
    }
  });
  const waive = () => h.find("Button", ({ negative }) => negative);
  assert.match(
    text(h.all(named("Modal.Content"))[0]),
    /1 failed, 2 no longer accessible to you.*judges submissions at once/
  );
  assert.equal(waive().props.disabled, true);
  h.find("Form.TextArea").props.onChange(null, { value: "   " });
  h.render();
  assert.equal(waive().props.disabled, true);
  h.find("Form.TextArea").props.onChange(null, { value: "  Checked by hand. " });
  h.render();
  waive().props.onClick();
  assert.deepEqual(waived, ["Checked by hand."]);
});

test("outcomes that changed in the meantime end the waiver, and are shown", async () => {
  let current = comparisons("incomplete", { completed: 2, failed: 1 });
  const panel = await candidatePanel({
    candidate: () => ({ candidate: candidate({ comparisons: current }) }),
    approveCandidate: { error: "CANDIDATE_COMPARISONS_CHANGED" }
  });
  panel.button("Waive the incomplete comparisons…").props.onClick();
  await panel.settle();
  current = comparisons("incomplete", { completed: 1, failed: 1, revoked: 1, digest: "outcomes-2" });
  panel.dialog().props.onWaive("Checked by hand.");
  await panel.settle();
  assert.equal(panel.dialog(), undefined);
  assert.match(panel.text(), /The comparison results have changed/);
  assert.match(panel.text(), /access revoked 1/);
  assert.equal(panel.requests.filter(({ method }) => method === "approveCandidate").length, 1);
});

test("nothing can be decided on a state that couldn't be read again; lost access hides it", async () => {
  let answer = () => ({ candidate: candidate() });
  const panel = await candidatePanel({ candidate: () => answer() });
  assert.equal(panel.approve().props.disabled, false);
  answer = () => ({ error: "INTERNAL_ERROR" });
  await panel.tick();
  assert.match(panel.text(), /couldn't be updated/);
  assert.equal(panel.approve().props.disabled, true);
  assert.equal(panel.button("Discard").props.disabled, true);
  answer = () => ({ candidate: candidate() });
  panel.button("Try again").props.onClick();
  await panel.settle();
  assert.equal(panel.approve().props.disabled, false);
  answer = () => ({ error: "PERMISSION_DENIED" });
  await panel.tick();
  assert.equal(panel.h.all(named("Segment")).length, 0);
  assert.equal(panel.h.all(named("Message")).length, 0);
});

test("a decided candidate is looked at again: data is replaced later, and access to submissions is lost", async () => {
  let current = candidate({
    state: "approved",
    publication: { state: "active", activated: 20 },
    scoreChanges: {
      ...{ inspected: 3, changed: 1 },
      rows: [
        { submissionId: 12, before: { status: "Accepted", score: 100 }, after: { status: "WrongAnswer", score: 0 } }
      ]
    }
  });
  const panel = await candidatePanel({ candidate: () => ({ candidate: current }) });
  assert.match(panel.text(), /used for judging now/);
  assert.match(panel.text(), /#12/);
  assert.equal(panel.polling().options.intervalMs, 30000, "less often than while it waits");
  current = candidate({
    state: "approved",
    publication: { state: "superseded", activated: 0 },
    comparisons: comparisons("incomplete", { completed: 2, revoked: 1 })
  });
  await panel.tick();
  assert.match(panel.text(), /replaced by other data since/);
  assert.doesNotMatch(panel.text(), /#12|used for judging now/);

  // Another state of the job, or of its data, is read at once
  const waiting = await candidatePanel({ candidate: { candidate: candidate() } });
  assert.equal(waiting.polling().options.intervalMs, 10000);
  // A job without a candidate isn't asked again and again
  const none = await candidatePanel({ candidate: { candidate: null } });
  await none.tick();
  await none.tick();
  assert.equal(none.requests.length, 1);
});

test("an approval of the past isn't shown as data in use", async () => {
  for (const [publication, shown] of [
    [{ state: "active", activated: 20 }, /Approved, and used for judging now/],
    [{ state: "superseded", activated: 0 }, /Approved, and replaced by other data since/],
    [{ state: "unknown", activated: null }, /· Approved(?!, )/],
    [undefined, /· Approved(?!, )/]
  ]) {
    const panel = await candidatePanel({ candidate: { candidate: candidate({ state: "approved", publication }) } });
    assert.match(panel.text(), shown);
  }
  const pending = await candidatePanel({ candidate: { candidate: candidate() } });
  assert.match(
    pending.text(),
    /Waiting for your approval until long 2027-01-02.*judging goes on with the present data/
  );
});
