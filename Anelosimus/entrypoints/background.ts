import { handle } from "@/lib/routes";
import { actions } from "@/lib/tabs";

const HOST = "xyz.tolly.zatypota";

export type Status = { port?: number; error?: string };

export default defineBackground(() => {
  let native: chrome.runtime.Port | undefined;
  let status: Status = {};

  // The open port also keeps this service worker alive.
  function connect() {
    if (native) return;
    const port = chrome.runtime.connectNative(HOST);
    native = port;
    let fatal: string | undefined;

    port.onMessage.addListener(async (message) => {
      if (message.fatal) fatal = message.fatal;
      else if (message.listening) status = { port: message.listening };
      else {
        const response = await handle(message);
        // The host may have gone away in the meantime.
        if (native === port) port.postMessage(response);
      }
    });
    port.onDisconnect.addListener(() => {
      const crashed = status.port !== undefined;
      status = { error: fatal ?? chrome.runtime.lastError?.message ?? "zatypota quit" };
      native = undefined;
      if (crashed) setTimeout(connect, 1000);
    });
  }

  connect();
  // Either event starts the service worker, which is all we need from them.
  chrome.runtime.onStartup.addListener(connect);
  chrome.runtime.onInstalled.addListener(connect);
  // Keeps trying after a failure, for example until zatypota is installed.
  chrome.alarms.create("connect", { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener(connect);

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message.op === "status") {
      if (message.retry) connect();
      reply(status);
      return;
    }
    // A plugin asking for real input in its own tab.
    const tabId = sender.tab?.id;
    if (tabId === undefined || !Object.hasOwn(actions, message.op)) return;
    actions[message.op](tabId, message.args ?? {}).then(
      () => reply({ value: null }),
      (error) => reply({ error: error.message }),
    );
    return true; // replies later
  });
});
