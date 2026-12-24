import { cdp, detach, openDialog, unlessDialog } from "./debugger";
import { ANSWERED, HttpError, unlessAborted } from "./errors";
import { follow, getEntry, listCapture, startCapture, stopCapture, type Line } from "./network";
import { callPage } from "./page";
import { runPlugin } from "./plugins";
import { takeTurn } from "./runs";
import { checkAllowed } from "./settings";
import {
  act,
  actions,
  closeTab,
  currentTab,
  describe,
  getTab,
  navigate,
  openTab,
  setCurrentTab,
  upload,
} from "./tabs";

export type Request = {
  id: number;
  method: string;
  target: string;
  body: string;
  timeout: number;
};
type Message =
  | (Request & { next?: undefined; cancel?: undefined })
  /** What comes after a reply that had `more`? */
  | { id: number; next: true; cancel?: undefined }
  /** Nobody is waiting for the reply, or the rest of it, any more. */
  | { id: number; cancel: true };
type Reply = {
  status: number;
  type: string;
  body: string;
  base64?: boolean;
  more?: boolean;
};

/** About how much of a long reply goes to the host at once; it takes 64 MiB at most. */
const PART = 1 << 20;

/** For replies that aren't JSON. */
class Raw {
  constructor(
    readonly type: string,
    readonly body: string,
    readonly base64 = false,
  ) {}
}

type Context = {
  query: URLSearchParams;
  body: any;
  timeout: number;
  /** aborts when the request is over, whether or not it was answered */
  signal: AbortSignal;
  /** lifts the time limit, unless the client has set one */
  live: () => void;
};

async function evaluate(tabId: number, { expression, world = "isolated" }: any) {
  if (typeof expression !== "string") throw new HttpError(400, "expression must be a string");
  if (world !== "isolated" && world !== "main")
    throw new HttpError(400, "world must be isolated or main");
  let contextId: number | undefined;
  if (world === "isolated") {
    const { frameTree } = await cdp(tabId, "Page.getFrameTree");
    const created = await cdp(tabId, "Page.createIsolatedWorld", { frameId: frameTree.frame.id });
    contextId = created.executionContextId;
  }
  const { result, exceptionDetails } = await cdp(tabId, "Runtime.evaluate", {
    expression,
    contextId,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails)
    throw new HttpError(
      422,
      exceptionDetails.exception?.description ?? exceptionDetails.text,
    );
  return result.value ?? null;
}

async function screenshot(tabId: number, query: URLSearchParams) {
  const format = query.get("format") ?? "png";
  if (format !== "png" && format !== "jpeg")
    throw new HttpError(400, "format must be png or jpeg");
  const { data } = await cdp(tabId, "Page.captureScreenshot", { format });
  return new Raw(`image/${format}`, data, true);
}

async function answerDialog(tabId: number, { accept, text }: any) {
  if (!openDialog(tabId)) throw new HttpError(409, "the page isn't showing a dialog");
  if (typeof accept !== "boolean") throw new HttpError(400, "accept must be true or false");
  await cdp(tabId, "Page.handleJavaScriptDialog", { accept, promptText: text });
}

/** Routes that work whatever the tab is showing. */
async function tabRoute(method: string, tabId: number, name: string, context: Context) {
  const { body } = context;
  const tab = await getTab(tabId);
  switch (`${method} ${name}`) {
    case "GET ":
      return describe(tab);
    case "DELETE ":
      return closeTab(tabId);
    case "POST use":
      await setCurrentTab(tabId);
      return describe(tab);
    case "POST detach":
      return void (await detach(tabId));
    case "POST navigate":
      return describe(await unlessDialog(tabId, () => navigate(tabId, body)));
  }
  await checkAllowed(tab.url);
  switch (`${method} ${name}`) {
    case "GET dialog":
      return { dialog: openDialog(tabId) ?? null };
    case "POST dialog":
      // Answering one dialog can bring up the next.
      return act(tabId, () => answerDialog(tabId, body));
  }
  return unlessDialog(tabId, () => pageRoute(method, tabId, name, context));
}

/** Routes that need the page to respond. */
async function pageRoute(method: string, tabId: number, name: string, context: Context) {
  const { query, body, timeout } = context;
  const target = query.get("target") ?? undefined;
  const plain = (text: string) => new Raw("text/plain; charset=utf-8", text);
  switch (`${method} ${name}`) {
    case "GET snapshot":
      return plain(
        await callPage(tabId, ["snapshot"], { target, find: query.get("find") ?? undefined }),
      );
    case "GET text":
      return plain(await callPage(tabId, ["text"], { target }));
    case "GET screenshot":
      return screenshot(tabId, query);
    case "POST click":
    case "POST hover":
    case "POST type":
    case "POST press":
    case "POST select":
    case "POST scroll":
      return act(tabId, async () => {
        const done = await takeTurn(tabId);
        try {
          if (!context.signal.aborted) await actions[name](tabId, body);
        } finally {
          done();
        }
      });
    case "POST upload":
      return act(tabId, () => upload(tabId, body));
    case "POST wait":
      return act(tabId, () => callPage(tabId, ["wait"], { ...body, timeout: timeout - 500 }));
    case "POST eval":
      return evaluate(tabId, body);
    case "POST network":
      return startCapture(tabId, body);
    case "GET network": {
      if (query.has("follow")) {
        context.live();
        const filter = { match: query.get("match") ?? undefined, types: query.get("types")?.split(",") };
        return follow(tabId, filter, context.signal);
      }
      const number = (name: string) => {
        const value = query.get(name);
        if (value !== null && !/^\d+$/.test(value)) throw new HttpError(400, `${name} must be a number`);
        return value === null ? undefined : Number(value);
      };
      const id = number("id");
      return id === undefined ? listCapture(tabId, number("after") ?? 0) : getEntry(tabId, id);
    }
    case "DELETE network":
      return stopCapture(tabId);
  }
  throw new HttpError(404, `no route for ${method} /tabs/ID/${name}`);
}

async function route(method: string, path: string, context: Context): Promise<unknown> {
  const [root, first, second, ...rest] = path.split("/").slice(1).map(decodeURIComponent);
  if (!rest.length && root === "tabs") {
    if (first === undefined) {
      if (method === "GET") return Promise.all((await chrome.tabs.query({})).map(describe));
      if (method === "POST") return describe(await openTab(context.body.url, setCurrentTab));
    } else return tabRoute(method, await findTab(first), second ?? "", context);
  }
  if (!rest.length && root === "plugins" && second && method === "POST") {
    const { body, query, signal, live } = context;
    return runPlugin(first, second, body.action, body.args, {
      tab: query.has("tab") ? await findTab(query.get("tab")!) : undefined,
      current: () => findTab(query.get("current") ?? "current"),
      logs: query.has("log"),
      signal,
      live,
    });
  }
  throw new HttpError(404, `no route for ${method} ${path}`);
}

async function findTab(name: string): Promise<number> {
  if (/^\d+$/.test(name)) return Number(name);
  if (name !== "current") throw new HttpError(404, `no tab ${name}`);
  const tabId = await currentTab();
  if (tabId === undefined) throw new HttpError(409, "there's no current tab; open a page first");
  return tabId;
}

/** A request that isn't completely answered yet. */
type Call = {
  abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  parts?: AsyncIterator<string>;
};
const calls = new Map<number, Call>();
const CANCELLED = new Error("cancelled");

/** Whatever belongs to a request is tied to its signal, so this ends it all. */
function finish(id: number, reason: Error) {
  const call = calls.get(id);
  calls.delete(id);
  clearTimeout(call?.timer);
  call?.abort.abort(reason);
}

/** For when the host is gone, and everyone who was waiting with it. */
export const cancelAll = () => [...calls.keys()].forEach((id) => finish(id, CANCELLED));

/** Does what the host asks, and gives the reply or the next part of it. */
export async function handle(message: Message): Promise<(Reply & { id: number }) | undefined> {
  const { id } = message;
  if (message.cancel) return void finish(id, CANCELLED);
  if (!message.next) calls.set(id, { abort: new AbortController() });
  const call = calls.get(id);
  if (!call) return; // it was cancelled
  let reply: Reply;
  try {
    reply = message.next ? await nextPart(call) : await firstPart(call, message);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const text = JSON.stringify({ error: error instanceof Error ? error.message : String(error), status });
    reply = { status, type: "application/json", body: message.next ? `${text}\n` : text };
  }
  if (!reply.more) finish(id, ANSWERED);
  return call.abort.signal.reason === CANCELLED ? undefined : { id, ...reply };
}

async function firstPart(call: Call, { method, target, body, timeout }: Request): Promise<Reply> {
  const url = new URL(target, "http://localhost");
  let parsed: unknown = {};
  try {
    if (body) parsed = JSON.parse(body);
  } catch {
    throw new HttpError(400, "the request body isn't valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new HttpError(400, "the request body must be a JSON object");

  const { signal } = call.abort;
  const late = method === "GET" ? "timed out" : "timed out; the action may still have taken effect";
  call.timer = setTimeout(() => call.abort.abort(new HttpError(504, late)), timeout);
  const live = () => url.searchParams.has("timeout") || clearTimeout(call.timer);
  const context = { query: url.searchParams, body: parsed, timeout, signal, live };
  const result = await unlessAborted(signal, route(method, url.pathname, context));
  if (isStream(result)) {
    call.parts = inParts(result);
    return { status: 200, type: "application/x-ndjson", body: "", more: true };
  }
  if (result instanceof Raw)
    return { status: 200, type: result.type, body: result.body, base64: result.base64 };
  return { status: 200, type: "application/json", body: JSON.stringify(result ?? { ok: true }) };
}

const isStream = (value: any): value is AsyncIterable<Line[]> =>
  typeof value?.[Symbol.asyncIterator] === "function";

async function* inParts(batches: AsyncIterable<Line[]>) {
  for await (const lines of batches) {
    let text = "";
    for (const line of lines) {
      text += `${JSON.stringify(line)}\n`;
      if (text.length < PART) continue;
      yield text;
      text = "";
    }
    if (text) yield text;
  }
}

async function nextPart({ parts }: Call): Promise<Reply> {
  const { value, done } = await parts!.next();
  return { status: 200, type: "application/x-ndjson", body: value ?? "", more: !done };
}
