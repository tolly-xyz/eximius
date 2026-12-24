/**
 * Where an action of a plugin runs, such as `https://chat.example.com/{room}`. What's
 * in braces stands for an argument, and a * at the end for anything.
 */
export type Args = Record<string, unknown>;

const PLACE = /\{([\w-]+)\}/g;

/** Fills in the arguments that there are. */
export const fill = (address: string, args: Args) =>
  address.replace(PLACE, (place, name) =>
    args[name] == null ? place : encodeURIComponent(String(args[name])),
  );

/** The names of the arguments that are part of the address, but missing. */
export const lacking = (address: string, args: Args) =>
  [...address.matchAll(PLACE)].map(([, name]) => name).filter((name) => args[name] == null);

/** Whether this is the address of one page, rather than of several. */
export const isWhole = (address: string, args: Args) =>
  !address.endsWith("*") && !lacking(address, args).length;

/**
 * Whether a page is at an address, or somewhere below it. Missing arguments can be
 * anything.
 */
export function isAt(address: string, args: Args, current: string): boolean {
  const [, place, query, hash] = address.match(/^([^?#]*)\??([^#]*)#?(.*)$/)!;
  const url = new URL(current);

  /** `missing` is what can be in place of a missing argument, and `end` what has to follow. */
  function matches(pattern: string, text: string, missing: string, end: string) {
    const source = pattern
      .replace(/\*$/, "")
      .split(PLACE) // every other part is a name
      .map((part, i) => {
        if (i % 2 && args[part] == null) return missing;
        return (i % 2 ? String(args[part]) : part).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
      })
      .join("");
    return new RegExp(`^${source}${pattern.endsWith("*") ? "" : end}`).test(text);
  }

  return (
    matches(decode(place.replace(/\/$/, "")), decode(url.href.replace(/[?#].*/, "")), "[^/]+", "(/|$)") &&
    (!hash || matches(decode(hash), decode(url.hash.slice(1)), "[^/?&]+", "([/?&]|$)")) &&
    [...new URLSearchParams(query)].every(([name, value]) =>
      url.searchParams.getAll(name).some((actual) => matches(value, actual, "[^]+", "$")),
    )
  );
}

/** Sites differ in which characters they escape. */
function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
