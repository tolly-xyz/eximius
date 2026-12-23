/** Records the responses a page receives, without touching its fetch or XHR. */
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
type Capture = {
  match: string;
  entries: Entry[];
  open: Map<string, Entry>;
  methods: Map<string, string>;
};

const LIMIT = 200;
const captures = new Map<number, Capture>();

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
    capture.entries.push(entry);
    if (capture.entries.length > LIMIT) capture.entries.shift();
  }
});

export async function startCapture(tabId: number, match: unknown = "") {
  if (typeof match !== "string") throw new HttpError(400, "match must be a string");
  await cdp(tabId, "Network.enable");
  captures.set(tabId, { match, entries: [], open: new Map(), methods: new Map() });
}

/** Returns what has been captured since the last call. */
export function drainCapture(tabId: number): Entry[] {
  const capture = captures.get(tabId);
  if (!capture) throw new HttpError(409, "not capturing; POST to this URL first");
  return capture.entries.splice(0);
}

export async function stopCapture(tabId: number) {
  if (captures.delete(tabId)) await cdp(tabId, "Network.disable");
}
