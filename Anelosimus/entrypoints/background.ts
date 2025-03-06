export default defineBackground(() => {
  // using --load-extension triggers onInstalled instead of onStartup
  chrome.runtime.onInstalled.addListener(() => {
    console.log("ON STARTUP");
    const resultMap: Map<string, any> = new Map();

    const nativePort = browser.runtime.connectNative("xyz.tolly.zatypota");
    nativePort.onMessage.addListener((message, port) => {
      console.log("NATIVE", message);

      let path: string;
      switch (message.action) {
        case "getPosts":
          path = "home/";
          break;
        default:
          port.postMessage({
            id: message.id,
            error: true,
            data: "Invalid Action",
          });
          return;
      }
      const url = `https://x.com/${path}`;
      browser.windows
        .getCurrent()
        .then((window) => browser.tabs.create({ windowId: window.id, url }))
        .then((tab) =>
          browser.scripting
            .executeScript({
              files: ["content-scripts/posts.js"],
              target: { tabId: tab.id! },
              injectImmediately: true,
            })
            .then((_result) => tab),
        )
        .then((tab) => chrome.tabs.sendMessage(tab.id!, message))
        .then(() => console.log("MESSAGE SENT"));
    });

    chrome.runtime.onMessage.addListener((message, sender, _sendResponse) => {
      console.log("CONTENT", JSON.stringify(message).length, message);
      if (!sender.tab) {
        nativePort.postMessage({ foo: "BAR" });
        return;
      }
      chrome.tabs.remove(sender.tab.id!);
      resultMap.set(message.id, message.data);
      nativePort.postMessage(message);
    });
  });
});
