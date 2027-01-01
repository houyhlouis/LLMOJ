// Run with: node --test packages/frontend/test/ai-import-browser.test.cjs (needs Chrome or Chromium)
// Importing a problem in a real browser: the material is sent once, every change of the work around it is estimated
// anew, and only what was shown last can be confirmed, once.
const assert = require("node:assert/strict");
const http = require("node:http");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { JOB_ID, LOST, refused, startPhoneSite } = require("./helpers/phone-site.cjs");
const { fits, openTab } = require("./helpers/site-tab.cjs");
const options = { skip, timeout: 120000 };

const HANDLE = "opaque-handle";
const entry = (id, kind, filename, extra) => ({
  ...{ id, kind, archivePath: `materials/${filename}`, filename, size: 1234, selectable: false },
  ...extra
});
const review = digest => ({
  digest,
  originalPrivate: true,
  entries: [
    entry("a", "public_attachment", "guide.pdf", { selectable: true }),
    entry("b", "private_helper", "checker.cpp"),
    entry("c", "validation_pair", "1.in", { pairId: "1", role: "input" }),
    entry("d", "validation_pair", "1.ans", { pairId: "1", role: "output" })
  ],
  skippedFiles: []
});

/** What the server says about a request, as ai.service.ts makes it */
function planOf(body, changes = {}) {
  const steps = body.metadataSteps ?? ["source", "translate", "tags", "difficulty"];
  const work = {
    import: [],
    metadata: steps,
    complete: [...steps, "testdata", ...(body.skipTutorial ? [] : ["tutorial"])]
  };
  const paid = body.goal === "import" ? 0 : 5;
  return {
    engine: "graph",
    phases: work[body.goal].map(action => ({ action, purpose: action, model: "a-provider/a-model", optional: false })),
    ...{ sources: { kind: "markdown", attachment: false }, extraction: "structured" },
    ...{ searchPolicy: body.goal === "import" ? "off" : "optional", expectedCases: body.count ?? 0 },
    estimatedGenerations: {
      ...{ ordinary: { min: paid, max: paid }, contingent: { min: 0, max: 0 }, maximum: paid, min: paid, max: paid },
      contingencies: []
    },
    ...{ materialHandle: HANDLE, materialExpiresAt: new Date(Date.now() + 9 * 60000).toISOString() },
    scopeDigest: Buffer.from(JSON.stringify([body.goal, steps, body.count, body.attachmentSelection ?? null]))
      .toString("hex")
      .padEnd(64, "0")
      .slice(-64),
    scope: {
      ...{ actions: ["import", ...work[body.goal]], requirements: ["UseAi", "ImportProblem", "CreateProblem"] },
      ...{ unavailable: [], optionalUnavailable: [], gaps: [] }
    },
    limits: { paused: false, jobRequests: 0, userDailyRequests: 200, userDailyTokens: 0, concurrentRequests: 4 },
    ...changes
  };
}

/** A storage server of its own, as the files go there directly */
async function storage(t) {
  const server = http.createServer((request, response) => {
    const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
    if (request.method === "OPTIONS") return response.writeHead(204, headers).end();
    server.received++;
    request.resume().on("end", () => response.writeHead(204, headers).end());
    return undefined;
  });
  server.received = 0;
  t.after(() => server.close());
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return server;
}

async function open(t, { answers = {}, locale = "en_US", size = [1200, 900], touch = false } = {}) {
  const files = await storage(t);
  const [site, browser] = await Promise.all([
    startPhoneSite(t, {
      "ai/jobsSummary": () => ({ jobs: [], nextCursor: null, revision: 1, unchanged: false, counts: {} }),
      "ai/prepareAttachment": () => ({
        signedUploadRequest: {
          ...{ uuid: "u", method: "POST", url: `http://127.0.0.1:${files.address().port}/` },
          ...{ extraFormData: {}, fileFieldName: "file" }
        },
        attachmentToken: "signed-token"
      }),
      "ai/v2/estimate": (_state, body) => planOf(body),
      "ai/v2/jobs": () => refused(201, { id: JOB_ID, revision: 1 }),
      ...answers
    }),
    launchChrome(t)
  ]);
  const tab = await openTab(browser, site, locale, { touch });
  await tab.resize(...size, touch);
  await tab.open(`${site.origin}/ai/import`);
  await tab.until(`!!document.getElementById("ai-import-markdown")`, true);
  tab.sees = text => tab.until(`document.body.innerText.includes(${JSON.stringify(text)})`, true);
  const button = name =>
    `[...document.querySelectorAll("button")].find(b => b.checkVisibility() && b.innerText.trim() === ${JSON.stringify(name)})`;
  tab.off = name => `(!${button(name)} || ${button(name)}.disabled)`;
  tab.isOff = name => tab.evaluate(tab.off(name));
  tab.click = async name => {
    await tab.until(`!!${button(name)} && !${button(name)}.disabled`, true);
    await tab.evaluate(`${button(name)}.click()`);
  };
  tab.pick = async name => {
    const box = `[...document.querySelectorAll("label")].find(l => l.innerText.trim().startsWith(${JSON.stringify(name)}))`;
    await tab.until(`!!${box}`, true);
    await tab.evaluate(`${box}.click()`);
  };
  tab.write = text =>
    tab.evaluate(`{
      const field = document.getElementById("ai-import-markdown");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, ${JSON.stringify(text)});
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
  tab.attach = (id, name) =>
    tab.evaluate(`{
      const input = document.getElementById(${JSON.stringify(id)}), files = new DataTransfer();
      files.items.add(new File(["PK"], ${JSON.stringify(name)}, { type: "application/zip" }));
      input.files = files.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }`);
  const sent = name => site.requests.filter(request => request.name === name).map(({ body }) => body);
  return { tab, site, sent, files };
}
const STARTED = `/ai/jobs/${JOB_ID}`;

test("a statement becomes a private draft after one look at what that means", options, async t => {
  const { tab, sent } = await open(t);
  // Each field says what it's for
  for (const name of ["Statement file", "Statement", "Attachment ZIP (optional, up to 64 MiB)", "Problem type"])
    assert.equal(
      await tab.evaluate(
        `[...document.querySelectorAll("form label")].some(l => l.innerText.trim() === ${JSON.stringify(name)} && l.checkVisibility())`
      ),
      true,
      name
    );
  assert.equal(await tab.isOff("Check and preview"), true);
  await tab.write("# Sum\n\nAdd a and b.");
  await tab.click("Check and preview");
  await tab.sees("Statement recognized. No extraction call needed.");
  await tab.sees("No model generation needed");
  await tab.sees("Draft stays private · Upload valid until");
  assert.equal(await tab.evaluate("document.activeElement.innerText.trim()"), "Selected work");
  assert.equal(sent("ai/v2/jobs").length, 0);
  await tab.click("Create private draft");
  await tab.until("location.pathname", STARTED);
  assert.deepEqual(sent("ai/v2/estimate"), [{ goal: "import", markdown: "# Sum\n\nAdd a and b." }]);
  const [{ clientOperationId, ...body }] = sent("ai/v2/jobs");
  assert.match(clientOperationId, /^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  assert.deepEqual(body, {
    ...{ goal: "import", materialHandle: HANDLE, expectedOwnerId: 7 },
    scopeDigest: planOf({ goal: "import" }).scopeDigest
  });
});

test(
  "another choice is estimated without sending the files again, and only the last one can be confirmed",
  options,
  async t => {
    const waiting = [];
    let hold = false;
    const { tab, sent, files } = await open(t, {
      answers: {
        "ai/v2/estimate": async (_state, body) => {
          if (hold) await new Promise(resolve => waiting.push(resolve));
          return planOf(body, {
            attachmentReview: review("review-1"),
            sources: { kind: "markdown", attachment: true }
          });
        }
      }
    });
    await tab.write("Add two numbers.");
    await tab.attach("ai-import-attachment", "materials.zip");
    await tab.sees("materials.zip");
    await tab.click("Check and preview");
    await tab.sees("All files will stay private.");
    assert.equal(
      await tab.evaluate(`document.querySelectorAll(".ui.checkbox input").length`),
      1,
      "one can be released"
    );
    await tab.pick("Complete metadata");
    await tab.sees("Complete metadata: Fill missing translation, Add tags, Estimate difficulty");
    hold = true;
    await tab.pick("Add tags");
    for (let i = 0; i < 60 && !waiting.length; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await tab.isOff("Start metadata work"), true, "not what was shown any more");
    hold = false;
    await tab.pick("materials/guide.pdf");
    await tab.sees("To be made public (1): guide.pdf");
    // The answer to the earlier choice comes late, and changes nothing
    waiting.forEach(resolve => resolve());
    await tab.click("Start metadata work");
    await tab.until("location.pathname", STARTED);
    const estimates = sent("ai/v2/estimate");
    assert.equal(estimates.filter(body => body.markdown || body.attachmentToken).length, 1, "the material goes once");
    assert.equal(files.received, 1);
    const [body] = sent("ai/v2/jobs");
    const last = {
      ...{ goal: "metadata", metadataSteps: ["source", "translate", "difficulty"] },
      attachmentSelection: { digest: "review-1", publicFileIds: ["a"] }
    };
    assert.deepEqual(
      [body.goal, body.metadataSteps, body.attachmentSelection, body.markdown, body.attachmentToken],
      [last.goal, last.metadataSteps, last.attachmentSelection, undefined, undefined]
    );
    assert.equal(body.scopeDigest, planOf(last).scopeDigest);
  }
);

test("a package brings its own statement, and a lost answer never makes a second problem", options, async t => {
  let lost = true;
  const { tab, sent } = await open(t, {
    answers: { "ai/v2/jobs": () => (lost ? LOST : refused(201, { id: JOB_ID, revision: 1 })) }
  });
  await tab.pick("Site problem package");
  await tab.attach("ai-import-package", "problem.zip");
  await tab.sees("problem.zip");
  await tab.pick("Complete authoring");
  await tab.click("Check and preview");
  await tab.sees("Tutorial");
  await tab.click("Start authoring");
  await tab.sees("The job may have started. Avoid creating a duplicate.");
  assert.equal(await tab.isOff("Start authoring"), true);
  lost = false;
  await tab.click("Retry the same request");
  await tab.until("location.pathname", STARTED);
  assert.deepEqual(sent("ai/v2/estimate")[0], { goal: "complete", count: 20, attachmentToken: "signed-token" });
  assert.equal(new Set(sent("ai/v2/jobs").map(body => JSON.stringify(body))).size, 1);
});

test("missing rights and work that can't be done are named, and block the start", options, async t => {
  const { tab, sent } = await open(t, {
    answers: {
      "ai/v2/estimate": (_state, body) => {
        const plan = planOf(body);
        if (body.goal === "import") return plan;
        Object.assign(plan.scope, {
          ...{ unavailable: ["ManageProblemTags"], optionalUnavailable: ["source"] },
          gaps: ["TUTORIAL_CORRECTION_UNAVAILABLE"]
        });
        return { ...plan, searchPolicy: "optional" };
      }
    }
  });
  await tab.write("Add two numbers.");
  await tab.pick("Complete authoring");
  await tab.click("Check and preview");
  await tab.sees("Missing permissions: Manage tags");
  await tab.sees("Verify and activate a compatible reference program first.");
  await tab.sees("Search is unavailable. Source lookup will be skipped.");
  assert.equal(await tab.isOff("Start authoring"), true);
  await tab.click("Change scope");
  await tab.pick("Private draft only");
  await tab.click("Create private draft");
  await tab.until("location.pathname", STARTED);
  assert.equal(sent("ai/v2/jobs").length, 1);
});

test("what the server has dropped is sent again after another look, with the text still there", options, async t => {
  let dropped = false;
  const { tab, sent } = await open(t, {
    answers: {
      "ai/v2/jobs": () => {
        if (dropped) return refused(201, { id: JOB_ID, revision: 1 });
        dropped = true;
        return refused(400, { statusCode: 400, error: "INVALID_IMPORT_MATERIAL", requestId: JOB_ID });
      }
    }
  });
  await tab.write("Add two numbers.");
  await tab.click("Check and preview");
  await tab.click("Create private draft");
  await tab.sees("Upload expired. Upload again.");
  assert.equal(await tab.evaluate(`document.body.innerText.includes("internal text")`), false);
  assert.equal(await tab.evaluate(`document.getElementById("ai-import-markdown").value`), "Add two numbers.");
  await tab.click("Check and preview");
  await tab.click("Create private draft");
  await tab.until("location.pathname", STARTED);
  assert.equal(sent("ai/v2/estimate").filter(({ markdown }) => markdown).length, 2);
  const [first, second] = sent("ai/v2/jobs");
  assert.notEqual(first.clientOperationId, second.clientOperationId);
});

test("nothing starts with a statement that is being replaced", options, async t => {
  const { tab, sent } = await open(t);
  await tab.write("Add two numbers.");
  await tab.click("Check and preview");
  await tab.until(`!${tab.off("Create private draft")}`, true);
  // A large file takes its time
  await tab.evaluate(`{
    const read = FileReader.prototype.readAsText;
    FileReader.prototype.readAsText = function (...args) { window.finishReading = () => read.apply(this, args); };
    const input = document.getElementById("ai-import-statement"), files = new DataTransfer();
    files.items.add(new File(["Multiply two numbers."], "new.md", { type: "text/markdown" }));
    input.files = files.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }`);
  await tab.until(tab.off("Create private draft"), true);
  await tab.evaluate("finishReading()");
  await tab.until(`document.getElementById("ai-import-markdown").value`, "Multiply two numbers.");
  assert.equal(await tab.evaluate(tab.off("Create private draft")), true, "it has to be looked at first");
  assert.equal(sent("ai/v2/jobs").length, 0);
  await tab.click("Check and preview");
  await tab.click("Create private draft");
  await tab.until("location.pathname", STARTED);
  assert.deepEqual(
    sent("ai/v2/estimate").map(({ markdown }) => markdown),
    ["Add two numbers.", "Multiply two numbers."]
  );
});

test("in the editor, work is about the statement on the page, and waits for changes to be saved", options, async t => {
  const { tab, site, sent } = await open(t, {
    answers: {
      "ai/v2/estimate": (_state, body) => {
        const { sources, extraction, materialHandle, materialExpiresAt, ...plan } = planOf({
          ...body,
          goal: "metadata"
        });
        return { ...plan, expectedRevision: body.expectedRevision };
      }
    }
  });
  await tab.open(`${site.origin}/p/1001/edit`);
  await tab.click("Translate statement");
  await tab.until(`!${tab.off("Start translating")}`, true);
  const [{ expectedRevision }] = sent("ai/v2/estimate");
  assert.ok(expectedRevision);
  await tab.evaluate(`{
    const field = [...document.querySelectorAll("textarea")].find(f => f.checkVisibility() && f.value);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, field.value + " Changed.");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }`);
  await tab.sees("Save the problem first.");
  await tab.until(tab.off("Start translating"), true);
  assert.equal(sent("ai/v2/jobs").length, 0);
});

test("work on an existing problem is about the statement that was shown", options, async t => {
  let revision = "1.aaaa",
    changed = false;
  const { tab, site, sent } = await open(t, {
    answers: {
      "ai/v2/estimate": (_state, body) => {
        const { sources, extraction, materialHandle, materialExpiresAt, ...plan } = planOf({
          ...body,
          goal: "metadata"
        });
        return { ...plan, expectedRevision: revision, scope: { ...plan.scope, actions: ["translate"] } };
      },
      "ai/v2/jobs": () => {
        if (changed) return refused(201, { id: JOB_ID, revision: 1 });
        changed = true;
        revision = "2.bbbb";
        return refused(409, { statusCode: 409, error: "PROBLEM_CHANGED_DURING_AI", requestId: JOB_ID });
      }
    }
  });
  await tab.open(`${site.origin}/p/1001/files`);
  await tab.click("Translate statement");
  await tab.sees("Selected work");
  await tab.pick("Review suggestions only: Chinese statement");
  await tab.click("Start translating");
  await tab.sees("The statement changed. Refresh and retry.");
  assert.equal(sent("ai/v2/jobs").length, 1, "nothing goes on by itself");
  await tab.click("Start translating");
  await tab.until("location.pathname", STARTED);
  const review = { goal: "translate", translationTarget: "zh_CN", translationMode: "review" };
  assert.deepEqual(sent("ai/v2/estimate")[0], { goal: "translate", problemId: 1 });
  assert.deepEqual(
    sent("ai/v2/jobs").map(({ clientOperationId, scopeDigest, ...body }) => body),
    ["1.aaaa", "2.bbbb"].map(expectedRevision => ({ ...review, problemId: 1, expectedRevision, expectedOwnerId: 7 }))
  );
  assert.equal(sent("ai/start").length, 0);
});

for (const outcome of ["an answer", "a refusal"])
  test(
    `going back to what was shown keeps it, whatever ${outcome} to the other choice brings later`,
    options,
    async t => {
      const waiting = [];
      const { tab, sent } = await open(t, {
        answers: {
          "ai/v2/estimate": async (_state, body) => {
            if (body.goal !== "metadata") return planOf(body);
            await new Promise(resolve => waiting.push(resolve));
            return outcome === "an answer" ? planOf(body) : refused(400, { error: "LLM_NOT_CONFIGURED" });
          }
        }
      });
      await tab.write("Add two numbers.");
      await tab.click("Check and preview");
      await tab.sees("No model generation needed");
      await tab.pick("Complete metadata");
      for (let i = 0; i < 80 && !waiting.length; i++) await new Promise(resolve => setTimeout(resolve, 50));
      await tab.pick("Private draft only");
      waiting.forEach(resolve => resolve());
      await new Promise(resolve => setTimeout(resolve, 700));
      assert.equal(await tab.isOff("Create private draft"), false);
      assert.equal(await tab.evaluate(`document.body.innerText.includes("Configure an LLM")`), false);
      await tab.click("Create private draft");
      await tab.until("location.pathname", STARTED);
      assert.equal(sent("ai/v2/estimate").filter(body => body.markdown).length, 1, "sent once");
    }
  );

const LINK = "https://atcoder.jp/contests/abc300/tasks/abc300_a";
/** A statement that was read from a link, with everything that is easy to lose in a preview */
const urlReview = (changes = {}) => ({
  ...{ judge: "atcoder", problemKey: "abc300/abc300_a", canonicalUrl: LINK, retrievedAt: "2026-12-29T16:00:00.000Z" },
  ...{ resourceLabels: { time: "2 sec", memory: "1024 MiB" }, statementDigest: "a".repeat(64), sourceTags: [] },
  statement: {
    problemType: "Traditional",
    localizedContents: [
      {
        ...{ locale: "en_US", title: "Choice of numbers" },
        contentSections: [
          { type: "Text", sectionTitle: "Description", text: "Find $A+B$. ![far away](https://images.example/1.png)" },
          { type: "Text", sectionTitle: "Input", text: "```\nN A B\n```" },
          { type: "Text", sectionTitle: "Output", text: "Print the index." },
          { type: "Sample", sectionTitle: "Sample 1", sampleId: 0, text: "The second choice is right." },
          { type: "Sample", sectionTitle: "Sample 2", sampleId: 1, text: "" },
          { type: "Text", sectionTitle: "Constraints", text: `- $1 \\le N$ ${"x".repeat(90)}` }
        ]
      }
    ],
    samples: [
      { inputData: "3 125 175\n200 300 400\n", outputData: "2\n" },
      { inputData: "0  \n\n1", outputData: "" }
    ],
    judgeInfo: { timeLimit: 2000, memoryLimit: 1024, fileIo: null }
  },
  ...changes
});
const urlPlan = (body, changes) =>
  planOf(body, { sources: { kind: "url", attachment: false }, urlReview: urlReview(), ...changes });
async function openLink(t, { answers, words = ["Problem URL"], ...settings } = {}) {
  const page = await open(t, {
    ...settings,
    answers: { "ai/v2/estimate": (_state, body) => urlPlan(body), ...answers }
  });
  const { tab } = page;
  await tab.pick(words[0]);
  await tab.until(`!!document.getElementById("ai-import-url")`, true);
  tab.link = value =>
    tab.evaluate(`{
      const field = document.getElementById("ai-import-url");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
  return page;
}

test("a problem link is read once, shown completely, and becomes exactly that draft", options, async t => {
  const { tab, sent } = await openLink(t);
  await tab.sees("Supported: AtCoder, Luogu.");
  // Neither the fields of the other sources nor a type to choose
  assert.equal(await tab.evaluate(`!!document.getElementById("ai-import-type")`), false);
  await tab.link(LINK);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(sent("ai/v2/estimate").length, 0, "writing a link asks for nothing");
  await tab.click("Check and preview");
  for (const text of ["Choice of numbers", "AtCoder abc300/abc300_a", "2,000 ms (2 sec)", "1,024 MiB (1024 MiB)"])
    await tab.sees(text);
  for (const text of [
    "Standard input and output",
    "Only this page was read. No web search was made.",
    "Preview valid until"
  ])
    await tab.sees(text);
  await tab.evaluate(`document.querySelectorAll("details").forEach(section => (section.open = true))`);
  await tab.sees("The second choice is right.");
  const shown = await tab.evaluate(`({
    samples: [...document.querySelectorAll("pre[role=region]")].map(e => e.textContent),
    notes: [...document.querySelectorAll("h5")].map(e => e.innerText.trim()),
    images: [...document.images].filter(e => e.src.includes("images.example")).length,
    source: [...document.links].filter(e => e.href === ${JSON.stringify(LINK)}).map(e => [e.target, e.rel])
  })`);
  assert.deepEqual(shown.samples, ["3 125 175\n200 300 400\n", "2\n", "0  \n\n1"]);
  assert.deepEqual(shown.notes, [
    ...["Input 1", "Output 1", "Input 2 (no line break at the end; spaces at the end of a line)", "Output 2 (empty)"]
  ]);
  assert.equal(shown.images, 0, "nothing is loaded from elsewhere");
  assert.deepEqual(shown.source, [["_blank", "noopener noreferrer"]]);
  // Other work keeps what was read, and doesn't read it again
  await tab.pick("Complete metadata");
  await tab.click("Start metadata work");
  await tab.until("location.pathname", STARTED);
  const [first, ...later] = sent("ai/v2/estimate");
  assert.deepEqual(first, { goal: "import", problemUrl: LINK });
  assert.ok(later.length > 0);
  for (const body of [...later, ...sent("ai/v2/jobs")])
    assert.deepEqual([body.problemUrl, body.materialHandle, body.goal], [undefined, HANDLE, "metadata"]);
  assert.deepEqual(await tab.evaluate("pageErrors"), []);
});

test("a changed or cancelled link leaves nothing behind, however late its answer comes", options, async t => {
  const waiting = [];
  const { tab, site, sent } = await openLink(t, {
    answers: {
      "ai/v2/estimate": async (_state, body) => {
        if (body.problemUrl !== LINK) await new Promise(resolve => waiting.push(resolve));
        return urlPlan(body, body.problemUrl === LINK ? {} : { urlReview: urlReview({ problemKey: "too/late" }) });
      }
    }
  });
  const arrived = async count => {
    for (let i = 0; i < 80 && waiting.length < count; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(waiting.length, count);
  };
  await tab.link(`${LINK}?slow=1`);
  await tab.click("Check and preview");
  await tab.sees("Retrieving and checking the problem…");
  await arrived(1);
  await tab.click("Cancel");
  await tab.until(`!document.body.innerText.includes("Retrieving and checking")`, true);
  for (let i = 0; i < 40 && !site.requests.some(request => request.givenUp); i++)
    await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(site.requests.filter(({ name, givenUp }) => name === "ai/v2/estimate" && givenUp).length, 1);
  assert.equal(await tab.isOff("Check and preview"), false, "it can be asked for again");
  await tab.click("Check and preview");
  await arrived(2);
  // Writing another link while the first is still being read ends that as well
  await tab.link(LINK);
  await tab.until(`!document.body.innerText.includes("Retrieving and checking")`, true);
  waiting.forEach(resolve => resolve());
  await tab.click("Check and preview");
  await tab.sees("AtCoder abc300/abc300_a");
  assert.equal(await tab.evaluate(`document.body.innerText.includes("too/late")`), false);
  // The other source: the preview is gone, and the link is still there on return
  await tab.pick("Text or image");
  await tab.until(tab.off("Create private draft"), true);
  await tab.pick("Problem URL");
  assert.equal(await tab.evaluate(`document.getElementById("ai-import-url").value`), LINK);
  assert.equal(await tab.isOff("Create private draft"), true, "it has to be looked at again");
  assert.equal(sent("ai/v2/jobs").length, 0);
});

test("a refused link says why, and what can be done instead", options, async t => {
  let answer = refused(400, { error: "URL_INCOMPLETE", message: "URL_INCOMPLETE", reason: "sample_output", sample: 2 });
  const { tab, sent } = await openLink(t, { answers: { "ai/v2/estimate": () => answer } });
  await tab.link(LINK);
  await tab.click("Check and preview");
  await tab.sees("Sample 2 has no matching output.");
  assert.equal(await tab.isOff("Create private draft"), true);
  await tab.click("Use text or image");
  await tab.until(`document.activeElement.id`, "ai-import-markdown");
  await tab.pick("Problem URL");
  answer = refused(429, { error: "URL_RATE_LIMITED", message: "URL_RATE_LIMITED", reason: "upstream", retryAfter: 2 });
  await tab.click("Check and preview");
  await tab.sees("Try again in 2 seconds.");
  assert.equal(await tab.isOff("Check and preview"), true, "not before the time is over");
  answer = refused(400, { error: "URL_ACCESS_DENIED", message: "URL_ACCESS_DENIED", reason: "blocked" });
  await tab.click("Check and preview");
  await tab.sees("The judge blocks automated retrieval of this page.");
  assert.equal(await tab.evaluate(`document.getElementById("ai-import-url").value`), LINK);
  assert.equal(sent("ai/v2/estimate").length, 3, "nothing is repeated by itself");
});

test("an expired preview is fetched again only when somebody asks for it", options, async t => {
  let kept = 2500;
  const { tab, sent } = await openLink(t, {
    answers: {
      "ai/v2/estimate": (_state, body) =>
        urlPlan(body, { materialExpiresAt: new Date(Date.now() + kept).toISOString() })
    }
  });
  await tab.link(LINK);
  await tab.click("Check and preview");
  await tab.sees("Choice of numbers");
  await tab.sees("The preview expired. Fetch the page again and review it once more.");
  assert.equal(await tab.isOff("Create private draft"), true);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(sent("ai/v2/estimate").length, 1);
  kept = 60000;
  await tab.click("Fetch again");
  await tab.click("Create private draft");
  await tab.until("location.pathname", STARTED);
});

for (const [locale, words] of [
  ["en_US", { link: "Problem URL", check: "Check and preview", start: "Create private draft" }],
  ["zh_CN", { link: "题目链接", check: "检查并预览", start: "创建私有草稿" }]
])
  test(`a problem read from its link fits a phone, in ${locale}`, options, async t => {
    const { tab } = await openLink(t, { locale, words: [words.link], size: [360, 740], touch: true });
    fits(await tab.settled(), `${locale}: empty`);
    await tab.link(LINK);
    await tab.click(words.check);
    await tab.sees("Choice of numbers");
    await tab.evaluate(`document.querySelectorAll("details").forEach(section => (section.open = true))`);
    fits(await tab.settled(), `${locale}: review`);
    assert.equal(await tab.isOff(words.start), false);
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
  });

for (const [locale, words] of [
  ["en_US", { check: "Check and preview", complete: "Complete authoring", start: "Start authoring" }],
  ["zh_CN", { check: "检查并预览", complete: "完成出题", start: "开始出题" }]
])
  test(`the whole page fits a phone, with its one action in reach, in ${locale}`, options, async t => {
    const { tab } = await open(t, {
      ...{ locale, size: [360, 740], touch: true },
      answers: {
        "ai/v2/estimate": (_state, body) => planOf(body, { attachmentReview: review("review-1") })
      }
    });
    fits(await tab.settled(), `${locale}: empty`);
    await tab.write("Add two numbers.");
    await tab.pick(words.complete);
    await tab.click(words.check);
    await tab.until(`!!document.getElementById("ai-attachment-review")`, true);
    await tab.evaluate(`document.querySelectorAll("details").forEach(section => (section.open = true))`);
    fits(await tab.settled(), `${locale}: review`);
    const place = await tab.evaluate(`(() => {
      document.getElementById("ai-attachment-review").scrollIntoView();
      const button = [...document.querySelectorAll("button")].find(b => b.innerText.trim() === ${JSON.stringify(words.start)});
      const { top, bottom } = button.getBoundingClientRect();
      return top > 0 && bottom <= innerHeight;
    })()`);
    assert.equal(place, true);
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
  });

test("Separate simulator inputs require a fresh linked interface approval on a phone", options, async t => {
  const { tab, sent } = await openLink(t, {
    answers: {
      "ai/v2/estimate": (_state, body) => {
        const review = urlReview();
        review.review = { attachments: ["hack.zip"], samples: "dialogue", missing:["samples"] };
        review.statement.problemType = "Interaction";
        review.statement.samples = [];
        review.statement.localizedContents[0].contentSections = review.statement.localizedContents[0].contentSections.slice(0, 1);
        const view = urlPlan(body, {
          urlReview:review,
          judging:{ type:"Interaction", adapter:"apio-hack", comparison:"protocol", scoring:"GroupMin",
            samples:"dialogue", publicInterface: { headers:[{name:"hack.h"}],functions:[
              {owner:"contestant",signature:"int hack()"},
              {owner:"grader",signature:"long long collisions(std::vector<long long> x)"}
            ]}, cost:{maximum:1000000}, gaps:[] }
        });
        if(!body.judgeReview?.confirmed) view.scope.gaps = ["AI_ATTACHMENT_CONFIRMATION_REQUIRED"];
        return view;
      }
    }
  });
  await tab.link(LINK);
  await tab.pick("Complete authoring");
  await tab.click("Check and preview");
  await tab.sees("hack.zip");
  await tab.sees("int hack()");
  await tab.sees("1,000,000");
  assert.equal(await tab.isOff("Start authoring"), true);
  await tab.evaluate(`{
    const field = document.querySelector('[name="judge-samples"]');
    field.value = "fixture";
    field.dispatchEvent(new Event("change", {bubbles:true}));
  }`);
  await tab.sees("Enter separate simulator input");
  const fill = value => tab.evaluate(`{
    const field = document.querySelector('[name="judge-fixture"]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event("input",{bubbles:true}));
  }`);
  const approve = () => tab.evaluate(`document.querySelector('[name="judge-confirmed"]').click()`);
  await fill("1\n5\n");
  await approve();
  await tab.until(`!!document.querySelector('[name="judge-confirmed"]:checked')`,true);
  await fill("2\n5\n2\n");
  await tab.until(`!!document.querySelector('[name="judge-confirmed"]:checked')`,false);
  assert.equal(await tab.isOff("Start authoring"), true);
  fits(await tab.settled(), "linked grader");
  await approve();
  await tab.click("Start authoring");
  await tab.until("location.pathname", STARTED);
  const [body] = sent("ai/v2/jobs");
  assert.equal(body.materialHandle,HANDLE);
  assert.deepEqual(body.judgeReview,{sourceDigest:"a".repeat(64),samples:"fixture",fixture:"2\n5\n2\n",confirmed:true});
  assert.equal(sent("ai/v2/estimate").filter(row=>row.problemUrl).length,1);
  assert.deepEqual(await tab.evaluate("pageErrors"),[]);
});
