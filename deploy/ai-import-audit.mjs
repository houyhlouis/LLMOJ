#!/usr/bin/env node
// Read only the current mappings. A remaining attachment is not evidence of a past download.
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';

const backend = createRequire(new URL('../apps/backend/package.json', import.meta.url));

function risk(name) {
  if (/^original-[\da-f-]{36}\.zip$/i.test(name)) return 'ORIGINAL_ZIP';
  if (/\.(zip|rar|tar|gz|xz|7z)$/i.test(name)) return 'ARCHIVE';
  if (/\.(in|ans|out)$/i.test(name)) return 'VALIDATION_DATA';
  if (/\.(cpp|cc|h|hpp|py|java|cxx|c|pas|rs|exe|sh)$/i.test(name) ||
      /check|spj|validat|manager|grader|interact|solution|helper/i.test(name)) return 'HELPER_OR_HEADER';
  if (!/\.(pdf|md|png|jpe?g|webp|gif)$/i.test(name) || /private|hidden|secret|testdata/i.test(name))
    return 'UNCLASSIFIED';
}

export async function auditImports(ds, emit) {
  const conn = ds.createQueryRunner();
  const counts = { scanned: 0, flagged: 0, unknown: 0 };
  await conn.connect();
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION READ ONLY');
    let last = '';
    for (;;) {
      const jobs = await conn.query(
        "SELECT j.id, j.problemId, p.isPublic, p.isArchived FROM ai_job j LEFT JOIN problem p ON p.id=j.problemId " +
        "WHERE j.action='import' AND j.problemId IS NOT NULL AND j.id > ? " +
        "AND JSON_EXTRACT(j.input, '$.attachmentSelection.digest') IS NULL ORDER BY j.id LIMIT 200", [last]);
      if (!jobs.length) break;
      for (const job of jobs) {
        last = job.id;
        counts.scanned++;
        const reasons = new Set();
        if (job.isPublic == null) reasons.add('PROBLEM_UNAVAILABLE');
        else {
          let filename = '';
          for (;;) {
            const files = await conn.query(
              "SELECT filename FROM problem_file WHERE problemId=? AND type='AdditionalFile' " +
              "AND filename > ? ORDER BY filename LIMIT 200", [job.problemId, filename]);
            for (const file of files) {
              const reason = risk(file.filename);
              if (reason) reasons.add(reason);
            }
            if (files.length < 200) break;
            filename = files.at(-1).filename;
          }
        }
        if (!reasons.size) continue;
        if (job.isPublic == null) counts.unknown++;
        else counts.flagged++;
        await emit({
          jobId: job.id, problemId: job.problemId, reasons: [...reasons].sort(),
          visibility: job.isPublic == null ? 'unknown' : job.isArchived ? 'archived' : job.isPublic ? 'public' : 'private',
          provenance: 'unconfirmed', historicalAccess: 'unknown'
        });
      }
    }
    return counts;
  } finally {
    try { await conn.query('ROLLBACK'); } finally { await conn.release(); }
  }
}

export function auditOptions(args) {
  return parseArgs({ args, options: { config: { type: 'string' } } }).values;
}

async function main() {
  const { config } = auditOptions(process.argv.slice(2));
  const database = backend('js-yaml').load(fs.readFileSync(
    config ?? path.resolve(import.meta.dirname, '../config/backend.yaml'), 'utf8'))?.services?.database;
  if (!database?.database || !['mariadb', 'mysql'].includes(database.type)) throw new Error();
  const { DataSource } = backend('typeorm');
  const ds = new DataSource({ ...database, entities: [], subscribers: [], migrations: [], synchronize: false,
    migrationsRun: false, dropSchema: false, cache: false, logging: false });
  await ds.initialize();
  try {
    const counts = await auditImports(ds, async row => {
      if (!process.stdout.write(JSON.stringify(row) + '\n')) await once(process.stdout, 'drain');
    });
    console.log(JSON.stringify({ counts }));
    process.exitCode = counts.flagged || counts.unknown ? 1 : 0;
  } finally { await ds.destroy(); }
}

if (import.meta.main) main().catch(() => {
  console.error('IMPORT_INVENTORY_UNAVAILABLE');
  process.exitCode = 2;
});
