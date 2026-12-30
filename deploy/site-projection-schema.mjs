// Active Hack and Self Eval snapshots. Backfilled before the first cleanup.
const definitions = [
  {table:'active_task_file', fields:{uuid:'char(36)',taskId:'char(36)'},
    keys:['PRIMARY:1:uuid','PRIMARY:2:taskId','IDX_active_task_file_task:1:taskId']},
  {table:'site_operation', fields:{ownerId:'int',operationId:'char(36)',action:'varchar(16)',digest:'char(64)',recordId:'varchar(36)',acceptedAt:'datetime(3)'},
    keys:['PRIMARY:1:ownerId','PRIMARY:2:operationId','PRIMARY:3:action','IDX_site_operation_age:1:acceptedAt']}
];
export const SITE_PROJECTION_SQL = Object.freeze([
  'CREATE TABLE `active_task_file` (`uuid` char(36) NOT NULL, `taskId` char(36) NOT NULL, ' +
    'INDEX `IDX_active_task_file_task` (`taskId`), PRIMARY KEY (`uuid`, `taskId`)) ENGINE=InnoDB',
  'CREATE TABLE `site_operation` (`ownerId` int NOT NULL, `operationId` char(36) NOT NULL, `action` varchar(16) NOT NULL, ' +
    '`digest` char(64) NOT NULL, `recordId` varchar(36) NOT NULL, `acceptedAt` datetime(3) NOT NULL, ' +
    'INDEX `IDX_site_operation_age` (`acceptedAt`), PRIMARY KEY (`ownerId`, `operationId`, `action`)) ENGINE=InnoDB'
]);

export async function validateSiteProjectionSchema(connection, queries, ErrorType = Error) {
  const statements = queries.map(q => typeof q === 'string' ? q : q.query);
  for (const [index, definition] of definitions.entries())
    await validateTable(connection, statements, definition, SITE_PROJECTION_SQL[index], ErrorType);
}

async function validateTable(connection, statements, {table, fields:columns, keys:expected}, ddl, ErrorType) {
  const info = (query, args = [table]) => connection.query(query, args);
  const found = await info('SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation FROM information_schema.TABLES ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
  if (statements.filter(q => q === ddl).length !== Number(found.length === 0))
    throw new ErrorType(table+' addition does not match existing schema');
  if (!found.length) return;
  const invalid = () => { throw new ErrorType('Unsupported existing '+table+' schema'); };
  if (found.length !== 1 || found[0].type !== 'BASE TABLE' || found[0].engine !== 'InnoDB' || found[0].collation !== 'utf8mb4_unicode_ci') invalid();
  const fields = await info('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS initial, ' +
    'EXTRA AS extra, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
  if (fields.length !== Object.keys(columns).length || new Set(fields.map(f => f.name)).size !== fields.length || fields.some(f =>
    columns[f.name] !== f.type.replace(/^int\(\d+\)$/, 'int') || f.nullable !== 'NO' ||
    f.initial !== null || f.extra !== '' || f.comment !== '' || f.collation !== (/char/.test(f.type)?'utf8mb4_unicode_ci':null))) invalid();
  const keys = await info('SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, ' +
    'SUB_PART AS prefix, INDEX_TYPE AS type FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
  if (keys.length !== expected.length || new Set(keys.map(k => k.name + ':' + k.position)).size !== expected.length ||
    keys.some(k => !expected.includes(k.name+':'+k.position+':'+k.col) ||
    Number(k.nonUnique) !== Number(k.name !== 'PRIMARY') || k.prefix !== null || k.type !== 'BTREE')) invalid();
  const constraints = await info('SELECT CONSTRAINT_TYPE AS kind FROM information_schema.TABLE_CONSTRAINTS ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?');
  if (constraints.length !== 1 || constraints[0].kind !== 'PRIMARY KEY') invalid();
}
