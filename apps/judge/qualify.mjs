// Internal launcher/worker for deploy/qualify.mjs. As in self-test.mjs, only the launcher runs as root.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { deriveSelfTestConfig } from './src/selfTestConfig.ts';
import { qualificationCases, outputBytes } from '../../deploy/qualification-corpus.mjs';

const require = createRequire(import.meta.url);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const installation = path.resolve(import.meta.dirname, '../..');

export async function withIsolatedJudge(original, launch) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llmoj-qualification-'));
  try {
    fs.chmodSync(root, 0o711);
    const { sandbox, cpuAffinity, binaryCacheMaxSize, memoryBudget } = original;
    if (sandbox.syscallFilter === false || (sandbox.resourceMode || 'default') !== 'default')
      throw new Error('Qualification requires the default sandbox with syscall filtering');
    // Never pass the installed key, data paths, server endpoint, download override or AI settings to the worker.
    const config = deriveSelfTestConfig({
      sandbox, cpuAffinity, binaryCacheMaxSize, memoryBudget, serverUrl: 'https://judge.invalid',
      downloadEndpointOverride: null, maxConcurrentDownloads: 1, rpcTimeout: 10000, downloadRetry: 1,
      downloadTimeout: 10000
    }, root);
    const work = path.join(root, 'work');
    fs.mkdirSync(work);
    fs.chmodSync(work, 0o711);
    return await launch(config);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function launch(ci) {
  if (process.getuid() !== 0) throw new Error('Launcher needs root');
  const yaml = require('js-yaml');
  const file = path.join(installation, ci ? 'apps/judge/config-example.yaml' : 'config/judge.yaml');
  const original = yaml.load(fs.readFileSync(file, 'utf8'));
  if (ci) {
    const rootfs = path.join(installation, 'runtime/sandbox-rootfs');
    const rootfsId = fs.readFileSync(path.join(rootfs, 'etc/libreoj-rootfs-id'), 'utf8').trim();
    original.sandbox = { ...original.sandbox, rootfs, rootfsId, resourceMode: 'default' };
    delete original.cpuAffinity;
  }
  if (fs.realpathSync(original.sandbox.rootfs) !== fs.realpathSync(path.join(installation, 'runtime/sandbox-rootfs')))
    throw new Error('Unexpected sandbox image');
  const { runLauncher } = require('./src/launcher/main');
  return withIsolatedJudge(original, config => runLauncher({
    configText: yaml.dump(config), worker: './qualify.mjs', args: ['--worker'], restart: false
  }));
}

function tasks(cases, store) {
  // Pre-seed the disconnected worker's test-data store before starting any task. The regular judge verifies
  // each local object against its pinned SHA-256, just as it would after a download.
  const objects = new Map();
  return cases.map(({ problemType, judgeInfo, submissionContent, files, answer }) => {
    const testData = {};
    const fileHashes = {};
    for (const [name, bytes] of Object.entries(files)) {
      const hash = sha(bytes);
      if (!objects.has(hash)) {
        const uuid = randomUUID();
        fs.writeFileSync(path.join(store, uuid), bytes, { flag: 'wx', mode: 0o600 });
        objects.set(hash, uuid);
      }
      const uuid = objects.get(hash);
      testData[name] = uuid;
      fileHashes[uuid] = hash;
    }
    const extraInfo = { problemType, judgeInfo, submissionContent, testData };
    if (answer) {
      const uuid = randomUUID();
      extraInfo.file = { uuid, url: 'data:application/zip;base64,' + answer.toString('base64') };
      fileHashes[uuid] = sha(answer);
    }
    return { type: 'Submission', taskId: randomUUID(), priority: 0, priorityType: 0, fileHashes, extraInfo };
  });
}

function actualResult(final, expected) {
  const actual = { verdict: final.status, score: final.score };
  if (expected.subtasks) actual.subtasks = final.subtasks?.map(group => group.score).filter(Number.isFinite) || [];
  if (expected.runs) {
    const [result] = Object.values(final.testcaseResult || {});
    actual.runs = result?.runs?.map(run => run.status) || [];
  }
  if (expected.requiresX86)
    actual.requiresX86 = typeof final.compile?.message === 'string' && final.compile.message.includes('x86-64 judge');
  return actual;
}

export async function dispatchCorpus(architecture, store, dispatch) {
  const cases = qualificationCases(architecture);
  const queue = tasks(cases, store);
  const rows = [];
  // Serial submission timing, including compilation. The scheduler still admits concurrent Sum testcases.
  for (const [index, task] of queue.entries()) {
    const started = performance.now();
    const finished = [];
    task.reportProgressRaw = progress => {
      if (progress.progressType === 'Finished') finished.push(progress);
    };
    await dispatch(task);
    if (finished.length !== 1) throw new Error('Incomplete submission result');
    const { id, expected } = cases[index];
    rows.push({ id, actual: actualResult(finished[0], expected), elapsedMs: Math.floor(performance.now() - started) });
  }
  return rows;
}

async function worker() {
  if (process.getuid() === 0 || !process.env.LIBREOJ_LAUNCHER_FD || !process.env.LIBREOJ_JUDGE_CONFIG_FD)
    throw new Error('The qualification worker requires the sandbox launcher');
  require('reflect-metadata');
  const { default: config, updateServerSideConfig } = require('./src/config');
  // Preserve a valid report even if a submission encounters a system error. Its verdict is sufficient here.
  for (const transport of require('winston').default.transports) transport.silent = true;
  const rpc = require('./src/rpc').default;
  require('./src/launcherClient').launcher();
  updateServerSideConfig({ limit: { compilerMessage: 65536, outputSize: outputBytes,
    dataDisplay: 128, dataDisplayForSubmitAnswer: 128, stderrDisplay: 5120 } });
  const architecture = { x64: 'amd64', arm64: 'arm64' }[process.arch];
  const rows = await dispatchCorpus(architecture, config.dataStore, task => rpc.runOfflineSubmission(task));
  const result = { architecture, rootfsId: config.sandbox.rootfsId, rows };
  await new Promise(resolve => process.stdout.write(JSON.stringify(result) + '\n', resolve));
  return 0;
}

if (import.meta.main) {
  try {
    const mode = process.argv[2];
    if (!['--worker', '--installed', '--ci'].includes(mode)) process.exit(2);
    process.exit(mode === '--worker' ? await worker() : await launch(mode === '--ci'));
  } catch {
    // Neither configuration parser exceptions nor native diagnostics may reach a qualification record.
    process.exit(1);
  }
}
