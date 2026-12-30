// Run the production MariaDB query builders over a deterministic in-memory data set.
// Record every returned row, including counts. CI also exercises the server dialect.
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const fs = require("node:fs");
const ts = require("typescript");
const { DataSource } = require("typeorm");
require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2020,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
      }
    }).outputText,
    filename
  );
const main = require.resolve("../main.ts");
require.cache[main] ??= { id: main, filename: main, loaded: true, exports: { appGitRepoInfo: {} } };
String.prototype.format ??= function (...args) {
  return require("node:util").format(String(this), ...args);
};
const { requestContext } = require("../common/request-context.ts");
const { UserPrivilegeService } = require("../user/user-privilege.service.ts");
const { PermissionService } = require("../permission/permission.service.ts");
const { ProblemAccessService } = require("../problem/problem-access.service.ts");
const { ProblemService } = require("../problem/problem.service.ts");
const { SubmissionService } = require("../submission/submission.service.ts");
const { SubmissionAccessService } = require("../submission/submission-access.service.ts");
const { ContestAccessService } = require("../contest/contest-access.service.ts");
const { DiscussionService } = require("../discussion/discussion.service.ts");
const { UserService } = require("../user/user.service.ts");

const bare = (Class, data) => Object.assign(Object.create(Class.prototype), data);
const request = work => requestContext.run({}, work);
const bind = value =>
  typeof value === "boolean" || value instanceof Date
    ? +value
    : value == null
      ? null
      : typeof value === "object"
        ? JSON.stringify(value)
        : value;

async function site(t) {
  const source = new DataSource({
    type: "mariadb",
    database: "site_query",
    entities: [path.join(__dirname, "../**/*.entity.ts")]
  });
  await source.buildMetadatas();
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.function("JSON_CONTAINS", (value, item) => (value == null ? 0 : +JSON.parse(value).includes(JSON.parse(item))));
  sql.function("JSON_LENGTH", value => JSON.parse(value).length);
  sql.function("LEAST", Math.min);
  sql.function("NOW", _precision => Date.now());
  sql.function("TIMESTAMPDIFF", (_unit, start, end) => Math.trunc((end - start) / 86400000));
  const tables = new Set([
    "user",
    "user_privilege",
    "user_permission_rule",
    "group_membership",
    "permission_for_user",
    "permission_for_group",
    "problem",
    "problem_tag",
    "problem_tag_map",
    "localized_content",
    "discussion",
    "discussion_reply",
    "submission",
    "judge_job",
    "hack",
    "contest",
    "contest_problem",
    "contest_grade_release",
    "contest_grade_delta",
    "contest_rejudge_candidate_result",
    "contest_virtual_participation",
    "self_eval",
    "self_eval_set",
    "team",
    "team_member",
    "team_resource",
    "team_member_group",
    "team_assignment",
    "team_file",
    "audit_log"
  ]);
  for (const metadata of source.entityMetadatas) {
    if (!tables.has(metadata.tableName)) continue;
    const names = metadata.columns.map(
      col =>
        '"' +
        col.databaseName +
        '"' +
        (col.databaseName === "id"
          ? " INTEGER PRIMARY KEY"
          : [Number, Boolean, Date, "int", "integer", "datetime", "boolean"].includes(col.type)
            ? " INTEGER"
            : "")
    );
    sql.exec('CREATE TABLE "' + metadata.tableName + '" (' + names.join(",") + ")");
  }
  const runner = source.createQueryRunner();
  const reads = [];
  runner.query = async (query, parameters = [], structured = false) => {
    let index = 0;
    const statement = query
      .replaceAll("TIMESTAMPDIFF(DAY,", "TIMESTAMPDIFF('DAY',")
      .replaceAll("BINARY s.taskId", "s.taskId COLLATE BINARY")
      .replace(/\?/g, () => {
        const value = parameters[index++];
        return Array.isArray(value) ? value.map(() => "?").join(",") : "?";
      });
    const rows = sql.prepare(statement).all(...parameters.flat().map(bind));
    reads.push({ query, rows: rows.length });
    return structured ? { records: rows } : rows;
  };
  const repo = entity => runner.manager.getRepository(entity);
  const db = {
    getRepository: repo,
    createQueryBuilder: (...args) => runner.manager.createQueryBuilder(...args),
    query: runner.query,
    driver: source.driver,
    getMetadata: entity => source.getMetadata(entity)
  };
  const statements = new Map();
  function add(table, row) {
    const columns = Object.keys(row);
    const text =
      'INSERT INTO "' + table + '" (' + columns.join(",") + ") VALUES (" + columns.map(() => "?").join(",") + ")";
    if (!statements.has(text)) statements.set(text, sql.prepare(text));
    statements.get(text).run(...Object.values(row).map(bind));
  }
  const configService = {
    config: {
      preference: { security: { allowNonPrivilegedUserEditPublicProblem: false }, misc: { sortUserByRating: true } },
      queryLimit: { userList: 100, submissions: 100, problemSet: 100 }
    }
  };
  const privileges = new UserPrivilegeService(db, repo("user_privilege"));
  const permissions = new PermissionService(db);
  const problemAccess = new ProblemAccessService(db, privileges, permissions, configService);
  const common = {
    connection: db,
    configService,
    userPrivilegeService: privileges,
    permissionService: permissions,
    problemAccess
  };
  const userService = bare(UserService, { ...common, userRepository: repo("user") });
  const problemService = bare(ProblemService, { ...common, problemRepository: repo("problem") });
  const submissionService = bare(SubmissionService, { ...common, submissionRepository: repo("submission") });
  const discussionService = bare(DiscussionService, {
    ...common,
    problemService,
    discussionRepository: repo("discussion")
  });
  const contestAccess = new ContestAccessService(db, privileges);
  const submissionAccess = new SubmissionAccessService(
    db,
    repo("submission"),
    problemService,
    problemAccess,
    privileges
  );
  return {
    db,
    sql,
    reads,
    add,
    ...common,
    privileges,
    userService,
    problemService,
    submissionService,
    discussionService,
    contestAccess,
    submissionAccess
  };
}
module.exports = { site, request, bare };
