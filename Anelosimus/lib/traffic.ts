/**
 * Gets what sites send and receive. Turning on the debugger's network events would
 * change the order in which a page's events arrive, which it can notice. So the
 * content comes from the browser's own log, which zaty reads. The log doesn't know
 * about tabs, but webRequest does. So we tell zaty which responses we want, and it
 * finds them there.
 */
import { attach } from "./debugger";
import { HttpError, unlessAborted } from "./errors";

/** Kinds of traffic, by the names that webRequest gives them. */
const KINDS: Record<string, string> = {
  main_frame: "document",
  sub_frame: "document",
  stylesheet: "stylesheet",
  image: "image",
  media: "media",
  font: "font",
  script: "script",
  xmlhttprequest: "fetch",
  websocket: "websocket",
};
// The host holds filters and payloads. Here we only know which tab a
// request belongs to and which captures are attached to that tab.
type Capture = { id: number; tabId: number; live: boolean; after?: number };
type Request = { type: string; url: string; tabId: number; initiator?: string };
type Claim = { request: Request; takers: Capture[]; lost?: string };
type News = { of: number; lost?: string };
type Synced = { synced: number; line: number; problem?: string };

const BROKEN =
  "the browser's own log of its traffic isn't arriving, which zaty needs for this. `zaty open --network --restart` starts the browser again";
const NOT_OPENED =
  "this browser wasn't opened to record traffic; `zaty open --network` does that";
const SYNC_TIMEOUT = 5000;
const CHECK_INTERVAL = 10_000;

type Host = { send(message: object): void; pushUrl: string; pushing?: boolean };
let host: Host | undefined;
let allowed = false;
let failure: string | undefined;
let lastId = 0;
const saved = new Map<number, Capture>();
const claims = new Map<number, Claim>();
const syncs = new Map<number, (answer: Synced) => void>();
const captures = new Map<number, Set<Capture>>();

/** Without a path, this browser wasn't opened to record traffic. */
export function connected(port: chrome.runtime.Port, number: number, path: string | undefined) {
  failure = undefined;
  allowed = path !== undefined;
  if (!allowed) return;
  const event = chrome.webRequest.onResponseStarted;
  if (!event.hasListener(onResponse)) event.addListener(onResponse, { urls: ["<all_urls>"] }, ["responseHeaders"]);
  host = {
    send: (message) => port.postMessage({ traffic: message }),
    pushUrl: `http://127.0.0.1:${number}${path}`,
  };
}

export function disconnected() {
  host = undefined;
  for (const tabId of [...captures.keys()]) endAll(tabId, "the recording ended, because zaty had to restart");
  for (const claim of claims.values())
    claim.lost = "it was opened before zaty had to restart; reload the page";
}

/** Has everything that happened until now delivered, and says where the log is then. */
async function sync(signal?: AbortSignal): Promise<number> {
  if (!host) throw new HttpError(502, BROKEN);
  push(host);
  const id = ++lastId;
  const { promise, resolve } = Promise.withResolvers<Synced>();
  syncs.set(id, resolve);
  const timer = setTimeout(resolve, SYNC_TIMEOUT, { synced: id, line: 0, problem: BROKEN });
  try {
    host.send({ sync: id });
    const { line, problem } = await (signal ? unlessAborted(signal, promise) : promise);
    if (failure) throw new HttpError(503, failure);
    if (problem) throw new HttpError(502, problem);
    return line;
  } finally {
    clearTimeout(timer);
    syncs.delete(id);
  }
}

/**
 * Chromium holds back the last few lines of its log until there are more. So zaty
 * makes some, by sending us bytes that we have no other use for.
 */
async function push(to: Host) {
  if (to.pushing) return;
  to.pushing = true;
  while (host === to) {
    try {
      const reader = (await fetch(to.pushUrl)).body!.getReader();
      while (!(await reader.read()).done);
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function tellMode() {
  const all = [...captures.values()].flatMap((some) => [...some]);
  host?.send({ mode: { recording: all.length > 0, following: all.some(({ live }) => live) } });
}

export function requireNetwork() {
  if (failure) throw new HttpError(503, failure);
  if (!allowed) throw new HttpError(409, NOT_OPENED);
}

/** Records from when this is done. */
export async function start(tabId: number, id: number, live: boolean, signal: AbortSignal) {
  requireNetwork();
  const capture: Capture = { id, tabId, live };
  signal.throwIfAborted();
  await attach(tabId); // as pages that aren't in front may be asleep
  signal.throwIfAborted();
  requireNetwork();
  const some = captures.get(tabId) ?? new Set<Capture>();
  captures.set(tabId, some.add(capture));
  const cancel = () => stop(tabId, capture, signal.reason?.message, signal.reason?.status);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    tellMode();
    const line = await sync(signal);
    // A cancellation or debugger detach can remove us during any await.
    const check = () => {
      signal.throwIfAborted();
      if (!some.has(capture)) throw new HttpError(409, "recording ended during startup");
    };
    check();
    capture.after = line;
    for (const [id, claim] of claims) {
      await assign(id, claim);
      check();
    }
    // A saved capture outlives the request that started it.
    if (!live) {
      signal.removeEventListener("abort", cancel);
      stopSaved(tabId);
      saved.set(tabId, capture);
    }
  } catch (error) {
    signal.removeEventListener("abort", cancel);
    cancel();
    throw error;
  }
}

export async function recording(tabId: number, flush: boolean, signal: AbortSignal) {
  if (failure) throw new HttpError(503, failure);
  const capture = saved.get(tabId);
  if (!capture) throw new HttpError(409, "nothing is being recorded in this tab; start that first");
  if (flush) await sync(signal);
  if (capture !== saved.get(tabId)) throw new HttpError(409, "recording ended during read");
  return capture.id;
}

// A cancel can arrive after start/open has replied and the call is gone.
// Only undo the recording created by that call, never a later replacement.
export function cancelSaved(id: number) {
  for (const capture of saved.values()) {
    if (capture.id === id) return stop(capture.tabId, capture);
  }
}

export function stopSaved(tabId: number) {
  const capture = saved.get(tabId);
  if (capture) stop(tabId, capture);
}

function stop(tabId: number, capture: Capture, reason?: string, signalStatus = 409) {
  const some = captures.get(tabId);
  if (!some?.delete(capture)) return;
  if (!some.size) captures.delete(tabId);
  if (saved.get(tabId) === capture) saved.delete(tabId);
  host?.send({ end: { id: capture.id, reason, status: signalStatus } });
  for (const [id, claim] of claims) {
    if (!claim.takers.includes(capture)) continue;
    claim.takers = claim.takers.filter((taker) => taker !== capture);
    host?.send({ want: { id, targets: targets(claim.takers) } });
  }
  tellMode();
}

function endAll(tabId: number, why: string) {
  for (const capture of [...(captures.get(tabId)?.keys() ?? [])]) {
    stop(tabId, capture, why);
  }
}

chrome.debugger.onDetach.addListener(({ tabId }) => {
  if (tabId !== undefined) endAll(tabId, "the recording ended, because the tab closed or was let go");
});

// Someone who waits for traffic has to know if it can't come.
setInterval(() => {
  const live = [...captures].filter(([, some]) => [...some].some(({ live }) => live));
  if (live.length) sync().catch((error) => live.forEach(([tabId]) => endAll(tabId, error.message)));
}, CHECK_INTERVAL);

const originOf = (url: string | undefined) => (url && URL.canParse(url) ? new URL(url).origin : undefined);

function isActive(capture: Capture) {
  return captures.get(capture.tabId)?.has(capture) && capture.after !== undefined;
}

function takersIn(tabId: number) {
  return [...(captures.get(tabId) ?? [])].filter(isActive);
}

// Include the start marker for each observer. Two callers can have
// different cutoffs even when they requested the same URL on the same tab.
const targets = (some: Capture[]) => Object.fromEntries(some.map(t => [t.id, t.after]));

/** Shared and service workers have no tab, but they do have an origin. */
async function takersOf(request: Request): Promise<Capture[]> {
  if (request.tabId >= 0) return takersIn(request.tabId);
  const found = [];
  for (const tabId of [...captures.keys()]) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if ([tab?.url, tab?.pendingUrl].some((url) => url && originOf(url) === request.initiator))
      found.push(...takersIn(tabId));
  }
  return found;
}

/** Gives the messages of an open connection to whoever wants them now. */
async function assign(id: number, claim: Claim) {
  const takers = await takersOf(claim.request);
  if (claims.get(id) !== claim) return;
  const before = claim.takers;
  claim.takers = takers.filter(isActive);
  if (claim.lost) {
    for (const taker of claim.takers) if (!before.includes(taker)) report(taker, claim);
  } else host?.send({ want: { id, targets: targets(claim.takers) } });
}

function report(taker: Capture, { request: { type, url }, lost }: Claim) {
  host?.send({ lost: { target: taker.id, type, url, reason: lost } });
}

function onResponse(details: chrome.webRequest.WebResponseCacheDetails) {
  const { tabId, initiator, method, statusCode: status, url, fromCache } = details;
  if (!host || url === host.pushUrl) return;
  if (details.type === "main_frame")
    // They were the previous page's.
    for (const [id, claim] of claims) if (claim.lost && claim.request.tabId === tabId) claims.delete(id);

  const headers = details.responseHeaders ?? [];
  const content = headers.find(({ name }) => name.toLowerCase() === "content-type")?.value ?? "";
  const mime = content.split(";")[0].trim().toLowerCase();
  const type = mime === "text/event-stream" ? "eventsource" : (KINDS[details.type] ?? "other");
  const request: Request = { type, url, tabId, initiator };
  const lasting = type === "eventsource" || type === "websocket";
  if (!lasting && !captures.size) return;

  const id = ++lastId;
  const ask = (takers: Capture[]) => {
    takers = takers.filter(isActive);
    if (lasting) claims.set(id, { request, takers });
    host?.send({
      claim: {
        id,
        url,
        method,
        status,
        // Those without a value aren't valid text, and the log writes them differently.
        headers: headers.flatMap(({ name, value }) => (/^[\x20-\x7e]*$/.test(value ?? "\0") ? [[name, value]] : [])),
        cached: fromCache,
        type,
        mime,
        targets: targets(takers),
      },
    });
  };
  if (tabId >= 0) {
    const takers = takersIn(tabId);
    // Claim identical responses in other tabs too, so they cannot satisfy a later match.
    ask(takers);
  } else if (lasting) {
    // Even if nobody wants it now, someone may later.
    ask([]);
    assign(id, claims.get(id)!);
  } else takersOf(request).then(ask);
}

/** What zaty says about traffic. */
export function receive(message: News | Synced | { failed: string }) {
  if ("failed" in message) {
    failure = message.failed;
    host = undefined;
    for (const [synced, resolve] of syncs) resolve({ synced, line: 0, problem: failure });
    for (const tabId of [...captures.keys()]) endAll(tabId, failure);
    claims.clear();
    return;
  }
  if ("synced" in message) return syncs.get(message.synced)?.(message);
  const claim = claims.get(message.of);
  if (!claim) return;
  if (message.lost) claim.lost = message.lost;
  else claims.delete(message.of);
}
