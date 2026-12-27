// Run the packaged scripts with controlled attachment, sync and deadline timing.
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { mock } from "node:test";

const clock = mock.timers;
clock.enable({ apis: ["Date", "setTimeout", "setInterval"] });
const event = { addListener() {}, hasListener: () => false };
const sent = [];
const attach = Promise.withResolvers();
let receive;
const port = {
  postMessage: message => sent.push(message),
  onMessage: { addListener: listener => { receive = listener; } },
  onDisconnect: event,
};
globalThis.fetch = async url => url === "settings.json" ? Response.json({ sites: [] }) : new Promise(() => {});
globalThis.chrome = {
  runtime: {
    getURL: name => name, connectNative: () => port, onConnect: event,
    onStartup: event, onInstalled: event, onMessage: event,
  },
  alarms: { create() {}, onAlarm: event },
  webRequest: { onResponseStarted: event },
  debugger: { onDetach: event, onEvent: event, attach: () => attach.promise, async sendCommand() {} },
  tabs: { get: async id => ({ id, url: "about:blank", status: "complete" }) },
  storage: { session: { get: async () => ({ current: 1 }) } },
  scripting: {
    async executeScript({ func, args }) {
      return [{ result: func ? await func(...args) : undefined }];
    },
  },
};
globalThis.addEventListener = () => {};
globalThis.document = { body: { innerText: "" } };
await import("../.output/chrome-mv3/page.js");
await import("../.output/chrome-mv3/background.js");
await receive({ listening: 42069, push: "/push" });
const request = (id, op, args = {}, timeout = 1000) =>
  receive({ id, tab: "1", timeout, explicit: true, read: op === "follow", command: { op, args } });
const marker = () => sent.findLast(m => m.traffic?.sync).traffic.sync;
const mode = () => sent.findLast(m => m.traffic?.mode).traffic.mode;

// Abort while attach is in flight, before there is a capture to remove.
const attaching = request(1, "follow");
await flush();
await receive({ id: 1, cancel: true });
attach.resolve();
await attaching;
await flush();
assert.deepEqual(sent, []);

// Keep a saved capture in the same tab so a late sync could resurrect a follower.
const saved = request(2, "start");
await flush();
await receive({ traffic: { synced: marker(), line: 1 } });
await saved;
assert.equal(sent.at(-1).status, 200);
assert.deepEqual(mode(), { recording: true, following: false });
const following = request(3, "follow");
await flush();
assert.equal(mode().following, true);
const late = marker();
await receive({ id: 3, cancel: true });
await receive({ traffic: { synced: late, line: 2 } });
await following;
await flush();
assert.deepEqual(mode(), { recording: true, following: false });
await request(4, "stop");
assert.deepEqual(mode(), { recording: false, following: false });
assert.ok(!sent.some(m => m.id === 3));

// A condition met inside the last 500 ms still succeeds.
const succeeds = request(5, "wait", { text: "ready" }, 300);
await flush();
document.body.innerText = "ready";
clock.tick(100);
await flush();
assert.equal(sent.at(-1).id, 5);
await succeeds;
assert.equal(sent.at(-1).status, 200);

const expires = request(6, "wait", { text: "ready", gone: true }, 250);
await flush();
clock.tick(249);
await flush();
assert.ok(!sent.some(m => m.id === 6));
clock.tick(1);
await expires;
assert.equal(sent.at(-1).status, 504);
assert.deepEqual(JSON.parse(sent.at(-1).body), {
  status: 504, error: "timed out waiting for the absence of ready",
});
// A page-side timeout has the same status even if it wins the race.
const pageWait = globalThis.zaty.wait;
globalThis.zaty.wait = () => { throw new DOMException("late", "TimeoutError"); };
await request(7, "wait", { text: "never" });
assert.equal(sent.at(-1).status, 504);
globalThis.zaty.wait = pageWait;
document.querySelectorAll = () => { throw new DOMException("invalid selector", "SyntaxError"); };
await request(8, "wait", { selector: "[" });
assert.equal(sent.at(-1).status, 422);

// A saved capture only outlives a successful start.
const interrupted = request(9, "start", {}, 150);
await flush();
assert.equal(mode().recording, true);
clock.tick(150);
await interrupted;
assert.equal(sent.at(-1).status, 504);
await receive({ traffic: { synced: marker(), line: 3 } });
await flush();
assert.equal(mode().recording, false);
// A saturated capture worker fails pending syncs and new captures, but
// ordinary commands still work and a fresh native host can record again.
const overloaded = request(10, "follow");
await flush();
await receive({ traffic: { failed: "capture overloaded" } });
await overloaded;
assert.equal(sent.at(-1).status, 503);
assert.equal(JSON.parse(sent.at(-1).body).error, "capture overloaded");
await request(11, "start");
assert.equal(sent.at(-1).status, 503);
await request(12, "get_tab");
assert.equal(sent.at(-1).status, 200);
await receive({ listening: 42069, push: "/new" });
const resumed = request(13, "start");
await flush();
await receive({ traffic: { synced: marker(), line: 5 } });
await resumed;
assert.equal(sent.at(-1).status, 200);
// A late cancellation for a replaced recording cannot stop its successor.
const replacement = request(14, "start");
await flush();
await receive({ traffic: { synced: marker(), line: 6 } });
await replacement;
await receive({ id: 13, cancel: true });
assert.equal(mode().recording, true);
await request(15, "network", { id: 1 });
assert.equal(sent.at(-1).capture, 14);
await receive({ id: 14, cancel: true });
assert.equal(mode().recording, false);
clock.reset();
console.log("ok    extension capture cancellation and wait deadlines");
