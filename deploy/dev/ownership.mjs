// Read only kernel process identity, descriptor links and network tables. A
// matching port, response or long-lived PID alone does not identify a server.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

const validPort = port => Number.isSafeInteger(port) && port >= 1 && port <= 65535;

export class OwnershipError extends Error {
  constructor(message, port) {
    super(message);
    this.code = "SOCKET_OWNERSHIP_NOT_PROVEN";
    if (validPort(port)) this.port = port;
  }
}

export function ownershipCounts() {
  return { proofs: 0, retried: 0 };
}

export function ownershipPort(error) {
  return error?.code === "SOCKET_OWNERSHIP_NOT_PROVEN" && validPort(error.port) ? error.port : undefined;
}

function processInfo(proc, pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error("Invalid process ID");
  const stat = fs.readFileSync(path.join(proc, String(pid), "stat"), "utf8");
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  if (!/^\d+$/.test(fields[19]) || ["Z", "X", "x"].includes(fields[0])) throw new Error("No live process");
  return { parent: Number(fields[1]), start: fields[19] };
}

export function processStamp(pid, proc = "/proc") {
  const boot = fs.readFileSync(path.join(proc, "sys/kernel/random/boot_id"), "utf8").trim();
  return boot + ":" + processInfo(proc, pid).start;
}

const loopback = ["0100007F", "0000000000000000FFFF00000100007F"];
function socketRows(proc, port, state, clientPort) {
  if (!validPort(port)) throw new Error("Invalid port");
  const result = [];
  for (const name of ["tcp", "tcp6"]) {
    let table;
    try {
      table = fs.readFileSync(path.join(proc, "net", name), "utf8");
    } catch (error) {
      if (name === "tcp6" && error.code === "ENOENT") continue;
      throw error;
    }
    for (const line of table.split("\n")) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] !== state) continue;
      const [address, hex] = fields[1].split(":");
      if (Number.parseInt(hex, 16) !== port) continue;
      const [peer, peerPort] = fields[2].split(":");
      if (state === "01") {
        if (!loopback.includes(address) || !loopback.includes(peer) || Number.parseInt(peerPort, 16) !== clientPort)
          continue;
        // The TCP handshake can complete just before accept() assigns the server descriptor.
        if (!/^\d+$/.test(fields[9])) throw new Error("Missing peer inode");
      } else {
        // Include wildcard and dual-stack sockets. Reject an unrelated listener
        // even if an expected one is present on the same port via SO_REUSEPORT.
        if (
          ![...loopback, "00000000", "00000000000000000000000000000000", "0000000000000000FFFF000000000000"].includes(
            address
          )
        )
          continue;
        if (!/^[1-9]\d*$/.test(fields[9])) throw new Error("Missing listener inode");
      }
      result.push({ inode: fields[9], uid: Number(fields[7]) });
    }
  }
  return result;
}

function ownsSockets(proc, root, missing) {
  const pending = [{ pid: root }],
    seen = new Set();
  while (pending.length) {
    const { pid, parent } = pending.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const directory = path.join(proc, String(pid));
    const info = processInfo(proc, pid);
    if (parent && info.parent !== parent) throw new Error("Unexpected parent process");
    for (const fd of fs.readdirSync(path.join(directory, "fd"))) {
      let link;
      try {
        link = fs.readlinkSync(path.join(directory, "fd", fd));
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      const inode = /^socket:\[(\d+)\]$/.exec(link);
      if (inode) missing.delete(inode[1]);
    }
    const current = processInfo(proc, pid);
    if (current.start !== info.start || (parent && current.parent !== parent)) throw new Error("Process changed");
    if (!missing.size) return true;
    for (const tid of fs.readdirSync(path.join(directory, "task"))) {
      const children = fs.readFileSync(path.join(directory, "task", tid, "children"), "utf8").trim();
      if (children) for (const child of children.split(/\s+/)) pending.push({ pid: Number(child), parent: pid });
    }
  }
  return false;
}

export function assertListener(record, port, { proc = "/proc", pending = false, uid = process.getuid() } = {}) {
  try {
    if (!record || record.stamp !== processStamp(record.pid, proc)) throw new Error("Wrong process");
    if (fs.statSync(path.join(proc, String(record.pid))).uid !== uid) throw new Error("Wrong process owner");
    const sockets = new Set(socketRows(proc, port, "0A").map(row => row.inode));
    if (!sockets.size && pending) return false;
    if (sockets.size && ownsSockets(proc, record.pid, sockets) && record.stamp === processStamp(record.pid, proc))
      return true;
  } catch {
    // Inaccessible procfs and a disappearing process are both failures to prove ownership.
  }
  throw new OwnershipError(
    "Cannot verify that the stack process owns the listening socket on 127.0.0.1:" + port + ".",
    port
  );
}

function peerOf(proc, socket, port) {
  if (
    socket.destroyed ||
    socket.connecting ||
    !socket.writable ||
    socket.readableEnded ||
    socket.localAddress !== "127.0.0.1" ||
    socket.remoteAddress !== "127.0.0.1" ||
    socket.remotePort !== port ||
    !Number.isInteger(socket.localPort) ||
    socket.localPort <= 0
  )
    throw new Error("Expected a connected loopback socket");
  const matches = socketRows(proc, port, "01", socket.localPort);
  if (matches.length > 1) throw new Error("Ambiguous socket owner");
  return matches[0];
}

// Attribute the server half of this exact connection. A listener can be
// replaced between a successful readiness check and the client's connect().
export async function assertConnected(record, port, socket, { proc = "/proc", uid = process.getuid(), counts } = {}) {
  const deadline = performance.now() + 1000;
  if (counts) counts.proofs++;
  let looks = 0;
  let inode;
  try {
    do {
      if (++looks === 2 && counts) counts.retried++;
      if (
        record.stamp !== processStamp(record.pid, proc) ||
        fs.statSync(path.join(proc, String(record.pid))).uid !== uid
      )
        break;
      const peer = peerOf(proc, socket, port);
      if (inode && peer?.inode !== inode) break;
      if (peer && peer.inode !== "0") {
        if (peer.uid !== uid) break;
        inode = peer.inode;
        // accept() can publish the inode before installing its descriptor.
        // Re-read the tuple on every poll, never authorize a replacement.
        if (ownsSockets(proc, record.pid, new Set([inode]))) {
          if (
            record.stamp === processStamp(record.pid, proc) &&
            !socket.destroyed &&
            socket.writable &&
            !socket.readableEnded &&
            performance.now() < deadline
          )
            return true;
          break;
        }
      }
      await delay(5);
    } while (performance.now() < deadline);
  } catch {
    // Fail closed on stale records, inaccessible procfs and sockets closed during acceptance.
  }
  throw new OwnershipError("Cannot verify the connected peer on 127.0.0.1:" + port + ".", port);
}

export function assertJudgePeer(socket, uid, { proc = "/proc", launcher = process.pid } = {}) {
  try {
    const peer = peerOf(proc, socket, socket.remotePort);
    if (peer?.uid === uid && peer.inode !== "0" && ownsSockets(proc, launcher, new Set([peer.inode]))) return;
  } catch {
    // A handshake that cannot be attributed to this worker is never forwarded.
  }
  throw new OwnershipError("Unexpected judge connection.", socket?.remotePort);
}

// Never hand an unverified socket to the HTTP parser, which can write headers
// immediately on assignment. Reused sockets stay bound to the verified peer.
function verifiedConnection(port, verify, ready) {
  const socket = net.createConnection({ host: "127.0.0.1", port: Number(port) });
  const closed = () => finish(new OwnershipError("Socket closed before peer verification.", Number(port)));
  let released = false;
  const timer = setTimeout(closed, 2500);
  const finish = error => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    socket.off("close", closed).off("error", finish);
    if (error) {
      socket.destroy();
      ready(error);
    } else ready(null, socket);
  };
  socket.once("close", closed).once("error", finish);
  socket.once("connect", async () => {
    try {
      const verified = await verify(Number(port), socket);
      if (verified !== true || socket.destroyed || !socket.writable || socket.readableEnded) return closed();
    } catch (error) {
      return finish(error instanceof Error ? error : new OwnershipError("Peer verification failed."));
    }
    finish();
  });
}

// A dev backend uses the standard HTTP agent for MinIO and its optional
// scripted provider. Leave the original connector for every other endpoint.
export function guardEndpoints(targets, agent = new http.Agent({ keepAlive: true }), options) {
  const records = new Map(targets);
  const connect = agent.createConnection;
  agent.createConnection = function (settings, ready) {
    const port = Number(settings.port);
    if (settings.host !== "127.0.0.1" || settings.socketPath || !records.has(port))
      return connect.call(this, settings, ready);
    verifiedConnection(port, (p, socket) => assertConnected(records.get(p), p, socket, options), ready);
  };
  return agent;
}

const agents = new WeakMap();
export const peerHttp = {
  async fetch(target, options, verify) {
    const url = new URL(target);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      !url.port ||
      url.username ||
      url.password ||
      url.hash ||
      typeof verify !== "function"
    )
      throw new OwnershipError("Expected a verified loopback endpoint.");
    if (!agents.has(verify)) {
      const agent = new http.Agent({ keepAlive: true, timeout: 10000, maxFreeSockets: 16 });
      agent.createConnection = ({ port }, ready) => verifiedConnection(port, verify, ready);
      agents.set(verify, agent);
    }
    // Reuse the platform's FormData serialization and multipart boundary.
    const request = new Request(url, options);
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : null;
    const headers = Object.fromEntries(request.headers);
    if (body) headers["content-length"] = String(body.length);
    request.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const req = http.request(
        url,
        {
          method: request.method,
          headers,
          agent: agents.get(verify),
          signal: request.signal
        },
        response => {
          const status = response.statusCode;
          const empty = request.method === "HEAD" || [204, 205, 304].includes(status);
          if (empty) response.resume();
          try {
            resolve(new Response(empty ? null : Readable.toWeb(response), { status, headers: response.headers }));
          } catch (error) {
            response.destroy();
            reject(error);
          }
        }
      );
      req.once("error", reject);
      req.end(body);
    });
  }
};

// Both judge relays accept paused sockets. Neither stream can release its
// first byte until the selected upstream connection has been attributed.
export function forwardVerified(client, port, verify, connect = net.createConnection) {
  const upstream = connect({ host: "127.0.0.1", port });
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("close", close).on("error", close);
  upstream.on("error", close).on("close", () => {
    // On a clean EOF, pipe() drains any buffered response before ending the
    // worker socket. Destroying it early could truncate a storage download.
    if (!upstream.readableEnded) close();
  });
  upstream.once("connect", async () => {
    try {
      if ((await verify(upstream)) !== true || client.destroyed || upstream.destroyed || !upstream.writable)
        return close();
      client.pipe(upstream);
      upstream.pipe(client);
    } catch {
      close();
    }
  });
}

// The unprivileged judge cannot inspect another account's descriptors. Its
// storage client reaches this launcher through a private socket in /run.
export async function storageRelay(socketPath, port, gid, verify) {
  const parent = fs.lstatSync(path.dirname(socketPath));
  if (!parent.isDirectory() || parent.uid !== 0 || parent.mode & 0o022 || !Number.isSafeInteger(gid) || gid <= 0)
    throw new OwnershipError("Unsafe storage relay path or group.");
  const server = net.createServer({ pauseOnConnect: true }, client => forwardVerified(client, port, verify));
  server.listen(socketPath);
  await once(server, "listening");
  fs.chownSync(socketPath, 0, gid);
  fs.chmodSync(socketPath, 0o660);
  return server;
}
