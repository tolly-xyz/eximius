import { defineConfig } from "wxt";

// See https://wxt.dev/api/config.html
export default defineConfig({
  srcDir: "./Anelosimus",
  extensionApi: "chrome",
  modules: ["@wxt-dev/module-solid"],
  manifest: {
    // Pins the extension ID, which zatypota's install command relies on.
    key: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyHbO5N9vKnA7zHvzM2jl4AWtTn1EtBU1vScVr1BVxEZTKyJ1EZmHWrGk7zzfWygbtgRzYXHmTFRT0WB/ACSUkzJUwfGWh3tS86QjPxmRmLtWA0GbUkT/JJmddB/s6UZpgNRj3+r2cs2WNtPNa9KMTDpzyfyJIXyXWpQcI6RXD+vJYz7VfJGBCHeT318XCfo7zPO8ISZR0FL8SBD7VpsFok8TXi22WMmF6XdfecsFiDrruFbK5CehNcgKm04RhzkGtBRPiBQxI89cMg8FF36Abk6uJvHALu2prxirZezxnoTBMaI8m/sUkPuD32J1i7B8JMtFtmtNyGCKL/FQtPDg8wIDAQAB",
    permissions: ["alarms", "debugger", "nativeMessaging", "scripting", "tabs"],
    host_permissions: ["<all_urls>"],
    // Never add web_accessible_resources: they let sites detect the extension.
  },
});
