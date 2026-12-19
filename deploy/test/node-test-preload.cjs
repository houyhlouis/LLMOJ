// Preload before the entry point. Node parses its own flags, config files, dotenv and reporter
// destinations normally; no part of the application's argv needs to be inspected or rewritten.
const fs = require('node:fs');
const path = require('node:path');
const { createHook, executionAsyncResource } = require('node:async_hooks');
const { tracingChannel } = require('node:diagnostics_channel');
const { getCallSites } = require('node:util');
const { isMainThread } = require('node:worker_threads');

const file = process.env.LLMOJ_NODE_TEST_EVENTS;
let claimed = false;

function captureNodeEvents(source, entryFile) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND);
  const write = event => fs.writeSync(fd, JSON.stringify({ ...event, entryFile }) + '\n');
  const record = (data, passed) => {
    if (data.entryFile) return; // The isolated file worker already records its own events.
    const directive = data.skip !== undefined ? 'SKIP' : data.todo !== undefined ? 'TODO' : undefined;
    const outcome = directive ? 'skipped' : passed ? 'passed' : 'failed';
    const detail = data.skip ?? data.todo;
    const reason = directive && (typeof detail === 'string' && detail ? detail : directive + ' declared without a reason');
    if (!entryFile && process.execArgv.includes('--test') && data.nesting === 0 && data.line === 1 &&
        data.column === 1 && data.file === path.resolve(data.name)) {
      write({ type: 'wrapper', file: data.file, outcome });
    } else if (data.details.type !== 'suite' || directive || !passed) {
      write({ type: data.details.type === 'suite' ? 'suite' : 'case', name: data.name, outcome, reason });
    }
  };
  source.on('test:complete', data => record(data, data.details.passed));
  source.on('test:fail', data => { if (data.testId === undefined) record(data, false); });
  source.on('test:summary', data => { if (!data.entryFile) write({ type: 'summary', counts: data.counts, success: data.success }); });
  source.once('end', () => fs.closeSync(fd));
}

function claimSource(source) {
  if (claimed) return;
  claimed = true;
  captureNodeEvents(source);
  // The pinned Node spawns each file worker in its FileTest async resource. Grant capture
  // to that spawn alone. A nested run() has a different FileTest and TestsStream.
  const spawning = tracingChannel('child_process.spawn').start;
  const authorize = ({ options }) => {
    const task = executionAsyncResource();
    if (task?.reporter === source && task.constructor.name === 'FileTest' &&
        options.file === process.execPath && options.envPairs.includes('NODE_TEST_CONTEXT=child-v8'))
      options.envPairs.push('LLMOJ_NODE_TEST_RUN_PID=' + process.pid);
  };
  spawning.subscribe(authorize);
  source.once('end', () => spawning.unsubscribe(authorize));
}

function observeMain() {
  const cli = process.execArgv.includes('--test');
  const currentRoot = () => {
    const task = executionAsyncResource();
    return (task?.parentTest ?? task)?.root;
  };
  const active = currentRoot();
  if (cli && active?.harness?.config.isTestRunner) {
    claimSource(active.reporter); // --test-isolation=none loads preloads inside its existing root.
    return;
  }
  let chosen;
  const bind = root => {
    if (!root?.reporter) return;
    registration.disable();
    claimSource(root.reporter);
  };
  const registration = createHook({
    init(_id, type, _trigger, resource) {
      if (type !== 'Test') return;
      if (chosen) { bind(chosen); return; }
      // init fires inside the constructor. Identify the pinned runtime's CLI entry or its
      // lazy standalone harness, excluding Test trees created by user calls to run().
      const sites = getCallSites(16);
      const i = sites.findIndex(site => site.scriptName === 'node:internal/test_runner/harness' && site.functionName === 'createTestTree');
      if (i < 0) return;
      const primary = cli ? sites[i + 2]?.scriptName === 'node:internal/main/test_runner' :
        sites[i + 1]?.functionName === 'lazyBootstrapRoot';
      if (primary) {
        chosen = resource;
        queueMicrotask(() => bind(chosen));
      }
    },
    before() {
      if (chosen) { bind(chosen); return; }
      // A NODE_OPTIONS preload can register a case before the command-line preloads run.
      const root = currentRoot();
      if (!cli && root?.loc?.file && root.loc.file === process.argv[1] && root.entryFile === process.argv[1]) bind(root);
    }
  });
  registration.enable();
}

function observeWorker() {
  delete process.env.LLMOJ_NODE_TEST_RUN_PID;
  const entryFile = process.argv[1];
  fs.appendFileSync(file, JSON.stringify({ type: 'worker', entryFile }) + '\n');
  // The worker's V8 reporter is asynchronous. Attach to its TestsStream during global hook
  // registration so an immediate exit, even after an earlier setup failure, preserves cases.
  let hook;
  const registration = createHook({ init(_id, type, _trigger, resource) { if (type === 'Test') hook = resource; } });
  registration.enable();
  try { require('node:test').before(() => {}); }
  finally { registration.disable(); }
  captureNodeEvents(hook.parentTest.reporter, entryFile);
}

if (file && isMainThread && fs.existsSync(file)) {
  const parent = process.env.LLMOJ_NODE_TEST_PARENT;
  if (parent === 'systemd' ? process.env.SYSTEMD_EXEC_PID === String(process.pid) : parent === String(process.ppid)) observeMain();
  else if (process.env.NODE_TEST_CONTEXT === 'child-v8' && process.env.LLMOJ_NODE_TEST_RUN_PID === String(process.ppid))
    observeWorker();
}

module.exports = { captureNodeEvents, claimSource };
