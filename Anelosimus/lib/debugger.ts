/**
 * Pages can't see that the debugger is attached, but they can see what some CDP
 * domains do. Don't enable Debugger (a `debugger` statement would pause) or
 * Runtime (some Chrome versions leak it through console calls).
 */
import { HttpError } from "./errors";

const attached = new Map<number, Promise<void>>();

chrome.debugger.onDetach.addListener(({ tabId }) => {
  if (tabId !== undefined) attached.delete(tabId);
});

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
