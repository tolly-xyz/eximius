import { unlessDialog } from "./debugger";
import { HttpError, unlessAborted } from "./errors";
import { inject, type Page } from "./page";

/** How many values an action may be ahead of whoever reads them. */
const AHEAD = 32;

/** What an action's page tells us. Nothing comes after an error or `done`. */
type Message = {
  value?: unknown;
  log?: string;
  error?: string;
  status?: number;
  started?: true;
  running?: true;
  done?: true;
};

/**
 * Runs in the page. The port is what ties the two sides together: it closes if
 * the page goes away, whatever the reason, and closing it stops the action.
 */
function perform(run: string, plugin: string, action: string, args: object, background: boolean) {
  const { zaty, zatyPlugins } = globalThis as any;
  const port = chrome.runtime.connect({ name: run });
  const abort = new AbortController();
  let room = 0;
  let wake = () => {};
  port.onMessage.addListener((taken) => ((room += taken), wake()));
  port.onDisconnect.addListener(() => (abort.abort(zaty.over), wake()));
  const send = (message: Message) => abort.signal.aborted || port.postMessage(message);
  const fail = (error: unknown) => (send({ error: zaty.explain(error) }), abort.abort(zaty.over));
  const work = async () => {
    // The go-ahead. Without it, an action could start after everyone has left.
    while (room === 0 && !abort.signal.aborted) await new Promise<void>((resolve) => (wake = resolve));
    if (abort.signal.aborted) return;
    const load = zatyPlugins[plugin];
    if (typeof load !== "function") throw new Error(load ?? `${plugin}.js didn't load`);
    const who = { run, live: false };
    const unfinished = new Set<Error>();
    const own = { ...zaty, ...zaty.tiedTo(abort.signal, who, unfinished), actions: {} };
    // Its own console, which goes to whoever runs it and which no one else can see.
    const log = (...what: unknown[]) => send({ log: what.map(zaty.show).join(" ") });
    load(own, { ...console, log, info: log, debug: log, warn: log, error: log });
    const start = own.actions[action];
    if (typeof start !== "function") throw new Error(`${plugin}.js has no zaty.actions.${action}`);
    const result = start(args, { signal: abort.signal });
    if (typeof result?.next !== "function") { // it isn't a generator
      if (background) send({ running: true });
      const value = (await result) ?? null;
      for (const forgotten of unfinished) throw forgotten;
      if (background) {
        const json = JSON.stringify(value);
        if (json === undefined)
          return send({ error: "the action didn't return a JSON value", status: 422 });
        if (new TextEncoder().encode(json).byteLength > (4 << 20))
          return send({ error: "job output exceeds 4 MiB", status: 413 });
      }
      return send({ value, done: true });
    }
    if (background) {
      fail(new Error(`generators require POST /plugins/${plugin}/${action}`));
      return;
    }
    who.live = true;
    send({ started: true });
    for await (const value of result) {
      if (abort.signal.aborted) return; // which lets the generator clean up
      send({ value: value ?? null });
      room--;
      while (room <= 0 && !abort.signal.aborted)
        await new Promise<void>((resolve) => (wake = resolve));
    }
    send({ done: true });
  };
  const running = { plugin, fail };
  zaty.runs.add(running);
  work().catch(fail).finally(() => zaty.runs.delete(running));
}

/** An action that's running, under a name that no other script can guess. */
type Run = {
  connect: (port: chrome.runtime.Port) => void;
  /** what to call to give back the mouse and keyboard, once it has them */
  turn?: Promise<() => void>;
};
const running = new Map<string, Run>();

/** What a message from an action says about it. */
export type Who = { run: string; live: boolean };

const find = ({ run }: Who) => {
  const found = running.get(run);
  if (!found) throw new Error("the action is over");
  return found;
};

chrome.runtime.onConnect.addListener((port) => {
  const run = running.get(port.name);
  if (run) run.connect(port);
  else port.disconnect();
});

/** When each tab's mouse and keyboard are free again. */
const free = new Map<number, Promise<void>>();

/** Waits for a tab's mouse and keyboard. Gives what to call when done with them. */
export async function takeTurn(tabId: number): Promise<() => void> {
  const before = free.get(tabId);
  let done!: () => void;
  free.set(tabId, new Promise((resolve) => (done = resolve)));
  await before;
  return done;
}

function giveBack(run: Run) {
  run.turn?.then((done) => done());
  run.turn = undefined;
}

/**
 * Real input for an action. One that returns keeps the mouse and keyboard until
 * then, so that nobody types into the middle of its text. A live one could go on
 * for days, so it only has them for one step at a time.
 */
export async function input<T>(tabId: number, who: Who, work: () => Promise<T>): Promise<T> {
  const run = find(who);
  run.turn ??= takeTurn(tabId);
  await run.turn;
  try {
    find(who); // it may have ended in the meantime
    return await work();
  } finally {
    if (who.live) giveBack(run);
  }
}

export type Progress = (tabId: number, running: boolean) => void;
export type Line = { value: unknown } | { log: string };

/**
 * Performs an action until it's done or the signal aborts. Gives the value that it
 * returns or, if it's live or its logs are wanted, everything that it says.
 */
export async function run(
  page: Page,
  plugin: string,
  action: string,
  args: object,
  { signal, note, logs, live, progress }: {
    progress?: Progress;
    signal: AbortSignal;
    /** something to log first */
    note?: string;
    logs: boolean;
    /** to call if it turns out to be live */
    live: () => void;
  },
): Promise<unknown> {
  signal.throwIfAborted();
  const name = crypto.randomUUID();
  let port: chrome.runtime.Port | undefined;
  const over = () => {
    const run = running.get(name);
    if (run) giveBack(run);
    running.delete(name);
    port?.disconnect();
  };

  const messages: Message[] = [];
  let news = Promise.withResolvers<void>();
  const tell = (message: Message) => {
    if (message.running) return progress?.(page.tabId, true);
    if (message.started) live();
    if (message.done || message.error !== undefined) over();
    if (message.log === undefined || logs) messages.push(message);
    news.resolve();
  };
  async function take(): Promise<Message[]> {
    while (!messages.length) {
      news = Promise.withResolvers();
      await unlessDialog(page.tabId, () => unlessAborted(signal, news.promise));
    }
    return messages.splice(0);
  }

  running.set(name, {
    connect(connected) {
      port = connected;
      port.onMessage.addListener(tell);
      port.onDisconnect.addListener(() =>
        tell({ error: "the page went away before the action finished", status: 409 }),
      );
      port.postMessage(AHEAD); // go ahead
    },
  });
  signal.addEventListener("abort", over);
  if (note) tell({ log: note });
  await unlessDialog(page.tabId, async () => {
    await inject(page, { files: ["page.js"] });
    await inject(page, { files: [`plugins/${plugin}.js`] });
    await inject(page, { func: perform, args: [name, plugin, action, args, !!progress] });
  });

  const first = await take();
  const [{ value, error, status = 422, done }] = first;
  if (error !== undefined) throw new HttpError(status, error);
  if (done && !logs) return value;
  return (async function* (): AsyncGenerator<Line[]> {
    for (let ready = first; ; ready = await take()) {
      const lines = ready.flatMap<Line>(({ value, log }) =>
        log !== undefined ? [{ log }] : value !== undefined ? [{ value }] : [],
      );
      if (lines.length) yield lines;
      const end = ready.find(({ done, error }) => done || error !== undefined);
      if (end?.error !== undefined) throw new HttpError(end.status ?? 422, end.error);
      if (end) return;
      const taken = ready.filter(({ value }) => value !== undefined).length;
      if (taken && running.has(name)) port!.postMessage(taken);
    }
  })();
}
