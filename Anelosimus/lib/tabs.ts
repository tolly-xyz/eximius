import { attach, cdp } from "./debugger";
import { HttpError, sleep } from "./errors";
import { click, press, type, wheel } from "./input";
import { callPage } from "./page";

export async function getTab(tabId: number) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    throw new HttpError(404, `no tab ${tabId}`);
  }
}

export const describe = (tab: chrome.tabs.Tab) => ({
  id: tab.id,
  url: tab.url || tab.pendingUrl,
  title: tab.title,
  status: tab.status,
  active: tab.active,
  windowId: tab.windowId,
});

function checkUrl(url: unknown): string {
  if (typeof url !== "string" || !URL.canParse(url))
    throw new HttpError(400, "url must be an absolute URL");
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
    // A hash change or an empty history never reports loading.
    for (let i = 0; i < 10 && !started; i++) await sleep(50);
    while ((await getTab(tabId)).status !== "complete") await sleep(50);
  } finally {
    chrome.tabs.onUpdated.removeListener(onUpdated);
  }
}

/**
 * Opens a page in its own unfocused window. A background tab would be simpler,
 * but clicks there report screen coordinates that no real click has.
 */
export async function openTab(url: unknown, onOpen?: (tabId: number) => void) {
  const target = checkUrl(url);
  const window = await chrome.windows.create({ url: "about:blank", focused: false });
  const tabId = window!.tabs![0].id!;
  onOpen?.(tabId);
  // Attach first, so that the page looks the same from its first moment on.
  await attach(tabId);
  await load(tabId, () => cdp(tabId, "Page.navigate", { url: target }));
  return getTab(tabId);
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
    const target = checkUrl(url);
    await load(tabId, () => cdp(tabId, "Page.navigate", { url: target }));
  }
  return getTab(tabId);
}

type Target = { ref?: string; selector?: string };

/** Input that both HTTP clients and plugins can ask for. */
export const actions: Record<string, (tabId: number, args: any) => Promise<void>> = {
  async click(tabId, target: Target) {
    await attach(tabId);
    const { x, y } = await callPage(tabId, ["locate"], target);
    await click(tabId, x, y);
  },

  /** Types into a target, or into whatever has focus if there's none. */
  async type(tabId, { text, clear, ...target }: Target & { text: string; clear?: boolean }) {
    if (typeof text !== "string") throw new HttpError(400, "text must be a string");
    const targeted = Boolean(target.ref || target.selector);
    if (clear && !targeted) throw new HttpError(400, "clear needs a ref or selector");
    if (targeted) await actions.click(tabId, target);
    if (clear) {
      await callPage(tabId, ["selectContent"], target);
      await press(tabId, "Backspace");
    }
    await type(tabId, text);
  },

  async press(tabId, { key }: { key: string }) {
    if (typeof key !== "string" || !key) throw new HttpError(400, "key must be a string");
    await press(tabId, key);
  },

  /** Scrolls by a distance, over the target or the middle of the page. */
  async scroll(tabId, { dx = 0, dy = 0, ...target }: Target & { dx?: number; dy?: number }) {
    if (typeof dx !== "number" || typeof dy !== "number")
      throw new HttpError(400, "dx and dy must be numbers");
    if (target.ref || target.selector) {
      const { x, y } = await callPage(tabId, ["locate"], target);
      return void (await wheel(tabId, x, y, dx, dy));
    }
    const { cssLayoutViewport: view } = await cdp(tabId, "Page.getLayoutMetrics");
    await wheel(tabId, view.clientWidth / 2, view.clientHeight / 2, dx, dy);
  },
};
