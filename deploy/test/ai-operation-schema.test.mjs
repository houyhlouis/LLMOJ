import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { AI_WORKSPACE_SQL as sql, validateAiWorkspaceSchema as validate } from "../ai-operation-schema.mjs";
import { validateQueries } from "../upgrade-schema.mjs";

const backend = createRequire(new URL("../../apps/backend/package.json", import.meta.url));
backend("reflect-metadata");
const { DataSource, Table } = backend("typeorm");
const { AiJobEntity } = backend("./dist/ai/ai.entity.js");
const { AiArtifactEntity } = backend("./dist/ai/artifact/artifact.entity.js");
const { AiOperationDependencyEntity, AiOperationEntity, AiSessionEntity } = backend(
  "./dist/ai/operation/operation.entity.js"
);
const collation = "utf8mb4_unicode_ci";

function indexRows(indices) {
  return indices.flatMap(key =>
    key.columnNames.map((col, i) => ({
      name: key.name,
      position: i + 1,
      col,
      nonUnique: Number(!key.isUnique),
      prefix: null,
      type: "BTREE",
      direction: "A"
    }))
  );
}

test("the entire workspace plan matches MariaDB metadata, resumes and refuses drift", async () => {
  const entities = [AiSessionEntity, AiArtifactEntity, AiOperationEntity, AiOperationDependencyEntity];
  const db = new DataSource({ type: "mariadb", database: "metadata_only", entities: [...entities, AiJobEntity] });
  await db.buildMetadatas();
  const runner = db.createQueryRunner();
  const table = model => Table.create(db.getMetadata(model), db.driver);
  const job = table(AiJobEntity);
  const index = job.indices.find(i => i.name === "UQ_ai_job_owner_operation");
  const columns = job.columns.filter(c => ["clientOperationId", "requestDigest"].includes(c.name));
  const plan = [
    ...entities.map(entity => runner.createTableSql(table(entity), false)),
    ...columns.map(c => "ALTER TABLE `ai_job` ADD " + runner.buildCreateColumnSql(c, false)),
    runner.createIndexSql(job, index)
  ];
  assert.deepEqual(validateQueries(plan), sql);
  assert.equal(sql.length, 7);
  for (const ddl of sql)
    assert.throws(() => validateQueries([ddl.replace(/varchar\(36\)|char\(64\)|UNIQUE INDEX/, "text")]));
  const rows = parts =>
    parts.map((c, i) => ({
      name: c.name,
      type: db.driver.createFullType(c),
      nullable: c.isNullable ? "YES" : "NO",
      initial: c.isNullable ? "NULL" : null,
      extra: "",
      comment: "",
      position: i + 1,
      collation: /text|char/.test(c.type) ? collation : null
    }));
  const metadata = {};
  const ds = {
    async query(query, params) {
      const tab = params?.[0] || "ai_job";
      return metadata[tab]?.[query.match(/information_schema\.(\w+)/)[1]] || [];
    }
  };
  await validate(ds, sql);
  for (const [position, entity] of entities.entries()) {
    const t = table(entity);
    const keys = [...t.indices, { name: "PRIMARY", columnNames: t.primaryColumns.map(c => c.name), isUnique: true }];
    metadata[t.name] = {
      TABLES: [{ type: "BASE TABLE", engine: "InnoDB", collation }],
      COLUMNS: rows(t.columns),
      STATISTICS: indexRows(keys),
      TABLE_CONSTRAINTS: keys
        .filter(k => k.isUnique)
        .map(k => ({ name: k.name, kind: k.name === "PRIMARY" ? "PRIMARY KEY" : "UNIQUE" }))
    };
    const rest = sql.slice(position + 1);
    await validate(ds, rest);
    await assert.rejects(validate(ds, [...rest, sql[position]]));
    for (const [field, key, value] of [
      ["COLUMNS", "name", "unknown"],
      ["COLUMNS", "type", "text"],
      ["COLUMNS", "collation", "utf8mb4_bin"],
      ["STATISTICS", "type", "HASH"],
      ["STATISTICS", "prefix", 2],
      ["TABLE_CONSTRAINTS", "kind", "FOREIGN KEY"]
    ]) {
      const row = metadata[t.name][field][0],
        previous = row[key];
      row[key] = value;
      await assert.rejects(validate(ds, rest));
      row[key] = previous;
    }
  }
  metadata.ai_job = { COLUMNS: rows(columns.slice(0, 1)) };
  await validate(ds, sql.slice(-2));
  metadata.ai_job.COLUMNS = rows(columns);
  await validate(ds, sql.slice(-1));
  metadata.ai_job.STATISTICS = indexRows([index]).map(({ col, ...row }) => ({ ...row, name: col }));
  await validate(ds, []);
  await assert.rejects(validate(ds, sql));
  metadata.ai_job.STATISTICS[0].nonUnique = 1;
  await assert.rejects(validate(ds, []));
  metadata.ai_job.STATISTICS[0].nonUnique = 0;
  metadata.ai_job.COLUMNS[1].nullable = "NO";
  await assert.rejects(validate(ds, []));
});
