const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const net = require("node:net");
const { duplexPair } = require("node:stream");
const mysql = require("mysql2");
require("../problem/archive-plan-harness.cjs");
const { persistBatch } = require("./observability/writer.ts");

for (const transport of ["duplex", "TCP"]) {
  for (const cause of ["timeout", "abort"]) {
    test(
      `${transport} telemetry ${cause} closes the client while the MySQL peer stays half-open`,
      { timeout: 5000 },
      async t => {
        const stop = new AbortController();
        let client, peer, query;
        const accept = stream => {
          peer = stream;
          const server = mysql.createConnection({ stream, isServer: true });
          server.on("error", () => {});
          server.on("query", sql => {
            query = sql;
            if (cause === "abort") stop.abort();
            // Leave both the command unanswered and the peer's writable half open.
          });
          server.serverHandshake({
            protocolVersion: 10,
            serverVersion: "8.0.0",
            connectionId: 1,
            statusFlags: 2,
            characterSet: 45,
            capabilityFlags: 0x88200,
            authCallback: (_, done) => {
              done();
              // mysql2's server helper leaves the command sequence at the end of the handshake.
              server.sequenceId = 0;
            }
          });
        };
        const options = { type: "mysql", database: "fixture", host: "127.0.0.1" };
        let listener;
        const connect = mysql.createConnection;
        t.after(() => {
          client?.destroy();
          peer?.destroy();
          listener?.close();
        });
        if (transport === "TCP") {
          listener = net.createServer({ allowHalfOpen: true }, accept);
          listener.listen(0, options.host);
          await once(listener, "listening");
          options.port = listener.address().port;
        } else {
          const [local, remote] = duplexPair({ allowHalfOpen: true });
          client = local;
          accept(remote);
        }
        t.mock.method(mysql, "createConnection", config => {
          if (config.isServer) return connect(config);
          const connection = connect(client ? { ...config, stream: client } : config);
          client = connection.stream;
          return connection;
        });
        const db = { options, getMetadata: () => ({ tableName: "ai_job_event" }) };
        const writing = persistBatch({ db, jobId: randomUUID(), kind: "trace", payload: { spans: [] } }, stop.signal);
        await assert.rejects(writing, cause === "abort" ? /stopped/ : /timeout|stopped/i);
        assert.match(query, /^SELECT GET_LOCK/);
        assert.equal(client.destroyed, true);
        if (!client.closed) await once(client, "close");
        assert.equal(peer.writableEnded, false);
      }
    );
  }
}
