import { JUDGE_JOB_CREATE_SQL } from './judge-queue-schema.mjs';
import { validateProblemTable } from './problem-authoring-schema.mjs';

// Require an instant add on existing queues. An unsupported engine must refuse
// the change instead of rebuilding the table during the upgrade.
export const REQUIREMENTS_ADD = 'ALTER TABLE `judge_job` ADD `requirements` varchar(255) NULL';
export const REQUIREMENTS_SQL = REQUIREMENTS_ADD + ', ALGORITHM=INSTANT';

export const JUDGING_SQL = Object.freeze([
  'CREATE TABLE `problem_active_data` (`problemId` int NOT NULL, `versionId` int NOT NULL, ' +
    '`digest` char(64) NOT NULL, `revision` char(64) NOT NULL, `generation` bigint NOT NULL, ' +
    'PRIMARY KEY (`problemId`)) ENGINE=InnoDB',
  'ALTER TABLE `problem_active_data` ADD CONSTRAINT `FK_problem_active_data_problem` ' +
    'FOREIGN KEY (`problemId`) REFERENCES `problem`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION',
  'ALTER TABLE `submission` ADD `judgePriority` double NULL',
  'ALTER TABLE `submission` ADD `judgePriorityTaskId` varchar(36) NULL',
  REQUIREMENTS_SQL
]);

// A writer that does not publish a replacement must still invalidate the old
// pointer in its own transaction. Include both sides of a move between problems.
const guards = ['problem_judge_info', 'problem_sample', 'problem_file'].flatMap(table =>
  ['INSERT', 'UPDATE', 'DELETE'].map(event => {
    const name = 'invalidate_' + table + '_' + event.toLowerCase();
    // MariaDB fires once per row. Use singleton primary-key lookups, avoid
    // touching unrelated files, and write only on the first dirty transition.
    const clear = row =>
      `UPDATE problem_active_data SET revision = '' WHERE problemId = ${row}.problemId AND revision <> ''`;
    const file = table === 'problem_file';
    const old = file ? "OLD.type = 'TestData'" : 'TRUE';
    const fresh = file ? "NEW.type = 'TestData'" : 'TRUE';
    const body =
      event === 'UPDATE'
        ? `BEGIN IF ${old} THEN ${clear('OLD')}; END IF; IF ${fresh} AND (NEW.problemId <> OLD.problemId OR NOT (${old})) THEN ${clear('NEW')}; END IF; END`
        : file
          ? `IF ${event === 'INSERT' ? fresh : old} THEN ${clear(event === 'INSERT' ? 'NEW' : 'OLD')}; END IF`
          : clear(event === 'INSERT' ? 'NEW' : 'OLD');
    return { name, table, event, body, sql: `CREATE TRIGGER ${name} AFTER ${event} ON ${table} FOR EACH ROW ${body}` };
  })
);
// Retained versions are immutable to the application. An out-of-band edit
// must force verification before even the next unsampled pin.
const versionBody =
  "UPDATE problem_active_data SET revision = '' WHERE problemId = OLD.problemId AND versionId = OLD.id AND revision <> ''";
guards.push({
  name: 'invalidate_problem_data_version_update',
  table: 'problem_data_version',
  event: 'UPDATE',
  body: versionBody,
  sql:
    'CREATE TRIGGER invalidate_problem_data_version_update AFTER UPDATE ON problem_data_version FOR EACH ROW ' +
    versionBody
});
export const JUDGING_TRIGGERS = Object.freeze(guards.map(guard => guard.sql));

export async function missingJudgingGuards(db, ErrorType = Error) {
  const installed = await db.query(
    'SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tbl, ' +
      'EVENT_MANIPULATION AS evt, ACTION_TIMING AS timing, ACTION_STATEMENT AS body ' +
      'FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()'
  );
  const pending = new Map(guards.map(guard => [guard.name, guard]));
  for (const row of installed) {
    const guard = pending.get(row.name);
    if (
      !guard ||
      guard.table !== row.tbl ||
      guard.event !== row.evt ||
      row.timing !== 'AFTER' ||
      guard.body !== row.body
    )
      throw new ErrorType('Unsupported database trigger');
    pending.delete(row.name);
  }
  return [...pending.values()].map(guard => guard.sql);
}

// Do not use SHOW GRANTS (it can contain authentication material). Restrict
// automatic installation to verifiable direct grants. Escaped underscores in
// database grants are LIKE patterns. No change to global logging policy.
export async function judgingGuardPlan(db, ErrorType = Error) {
  const missing = await missingJudgingGuards(db, ErrorType);
  const [rights] = await db.query(`SELECT @@GLOBAL.log_bin AS logging,
    @@GLOBAL.log_bin_trust_function_creators AS trusted,
    COALESCE(MAX(privilege_type='SUPER'),0) AS privileged,
    COALESCE(MAX(privilege_type='TRIGGER'),0) AS allowed
    FROM (SELECT GRANTEE, PRIVILEGE_TYPE FROM information_schema.USER_PRIVILEGES
      UNION ALL SELECT GRANTEE, PRIVILEGE_TYPE FROM information_schema.SCHEMA_PRIVILEGES
        WHERE DATABASE() LIKE TABLE_SCHEMA) AS grants_for_schema
    WHERE GRANTEE=CONCAT(QUOTE(SUBSTRING_INDEX(CURRENT_USER(),'@',1)),'@',QUOTE(SUBSTRING_INDEX(CURRENT_USER(),'@',-1)))`);
  const reason = !Number(rights?.allowed)
    ? 'TRIGGER privilege unavailable'
    : Number(rights.logging) && !Number(rights.trusted) && !Number(rights.privileged)
      ? 'MariaDB 1419 risk (log_bin enabled, log_bin_trust_function_creators=0, no SUPER)'
      : null;
  if (reason && missing.length) {
    console.error(`Judging guards skipped. ${reason}. Admissions will reconstruct judging data.`);
  }
  return {
    create: reason ? [] : missing,
    // A portable dump deliberately omits all triggers. Its rehearsal installs
    // these too. Only exact, already validated definitions can be credited.
    installed: reason ? [] : JUDGING_TRIGGERS.filter(sql => !missing.includes(sql))
  };
}

export async function validateJudgingSchema(db, queries, ErrorType = Error, plan) {
  const statements = queries.map(q => (typeof q === 'string' ? q : q.query));
  const expect = (sql, required) => {
    if (statements.filter(q => q === sql).length !== Number(required))
      throw new ErrorType('Judging addition does not match existing schema');
  };
  await validateProblemTable(db, expect, ErrorType, JUDGING_SQL, 'problem_active_data', [
    ['problemId', 'int'],
    ['versionId', 'int'],
    ['digest', 'char(64)'],
    ['revision', 'char(64)'],
    ['generation', 'bigint']
  ]);
  const columns =
    'SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, ' +
      'COLUMN_DEFAULT AS initial, EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_KEY AS idx, COLUMN_COMMENT AS comment ' +
      'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND ';
  const fields = await db.query(columns + "TABLE_NAME='submission' AND COLUMN_NAME IN ('judgePriority','judgePriorityTaskId')");
  const requirements = await db.query(columns + "TABLE_NAME='judge_job' AND COLUMN_NAME='requirements'");
  const expected = [
    ['judgePriority', 'double', null],
    ['judgePriorityTaskId', 'varchar(36)', 'utf8mb4_unicode_ci'],
    ['requirements', 'varchar(255)', 'utf8mb4_unicode_ci']
  ];
  fields.push(...requirements);
  if (
    fields.some(
      c =>
        !expected.some(
          ([name, type, collation]) =>
            c.name === name &&
            c.type === type &&
            c.collation === collation &&
            c.nullable === 'YES' &&
            (c.initial === null || c.initial === 'NULL') &&
            c.extra === '' &&
            c.idx === '' &&
            c.comment === ''
        )
    ) ||
    new Set(fields.map(c => c.name)).size !== fields.length
  )
    throw new ErrorType('Unsupported existing judging column');
  expected.forEach(([name], i) => {
    const created = name === 'requirements' && statements.includes(JUDGE_JOB_CREATE_SQL);
    expect(JUDGING_SQL[i + 2], !created && !fields.some(c => c.name === name));
  });
  const { create } = plan ?? (await judgingGuardPlan(db, ErrorType));
  for (const sql of JUDGING_TRIGGERS) expect(sql, create.includes(sql));
}
