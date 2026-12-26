import type { Extension } from "./protocol";
import { HttpError } from "./errors";

// Written next to the extension by zaty.
const settings: Promise<Extension> = fetch(
  chrome.runtime.getURL("settings.json"),
).then((response) => response.json());

/** Whether the profile's `sites` setting lets us near this URL. */
export async function isAllowed(url: string | undefined): Promise<boolean> {
  const { sites } = await settings;
  if (!sites.length || !url || url === "about:blank") return true;
  const { protocol, hostname } = new URL(url);
  return (
    /^https?:$/.test(protocol) &&
    sites.some((site) => hostname === site || hostname.endsWith(`.${site}`))
  );
}

export async function checkAllowed(url: string | undefined) {
  if (!(await isAllowed(url)))
    throw new HttpError(403, `${new URL(url!).host || url} isn't one of this profile's allowed sites`);
}
