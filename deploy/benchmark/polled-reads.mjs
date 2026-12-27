// Identical synthetic inputs and fixed-rate requests. A separate process measures each workload and variant.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const script = fileURLToPath(import.meta.url);
const workloads = ['guest-cold', 'guest-warm', 'own-cold', 'own-warm', 'ai'];
const samples = 20;
const windows = 3;
const duration = 1000;
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
const deviation = xs => Math.sqrt(mean(xs.map(x => (x - mean(xs)) ** 2)));

async function measure(workload, before, maria, directory = repository, seed = 0) {
  const backend = createRequire(path.join(directory, 'apps/backend/package.json'));
  backend('reflect-metadata');
  const main = backend.resolve('./dist/main');
  backend.cache[main] = { id: main, filename: main, loaded: true, exports: { appGitRepoInfo: {} } };
  const { DataSource } = backend('typeorm');
  const { ContestScoreService } = backend('./dist/contest/contest-score.service');
  const { ContestService } = backend('./dist/contest/contest.service');
  const { AiJobCoordinator } = backend('./dist/ai/ai-job-coordinator.service');
  const { AiJobEntity } = backend('./dist/ai/ai.entity');
  const config = maria ? JSON.parse(readFileSync(process.env.LLMOJ_AI_SCHEDULER_TEST_DB_CONFIG)).services.database
    : { type: 'mariadb', database: 'llmoj_test_ai_scheduler' };
  assert.equal(config.database, 'llmoj_test_ai_scheduler', 'only the disposable scheduler fixture is eligible');
  const ds = new DataSource({ ...config, entities: [path.join(directory, 'apps/backend/dist/**/*.entity.js')],
    synchronize: false, migrationsRun: false, logging: false });
  if (maria) await ds.initialize();
  else await ds.buildMetadatas();
  const runner = ds.createQueryRunner();
  const sqlite = maria ? null : new DatabaseSync(':memory:');
  const write = maria ? (sql, values = []) => runner.query(sql, values) : (sql, values = []) => sqlite.prepare(sql).run(...values);
  const create = 'CREATE ' + (maria ? 'TEMPORARY ' : '') + 'TABLE ';
  const timestamp = n => new Date(Date.UTC(2025, 0, 1, 10, 0, n));
  const asSql = d => d.toISOString().replace('T', ' ').replace('Z', '');
  const contest = { id: 1, rule: 'strictioi', startTime: timestamp(0), endTime: timestamp(7200) };
  const problems = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, weight: 1 }));
  try {
    if (workload === 'ai') {
      const cols = ds.getMetadata(AiJobEntity).columns.map(col => {
        if (['ownerId', 'problemId', 'revision', 'attempt', 'progress'].includes(col.propertyName))
          return '`' + col.databaseName + '` INT';
        if (col.propertyName === 'id') return 'id VARCHAR(36) PRIMARY KEY';
        if (col.propertyName.endsWith('At')) return '`' + col.databaseName + '` DATETIME';
        return '`' + col.databaseName + '` TEXT';
      });
      await write(create + 'ai_job (' + cols.join(',') + ')');
      for (let i = 0; i < 200; i++)
        await write('INSERT INTO ai_job (id,ownerId,problemId,status,createdAt,runToken,input,state,timeline) VALUES (?,?,?,?,?,?,?,?,?)',
          [String(i), 1 + (i + seed) % 20, i, i ? 'queued' : 'running', asSql(timestamp(i)), i ? null : 'running',
            JSON.stringify({ count: 10, ...(i % 2 === 0 ? { image: 'x'.repeat(32768) } : {}) }),
            JSON.stringify({ completed: [], note: 's'.repeat(128) }), '{"entries":[],"omitted":0}']);
    } else {
      await write(create + 'submission (id INT PRIMARY KEY,contestId INT,submitterId INT,contestProblemId INT,submitTime DATETIME,status VARCHAR(20),score INT,problemDataVersionId INT)');
      await write(create + 'submission_detail (submissionId INT PRIMARY KEY,result TEXT)');
      for (let i = 0; i < 2400; i++) {
        await write('INSERT INTO submission VALUES (?,?,?,?,?,?,?,?)', [i+1,1,1+(i+seed)%120,1+Math.floor(i/120)%8,
          asSql(timestamp(i)), 'PartiallyCorrect', 50, 1]);
        await write('INSERT INTO submission_detail VALUES (?,?)', [i+1, JSON.stringify({ subtasks: [
          { score: i % 2 ? 50 : 0, fullScore: 50 }, { score: i % 2 ? 0 : 50, fullScore: 50 }] })]);
      }
    }

    let reads, rowsRead, bytes, cpuUs, peak, revisionReads;
    const sampleMemory = () => { peak = Math.max(peak, process.memoryUsage.rss()); };
    const query = runner.query.bind(runner);
    if (maria) {
      await query('SET SESSION profiling_history_size = 100');
      await query('SET SESSION profiling = 1');
    }
    async function serverCpuAfter(id) {
      const profiles = await query('SHOW PROFILES');
      const selected = profiles.filter(row => Number(row.Query_ID) > id && /^SELECT /i.test(row.Query));
      assert.equal(selected.length, reads, 'all measured SELECTs are in the session profile');
      let microseconds = 0;
      for (const row of selected) {
        const queryId = Number(row.Query_ID);
        assert(Number.isSafeInteger(queryId));
        for (const stage of await query('SHOW PROFILE CPU FOR QUERY ' + queryId)) {
          assert(stage.CPU_user != null && stage.CPU_system != null, 'MariaDB CPU profiling is required');
          microseconds += (Number(stage.CPU_user) + Number(stage.CPU_system)) * 1e6;
        }
      }
      return microseconds / samples;
    }
    const stream = maria ? (await runner.connect()).stream : null;
    // Cache serialized size after its first observation so timing does not charge repeated JSON encoding.
    const sizes = new Map();
    runner.query = async (sql, params = [], structured = false) => {
      // Preserve transaction latency without counting control statements as SELECT results.
      if (!/^SELECT /i.test(sql)) {
        if (maria) return query(sql, params, structured);
        if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ') return;
        return sqlite.exec(sql === 'START TRANSACTION' ? 'BEGIN' : sql);
      }
      const start = stream?.bytesRead;
      const cpu = process.cpuUsage();
      const records = maria ? await query(sql, params) :
        sqlite.prepare(sql).all(...params.map(v => v instanceof Date ? asSql(v) : v));
      const consumed = process.cpuUsage(cpu);
      cpuUs += consumed.user + consumed.system;
      reads++; rowsRead += records.length;
      const key = sql + ':' + records.length;
      if (!maria && !sizes.has(key)) sizes.set(key, Buffer.byteLength(JSON.stringify(records)));
      bytes += maria ? stream.bytesRead - start : sizes.get(key);
      sampleMemory();
      return structured ? { records } : records;
    };
    const actor = workload.startsWith('own') ? { id: 42 } : null;
    const access = {
      get: async () => ({ contest, manager: false, now: +timestamp(3500) }),
      board: async (actor, _id, snapshot) => ({ actor, view: { snapshot }, contest, manager: false, now: +timestamp(3500), wallNow: +timestamp(3500) }),
      canSeeOwnResults: async user => !!user, scoreboard: async () => 'hidden',
      virtualStartReason: async () => 'NOT_ENDED', canSubmit: async () => false
    };
    const jobs = runner.manager.getRepository(AiJobEntity);
    const coordinator = new AiJobCoordinator(ds, jobs);
    const scores = new ContestScoreService(runner.manager);
    scores.scoreRevisions = { revision: async () => { revisionReads++; return '1'; } };
    const overview = new ContestService(runner.manager, access, scores, { problemList: async () => problems });
    const poll = async () => {
      if (workload === 'ai') {
        const candidates = before ? await jobs.find({ where: { status: 'queued' }, order: { createdAt: 'ASC' }, take: 1000 })
          : await coordinator.queuedCandidates();
        const lease = before ? await jobs.findOneBy({ id: '0' }) : await coordinator.runLease('0');
        assert.equal(candidates.length, 199);
        assert.equal(lease.runToken, 'running');
      } else {
        if (workload.endsWith('cold')) scores.scoreCache = undefined;
        if (before && path.resolve(directory) === path.resolve(repository)) {
          // At 7227420 every overview paid for a full scoreboard, then looked up the viewer in it.
          const all = await scores.contestScores(contest, problems);
          overview.scores = { contestScores: async () => all.filter(row => row.userId === actor?.id) };
        }
        const detail = await overview.detail(actor, contest.id);
        assert.equal(detail.problemStats[1], null);
        assert.equal(detail.ownResults[1]?.score ?? null, actor ? 50 : null);
      }
    };
    const trials = [];
    for (let w = 0; w < windows; w++) {
      await poll();
      const bookmark = maria ? Math.max(0, ...(await query('SHOW PROFILES')).map(row => Number(row.Query_ID))) : 0;
      reads = 0; rowsRead = 0; bytes = 0; cpuUs = 0; revisionReads = 0; peak = process.memoryUsage.rss();
      const latencies = [], start = performance.now();
      for (let i = 0; i < samples; i++) {
        await delay(Math.max(0, start + duration * i / samples - performance.now()));
        const time = performance.now();
        await poll();
        latencies.push(performance.now() - time);
        sampleMemory();
      }
      await delay(Math.max(0, start + duration - performance.now()));
      trials.push({ queries: reads/samples, revisionReads: revisionReads/samples, rows: rowsRead/samples, bytes: bytes/samples,
        p50Ms: latencies.sort((a,b) => a-b)[Math.ceil(samples*0.5)-1],
        p95Ms: latencies[Math.ceil(samples*0.95)-1], sampledPeakMiB: peak/1048576, clientQueryCpuUs: cpuUs/samples,
        ...(maria ? { serverQueryCpuUs: await serverCpuAfter(bookmark) } : {}) });
    }
    const result = Object.fromEntries(Object.keys(trials[0]).map(key => {
      const values = trials.map(t => t[key]);
      return [key, { mean: mean(values), stddev: deviation(values) }];
    }));
    return { workload, mode: before ? 'before' : 'after', engine: maria ? 'MariaDB' : 'SQLite', seed,
      samples, windows, windowMs: duration, peakMiB: process.resourceUsage().maxRSS/1024, result };
  } finally {
    if (maria) { await runner.release(); await ds.destroy(); } else sqlite.close();
  }
}

export function compareReads({ baseline = repository, seed = 0, maria = false, onResult = () => {} } = {}) {
  const results = [];
  for (const workload of workloads) {
    const runs = ['before', 'after'].map(mode => {
      const directory = mkdtempSync(path.join(tmpdir(), 'llmoj-measure-'));
      const filename = path.join(directory, 'result');
      const fd = openSync(filename, 'wx', 0o600);
      try {
        const args = [script, '--worker', workload, mode, mode === 'before' ? baseline : repository,
          String(seed), ...(maria ? ['--mariadb'] : [])];
        execFileSync(process.execPath, args, { stdio: ['ignore', fd, 'inherit'], timeout: 120000 });
        const result = JSON.parse(readFileSync(filename, 'utf8'));
        onResult(result);
        return result;
      } finally {
        closeSync(fd); rmSync(directory, { recursive: true, force: true });
      }
    });
    const [before, after] = runs.map(r => r.result);
    if (workload === 'guest-cold') assert.equal(after.queries.mean, 0);
    if (workload === 'own-cold' || workload === 'ai') assert(after.bytes.mean < before.bytes.mean / 4);
    results.push({ workload, baseline: runs[0], candidate: runs[1] });
  }
  return results;
}

if (import.meta.main) {
  const maria = process.argv.includes('--mariadb');
  if (process.argv[2] === '--worker') {
    const source = process.argv[5] === '--mariadb' ? undefined : process.argv[5];
    console.log(JSON.stringify(await measure(process.argv[3], process.argv[4] === 'before', maria, source, Number(process.argv[6] || 0))));
  } else {
    compareReads({ maria, onResult: row => console.log(JSON.stringify(row)) });
  }
}
