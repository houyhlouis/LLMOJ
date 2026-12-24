import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { routeStorage } from "../dev/judge-sampler.mjs";
import {
  assertConnected,
  assertListener,
  forwardVerified,
  OwnershipError,
  peerHttp,
  processStamp
} from "../dev/ownership.mjs";

const host = "127.0.0.1";
const origin = port => "http://" + host + ":" + port;

// Keep the original process alive and listening nowhere after the swap. This
// isolates the socket-owner check from the PID and start-time checks.
async function serve(t) {
  const original = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import http from "node:http";
    const server=http.createServer(async (req,res)=>{
      let size=0;
      for await (const chunk of req) size+=chunk.length;
      res.writeHead(200,{"Content-Type":"application/json",Connection:"close"});
      res.end(JSON.stringify({size,host:req.headers.host,authorized:!!req.headers.authorization,
        multipart:req.headers["content-type"]?.startsWith("multipart/form-data; boundary=")}));
    });
    server.listen(0,"127.0.0.1",()=>process.send(server.address().port));
    process.on("message",()=>server.close(()=>process.send("closed")));
    process.on("disconnect",()=>process.exit(0));
  `
    ],
    { env: {}, stdio: ["ignore", "ignore", "inherit", "ipc"] }
  );
  t.after(async () => {
    if (original.exitCode === null && original.signalCode === null) {
      const stopped = once(original, "exit");
      original.kill();
      await stopped;
    }
  });
  const [port] = await once(original, "message", { signal: AbortSignal.timeout(5000) });
  const owner = { pid: original.pid, stamp: processStamp(original.pid) };
  assert.ok(assertListener(owner, port));
  const verify = (requested, socket) => assertConnected(owner, requested, socket);
  async function replace() {
    const released = once(original, "message", { signal: AbortSignal.timeout(5000) });
    original.send("close");
    assert.equal((await released)[0], "closed");
    const drained = Promise.withResolvers();
    const observed = { accepted: 0, closed: 0, bytes: 0, drained: drained.promise };
    const impostor = net.createServer(socket => {
      observed.accepted++;
      socket.on("error", () => {});
      socket.on("data", chunk => {
        observed.bytes += chunk.length;
        socket.destroy();
      });
      socket.on("close", () => {
        if (++observed.closed === 2) drained.resolve();
      });
    });
    await listen(t, impostor, { host, port });
    assert.equal(processStamp(owner.pid), owner.stamp);
    return observed;
  }
  return { port, verify, replace };
}

async function listen(t, server, address) {
  const ready = once(server, "listening");
  server.listen(address);
  await ready;
  t.after(() => new Promise(resolve => server.close(resolve)));
}

test(
  "a verified connection carries HTTP and signed multipart transfers, a port replacement gets zero bytes",
  { timeout: 15000 },
  async t => {
    const { port, verify, replace } = await serve(t);
    const secret = randomUUID();
    const upload = new FormData();
    upload.set("signature", secret);
    upload.set("file", new Blob(["fixture"]), "case.in");
    const request = () =>
      peerHttp.fetch(
        origin(port) + "/bytes?signature=" + secret,
        {
          method: "POST",
          body: upload,
          headers: { Authorization: secret },
          signal: AbortSignal.timeout(5000)
        },
        verify
      );
    const success = await request();
    assert.equal(success.status, 200);
    const response = await success.json();
    assert.equal(response.host, host + ":" + port);
    assert.equal(response.multipart, true);
    assert.equal(response.authorized, true);
    assert.ok(response.size > secret.length);
    const observed = await replace();
    await assert.rejects(request, OwnershipError);
    await assert.rejects(
      peerHttp.fetch(origin(port) + "/input?signature=" + secret, { signal: AbortSignal.timeout(5000) }, verify),
      OwnershipError
    );
    await observed.drained;
    assert.equal(observed.accepted, 2);
    assert.equal(observed.bytes, 0);
  }
);

test("worker storage and WebSocket handshakes are held across an upstream rebind", { timeout: 15000 }, async t => {
  const { port, verify, replace } = await serve(t);
  const relay = () =>
    net.createServer({ pauseOnConnect: true }, client => forwardVerified(client, port, socket => verify(port, socket)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "storage.sock");
  await listen(t, relay(), socketPath);
  const require = createRequire(new URL("../../apps/judge/package.json", import.meta.url));
  const axios = require("axios").create({ timeout: 5000, headers: { Connection: "close" } });
  axios.interceptors.request.use(config => routeStorage(config, socketPath, port));
  const url = origin(port) + "/signed?signature=" + randomUUID();
  const success = await axios.post(url, "test");
  assert.equal(success.data.host, host + ":" + port);
  assert.equal(success.data.size, 4);
  const observed = await replace();
  await assert.rejects(axios.get(url));
  const ws = relay();
  await listen(t, ws, { host, port: 0 });
  const client = net.createConnection({ host, port: ws.address().port });
  client.on("error", () => {});
  const closed = new Promise(resolve => client.once("close", resolve));
  client.write(
    "GET /api/socket?key=" + randomUUID() + " HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
  );
  await closed;
  await observed.drained;
  assert.equal(observed.accepted, 2);
  assert.equal(observed.bytes, 0);
});
