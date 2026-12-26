import type { Wait } from "./protocol";

export const waitTimeout = ({ selector, text, url, gone }: Wait) =>
  `timed out waiting for ${gone ? "the absence of " : ""}${selector ?? text ?? url}`;

/** An error with an HTTP status, for the client to see. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The reason that a request's signal aborts with once it has been answered. */
export const ANSWERED = new Error("the request has been answered");

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits for something, unless the signal aborts first. */
export function unlessAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  // Promise.race would keep a little of every call until the signal aborts, which
  // adds up in an action that runs for days.
  return new Promise((resolve, reject) => {
    const quit = () => reject(signal.reason);
    if (signal.aborted) quit();
    signal.addEventListener("abort", quit);
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", quit));
  });
}
