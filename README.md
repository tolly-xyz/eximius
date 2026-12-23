# eximius

Drive a browser over HTTP, through its native messaging protocol.

- **eximius** is a Chromium extension. It holds all the browser logic.
- **zatypota** is an HTTP server that the extension starts and talks to.
- **xeet** is a command-line client for X, and an example of what you can build.

```
xeet / curl / agent ──HTTP──> zatypota ──native messaging──> eximius ──> page
```

Linux and macOS only.

## Setup

You need Zig 0.17, Bun, and Chromium or Chrome for Testing. (Regular Chrome
ignores `--load-extension`; there, load `.output/chrome-mv3` by hand from
`chrome://extensions`.)

```sh
bun install
bun run browser    # builds, then starts $BROWSER (chromium) with ./chrome-profile
```

To use another profile, register zatypota with it and start the browser yourself:

```sh
bun run build
zig-out/bin/zatypota install --user-data-dir DIR    # or no flag, for installed browsers
chromium --user-data-dir=DIR --load-extension=$PWD/.output/chrome-mv3 --silent-debugger-extension-api
```

The extension's popup says whether it's connected, and why not. Each running
browser needs its own port: set `ZATYPOTA_PORT` for the browser and its clients.
If the browser runs with a different `HOME` than your shell, as sandboxed
packages can, set `ZATYPOTA_CONFIG_DIR` for both.

## xeet

Log in to X in that browser once, then:

```sh
xeet post "hello"
echo "hello" | xeet post -
xeet timeline
```

## HTTP API

```sh
curl -H "Authorization: Bearer $(zatypota token)" http://127.0.0.1:42069/tabs
```

Bodies are JSON objects. Errors look like `{"error": "…"}`. Add `?timeout=MS` to
any request (default 30000).

| Request | Body or query | |
| --- | --- | --- |
| `GET /tabs` | | list tabs |
| `POST /tabs` | `url` | open a page in its own unfocused window |
| `GET /tabs/ID` | | |
| `DELETE /tabs/ID` | | close |
| `POST /tabs/ID/navigate` | `url`, or `to`: `back`, `forward`, `reload` | |
| `GET /tabs/ID/snapshot` | | outline of the page, with refs like `[e12]` |
| `GET /tabs/ID/text` | `?selector=` or `?ref=` | |
| `GET /tabs/ID/screenshot` | `?format=png` or `jpeg` | |
| `POST /tabs/ID/click` | `ref` or `selector` | |
| `POST /tabs/ID/type` | `text`, and optionally `ref` or `selector`, `clear` | |
| `POST /tabs/ID/press` | `key`, such as `Control+Enter` | |
| `POST /tabs/ID/scroll` | `dx`, `dy`, and optionally `ref` or `selector` | |
| `POST /tabs/ID/wait` | `selector`, `text`, `url`; `gone` to invert | |
| `POST /tabs/ID/eval` | `expression`, `world`: `isolated` (default) or `main` | |
| `POST /tabs/ID/network` | `match`: part of a URL | start recording responses |
| `GET /tabs/ID/network` | | responses since the last call |
| `DELETE /tabs/ID/network` | | stop recording |
| `POST /tabs/ID/detach` | | detach the debugger |
| `POST /plugins/NAME/ACTION` | the action's arguments; `?keep` leaves its tab open | |

Only the top frame is covered: snapshots and clicks don't reach into iframes.

## Plugins

A plugin is one JavaScript file in the extension's `plugins/` directory. It stays
in the browser, so only the call and its result cross the native bridge.

```js
// @action title https://example.com/{page}

eximius.actions.title = async ({ page }) => {
  await eximius.wait({ selector: "h1" });
  return { page, title: document.querySelector("h1").innerText };
};
```

`POST /plugins/example/title` with `{"page": "about"}` opens the URL, runs the
function, closes the tab and returns the result. Plugins can use the DOM and:

- `eximius.click`, `type`, `press`, `scroll`, `wait`: same arguments as over HTTP
- `eximius.find`, `text`, `snapshot`, `sleep`

Put your files in `Anelosimus/public/plugins/` and build. You can also edit them
in `.output/chrome-mv3/plugins/` and call them again without reloading, but the
next build overwrites that copy.

## What pages can see

`test/e2e.mjs` checks that a page sees none of these:

- `navigator.webdriver`, new globals or DOM changes
- synthetic events: input is trusted, with real key events
- a hidden or unfocused page, or clicks at impossible screen coordinates
- the debugger: the `Debugger` and `Runtime` domains stay off
- zatypota's port: requests from pages get a dropped connection, like a closed port

What can still give you away:

- **The debugger banner.** It makes the toolbar measurably taller. Start the
  browser with `--silent-debugger-extension-api`, as `bun run browser` does.
- **Behavior.** Clicks land dead center and typing is instant. Servers also see
  how often you act, and when.
- **`eval` with `world: "main"`** runs among the page's own scripts.
- **Characters a US keyboard lacks** arrive without key events, as if from an IME.
- **`wxt` dev builds**, which add resources that pages can look for.

## Security

Anyone with the token controls every site you're logged in to. It's stored in
`~/.config/eximius/token`, readable only by you. zatypota listens only on
127.0.0.1 and drops requests that come from web pages. Plugins run with the
extension's access, so only add ones you trust.

## Development

```sh
bun run check       # types and unit tests
bun run test:e2e    # a real browser against a fake X; needs openssl
```
