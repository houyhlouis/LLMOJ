// Additive DDL for per-job retry/replay admission and per-session logout retry.
const tables = [
  {
    name: 'ai_job_action',
    sql: 'CREATE TABLE `ai_job_action` (`jobId` varchar(36) NOT NULL, `ownerId` int NOT NULL, ' +
      '`kind` varchar(8) NOT NULL, `token` char(36) NOT NULL, `expiresAt` datetime(3) NOT NULL, ' +
      'INDEX `IDX_ai_job_action_owner` (`ownerId`, `kind`, `expiresAt`), PRIMARY KEY (`jobId`)) ENGINE=InnoDB',
    columns: { jobId: 'varchar(36)', ownerId: 'int', kind: 'varchar(8)', token: 'char(36)', expiresAt: 'datetime(3)' },
    indexes: { PRIMARY: ['jobId'], IDX_ai_job_action_owner: ['ownerId', 'kind', 'expiresAt'] }
  },
  {
    name: 'session_revocation',
    sql: 'CREATE TABLE `session_revocation` (`userId` int NOT NULL, `sessionId` bigint NOT NULL, ' +
      '`requestedAt` datetime NOT NULL, PRIMARY KEY (`userId`, `sessionId`)) ENGINE=InnoDB',
    columns: { userId: 'int', sessionId: 'bigint', requestedAt: 'datetime' },
    indexes: { PRIMARY: ['userId', 'sessionId'] }
  }
];
export const JOB_SESSION_STATE_SQL = Object.freeze(tables.map(table => table.sql));

export async function validateJobSessionStateSchema(connection, queries, ErrorType = Error) {
  const statements = queries.map(q => typeof q === 'string' ? q : q.query);
  for (const { name, sql, columns, indexes } of tables) {
    const found = await connection.query('SELECT TABLE_TYPE AS type, ENGINE AS engine FROM information_schema.TABLES ' +
      'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [name]);
    if (statements.filter(q => q === sql).length !== Number(found.length === 0))
      throw new ErrorType('Table addition does not match existing ' + name);
    if (!found.length) continue;
    const invalid = () => { throw new ErrorType('Unsupported existing ' + name + ' schema'); };
    if (found.length !== 1 || found[0].engine !== 'InnoDB' || found[0].type !== 'BASE TABLE') invalid();
    const fields = await connection.query('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, ' +
      'COLUMN_DEFAULT AS initial, EXTRA AS extra, COLLATION_NAME AS collation FROM information_schema.COLUMNS ' +
      'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [name]);
    if (fields.length !== Object.keys(columns).length || fields.some(f =>
      columns[f.name] !== f.type.replace(/^(int|bigint)\(\d+\)$/, '$1') || f.nullable !== 'NO' || f.initial !== null ||
      f.extra !== '' || f.collation !== (/char/.test(f.type) ? 'utf8mb4_unicode_ci' : null))) invalid();
    const keys = await connection.query('SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, ' +
      'NON_UNIQUE AS nonUnique, SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS ' +
      'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [name]);
    if (keys.length !== Object.values(indexes).flat().length || keys.some(k =>
      indexes[k.name]?.[Number(k.position) - 1] !== k.col || Number(k.nonUnique) !== Number(k.name !== 'PRIMARY') ||
      k.prefix !== null || k.type !== 'BTREE')) invalid();
  }
}
