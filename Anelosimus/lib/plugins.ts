/**
 * Decides where an action of a plugin runs. zaty has read the plugin's header, and
 * copied the file to the extension's plugins/ directory. Zatypota/plugins.md has the
 * rules.
 */
import { fill, isAt, isWhole, lacking, type Args } from "./address";
import { unlessDialog } from "./debugger";
import { ANSWERED, HttpError } from "./errors";
import { record, type Filter, type Read } from "./network";
import { whatIsIn } from "./page";
import { run } from "./runs";
import { checkAllowed } from "./settings";
import { closeTab, getTab, openTab } from "./tabs";

/** What the header says about an action. */
export type About = { address?: string; network?: Filter };

/** How long an action's own tab stays, for what the page still has to send. */
const LINGER = 3000;

export async function runPlugin(
  plugin: string,
  name: string,
  { address, network }: About,
  args: Args,
  { tab, current, ...options }: {
    /** where the client wants it to run, if it says so */
    tab?: number;
    current: () => Promise<number>;
    signal: AbortSignal;
    logs: boolean;
    live: () => void;
  },
) {
  const { signal } = options;
  let read: Read | undefined;
  const startRecording = async (tabId: number) => {
    if (network) read = await record(tabId, network, signal);
  };

  if (tab === undefined && address && isWhole(address, args)) {
    const url = fill(address, args);
    const { id } = await openTab(url, async (id) => {
      const close = () =>
        setTimeout(() => closeTab(id).catch(() => {}), signal.reason === ANSWERED ? LINGER : 0);
      if (signal.aborted) close();
      signal.throwIfAborted();
      signal.addEventListener("abort", close);
      await startRecording(id);
    });
    const page = await whatIsIn(id!);
    if (new URL(page.url).origin !== new URL(url).origin)
      throw new HttpError(409, `${url} led to ${page.url}; you may have to sign in there first`);
    return run(page, plugin, name, args, { read, ...options });
  }

  const tabId = tab ?? (await current());
  const check = async (url: string) => {
    await checkAllowed(url);
    if (!address || isAt(address, args, url)) return;
    const missing = lacking(address, args);
    const instead = address.endsWith("*") ? "" : `. Give ${missing.join(" and ")} to open one`;
    throw new HttpError(
      409,
      `${plugin} ${name} needs a page at ${fill(address, args)}, but ` +
        (tab === undefined ? `the current tab is at ${url}${instead}` : `tab ${tab} is at ${url}`),
    );
  };
  // Twice, because nothing can run in some pages, and others may just be changing.
  await check((await getTab(tabId)).url || "about:blank");
  const page = await unlessDialog(tabId, () => whatIsIn(tabId));
  await check(page.url);
  await startRecording(tabId);
  const note = tab === undefined ? `in the current tab, ${page.url}` : undefined;
  return run(page, plugin, name, args, { read, note, ...options });
}
