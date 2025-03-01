import { defineConfig } from "wxt";

// See https://wxt.dev/api/config.html
export default defineConfig({
  srcDir: "./Anelosimus",
  extensionApi: "chrome",
  modules: ["@wxt-dev/module-solid"],
  manifest: {
    permissions: ["nativeMessaging", "scripting", "storage"],
    host_permissions: ["https://x.com/*"],
  },
  runner: {
    chromiumArgs: ["--user-data-dir=./chrome-profile"],
    chromiumPref: {
      extensions: {
        pinned_extensions: ["iifbbemnpfdgmmlckgpcbhhoamokdgmi"],
      },
      profile: {
        ephemeral_mode: true,
      },
    },
  },
});
