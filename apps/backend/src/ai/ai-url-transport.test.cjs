"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const dns = require("node:dns/promises");
const https = require("node:https");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { gzipSync } = require("node:zlib");
const { setImmediate: turn } = require("node:timers/promises");
const { UrlTransport } = require("../../dist/ai/url-import/transport");
const { UrlImportService } = require("../../dist/ai/url-import/url-import.service");
const { UrlImportError } = require("../../dist/ai/url-import/types");
const admission = require("../../dist/ai/url-import/admission");
const page = require("../../dist/ai/url-import/page");
const site = require("../../dist/ai/configuration/site");

const html = "<html><title>Synthetic</title>例</html>";
const hidden = "private-preview-material";
const target = { judge: "uoj", request: "https://uoj.ac/problem/1", problemKey: "1" };
const robotsPath = "/robots.txt";
const maxBytes = 2 * 1024 * 1024;
const records = ["93.184.216.34", "2606:4700:4700::1111"];
const unreachable = ["URL_TIMEOUT", "unreachable"];
const timeout = ["URL_TIMEOUT", "timeout"];
const blocked = ["URL_ACCESS_DENIED", "blocked"];
const unavailable = ["URL_ACCESS_DENIED", "policy_unavailable"];
const truncated = ["URL_INCOMPLETE", "truncated"];
const size = ["URL_FORMAT_UNSUPPORTED", "size"];
const layout = ["URL_FORMAT_UNSUPPORTED", "layout"];

function rejected(promise, code, reason, seconds) {
  return assert.rejects(promise, error => {
    assert.ok(error instanceof UrlImportError);
    assert.equal(error.message, code);
    assert.equal(error.code, code);
    assert.equal(error.reason, reason);
    assert.equal(error.retryAfterSeconds, seconds);
    assert.doesNotMatch(error.stack + JSON.stringify(error), /https?:|private-preview-material/);
    return true;
  });
}

// Separate connections share a clock and sorted sets, just as separate workers do.
function redisStore() {
  const sets = new Map();
  function set(key) {
    if (!sets.has(key)) sets.set(key, new Map());
    return sets.get(key);
  }
  const db = {
    connections: [],
    cooldowns: new Map(),
    sets,
    calls: [],
    active: () => [...sets].filter(([key]) => !key.endsWith(":minute")).reduce((n, [, values]) => n + values.size, 0),
    getClient(config) {
      const client = {
        config,
        commandQueue: [],
        disconnect() {
          client.closed = true;
        },
        async eval(script, n, ...args) {
          const keys = args.slice(0, n);
          const [token, lease, ...caps] = args.slice(n);
          db.calls.push({ n, keys, token });
          if (db.stalled) {
            // A timed-out ioredis command stays queued until a reply or disconnect.
            client.commandQueue.push(token);
            throw new Error(hidden);
          }
          if (db.down) throw new Error(hidden);
          const now = db.time ?? Date.now();
          const cooldown = keys.pop();
          const until = db.cooldowns.get(cooldown) ?? 0;
          if (n === 3) {
            assert.match(script, /'ZREM'/);
            assert.match(script, /'SET'/);
            if (lease && now + lease > until) db.cooldowns.set(cooldown, now + lease);
            if (!db.dropRelease) keys.forEach(key => set(key).delete(token));
            if (db.releasing) await db.releasing.promise;
            return 1;
          }
          assert.equal(n, 5);
          for (const part of ["PTTL", "TIME", "ZREMRANGEBYSCORE", "ZCARD", "ZADD", "PEXPIRE"])
            assert.ok(script.includes("'" + part + "'"));
          if (until > now) return [5, Math.ceil((until - now) / 1000)];
          for (const [i, key] of keys.entries()) {
            const entries = set(key);
            for (const [id, until] of entries) if (until <= now) entries.delete(id);
            if (entries.size >= caps[i]) return [i + 1, Math.ceil((Math.min(...entries.values()) - now) / 1000)];
          }
          keys.forEach((key, i) => set(key).set(token, now + (i < 2 ? lease : 60000)));
          if (db.acquiring) await db.acquiring.promise;
          if (db.lost) throw new Error(hidden);
          return [0, 0];
        }
      };
      db.connections.push(client);
      return client;
    }
  };
  return db;
}

function fixture(t) {
  const db = redisStore();
  const state = {
    db,
    requests: [],
    resolutions: [],
    policy: { status: 404 },
    page: {},
    answers: () => ({ a: [records[0]], aaaa: [records[1]] })
  };
  t.mock.method(dns, "Resolver", function () {
    const query = { hosts: [], cancelled: false };
    const answers = state.answers(state.resolutions.length);
    state.resolutions.push(query);
    return {
      async resolve4(host) {
        query.hosts.push(host);
        return answers.a;
      },
      async resolve6(host) {
        query.hosts.push(host);
        return answers.aaaa;
      },
      cancel() {
        query.cancelled = true;
      }
    };
  });
  t.mock.method(https, "request", options => {
    const client = new EventEmitter();
    const policy = options.path === robotsPath;
    const spec = policy ? state.policy : state.page;
    const call = { options, closed: false };
    client.end = () => {
      state.requests.push(call);
      call.respond = () => {
        if (spec.error) {
          client.emit("error", Object.assign(new Error(hidden), { code: spec.error }));
          return;
        }
        const response = new PassThrough();
        call.response = response;
        response.statusCode = spec.status ?? 200;
        response.headers = { "content-type": policy ? "text/plain" : "text/html", ...spec.headers };
        response.complete = spec.complete ?? true;
        client.emit("response", response);
        if (spec.reset) {
          client.emit("error", Object.assign(new Error(hidden), { code: "ECONNRESET" }));
          response.destroy();
        } else if (spec.broken) response.destroy(new Error(hidden));
        else if (!spec.holdBody) response.end(spec.content ?? (policy ? "" : html));
      };
      if (!spec.holdHeaders) queueMicrotask(call.respond);
    };
    client.destroy = () => {
      call.closed = true;
    };
    return client;
  });
  const instances = [];
  state.replica = () => {
    const transport = new UrlTransport(db);
    instances.push(transport);
    return transport;
  };
  state.transport = state.replica();
  state.read = (userId = 1, signal, link = target) => state.transport.read(link, { userId, signal });
  t.after(async () => {
    await turn();
    instances.forEach(transport => transport.onModuleDestroy());
    assert.ok(db.connections.every(client => client.closed));
    assert.ok(state.requests.every(request => request.closed && (!request.response || request.response.destroyed)));
    assert.equal(db.active(), 0);
  });
  return state;
}

function clock(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 1) });
  return t.mock.timers;
}

test("each admitted judge gets one pinned policy GET and one pinned page GET", async t => {
  const f = fixture(t);
  const names = {
    atcoder: "atcoder.jp",
    codeforces: "codeforces.com",
    luogu: "www.luogu.com.cn",
    qoj: "qoj.ac",
    uoj: "uoj.ac"
  };
  for (const [judge, host] of Object.entries(names)) {
    const path = "/problem/1?lang=en";
    const request = "https://" + host + ":443" + path;
    assert.equal(await f.read(1, undefined, { judge, request }), html);
    const pair = f.requests.slice(-2);
    assert.deepEqual(
      pair.map(r => r.options.path),
      [robotsPath, path]
    );
    for (const { options } of pair) {
      assert.equal(options.protocol, "https:");
      assert.equal(options.hostname, host);
      assert.equal(options.servername, host);
      assert.equal(options.port, 443);
      assert.equal(options.method, "GET");
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.checkServerIdentity, undefined);
      assert.equal(options.agent, false);
      assert.equal(options.auth, undefined);
      assert.equal(options.proxyEnv, undefined);
      assert.deepEqual(options.headers, {
        "User-Agent": "LLMOJ-Import/1.0",
        Accept: options.path === robotsPath ? "text/plain" : "text/html",
        "Accept-Encoding": "gzip"
      });
    }
    assert.deepEqual(
      f.resolutions.slice(-2).map(query => query.hosts),
      [
        [host, host],
        [host, host]
      ]
    );
  }
  assert.equal(f.requests.length, 10);
  assert.equal(f.resolutions.length, 10);
});

test("a changed DNS answer cannot change the socket destination, and the next request resolves afresh", async t => {
  const f = fixture(t);
  f.policy = { holdHeaders: true };
  const pending = rejected(f.read(), ...blocked);
  await turn();
  f.answers = () => ({ a: ["127.0.0.1"], aaaa: [] });
  const { options, respond } = f.requests[0];
  options.lookup("uoj.ac", { all: true }, (error, list) => {
    assert.ifError(error);
    assert.deepEqual(list, [
      { address: records[0], family: 4 },
      { address: records[1], family: 6 }
    ]);
  });
  options.lookup("uoj.ac", {}, (error, address, family) => {
    assert.ifError(error);
    assert.equal(address, records[0]);
    assert.equal(family, 4);
  });
  assert.equal(f.resolutions.length, 1);
  respond();
  await pending;
  assert.equal(f.resolutions.length, 2);
  assert.equal(f.requests.length, 1);
});

test("reject alternate authorities, credentials, literal IPs and disguised schemes before limits or DNS", async t => {
  const f = fixture(t);
  for (const request of [
    "http://uoj.ac/problem/1",
    "https://uoj.ac:8443/problem/1",
    "https://login@uoj.ac/problem/1",
    "https://@uoj.ac/problem/1",
    "https://uoj.ac@other.test/problem/1",
    "https://other.uoj.ac/problem/1",
    "https://uoj.ac./problem/1",
    "https://uoj.ac.evil.test/problem/1",
    "https://%75oj.ac/problem/1",
    "https://93.184.216.34/problem/1",
    "https://[2606:4700:4700::1111]/problem/1",
    "https://qoj.ac/problem/1",
    "https://uoj.ac/problem/1#fragment",
    "https:\\uoj.ac/problem/1"
  ])
    await rejected(f.read(1, undefined, { ...target, request }), "URL_UNSUPPORTED", "host");
  await rejected(f.read(1, undefined, { ...target, request: hidden }), "URL_UNSUPPORTED", "link");
  assert.equal(f.resolutions.length, 0);
  assert.equal(f.db.calls.length, 0);
});

test("no private, local, reserved, mapped or mixed answers, even during policy lookup", async t => {
  const f = fixture(t);
  f.answers = () => ({ a: [records[0]], aaaa: ["::1"] });
  await rejected(f.read(), ...unavailable);
  assert.equal(f.requests.length, 0);
  const second = f.replica();
  for (const [i, address] of [
    "10.0.0.1",
    "169.254.169.254",
    "192.0.2.1",
    "::ffff:127.0.0.1",
    "fc00::7",
    "fe80::1",
    "bad"
  ].entries()) {
    f.answers = n => ({
      a: n === 1 || address.includes(":") ? [records[0]] : [records[0], address],
      aaaa: n === 1 || !address.includes(":") ? [records[1]] : [records[1], address]
    });
    await rejected(second.read(target, { userId: i + 1, allowPrivateNetwork: true }), ...blocked);
  }
  assert.equal(f.requests.length, 1);
});

test("an empty family is fine but a failed family cannot be assumed empty", async t => {
  const f = fixture(t);
  const fail = code => Promise.reject(Object.assign(new Error(hidden), { code }));
  f.answers = () => ({ a: [records[0]], aaaa: fail("ENODATA") });
  assert.equal(await f.read(), html);
  f.answers = () => ({ a: [records[0]], aaaa: fail("EAI_AGAIN") });
  await rejected(f.read(), ...unreachable);
  f.answers = () => ({ a: [], aaaa: [] });
  await rejected(f.read(), ...unreachable);
  assert.equal(f.requests.length, 2);
});

for (const [name, policy, path, allowed] of [
  ["default deny", "User-agent: *\nDisallow: /", "/problem/1", false],
  ["ignore a bare wildcard", "User-agent: *\nDisallow: *", "/problem/1", true],
  ["ignore a relative allow", "User-agent: *\nDisallow: /\nAllow: *problem*", "/problem/1", false],
  [
    "matching product wins over star",
    "user-agent: *\ndisallow: /\nUSER-Agent: llmoj-IMPORT\nDisallow:",
    "/problem/1",
    true
  ],
  [
    "matching groups merge",
    "User-agent: LLMOJ-Import\nDisallow: /problem/\nUser-agent: other\nAllow: /\nuser-agent: LLMOJ-Import\nAllow: /other",
    "/problem/1",
    false
  ],
  [
    "longest allow from another matching group",
    "User-agent: LLMOJ-Import\nDisallow: /problem/\nUser-agent: LLMOJ-Import\nAllow: /problem/1",
    "/problem/1",
    true
  ],
  [
    "group with two agents, blank lines, comments and unknown directives",
    "user-agent: other\r\n User-Agent : LLMOJ-Import # product\r\n\r\nSitemap: /map\r\n DISALLOW: /problem # one",
    "/problem/1",
    false
  ],
  [
    "a product substring does not select a group",
    "User-agent: LLMOJ-Importer\nAllow: /\nUser-agent: *\nDisallow: /",
    "/problem/1",
    false
  ],
  ["allow wins an equal length tie", "user-agent: *\nallow: /problem\ndisallow: /problem", "/problem/1", true],
  ["allow wins a reversed tie", "user-agent: *\ndisallow: /problem\nallow: /problem", "/problem/1", true],
  ["path case matters", "User-agent: *\nDisallow: /Problem", "/problem/1", true],
  ["wildcards include an empty match", "User-agent: *\nDisallow: /p*m*/1$", "/problem/1", false],
  ["query in the match", "User-agent: *\nDisallow: /*?lang=*$", "/problem/1?lang=en", false],
  ["query past the end anchor", "User-agent: *\nDisallow: /problem/*1$", "/problem/1?lang=en", true],
  ["match the last occurrence of an anchored suffix", "User-agent: *\nDisallow: /*1$", "/problem/101", false],
  ["encoded unreserved characters", "User-agent: *\nDisallow: /%70roblem/1", "/problem/%31", false],
  ["reserved slash stays encoded", "User-agent: *\nDisallow: /problem%2F1", "/problem/1", true],
  ["UTF-8 octets", "User-agent: *\nDisallow: /problem/例", "/problem/%e4%be%8b", false],
  ["literal wildcard and dollar", "User-agent: *\nDisallow: /problem/%2a%24", "/problem/%2A%24", false],
  ["non-special metacharacters", "User-agent: *\nDisallow: /p.+", "/problem/1", true],
  ["many wildcard fragments", "User-agent: *\nDisallow: /" + "*a".repeat(1000) + "b$", "/" + "a".repeat(1200), true]
])
  test("robots: " + name, async t => {
    const f = fixture(t);
    f.policy = { content: policy };
    const reading = f.read(1, undefined, { ...target, request: "https://uoj.ac" + path });
    if (allowed) assert.equal(await reading, html);
    else await rejected(reading, "URL_ACCESS_DENIED", "robots");
    assert.equal(f.requests.length, allowed ? 2 : 1);
  });

for (const status of [401, 403, 404, 410])
  test("robots HTTP " + status + " has no rules", async t => {
    const f = fixture(t);
    f.policy = { status, content: "User-agent: *\nDisallow: /" };
    assert.equal(await f.read(), html);
    assert.equal(f.requests.length, 2);
  });

for (const [status, seconds] of [
  [429, 600],
  [503, 600],
  [429, undefined]
])
  test("robots HTTP " + status + " defers the whole judge for " + (seconds ?? 60) + " seconds", async t => {
    const timer = clock(t);
    const f = fixture(t);
    const other = f.replica();
    const delay = seconds ?? 60;
    f.policy = { status, headers: seconds ? { "retry-after": String(seconds) } : {} };
    await rejected(f.read(), "URL_RATE_LIMITED", "upstream", delay);
    f.policy = { status: 404 };
    timer.tick(1250);
    await rejected(f.read(2), "URL_RATE_LIMITED", "upstream", delay - 1);
    timer.tick(delay * 1000 - 1251);
    await rejected(other.read(target, { userId: 3 }), "URL_RATE_LIMITED", "upstream", 1);
    assert.deepEqual(
      f.requests.map(r => r.options.path),
      [robotsPath]
    );
    timer.tick(1);
    assert.equal(await f.read(), html);
    assert.deepEqual(
      f.requests.map(r => r.options.path),
      [robotsPath, robotsPath, "/problem/1"]
    );
  });

test("readers share the policy cooldown even if the Redis key disappears", async t => {
  const timer = clock(t);
  const f = fixture(t);
  f.policy = { status: 429, headers: { "retry-after": "600" }, holdHeaders: true };
  const first = rejected(f.read(), "URL_RATE_LIMITED", "upstream", 600);
  const second = rejected(f.read(2), "URL_RATE_LIMITED", "upstream", 600);
  await turn();
  f.requests[0].respond();
  await Promise.all([first, second]);
  f.db.cooldowns.clear();
  f.policy = { status: 404 };
  timer.tick(5000);
  await rejected(f.read(3), "URL_RATE_LIMITED", "upstream", 595);
  assert.equal(f.requests.length, 1);
  assert.equal(await f.read(3, undefined, { judge: "qoj", request: "https://qoj.ac/problem/2" }), html);
});

for (const [name, spec] of [
  ["server error", { status: 500 }],
  ["maintenance", { status: 503 }],
  ["redirect", { status: 302, headers: { location: "https://other.test/" + hidden } }],
  ["oversize", { content: Buffer.alloc(maxBytes + 1) }],
  ["gzip overflow", { headers: { "content-encoding": "gzip" }, content: gzipSync(Buffer.alloc(maxBytes + 1)) }],
  ["challenge", { content: "<title>Just a moment...</title>" }],
  ["challenge response header", { headers: { "cf-mitigated": "challenge" } }],
  ["HTML", { headers: { "content-type": "text/html" } }],
  ["TLS failure", { error: "ERR_TLS_CERT_ALTNAME_INVALID" }]
])
  test("robots refusal before reading the problem on " + name, async t => {
    const f = fixture(t);
    f.policy = spec;
    await rejected(f.read(), ...unavailable);
    assert.equal(f.requests.length, 1);
  });

test("cache the policy per host for at most a day and never cache a page", async t => {
  const timer = clock(t);
  const f = fixture(t);
  f.policy = {
    headers: { "content-encoding": "gzip", "content-type": "text/plain; charset=UTF-8" },
    content: gzipSync("User-agent: *\nAllow: /")
  };
  assert.equal(await f.read(), html);
  f.policy = { status: 500 };
  f.page = { content: "changed" };
  assert.equal(await f.read(), "changed");
  await rejected(f.read(1, undefined, { judge: "qoj", request: "https://qoj.ac/problem/1" }), ...unavailable);
  assert.deepEqual(
    f.requests.map(r => r.options.path),
    [robotsPath, "/problem/1", "/problem/1", robotsPath]
  );
  timer.tick(86400000);
  await rejected(f.read(), ...unavailable);
  assert.equal(f.requests.length, 5);
});

test("negative policy entries and refusals expire in minutes", async t => {
  const timer = clock(t);
  const f = fixture(t);
  f.policy = { status: 503 };
  await rejected(f.read(), ...unavailable);
  f.policy = { content: "User-agent: *\nDisallow: /" };
  await rejected(f.read(), ...unavailable);
  timer.tick(180000);
  await rejected(f.read(), "URL_ACCESS_DENIED", "robots");
  f.policy = { status: 404 };
  await rejected(f.read(), "URL_ACCESS_DENIED", "robots");
  assert.equal(f.requests.length, 2);
  timer.tick(180000);
  assert.equal(await f.read(), html);
});

for (const [name, spec, expected] of [
  ["redirect", { status: 302, headers: { location: "https://other.test/" + hidden } }, ["URL_ID_MISMATCH", "redirect"]],
  ["same-host redirect", { status: 301, headers: { location: "/problem/2" } }, ["URL_ID_MISMATCH", "redirect"]],
  [
    "login redirect",
    { status: 302, headers: { location: "/users/sign_in?return=" + hidden } },
    ["URL_ACCESS_DENIED", "sign_in"]
  ],
  ["authentication", { status: 401 }, blocked],
  ["forbidden", { status: 403 }, blocked],
  ["missing", { status: 404 }, ["URL_NOT_FOUND", "missing"]],
  ["gone", { status: 410 }, ["URL_NOT_FOUND", "missing"]],
  ["rate limit without seconds", { status: 429 }, ["URL_RATE_LIMITED", "upstream", 60]],
  ["busy with bad delay", { status: 429, headers: { "retry-after": hidden } }, ["URL_RATE_LIMITED", "upstream", 60]],
  [
    "bounded retry",
    { status: 429, headers: { "retry-after": "9999999999999" } },
    ["URL_RATE_LIMITED", "upstream", 3600]
  ],
  ["bounded minimum", { status: 429, headers: { "retry-after": "0" } }, ["URL_RATE_LIMITED", "upstream", 1]],
  ["busy with seconds", { status: 503, headers: { "retry-after": "17" } }, ["URL_RATE_LIMITED", "upstream", 17]],
  [
    "busy with HTTP date",
    { status: 503, headers: { "retry-after": new Date(Date.UTC(2026, 0, 1, 0, 1, 20)).toUTCString() } },
    ["URL_RATE_LIMITED", "upstream", 80]
  ],
  ["busy without a delay", { status: 503 }, unreachable],
  ["other status", { status: 500 }, unreachable],
  ["partial response", { status: 206 }, unreachable],
  ["challenge response header", { headers: { "cf-mitigated": "challenge" } }, blocked],
  ["challenge title", { content: "<html><title>Just a moment...</title></html>" }, blocked],
  ["challenge script", { content: "<script>window._cf_chl_opt={}</script>" }, blocked],
  ["captcha form", { content: '<form class="g-recaptcha"></form>' }, blocked],
  ["missing content type", { headers: { "content-type": undefined } }, layout],
  ["wrong type", { headers: { "content-type": "text/htmlx" } }, layout],
  ["plain text", { headers: { "content-type": "text/plain" } }, layout],
  ["unsupported charset", { headers: { "content-type": "text/html; charset=GBK" } }, layout],
  ["contradictory charsets", { headers: { "content-type": "text/html; charset=UTF-8; charset=GBK" } }, layout],
  ["unsupported content encoding", { headers: { "content-encoding": "br" } }, layout],
  ["stacked content encoding", { headers: { "content-encoding": "gzip,gzip" } }, layout],
  ["malformed UTF-8", { content: Buffer.from([0xff, 0xff]) }, layout],
  ["wrong declared length (short)", { headers: { "content-length": "1" } }, truncated],
  ["wrong declared length (long)", { headers: { "content-length": "511" } }, truncated],
  ["invalid declared length", { headers: { "content-length": "1e2" } }, truncated],
  ["parser rejected content length", { error: "HPE_INVALID_CONTENT_LENGTH" }, truncated],
  ["message incomplete", { complete: false }, truncated],
  ["socket interrupted", { broken: true }, truncated],
  ["reset after headers", { reset: true }, truncated],
  ["incomplete gzip", { headers: { "content-encoding": "gzip" }, content: gzipSync(html).subarray(0, -2) }, truncated],
  ["too large by header", { headers: { "content-length": String(maxBytes + 1) }, holdBody: true }, size],
  ["too large by body", { content: Buffer.alloc(maxBytes + 1) }, size],
  ["gzip bomb", { headers: { "content-encoding": "gzip" }, content: gzipSync(Buffer.alloc(maxBytes + 1)) }, size],
  ["TLS failure", { error: "CERT_HAS_EXPIRED" }, unreachable]
])
  test("problem: " + name + " stops without a retry", async t => {
    clock(t);
    const f = fixture(t);
    f.page = { content: hidden, ...spec };
    await rejected(f.read(), ...expected);
    assert.equal(f.requests.length, 2);
  });

test("gzip length is checked on the wire, and a full 2 MiB of UTF-8 is accepted", async t => {
  const f = fixture(t);
  const data = "é".repeat(maxBytes / 2);
  const compressed = gzipSync(data);
  f.page = {
    content: compressed,
    headers: {
      "content-type": 'TEXT/HTML; Charset="UTF-8"',
      "content-encoding": "gzip",
      "content-length": String(compressed.length)
    }
  };
  assert.equal((await f.read()).length, data.length);
  f.page.headers["content-length"] = String(maxBytes);
  await rejected(f.read(), ...truncated);
});

test("one policy fetch survives the loss of one reader and serves the other", async t => {
  const f = fixture(t);
  const controller = new AbortController();
  f.policy = { holdHeaders: true };
  const first = rejected(f.read(1, controller.signal), ...unavailable);
  const second = f.read(2);
  await turn();
  assert.equal(f.requests.length, 1);
  controller.abort(hidden);
  await first;
  assert.equal(f.requests[0].closed, false);
  assert.equal(f.db.active(), 2);
  f.requests[0].respond();
  assert.equal(await second, html);
  assert.deepEqual(
    f.requests.map(r => r.options.path),
    [robotsPath, "/problem/1"]
  );
});

test("one deadline covers reservation, policy, DNS, TLS and slow body together", async t => {
  const timer = clock(t);
  const f = fixture(t);
  const gate = Promise.withResolvers();
  const dnsGate = Promise.withResolvers();
  f.db.acquiring = gate;
  f.answers = n => ({ a: n ? dnsGate.promise : [records[0]], aaaa: [] });
  f.policy = { holdHeaders: true };
  f.page = { holdHeaders: true, holdBody: true };
  const pending = rejected(f.read(), ...timeout);
  timer.tick(2000);
  gate.resolve();
  await turn();
  assert.equal(f.requests.length, 1);
  timer.tick(3000);
  f.requests[0].respond();
  await turn();
  assert.equal(f.resolutions.length, 2);
  timer.tick(2000);
  dnsGate.resolve([records[0]]);
  await turn();
  timer.tick(1000);
  f.requests[1].respond();
  for (let i = 0; i < 4; i++) {
    f.requests[1].response.write("a");
    timer.tick(499);
  }
  assert.equal(f.requests[1].closed, false);
  timer.tick(4);
  await pending;
  assert.ok(f.requests[1].closed);
  assert.equal(f.db.active(), 0);
});

test("a slow lease leaves a shorter personal deadline without poisoning the policy cache", async t => {
  const timer = clock(t);
  const f = fixture(t);
  f.policy = { holdBody: true };
  f.db.acquiring = Promise.withResolvers();
  const pending = rejected(f.read(), ...unavailable);
  timer.tick(1900);
  f.db.acquiring.resolve();
  await turn();
  timer.tick(8100);
  await pending;
  f.policy = { status: 404 };
  assert.equal(f.requests.length, 1);
  assert.equal(await f.read(2), html);
  assert.equal(f.requests.length, 3);
});

test("a late reader cannot keep a stalled policy connection alive past ten seconds", async t => {
  const timer = clock(t);
  const f = fixture(t);
  f.policy = { holdHeaders: true };
  const controller = new AbortController();
  const first = rejected(f.read(1, controller.signal), ...unavailable);
  await turn();
  timer.tick(9000);
  const next = rejected(f.read(2), ...unavailable);
  await turn();
  controller.abort();
  await first;
  assert.equal(f.requests[0].closed, false);
  timer.tick(1000);
  await turn();
  assert.equal(f.requests[0].closed, true);
  await next;
  f.policy = { status: 404 };
  await rejected(f.read(), ...unavailable);
  assert.equal(f.requests.length, 1);
  timer.tick(180000);
  assert.equal(await f.read(), html);
});

for (const phase of [
  "before limits",
  "limits",
  "policy DNS",
  "policy TLS",
  "policy body",
  "page DNS",
  "page TLS",
  "page body"
]) {
  test("abort during " + phase + " stops the last reader and releases both leases", async t => {
    const f = fixture(t);
    const controller = new AbortController();
    const gate = Promise.withResolvers();
    const policy = phase.startsWith("policy");
    if (phase === "before limits") controller.abort(hidden);
    if (phase === "limits") f.db.acquiring = gate;
    if (phase.endsWith("DNS")) f.answers = n => ({ a: n === (policy ? 0 : 1) ? gate.promise : [records[0]], aaaa: [] });
    if (phase.endsWith("TLS")) f[policy ? "policy" : "page"] = { holdHeaders: true };
    if (phase.endsWith("body"))
      f[policy ? "policy" : "page"] = { holdBody: true, headers: { "content-encoding": "gzip" } };
    const pending = rejected(f.read(1, controller.signal), ...(policy ? unavailable : timeout));
    await turn();
    const before = f.requests.length;
    controller.abort(new Error(hidden));
    await pending;
    assert.equal(f.db.active(), 0);
    assert.ok(f.requests.every(call => call.closed));
    if (phase === "before limits") assert.equal(f.db.calls.length, 0);
    if (phase === "limits" || phase === "before limits") assert.equal(f.resolutions.length, 0);
    if (phase.endsWith("DNS")) assert.equal(f.resolutions.at(-1).cancelled, true);
    gate.resolve([records[0]]);
    await turn();
    assert.equal(f.requests.length, before);
    f.policy = { status: 404 };
    f.page = {};
    assert.equal(await f.read(), html);
  });
}

test("an abort during release cannot replace a completed page", async t => {
  const f = fixture(t);
  const controller = new AbortController();
  f.db.releasing = Promise.withResolvers();
  const pending = f.read(1, controller.signal);
  await turn();
  assert.equal(f.db.active(), 0);
  controller.abort(hidden);
  f.db.releasing.resolve();
  assert.equal(await pending, html);
});

test("a late release reply cannot turn a judge cooldown into a preview timeout", async t => {
  const timer = clock(t);
  const f = fixture(t);
  f.db.releasing = Promise.withResolvers();
  f.page = { holdHeaders: true, status: 429, headers: { "retry-after": "600" } };
  const pending = rejected(f.read(), "URL_RATE_LIMITED", "upstream", 600);
  await turn();
  timer.tick(9500);
  f.requests[1].respond();
  await turn();
  assert.equal(f.db.active(), 0);
  timer.tick(1000);
  f.db.releasing.resolve();
  await pending;
  await rejected(f.read(2), "URL_RATE_LIMITED", "upstream", 599);
  assert.equal(f.requests.length, 2);
});

test("across replicas one user gets one slot, a judge two, and a refusal consumes neither", async t => {
  clock(t);
  const f = fixture(t);
  const second = f.replica();
  f.page = { holdHeaders: true };
  const one = f.read(1);
  await turn();
  const other = { judge: "qoj", request: "https://qoj.ac/problem/1" };
  await rejected(second.read(other, { userId: 1 }), "URL_RATE_LIMITED", "account", 10);
  const two = second.read(target, { userId: 2 });
  await turn();
  await rejected(f.read(3), "URL_RATE_LIMITED", "judge", 10);
  assert.equal(f.db.active(), 4);
  assert.equal(f.requests.length, 4);
  f.requests[1].respond();
  assert.equal(await one, html);
  assert.equal(f.db.active(), 2);
  f.page = {};
  assert.equal(await second.read(target, { userId: 1 }), html);
  f.requests[3].respond();
  assert.equal(await two, html);
  assert.equal(f.db.sets.get("ai:url:host:uoj.ac:minute").size, 3);
  assert.equal(f.db.sets.get("ai:url:account:1:minute").size, 2);
});

test("rolling rates are shared across replicas, hosts and accounts as appropriate", async t => {
  const timer = clock(t);
  const f = fixture(t);
  const second = f.replica();
  for (let i = 0; i < 30; i++) {
    const worker = i % 2 ? second : f.transport;
    assert.equal(await worker.read(target, { userId: 1 + Math.floor(i / 10) }), html);
    timer.tick(1000);
  }
  const before = f.requests.length;
  await rejected(
    second.read({ judge: "qoj", request: "https://qoj.ac/problem/1" }, { userId: 1 }),
    "URL_RATE_LIMITED",
    "account",
    30
  );
  await rejected(f.read(4), "URL_RATE_LIMITED", "judge", 30);
  assert.equal(f.requests.length, before);
  timer.tick(30000);
  assert.equal(await f.read(1), html);
  await rejected(second.read(target, { userId: 4 }), "URL_RATE_LIMITED", "judge", 1);
});

test("an expired lease is reclaimable, and late cleanup cannot delete a successor's leases", async t => {
  const f = fixture(t);
  f.db.time = 1000;
  f.page = { holdHeaders: true };
  const old = f.read(1);
  await turn();
  f.db.time += 10000;
  const current = f.replica().read(target, { userId: 1 });
  await turn();
  f.requests[1].respond();
  await old;
  assert.equal(f.db.active(), 2);
  await rejected(f.read(1), "URL_RATE_LIMITED", "account", 10);
  f.requests[3].respond();
  await current;
});

test("an unavailable Redis or lost slot acknowledgement fails closed before DNS", async t => {
  const f = fixture(t);
  const { config } = f.db.connections[0];
  assert.equal(config.enableOfflineQueue, false);
  assert.equal(config.autoResendUnfulfilledCommands, false);
  assert.equal(config.maxRetriesPerRequest, 0);
  f.db.down = true;
  await rejected(f.read(), ...unreachable);
  f.db.down = false;
  f.db.lost = true;
  await rejected(f.read(), ...unreachable);
  assert.equal(f.db.active(), 0);
  assert.equal(f.resolutions.length, 0);
});

test("a silent Redis socket has a deadline and a bounded queue including cleanup commands", async t => {
  const f = fixture(t);
  const [client] = f.db.connections;
  f.db.stalled = true;
  await Promise.all(Array.from({ length: 100 }, (_, i) => rejected(f.read(i + 1), ...unreachable)));
  assert.ok(client.commandQueue.length > 0 && client.commandQueue.length <= 64);
  const count = f.db.calls.length;
  await rejected(f.read(), ...unreachable);
  assert.equal(f.db.calls.length, count);
  assert.ok(client.config.socketTimeout > 0 && client.config.socketTimeout <= 2000);
  assert.equal(f.resolutions.length, 0);
  client.commandQueue.length = 0;
  f.db.stalled = false;
  assert.equal(await f.read(), html);
});

test("an unresponsive Redis cannot hold a caller beyond the common deadline", async t => {
  const timer = clock(t);
  const f = fixture(t);
  f.db.acquiring = Promise.withResolvers();
  const pending = rejected(f.read(), ...timeout);
  timer.tick(10000);
  await pending;
  assert.equal(f.resolutions.length, 0);
  f.db.acquiring.resolve();
});

test("facade runs admission first, passes one complete page and records bounded labels only", async t => {
  const f = fixture(t);
  const events = [];
  const metric = (name, labels) => {
    assert.deepEqual(labels, ["judge", "code", "parser_version"]);
    const write = (dimensions, value) => events.push({ name, dimensions, value });
    return { observe: write, inc: write };
  };
  const service = new UrlImportService(f.transport, {
    counter: metric,
    histogram: (name, _buckets, labels) => metric(name, labels)
  });
  t.mock.method(site, "aiSite", () => ({ urlJudges: ["uoj"] }));
  const raw = target.request + "?name=" + hidden;
  let allowed = false;
  t.mock.method(admission, "admitUrl", (url, enabled) => {
    assert.equal(url, raw);
    assert.deepEqual(enabled, ["uoj"]);
    if (!allowed) throw new UrlImportError("URL_UNSUPPORTED", "judge_disabled");
    return target;
  });
  await rejected(service.read(1, raw), "URL_UNSUPPORTED", "judge_disabled");
  assert.equal(f.db.calls.length, 0);
  allowed = true;
  f.page = { content: html + hidden };
  const material = { judge: "uoj", parserVersion: "uoj/1", statement: hidden };
  let failure;
  const parser = t.mock.method(page, "readProblemPage", (link, text, when) => {
    assert.equal(link, target);
    assert.equal(text, html + hidden);
    assert.ok(when instanceof Date);
    if (failure) throw failure;
    return material;
  });
  assert.equal(await service.read(1, raw), material);
  assert.equal(parser.mock.callCount(), 1);
  assert.equal(f.requests[1].options.path, "/problem/1");
  const success = events.filter(e => e.dimensions.code === "ok");
  assert.equal(success.length, 3);
  assert.ok(success.every(e => e.dimensions.judge === "uoj" && e.dimensions.parser_version === "uoj/1"));
  assert.equal(success.find(e => e.name.endsWith("_bytes")).value, Buffer.byteLength(html + hidden));
  assert.ok(success.find(e => e.name.endsWith("_seconds")).value >= 0);
  failure = Object.assign(new UrlImportError("URL_INCOMPLETE", "sample_output", 2), { cause: hidden });
  const problem = await service.read(1, raw).catch(error => error);
  assert.equal(problem.sample, 2);
  assert.equal(problem.reason, "sample_output");
  assert.equal(problem.cause, undefined);
  failure = new Error(raw);
  await rejected(service.read(1, raw), ...layout);
  f.page = { error: "ECONNRESET" };
  await rejected(service.read(1, raw), ...unreachable);
  assert.equal(parser.mock.callCount(), 3);
  assert.deepEqual(
    events.filter(e => e.name.endsWith("_total")).map(e => e.dimensions.code),
    ["URL_UNSUPPORTED", "ok", "URL_INCOMPLETE", "URL_FORMAT_UNSUPPORTED", "URL_TIMEOUT"]
  );
  assert.doesNotMatch(JSON.stringify([events, f.db.calls, problem]), /private-preview-material|problem\/1|https:/);
});
