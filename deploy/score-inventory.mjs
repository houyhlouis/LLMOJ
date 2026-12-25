#!/usr/bin/env node
// Read-only, one JSON line per finding followed by scan counts. No fallback to today's problem settings.
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';

const backend = createRequire(new URL('../apps/backend/package.json', import.meta.url));
const toposort = backend('toposort');
const { allocationError, failedSample, submissionSamples, submissionScorer } = backend('@libreoj/judge-protocol');
const json = value => typeof value === 'string' ? JSON.parse(value) : value;

function compare(row) {
  if (!row.judgeInfo) return { unknown: 'MISSING_PINNED_SETTINGS' };
  const info = json(row.judgeInfo);
  const result = json(row.result);
  if (!Array.isArray(info?.subtasks) || !info.subtasks.length || allocationError(info.subtasks))
    return { unknown: 'INVALID_LAYOUT' };
  if (info.subtasks.length !== result?.subtasks?.length || !Number.isFinite(result.score))
    return { unknown: 'INCOMPLETE_RESULT' };

  // The immutable contest overlay always takes precedence over the pinned problem's group policy.
  const groups = row.contestId && row.contestSubtaskAllOrNothing
    ? info.subtasks.map(group => ({ ...group, scoringType: 'GroupMin', allOrNothing: true }))
    : info.subtasks;
  const scorer = submissionScorer(groups);
  const edges = groups.flatMap((group, i) => (group.dependencies ?? []).map(d => [d, i]));
  const verdict = ref => {
    const key = ref?.testcaseHash;
    if (!key) return null;
    const item = result.testcaseResult?.[key];
    if (typeof item?.status !== 'string' || !Number.isFinite(item.score)) throw new Error('Incomplete verdict');
    return item;
  };
  const runSamples = info.runSamples && !json(row.skipSamples);
  const required = runSamples
    ? submissionSamples(json(row.samples), true).length + (info.hiddenSamples?.length ?? 0)
    : 0;
  const sampleFailed = failedSample(required, result.samples, ref => verdict(ref).status);
  const subtasks = [];
  for (const i of toposort.array([...groups.keys()], edges)) {
    const group = groups[i], saved = result.subtasks[i];
    const kind = group.scoringType ?? 'Sum';
    if (!['Sum', 'GroupMin', 'GroupMul'].includes(kind) || !group.testcases?.length ||
        (kind === 'Sum' && allocationError(group.testcases))) return { unknown: 'INVALID_LAYOUT' };
    if (!Number.isFinite(saved?.score) || !Number.isFinite(saved.fullScore) ||
        group.testcases.length !== saved.testcases?.length) return { unknown: 'INCOMPLETE_RESULT' };
    // Skipped cases have no hash. A missing verdict in a required position makes this result indeterminate.
    const cases = sampleFailed || !scorer.enabled(i) ? null : saved.testcases.map(verdict);
    const earned = scorer.record(i, cases);
    const fullScore = scorer.fullScores[i];
    if (earned.half || earned.score !== saved.score || fullScore !== saved.fullScore)
      subtasks.push({ subtask: i + 1, stored: saved.score, recomputed: earned.score, half: earned.half,
        ...(fullScore !== saved.fullScore && { storedFull: saved.fullScore, recomputedFull: fullScore }) });
  }
  const total = scorer.finish();
  // Moderation overrides the public score. Only the retained original judge result is comparable.
  const overridden = row.status === 'Hacked' || row.status === 'Fake';
  const stored = overridden ? result.score : row.score;
  if (stored === total.score && result.score === total.score && !total.half && !subtasks.length) return null;
  return { stored, recomputed: total.score, half: total.half, subtasks,
    ...(overridden && { override: row.status }), ...(stored !== result.score && { storedResult: result.score }) };
}

export async function scoreInventory(ds, emit) {
  const conn = ds.createQueryRunner();
  const counts = { scanned: 0, flagged: 0, unknown: 0 };
  await conn.connect();
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION READ ONLY');
    for (const history of [false, true]) {
      const grade = history ? 'h' : 's';
      const sql = `SELECT s.id AS submissionId, s.problemId, s.contestId, s.contestSubtaskAllOrNothing,
        ${history ? 'h.id' : 'NULL'} AS historyId, ${grade}.score, ${grade}.status, ${grade}.problemDataVersionId,
        ${history ? 'h' : 'd'}.result, v.judgeInfo, v.samples, JSON_EXTRACT(d.content,'$.skipSamples') AS skipSamples
        FROM ${history ? 'submission_result_history h JOIN submission s ON s.id = h.submissionId' : 'submission s'}
        LEFT JOIN submission_detail d ON d.submissionId = s.id
        LEFT JOIN problem_data_version v ON v.id = ${grade}.problemDataVersionId AND v.problemId = s.problemId
        WHERE ${grade}.id > ? AND ${grade}.score IS NOT NULL AND ${grade}.status NOT IN
          ('Pending','Canceled','CompilationError','ConfigurationError','SystemError')
        ORDER BY ${grade}.id LIMIT 16`;
      let cursor = 0;
      while (true) {
        const rows = await conn.query(sql, [cursor]);
        if (!rows.length) break;
        for (const row of rows) {
          const { submissionId, problemId, contestId, historyId, problemDataVersionId } = row;
          cursor = historyId ?? submissionId;
          counts.scanned++;
          let finding;
          try { finding = compare(row); }
          catch { finding = { unknown: 'INVALID_OR_INCOMPLETE_RESULT' }; }
          if (!finding) continue;
          if (finding.unknown) counts.unknown++;
          else counts.flagged++;
          await emit({ submissionId, problemId, contestId, historyId, problemDataVersionId, ...finding });
        }
      }
    }
    return counts;
  } finally {
    try { await conn.query('ROLLBACK'); } finally { await conn.release(); }
  }
}

async function main() {
  const { values } = parseArgs({ options: { root: { type: 'string' }, config: { type: 'string' } } });
  const root = values.root ?? path.resolve(import.meta.dirname, '..');
  const database = backend('js-yaml').load(fs.readFileSync(
    values.config ?? path.join(root, 'config/backend.yaml'), 'utf8'))?.services?.database;
  if (!database?.database || !['mariadb', 'mysql'].includes(database.type)) throw new Error('Invalid database');
  const { DataSource } = backend('typeorm');
  const ds = new DataSource({ ...database, entities: [], subscribers: [], migrations: [], synchronize: false,
    migrationsRun: false, dropSchema: false, cache: false, logging: false });
  await ds.initialize();
  try {
    const counts = await scoreInventory(ds, async row => {
      if (!process.stdout.write(JSON.stringify(row) + '\n')) await once(process.stdout, 'drain');
    });
    console.log(JSON.stringify({ counts }));
    process.exitCode = counts.flagged || counts.unknown ? 1 : 0;
  } finally { await ds.destroy(); }
}

if (import.meta.main) main().catch(() => {
  console.error('SCORE_INVENTORY_UNAVAILABLE');
  process.exitCode = 2;
});
