import { attach, cdp, detach, openDialog, unlessDialog } from "./debugger";
import { ANSWERED, HttpError, unlessAborted, waitTimeout } from "./errors";
import { cancelSaved, recording, requireNetwork, start, stopSaved } from "./traffic";
import { callPage } from "./page";
import { runPlugin } from "./plugins";
import { takeTurn, type Line, type Progress } from "./runs";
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

import type { Request, Evaluate, Answer } from "./protocol";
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
  capture?: number;
};

/** About how much of a long reply goes to the host at once; it takes 64 MiB at most. */
const PART = 1 << 20;
const JOB_LIMIT = 4 << 20;
const FRAME_LIMIT = 64 << 20;

// Acknowledgement only. Rust reads the data locally.
class Capture {
  constructor(readonly id: number, readonly live: boolean) {}
}

/** For replies that aren't JSON. */
class Raw {
  constructor(
    readonly type: string,
    readonly body: string,
    readonly base64 = false,
  ) {}
}

async function evaluate(
  tabId: number,
  { expression, world = "isolated" }: Evaluate,
  signal: AbortSignal,
  progress?: Progress,
) {
  signal.throwIfAborted();
  const page = new AbortController();
  const gone = () => new HttpError(409, "the tab closed or navigated during evaluation");
  const removed = (id?: number) => {
    if (id === tabId) page.abort(gone());
  };
  const detached = (target: chrome.debugger.Debuggee) => removed(target.tabId);
  const navigated = (target: chrome.debugger.Debuggee, event: string, params: any) => {
    if (event === "Page.frameNavigated" && !params.frame.parentId) removed(target.tabId);
  };
  const replaced = (_added: number, old: number) => removed(old);
  signal = AbortSignal.any([signal, page.signal]);
  // Send directly after attach so there is no asynchronous gap between
  // the last cancellation check and dispatch.
  const command = (method: string, args = {}): Promise<any> =>
    chrome.debugger.sendCommand({ tabId }, method, args);
  async function work() {
    await attach(tabId);
    signal.throwIfAborted();
    // Navigation during attach can precede Page.enable and its first event.
    const tab = await getTab(tabId).catch(() => { throw gone(); });
    await checkAllowed(tab.url);
    signal.throwIfAborted();
    let contextId: number | undefined;
    if (world === "isolated") {
      const { frameTree } = await command("Page.getFrameTree");
      signal.throwIfAborted();
      const created = await command("Page.createIsolatedWorld", { frameId: frameTree.frame.id });
      signal.throwIfAborted();
      contextId = created.executionContextId;
    }
    progress?.(tabId, true);
    signal.throwIfAborted();
    const { result, exceptionDetails } = await command("Runtime.evaluate", {
      expression, contextId, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails)
      throw new HttpError(422, exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value ?? null;
  }
  chrome.tabs.onRemoved.addListener(removed);
  chrome.tabs.onReplaced.addListener(replaced);
  chrome.debugger.onDetach.addListener(detached);
  chrome.debugger.onEvent.addListener(navigated);
  try {
    return await unlessAborted(signal, work());
  } catch (error) {
    if (!(error instanceof HttpError) && /context|navigat|closed|detach|no tab|frame|target/i.test(String(error)))
      throw gone();
    throw error;
  } finally {
    chrome.tabs.onRemoved.removeListener(removed);
    chrome.tabs.onReplaced.removeListener(replaced);
    chrome.debugger.onDetach.removeListener(detached);
    chrome.debugger.onEvent.removeListener(navigated);
  }
}

async function screenshot(tabId: number, format: string) {
  const { data } = await cdp(tabId, "Page.captureScreenshot", { format });
  return new Raw(`image/${format}`, data, true);
}

async function answerDialog(tabId: number, { accept, text }: Answer) {
  if (!openDialog(tabId)) throw new HttpError(409, "the page isn't showing a dialog");
  if (typeof accept !== "boolean") throw new HttpError(400, "accept must be true or false");
  await cdp(tabId, "Page.handleJavaScriptDialog", { accept, promptText: text });
}

// openTab runs the callback after checking site permissions and before navigation.
async function openRecording(url: string, id: number, signal: AbortSignal) {
  requireNetwork();
  let created: number | undefined;
  const discard = () => {
    if (created === undefined || signal.reason === ANSWERED) return;
    stopSaved(created);
    void closeTab(created).catch(() => {});
    created = undefined;
  };
  try {
    const tab = await openTab(url, async tabId => {
      created = tabId;
      signal.throwIfAborted();
      signal.addEventListener("abort", discard, { once: true });
      await start(tabId, id, false, signal);
    });
    signal.throwIfAborted();
    await setCurrentTab(tab.id!);
    return await describe(tab);
  } catch (error) {
    discard();
    throw error;
  } finally {
    signal.removeEventListener("abort", discard);
  }
}

/** The host owns HTTP and validation. Only the extension can check live tab state. */
async function dispatch(
  { id, command: cmd, tab: target, timeout }: Request,
  signal: AbortSignal,
  live: () => void,
  progress?: Progress,
): Promise<unknown> {
  switch (cmd.op) {
    case "tabs":
      return Promise.all((await chrome.tabs.query({})).map(describe));
    case "open":
      if (cmd.args.capture) return openRecording(cmd.args.url, id, signal);
      return describe(await openTab(cmd.args.url, setCurrentTab));
    case "run": {
      const { plugin, name, action, args, tab, current, logs } = cmd.args;
      return runPlugin(plugin, name, action, args, {
        tab: tab === undefined ? undefined : await findTab(tab),
        current: () => findTab(current ?? "current"),
        logs, signal, live, progress,
      });
    }
  }
  const tabId = await findTab(target!);
  const tab = await getTab(tabId);
  switch (cmd.op) {
    case "get_tab":
      return describe(tab);
    case "close_tab":
      return closeTab(tabId);
    case "use":
      await setCurrentTab(tabId);
      return describe(tab);
    case "detach":
      return void (await detach(tabId));
    case "navigate":
      return describe(await unlessDialog(tabId, () => navigate(tabId, cmd.args)));
  }
  await checkAllowed(tab.url);
  progress?.(tabId, false);
  if (cmd.op === "dialog") return { dialog: openDialog(tabId) ?? null };
  if (cmd.op === "answer") return act(tabId, () => answerDialog(tabId, cmd.args));
  return unlessDialog<unknown>(tabId, async () => {
    const plain = (text: string) => new Raw("text/plain; charset=utf-8", text);
    switch (cmd.op) {
      case "snapshot":
      case "text":
        return plain(await callPage(tabId, [cmd.op], cmd.args));
      case "screenshot":
        return screenshot(tabId, cmd.args.format);
      case "click":
      case "hover":
      case "type":
      case "press":
      case "select":
      case "scroll":
        return act(tabId, async () => {
          const done = await takeTurn(tabId);
          try {
            if (!signal.aborted) await actions[cmd.op](tabId, cmd.args);
          } finally {
            done();
          }
        });
      case "upload":
        return act(tabId, () => upload(tabId, cmd.args));
      case "wait":
        await callPage(tabId, ["wait"], { ...cmd.args, timeout });
        return describe(await getTab(tabId));
      case "eval":
        return evaluate(tabId, cmd.args, signal, progress);
      case "start":
        return start(tabId, id, false, signal);
      case "follow":
        await start(tabId, id, true, signal);
        live();
        return new Capture(id, true);
      case "network":
        return new Capture(await recording(tabId, cmd.args.id === undefined, signal), false);
      case "stop":
        return stopSaved(tabId);
      default:
        return cmd satisfies never;
    }
  });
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
export async function handle(message: Message, progress: Progress): Promise<(Reply & { id: number }) | undefined> {
  const { id } = message;
  if (message.cancel) {
    finish(id, CANCELLED);
    cancelSaved(id);
    return;
  }
  if (!message.next) calls.set(id, { abort: new AbortController() });
  const call = calls.get(id);
  if (!call) return; // it was cancelled
  let reply: Reply;
  try {
    reply = message.next
      ? await nextPart(call)
      : await firstPart(call, message, message.background ? progress : undefined);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const text = JSON.stringify({ error: error instanceof Error ? error.message : String(error), status });
    reply = { status, type: "application/json", body: message.next ? `${text}\n` : text };
  }
  // A cancelled call may finish after a new host has reused its id.
  if (calls.get(id) !== call) return;
  if (!message.next && message.background) {
    const encoder = new TextEncoder();
    if (
      reply.body.length > JOB_LIMIT ||
      encoder.encode(reply.body).length > JOB_LIMIT ||
      encoder.encode(JSON.stringify({ id, ...reply })).length > FRAME_LIMIT
    ) {
      const body = JSON.stringify({ status: 413, error: "job output exceeds 4 MiB" });
      reply = { status: 413, type: "application/json", body };
    }
  }
  if (!reply.more) finish(id, ANSWERED);
  return call.abort.signal.reason === CANCELLED ? undefined : { id, ...reply };
}

async function firstPart(call: Call, request: Request, progress?: Progress): Promise<Reply> {
  const { signal } = call.abort;
  const late = request.command.op === "wait"
    ? waitTimeout(request.command.args)
    : request.read ? "timed out" : "timed out; the action may still have taken effect";
  if (request.timeout !== null)
    call.timer = setTimeout(() => call.abort.abort(new HttpError(504, late)), request.timeout);
  const live = () => request.explicit || clearTimeout(call.timer);
  const result = await unlessAborted(signal, dispatch(request, signal, live, progress));
  if (result instanceof Capture) {
    return {
      status: 200,
      type: result.live ? "application/x-ndjson" : "application/json",
      body: "",
      more: result.live,
      capture: result.id,
    };
  }
  if (isStream(result)) {
    call.parts = inParts(result);
    return { status: 200, type: "application/x-ndjson", body: "", more: true };
  }
  if (result instanceof Raw)
    return { status: 200, type: result.type, body: result.body, base64: result.base64 };
  return { status: 200, type: "application/json", body: JSON.stringify(result === undefined ? { ok: true } : result) };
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
