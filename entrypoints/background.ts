export default defineBackground(() => {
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

  browser.runtime
    .connectNative("xyz.tolly.xeet")
    .onMessage.addListener((message, nativePort) => {
      browser.storage.session
        .get("windowId")
        .then(({ windowId }) => browser.tabs.query({ windowId }))
        .then(([tab]) => browser.tabs.sendMessage(tab.id!, message))
        .then((response) => nativePort.postMessage(response));
    });

  browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    console.log("Message Action:", message.action);
    switch (message.action) {
      case "activate":
        activate()
          .then((success) => sendResponse({ success }))
          .catch((err) => sendResponse({ success: false, reason: err }));
        break;
    }
    return true;
  });
});
