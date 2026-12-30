import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { client } from "../benchmark/ai/site.mjs";
import { credentialGuard } from "../dev/benchmark-stack.mjs";
import { verifyStorage } from "../dev/judge-entry.mjs";
import { routeStorage } from "../dev/judge-sampler.mjs";
import {
  assertConnected,
  assertListener,
  forwardVerified,
  guardEndpoints,
  ownershipCounts,
  OwnershipError,
  peerHttp
} from "../dev/ownership.mjs";

const backend = 28100,
  minio = backend + 5;
const host = "127.0.0.1";
const local = "0100007F";
const mapped = "0000000000000000FFFF00000100007F";
const uid = process.getuid();

function procFixture(t) {
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), "peer-"));
  t.after(() => fs.rmSync(proc, { recursive: true, force: true }));
  const save = (name, text) => {
    const file = path.join(proc, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
  };
  const boot = randomUUID();
  save("sys/kernel/random/boot_id", boot);
  const task = (pid, parent, children, inode) => {
    save(pid + "/stat", pid + " (test) " + ["S", parent, ...Array(17).fill(0), pid + 1].join(" ") + " 0\n");
    save(pid + "/task/" + pid + "/children", children.join(" "));
    fs.mkdirSync(path.join(proc, String(pid), "fd"));
    fs.symlinkSync("socket:[" + inode + "]", path.join(proc, String(pid), "fd", "3"));
    return { pid, stamp: boot + ":" + (pid + 1) };
  };
  const root = task(20, 1, [21], 30);
  task(21, 20, [], 31);
  task(22, 1, [], 32);
  const tcp = (inode, { port = backend, family = "tcp", owner = uid, client = 0xabcd } = {}) => {
    const ip = family === "tcp" ? local : mapped;
    const address = ip + ":" + port.toString(16);
    save("net/tcp", "");
    save("net/tcp6", "");
    save(
      "net/" + family,
      [
        "0: " + address + " 00000000:0000 0A 0:0 0:0 0 " + uid + " 0 30",
        "1: " + address + " " + ip + ":8888 01 0:0 0:0 0 " + uid + " 0 0",
        "2: " + address + " " + ip + ":" + client.toString(16) + " 01 0:0 0:0 0 " + owner + " 0 " + inode
      ].join("\n")
    );
  };
  return { proc, save, root, tcp };
}

function fakeSocket(port = backend, onWrite = () => {}) {
  return Object.assign(
    new Duplex({
      read() {},
      write(chunk, encoding, done) {
        onWrite(chunk);
        done();
      }
    }),
    { remoteAddress: host, localAddress: host, remotePort: port, localPort: 0xabcd }
  );
}

test("the connected descriptor must belong to the recorded process family, even with a valid listener", async t => {
  const { proc, root, tcp, save } = procFixture(t);
  const verify = (socket = fakeSocket()) => assertConnected(root, backend, socket, { proc });
  tcp(31);
  assert.equal(await verify(), true);
  tcp(31, { family: "tcp6" });
  assert.equal(await verify(), true);
  tcp(31, { owner: uid + 1 });
  await assert.rejects(verify(), OwnershipError);
  tcp(32);
  assert.ok(assertListener(root, backend, { proc }));
  await assert.rejects(verify(), OwnershipError);
  tcp(31);
  await assert.rejects(verify(fakeSocket(minio)), OwnershipError);
  await assert.rejects(verify(Object.assign(fakeSocket(), { remoteAddress: "127.0.0.2" })), OwnershipError);
  save("20/stat", "20 (new owner) " + ["S", 1, ...Array(17).fill(0), 100].join(" "));
  await assert.rejects(verify(), OwnershipError);
});

test("an unaccepted socket may acquire a proved descriptor, but closing it or swapping the peer aborts", async t => {
  const { proc, root, tcp } = procFixture(t);
  const verify = socket => assertConnected(root, backend, socket, { proc });
  tcp(0);
  const waiting = verify(fakeSocket());
  setTimeout(() => tcp(31), 10);
  assert.equal(await waiting, true);
  tcp(0);
  const closed = fakeSocket();
  const result = verify(closed);
  closed.destroy();
  await assert.rejects(result, OwnershipError);
  const altered = verify(fakeSocket());
  tcp(32);
  await assert.rejects(altered, OwnershipError);
});

test("a published inode waits for its delayed descriptor and records one retrying proof across several polls", async t => {
  const { proc, root, tcp } = procFixture(t);
  const controller = new AbortController();
  const counts = ownershipCounts();
  const verify = credentialGuard({ backend, minio }, () => root, root, controller, proc, counts);
  tcp(45);
  let polls = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === path.join(proc, "net/tcp") && ++polls === 4) fs.symlinkSync("socket:[45]", path.join(proc, "21/fd/4"));
    return read(file, ...args);
  });
  assert.equal(await verify(backend, fakeSocket()), true);
  assert.equal(polls, 4);
  assert.deepEqual(counts, { proofs: 1, retried: 1 });
  assert.equal(await verify(backend, fakeSocket()), true);
  assert.deepEqual(counts, { proofs: 2, retried: 1 });
  assert.equal(controller.signal.aborted, false);
});

test("a vanished or replaced connection cannot be proved by a late descriptor for its old inode", async t => {
  const { proc, root, tcp, save } = procFixture(t);
  for (const inode of [45, 46]) {
    tcp(inode);
    const counts = ownershipCounts();
    const pending = assertConnected(root, backend, fakeSocket(), { proc, counts });
    if (inode === 45) save("net/tcp", "");
    else tcp(31);
    fs.symlinkSync("socket:[" + inode + "]", path.join(proc, "21/fd", String(inode)));
    await assert.rejects(pending, OwnershipError);
    assert.deepEqual(counts, { proofs: 1, retried: 1 });
  }
});

test("a pending or rejected connected-peer proof releases no signed headers, URL or body", async t => {
  const payload = randomUUID();
  for (const closeEarly of [false, true]) {
    let written = 0;
    const socket = fakeSocket(minio, chunk => {
      written += chunk.length;
    });
    const hook = t.mock.method(net, "createConnection", options => {
      assert.deepEqual(options, { host, port: minio });
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    });
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const request = peerHttp.fetch(
      "http://" + host + ":" + minio + "/private?signature=" + payload,
      {
        method: "POST",
        headers: { Authorization: payload },
        body: payload
      },
      (port, connected) => {
        assert.equal(connected, socket);
        entered.resolve();
        return gate.promise;
      }
    );
    const rejected = assert.rejects(request, OwnershipError);
    await entered.promise;
    await turn();
    assert.equal(written, 0);
    if (closeEarly) socket.destroy();
    else gate.reject(new OwnershipError("Unexpected peer."));
    await rejected;
    gate.resolve(true);
    await turn();
    assert.ok(socket.destroyed);
    assert.equal(written, 0);
    hook.mock.restore();
  }
});

test("a listener replaced during client login aborts the stack without sending bytes", async t => {
  const { proc, tcp, root } = procFixture(t);
  tcp(31);
  const controller = new AbortController();
  const counts = ownershipCounts();
  const assertOwnership = credentialGuard({ backend, minio }, () => root, root, controller, proc, counts);
  let written = 0,
    connections = 0;
  t.mock.method(net, "createConnection", () => {
    connections++;
    const socket = fakeSocket(backend, chunk => {
      written += chunk.length;
    });
    tcp(32);
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const start = performance.now();
  await assert.rejects(
    client({
      url: "http://" + host + ":" + backend + "/api",
      username: "fixture",
      password: randomUUID(),
      assertOwnership
    })
  );
  assert.equal(connections, 1);
  assert.equal(written, 0);
  assert.ok(performance.now() - start >= 1000, "the foreign process held the descriptor throughout the proof deadline");
  assert.deepEqual(counts, { proofs: 1, retried: 1 });
  assert.ok(controller.signal.reason instanceof OwnershipError);
  assert.equal(controller.signal.reason.port, backend);
});

test("worker uploads and downloads keep the signed Host and use only the private launcher path", async () => {
  const require = createRequire(new URL("../../apps/judge/package.json", import.meta.url));
  const axios = require("axios").create();
  const sock = "/run/fixture/storage.sock";
  const origin = "http://" + host + ":" + minio;
  axios.interceptors.request.use(config => routeStorage(config, sock, minio));
  const calls = [];
  axios.defaults.adapter = async config => {
    calls.push(config.method);
    assert.equal(config.headers.get("Host"), host + ":" + minio);
    assert.equal(config.socketPath, sock);
    assert.deepEqual(config.allowedSocketPaths, [sock]);
    assert.equal(config.maxRedirects, 0);
    assert.equal(config.proxy, false);
    return { data: "ok", status: 200, headers: {}, config };
  };
  await axios.get(origin + "/object?sig=" + randomUUID());
  await axios.post(origin + "/object", Buffer.from(randomUUID()));
  for (const address of ["http://127.0.0.1:2002", "http://localhost:" + minio, "https://127.0.0.1:" + minio])
    await assert.rejects(axios.get(address), /Unexpected disposable storage origin/);
  assert.deepEqual(calls, ["get", "post"]);
});

test("the storage relay never pipes pending signed requests to a re-bound MinIO port", async t => {
  const { proc, tcp, root, save } = procFixture(t);
  const stack = randomUUID();
  save("minio.pid", JSON.stringify({ ...root, name: "minio", stack }));
  const verify = socket => verifyStorage(proc, uid, minio, stack, proc, socket);
  let bytes = 0;
  const server = fakeSocket(minio, chunk => {
    bytes += chunk.length;
  });
  const worker = fakeSocket();
  worker.push(randomUUID());
  tcp(31, { port: minio });
  assert.equal(verify(), true);
  forwardVerified(worker, minio, verify, () => server);
  tcp(32, { port: minio });
  const closed = once(worker, "close");
  server.emit("connect");
  await closed;
  assert.ok(worker.destroyed);
  assert.ok(server.destroyed);
  assert.equal(bytes, 0);
});

test("the HTTP request releases its original signature, body and multipart boundary only to the proved peer", async t => {
  let verified = false,
    request = "";
  const proof = randomUUID();
  const socket = fakeSocket(minio, chunk => {
    assert.equal(verified, true);
    request += chunk.toString();
    if (request.includes(proof + "-payload"))
      setImmediate(() => {
        socket.push("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nOK");
        socket.push(null);
      });
  });
  t.mock.method(net, "createConnection", () => {
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const form = new FormData();
  form.set("file", new Blob([proof + "-payload"]), "test.in");
  const response = await peerHttp.fetch(
    "http://" + host + ":" + minio + "/input?sig=" + proof,
    {
      method: "POST",
      headers: { Authorization: proof },
      body: form,
      signal: AbortSignal.timeout(3000)
    },
    async (port, peer) => {
      assert.equal(port, minio);
      assert.equal(peer, socket);
      await turn();
      assert.equal(request, "");
      verified = true;
      return true;
    }
  );
  assert.equal(await response.text(), "OK");
  assert.ok(request.startsWith("POST /input?sig=" + proof + " HTTP/1.1"));
  assert.ok(request.toLowerCase().includes("authorization: " + proof));
  const boundary = request.match(/boundary=([^\r\n]+)/)[1];
  assert.ok(request.includes("--" + boundary + "--"));
});

test("the MinIO SDK and local scripted endpoint cannot send on an unproved connection, unrelated endpoints retain their connectors", async t => {
  const { proc, root, tcp } = procFixture(t);
  const agent = new http.Agent();
  t.after(() => agent.destroy());
  const fallback = t.mock.fn(() => {
    throw new Error("unrelated");
  });
  agent.createConnection = fallback;
  guardEndpoints(
    [
      [minio, root],
      [backend, root]
    ],
    agent,
    { proc }
  );
  let connections = 0,
    bytes = 0;
  t.mock.method(net, "createConnection", ({ port }) => {
    connections++;
    const socket = fakeSocket(port, data => {
      bytes += data.length;
    });
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const require = createRequire(new URL("../../apps/backend/package.json", import.meta.url));
  const storage = new (require("minio").Client)({
    endPoint: host,
    port: minio,
    useSSL: false,
    transportAgent: agent,
    region: "us-east-1",
    accessKey: randomUUID(),
    secretKey: randomUUID()
  });
  tcp(32, { port: minio });
  await assert.rejects(storage.bucketExists("dev-fixture"), OwnershipError);
  tcp(32);
  await assert.rejects(
    new Promise((resolve, reject) => {
      const request = http.request(
        "http://" + host + ":" + backend + "/mock",
        {
          agent,
          method: "POST",
          headers: { Authorization: randomUUID() }
        },
        resolve
      );
      request.on("error", reject);
      request.end("synthetic");
    }),
    OwnershipError
  );
  assert.equal(connections, 2);
  assert.equal(bytes, 0);
  for (const target of [
    { host: "example.invalid", port: minio },
    { host, port: minio + 1 },
    { host, port: backend, socketPath: "private" }
  ])
    assert.throws(() => agent.createConnection(target, () => {}), /unrelated/);
  assert.equal(fallback.mock.callCount(), 3);
});
