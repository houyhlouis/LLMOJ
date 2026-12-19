/* Session lifetimes and the "session ended" signal: administrators' sessions end sooner, and a request whose session
   can never be used again is told so, while a storage failure is not mistaken for it. Storage is stubbed. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { AuthSessionService, RegistrationReviewService, controller } = require("./registration-test-helpers.cjs");
const { AuthMiddleware } = require("./auth.middleware.ts");

const DAY = 24 * 60 * 60 * 1000;
const secret = "synthetic-session-test-secret";
const approved = new RegistrationReviewService({ manager: { findOneBy: async () => null } });

function service({ security = {}, users = {}, access = 1, reviews = approved } = {}) {
  const calls = [];
  const redis = {
    defineCommand() {},
    async callSessionManager(...args) {
      calls.push(args);
      return args[0] === "access" ? access : [];
    }
  };
  const sessions = new AuthSessionService(
    { config: { security: { sessionSecret: secret, ...security } } },
    { findUserById: async id => users[id] ?? null },
    { getClient: () => redis },
    reviews,
    { existsBy: async () => false }
  );
  return { sessions, calls };
}

const admin = { id: 1, isAdmin: true };
const member = { id: 2, isAdmin: false };
const limits = calls => calls.filter(call => call[0] === "access").map(call => call.slice(4));

test("administrators' sessions get the stricter of the general and the administrator limits", async () => {
  const check = async (security, user) => {
    const { sessions, calls } = service({ security, users: { [user.id]: user } });
    await sessions.accessSessionById(user.id, 9);
    return limits(calls)[0].map(value => value / DAY);
  };
  assert.deepEqual(await check({}, member), [30, 90]);
  assert.deepEqual(await check({}, admin), [3, 30]);
  assert.deepEqual(await check({ sessionIdleTimeoutDays: 1, sessionMaxAgeDays: 10 }, admin), [1, 10]);
  assert.deepEqual(await check({ adminSessionIdleTimeoutDays: 0, adminSessionMaxAgeDays: 0 }, admin), [30, 90]);
  assert.deepEqual(
    await check({ sessionIdleTimeoutDays: 0, sessionMaxAgeDays: 0, adminSessionIdleTimeoutDays: 2 }, admin),
    [2, 30]
  );
  assert.deepEqual(await check({ adminSessionIdleTimeoutDays: 7 }, member), [30, 90]);
  // The list of a user's sessions applies the same limits.
  const { sessions, calls } = service({ users: { 1: admin } });
  await sessions.listUserSessions(1);
  assert.deepEqual(
    calls
      .find(call => call[0] === "list")
      .slice(3)
      .map(value => value / DAY),
    [3, 30]
  );
});

test("a session that can never be used again is reported as ended; a storage failure is not", async () => {
  const token = jwt.sign("2 9", secret);
  assert.deepEqual(await service({ users: { 2: member } }).sessions.resolveSession(token), {
    sessionId: 9,
    user: member
  });
  // Expired or revoked (the session manager refuses it), a forged token, or an account that no longer exists.
  assert.deepEqual(await service({ users: { 2: member }, access: 0 }).sessions.resolveSession(token), { ended: true });
  assert.deepEqual(await service({ users: { 2: member } }).sessions.resolveSession(jwt.sign("2 9", "other")), {
    ended: true
  });
  const gone = service();
  assert.deepEqual(await gone.sessions.resolveSession(token), { ended: true });
  assert.deepEqual(gone.calls, [["revoke", 2, 9]]);
  // A registration that is pending or rejected may not use its sessions.
  const pending = new RegistrationReviewService({ manager: { findOneBy: async () => ({ status: "pending" }) } });
  assert.deepEqual(await service({ users: { 2: member }, reviews: pending }).sessions.resolveSession(token), {
    ended: true
  });
  // The caller can retry the same credential after a database or Redis outage.
  const unavailable = error => error.getStatus() === 503 && error.getResponse().error === "SESSION_STORE_UNAVAILABLE";
  const failing = service({ users: { 2: member } });
  failing.sessions.redis.callSessionManager = async () => {
    throw new Error("connection lost");
  };
  await assert.rejects(failing.sessions.resolveSession(token), unavailable);
  const unreadable = new RegistrationReviewService({
    manager: {
      findOneBy: async () => {
        throw new Error("connection lost");
      }
    }
  });
  await assert.rejects(service({ users: { 2: member }, reviews: unreadable }).sessions.resolveSession(token), unavailable);
});

test("the middleware tells the client when its session ended, and continues as a visitor", async () => {
  const run = async (resolved, authorization = "Bearer key") => {
    const headers = {};
    const req = { headers: { authorization } };
    const middleware = new AuthMiddleware({ resolveSession: async () => resolved }, {});
    await new Promise(resolve => middleware.use(req, { setHeader: (name, value) => (headers[name] = value) }, resolve));
    return { headers, user: req.session?.user };
  };
  assert.deepEqual(await run({ ended: true }), { headers: { "X-Session-Ended": "1" }, user: undefined });
  assert.deepEqual(await run({}), { headers: {}, user: undefined });
  assert.deepEqual(await run({ sessionId: 9, user: member }), { headers: {}, user: member });
  // Without a session key, sessions aren't consulted at all.
  assert.deepEqual(await run(null, null), { headers: {}, user: undefined });
});

test("page loads read the session from the Authorization header; JSONP still passes it in the URL", async () => {
  const looked = [];
  const auth = controller({
    authSessionService: {
      accessSession: async token => {
        looked.push(token);
        return [9, member];
      }
    },
    configService: { preferenceConfigToBeSentToUser: { security: {} } },
    registrationSettings: { getRegistrationMode: async () => "open" },
    userService: { getUserMeta: async user => ({ id: user.id }), getUserPreference: async () => ({}) },
    groupService: { getUserJoinedGroupsCount: async () => 0 },
    userPrivilegeService: { getUserPrivileges: async () => [] }
  });
  assert.deepEqual((await auth.getSessionInfo({}, {}, member)).userMeta, { id: 2 });
  assert.deepEqual(looked, []);
  assert.equal((await auth.getSessionInfo({}, {}, undefined)).userMeta, undefined);
  assert.deepEqual((await auth.getSessionInfo({ token: "jsonp-key" }, {}, undefined)).userMeta, { id: 2 });
  assert.deepEqual(looked, ["jsonp-key"]);
});

test("logout retries only this device after a store failure; restarts and expired credentials keep their meaning", async () => {
  const token = jwt.sign("2 9", secret);
  const sibling = jwt.sign("2 10", secret);
  const rows = new Map(), devices = new Set([9, 10]);
  const key = ({ userId, sessionId }) => userId + "-" + sessionId;
  const pending = {
    existsBy: async row => rows.has(key(row)),
    upsert: async row => rows.set(key(row), row),
    find: async () => [...rows.values()],
    delete: async row => rows.delete(key(row))
  };
  let offline = true;
  function restart() {
    const { sessions } = service({ users: { 2: member } });
    sessions.pending = pending;
    sessions.redis.callSessionManager = async (op, ...args) => {
      if (offline) throw Error("temporary store outage");
      if (op === "access") return devices.has(args[2]) ? 1 : null;
      if (op === "end") return devices.delete(args[2]) ? 1 : null;
      assert.equal(op, "revoke");
      return devices.delete(args[1]) ? 1 : null;
    };
    return sessions;
  }
  const first = restart(), audits = [], cookies = [];
  const auth = controller({ authSessionService: first, auditService: { log: async (...row) => audits.push(row) } });
  const req = { method: "POST", headers: { cookie: "llmoj_session=" + token, "x-session-mode": "cookie" },
    res: { append: (_key, value) => cookies.push(value) } };
  assert.deepEqual(await auth.logout(req), { error: "SESSION_REVOCATION_PENDING", outcome: "pending" });
  assert.match(cookies[0], /Max-Age=0/);
  assert.deepEqual(audits, [[2, "auth.logout.pending"]]);
  assert.equal(rows.size, 1);
  const second = restart();
  assert.deepEqual(await second.resolveSession(token), { ended: true });
  const middleware = new AuthMiddleware(second, {});
  await assert.rejects(middleware.use({ method: "GET", headers: { authorization: "Bearer " + sibling } }, {},
    () => assert.fail("continued through an outage")), e => e.getStatus() === 503);
  await assert.rejects(second.retryPending(), /outage/);
  assert.equal(rows.size, 1);
  offline = false;
  assert.equal((await second.resolveSession(sibling)).user, member);
  await second.retryPending();
  assert.deepEqual([...devices], [10]);
  assert.equal(rows.size, 0);
  assert.deepEqual(await second.endSession(token), { outcome: "not_signed_in", userId: 2 });
  assert.deepEqual(await second.endSession("invalid"), { outcome: "not_signed_in" });
  const bearer = { headers: { authorization: "Bearer " + sibling }, method: "POST" };
  assert.deepEqual(await auth.logout(bearer), { outcome: "revoked" });
  assert.deepEqual(audits.at(-1), [2, "auth.logout"]);
  offline = true;
  await second.endSession(token);
  offline = false;
  await second.retryPending();
  assert.equal(rows.size, 0, "a credential that expired before retry drops out");
});
