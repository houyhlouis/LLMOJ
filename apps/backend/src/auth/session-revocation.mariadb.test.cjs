// Real Redis and independently reopened MariaDB connections. Only the private test Redis and prefixed table are used.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const Redis = require("ioredis");
const { DataSource } = require("typeorm");
const { AuthSessionService } = require("./registration-test-helpers.cjs");
const { SessionRevocationEntity } = require("./session-revocation.entity.ts");

test("a logout survives a Redis outage and a backend restart and retries only the signed device", {
  skip: !process.env.LLMOJ_SESSION_REVOCATION_TEST_DB_CONFIG && "needs LLMOJ_SESSION_REVOCATION_TEST_DB_CONFIG",
  timeout: 30000
}, async t => {
  const config = require("js-yaml").load(fs.readFileSync(process.env.LLMOJ_SESSION_REVOCATION_TEST_DB_CONFIG, "utf8")).services.database;
  assert.equal(config.database, "llmoj_test_session_revocation");
  const prefix = "auth_" + crypto.randomUUID().replaceAll("-", "") + "_";
  const opts = { ...config, entityPrefix: prefix, entities: [SessionRevocationEntity], synchronize: false };
  const db = await new DataSource(opts).initialize();
  const table = db.getMetadata(SessionRevocationEntity).tableName;
  assert.equal(table, prefix + "session_revocation");
  t.after(async () => { try { await db.query("DROP TABLE IF EXISTS `" + table + "`"); } finally { await db.destroy(); } });
  await db.synchronize();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "auth-redis-"));
  const socket = path.join(tmp, "r.sock");
  const server = spawn("redis-server", ["--port", "0", "--unixsocket", socket, "--unixsocketperm", "700",
    "--save", "", "--appendonly", "no", "--dir", tmp], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise((resolve, reject) => {
      const early = code => reject(Error("private Redis exited " + code));
      server.once("error", reject).once("exit", early);
      let output = "";
      server.stdout.on("data", chunk => {
        output += chunk;
        if (/ready to accept connections/i.test(output)) { server.removeListener("exit", early); resolve(); }
      });
    });
    const secret = crypto.randomBytes(32).toString("hex"), member = { id: 2 };
    const fresh = async connection => {
      const store = new Redis(socket, { lazyConnect: true, retryStrategy: () => null });
      await store.connect();
      const sessions = new AuthSessionService({ config: { security: { sessionSecret: secret } } },
        { findUserById: async () => member }, { getClient: () => store }, { requireApproved: async () => {} },
        connection.getRepository(SessionRevocationEntity));
      return { sessions, store };
    };
    const { sessions, store } = await fresh(db);
    const device = await sessions.newSession(member, "127.0.0.1", "browser");
    const sibling = await sessions.newSession(member, "127.0.0.1", "another device");
    store.disconnect();
    await assert.rejects(sessions.resolveSession(device), error => error.getStatus() === 503);
    assert.equal((await sessions.endSession(device)).outcome, "pending");
    assert.equal(await db.getRepository(SessionRevocationEntity).count(), 1);
    const reopened = await new DataSource(opts).initialize();
    try {
      const recovery = await fresh(reopened);
      try {
        assert.deepEqual(await recovery.sessions.resolveSession(device), { ended: true });
        assert.equal((await recovery.sessions.resolveSession(sibling)).user.id, 2);
        await recovery.sessions.retryPending();
        assert.equal(await db.getRepository(SessionRevocationEntity).count(), 0);
        assert.equal((await recovery.sessions.endSession(device)).outcome, "not_signed_in");
        assert.equal((await recovery.sessions.endSession(sibling)).outcome, "revoked");
      } finally { recovery.store.disconnect(); }
    } finally { await reopened.destroy(); }
  } finally {
    if (server.pid && server.exitCode == null && server.signalCode == null) {
      const ended = once(server, "exit"); server.kill(); await ended;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
