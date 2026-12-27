import { cancelAll, handle } from "@/lib/routes";
import { input } from "@/lib/runs";
import { actions } from "@/lib/tabs";
import { connected, disconnected, receive } from "@/lib/traffic";

const HOST = "xyz.tolly.zatypota";

export default defineBackground(() => {
  let native: chrome.runtime.Port | undefined;
  let listening = false;

  // The open port also keeps this service worker alive.
  function connect() {
    if (native) return;
    const port = chrome.runtime.connectNative(HOST);
    native = port;

    port.onMessage.addListener(async (message) => {
      if (message.traffic) receive(message.traffic);
      else if (message.listening) {
        listening = true;
        connected(port, message.listening, message.push);
      } else {
        const response = await handle(message, (tabId, running) => {
          if (native === port) port.postMessage({ id: message.id, progress: { tabId, running } });
        });
        // The host may have gone away in the meantime.
        if (!response || native !== port) return;
        try {
          port.postMessage(response);
        } catch (error) {
          const body = JSON.stringify({ error: `the result can't be sent: ${(error as Error).message}` });
          port.postMessage({ id: response.id, status: 500, type: "application/json", body: `${body}\n` });
        }
      }
    });
    port.onDisconnect.addListener(() => {
      const crashed = listening;
      listening = false;
      native = undefined;
      disconnected();
      cancelAll();
      if (crashed) setTimeout(connect, 1000);
    });
  }

  connect();
  // Either event starts the service worker, which is all we need from them.
  chrome.runtime.onStartup.addListener(connect);
  chrome.runtime.onInstalled.addListener(connect);
  // Keeps trying after a failure.
  chrome.alarms.create("connect", { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener(connect);

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    // A plugin asking for what only we can give it.
    const tabId = sender.tab?.id;
    const { op, args = {}, who } = message;
    if (tabId === undefined || !who || !Object.hasOwn(actions, op)) return;
    const answer = input(tabId, who, () => actions[op](tabId, args));
    answer.then(
      (value) => reply({ value: value ?? null }),
      (error) => reply({ error: error.message }),
    );
    return true; // replies later
  });
});
