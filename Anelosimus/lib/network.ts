/** Records what a page sends and receives, without touching its fetch or XHR. */
import { cdp } from "./debugger";
import { HttpError } from "./errors";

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
type Request = { url: string; method: string; type: string; status: number; mime: string };
type Capture = {
  match: string;
  types: Set<string>;
  lastId: number;
  // Separate, so that a busy socket can't push out responses.
  responses: Entry[];
  messages: Entry[];
  open: Map<string, Request>;
  methods: Map<string, string>;
  sockets: Map<string, string>;
};

const RESPONSE_LIMIT = 200;
const MESSAGE_LIMIT = 1000;
const captures = new Map<number, Capture>();

function record(list: Entry[], limit: number, capture: Capture, entry: Omit<Entry, "id">) {
  list.push({ id: ++capture.lastId, ...entry });
  if (list.length > limit) list.shift();
}

function recordMessage(capture: Capture, message: Omit<Entry, "id">) {
  const { type, url } = message;
  if (!capture.types.has(type)) return;
  if (url === undefined ? capture.match : !url.includes(capture.match)) return;
  record(capture.messages, MESSAGE_LIMIT, capture, message);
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
  if (tabId !== undefined) captures.delete(tabId);
});

chrome.debugger.onEvent.addListener(async ({ tabId }, event, data) => {
  const capture = tabId === undefined ? undefined : captures.get(tabId);
  if (!capture) return;
  const params = data as any;
  const id: string = params?.requestId;
  switch (event) {
    case "Network.requestWillBeSent":
      return void capture.methods.set(id, params.request.method);
    case "Network.responseReceived": {
      const method = capture.methods.get(id);
      capture.methods.delete(id);
      const { url, status, mimeType: mime } = params.response;
      const type = kindOf(params.type);
      if (method && capture.types.has(type) && url.includes(capture.match))
        capture.open.set(id, { url, method, status, type, mime });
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
      const reply = await cdp(tabId!, "Network.getResponseBody", { requestId: id }).catch(
        () => undefined, // redirects and preflights have no body
      );
      return record(capture.responses, RESPONSE_LIMIT, capture, {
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
});

/** Starts afresh, recording only the given types from URLs that contain `match`. */
export async function startCapture(
  tabId: number,
  { match = "", types = DEFAULT }: { match?: unknown; types?: unknown },
) {
  if (typeof match !== "string") throw new HttpError(400, "match must be a string");
  if (!Array.isArray(types) || !types.length)
    throw new HttpError(400, "types must be a list with at least one type");
  const unknown = types.find((type) => type !== "all" && !ALL.includes(type));
  if (unknown !== undefined)
    throw new HttpError(400, `unknown type ${unknown}; use ${ALL.join(", ")} or all`);
  await cdp(tabId, "Network.enable");
  captures.set(tabId, {
    match,
    types: new Set(types.includes("all") ? ALL : types),
    lastId: 0,
    responses: [],
    messages: [],
    open: new Map(),
    methods: new Map(),
    sockets: new Map(),
  });
}

function getCapture(tabId: number): Capture {
  const capture = captures.get(tabId);
  if (!capture) throw new HttpError(409, "nothing is being recorded in this tab; start that first");
  return capture;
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
  const { responses, messages, lastId } = getCapture(tabId);
  const entries = [...responses, ...messages]
    .filter(({ id }) => id > after)
    .sort((a, b) => a.id - b.id);
  return { entries: entries.map(summarize), missing: Math.max(0, lastId - after) - entries.length };
}

export function getEntry(tabId: number, id: number): Entry {
  const { responses, messages, lastId } = getCapture(tabId);
  const entry = [...responses, ...messages].find((entry) => entry.id === id);
  if (!entry)
    throw new HttpError(404, id <= lastId ? `${id} had to make room for newer ones` : `there's no ${id}`);
  return entry;
}

export async function stopCapture(tabId: number) {
  if (captures.delete(tabId)) await cdp(tabId, "Network.disable");
}
