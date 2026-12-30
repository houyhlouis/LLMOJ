const { test } = require("node:test");
const assert = require("node:assert/strict");
const { site, bare } = require("../metrics/site-query-harness.cjs");
const { SelfEvalService } = require("./self-eval.service.ts");
const { UserPrivilegeType: P } = require("../user/user-privilege.service.ts");
const { ForbiddenException, BadRequestException } = require("@nestjs/common");

async function fixture(t) {
  const { add, sql, reads, db } = await site(t);
  const user = { id: 7, allowed: [P.ViewSite, P.ViewProblem, P.CreateSelfEval, P.ParticipateContest] };
  const calls = {
    contexts: [],
    get counts() {
      return reads.filter(({ query }) => query.includes("COUNT(")).length;
    },
    get reads() {
      return reads.length;
    }
  };
  for (let i = 1; i <= 3500; i++) {
    add("problem", { id: i, type: i === 3 ? "Interaction" : "Traditional" });
    if (i !== 2) add("contest_problem", { id: i, contestId: 7, problemId: i });
    add("self_eval", {
      id: i,
      problemId: i,
      contestId: 7,
      scope: "contest:7:problem:" + i,
      submitterId: 8,
      status: "Accepted"
    });
  }
  for (let i = 1; i <= 35; i++)
    add("self_eval", {
      id: 3500 + i,
      problemId: 1,
      contestId: 7,
      scope: "contest:7:problem:1",
      submitterId: 7,
      status: "Accepted",
      score: 100,
      content: { code: "private code" },
      snapshot: { cases: "hidden data" }
    });
  for (const [id, problemId, scope, contestId] of [
    [40, 2, "contest:7:problem:2", 7],
    [41, 3, "contest:2:problem:3", 2],
    [42, 1, "malformed-scope", 7],
    [43, 3, "contest:7:problem:3", 7],
    [44, 1, "Contest:7:problem:1", 7]
  ]) {
    add("self_eval", { id: 3500 + id, problemId, contestId, scope, submitterId: 7, status: "Accepted" });
  }
  const service = bare(SelfEvalService, {
    privileges: { userHasPrivilege: async (actor, permission) => !!actor?.allowed.includes(permission) },
    db,
    contestAccess: {
      get: async (_user, id) => {
        calls.contexts.push(id);
        return {
          contest: { rule: "noi", startTime: new Date(0), ruleOptions: { selfEvalEnabled: true } },
          manager: false
        };
      }
    }
  });
  return { service, user, sql, reads, calls };
}

test("revoked private resources are excluded before pagination and total", async t => {
  const f = await fixture(t);
  const first = await f.service.list(f.user, { contestId: 7 });
  assert.equal(first.total, 35);
  assert.equal(first.records.length, 30);
  assert.deepEqual(
    first.records.map(record => record.id),
    Array.from({ length: 30 }, (_, i) => 3535 - i)
  );
  const second = await f.service.list(f.user, { contestId: 7, page: 2 });
  assert.equal(second.total, 35);
  assert.deepEqual(
    second.records.map(record => record.id),
    [3505, 3504, 3503, 3502, 3501]
  );
  assert(first.records.every(record => !record.content && !record.snapshot && !record.scope));
});

test("one contest check and bounded SQL even across thousands of distinct scopes", async t => {
  const f = await fixture(t);
  await f.service.list(f.user, { contestId: 7 });
  assert.deepEqual(f.calls.contexts, [7]);
  assert.equal(f.calls.counts, 1);
  assert.equal(f.calls.reads, 2);
  assert.ok(f.reads.every(({ query, rows }) => rows <= 30 && !/snapshot|content|testData/.test(query)));
});

test("resource filters preserve their AND conditions alongside authorized scopes", async t => {
  const f = await fixture(t);
  const hidden = await f.service.list(f.user, { contestId: 7, problemId: 2 });
  assert.deepEqual(hidden, { records: [], total: 0, pageSize: 30 });
  assert.ok(
    f.reads.every(({ query }) => query.includes("contest_problem") && query.includes("HEX(")),
    "no unfiltered count"
  );
  const publicRows = await f.service.list(f.user, { contestId: 7, problemId: 1 });
  assert.equal(publicRows.total, 35);
  const deniedContest = await f.service.list(f.user, { contestId: 2 });
  assert.equal(deniedContest.total, 0);
});

test("a global ViewProblem, ViewSite or CreateSelfEval deny blocks list reads", async t => {
  for (const permission of [P.ViewProblem, P.ViewSite, P.CreateSelfEval]) {
    const f = await fixture(t);
    f.user.allowed = f.user.allowed.filter(value => value !== permission);
    await assert.rejects(f.service.list(f.user, { contestId: 7 }), ForbiddenException);
    assert.equal(f.calls.reads, 0);
  }
});

test("inaccessible contexts cannot leave the original unfiltered total behind", async t => {
  const f = await fixture(t);
  f.user.allowed = f.user.allowed.filter(p => p !== P.ParticipateContest);
  assert.deepEqual(await f.service.list(f.user, { contestId: 7 }), { records: [], total: 0, pageSize: 30 });
  assert.equal(f.calls.counts, 0);
});

test("invalid pagination and filter identifiers are rejected before database access", async t => {
  for (const request of [{ page: 0 }, { page: 1.5 }, { page: 1000001 }, { problemId: -1 }, { contestId: Infinity }]) {
    const f = await fixture(t);
    await assert.rejects(f.service.list(f.user, request), BadRequestException);
    assert.equal(f.calls.reads, 0);
  }
});

test("list rejects unscoped requests and non-NOI or disabled contests before counting any rows", async t => {
  const f = await fixture(t);
  await assert.rejects(f.service.list(f.user, {}), BadRequestException);
  for (const rule of ["ioi", "strictioi", "acm"]) {
    f.service.contestAccess.get = async () => ({ contest: { rule, ruleOptions: { selfEvalEnabled: true } } });
    await assert.rejects(f.service.list(f.user, { contestId: 7 }), BadRequestException);
  }
  f.service.contestAccess.get = async () => ({ contest: { rule: "noi", ruleOptions: { selfEvalEnabled: false } } });
  await assert.rejects(f.service.list(f.user, { contestId: 7 }), BadRequestException);
  assert.equal(f.calls.reads, 0);
});

test("history returns a retriable error on timeout and hides a removed slot", async t => {
  const f = await fixture(t);
  f.sql.exec("DELETE FROM contest_problem WHERE problemId = 1");
  assert.deepEqual(await f.service.list(f.user, { contestId: 7 }), { records: [], total: 0, pageSize: 30 });
  const timeout = () => {
    throw Error("private timeout detail");
  };
  f.service.db.getRepository = timeout;
  const retriable = error =>
    error.getStatus() === 503 &&
    error.getResponse().error === "SELF_EVAL_HISTORY_UNAVAILABLE" &&
    !error.message.includes("private");
  await assert.rejects(f.service.list(f.user, { contestId: 7 }), retriable);
  f.service.contestAccess.get = timeout;
  await assert.rejects(f.service.list(f.user, { contestId: 7 }), retriable);
});
