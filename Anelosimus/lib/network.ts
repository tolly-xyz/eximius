/** Records what a page sends and receives, without touching its fetch or XHR. */
import { cdp } from "./debugger";
import { HttpError, unlessAborted } from "./errors";

/** Kinds of traffic, by the names that Chromium gives them. */
const KINDS: Record<string, string> = {
  Document: "document",
  Stylesheet: "stylesheet",
  Image: "image",
  Media: "media",
  Font: "font",
  Script: "script",
  XHR: "fetch",
  Fetch: "fetch",
  EventSource: "eventsource",
};
const kindOf = (type: string) => KINDS[type] ?? "other";
const ALL = [...new Set([...Object.values(KINDS), "websocket", "other"])];
const DEFAULT = ["fetch", "websocket", "eventsource"];

type Entry = {
  id: number;
  type: string;
  /** missing if the connection was open before we started */
  url?: string;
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
};
type NewEntry = Omit<Entry, "id">;
/** What whoever reads along gets, one line of JSON each. */
export type Line = { value: unknown } | { log: string };
type Request = { type: string; url: string; method: string; status: number; mime: string };

/** What to record: some types, from URLs that contain `match`. */
export type Filter = { match?: unknown; types?: unknown };

function parse({ match = "", types = DEFAULT }: Filter) {
  if (typeof match !== "string") throw new HttpError(400, "match must be a string");
  if (!Array.isArray(types) || !types.length)
    throw new HttpError(400, "types must be a list with at least one type");
  const unknown = types.find((type) => type !== "all" && !ALL.includes(type));
  if (unknown !== undefined)
    throw new HttpError(400, `unknown type ${unknown}; use ${ALL.join(", ")} or all`);
  return { match, types: new Set<string>(types.includes("all") ? ALL : types) };
}

/** Someone who wants part of a tab's traffic, and what hasn't completely arrived. */
class Capture {
  readonly open = new Map<string, Request>();
  readonly methods = new Map<string, string>();
  readonly sockets = new Map<string, string>();

  constructor(
    private readonly filter: ReturnType<typeof parse>,
    readonly add: (entry: NewEntry) => void,
    /** what to do if the tab closes, or we let go of it */
    readonly end: () => void,
    /** what to do about messages that `match` can't judge, as their URL isn't known */
    readonly skip = () => {},
  ) {}

  wants(type: string, url: string | undefined): boolean {
    const { match, types } = this.filter;
    if (!types.has(type)) return false;
    if (url === undefined && match) this.skip();
    return (url ?? "").includes(match);
  }
}

const captures = new Map<number, Set<Capture>>();

async function start(tabId: number, capture: Capture) {
  const all = captures.get(tabId) ?? new Set();
  captures.set(tabId, all.add(capture));
  try {
    await cdp(tabId, "Network.enable");
  } catch (error) {
    all.delete(capture);
    throw error;
  }
}

async function stop(tabId: number, capture: Capture) {
  const all = captures.get(tabId);
  if (!all?.delete(capture) || all.size) return;
  captures.delete(tabId);
  await cdp(tabId, "Network.disable");
}

function recordMessage(capture: Capture, message: NewEntry) {
  if (capture.wants(message.type, message.url)) capture.add(message);
}

function recordFrame(capture: Capture, id: string, direction: Entry["direction"], frame: any) {
  recordMessage(capture, {
    type: "websocket",
    url: capture.sockets.get(id),
    direction,
    body: frame.payloadData,
    base64: frame.opcode === 1 ? undefined : true,
  });
}

chrome.debugger.onDetach.addListener(({ tabId }) => {
  const ended = captures.get(tabId!) ?? [];
  captures.delete(tabId!);
  for (const capture of ended) capture.end();
});

chrome.debugger.onEvent.addListener(({ tabId }, event, params) => {
  for (const capture of captures.get(tabId!) ?? []) receive(tabId!, capture, event, params);
});

async function receive(tabId: number, capture: Capture, event: string, params: any) {
  const id: string = params?.requestId;
  switch (event) {
    case "Network.requestWillBeSent":
      return void capture.methods.set(id, params.request.method);
    case "Network.responseReceived": {
      const method = capture.methods.get(id);
      capture.methods.delete(id);
      const { url, status, mimeType: mime } = params.response;
      const type = kindOf(params.type);
      // The URLs of event streams have to be known even if they don't match.
      if (method && (type === "eventsource" || capture.wants(type, url)))
        capture.open.set(id, { type, url, method, status, mime });
      return;
    }
    case "Network.loadingFailed":
      capture.methods.delete(id);
      capture.open.delete(id);
      return;
    case "Network.loadingFinished": {
      const request = capture.open.get(id);
      capture.open.delete(id);
      // An event stream's messages have already been recorded.
      if (!request || request.type === "eventsource") return;
      const reply = await cdp(tabId, "Network.getResponseBody", { requestId: id }).catch(
        () => undefined, // redirects and preflights have no body
      );
      return capture.add({
        ...request,
        body: reply?.body,
        base64: reply?.base64Encoded || undefined,
      });
    }
    case "Network.webSocketCreated":
      return void capture.sockets.set(id, params.url);
    case "Network.webSocketClosed":
      return void capture.sockets.delete(id);
    case "Network.webSocketFrameReceived":
      return recordFrame(capture, id, "received", params.response);
    case "Network.webSocketFrameSent":
      return recordFrame(capture, id, "sent", params.response);
    case "Network.eventSourceMessageReceived":
      return recordMessage(capture, {
        type: "eventsource",
        url: capture.open.get(id)?.url,
        direction: "received",
        event: params.eventName,
        body: params.data,
      });
  }
}

/** What `network start` records, for `network show` to look through. */
type Kept = { capture: Capture; lastId: number; responses: Entry[]; messages: Entry[] };
const RESPONSE_LIMIT = 200;
const MESSAGE_LIMIT = 1000;
const kept = new Map<number, Kept>();

/** Starts afresh, recording only what the filter lets through. */
export async function startCapture(tabId: number, filter: Filter) {
  const before = kept.get(tabId);
  const capture = new Capture(
    parse(filter),
    (entry) => {
      // Separate, so that a busy socket can't push out responses.
      const [list, limit] = entry.direction
        ? [now.messages, MESSAGE_LIMIT]
        : [now.responses, RESPONSE_LIMIT];
      list.push({ id: ++now.lastId, ...entry });
      if (list.length > limit) list.shift();
    },
    () => kept.delete(tabId),
  );
  const now: Kept = { capture, lastId: 0, responses: [], messages: [] };
  await start(tabId, capture);
  kept.set(tabId, now);
  if (before) await stop(tabId, before.capture);
}

function getKept(tabId: number): Kept {
  const recording = kept.get(tabId);
  if (!recording) throw new HttpError(409, "nothing is being recorded in this tab; start that first");
  return recording;
}

const shorten = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length)}…` : text;

function summarize({ body, base64, url, ...entry }: Entry) {
  const size = !body
    ? 0
    : base64
      ? (body.length / 4) * 3 - (body.match(/=*$/)![0].length)
      : new TextEncoder().encode(body).length;
  return {
    ...entry,
    url: url && shorten(url, 200),
    size,
    ...(base64
      ? { binary: true }
      : { preview: shorten((body ?? "").slice(0, 1000).replace(/\s+/g, " ").trim(), 100) }),
  };
}

/**
 * Lists what was recorded, without whole bodies. `missing` is how many entries
 * after `after` had to make room for newer ones.
 */
export function listCapture(tabId: number, after: number) {
  const { responses, messages, lastId } = getKept(tabId);
  const entries = [...responses, ...messages]
    .filter(({ id }) => id > after)
    .sort((a, b) => a.id - b.id);
  return { entries: entries.map(summarize), missing: Math.max(0, lastId - after) - entries.length };
}

export function getEntry(tabId: number, id: number): Entry {
  const { responses, messages, lastId } = getKept(tabId);
  const entry = [...responses, ...messages].find((entry) => entry.id === id);
  if (!entry)
    throw new HttpError(404, id <= lastId ? `${id} had to make room for newer ones` : `there's no ${id}`);
  return entry;
}

export async function stopCapture(tabId: number) {
  const recording = kept.get(tabId);
  kept.delete(tabId);
  if (recording) await stop(tabId, recording.capture);
}

/** How many characters to keep for someone who's slow to read. */
const BACKLOG = 50_000_000;
/** About how many they get at a time. */
const HELPING = 1_000_000;

/**
 * Records a tab until the signal aborts, for someone who reads along. What it
 * returns gives them everything after the first `after` lines, once there's
 * something, and says how many lines they have then.
 */
export async function record(tabId: number, filter: Filter, signal: AbortSignal) {
  const lines: Line[] = [];
  let dropped = 0;
  let size = 0;
  let over = false;
  let news = Promise.withResolvers<void>();
  const announce = () => {
    news.resolve();
    news = Promise.withResolvers();
  };
  const lengthOf = (line: Line) => // with something for the rest of it
    500 + (("value" in line && (line.value as NewEntry).body?.length) || 0);
  const add = (line: Line) => {
    lines.push(line);
    size += lengthOf(line);
    while (size > BACKLOG && lines.length > 1) {
      size -= lengthOf(lines.shift()!);
      dropped++;
    }
    announce();
  };

  let skipped = false;
  const capture = new Capture(
    parse(filter),
    (value) => add({ value }),
    () => ((over = true), announce()),
    () => {
      if (!skipped) add({ log: "leaving out messages from a connection that was already open, as its URL isn't known; reload the page to get them" });
      skipped = true;
    },
  );
  signal.throwIfAborted();
  signal.addEventListener("abort", () => stop(tabId, capture).catch(() => {}));
  await start(tabId, capture);

  return async function read(after: number): Promise<{ lines: Line[]; last: number }> {
    while (after === dropped + lines.length) {
      if (over) throw new HttpError(409, "the recording ended, because the tab closed or was let go");
      await unlessAborted(signal, news.promise);
    }
    const some: Line[] = [];
    if (after < dropped) {
      some.push({ log: `${dropped - after} had to make room for newer ones` });
      after = dropped;
    }
    for (let length = 0; length < HELPING && after < dropped + lines.length; after++) {
      const line = lines[after - dropped];
      some.push(line);
      length += lengthOf(line);
    }
    return { lines: some, last: after };
  };
}
export type Read = Awaited<ReturnType<typeof record>>;

/** Gives everything as it's recorded, in batches. */
export async function follow(tabId: number, filter: Filter, signal: AbortSignal) {
  const read = await record(tabId, filter, signal);
  return (async function* () {
    for (let after = 0; ; ) {
      const { lines, last } = await read(after);
      yield lines;
      after = last;
    }
  })();
}
