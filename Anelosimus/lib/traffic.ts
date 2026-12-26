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
export const ALL_TYPES = [...new Set([...Object.values(KINDS), "eventsource", "other"])];

export type Entry = {
  type: string;
  url: string;
  // responses
  method?: string;
  status?: number;
  mime?: string;
  // WebSocket messages and server-sent events
  direction?: "received" | "sent";
  event?: string;
  // both
  body?: string;
  base64?: boolean;
  /** why there's no body, or why there won't be more messages */
  missing?: string;
};

/** Someone who wants part of a tab's traffic. */
export type Capture = {
  wants(type: string, url: string): boolean;
  add(entry: Entry): void;
  /** Called if there won't be more. */
  end(why: string): void;
  /** whether someone's waiting for what comes, rather than asking later */
  live: boolean;
};

type Request = Entry & { tabId: number; initiator?: string; charset?: string };
/** A response that we asked zaty for. */
type Claim = {
  request: Request;
  takers: Capture[];
  /** whether it's a connection that keeps sending messages */
  lasting: boolean;
  /** Bodies that are too long for one message arrive in parts. */
  parts: string[];
  lost?: string;
};
type News = {
  of: number;
  began?: number;
  direction?: Entry["direction"];
  event?: string;
  body?: string;
  base64?: boolean;
  more?: boolean;
  missing?: string;
  lost?: string;
  done?: boolean;
};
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
let lastId = 0;
const claims = new Map<number, Claim>();
const syncs = new Map<number, (answer: Synced) => void>();
/** by tab, with the number of the log line after which each began */
const captures = new Map<number, Map<Capture, number>>();

/** Without a path, this browser wasn't opened to record traffic. */
export function connected(port: chrome.runtime.Port, number: number, path: string | undefined) {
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
  for (const [id, claim] of claims) {
    if (claim.lasting) claim.lost = "it was opened before zaty had to restart; reload the page";
    else claims.delete(id);
  }
}

/** Has everything that happened until now delivered, and says where the log is then. */
export async function sync(signal?: AbortSignal): Promise<number> {
  if (!host) throw new HttpError(502, BROKEN);
  push(host);
  const id = ++lastId;
  const { promise, resolve } = Promise.withResolvers<Synced>();
  syncs.set(id, resolve);
  const timer = setTimeout(resolve, SYNC_TIMEOUT, { synced: id, line: 0, problem: BROKEN });
  try {
    host.send({ sync: id });
    const { line, problem } = await (signal ? unlessAborted(signal, promise) : promise);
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
  const all = [...captures.values()].flatMap((some) => [...some.keys()]);
  host?.send({ mode: { recording: all.length > 0, following: all.some(({ live }) => live) } });
}

/** Records from when this is done. */
export async function start(tabId: number, capture: Capture, signal: AbortSignal) {
  if (!allowed) throw new HttpError(409, NOT_OPENED);
  signal.throwIfAborted();
  await attach(tabId); // as pages that aren't in front may be asleep
  signal.throwIfAborted();
  const some = captures.get(tabId) ?? new Map<Capture, number>();
  captures.set(tabId, some.set(capture, Infinity));
  const cancel = () => stop(tabId, capture);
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
    some.set(capture, line);
    for (const [id, claim] of claims) {
      if (!claim.lasting) continue;
      await assign(id, claim);
      check();
    }
    // A saved capture outlives the request that started it.
    if (!capture.live) signal.removeEventListener("abort", cancel);
  } catch (error) {
    signal.removeEventListener("abort", cancel);
    cancel();
    throw error;
  }
}

export function stop(tabId: number, capture: Capture) {
  const some = captures.get(tabId);
  if (!some?.delete(capture)) return;
  if (!some.size) captures.delete(tabId);
  for (const [id, claim] of claims) {
    if (!claim.takers.includes(capture)) continue;
    claim.takers = claim.takers.filter((taker) => taker !== capture);
    if (claim.lasting && !claim.takers.length) host?.send({ want: { id, on: false } });
  }
  tellMode();
}

function endAll(tabId: number, why: string) {
  for (const capture of [...(captures.get(tabId)?.keys() ?? [])]) {
    stop(tabId, capture);
    capture.end(why);
  }
}

chrome.debugger.onDetach.addListener(({ tabId }) => {
  if (tabId !== undefined) endAll(tabId, "the recording ended, because the tab closed or was let go");
});

// Someone who waits for traffic has to know if it can't come.
setInterval(() => {
  const live = [...captures].filter(([, some]) => [...some.keys()].some(({ live }) => live));
  if (live.length) sync().catch((error) => live.forEach(([tabId]) => endAll(tabId, error.message)));
}, CHECK_INTERVAL);

const originOf = (url: string | undefined) => (url && URL.canParse(url) ? new URL(url).origin : undefined);

function isActive(capture: Capture) {
  return [...captures.values()].some((some) => some.has(capture));
}
/** Who wants it. Shared and service workers have no tab, but they do have an origin. */
function takersIn(tabId: number, { type, url }: Request) {
  return [...(captures.get(tabId)?.keys() ?? [])].filter((capture) => capture.wants(type, url));
}
async function takersOf(request: Request): Promise<Capture[]> {
  if (request.tabId >= 0) return takersIn(request.tabId, request);
  const found = [];
  for (const tabId of [...captures.keys()]) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if ([tab?.url, tab?.pendingUrl].some((url) => url && originOf(url) === request.initiator))
      found.push(...takersIn(tabId, request));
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
  } else if (!before.length !== !claim.takers.length)
    host?.send({ want: { id, on: claim.takers.length > 0 } });
}

function report(taker: Capture, { request: { type, url }, lost }: Claim) {
  taker.add({ type, url, missing: `messages of this connection can't be recorded: ${lost}` });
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
  const charset = /;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(content)?.[1];
  const type = mime === "text/event-stream" ? "eventsource" : (KINDS[details.type] ?? "other");
  const request: Request = { type, url, method, status, mime, charset, tabId, initiator };
  const lasting = type === "eventsource" || type === "websocket";
  if (!lasting && !captures.size) return;

  const id = ++lastId;
  const ask = (takers: Capture[]) => {
    claims.set(id, { request, takers, lasting, parts: [] });
    host?.send({
      claim: {
        id,
        url,
        method,
        status,
        // Those without a value aren't valid text, and the log writes them differently.
        headers: headers.flatMap(({ name, value }) => (/^[\x20-\x7e]*$/.test(value ?? "\0") ? [[name, value]] : [])),
        cached: fromCache,
        wanted: takers.length > 0,
        // An identical one from before may be there too, if nobody wanted that.
        after: lasting ? 0 : Math.min(...takers.map(sinceIn).map((line) => (line < Infinity ? line : 0))),
      },
    });
  };
  if (tabId >= 0) {
    const takers = takersIn(tabId, request);
    if (lasting || takers.length) ask(takers);
  } else if (lasting) {
    // Even if nobody wants it now, someone may later.
    ask([]);
    assign(id, claims.get(id)!);
  } else takersOf(request).then((takers) => {
    const active = takers.filter(isActive);
    if (active.length) ask(active);
  });
}

/** What zaty says about traffic. */
export function receive(message: News | Synced) {
  if ("synced" in message) return syncs.get(message.synced)?.(message);
  const claim = claims.get(message.of);
  if (!claim) return;
  const { request, takers } = claim;
  if (message.body !== undefined) claim.parts.push(message.body);
  if (message.more) return;
  const text = message.body === undefined ? undefined : claim.parts.join("");
  claim.parts = [];

  const { type, url, method, status, mime } = request;
  if (message.direction) {
    const { direction, event, base64 } = message;
    for (const taker of takers) taker.add({ type, url, direction, event, body: text, base64 });
  } else if (claim.lasting) {
    claim.lost = message.lost ?? message.missing;
    if (claim.lost) for (const taker of takers) report(taker, claim);
  } else if (text !== undefined || message.missing) {
    const content = text === undefined ? { missing: message.missing } : decode(text, message.base64, request);
    for (const taker of takers) {
      // Whoever only started since doesn't want an answer from before.
      if (message.began === undefined || message.began > sinceIn(taker)) taker.add({ type, url, method, status, mime, ...content });
    }
  }
  if (message.done && !claim.lost) claims.delete(message.of);
}

const sinceIn = (capture: Capture) =>
  [...captures.values()].find((some) => some.has(capture))?.get(capture) ?? Infinity;

const BINARY = /^(image\/(?!svg)|audio\/|video\/|font\/)|octet-stream|protobuf|grpc|wasm|zip|pdf/;

/** Bodies are text if that's what they're meant to be, whatever their bytes look like. */
function decode(body: string, base64: boolean | undefined, { mime = "", charset }: Request) {
  if (!base64 && !BINARY.test(mime)) return { body };
  if (!base64) return { body: toBase64(body), base64: true };
  if (charset || mime.startsWith("text/"))
    try {
      return { body: new TextDecoder(charset ?? "windows-1252").decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0))) };
    } catch {} // an unknown charset
  return { body, base64 };
}

function toBase64(text: string) {
  let bytes = "";
  for (const byte of new TextEncoder().encode(text)) bytes += String.fromCharCode(byte);
  return btoa(bytes);
}
