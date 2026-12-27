// Run with: node --test packages/frontend/test/page-requests.test.cjs
// Pages give up the requests they no longer need: a search that another one replaces, and the refreshes of a page that
// is left. A slow server gets one refresh at a time, not one every few seconds. The real components and usePoll.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { componentHarness } = require("./helpers/component-harness.cjs");

const stub = name => ({ __esModule: true, default: { name } });
const hidden = { hidden: false, addEventListener() {}, removeEventListener() {} };

/** Requests that the test answers, in any order. Aborting one ends it like the real clients do. */
function deferredRequests() {
  const requests = [];
  const ask = (body, signal) =>
    new Promise((resolve, reject) => {
      const request = { body, signal, resolve, settled: false };
      request.answer = value => {
        request.settled = true;
        resolve(value);
      };
      signal?.addEventListener("abort", () => {
        request.settled = true;
        reject(new DOMException("Request cancelled.", "AbortError"));
      });
      requests.push(request);
    });
  return { requests, ask, waiting: () => requests.filter(request => !request.settled) };
}

test("a search that another one replaces is given up, and its late results aren't shown", async () => {
  const { requests, ask } = deferredRequests();
  const h = componentHarness("components/PreviewSearch.tsx", {
    globals: { AbortController },
    deps: {
      "semantic-ui-react": { Search: { name: "Search" } },
      "use-debounce": { useDebouncedCallback: callback => callback }
    },
    props: {
      placeholder: "Search",
      noResultsMessage: "Nothing",
      onGetResultKey: result => result,
      onSearch: (input, signal) => ask(input, signal).catch(() => []),
      onRenderResult: result => result,
      onResultSelect() {}
    }
  });
  const type = async value => {
    h.find("Search").props.onSearchChange(null, { value });
    await h.settle();
  };
  const shown = () => h.find("Search").props.results.map(result => result.data);
  await type("gra");
  await type("graph");
  assert.deepEqual(
    requests.map(request => [request.body, request.signal.aborted]),
    [
      ["gra", true],
      ["graph", false]
    ]
  );
  assert.equal(h.find("Search").props.loading, true, "the second search is still out");
  requests[1].answer(["Graph 1"]);
  await h.settle();
  assert.deepEqual(shown(), ["Graph 1"]);
  assert.equal(h.find("Search").props.loading, false);

  await type("graphs");
  assert.equal(requests[2].signal.aborted, false);
  await type("");
  assert.equal(requests[2].signal.aborted, true, "nothing is searched for any more");
  assert.equal(h.find("Search").props.loading, false);
  await type("tree");
  h.unmount();
  assert.equal(requests[3].signal.aborted, true);
});

test("a running Hack is asked for one request at a time, until it's judged or the page is left", async () => {
  const { requests, ask, waiting } = deferredRequests();
  const record = {
    id: 17,
    status: "Pending",
    submissionId: 984,
    problemId: 42,
    submitter: { id: 1, username: "a" },
    hacker: { id: 2, username: "b" },
    createTime: "2026-12-24T13:08:01.452Z"
  };
  const h = componentHarness("pages/hack/HackPage.tsx", {
    component: "HackPage",
    realHooks: ["useOperation", "usePoll"],
    globals: { JSON, AbortController, document: hidden },
    deps: {
      "./HackTestcase": stub("HackTestcase"),
      "@/AppRouter": { defineRoute: value => ({ view: { type: null }, route: value }), RouteError: Error }
    },
    props: { embedded: true, initial: record },
    api: (name, body, options) => ask(body, options.signal)
  });
  const tick = async () => {
    const timers = h.timers.splice(0);
    timers.forEach(timer => timer());
    await h.settle();
    return timers.length;
  };
  const errors = () => h.all(node => node.type?.name === "Message" && node.props.negative);
  await h.settle();
  assert.equal(requests.length, 0, "the page has just loaded it");
  assert.equal(await tick(), 1);
  assert.equal(waiting().length, 1);
  assert.equal(await tick(), 0, "a slow server isn't asked again");

  waiting()[0].answer({ ...record, status: "Running" });
  await h.settle();
  await tick();
  assert.equal(waiting().length, 1);
  waiting()[0].answer({ ...record, status: "Success" });
  await h.settle();
  assert.equal(await tick(), 0, "it's judged");
  assert.equal(requests.length, 2);
  assert.equal(errors().length, 0);

  const left = componentHarness("pages/hack/HackPage.tsx", {
    component: "HackPage",
    realHooks: ["useOperation", "usePoll"],
    globals: { JSON, AbortController, document: hidden },
    deps: {
      "./HackTestcase": stub("HackTestcase"),
      "@/AppRouter": { defineRoute: value => ({ view: { type: null }, route: value }), RouteError: Error }
    },
    props: { embedded: true, initial: record },
    api: (name, body, options) => ask(body, options.signal)
  });
  await left.settle();
  left.timers.splice(0).forEach(timer => timer());
  await left.settle();
  const [last] = waiting();
  left.unmount();
  assert.equal(last.signal.aborted, true);
  await left.settle();
  assert.equal(left.timers.length, 0);
});
