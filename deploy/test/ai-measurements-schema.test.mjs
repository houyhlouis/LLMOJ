import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AI_MEASUREMENTS_SQL as ddl, validateAiMeasurementsSchema as validate } from "../ai-measurements-schema.mjs";
import { SchemaCompatibilityError, validateQueries } from "../upgrade-schema.mjs";

test("event and accounting additions match compiled TypeORM metadata byte for byte", async () => {
  const backend = createRequire(new URL("../../apps/backend/package.json", import.meta.url));
  backend("reflect-metadata");
  const { DataSource, Table } = backend("typeorm");
  const ds = new DataSource({
    type: "mariadb",
    database: "metadata_only",
    entities: [fileURLToPath(new URL("../../apps/backend/dist/**/*.entity.js", import.meta.url))]
  });
  await ds.buildMetadatas();
  const runner = ds.createQueryRunner();
  const table = name => Table.create(ds.getMetadata(name), ds.driver);
  const usage = table("ai_usage");
  const index = usage.indices.find(key => key.name === "IDX_ai_usage_owner_job_created");
  assert.deepEqual(index.columnNames, ["ownerId", "jobId", "createdAt", "id"]);
  for (const existing of [
    ["ownerId", "createdAt"],
    ["ownerId", "responseHash"]
  ]) {
    assert.ok(usage.indices.some(key => key.columnNames.join() === existing.join()));
    assert.notDeepEqual(index.columnNames.slice(0, existing.length), existing);
  }
  const column = usage.columns.find(c => c.name === "accounting");
  assert.deepEqual(
    validateQueries([
      runner.createTableSql(table("ai_job_event"), false),
      "ALTER TABLE `ai_usage` ADD " + runner.buildCreateColumnSql(column, false),
      runner.createIndexSql(usage, index)
    ]),
    ddl
  );
  for (const sql of ddl)
    assert.throws(
      () => validateQueries([sql.replace("longtext", "text").replace("`createdAt`, `id`", "`id`, `createdAt`")]),
      SchemaCompatibilityError
    );
});

test("either interruption point resumes once and metadata drift is refused", async () => {
  const column = ([name, type]) => ({
    name,
    type,
    nullable: "NO",
    initial: null,
    extra: name === "id" ? "auto_increment" : "",
    comment: "",
    collation: /varchar|longtext/.test(type) ? "utf8mb4_unicode_ci" : null
  });
  const columns = Object.entries({
    id: "bigint(20)",
    jobId: "varchar(36)",
    kind: "varchar(24)",
    payload: "longtext",
    createdAt: "datetime(3)",
    expiresAt: "datetime(3)"
  }).map(column);
  const accounting = { ...column(["accounting", "longtext"]), nullable: "YES" };
  const keys = [
    ["PRIMARY", "id", 1],
    ["IDX_ai_job_event_job", "jobId", 1],
    ["IDX_ai_job_event_job", "id", 2],
    ["IDX_ai_job_event_expiry", "expiresAt", 1]
  ].map(([name, col, position]) => ({
    name,
    col,
    position,
    nonUnique: Number(name !== "PRIMARY"),
    prefix: null,
    type: "BTREE"
  }));
  const usageIndex = ["ownerId", "jobId", "createdAt", "id"].map((col, i) => ({
    name: "IDX_ai_usage_owner_job_created",
    col,
    position: i + 1,
    nonUnique: 1,
    prefix: null,
    type: "BTREE",
    direction: "A"
  }));
  const db = ({
    jobIndex = usageIndex,
    events = true,
    usage = true,
    fields = columns,
    ledger = accounting,
    indexes = keys,
    engine = "InnoDB",
    extra = []
  } = {}) => ({
    query: async (sql, [name]) => {
      if (name === "ai_usage") return sql.includes("STATISTICS") ? jobIndex : usage ? [ledger] : [];
      assert.equal(name, "ai_job_event");
      if (sql.includes("information_schema.TABLES "))
        return events ? [{ type: "BASE TABLE", engine, collation: "utf8mb4_unicode_ci" }] : [];
      if (sql.includes("COLUMNS")) return fields;
      if (sql.includes("STATISTICS")) return indexes;
      assert.match(sql, /TABLE_CONSTRAINTS/);
      return [{ kind: "PRIMARY KEY" }, ...extra];
    }
  });
  for (const events of [true, false])
    for (const usage of [true, false])
      for (const jobIndex of [usageIndex, []]) {
        const plan = ddl.filter((_, i) => ![events, usage, jobIndex.length][i]);
        await validate(db({ events, usage, jobIndex }), plan);
        await assert.rejects(validate(db({ events, usage, jobIndex }), [...plan, ddl[0]]), /DDL/);
      }
  for (const invalid of [
    { jobIndex: usageIndex.slice(0, -1) },
    ...[
      { nonUnique: 0 },
      { col: "responseHash" },
      { position: 4 },
      { prefix: 8 },
      { direction: "D" },
      { type: "HASH" }
    ].map(change => ({ jobIndex: [{ ...usageIndex[0], ...change }, ...usageIndex.slice(1)] })),
    { fields: columns.slice(1) },
    { indexes: keys.slice(1) },
    { extra: [{ kind: "CHECK" }] },
    { engine: "MyISAM" },
    { ledger: { ...accounting, nullable: "NO" } },
    { ledger: { ...accounting, initial: "0" } }
  ])
    await assert.rejects(validate(db(invalid), []), /Unsupported/);
});
