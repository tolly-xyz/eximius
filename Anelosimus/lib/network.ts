/** Records the responses and messages a page receives, without touching its fetch or XHR. */
import { cdp } from "./debugger";
import { HttpError } from "./errors";

type Entry = {
  url: string;
  method: string;
  status: number;
  type: string;
  body?: string;
  base64?: boolean;
};
/** One WebSocket message or server-sent event. */
type Message = {
  /** missing if the socket was open before we started */
  url?: string;
  type: "websocket" | "eventsource";
  direction: "received" | "sent";
  /** a server-sent event's name */
  event?: string;
  body: string;
  base64?: boolean;
};
type Capture = {
  match: string;
  entries: (Entry | Message)[];
  open: Map<string, Entry>;
  methods: Map<string, string>;
  sockets: Map<string, string>;
  dropped: number;
};

const RESPONSE_LIMIT = 200;
const MESSAGE_LIMIT = 1000;
const captures = new Map<number, Capture>();

const isMessage = (entry: Entry | Message): entry is Message => "direction" in entry;

/** Adds an entry. Busy sockets only push out other messages, never responses. */
function record(capture: Capture, entry: Entry | Message) {
  const { entries } = capture;
  entries.push(entry);
  const same = entries.filter((other) => isMessage(other) === isMessage(entry)).length;
  if (same <= (isMessage(entry) ? MESSAGE_LIMIT : RESPONSE_LIMIT)) return;
  entries.splice(entries.findIndex((other) => isMessage(other) === isMessage(entry)), 1);
  capture.dropped++;
}

function recordFrame(capture: Capture, id: string, direction: Message["direction"], frame: any) {
  const url = capture.sockets.get(id);
  if (url === undefined ? capture.match : !url.includes(capture.match)) return;
  const message: Message = { url, type: "websocket", direction, body: frame.payloadData };
  if (frame.opcode !== 1) message.base64 = true;
  record(capture, message);
}

chrome.debugger.onDetach.addListener(({ tabId }) => {
  if (tabId !== undefined) captures.delete(tabId);
});

chrome.debugger.onEvent.addListener(async ({ tabId }, event, data) => {
  const capture = tabId === undefined ? undefined : captures.get(tabId);
  if (!capture) return;
  const params = data as any;
  const id: string = params?.requestId;
  if (event === "Network.requestWillBeSent") {
    if (params.request.url.includes(capture.match)) capture.methods.set(id, params.request.method);
  } else if (event === "Network.responseReceived") {
    const method = capture.methods.get(id);
    if (!method) return;
    capture.methods.delete(id);
    const { url, status, mimeType } = params.response;
    capture.open.set(id, { url, method, status, type: mimeType });
  } else if (event === "Network.loadingFailed") {
    capture.methods.delete(id);
    capture.open.delete(id);
  } else if (event === "Network.loadingFinished") {
    const entry = capture.open.get(id);
    if (!entry) return;
    capture.open.delete(id);
    try {
      const body = await cdp(tabId!, "Network.getResponseBody", { requestId: id });
      entry.body = body.body;
      if (body.base64Encoded) entry.base64 = true;
    } catch {
      // redirects and preflights have no body
    }
    record(capture, entry);
  } else if (event === "Network.webSocketCreated") {
    capture.sockets.set(id, params.url);
  } else if (event === "Network.webSocketFrameReceived") {
    recordFrame(capture, id, "received", params.response);
  } else if (event === "Network.webSocketFrameSent") {
    recordFrame(capture, id, "sent", params.response);
  } else if (event === "Network.webSocketClosed") {
    capture.sockets.delete(id);
  } else if (event === "Network.eventSourceMessageReceived") {
    const url = capture.open.get(id)?.url;
    if (url === undefined && capture.match) return;
    record(capture, {
      url,
      type: "eventsource",
      direction: "received",
      event: params.eventName,
      body: params.data,
    });
  }
});

export async function startCapture(tabId: number, match: unknown = "") {
  if (typeof match !== "string") throw new HttpError(400, "match must be a string");
  await cdp(tabId, "Network.enable");
  captures.set(tabId, {
    match,
    entries: [],
    open: new Map(),
    methods: new Map(),
    sockets: new Map(),
    dropped: 0,
  });
}

/**
 * Returns what has been captured since the last call. If there was too much to
 * keep, the first item says how much is missing.
 */
export function drainCapture(tabId: number): (Entry | Message | { dropped: number })[] {
  const capture = captures.get(tabId);
  if (!capture) throw new HttpError(409, "not capturing; POST to this URL first");
  const { dropped } = capture;
  capture.dropped = 0;
  return [...(dropped ? [{ dropped }] : []), ...capture.entries.splice(0)];
}

export async function stopCapture(tabId: number) {
  if (captures.delete(tabId)) await cdp(tabId, "Network.disable");
}
