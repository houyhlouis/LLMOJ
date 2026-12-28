const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { DataSource } = require("typeorm");

// Keep TypeORM's actual entities, SQL generation, transformers and query runners. SQLite has one
// writer. Its IMMEDIATE transaction is the exclusion mechanism for the portable, sequential bids.
async function sqlite(filename, entities, prefix) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DataSource({ type: "mariadb", database: filename, entityPrefix: prefix, entities });
  await db.buildMetadatas();
  const sql = new DatabaseSync(filename);
  const now = () => new Date().toISOString().replace("T", " ").slice(0, 23);
  sql.function("clock_ms", now);
  sql.function("unix_timestamp", value => Date.parse(value.replace(" ", "T") + "Z") / 1000);
  sql.function("add_micros", (micros, value) =>
    new Date(Date.parse(value.replace(" ", "T") + "Z") + micros / 1000).toISOString().replace("T", " ").slice(0, 23)
  );
  sql.function("get_lock", (_key, _timeout) => 1);
  sql.function("release_lock", _key => 1);
  const defaults = new Map();
  const types = new Map();
  for (const m of db.entityMetadatas) {
    const keys = cols => "(" + cols.map(c => '"' + c.databaseName + '"').join(",") + ")";
    const fields = m.columns.map(c => {
      const generated = c.isGenerated && c.isPrimary && c.generationStrategy === "increment";
      const type = generated
        ? "INTEGER PRIMARY KEY AUTOINCREMENT"
        : c.type === Number || ["boolean", "integer", "int", "smallint", "tinyint", "double", "float"].includes(c.type)
          ? "NUMERIC"
          : "TEXT";
      types.set(m.tableName + "." + c.databaseName, c.type);
      const d = c.default;
      defaults.set(
        m.tableName + "." + c.databaseName,
        typeof d === "function" ? d() : typeof d === "string" ? "'" + d + "'" : d == null ? "NULL" : String(Number(d))
      );
      return '"' + c.databaseName + '" ' + type + (c.isNullable || generated ? "" : " NOT NULL");
    });
    if (!m.primaryColumns.some(c => c.isGenerated)) fields.push("PRIMARY KEY " + keys(m.primaryColumns));
    for (const i of m.indices.filter(i => i.isUnique)) fields.push("UNIQUE " + keys(i.columns));
    sql.exec('CREATE TABLE IF NOT EXISTS "' + m.tableName + '" (' + fields.join(", ") + ")");
  }
  const create = db.createQueryRunner.bind(db);
  db.createQueryRunner = () => {
    const runner = create();
    runner.connect = async () => sql;
    runner.release = async () => {
      runner.isReleased = true;
    };
    runner.query = async (statement, params = [], structured = false) => {
      if (/^SET TRANSACTION/.test(statement)) return [];
      let query = statement
        .trim()
        .replace(/^START TRANSACTION/, "BEGIN IMMEDIATE")
        .replace(/ (?:FOR UPDATE|LOCK IN SHARE MODE)\b/g, "")
        .replace(/^INSERT\s+IGNORE\s+/, "INSERT OR IGNORE ")
        .replace(/JSON_VALUE\(/gi, "json_extract(")
        .replace(/\bLEFT\(([^,]+),\s*(\d+)\)/gi, "substr($1,1,$2)")
        .replace(/\bLEAST\(/gi, "min(")
        .replace(/\bGREATEST\(/gi, "max(")
        .replace(/\bTIMESTAMPADD\(MICROSECOND,\s*/gi, "add_micros(")
        .replace(/\bIF\(/g, "iif(");
      if (/^INSERT/.test(query)) {
        const [, table, columns] = query
          .replaceAll(String.fromCharCode(96), "")
          .match(/^INSERT(?: OR IGNORE)? INTO (\w+) ?\(([^)]+)\)/);
        const names = columns.split(/,\s*/);
        query = query
          .replace(
            /(\(|, )(\?|DEFAULT|\d+|NULL)(?=, |\))/g,
            (() => {
              let index = 0;
              return (_, sep, field) => {
                const col = names[index++ % names.length];
                return sep + (field === "DEFAULT" ? defaults.get(table + "." + col) : field);
              };
            })()
          )
          .replace(" ON DUPLICATE KEY UPDATE ", " ON CONFLICT DO UPDATE SET ")
          .replace(/= VALUES\(([^)]+)\)/g, "= excluded.$1");
      }
      query = query.replace(/(?:CURRENT_TIMESTAMP|NOW)\(\d*\)/gi, "clock_ms()");
      let i = 0;
      const values = [];
      query = query.replace(/\?/g, () => {
        const arg = params[i++];
        const items = Array.isArray(arg) ? arg : [arg];
        for (const v of items)
          values.push(
            v instanceof Date
              ? v.toISOString().replace("T", " ").slice(0, 23)
              : typeof v === "boolean"
                ? Number(v)
                : (v ?? null)
          );
        return items.map(() => "?").join(",");
      });
      assert.equal(i, params.length);
      try {
        const stmt = sql.prepare(query);
        if (/^SELECT/i.test(query)) {
          const records = stmt.all(...values);
          // Match mysql2 before TypeORM hydration, including for aliased and raw projections.
          // MariaDB returns LONGTEXT JSON as text, BIGINT and DECIMAL as strings, DATETIME as Date.
          for (const { name, table, column } of stmt.columns()) {
            const type = types.get(table + "." + column);
            for (const row of records) {
              if (row[name] == null) continue;
              if (type === Date || type === "datetime" || type === "timestamp")
                row[name] = new Date(String(row[name]).replace(" ", "T") + "Z");
              else if (
                type === "bigint" ||
                type === "decimal" ||
                ["seconds", "tokens", "used", "busy", "active"].includes(name)
              )
                row[name] = String(row[name]);
            }
          }
          return structured ? { records, raw: records } : records;
        }
        const { changes, lastInsertRowid } = stmt.run(...values);
        const raw = { affectedRows: changes, insertId: lastInsertRowid };
        return structured ? { affected: changes, raw, records: [] } : raw;
      } catch (error) {
        throw Error(error.message + " in " + query, { cause: error });
      }
    };
    return runner;
  };
  db.destroy = async () => sql.close();
  return db;
}

async function connect({ filename, prefix }, entities, create = false) {
  const config = process.env.LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG;
  if (!config) return scoped(await sqlite(filename, entities, prefix), prefix);
  const options = require("js-yaml").load(readFileSync(config, "utf8")).services.database;
  assert.equal(options.database, "llmoj_test_ai_workspace");
  const db = new DataSource({ ...options, entities, entityPrefix: prefix, synchronize: false });
  await db.initialize();
  if (create) await db.synchronize();
  return scoped(db, prefix);
}

// Admission's aggregate SQL names the production tables directly. Keep both pools inside this test's schema.
function scoped(db, prefix) {
  assert(/^ft_[a-f0-9]+_$/.test(prefix));
  const create = db.createQueryRunner.bind(db);
  db.createQueryRunner = (...args) => {
    const runner = create(...args);
    const query = runner.query.bind(runner);
    runner.query = (sql, ...rest) =>
      query(sql.replace(/\bFROM (ai_usage|ai_reservation)\b/g, "FROM " + prefix + "$1"), ...rest);
    return runner;
  };
  return db;
}
async function retire(db, prefix) {
  if (process.env.LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG)
    for (const meta of db.entityMetadatas) {
      assert(meta.tableName.startsWith(prefix) && /^ft_[a-f0-9]+_$/.test(prefix));
      await db.query("DROP TABLE IF EXISTS " + db.driver.escape(meta.tableName));
    }
  await db.destroy();
}
module.exports = { connect, retire };
