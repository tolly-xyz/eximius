/** Keeps what pages send and receive, or passes it on. */
import { HttpError, unlessAborted } from "./errors";
import { ALL_TYPES, start, stop, sync, type Capture, type Entry } from "./traffic";

const DEFAULT = ["fetch", "websocket", "eventsource"];

/** What whoever reads along gets, one line of JSON each. */
export type Line = { value: unknown } | { log: string };

/** What to record: some types, from URLs that contain `match`. */
export type Filter = { match?: unknown; types?: unknown };

function parse({ match = "", types = DEFAULT }: Filter) {
  if (typeof match !== "string") throw new HttpError(400, "match must be a string");
  if (!Array.isArray(types) || !types.length)
    throw new HttpError(400, "types must be a list with at least one type");
  const unknown = types.find((type) => type !== "all" && !ALL_TYPES.includes(type));
  if (unknown !== undefined)
    throw new HttpError(400, `unknown type ${unknown}; use ${ALL_TYPES.join(", ")} or all`);
  const wanted = new Set<string>(types.includes("all") ? ALL_TYPES : types);
  return (type: string, url: string) => wanted.has(type) && url.includes(match);
}

/** What `network start` records, for `network show` to look through. */
type Numbered = Entry & { id: number };
type Kept = { capture: Capture; lastId: number; responses: Numbered[]; messages: Numbered[] };
const RESPONSE_LIMIT = 200;
const MESSAGE_LIMIT = 1000;
const kept = new Map<number, Kept>();

/** Starts afresh, recording only what the filter lets through. */
export async function startCapture(tabId: number, filter: Filter) {
  const before = kept.get(tabId);
  const capture: Capture = {
    wants: parse(filter),
    add(entry) {
      // Separate, so that a busy socket can't push out responses.
      const [list, limit] = entry.direction
        ? [now.messages, MESSAGE_LIMIT]
        : [now.responses, RESPONSE_LIMIT];
      list.push({ id: ++now.lastId, ...entry });
      if (list.length > limit) list.shift();
    },
    end: () => kept.delete(tabId),
    live: false,
  };
  const now: Kept = { capture, lastId: 0, responses: [], messages: [] };
  await start(tabId, capture);
  kept.set(tabId, now);
  if (before) stop(tabId, before.capture);
}

function getKept(tabId: number): Kept {
  const recording = kept.get(tabId);
  if (!recording) throw new HttpError(409, "nothing is being recorded in this tab; start that first");
  return recording;
}

const shorten = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length)}…` : text;

function summarize({ body, base64, url, ...entry }: Numbered) {
  const size = !body
    ? 0
    : base64
      ? (body.length / 4) * 3 - (body.match(/=*$/)![0].length)
      : new TextEncoder().encode(body).length;
  return {
    ...entry,
    url: shorten(url, 200),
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
export async function listCapture(tabId: number, after: number) {
  getKept(tabId);
  await sync();
  const { responses, messages, lastId } = getKept(tabId);
  const entries = [...responses, ...messages]
    .filter(({ id }) => id > after)
    .sort((a, b) => a.id - b.id);
  return { entries: entries.map(summarize), missing: Math.max(0, lastId - after) - entries.length };
}

export function getEntry(tabId: number, id: number): Numbered {
  const { responses, messages, lastId } = getKept(tabId);
  const entry = [...responses, ...messages].find((entry) => entry.id === id);
  if (!entry)
    throw new HttpError(404, id <= lastId ? `${id} had to make room for newer ones` : `there's no ${id}`);
  return entry;
}

export function stopCapture(tabId: number) {
  const recording = kept.get(tabId);
  kept.delete(tabId);
  if (recording) stop(tabId, recording.capture);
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
  let over: string | undefined;
  let news = Promise.withResolvers<void>();
  const announce = () => {
    news.resolve();
    news = Promise.withResolvers();
  };
  const lengthOf = (line: Line) => // with something for the rest of it
    500 + (("value" in line && (line.value as Entry).body?.length) || 0);
  const add = (line: Line) => {
    lines.push(line);
    size += lengthOf(line);
    while (size > BACKLOG && lines.length > 1) {
      size -= lengthOf(lines.shift()!);
      dropped++;
    }
    announce();
  };

  const capture: Capture = {
    wants: parse(filter),
    add: (value) => add({ value }),
    end(why) {
      over = why;
      announce();
    },
    live: true,
  };
  signal.throwIfAborted();
  signal.addEventListener("abort", () => stop(tabId, capture));
  await start(tabId, capture);

  return async function read(after: number): Promise<{ lines: Line[]; last: number }> {
    while (after === dropped + lines.length) {
      if (over) throw new HttpError(409, over);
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
