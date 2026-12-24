/**
 * A plugin is a script that zatypota copies from ~/.config/zatypota/plugins into
 * the extension's plugins/ directory whenever it changes. A comment at the
 * top names its actions and the page each one runs on:
 *
 *     // @action send https://example.com/compose
 *
 * and the script defines them with `zaty.actions.send = async (args) => …`.
 * They're read on every call, so edits don't need a reload.
 */
import { HttpError } from "./errors";
import { callPage } from "./page";
import { openTab } from "./tabs";

export function parseActions(source: string): Map<string, string> {
  const actions = new Map<string, string>();
  for (const [, name, url] of source.matchAll(/^\/\/ @action (\w+) (\S+)\s*$/gm))
    actions.set(name, url);
  return actions;
}

/** Fills `{name}` in a URL from the arguments, escaped. */
export const fillUrl = (url: string, args: Record<string, unknown>) =>
  url.replace(/\{(\w+)\}/g, (_, name) => {
    if (args[name] === undefined) throw new HttpError(400, `${name} is required`);
    return encodeURIComponent(String(args[name]));
  });

export async function runPlugin(
  name: string,
  action: string,
  args: Record<string, unknown>,
  keep: boolean,
  signal: AbortSignal,
) {
  if (!/^[\w-]+$/.test(name)) throw new HttpError(404, "no such plugin");
  const file = `plugins/${name}.js`;
  const source = await fetch(chrome.runtime.getURL(file), { cache: "no-store" }).then(
    (response) => response.text(),
    () => {
      throw new HttpError(404, `no plugin called ${name}`);
    },
  );
  const url = parseActions(source).get(action);
  if (!url) throw new HttpError(404, `${name}.js has no "@action ${action}" line`);

  let tabId: number | undefined;
  const close = () => {
    if (tabId !== undefined && !keep) chrome.tabs.remove(tabId).catch(() => {});
    tabId = undefined;
  };
  // On a timeout, closing the tab is what stops the plugin.
  signal.addEventListener("abort", close);
  try {
    const tab = await openTab(fillUrl(url, args), (id) => {
      tabId = id;
      if (signal.aborted) close();
    });
    return await callPage(tab.id!, ["actions", action], args, file);
  } finally {
    close();
  }
}
