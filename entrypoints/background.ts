export default defineBackground(() => {
  const resultMap: Map<number, any> = new Map();
  async function activate(): Promise<boolean> {
    const { windowId } = await chrome.storage.session.get("windowId");
    const window: chrome.windows.Window =
      windowId === undefined
        ? await browser.windows
            .create({
              url: "https://x.com/compose/post",
              type: "panel",
            })
            .then((win) =>
              browser.storage.session
                .set({ windowId: window.id })
                .then(() => win),
            )
        : await browser.windows
            .get(windowId)
            .then((_win) => browser.windows.update(windowId, { focused: true }))
            .catch((_err) =>
              // browser window no longer exists, make a new one
              browser.windows
                .create({
                  url: "https://x.com/compose/post",
                  type: "panel",
                })
                .then((win) =>
                  browser.storage.session
                    .set({ windowId: win.id })
                    .then(() => win),
                ),
            );
    console.debug(window);
    return true;
  }

  const Actions = "getPosts";

  const nativePort = browser.runtime.connectNative("xyz.tolly.xeet");
  nativePort.onMessage.addListener(
    (message: { action: typeof Actions }, _port) => {
      console.log("NATIVE", message);

      let path: string;
      switch (message.action) {
        case "getPosts":
          path = "home/";
          break;
      }
      const url = `https://x.com/${path}`;
      browser.storage.session
        .get<SessionStorage>("windowId")
        .then(({ windowId }) => browser.tabs.create({ windowId, url }))
        .then((tab) =>
          browser.scripting
            .executeScript({
              files: ["content-scripts/posts.js"],
              target: { tabId: tab.id! },
            })
            .then((result) => {
              console.log("SCRIPT RESULT", result);
              return tab;
            }),
        )
        .then((tab) => chrome.tabs.sendMessage(tab.id!, message))
        .then(() => console.log("MESSAGE SENT"));
    },
  );

  chrome.runtime.onMessage.addListener((message, sender, _sendResponse) => {
    console.log("CONTENT", message);
    if (!sender.tab) return;
    nativePort.postMessage(message);
    chrome.tabs.remove(sender.tab.id!);
  });
});
