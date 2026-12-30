// Run against the built backend with LIBREOJ_CONFIG_FILE. No Nest startup,
// listeners, object store, Redis, schema synchronization or background jobs.
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export async function checkJudgingData(db, versions, transactionWithRetry, repair = false) {
  const counts = {
    checked: 0,
    match: 0,
    missing: 0,
    stale: 0,
    mismatch: 0,
    activeExpired: 0,
    historicalExpired: 0,
    repaired: 0,
    errors: 0
  };
  let cursor = 0;
  for (;;) {
    const problems = await db.query('SELECT id FROM problem WHERE id > ? ORDER BY id LIMIT 128', [cursor]);
    if (!problems.length) break;
    for (const { id } of problems) {
      cursor = id;
      counts.checked++;
      try {
        const { result } = await transactionWithRetry(db, 'READ COMMITTED', manager =>
          versions.check(manager, id, repair)
        );
        if (result === 'expired') {
          counts.activeExpired++;
          console.error(`Problem ${id}: the current test data have missing files, upload them again`);
          continue;
        }
        counts[result]++;
        if (result !== 'match') {
          if (repair) counts.repaired++;
          console.error(`Problem ${id} judging data ${result}${repair ? ', repaired' : ''}`);
        }
      } catch {
        counts.errors++;
        console.error(`Problem ${id} judging data unavailable`);
      }
    }
  }
  // Retention also removes files from older versions that no active pointer references.
  const [history] = await db.query(`SELECT COUNT(DISTINCT v.id) AS expired FROM problem_data_version v
    LEFT JOIN problem_active_data a ON a.problemId=v.problemId AND a.versionId=v.id
    CROSS JOIN JSON_TABLE(IF(JSON_VALID(v.testData),v.testData,'[]'),
      '$[*]' COLUMNS (uuid CHAR(36) PATH '$.uuid')) AS t
    LEFT JOIN file f ON f.uuid=CAST(t.uuid AS BINARY)
    WHERE a.problemId IS NULL AND f.uuid IS NULL`);
  counts.historicalExpired = Number(history.expired);
  return counts;
}

export function judgingDataExitCode(counts) {
  return counts.errors || counts.activeExpired || counts.missing + counts.stale + counts.mismatch !== counts.repaired
    ? 1
    : 0;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--repair')) throw new Error('Invalid arguments');
  const backend = createRequire(new URL('../apps/backend/package.json', import.meta.url));
  backend('reflect-metadata');
  const { DataSource } = backend('typeorm');
  const { ConfigService } = backend('./dist/config/config.service');
  const config = new ConfigService();
  const { transactionWithRetry } = backend('./dist/database/transaction-retry');
  const { ProblemDataVersionService } = backend('./dist/problem/problem-data-version.service');
  const { readJudgingInputs } = backend('./dist/problem/problem.service');
  const { readContentHashes } = backend('./dist/file/file.service');
  const { ProblemTypeFactoryService } = backend('./dist/problem-type/problem-type-factory.service');
  const create = (type, dependency = config) => {
    const module = backend(
      './dist/problem-type/types/' + type.replace('Answer', '-answer').toLowerCase() + '/problem-type.service'
    );
    return new module['ProblemType' + type + 'Service'](dependency);
  };
  const interaction = create('Interaction');
  const types = new ProblemTypeFactoryService(
    create('Traditional'),
    interaction,
    create('Communication', interaction),
    create('SubmitAnswer')
  );
  const { type, host, port, username, password, database } = config.config.services.database;
  const ds = new DataSource({
    type,
    host,
    port,
    username,
    password,
    database,
    entities: [fileURLToPath(new URL('../apps/backend/dist/**/*.entity.js', import.meta.url))],
    synchronize: false,
    migrationsRun: false,
    logging: false
  });
  await ds.initialize();
  try {
    const versions = new ProblemDataVersionService(
      ds.getRepository('problem_data_version'),
      { readJudgingInputs: (id, manager) => readJudgingInputs(id, manager, types) },
      {
        getContentHashes: (ids, manager, includeUnhashed) =>
          readContentHashes(ids, manager.getRepository('file'), includeUnhashed)
      },
      config
    );
    await versions.onModuleInit();
    const counts = await checkJudgingData(ds, versions, transactionWithRetry, args.includes('--repair'));
    versions.onModuleDestroy();
    console.log(JSON.stringify(counts));
    process.exitCode = judgingDataExitCode(counts);
  } finally {
    await ds.destroy();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error('Judging data check failed. Supply LIBREOJ_CONFIG_FILE and optionally --repair.');
    process.exitCode = 2;
  });
}
