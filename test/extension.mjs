// Run the packaged scripts with controlled attachment, sync and deadline timing.
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { mock } from "node:test";

const clock = mock.timers;
clock.enable({ apis: ["Date", "setTimeout", "setInterval"] });
const event = { removeListener() {}, addListener() {}, hasListener: () => false };
const sent = [];
const attach = Promise.withResolvers();
let receive, connect;
const port = {
  postMessage: message => sent.push(message),
  onMessage: { addListener: listener => { receive = listener; } },
  onDisconnect: event,
};
globalThis.fetch = async url => url === "settings.json" ? Response.json({ sites: ["allowed.test"] }) : new Promise(() => {});
globalThis.chrome = {
  runtime: {
    getURL: name => name, connectNative: () => port, onConnect: { addListener: fn => { connect = fn; } },
    onStartup: event, onInstalled: event, onMessage: event,
  },
  alarms: { create() {}, onAlarm: event },
  webRequest: { onResponseStarted: event },
  debugger: { onDetach: event, onEvent: event, attach: () => attach.promise, async sendCommand() {} },
  tabs: { onRemoved: event, onReplaced: event, get: async id => ({ id, url: "about:blank", status: "complete" }) },
  storage: { session: { get: async () => ({ current: 1 }) } },
  scripting: {
    async executeScript({ func, args = [] }) {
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
// A detached eval has no implicit deadline. Cancel at each setup await.
const job = (id, op, args, timeout = null) =>
  receive({ id, tab: "2", timeout, background: true, explicit: timeout !== null, read: false, command: { op, args } });
const evaluate = (id, timeout) => job(id, "eval", { expression: "work()" }, timeout);
const commands = [];
let gate, block, value;
chrome.debugger.attach = async () => { if (block === "attach") await gate.promise; };
chrome.debugger.sendCommand = async (_, method) => {
  commands.push(method);
  if (block === method) await gate.promise;
  if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root" } } };
  if (method === "Page.createIsolatedWorld") return { executionContextId: 10 };
  if (method === "Runtime.evaluate") return { result: { value } };
};
// Missing and forbidden tabs must fail without exposing any tab progress.
const get = chrome.tabs.get;
for (const status of [404, 403]) {
  chrome.tabs.get = async id => {
    if (status === 404) throw new Error("missing");
    return { id, url: "https://blocked.test/" };
  };
  for (const op of ["eval", "run"]) {
    const before = sent.length;
    await job(40, op, op === "eval" ? { expression: "1" } : { action: {}, tab: "2", args: {} });
    assert.deepEqual(sent.slice(before).map(m => m.status), [status]);
  }
}

// A navigation before Page.enable may have no corresponding debugger event.
let url = "https://allowed.test/";
chrome.tabs.get = async id => ({ id, url });
block = "attach";
gate = Promise.withResolvers();
const changed = receive({ id: 41, tab: "3", background: true, timeout: null,
  command: { op: "eval", args: { expression: "1", world: "main" } } });
await flush();
assert.deepEqual(sent.at(-1), { id: 41, progress: { tabId: 3, running: false } });
url = "https://blocked.test/";
gate.resolve();
await changed;
assert.equal(sent.at(-1).status, 403);
assert.ok(!sent.some(m => m.id === 41 && m.progress?.running));
assert.ok(!commands.includes("Runtime.evaluate"));
chrome.tabs.get = get;

let seq = 20;
for (block of ["attach", "Page.getFrameTree", "Page.createIsolatedWorld"]) {
  gate = Promise.withResolvers();
  const id = seq++;
  const pending = evaluate(id);
  await flush();
  assert.deepEqual(sent.at(-1), { id, progress: { tabId: 2, running: false } });
  await receive({ id, cancel: true });
  gate.resolve();
  await pending;
  await flush();
  assert.ok(!commands.includes("Runtime.evaluate"));
}
block = "Runtime.evaluate";
gate = Promise.withResolvers();
const noLimit = evaluate(30);
await flush();
clock.tick(700000);
await flush();
assert.deepEqual(sent.at(-1), { id: 30, progress: { tabId: 2, running: true } });
value = null;
gate.resolve();
await noLimit;
assert.equal(sent.at(-1).body, "null");
assert.ok(!commands.includes("Runtime.enable"));
gate = Promise.withResolvers();
const bounded = evaluate(31, 200);
await flush();
clock.tick(200);
await bounded;
assert.equal(sent.at(-1).status, 504);
gate.resolve();
block = undefined;

// Cancelling or timing out one foreground eval must not interrupt a
// simultaneous eval on the same tab, and late results must be ignored.
const evalGates = new Map();
const prevSendCommand = chrome.debugger.sendCommand;
chrome.debugger.sendCommand = async (target, method, params) => {
  if (method === "Runtime.evaluate" && evalGates.has(params.expression))
    return { result: { value: await evalGates.get(params.expression).promise } };
  return prevSendCommand(target, method, params);
};
for (const expire of [false, true]) {
  const firstGate = Promise.withResolvers();
  const secondGate = Promise.withResolvers();
  evalGates.set("first", firstGate);
  evalGates.set("second", secondGate);
  const firstId = expire ? 47 : 45;
  const secondId = expire ? 48 : 46;
  const before = sent.length;
  const first = request(firstId, "eval", { expression: "first" }, 150);
  const second = request(secondId, "eval", { expression: "second" }, 1000);
  await flush();
  if (expire) clock.tick(150);
  else await receive({ id: firstId, cancel: true });
  await first;
  firstGate.resolve("late");
  secondGate.resolve("ok");
  await second;
  await flush();
  const replies = sent.slice(before);
  if (expire) {
    assert.deepEqual(replies.map(m => [m.id, m.status]), [[firstId, 504], [secondId, 200]]);
  } else {
    assert.deepEqual(replies.map(m => [m.id, m.status]), [[secondId, 200]]);
  }
  assert.equal(replies.at(-1).body, '"ok"');
  evalGates.clear();
}
chrome.debugger.sendCommand = prevSendCommand;

for (value of [null, false, 0, "", [], { ok: false }]) {
  await request(32, "eval", { expression: "work()" });
  assert.equal(sent.at(-1).body, JSON.stringify(value));
  await evaluate(33);
  assert.equal(sent.at(-1).body, JSON.stringify(value));
}
value = "é".repeat(2 << 20);
await evaluate(34);
assert.equal(sent.at(-1).status, 413);
assert.equal(JSON.parse(sent.at(-1).body).status, 413);

// A disappearing document must settle even a stuck Runtime.evaluate.
function listeners() {
  const callbacks = new Set();
  return {
    addListener: fn => callbacks.add(fn),
    removeListener: fn => callbacks.delete(fn),
    fire: (...args) => callbacks.forEach(fn => fn(...args)),
    callbacks,
  };
}
chrome.debugger.onEvent = listeners();
chrome.tabs.onRemoved = listeners();
chrome.tabs.onReplaced = listeners();
block = "Runtime.evaluate";
for (const interrupt of [
  () => chrome.tabs.onRemoved.fire(2),
  () => chrome.tabs.onReplaced.fire(3, 2),
  () => chrome.debugger.onEvent.fire({ tabId: 2 }, "Page.frameNavigated", { frame: {} }),
]) {
  gate = Promise.withResolvers();
  const interrupted = evaluate(seq++);
  await flush();
  chrome.debugger.onEvent.fire({ tabId: 2 }, "Page.frameNavigated", { frame: { parentId: "root" } });
  await flush();
  assert.ok(sent.at(-1).progress.running);
  interrupt();
  await interrupted;
  assert.equal(sent.at(-1).status, 409);
  assert.equal(chrome.debugger.onEvent.callbacks.size, 0);
  gate.resolve();
}
block = undefined;

// Join the packaged perform() to the service worker with paired ports.
globalThis.location = { href: "about:blank" };
const pageMessages = [];
chrome.runtime.connect = ({ name }) => {
  let toPage, toWorker, disconnect;
  queueMicrotask(() => connect({
    name, onMessage: { addListener: fn => { toWorker = fn; } }, onDisconnect: event,
    postMessage: n => toPage(n), disconnect: () => queueMicrotask(disconnect),
  }));
  return {
    onMessage: { addListener: fn => { toPage = fn; } },
    onDisconnect: { addListener: fn => { disconnect = fn; } },
    postMessage: message => {
      pageMessages.push(message);
      queueMicrotask(() => toWorker(message));
    },
  };
};
let consumed = false;
globalThis.zatyPlugins.demo = own => {
  own.actions.stream = async function* () { consumed = true; yield 1; };
  own.actions.single = () => null;
  own.actions.result = () => value;
};
const args = name => ({ plugin: "demo", name, action: {}, args: {}, tab: "2", logs: false });
await job(35, "run", args("stream"));
assert.equal(consumed, false);
assert.deepEqual(sent.filter(m => m.id === 35 && m.progress).map(m => m.progress.running), [false]);
assert.equal(sent.at(-1).status, 422);
assert.match(JSON.parse(sent.at(-1).body).error, /POST \/plugins\/demo\/stream/);
await job(36, "run", args("single"));
assert.deepEqual(sent.slice(-3, -1), [false, true].map(running => ({ id: 36, progress: { tabId: 2, running } })));
assert.equal(sent.at(-1).body, "null");
await request(37, "run", args("single"));
assert.equal(sent.at(-1).body, "null");
gate = Promise.withResolvers();
value = gate.promise;
const waiting = job(42, "run", args("result"));
await flush();
assert.deepEqual(sent.at(-1), { id: 42, progress: { tabId: 2, running: true } });
gate.resolve(false);
await waiting;
assert.equal(sent.at(-1).body, "false");

for (value of [Symbol("unsupported"), () => {}]) {
  await job(43, "run", args("result"));
  assert.equal(sent.at(-1).status, 422);
  assert.match(JSON.parse(sent.at(-1).body).error, /JSON value/);
}
// The quotes add two bytes. Check rejection on the page side of the port.
value = "é".repeat(2 << 20);
await job(44, "run", args("result"));
assert.equal(pageMessages.at(-1).status, 413);
assert.equal(sent.at(-1).status, 413);
clock.reset();
console.log("ok    extension capture, jobs, cancellation and deadlines");
