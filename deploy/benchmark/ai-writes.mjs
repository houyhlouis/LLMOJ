// Matched AI progress bursts against the built backend. No site, network or database credentials.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const backend = createRequire(new URL('../../apps/backend/package.json', import.meta.url));
const range = { base: 0, share: 100, quality: true, count: 20 };
const task = { taskId: 'generation', type: 'AiExecution' };
const lease = { connectionId: 'fixture', fence: 1 };

function burst() {
  const counters = [];
  for (let i = 1; i <= 64; i++) counters.push({ phase: 'quality-differential', completed: i, total: 64 });
  for (let i = 1; i <= range.count; i++) {
    counters.push({ phase: 'quality-adversarial', completed: Math.floor(i / 5), total: 4 });
    counters.push({ phase: 'generate', completed: i, total: range.count,
      receipts: { fresh: i, executions: 64, comparisons: i, legality: i, reusedTiming: 0 } });
  }
  return counters;
}

async function fixture(db) {
  backend('reflect-metadata');
  // As in polled-reads.mjs, load services without bootstrapping the HTTP listener.
  const main = backend.resolve('./dist/main');
  backend.cache[main] ??= { id: main, filename: main, loaded: true, exports: { appGitRepoInfo: {} } };
  const { DataSource, In } = backend('typeorm');
  const { AiProgressWindow } = backend('@libreoj/judge-protocol');
  const { AiJobCoordinator } = backend('./dist/ai/ai-job-coordinator.service');
  const { AiJobEntity } = backend('./dist/ai/ai.entity');
  const { AiExecutionEntity } = backend('./dist/ai/ai-execution.entity');
  const { AiExecutionService } = backend('./dist/ai/ai-execution.service');
  const { JudgeQueueService } = backend('./dist/judge/judge-queue.service');
  const { JudgeJobEntity } = backend('./dist/judge/judge-job.entity');
  const { saveGenerationProgress } = backend('./dist/ai/ai-generation-progress');
  const entities = [AiJobEntity, AiExecutionEntity, JudgeJobEntity];
  const ds = new DataSource({ type: 'mariadb', database: 'llmoj_ai_writes', entities, logging: false });
  await ds.buildMetadatas();
  for (const entity of entities) {
    const metadata = ds.getMetadata(entity);
    const columns = metadata.columns.map(c => '"' + c.databaseName + '"' + (c.isPrimary ? ' TEXT PRIMARY KEY' : ''));
    db.exec('CREATE TABLE "' + metadata.tableName + '" (' + columns.join(', ') + ')');
  }
  const runner = ds.createQueryRunner();
  let meter;
  runner.query = async (query, params = [], structured = false) => {
    const sql = query.replace(/CURRENT_TIMESTAMP\(6\)/g, 'CURRENT_TIMESTAMP').replace(/ FOR UPDATE$/, '');
    const values = params.map(v => v instanceof Date ? v.toISOString() : v);
    const statement = db.prepare(sql);
    if (/^SELECT /i.test(query)) {
      const records = statement.all(...values);
      meter.reads++;
      meter.readBytes += Buffer.byteLength(JSON.stringify(records));
      return structured ? { records } : records;
    }
    assert.match(query, /^UPDATE /i);
    const { changes } = statement.run(...values);
    assert.equal(changes, 1, 'each fenced update changes one active row');
    meter.writes++;
    meter.bytes += Buffer.byteLength(query) + Buffer.byteLength(JSON.stringify(values));
    return structured ? { affected: changes, raw: {}, records: [] } : [];
  };

  // The real coordinator checks the job lease against SQLite. The actor and its permissions are fixed.
  const coordinator = new AiJobCoordinator(
    { getRepository: () => ({ findOneBy: async ({ id }) => ({ id }) }) },
    runner.manager.getRepository(AiJobEntity),
    { userHasPrivilege: async () => true, permissionDecision: async () => true }
  );
  const connection = {
    getRepository: entity => runner.manager.getRepository(entity),
    async transaction(isolation, work) {
      assert.equal(isolation, 'READ COMMITTED');
      db.exec('BEGIN');
      runner.isTransactionActive = true;
      try {
        const value = await work(runner.manager);
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally {
        runner.isTransactionActive = false;
      }
    }
  };
  const queue = new JudgeQueueService(connection, { getClient: () => ({}) }, { histogram: () => ({}), gauge: () => ({}) });
  // Nest normally registers the resolved instance at module initialization.
  // Keep the production writer without starting its background sweeper.
  queue.registerTaskType(task.type, new AiExecutionService(connection, {}, queue));
  const executions = connection.getRepository(AiExecutionEntity);
  db.prepare('INSERT INTO judge_job (taskId,type,state,leaseOwner,fence) VALUES (?,?,?,?,?)')
    .run(task.taskId, task.type, 'Leased', lease.connectionId, lease.fence);

  const events = burst();
  return async function run(remote, coalesced) {
    const job = { id: 'job', ownerId: 1, action: 'testdata', status: 'running', runToken: 'trial',
      input: { count: range.count }, step: 'testdata.compile', progress: 45, state: {}, attempt: 1 };
    db.exec('DELETE FROM ai_job; DELETE FROM ai_execution');
    db.prepare('INSERT INTO ai_job (id,ownerId,action,status,runToken,revision) VALUES (?,?,?,?,?,?)')
      .run(job.id, job.ownerId, job.action, job.status, job.runToken, 1);
    db.prepare("INSERT INTO ai_execution (taskId,state) VALUES (?, 'Running')").run(task.taskId);
    meter = { writes: 0, bytes: 0, reads: 0, readBytes: 0 };
    const write = async counter => {
      if (!remote) {
        await saveGenerationProgress(coordinator, job, range, counter);
        return true;
      }
      if (coalesced) return queue.onTaskProgress(task, lease, { finished: false, ...counter });
      // The prior receiver updated the execution on every frame without checking the queue fence.
      const { affected } = await executions.update({ taskId: task.taskId, state: In(['Queued', 'Running']) },
        { state: 'Running', progress: counter });
      return affected === 1;
    };
    const start = performance.now();
    if (coalesced) {
      const window = new AiProgressWindow(write);
      const acks = events.map(counter => window.push(counter));
      assert((await Promise.all([...acks, window.finish()])).every(Boolean));
    } else {
      for (const counter of events) assert(await write(counter));
    }
    const elapsedMs = performance.now() - start;
    if (remote) {
      const progress = JSON.parse(db.prepare('SELECT progress FROM ai_execution').get().progress);
      assert.equal(progress.phase, 'generate');
      assert.equal(progress.completed, range.count);
      assert.deepEqual(progress.receipts, events.at(-1).receipts);
      return { ...meter, elapsedMs, generated: progress.completed };
    }
    const row = db.prepare('SELECT step,revision,progress,projection FROM ai_job').get();
    assert.equal(row.step, 'testdata.generate');
    assert.equal(row.revision, meter.writes + 1);
    assert.equal(JSON.parse(row.projection).generated, range.count);
    return { ...meter, elapsedMs, generated: range.count, progress: row.progress };
  };
}

function summarize(trials) {
  const times = trials.map(run => run.elapsedMs).sort((a, b) => a - b);
  const percentile = p => times[Math.ceil(times.length * p) - 1];
  const mean = field => trials.reduce((total, run) => total + run[field], 0) / trials.length;
  const { writes, reads, generated, progress } = trials[0];
  for (const run of trials) {
    assert.equal(run.writes, writes);
    assert.equal(run.reads, reads);
    assert.equal(run.progress, progress);
  }
  return { writes, reads, generated, ...(progress === undefined ? {} : { progress }),
    bytes: mean('bytes'), readBytes: mean('readBytes'), p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}

export async function measureAiWrites({ samples = 20 } = {}) {
  if (!Number.isInteger(samples) || samples < 1 || samples > 100) throw new Error('Expected 1 to 100 samples');
  const db = new DatabaseSync(':memory:');
  try {
    const run = await fixture(db);
    async function compare(remote) {
      const trials = [[], []];
      // One warm-up per variant, then alternate first position.
      for (let i = 0; i <= samples; i++) {
        for (const mode of i % 2 ? [0, 1] : [1, 0]) {
          const result = await run(remote, Boolean(mode));
          if (i) trials[mode].push(result);
        }
      }
      const [before, after] = trials.map(summarize);
      assert.equal(before.writes, burst().length);
      assert.equal(after.writes, 4);
      assert.equal(before.progress, after.progress);
      assert(after.bytes < before.bytes);
      return { before, after };
    }
    return {
      engine: 'SQLite', events: burst().length, samples,
      seed: '64 differential seeds, 20 challenge and generation pairs',
      scope: 'Serial baseline and coalesced candidate policies on the same compiled backend. ' +
        'Local ai_job and separate remote ai_execution counter bursts. Excludes terminal storage, transport, ' +
        'real permission queries, MariaDB lock contention and protocol overhead. ' +
        'bytes measures UPDATE SQL and JSON bindings in UTF-8. readBytes measures JSON SELECT results.',
      ...await compare(false), remote: await compare(true)
    };
  } finally {
    db.close();
  }
}

if (import.meta.main) console.log(JSON.stringify(await measureAiWrites()));
