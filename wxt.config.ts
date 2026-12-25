import { defineConfig } from "wxt";

// See https://wxt.dev/api/config.html
export default defineConfig({
  srcDir: "./Anelosimus",
  extensionApi: "chrome",
  modules: ["@wxt-dev/module-solid"],
  manifest: {
    // zaty adds a random `key` to each profile's copy, so that no two share an ID, and
    // `webRequest` if it's opened to record traffic.
    permissions: ["alarms", "debugger", "nativeMessaging", "scripting", "storage", "tabs"],
    host_permissions: ["<all_urls>"],
    // Never add web_accessible_resources: they let sites detect the extension.
  },
});
