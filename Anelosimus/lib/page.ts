import { HttpError } from "./errors";

type Outcome = { value?: any; error?: string } | null;

async function inject(tabId: number, injection: object): Promise<any> {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      ...injection,
    } as any);
    return result?.result;
  } catch (error) {
    throw new HttpError(409, `can't run in this page: ${(error as Error).message}`);
  }
}

/** Calls `eximius.<path>(args)` in the page's isolated world. */
export async function callPage<T = any>(
  tabId: number,
  path: string[],
  args: unknown = {},
  plugin?: string,
): Promise<T> {
  await inject(tabId, { files: ["page.js"] });
  if (plugin) await inject(tabId, { files: [plugin] });
  const outcome: Outcome = await inject(tabId, {
    args: [path, args],
    func: async (path: string[], args: unknown) => {
      try {
        let target = (globalThis as any).eximius;
        for (const part of path) target = target?.[part];
        if (typeof target !== "function")
          return { error: `${path.join(".")} isn't defined` };
        return { value: (await target(args)) ?? null };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  });
  if (!outcome)
    throw new HttpError(409, "the page navigated away before the action finished");
  if (outcome.error !== undefined) throw new HttpError(422, outcome.error);
  return outcome.value;
}
