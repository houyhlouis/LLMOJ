import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { AI_RECEIPT_SQL, validateAiExecutionSchema } from "../ai-execution-schema.mjs";
import { validateQueries } from "../upgrade-schema.mjs";

test("private execution evidence matches TypeORM DDL and rejects existing schema drift", async () => {
  const backend = createRequire(new URL("../../apps/backend/package.json", import.meta.url));
  backend("reflect-metadata");
  const { DataSource, Table } = backend("typeorm");
  const ds = new DataSource({
    type: "mariadb",
    database: "metadata_only",
    entities: [fileURLToPath(new URL("../../apps/backend/dist/**/*.entity.js", import.meta.url))]
  });
  await ds.buildMetadatas();
  const { aiRequirements } = backend("./dist/judge/ai-requirements");
  const width = (entity, name) => Number(ds.getMetadata(entity).findColumnWithPropertyName(name).length);
  for (const request of [
    { operation: "controls", buildReceipts: {}, controls: { items: [{ reference: "std" }] } },
    { operation: "protocol", buildReceipts: {}, protocol: { example: { stages: [{ multiple: true }] } } },
    {
      operation: "generate",
      verification: { official: 1, developmentCases: 16 },
      buildReceipts: {},
      selfEvalProbe: 1,
      profiles: { roles: { generator: { wholeProgram: true } } },
      sharedQualification: {},
      holdoutExclusion: {},
      dataset: {}
    }
  ]) {
    assert(request.operation.length <= width("ai_execution", "operation"));
    assert(aiRequirements(request).join(",").length <= width("judge_job", "requirements"));
  }
  const runner = ds.createQueryRunner();
  for (const [index, name] of ["ai_verification_receipt", "ai_dataset_seed"].entries()) {
    const table = Table.create(ds.getMetadata(name), ds.driver);
    const sql = runner.createTableSql(table, false).query;
    assert.deepEqual(validateQueries([sql]), [AI_RECEIPT_SQL[index]]);
    for (const changed of [
      sql.replace(/longtext|varbinary\(128\)/, "text"),
      sql.replace("UNIQUE INDEX", "INDEX"),
      sql.replace("`jobId` varchar(36) NOT NULL", "`jobId` varchar(36) NULL")
    ])
      assert.throws(() => validateQueries([changed]));

    const collation = "utf8mb4_unicode_ci";
    const keys = [...table.indices, { name: "PRIMARY", columnNames: ["id"], isUnique: true }];
    const current = {
      TABLES: [{ type: "BASE TABLE", engine: "InnoDB", collation }],
      COLUMNS: table.columns.map((column, i) => ({
        name: column.name,
        type: ds.driver.createFullType(column),
        nullable: column.isNullable ? "YES" : "NO",
        initial: column.isNullable ? "NULL" : null,
        collation: /char|text/.test(column.type) ? collation : null,
        comment: "",
        extra: "",
        position: i + 1
      })),
      STATISTICS: keys.flatMap(key =>
        key.columnNames.map((col, i) => ({
          name: key.name,
          col,
          position: i + 1,
          nonUnique: Number(!key.isUnique),
          prefix: null,
          type: "BTREE",
          direction: "A"
        }))
      ),
      TABLE_CONSTRAINTS: keys
        .filter(key => key.isUnique)
        .map(({ name }) => ({
          name,
          kind: name === "PRIMARY" ? "PRIMARY KEY" : "UNIQUE"
        }))
    };
    const fixture = rows => ({
      async query(sql, params) {
        if (!params) return [{ count: 1 }];
        if (params[0] !== table.name) return [];
        return rows[sql.match(/information_schema\.(\w+)/)[1]];
      }
    });
    const rest = AI_RECEIPT_SQL.filter(ddl => ddl !== sql);
    await validateAiExecutionSchema(fixture(current), rest);
    await assert.rejects(validateAiExecutionSchema(fixture(current), [...rest, sql]));
    await validateAiExecutionSchema(fixture({ TABLES: [] }), [...rest, sql]);
    await assert.rejects(validateAiExecutionSchema(fixture({ TABLES: [] }), [...rest, sql, sql]));
    for (const change of [
      rows => (rows.TABLES[0].engine = "MyISAM"),
      rows => (rows.COLUMNS[0].nullable = "YES"),
      rows => (rows.COLUMNS[1].collation = "utf8mb4_bin"),
      rows => (rows.COLUMNS[3].type = "varchar(100)"),
      rows => (rows.STATISTICS[0].nonUnique = 1),
      rows => (rows.STATISTICS[1].prefix = 8),
      rows => rows.STATISTICS.pop(),
      rows => rows.TABLE_CONSTRAINTS.push({ name: "extra", kind: "CHECK" })
    ]) {
      const rows = structuredClone(current);
      change(rows);
      await assert.rejects(validateAiExecutionSchema(fixture(rows), rest), /AI execution table schema/);
    }
  }
});
