#!/usr/bin/env node
// Offline: build the audited entity/service sources once and run the same
// scheduled polls in fresh processes. --live PLAN adds two seeded loopback
// sites, one or more metrics endpoints per site and bounded real submissions.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { artifactIdentity } from '../../apps/backend/src/health/artifact-identity.ts';
import { sumStdCode } from '../../apps/backend/src/ai/ai-quality-integration.fixture.mjs';
import { withAuditedTree } from '../test/upgrade-audited.mjs';
import { measureAiWrites } from './ai-writes.mjs';
import { actionProof, runLoad } from './load.mjs';
import { compareReads } from './polled-reads.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const dataset = ({ version, seed, asOf, sourceBytes, scale, counts, ids }) =>
  ({ version, seed, asOf, sourceBytes, scale, counts, ids });
const privateTitle = 'LLMOJ qualification sum';
const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;

export async function submitFixture(api, token, problemId, count, seconds) {
  const options = { token };
  const marker = await api('problem/getProblem', { id: problemId, localizedContentsOfLocale: 'en_US',
    localizedContentsTitleOnly: true, samples: true }, options);
  assert.equal(marker.meta?.id, problemId);
  assert.equal(marker.meta.isPublic, false);
  assert.equal(marker.localizedContentsOfLocale?.title, privateTitle);
  assert.equal(marker.samples?.[0]?.inputData, '1 2\n');
  assert.equal(marker.samples[0].outputData, '3\n');
  const ids = new Set();
  const start = performance.now();
  for (let i = 0; i < count; i++) {
    const target = start + i * seconds * 1000 / count;
    if (target > performance.now()) await pause(target - performance.now());
    assert.ok(performance.now() - start < seconds * 1000, 'judge submission schedule missed');
    const proof = await actionProof(api, 'submit_problem', 30000, token);
    const content = { code: sumStdCode, language: 'cpp', compileAndRunOptions: { compiler: 'g++', std: 'c++17', O: '2', m: '64' } };
    const { submissionId } = await api('submission/submit', { problemId, content }, { token, proof });
    assert.ok(integer(submissionId, 1, 2147483647));
    ids.add(submissionId);
  }
  assert.equal(ids.size, count);
  const deadline = performance.now() + 180000;
  while (ids.size) {
    assert.ok(performance.now() < deadline, 'fixture verdict deadline');
    for (const id of ids) {
      const { meta } = await api('submission/getSubmissionDetail', { submissionId: String(id), locale: 'en_US' }, options);
      if (meta.status === 'Pending') continue;
      assert.deepEqual([meta.status, meta.score], ['Accepted', 100]);
      ids.delete(id);
    }
    if (ids.size) await pause(500);
  }
  return { submitted: count, accepted: count, elapsedMs: performance.now() - start };
}

export async function compareLive(plan, seed, { readFile = read, load = runLoad } = {}) {
  const targets = [plan.baseline, plan.candidate];
  const manifests = targets.map(t => readFile(t.manifest));
  const profile = read(new URL('./capacity.json', import.meta.url));
  assert.deepEqual(dataset(manifests[0]), dataset(manifests[1]), 'datasets differ');
  assert.equal(manifests[0].seed, seed, 'dataset seed differs from workload seed');
  assert.notEqual(manifests[0].apiUrl, manifests[1].apiUrl);
  assert.notEqual(plan.baseline.commit, plan.candidate.commit);
  assert.ok(integer(plan.seconds, 1, 3600) && integer(plan.warmup, 1, 600) && integer(plan.rate, 1, 1000));
  assert.ok(integer(plan.submissions, 0, Math.min(100, plan.seconds)));
  for (const [index, target] of targets.entries()) {
    assert.match(target.commit, /^[a-f0-9]{40}$/);
    assert.ok(integer(target.cpuLimit, 1, 4096) && target.cpuLimit === plan.baseline.cpuLimit);
    assert.ok(Array.isArray(target.metricsUrls) && target.metricsUrls.length > 0 &&
      target.metricsUrls.length === plan.baseline.metricsUrls.length);
    for (const url of [manifests[index].apiUrl, ...target.metricsUrls]) {
      const addr = new URL(url);
      assert.ok(addr.hostname === '127.0.0.1' && addr.port && !['2002', '29533'].includes(addr.port) &&
        !addr.username && !addr.password && !addr.search && !addr.hash, 'use dedicated disposable loopback endpoints');
    }
    if (plan.submissions) assert.ok(integer(target.problemId, manifests[index].counts.problems + 1, 2147483647));
  }
  const runs = [];
  for (const [index, target] of targets.entries()) {
    const settings = { rate: plan.rate, seconds: plan.seconds, signedIn: 0.75, seed, timeoutMs: 30000,
      metricsUrls: target.metricsUrls };
    const run = async (options, hooks) => {
      const r = await load(options, manifests[index], profile, hooks);
      assert.ok(!r.logoutError && !r.arrival.missed && !r.requests.errorCount && !r.pages.errorCount &&
        r.metrics?.judgeQueue && !r.metrics.error, 'invalid capacity window');
      if (r.serverVersion?.hash) assert.ok(target.commit.startsWith(r.serverVersion.hash), 'unexpected backend revision');
      return r;
    };
    await run({ ...settings, seconds: plan.warmup });
    const measured = await run(settings, plan.submissions ? {
      duringWindow: (api, token) => submitFixture(api, token, target.problemId, plan.submissions, plan.seconds)
    } : {});
    const { workload, metrics, judging, pages, requests } = measured;
    if (plan.submissions) assert.equal(judging?.accepted, plan.submissions);
    runs.push({ operatorCommit: target.commit, cpuLimit: target.cpuLimit, workers: target.metricsUrls.length,
      warmupSeconds: plan.warmup, plannedMix: workload.plannedMix, pagination: workload.pagination,
      webRequestP95Ms: requests.p95Ms, pageP95Ms: pages.p95Ms, judging: judging ?? null,
      oldestQueuedSeconds: metrics.judgeQueue.oldestQueuedSeconds,
      queueWaitByClass: metrics.queueWaitByClass, rssBytes: metrics.processRssBytes });
  }
  assert.deepEqual(runs[0].plannedMix, runs[1].plannedMix);
  assert.deepEqual(runs[0].pagination, runs[1].pagination);
  return { dataset: dataset(manifests[0]), rate: plan.rate, seconds: plan.seconds, signedIn: 0.75,
    baseline: runs[0], candidate: runs[1], scope: 'Operator-labelled disposable sites. Queue quantiles are histogram ' +
      'upper bounds. Only observed classes are measured. RSS is the sum across scraped workers. ' +
      (plan.submissions ? 'Judge drain included before final scrape.' : 'Read-only mix without judge submissions.') };
}

export async function compare({ seed = 1, maria = false, live } = {}) {
  assert.ok(integer(seed, 0, 0xffffffff));
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', root, ...args],
    { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const revision = () => git('status', '--porcelain', '--ignore-submodules=none') ? null : git('rev-parse', 'HEAD');
  const candidate = { commit: revision(), backendSha256: artifactIdentity(path.join(root, 'apps/backend/dist')).sha256 };
  assert.ok(candidate.backendSha256, 'build backend before measuring');
  const reads = await withAuditedTree(async baseline => compareReads({ baseline, seed, maria }));
  const aiWrites = await measureAiWrites();
  const web = live ? await compareLive(live, seed) : null;
  assert.equal(revision(), candidate.commit, 'revision changed during benchmark');
  assert.equal(artifactIdentity(path.join(root, 'apps/backend/dist')).sha256, candidate.backendSha256);
  return { version: 1, recordedAt: new Date().toISOString(), seed, baselineTree: 'cb8d5281d72d8cbb27813f8eb1d23e42c124e440',
    candidate, node: process.version, cpu: os.cpus()[0].model, arch: process.arch, cpuCount: os.availableParallelism(),
    strictUsers: 120, strictProblems: 8, strictSubmissions: 2400, queuedAiJobs: 199, reads, aiWrites, web,
    boundaries: [
      'A null candidate commit means local changes. Historical services use the current installed tooling.',
      'Poll times are window means and population deviations for service calls. RSS includes process and fixture setup.',
      maria ? 'Read bytes are MariaDB socket deltas.' : 'Read bytes are serialized SQLite results, excluding the network.',
      'Progress compares serial and coalesced policies on the candidate with SQLite. No production database write estimates.',
      ...(web ? [] : ['HTTP p95, queue waits by class and oldest age need --live PLAN and isolated services.']),
      'Live provider billing, physical restore and native host sizing require separate qualification.'
    ] };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { seed: { type: 'string', default: '1' }, mariadb: { type: 'boolean' },
      live: { type: 'string' } } });
    console.log(JSON.stringify(await compare({ seed: Number(values.seed), maria: values.mariadb,
      live: values.live && read(values.live) }), null, 2));
  } catch {
    console.error('Comparison failed. Check the historical tree, built backend, --seed, optional --mariadb and --live PLAN.');
    process.exitCode = 1;
  }
}
