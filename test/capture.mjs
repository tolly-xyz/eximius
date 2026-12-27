// Run the packaged extension and host together. Simulate only Chrome's
// webRequest callbacks, native port and corresponding NetLog events.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { openSync, writeSync, closeSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { endianness, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";

const dir = mkdtempSync(join(tmpdir(), "zaty-capture-"));
const pipe = join(dir, "traffic-log");
execFileSync("mkfifo", [pipe]);
const fd = openSync(pipe, "r+");
const write = (event) => writeSync(fd, JSON.stringify(event) + ",\n");
const event = (id, type, params = {}, phase = 1) => write({ source: { id }, type, params, phase });
const bytes = (id, data) => event(id, 2, { bytes: Buffer.from(data).toString("base64") });
write({
  constants: {
    logEventTypes: {
      URL_REQUEST_START_JOB: 1,
      URL_REQUEST_JOB_FILTERED_BYTES_READ: 2,
      HTTP_TRANSACTION_READ_RESPONSE_HEADERS: 3,
      URL_REQUEST_DELEGATE_RESPONSE_STARTED: 4,
      REQUEST_ALIVE: 5,
    },
  },
});

const listener = createServer().listen(0, "127.0.0.1");
await once(listener, "listening");
const { port } = listener.address();
listener.close();
await once(listener, "close");
const token = "a".repeat(64);
writeFileSync(join(dir, "token"), token, { mode: 0o600 });
writeFileSync(
  join(dir, "launch.json"),
  JSON.stringify({
    port,
    plugins: dir,
    network: true,
    flags: [],
    browser: "test",
    user_data_dir: dir,
    headless: true,
  }),
);
const child = spawn(join(dirname(process.env.ZATY || resolve("target/debug/zaty")), "zaty-server"), [], {
  env: { ...process.env, ZATY_PROFILE_DIR: dir },
  stdio: ["pipe", "pipe", "inherit"],
});
const deadline = setTimeout(() => {
  child.kill();
  process.exit(1);
}, 12000);
const listening = Promise.withResolvers();
const native = [];
const replies = [];
let receive, onResponse;
const stub = { addListener() {}, hasListener: () => false };
const detach = [];
let heldReply, ended;
const send = (message) => {
  if (message.id && heldReply) {
    heldReply.resolve(message);
    return;
  }
  if (message.traffic?.end) ended?.resolve(message.traffic.end.id);
  if (message.id) replies.push(message);
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header["writeUInt32" + endianness()](body.length);
  child.stdin.write(Buffer.concat([header, body]));
};
const http = globalThis.fetch;
globalThis.fetch = async (url) => {
  if (url === "settings.json") return Response.json({ sites: [] });
  event(1, 1, { url, method: "GET" });
  const response = await http(url);
  return new Response(
    response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          bytes(1, chunk);
          controller.enqueue(chunk);
        },
      }),
    ),
  );
};
const session = {};
const removed = [];
let nextTab = 7;
globalThis.chrome = {
  runtime: {
    getURL: (name) => name,
    connectNative: () => ({
      postMessage: send,
      onMessage: {
        addListener: (fn) => {
          receive = fn;
        },
      },
      onDisconnect: stub,
    }),
    onConnect: stub,
    onStartup: stub,
    onInstalled: stub,
    onMessage: stub,
  },
  alarms: { create() {}, onAlarm: stub },
  webRequest: {
    onResponseStarted: {
      ...stub,
      addListener: (fn) => {
        onResponse = fn;
      },
    },
  },
  debugger: {
    onDetach: { addListener: (fn) => detach.push(fn) },
    onEvent: stub,
    async attach() {},
    async sendCommand({ tabId }, method, params) {
      if (method !== "Page.navigate") return;
      if (params.url.endsWith("/fail")) return { errorText: "navigation failed" };
      // Emit the document synchronously, before navigation can return.
      emit(42, "landing", "initial document", tabId, "main_frame");
      emit(43, "asset", "unwanted", tabId);
      return {};
    },
  },
  windows: { create: async () => ({ tabs: [{ id: nextTab++ }] }) },
  storage: { session: { set: async data => Object.assign(session, data), get: async () => session } },
  tabs: {
    onUpdated: { ...stub, removeListener() {} },
    get: async id => ({ id, url: "https://example.test/landing", status: "complete" }),
    remove: async id => removed.push(id),
  },
};
const url = "http://127.0.0.1:" + port + "/tabs/1/network";
const request = (params = "", method = "GET", body, signal) =>
  http(url + params, {
    signal,
    method,
    body: JSON.stringify(body),
    headers: { authorization: "Bearer " + token },
  });
function emit(id, path, body, tabId = 1, type = "xmlhttprequest") {
  const url = "https://example.test/" + path;
  const method = "GET";
  onResponse({ url, method, tabId, statusCode: 200, type, responseHeaders: [] });
  event(id, 1, { url, method });
  event(id, 3, { headers: ["HTTP/1.1 200 OK"] });
  event(id, 4);
  bytes(id, body);
  event(id, 5, {}, 2);
}
try {
  await import("../.output/chrome-mv3/background.js");
  let pending = Buffer.alloc(0);
  child.stdout.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const len = pending["readUInt32" + endianness()]();
      if (pending.length < 4 + len) break;
      const msg = JSON.parse(pending.subarray(4, 4 + len));
      pending = pending.subarray(4 + len);
      native.push(msg);
      receive(msg);
      if (msg.listening) listening.resolve();
    }
  });
  await listening.promise;
  const open = (path, capture, signal) => http("http://127.0.0.1:" + port + "/tabs", {
    method: "POST", signal, headers: { authorization: "Bearer " + token },
    body: JSON.stringify({ url: "https://example.test/" + path, capture }),
  });
  assert.equal((await open("landing", { types: ["invalid"] })).status, 400);
  assert.equal(nextTab, 7);
  const opened = await (await open("landing", { types: ["document"] })).json();
  assert.equal(opened.id, 7);
  assert.equal(opened.current, true);
  const rows = await (await http(url.replace("/1/", "/7/"), {
    headers: { authorization: "Bearer " + token },
  })).json();
  assert.deepEqual(rows.entries.map(e => e.preview), ["initial document"]);
  detach.forEach(fn => fn({ tabId: 7 }));
  assert.equal((await open("fail", {})).status, 502);
  assert.deepEqual(removed, [8]);
  assert.equal(session.current, 7);

  const start = await request("", "POST", { match: "first" });
  assert.equal(start.status, 200);
  const zero = await request("?id=0");
  assert.equal(zero.status, 404);
  assert.equal((await zero.json()).error, "there's no 0");
  const a = await request("?follow&match=first");
  const b = await request("?follow&match=second");
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  // A page full of unrelated assets can arrive before the next NetLog flush.
  for (let i = 0; i < 400; i++) emit(1000 + i, "asset" + i, "ignored", 2, "image");
  emit(2, "first", "wrong tab", 2);
  emit(3, "first", "first response");
  emit(4, "second", "second response");
  const listing = await (await request()).json();
  assert.equal(listing.entries.length, 1);
  assert.equal(listing.entries[0].preview, "first response");
  assert.equal((await (await request("?id=1")).json()).body, "first response");
  assert.deepEqual(await (await request("?after=1")).json(), { entries: [], missing: 0 });
  assert.equal((await request("", "DELETE")).status, 200);
  emit(5, "second", "still following");
  await request("", "POST", {});
  detach.forEach((fn) => fn({ tabId: 1 }));
  const read = async (stream) =>
    (await stream.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const one = await read(a),
    two = await read(b);
  assert.equal(one.at(-1).status, 409);
  assert.equal(two.at(-1).status, 409);
  assert.deepEqual(
    one.slice(0, -1).map((x) => x.value.body),
    ["first response"],
  );
  assert.deepEqual(
    two.slice(0, -1).map((x) => x.value.body),
    ["second response", "still following"],
  );
  // A new capture can subscribe to a connection opened before it started.
  const feed = "https://example.test/events";
  const responseHeaders = [{ name: "Content-Type", value: "text/event-stream" }];
  onResponse({ tabId: 1, type: "other", url: feed, method: "GET", statusCode: 200, responseHeaders });
  event(6, 1, { url: feed, method: "GET" });
  event(6, 3, { headers: ["HTTP/1.1 200 OK", "Content-Type: text/event-stream"] });
  event(6, 4);
  bytes(6, "data: before\n\n");
  assert.equal((await request("", "POST", { types: ["eventsource"] })).status, 200);
  bytes(6, "event: price\ndata: 101\n\n");
  const feedRows = await (await request()).json();
  assert.deepEqual(feedRows.entries.map(e => e.preview), ["101"]);
  assert.equal(feedRows.entries[0].event, "price");
  assert.equal((await request("", "DELETE")).status, 200);

  const cancelled = await request("?follow");
  const cancelledId = native.findLast(m => m.command?.op === "follow").id;
  await cancelled.body.cancel();
  const limited = await request("?follow&timeout=400");
  assert.equal((await read(limited))[0].status, 504);
  assert.ok(native.some((msg) => msg.cancel && msg.id === cancelledId));
  assert.ok(native.every((msg) => !msg.next && !msg.traffic?.body));
  assert.ok(replies.filter((msg) => msg.capture).every((msg) => msg.body === ""));
  // Disconnect after the extension finished the call but before Rust has
  // received its answer. Both paths must release the saved recording.
  for (const begin of [
    signal => request("", "POST", {}, signal),
    signal => open("late", {}, signal),
  ]) {
    heldReply = Promise.withResolvers();
    ended = Promise.withResolvers();
    const controller = new AbortController();
    const pending = begin(controller.signal);
    const answer = await heldReply.promise;
    heldReply = undefined;
    assert.equal(answer.status, 200);
    controller.abort();
    await assert.rejects(pending, {name: "AbortError"});
    assert.equal(await ended.promise, answer.id);
    assert.ok(native.some(m => m.cancel && m.id === answer.id));
    send(answer); // The late reply must be harmless.
  }
  console.log("ok    native capture readiness, attribution, filtered streams, cursors, detach and timeout");
} finally {
  clearTimeout(deadline);
  child.kill();
  closeSync(fd);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
