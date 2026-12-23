import { cdp, detach } from "./debugger";
import { HttpError } from "./errors";
import { drainCapture, startCapture, stopCapture } from "./network";
import { callPage } from "./page";
import { runPlugin } from "./plugins";
import { actions, describe, getTab, navigate, openTab } from "./tabs";

export type Request = {
  id: number;
  method: string;
  target: string;
  body: string;
  timeout: number;
};
export type Response = {
  id: number;
  status: number;
  type: string;
  body: string;
  base64?: boolean;
};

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
  signal: AbortSignal;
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

async function tabRoute(method: string, tabId: number, name: string, context: Context) {
  const { query, body, timeout } = context;
  const target = {
    ref: query.get("ref") ?? undefined,
    selector: query.get("selector") ?? undefined,
  };
  switch (`${method} ${name}`) {
    case "GET ":
      return describe(await getTab(tabId));
    case "DELETE ":
      return void (await chrome.tabs.remove(tabId));
    case "POST navigate":
      return describe(await navigate(tabId, body));
    case "POST detach":
      return void (await detach(tabId));
    case "GET snapshot":
      return new Raw("text/plain; charset=utf-8", await callPage(tabId, ["snapshot"]));
    case "GET text":
      return new Raw("text/plain; charset=utf-8", await callPage(tabId, ["text"], target));
    case "GET screenshot":
      return screenshot(tabId, query);
    case "POST click":
    case "POST type":
    case "POST press":
    case "POST scroll":
      return actions[name](tabId, body);
    case "POST wait":
      return callPage(tabId, ["wait"], { ...body, timeout: timeout - 200 });
    case "POST eval":
      return evaluate(tabId, body);
    case "POST network":
      return startCapture(tabId, body.match);
    case "GET network":
      return drainCapture(tabId);
    case "DELETE network":
      return stopCapture(tabId);
  }
  throw new HttpError(404, `no route for ${method} /tabs/ID/${name}`);
}

async function route(method: string, path: string, context: Context): Promise<unknown> {
  const [root, first, second, ...rest] = path.split("/").slice(1).map(decodeURIComponent);
  if (!rest.length && root === "tabs") {
    if (first === undefined) {
      if (method === "GET") return (await chrome.tabs.query({})).map(describe);
      if (method === "POST") return describe(await openTab(context.body.url));
    } else if (/^\d+$/.test(first)) {
      const tabId = Number(first);
      await getTab(tabId);
      return tabRoute(method, tabId, second ?? "", context);
    }
  }
  if (!rest.length && root === "plugins" && second && method === "POST")
    return runPlugin(first, second, context.body, context.query.has("keep"), context.signal);
  throw new HttpError(404, `no route for ${method} ${path}`);
}

export async function handle({ id, method, target, body, timeout }: Request): Promise<Response> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const url = new URL(target, "http://localhost");
    let parsed: unknown = {};
    try {
      if (body) parsed = JSON.parse(body);
    } catch {
      throw new HttpError(400, "the request body isn't valid JSON");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new HttpError(400, "the request body must be a JSON object");

    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new HttpError(504, "timed out; the action may still have taken effect"));
      }, timeout);
    });
    const context = { query: url.searchParams, body: parsed, timeout, signal: abort.signal };
    const work = route(method, url.pathname, context);
    work.catch(() => {}); // it may fail after we've stopped listening
    const result = await Promise.race([work, expired]);
    if (result instanceof Raw)
      return { id, status: 200, type: result.type, body: result.body, base64: result.base64 };
    return {
      id,
      status: 200,
      type: "application/json",
      body: JSON.stringify(result ?? { ok: true }),
    };
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    return { id, status, type: "application/json", body: JSON.stringify({ error: message }) };
  } finally {
    clearTimeout(timer);
  }
}
