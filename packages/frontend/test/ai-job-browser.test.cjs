// Run with: node --test packages/frontend/test/ai-job-browser.test.cjs (needs Chrome or Chromium)
// The page of an AI job in a real browser: progress that arrives by itself, retries and cancellations that are confirmed
// in place, with the keyboard as well, and a layout for phones and wide screens in both languages.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { skip, launchChrome } = require("./helpers/chrome.cjs");
const { JOB_ID, jobDetail, jobRoute, jobStatus, refused, startPhoneSite } = require("./helpers/phone-site.cjs");
const { byText, fits, openTab, press, received, tap } = require("./helpers/site-tab.cjs");
const options = { skip, timeout: 120000 };

const PAGE = `/ai/jobs/${JOB_ID}`;
const none = { state: "none", activated: 0 };
const working = (fields = {}) =>
  jobStatus({
    ...{ status: "running", phase: "develop", obligation: "solution", publication: none, canCancel: true },
    counters: { planned: 24, generated: null, qualified: null, models: 2, judges: 1 },
    milestones: ["admitted", "prepare", "develop"].map(phase => ({ phase, at: "2026-12-27T00:00:00.000Z" })),
    createdAt: new Date(Date.now() - 65000).toISOString(),
    ...fields
  });
const failed = (fields = {}) =>
  working({
    ...{ status: "failed", phase: "failed", obligation: "differential", blocker: "ambiguity", revision: 62 },
    counters: { planned: 24, generated: 8, qualified: null, models: 0, judges: 0 },
    resume: [{ mode: "continue" }, { mode: "repair", role: "std" }, { mode: "regenerate" }],
    ...fields
  });
const recordOf = status => {
  const detail = jobDetail(false);
  return {
    ...detail,
    revision: status.revision,
    summary: { ...detail.summary, state: status.status, revision: status.revision },
    errorCode: status.status === "failed" ? "OUTPUT_MISMATCH" : null,
    timeline: {
      entries: [
        { id: "s1", stage: "programs", step: "std", startedAt: status.createdAt, attempt: 1 },
        {
          ...{ id: "d1", parentId: "s1", scope: "dispatch", stage: "programs", step: "std", attempt: 1 },
          ...{ startedAt: status.createdAt, model: "a-provider/a-model-with-a-long-name", requests: 2 }
        }
      ],
      omitted: 0,
      legacyHistoryUnavailable: false
    }
  };
};

/** The page of a job that the test moves on: `state.job` is what the server knows */
async function open(t, job, { locale = "en_US", size = [390, 844], touch = true, answers = {} } = {}) {
  const state = { job, streams: [] };
  const [site, browser] = await Promise.all([
    startPhoneSite(t, {
      "ai/jobDetail": () => recordOf(state.job),
      [jobRoute()]: (_site, _body, query) =>
        Number(query.get("ifRevision")) === state.job.revision
          ? { version: 1, id: JOB_ID, revision: state.job.revision, unchanged: true }
          : state.job,
      [jobRoute("/events")]: (_site, _body, query) => response => {
        response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
        const send = (event, id, data) =>
          response.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        state.streams.push({ cursor: query.get("cursor"), send, end: () => response.end() });
        send("snapshot", state.job.cursor, state.job);
      },
      ...answers
    }),
    launchChrome(t)
  ]);
  const tab = await openTab(browser, site, locale, { touch });
  await tab.resize(...size, touch);
  await tab.open(site.origin + PAGE);
  tab.sees = text => tab.until(`document.getElementById("root").innerText.includes(${JSON.stringify(text)})`, true);
  tab.misses = text => tab.until(`document.getElementById("root").innerText.includes(${JSON.stringify(text)})`, false);
  const asked = (name, method) =>
    site.requests.filter(request => request.name === name && (!method || !!request.body === (method === "post")));
  return { tab, site, state, asked };
}

test("progress arrives by itself, without asking again and again", options, async t => {
  const { tab, state, asked } = await open(t, working());
  await tab.sees("Write programs");
  await tab.sees("Generation tasks 2 · Judge tasks 1");
  await tab.sees("Elapsed 1m");
  await tab.until(`document.querySelector('[aria-current="step"]').innerText.includes("Write programs")`, true);
  const [stream] = state.streams;
  const reads = asked(jobRoute()).length;
  const change = (id, count) => ({
    ...{ id: String(id), jobId: JOB_ID, createdAt: "2026-12-27T00:00:00.000Z" },
    payload: { version: 1, revision: 50, attempt: 1, kind: "progress", obligation: "final", count, total: 24 }
  });
  const qualify = (revision, cursor) => working({ phase: "qualify", obligation: "final", revision, cursor });
  state.job = qualify(50, "110");
  stream.send("snapshot", 110, state.job);
  for (let i = 1; i <= 9; i++) stream.send("change", 110 + i, change(110 + i, i));
  await tab.sees("Cases generated 9 / 24");
  await tab.until(
    `document.querySelector('[aria-current="step"]').innerText.includes("Generate and check cases")`,
    true
  );
  // Announced: what the job does now. Not each count.
  const said = `document.querySelector('[role="status"][aria-atomic]').innerText.replace(/\\s+/g, " ").trim()`;
  assert.equal(await tab.evaluate(said), "Running Final cases");

  state.job = working({
    ...{ status: "completed", phase: "completed", obligation: null, revision: 60, cursor: "130", canCancel: false },
    publication: { state: "active", activated: 24 },
    counters: { planned: 24, generated: 24, qualified: 24, models: 0, judges: 0 }
  });
  stream.send("snapshot", 130, state.job);
  await tab.sees("Cases in use 24");
  await tab.misses("Cancel job");
  assert.equal(await tab.evaluate(said), "Finished");
  assert.equal(asked(jobRoute()).length, reads, "no polls beside the connection");
  assert.equal(state.streams.length, 1);
  assert.deepEqual(await tab.evaluate("pageErrors"), []);
});

test("a connection that ends is opened again where it was, and lost access clears the page", options, async t => {
  let allowed = true;
  const { tab, state } = await open(t, working(), {
    answers: { [jobRoute()]: () => (allowed ? working({ cursor: "105" }) : refused(404)) }
  });
  await tab.sees("Running");
  await tab.until(`!!document.querySelector('[aria-current="step"]')`, true);
  state.streams[0].end();
  for (let i = 0; i < 100 && state.streams.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(state.streams[1].cursor, "105");
  allowed = false;
  state.streams[1].end();
  await tab.sees("This job is unavailable.");
  await tab.misses("Write programs");
  assert.equal(await tab.evaluate(`document.querySelectorAll("#root details").length`), 0);
});

test("a retry shows what it keeps and may cost, and starts once, when confirmed", options, async t => {
  const digest = "e".repeat(64);
  let tries = 0;
  const budget = { ...jobStatus().budget, generations: 28, maxTurns: 32 };
  const { tab, state, asked } = await open(t, failed({ budget }), {
    size: [1280, 800],
    touch: false,
    answers: {
      [jobRoute("/retry")]: (_site, body, query) => {
        if (!body)
          return {
            ...{ version: 1, id: JOB_ID, revision: state.job.revision, previewDigest: digest },
            choice: { mode: query.get("mode"), ...(query.get("role") ? { role: query.get("role") } : {}) },
            ...{ keep: ["generator", "validator"], repeat: ["solution", "qualification"] },
            requestMatch: "identical",
            approval: "review",
            paid: { minimum: 1, ordinary: 2, maximum: 5, uncertain: 1, resumable: 0, heldTokens: 4096 }
          };
        if (++tries === 1) {
          // The job has moved on since the preview
          state.job = failed({ revision: 63 });
          return refused(409, { error: "RETRY_PREVIEW_CHANGED", message: "RETRY_PREVIEW_CHANGED" });
        }
        state.job = working({ status: "queued", phase: "admitted", obligation: null, revision: 64 });
        return { version: 1, id: JOB_ID, revision: 64, queued: true, previewDigest: digest };
      }
    }
  });
  await tab.sees("Job failed");
  const focused = `document.activeElement.innerText || document.activeElement.value`;
  await tab.until(`!!${byText("button", "Review retry")}`, true);
  await tab.evaluate(`${byText("button", "Review retry")}.focus()`);
  await press(tab, " ", 32);
  await tab.sees("Expected new generations 1–2. Up to 5 with extra work.");
  await tab.sees("This repeats the rejected request");
  await tab.sees("Remaining generation allowance for this job is 4.");
  await tab.sees("Activation requires your approval");
  assert.equal(await tab.evaluate(focused), "Review before retrying");
  // Escape goes back to the button
  await press(tab, "Escape", 27);
  await tab.until(`!!${byText("button", "Confirm retry")}`, false);
  await tab.until(focused, "Review retry");
  // Another way of retrying, chosen from the list
  await tab.evaluate(`(() => {
    const select = document.querySelector('select[aria-label="Other options"]');
    select.value = "0";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await tab.sees("Generator, Input validator");
  const previews = asked(jobRoute("/retry"), "get");
  assert.equal(previews.length, 2);
  const confirm = byText("button", "Confirm retry");
  assert.equal(await tab.evaluate(`${confirm}.disabled`), true, "a request may have been billed");
  await tap(tab, `document.querySelector('section input[type="checkbox"]')`);
  await tab.until(`${confirm}.disabled`, false);
  await tap(tab, confirm);
  await tab.until(`!${confirm}?.classList.contains("loading")`, true);
  assert.equal(tries, 1);
  // Nothing was agreed to for the job as it is now
  await tab.until(`document.querySelector('section input[type="checkbox"]')?.checked`, false);
  await tab.until(`!${confirm} || ${confirm}.disabled`, true);
  await tab.evaluate(`dispatchEvent(new Event("focus"))`);
  await tap(tab, `document.querySelector('section input[type="checkbox"]')`);
  await tab.until(`${confirm}.disabled`, false);
  await tap(tab, confirm);
  await tab.sees("Queued");
  assert.equal(await tab.evaluate(`document.activeElement.getAttribute("role")`), "status");
  const sent = asked(jobRoute("/retry"), "post").map(({ body }) => body);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], { mode: "repair", role: "std", expectedRevision: 62, previewDigest: digest });
  assert.deepEqual(await tab.evaluate("pageErrors"), []);
});

test("a new way of scoring is confirmed only with the proposal in view", options, async t => {
  const digest = "e".repeat(64),
    proposal = "a".repeat(64);
  let readable = true,
    shown = "b".repeat(64);
  const { tab, state, asked } = await open(t, working(), {
    answers: {
      "ai/jobDetail": () => {
        if (!readable) return refused(500);
        const detail = recordOf(state.job);
        if (state.job.status !== "failed") return detail;
        const policy = { subtasks: [{ points: 100, scoringType: "Sum", dependencies: [] }], runSamples: true };
        const reasons = [{ code: "SUBTASK_COUNT", current: 2, proposed: 1 }];
        const scoringReview = { reasons, current: policy, proposed: policy, proposedDigest: shown };
        return {
          ...detail,
          job: { id: JOB_ID, action: "testdata", status: "failed", state: {}, result: { scoringReview } }
        };
      },
      [jobRoute("/retry")]: (_site, body, query) =>
        body
          ? { version: 1, id: JOB_ID, revision: 64, queued: true, previewDigest: digest }
          : {
              ...{ version: 1, id: JOB_ID, revision: state.job.revision, previewDigest: digest },
              ...{ choice: { mode: query.get("mode") }, keep: [], repeat: ["qualification"] },
              paid: { minimum: 0, ordinary: 0, maximum: 0, uncertain: 0, resumable: 0, heldTokens: 0 },
              proposedDigest: proposal
            }
    }
  });
  await tab.sees("Running");
  // The stream tells that the job has stopped; what it stopped for can't be read at the moment
  readable = false;
  state.job = failed({
    blocker: "review",
    obligation: "qualification",
    resume: [{ mode: "replace-scoring" }],
    cursor: "109"
  });
  state.streams[0].send("snapshot", "109", state.job);
  await tab.until(`!!${byText("button", "Approve new scoring")}`, true);
  await tab.evaluate(`${byText("button", "Approve new scoring")}.click()`);
  await tab.sees("Loading the proposed scoring. You can confirm once it's shown.");
  assert.equal(await tab.evaluate(`${byText("button", "Confirm retry")}.disabled`), true);
  readable = true;
  await tab.evaluate(`${byText("button", "Try again")}.click()`);
  await tab.sees("The problem has 2 subtasks; the statement describes 1.");
  // Another proposal than the one that would be confirmed counts no more than none
  assert.equal(await tab.evaluate(`${byText("button", "Confirm retry")}.disabled`), true);
  shown = proposal;
  await tab.evaluate(`${byText("button", "Try again")}.click()`);
  await tab.until(`${byText("button", "Confirm retry")}.disabled`, false);
  assert.equal(asked(jobRoute("/retry"), "post").length, 0);
});

test("a running job is cancelled after a question, by the attempt that is shown", options, async t => {
  const cancelled = attempt => {
    const cancellation = {
      ...{ state: "stopping", fence: 52, facts: ["requested", "stopping", "local-stopped"], provider: "pending" },
      ...{ remote: "expired", cleanup: false, settled: false }
    };
    const status = { status: "cancelled", phase: "cancelled", revision: 52, canCancel: false, attempt };
    return [working({ ...status, cancellation }), cancellation];
  };
  const { tab, state, site } = await open(t, working(), {
    answers: {
      // It has moved on meanwhile. Only another attempt is another decision.
      [jobRoute("/cancel")]: (_site, { attempt }) => {
        if (attempt !== state.job.attempt) return refused(409, { error: "STALE_ATTEMPT", message: "STALE_ATTEMPT" });
        const [job, cancellation] = cancelled(attempt);
        state.job = job;
        return { version: 1, id: JOB_ID, revision: 52, status: "cancelled", cancellation, publication: none };
      }
    }
  });
  await tab.until(`!!${byText("button", "Cancel job")}`, true);
  await tap(tab, byText("button", "Cancel job"));
  await tab.sees("Active data stays in use.");
  fits(await tab.settled(), "the question");
  await tap(tab, byText("button", "Back"));
  await tab.misses("Active data stays in use.");
  assert.ok(!site.requests.some(({ name }) => name === jobRoute("/cancel")));
  await tap(tab, byText("button", "Cancel job"));
  await tab.until(`!!${byText("button", "Confirm cancellation")}`, true);
  const { attempt } = state.job;
  state.job = working({ attempt: attempt + 1 });
  await tap(tab, byText("button", "Confirm cancellation"));
  await tab.sees("The job was started again. Review again.");
  await tab.until(`${byText("button", "Confirm cancellation")}?.disabled`, false);
  state.job = working({ attempt, revision: 51 });
  await tap(tab, byText("button", "Confirm cancellation"));
  await tab.sees("Stopping");
  await tab.sees("Judge lease expired without confirmation");
  await tab.sees("Waiting for the provider");
  await tab.sees("Usage pending");
  const sent = site.requests.filter(({ name }) => name === jobRoute("/cancel")).map(({ body }) => body);
  assert.deepEqual(
    sent.map(body => body.attempt),
    [attempt, attempt]
  );
  assert.ok(sent.every(body => body.expectedRevision >= 42));
});

test("a job that ended by itself needs no cancelling, and the page says so", options, async t => {
  const { tab, state } = await open(t, working(), {
    answers: {
      [jobRoute("/cancel")]: () => {
        state.job = failed();
        return refused(409, { error: "JOB_FINISHED", message: "JOB_FINISHED", publication: none });
      }
    }
  });
  await tab.until(`!!${byText("button", "Cancel job")}`, true);
  await tap(tab, byText("button", "Cancel job"));
  await tab.until(`!!${byText("button", "Confirm cancellation")}`, true);
  await tap(tab, byText("button", "Confirm cancellation"));
  await tab.sees("Job failed");
});

test(
  "the draft that a job creates can be opened before the rest is done, and after it has failed",
  options,
  async t => {
    for (const status of [working(), failed()]) {
      const record = recordOf(status);
      const problem = { id: 77, displayId: null, title: "New" };
      const summary = { ...record.summary, action: "import", problem };
      const { tab } = await open(t, status, { answers: { "ai/jobDetail": () => ({ ...record, summary }) } });
      await tab.sees("Open private draft");
      assert.equal(
        await tab.evaluate(
          `[...document.querySelectorAll("a")].find(a => a.innerText === "Open private draft").pathname`
        ),
        "/p/id/77"
      );
    }
  }
);

for (const [locale, texts] of [
  ["en_US", ["Job failed", "Review retry", "Checks", "Second solution"]],
  ["zh_CN", ["任务失败", "查看重试方案", "检查结果", "另一份解法"]]
])
  test(`every part of a failed job fits phones and wide screens (${locale})`, options, async t => {
    const { tab, site } = await open(t, failed(), { locale });
    for (const text of texts.slice(0, 3)) await tab.sees(text);
    await tab.evaluate(`document.querySelectorAll("#root details").forEach(element => (element.open = true))`);
    await received(site, ({ name }) => name === jobRoute("/artifacts"));
    await received(site, ({ name }) => name === jobRoute("/verification"));
    await tab.sees(texts[3]);
    await tab.evaluate(`document.querySelectorAll("#root details").forEach(element => (element.open = true))`);
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [844, 390],
      [720, 900],
      [721, 900],
      [1280, 800]
    ]) {
      await tab.resize(width, height);
      fits(await tab.settled(), `${width}x${height}`);
    }
    const shown = await tab.evaluate(`document.getElementById("root").innerText`);
    assert.doesNotMatch(shown, /undefined|null|NaN|\[object/);
    if (locale === "zh_CN") assert.doesNotMatch(shown, /\b(Checks|Saved files|Usage and|Revision|Review)\b/);
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
  });

test("a job that began with a link says where the statement was read", options, async t => {
  const link = "https://atcoder.jp/contests/abc300/tasks/abc300_a";
  const importOrigin = {
    ...{ judge: "atcoder", problemKey: "abc300/abc300_a", canonicalUrl: link },
    retrievedAt: "2026-12-29T16:00:00.000Z"
  };
  const status = working();
  const { tab } = await open(t, status, {
    answers: { "ai/jobDetail": () => ({ ...recordOf(status), importOrigin }) }
  });
  await tab.until(`document.body.innerText.includes("Statement read from AtCoder abc300/abc300_a")`, true);
  assert.deepEqual(
    await tab.evaluate(
      `[...document.links].filter(a => a.href === ${JSON.stringify(link)}).map(a => [a.target, a.rel])`
    ),
    [["_blank", "noopener noreferrer"]]
  );
  fits(await tab.settled(), "with its origin");
});

for (const locale of ["en_US", "zh_CN"])
  test("a private draft shows its blocked data and waiting tutorial " + locale, options, async t => {
    const status = failed({
      attempt: 2,
      action: "import",
      goal: "import",
      engine: "legacy",
      problemId: 12,
      dataWork: { metadata: ["translate", "tags"], tutorialWaiting: true, approval: "review" },
      authoringValidation: {
        version: 1,
        initialRejected: 1,
        programsRejected: 0,
        baselines: 0,
        history: [
          {
            stage: "initial_plan",
            role: "plan",
            attempt: 2,
            reason: "coverage_too_many",
            field: "coverage",
            index: 0,
            limit: 12,
            next: "review",
            remaining: 0
          }
        ]
      }
    });
    const detail = recordOf(status);
    detail.errorCode = "INVALID_TEST_PLAN";
    Object.assign(detail.summary, {
      action: "import",
      problem: { id: 12, displayId: null, title: "Private draft" },
      stage: { kind: "planning", step: "testdata.plan" }
    });
    const { tab } = await open(t, status, { locale, answers: { "ai/jobDetail": () => detail } });
    const zh = locale === "zh_CN";
    await tab.sees(zh ? "私有草稿已创建" : "Private draft created");
    await tab.sees(zh ? "题解正在等待测试数据" : "The tutorial is waiting for test data");
    await tab.sees(zh ? "覆盖项太多" : "Too many coverage entries");
    await tab.sees(zh ? "限制 12" : "Limit 12");
    assert(await tab.evaluate(`!!document.querySelector('a[href="/p/id/12"]')`));
    assert.deepEqual(await tab.evaluate("pageErrors"), []);
  });

test("selecting candidate approval refreshes the bound retry terms before queueing", options, async t => {
  const digest = "b".repeat(64);
  const { tab, state, asked } = await open(t, failed({ resume: [{ mode: "continue" }] }), {
    answers: {
      [jobRoute("/retry")]: (_site, body, query) => {
        if (body) {
          state.job = working({ status: "queued", phase: "admitted", obligation: null, revision: 63 });
          return { version: 1, id: JOB_ID, revision: 63, queued: true, previewDigest: digest };
        }
        const review = query.get("review") === "required";
        return {
          version: 1,
          id: JOB_ID,
          revision: 62,
          previewDigest: review ? digest : "a".repeat(64),
          choice: { mode: "continue", ...(review && { review: "required" }) },
          keep: [],
          repeat: ["generator"],
          canAddReview: true,
          approval: review ? "review" : "automatic",
          paid: { minimum: 1, ordinary: 1, maximum: 2, uncertain: 0, resumable: 0, heldTokens: 0 }
        };
      }
    }
  });
  await tab.sees("Job failed");
  await tap(tab, byText("button", "Review retry"));
  await tab.sees("Activation is automatic");
  await tab.misses("Remaining generation allowance");
  await tap(tab, `document.querySelector('section input[type="checkbox"]')`);
  await tab.sees("Activation requires your approval");
  assert.equal(asked(jobRoute("/retry"), "get").length, 2);
  assert.equal(asked(jobRoute("/retry"), "post").length, 0);
  await tap(tab, byText("button", "Confirm retry"));
  await tab.sees("Queued");
  assert.deepEqual(
    asked(jobRoute("/retry"), "post").map(r => r.body),
    [{ mode: "continue", review: "required", expectedRevision: 62, previewDigest: digest }]
  );
});
