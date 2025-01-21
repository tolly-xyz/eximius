import { defineConfig } from "wxt";

// See https://wxt.dev/api/config.html
export default defineConfig({
  extensionApi: "chrome",
  modules: ["@wxt-dev/module-solid"],
  manifest: {
    permissions: ["nativeMessaging", "scripting", "storage"],
    host_permissions: ["https://x.com/compose/post"],
  },
  runner: {
    chromiumArgs: ["--user-data-dir=./chrome-profile"],
  },
});
