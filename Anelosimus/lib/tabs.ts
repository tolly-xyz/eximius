import { attach, cdp, closing, openDialog, unlessDialog } from "./debugger";
import { HttpError, sleep } from "./errors";
import { click, move, press, type, wheel } from "./input";
import { callPage } from "./page";
import { checkAllowed, isAllowed } from "./settings";

export async function getTab(tabId: number) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    throw new HttpError(404, `no tab ${tabId}`);
  }
}

/** The tab that commands use if they don't name one: the last one we opened or chose. */
export async function currentTab(): Promise<number | undefined> {
  // The service worker can restart, so a variable wouldn't do.
  const { current } = await chrome.storage.session.get("current");
  if (current === undefined) return;
  return chrome.tabs.get(current).then(
    () => current,
    () => undefined,
  );
}

export const setCurrentTab = (tabId: number) => chrome.storage.session.set({ current: tabId });

export async function describe(tab: chrome.tabs.Tab) {
  const url = tab.url || tab.pendingUrl;
  // A title is written by its page, so leave out those of sites that are off limits.
  const title = (await isAllowed(url)) ? tab.title : "(not an allowed site)";
  return { id: tab.id, url, title, current: tab.id === (await currentTab()) };
}

/** Does something to a page, waits out any navigation, and says where it led. */
export async function act(tabId: number, work: () => Promise<unknown>) {
  const opened: number[] = [];
  const onCreated = (tab: chrome.tabs.Tab) => {
    if (tab.openerTabId === tabId) opened.push(tab.id!);
  };
  chrome.tabs.onCreated.addListener(onCreated);
  try {
    await work();
    await sleep(150); // for a navigation to start
    const deadline = Date.now() + 10_000;
    for (;;) {
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!tab) return { id: tabId, closed: true, opened };
      if (tab.status === "complete" || Date.now() > deadline)
        return { ...(await describe(tab)), opened };
      await sleep(50);
    }
  } finally {
    chrome.tabs.onCreated.removeListener(onCreated);
  }
}

async function checkUrl(url: unknown): Promise<string> {
  if (typeof url !== "string" || !URL.canParse(url))
    throw new HttpError(400, "url must be an absolute URL");
  await checkAllowed(url);
  return url;
}

/** Runs something that starts a navigation, then waits for it to load. */
async function load(tabId: number, start: () => Promise<unknown>) {
  let started = false;
  let failure: string | undefined;
  const onUpdated = (id: number, info: { status?: string }) => {
    if (id === tabId && info.status === "loading") started = true;
  };
  chrome.tabs.onUpdated.addListener(onUpdated);
  try {
    failure = ((await start()) as { errorText?: string } | undefined)?.errorText;
    if (failure) throw new HttpError(502, `navigation failed: ${failure}`);
    await unlessDialog(tabId, async () => {
      // A hash change or an empty history never reports loading.
      for (let i = 0; i < 10 && !started; i++) await sleep(50);
      while ((await getTab(tabId)).status !== "complete") await sleep(50);
    });
  } finally {
    chrome.tabs.onUpdated.removeListener(onUpdated);
  }
}

/**
 * Opens a page in its own unfocused window. A background tab would be simpler,
 * but clicks there report screen coordinates that no real click has.
 */
export async function openTab(url: unknown, onOpen?: (tabId: number) => unknown) {
  const target = await checkUrl(url);
  const window = await chrome.windows.create({ url: "about:blank", focused: false });
  const tabId = window!.tabs![0].id!;
  await onOpen?.(tabId);
  // Attach first, so that the page looks the same from its first moment on.
  await attach(tabId);
  await load(tabId, () => cdp(tabId, "Page.navigate", { url: target }));
  return getTab(tabId);
}

/** Closes a tab, whatever its page thinks of that. */
export async function closeTab(tabId: number) {
  closing.add(tabId);
  try {
    // It's already asking, about something else that we tried.
    if (openDialog(tabId)?.type === "beforeunload")
      await cdp(tabId, "Page.handleJavaScriptDialog", { accept: false });
    await chrome.tabs.remove(tabId);
  } finally {
    closing.delete(tabId);
  }
}

export async function navigate(tabId: number, { url, to }: { url?: unknown; to?: unknown }) {
  await getTab(tabId);
  if (to === "back" || to === "forward") {
    // chrome.tabs.goBack skips pages that nobody clicked on, which is all of ours.
    const { currentIndex, entries } = await cdp(tabId, "Page.getNavigationHistory");
    const entry = entries[currentIndex + (to === "back" ? -1 : 1)];
    if (!entry) throw new HttpError(409, `can't go ${to}: no more history`);
    await load(tabId, () =>
      cdp(tabId, "Page.navigateToHistoryEntry", { entryId: entry.id }),
    );
  }
  else if (to === "reload") await load(tabId, () => chrome.tabs.reload(tabId));
  else if (to !== undefined) throw new HttpError(400, "to must be back, forward or reload");
  else {
    const target = await checkUrl(url);
    await load(tabId, () => cdp(tabId, "Page.navigate", { url: target }));
  }
  return getTab(tabId);
}

type Target = { target?: string };
type Place = Target & { x?: number; y?: number };

const isNumber = (value: unknown): value is number => Number.isFinite(value);

/** Finds the point that a target or a pair of coordinates means. */
async function locate(tabId: number, { target, x, y }: Place) {
  await attach(tabId);
  if (isNumber(x) && isNumber(y)) return { x, y };
  return callPage<{ x: number; y: number }>(tabId, ["locate"], { target });
}

/** Input that both HTTP clients and plugins can ask for. */
export const actions: Record<string, (tabId: number, args: any) => Promise<void>> = {
  async click(tabId, args: Place & { button?: "left" | "right"; count?: number }) {
    const { button = "left", count = 1 } = args;
    if (button !== "left" && button !== "right")
      throw new HttpError(400, "button must be left or right");
    if (count !== 1 && count !== 2) throw new HttpError(400, "count must be 1 or 2");
    const { x, y } = await locate(tabId, args);
    await click(tabId, x, y, button, count);
  },

  async hover(tabId, args: Place) {
    const { x, y } = await locate(tabId, args);
    await move(tabId, x, y);
  },

  /** Types into a target, or into whatever has focus if there's none. */
  async type(
    tabId,
    args: Target & { text: string; clear?: boolean; secret?: boolean; submit?: boolean },
  ) {
    const { target, text, clear, secret, submit } = args;
    if (typeof text !== "string") throw new HttpError(400, "text must be a string");
    if (clear && !target) throw new HttpError(400, "clear needs a target");
    if (target) await actions.click(tabId, { target });
    if (clear && (await callPage(tabId, ["selectContent"], { target }))) await press(tabId, "Backspace");
    // Before typing, so that it's never readable, even if something fails midway.
    if (secret) await callPage(tabId, ["markSecret"]);
    await type(tabId, text);
    if (submit) await press(tabId, "Enter");
  },

  async press(tabId, { key }: { key: string }) {
    if (typeof key !== "string" || !key) throw new HttpError(400, "key must be a string");
    await press(tabId, key);
  },

  async select(tabId, { target, option }: Target & { option: string }) {
    if (typeof option !== "string") throw new HttpError(400, "option must be a string");
    await attach(tabId);
    const steps = await callPage<number>(tabId, ["selectSteps"], { target, option });
    for (let i = 0; i < Math.abs(steps); i++) await press(tabId, steps > 0 ? "ArrowDown" : "ArrowUp");
    if (steps && (await callPage(tabId, ["selectSteps"], { target, option })))
      throw new HttpError(422, "the page or the system didn't let the keyboard change this drop-down");
  },

  /** Scrolls by a distance, over the target or the middle of the page. */
  async scroll(tabId, { dx = 0, dy = 0, target }: Target & { dx?: number; dy?: number }) {
    if (!isNumber(dx) || !isNumber(dy)) throw new HttpError(400, "dx and dy must be numbers");
    if (target) {
      const { x, y } = await locate(tabId, { target });
      return void (await wheel(tabId, x, y, dx, dy));
    }
    const { cssLayoutViewport: view } = await cdp(tabId, "Page.getLayoutMetrics");
    await wheel(tabId, view.clientWidth / 2, view.clientHeight / 2, dx, dy);
  },
};

type DomNode = {
  nodeType: number;
  backendNodeId: number;
  children?: DomNode[];
  shadowRoots?: (DomNode & { shadowRootType: string })[];
};

/** Only for HTTP clients: plugins shouldn't get to read files. */
export async function upload(tabId: number, { target, files }: Target & { files: unknown }) {
  if (!Array.isArray(files) || !files.length || files.some((file) => typeof file !== "string"))
    throw new HttpError(400, "files must be a list of absolute paths");
  const path = await callPage<(number | "shadow")[]>(tabId, ["filePath"], { target });
  const { root } = await cdp<{ root: DomNode }>(tabId, "DOM.getDocument", { depth: -1, pierce: true });
  let node: DomNode | undefined = root;
  for (const step of path)
    node =
      step === "shadow"
        ? node?.shadowRoots?.find((root) => root.shadowRootType !== "user-agent")
        : node?.children?.filter(({ nodeType }) => nodeType === 1)[step];
  if (!node) throw new HttpError(409, "the page changed while choosing a file; try again");
  await cdp(tabId, "DOM.setFileInputFiles", { files, backendNodeId: node.backendNodeId });
}
