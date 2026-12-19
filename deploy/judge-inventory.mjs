#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const backend = createRequire(new URL('../apps/backend/package.json', import.meta.url));
const json = value => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
};
const affectedChecker = value => value?.type === 'custom' && ['qduoj', 'hustoj', 'domjudge'].includes(value.interface);
const byId = (a, b) => a.problemId - b.problemId || (a.submissionId ?? 0) - (b.submissionId ?? 0) ||
  (a.hackId ?? 0) - (b.hackId ?? 0);

// A configuration can be scored with omitted weights. Report only unsafe totals or an unusable group.
function configurationIssues(row, filenames, { allocationError, pairTestcaseFiles }) {
  const info = json(row.judgeInfo);
  if (!info || typeof info !== 'object' || Array.isArray(info)) return [{ reason: 'INVALID_JUDGE_INFO' }];
  if (info.subtasks == null) {
    const pairs = pairTestcaseFiles(filenames, {
      direction: row.type === 'SubmitAnswer' ? 'outputToInput' : 'inputToOutput',
      counterpartOptional: row.type !== 'Traditional'
    });
    if (pairs.ambiguous.length) return [{ reason: 'AMBIGUOUS_TESTCASE_FILES', sets: new Set(pairs.ambiguous.map(i => i.group)).size }];
    return pairs.pairs.length ? [] : [{ reason: 'NO_TESTCASES' }];
  }
  if (!Array.isArray(info.subtasks) || !info.subtasks.length) return [{ reason: 'NO_TESTCASES' }];
  const issues = [];
  const check = (items, subtask) => {
    const scope = subtask == null ? {} : { subtask };
    if (!Array.isArray(items) || !items.length || items.some(item => !item || typeof item !== 'object')) {
      issues.push({ reason: 'INVALID_SCORING_GROUP', ...scope });
      return;
    }
    const error = allocationError(items);
    if (error) issues.push({ reason: 'POINTS_' + error.kind.toUpperCase(), ...scope,
      ...(typeof error.sum === 'number' && Number.isFinite(error.sum) ? { sum: error.sum } : {}) });
  };
  check(info.subtasks);
  info.subtasks.forEach((group, i) => check(group?.testcases, i + 1));
  return issues;
}

export async function judgeInventory(ds) {
  const protocol = backend('@libreoj/judge-protocol');
  const { hackTargetFingerprint } = backend('./dist/submission/submission-fingerprint.js');
  const conn = ds.createQueryRunner();
  const groups = { configurations: [], legacyNullPins: [], danglingPins: [], checkerFailures: [], hackTargets: [] };
  const notDeterminableFromDatabase = [];
  await conn.connect();
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION READ ONLY');
    const settings = await conn.query('SELECT p.id AS problemId, p.type, j.judgeInfo FROM problem p ' +
      'JOIN problem_judge_info j ON j.problemId=p.id ORDER BY p.id');
    const fileRows = await conn.query("SELECT problemId, filename FROM problem_file WHERE type='TestData' ORDER BY problemId, filename");
    const names = new Map();
    for (const { problemId, filename } of fileRows) {
      if (!names.has(problemId)) names.set(problemId, []);
      names.get(problemId).push(filename);
    }
    const current = new Map();
    for (const row of settings) {
      current.set(row.problemId, json(row.judgeInfo)?.checker);
      const issues = configurationIssues(row, names.get(row.problemId) || [], protocol);
      if (issues.length) groups.configurations.push({ problemId: row.problemId, issues });
    }
    const pins = await conn.query('SELECT s.id AS submissionId, s.problemId, s.problemDataVersionId AS versionId ' +
      'FROM submission s LEFT JOIN problem_data_version v ON v.id=s.problemDataVersionId AND v.problemId=s.problemId ' +
      'WHERE v.id IS NULL');
    for (const row of pins) groups[row.versionId == null ? 'legacyNullPins' : 'danglingPins'].push(row);

    const failures = await conn.query("SELECT DISTINCT f.submissionId, s.problemId, f.versionId, " +
      "JSON_EXTRACT(v.judgeInfo, '$.checker') AS checker FROM (" +
      "SELECT id AS submissionId, problemDataVersionId AS versionId FROM submission WHERE status='JudgementFailed' UNION " +
      "SELECT submissionId, problemDataVersionId AS versionId FROM submission_result_history WHERE status='JudgementFailed'" +
      ") f JOIN submission s ON s.id=f.submissionId LEFT JOIN problem_data_version v ON v.id=f.versionId AND v.problemId=s.problemId");
    const checkerCandidates = new Map();
    for (const { problemId, submissionId, versionId, checker } of failures) {
      if (!checker) notDeterminableFromDatabase.push({ problemId, submissionId, reason: 'HISTORICAL_CHECKER_UNKNOWN' });
      const source = versionId == null ? 'currentConfiguration' : 'pinnedVersion';
      if (affectedChecker(versionId == null ? current.get(problemId) : json(checker))) {
        const previous = checkerCandidates.get(submissionId);
        if (!previous || source === 'pinnedVersion') checkerCandidates.set(submissionId, { problemId, submissionId, source });
      }
    }
    groups.checkerFailures.push(...checkerCandidates.values());

    // Return only the referenced UUIDs to the process. The snapshot also contains private source and validator code.
    const hacks = await conn.query("SELECT h.id AS hackId, h.problemId, h.submissionId, s.id AS target, d.submissionId AS detail, " +
      "s.problemDataVersionId AS pin, v.id AS version, JSON_EXTRACT(h.snapshot, '$.testData') AS files " +
      "FROM hack h LEFT JOIN submission s ON s.id=h.submissionId AND s.problemId=h.problemId " +
      "LEFT JOIN submission_detail d ON d.submissionId=s.id LEFT JOIN problem_data_version v ON v.id=s.problemDataVersionId AND v.problemId=s.problemId");
    // Only an in-flight challenge still needs to match the target attempt. Read source solely to recompute its
    // protocol fingerprint in memory; none of these private fields is part of the inventory report.
    const active = await conn.query("SELECT h.id AS hackId, h.targetFingerprint, s.id, s.status, s.submitTime, s.score, " +
      "s.taskId, s.problemDataVersionId, d.content, JSON_EXTRACT(d.result, '$.completion') AS completion " +
      "FROM hack h JOIN submission s ON s.id=h.submissionId AND s.problemId=h.problemId " +
      "JOIN submission_detail d ON d.submissionId=s.id WHERE h.taskId IS NOT NULL");
    const stale = new Set(active.filter(row => row.taskId || row.targetFingerprint !== hackTargetFingerprint(
      { ...row, submitTime: new Date(row.submitTime) }, { content: json(row.content), result: { completion: json(row.completion) } }
    )).map(row => row.hackId));
    const references = await conn.query('SELECT hp.problemId, hp.referenceSubmissionId AS submissionId, s.id AS target, ' +
      'd.submissionId AS detail, s.problemDataVersionId AS pin, v.id AS version, s.status, s.taskId, v.testData AS files ' +
      'FROM hack_problem hp LEFT JOIN submission s ON s.id=hp.referenceSubmissionId AND s.problemId=hp.problemId ' +
      'LEFT JOIN submission_detail d ON d.submissionId=s.id LEFT JOIN problem_data_version v ON v.id=s.problemDataVersionId AND v.problemId=s.problemId ' +
      'WHERE hp.standardContent IS NULL');
    const targets = [...hacks, ...references];
    const fileIds = targets.map(row => {
      const files = json(row.files);
      return Array.isArray(files) ? files.map(f => f?.uuid) : Object.values(files || {});
    });
    const uuids = [...new Set(fileIds.flat().filter(id => typeof id === 'string'))];
    const present = new Set();
    for (let offset = 0; offset < uuids.length; offset += 500) {
      const batch = uuids.slice(offset, offset + 500);
      const rows = await conn.query('SELECT uuid FROM file WHERE uuid IN (' + batch.map(() => '?').join(',') + ')', batch);
      rows.forEach(row => present.add(row.uuid));
    }
    targets.forEach((row, i) => {
      const ids = { problemId: row.problemId, submissionId: row.submissionId, ...(row.hackId != null && { hackId: row.hackId }) };
      const issues = [];
      if (row.target == null || row.detail == null) issues.push('MISSING_TARGET');
      else if (row.pin != null && row.version == null) issues.push('MISSING_DATA_VERSION');
      if (stale.has(row.hackId)) issues.push('STALE_TARGET_FINGERPRINT');
      if (row.hackId == null && row.target && (row.status !== 'Accepted' || row.taskId)) issues.push('REFERENCE_NOT_ACCEPTED');
      if (row.hackId != null && (!json(row.files) || Array.isArray(json(row.files)))) issues.push('INVALID_SNAPSHOT');
      if (fileIds[i].some(id => !present.has(id))) issues.push('MISSING_RETAINED_FILE');
      if (issues.length) groups.hackTargets.push({ ...ids, issues });
    });
    for (const values of Object.values(groups)) values.sort(byId);
    if (pins.some(row => row.versionId == null)) notDeterminableFromDatabase.push({ reason: 'NULL_PIN_ORIGIN_UNKNOWN' });
    if (targets.length) notDeterminableFromDatabase.push({ reason: 'OBJECT_CONTENT_REQUIRES_STORAGE_CHECK' });
    const affectedProblemIds = [...new Set(Object.values(groups).flat().map(row => row.problemId))].sort((a, b) => a - b);
    return { counts: Object.fromEntries(Object.entries(groups).map(([key, rows]) => [key, rows.length])),
      ...groups, affectedProblemIds, notDeterminableFromDatabase };
  } finally {
    try { await conn.query('ROLLBACK'); } finally { await conn.release(); }
  }
}

export function inventoryStatus(report) {
  return Object.values(report.counts).some(Boolean) ? 1 : 0;
}

export function formatInventory(report) {
  const lines = [];
  for (const [name, count] of Object.entries(report.counts)) {
    lines.push(name + ' (' + count + ')');
    for (const row of report[name]) lines.push('  ' + JSON.stringify(row));
  }
  lines.push('Affected problem IDs: ' + (report.affectedProblemIds.join(', ') || 'none'));
  for (const row of report.notDeterminableFromDatabase) lines.push('Not determinable from the database: ' + JSON.stringify(row));
  return lines.join('\n');
}

async function main(args) {
  let root = path.resolve(path.dirname(process.argv[1]), '..');
  let config, machine = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') machine = true;
    else if (args[i] === '--root' && args[i + 1]) root = path.resolve(args[++i]);
    else if (args[i] === '--config' && args[i + 1]) config = path.resolve(args[++i]);
    else throw new Error('INVALID_ARGUMENTS');
  }
  const require = createRequire(path.join(root, 'apps/backend/package.json'));
  const database = require('js-yaml').load(fs.readFileSync(config || path.join(root, 'config/backend.yaml'), 'utf8'))?.services?.database;
  if (!database?.database || !['mariadb', 'mysql'].includes(database.type)) throw new Error('DATABASE_CONFIGURATION_REQUIRED');
  const { DataSource } = require('typeorm');
  const ds = new DataSource({ ...database, entities: [], synchronize: false, migrationsRun: false, logging: false });
  await ds.initialize();
  try {
    const report = await judgeInventory(ds);
    process.stdout.write((machine ? JSON.stringify(report) : formatInventory(report)) + '\n');
    return inventoryStatus(report);
  } finally { await ds.destroy(); }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(() => {
    console.error('JUDGE_INVENTORY_UNAVAILABLE');
    process.exitCode = 2;
  });
}
