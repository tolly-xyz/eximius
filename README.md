# zatypota

Drive a browser over HTTP, through its native messaging protocol.

*Zatypota* is a wasp whose larva rides on the social spider *Anelosimus eximius*
and takes control of it. Here, `Zatypota/` is an HTTP server and `Anelosimus/` is
the Chromium extension that starts it. The extension holds all the browser logic.

```
curl / agent / client ──HTTP──> zaty ──native messaging──> extension ──> page
```

Linux and macOS only.

## Setup

You need Zig 0.17, Bun, and a Chromium-based browser. Chromium and Microsoft Edge
are tested. Google Chrome ignores `--load-extension`; there, load
`.output/chrome-mv3` by hand from `chrome://extensions`, once per profile.

```sh
bun install
bun run browser    # builds, then starts $BROWSER (chromium) with ./chrome-profile
```

To use another profile, register zatypota with it and start the browser yourself:

```sh
bun run build
zig-out/bin/zaty install --user-data-dir DIR    # or no flag, for installed browsers
chromium --user-data-dir=DIR --load-extension=$PWD/.output/chrome-mv3 --silent-debugger-extension-api
```

The extension's popup says whether it's connected, and why not. Each running
browser needs its own port: set `ZATY_PORT` for the browser and its clients.
If the browser runs with a different `HOME` than your shell, as sandboxed
packages can, set `ZATY_CONFIG_DIR` for both.

## HTTP API

```sh
curl -H "Authorization: Bearer $(zaty token)" http://127.0.0.1:42069/tabs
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

zaty.actions.title = async ({ page }) => {
  await zaty.wait({ selector: "h1" });
  return { page, title: document.querySelector("h1").innerText };
};
```

`POST /plugins/example/title` with `{"page": "about"}` opens the URL, runs the
function, closes the tab and returns the result. Plugins can use the DOM and:

- `zaty.click`, `type`, `press`, `scroll`, `wait`: same arguments as over HTTP
- `zaty.find`, `text`, `snapshot`, `sleep`

Put your files in `Anelosimus/public/plugins/`, which git ignores, and build.
Site-specific code belongs in its own repo, not this one. You can also edit plugins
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
`~/.config/zatypota/token`, readable only by you. zatypota listens only on
127.0.0.1 and drops requests that come from web pages. Plugins run with the
extension's access, so only add ones you trust.

## Development

```sh
bun run check       # types and unit tests
bun run test:e2e    # drives a real browser
```
