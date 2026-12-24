/**
 * Pages can't see that the debugger is attached, but they can see what some CDP
 * domains do. Don't enable Debugger (a `debugger` statement would pause) or
 * Runtime (some Chrome versions leak it through console calls).
 */
import { HttpError } from "./errors";

const attached = new Map<number, Promise<void>>();

export type Dialog = { type: string; message: string; defaultPrompt?: string };
const dialogs = new Map<number, Dialog>();
/** Tabs that are closing, so their pages needn't ask whether anyone wants to leave. */
export const closing = new Set<number>();
const dialogListeners = new Set<(tabId: number) => void>();

chrome.debugger.onDetach.addListener(({ tabId }) => {
  if (tabId === undefined) return;
  attached.delete(tabId);
  dialogs.delete(tabId);
});

chrome.debugger.onEvent.addListener(({ tabId }, event, params: any) => {
  if (tabId === undefined) return;
  if (event === "Page.javascriptDialogOpening") {
    const { type, message, defaultPrompt } = params;
    if (type === "beforeunload" && closing.has(tabId))
      return void cdp(tabId, "Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
    dialogs.set(tabId, { type, message, defaultPrompt: defaultPrompt || undefined });
    for (const listener of dialogListeners) listener(tabId);
  } else if (event === "Page.javascriptDialogClosed") dialogs.delete(tabId);
});

export const openDialog = (tabId: number) => dialogs.get(tabId);

const dialogError = ({ type, message }: Dialog) =>
  new HttpError(409, `the page is showing a dialog (${type}: ${JSON.stringify(message)}); answer it first`);

/**
 * A dialog freezes its page, so anything waiting for the page would hang. This
 * fails instead.
 */
export async function unlessDialog<T>(tabId: number, work: () => Promise<T>): Promise<T> {
  const open = dialogs.get(tabId);
  if (open) throw dialogError(open);
  let listener: (id: number) => void;
  const interrupted = new Promise<never>((_, reject) => {
    listener = (id) => {
      if (id === tabId) reject(dialogError(dialogs.get(id)!));
    };
    dialogListeners.add(listener);
  });
  const working = work();
  working.catch(() => {}); // it may fail after we've stopped listening
  try {
    return await Promise.race([working, interrupted]);
  } finally {
    dialogListeners.delete(listener!);
  }
}

export function attach(tabId: number): Promise<void> {
  let ready = attached.get(tabId);
  if (!ready) {
    ready = (async () => {
      try {
        await chrome.debugger.attach({ tabId }, "1.3");
      } catch (error) {
        // Still attached from before the service worker restarted?
        const targets = await chrome.debugger.getTargets();
        const target = targets.find((target) => target.tabId === tabId);
        const alive =
          target?.attached &&
          (await chrome.debugger
            .sendCommand({ tabId }, "Page.getLayoutMetrics")
            .then(
              () => true,
              () => false,
            ));
        if (!alive) throw new HttpError(409, `can't attach: ${error}`);
      }
      // Without this, unfocused windows ignore input and look hidden to the page.
      await chrome.debugger.sendCommand(
        { tabId },
        "Emulation.setFocusEmulationEnabled",
        { enabled: true },
      );
      await chrome.debugger.sendCommand({ tabId }, "Page.enable"); // for dialogs
    })();
    attached.set(tabId, ready);
    ready.catch(() => attached.delete(tabId));
  }
  return ready;
}

export async function detach(tabId: number) {
  if (!attached.delete(tabId)) return;
  await chrome.debugger.detach({ tabId });
}

export async function cdp<T = any>(
  tabId: number,
  method: string,
  params: object = {},
): Promise<T> {
  await attach(tabId);
  return (await chrome.debugger.sendCommand({ tabId }, method, params as any)) as T;
}
