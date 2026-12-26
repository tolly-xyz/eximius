import { HttpError } from "./errors";

type Outcome = { value?: any; error?: string; timedOut?: boolean } | null;

/** The page a tab is showing. It stops being this one as soon as it navigates. */
export type Page = { tabId: number; documentId?: string };

export async function inject({ tabId, documentId }: Page, injection: object): Promise<any> {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
      injectImmediately: true,
      ...injection,
    } as any);
    return result?.result;
  } catch (error) {
    throw new HttpError(409, `can't run in this page: ${(error as Error).message}`);
  }
}

/** The page a tab is showing now, and its URL. */
export async function whatIsIn(tabId: number): Promise<Page & { url: string }> {
  try {
    const [{ result, documentId }] = await chrome.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      func: () => location.href,
    } as any);
    return { tabId, documentId, url: result as string };
  } catch (error) {
    throw new HttpError(409, `can't run in this page: ${(error as Error).message}`);
  }
}

/** Calls `zaty.<path>(args)` in the page's isolated world. */
export async function callPage<T = any>(
  tabId: number,
  path: string[],
  args: unknown = {},
): Promise<T> {
  await inject({ tabId }, { files: ["page.js"] });
  const outcome: Outcome = await inject({ tabId }, {
    args: [path, args],
    func: async (path: string[], args: unknown) => {
      try {
        let target = (globalThis as any).zaty;
        for (const part of path) target = target?.[part];
        if (typeof target !== "function")
          return { error: `${path.join(".")} isn't defined` };
        return { value: (await target(args)) ?? null };
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : String(error),
          timedOut: error instanceof DOMException && error.name === "TimeoutError",
        };
      }
    },
  });
  if (!outcome)
    throw new HttpError(409, "the page navigated away before the action finished");
  if (outcome.error !== undefined) throw new HttpError(outcome.timedOut ? 504 : 422, outcome.error);
  return outcome.value;
}
