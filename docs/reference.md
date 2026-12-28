# zaty reference

Details that the [README](../README.md) leaves out. `zaty --help` lists every command.

## AI agents

`zaty skill` prints instructions in the [Agent Skills](https://agentskills.io)
format, which many coding agents can load. For Claude Code:

```sh
mkdir -p ~/.claude/skills/zaty && zaty skill > ~/.claude/skills/zaty/SKILL.md
```

The Nix package has the same file in `share/skills`. For Hermes Agent, add that
folder to `~/.hermes/config.yaml`:

```yaml
skills:
  external_dirs:
    - ~/.nix-profile/share/skills
```

### Passwords

A password can be piped in, so that it doesn't pass through an agent's context:

```sh
pass show example.com | zaty fill e4 --secret --submit
```

The field reads as `(filled)` in later snapshots. This prevents accidents; it
doesn't stop an agent that sets out to read the password, for instance with `eval`.

### Signing in by hand

`zaty open --headed` shows a normal window, where you can sign in yourself. The
sign-in is kept for later runs of the same profile, including headless ones.

### Prompt injection

Text on a page may try to give an agent instructions, and this browser may be signed
in to your accounts. Set `extension.sites` in the profile to limit where an agent can go.

## MCP

`zaty mcp` serves one profile over stdio. For example, add this to an MCP
host that uses `mcpServers` and has `zaty` on its PATH.

```json
{
  "mcpServers": {
    "browser": {
      "command": "zaty",
      "args": ["-p", "agent", "mcp", "--headless"]
    }
  }
}
```

The profile defaults to `ZATY_PROFILE` or `default`. The server uses the
[profile settings](#profiles) and accepts the same launch overrides as
`zaty open` (`--browser`, `--port`, `--user-data-dir`, `--headless`,
`--headed`, `--network` and browser flags after `--`). The host controls
the executable, port, data directory and flags. Use a dedicated profile.
For sign-in, use a headed window and enter credentials yourself.

- `tabs`, `navigate`, `snapshot`, `text`, `screenshot`, `wait` and `run_plugin`
  start the browser on demand. `open` and `navigate` accept explicit HTTP(S)
  URLs and `about:blank`. This guard applies to those arguments only.
  Scripts, links and plugins can still navigate. Treat page content as untrusted.
- Use `snapshot` for fresh refs like `e12`, then `click`, `hover`, `type`,
  `press`, `select`, `scroll` or `upload`. Use `dialog` for prompts and
  `use_tab` or `close_tab` to manage tabs. Screenshots are inline images.
  Text results over 512 KiB include a truncation notice.
- `upload` resolves files relative to `<profile>/uploads` in the profile data
  directory, created on demand with mode `0700`. To share a different directory,
  pass `--upload-dir DIR` to `zaty mcp`. Only regular files inside that directory
  are accepted, including when using absolute paths or following symlinks.
- `plugins` lists local actions without launching a browser. `eval` and
  `run_plugin` support `background: true` and return a job ID for `jobs`.
  Use the CLI for streaming generators. A dash in text or arguments is literal.
- `network` with `action: "start"` enables recording at launch. If a running
  browser lacks recording permission, check with the user before calling
  `open` with `network: true` and `restart: true`. Unsaved changes can be
  lost and tab numbers change. Simultaneous requests to the same URL in
  different tabs can cause incorrect attribution.

Cancellation is best effort. It stops waiting for a reply, but actions may
already have taken effect. Browser launches, restarts and shutdowns finish
independently. Cancelling a job wait leaves the job running. Use `jobs` with
`action: "cancel"` to stop the job. Disconnecting leaves the browser running.
Use `close` to quit it.

## Addresses

`zaty goto` and `zaty open` accept an absolute URL or a host with an optional port
and path. They assume HTTPS except for `localhost`, its subdomains and loopback
IPs. For example, `zaty goto localhost:3000/app` uses HTTP. To use HTTPS on
loopback, specify it explicitly as in `zaty open work https://[::1]:8443/`.

A single word after `open` names a profile. Use `zaty open http://localhost`
to open the local server without specifying a port.

## Profiles

`zaty goto`, `zaty run PLUGIN ACTION`, `zaty network start` and
`zaty network follow` start a stopped profile on demand. Listing plugins
and inspecting browser state never start a browser.

Each profile has its own browser data, port and token, so several can run at once.
Name one with `zaty open work`, then `-p work` or `ZATY_PROFILE=work`. Without a
name, it's `default`, on port 42069.

Configuration is optional, in `~/.config/zatypota/profiles/NAME.toml`:

```toml
# Always open with traffic recording enabled
network = false

[browser]
headless = true

[server]
port = 42070

[extension]
sites = ["example.com"]
```

| Setting | Description |
| --- | --- |
| `browser.executable` | path to the browser |
| `browser.user_data_dir` | browser data to use, instead of the profile's own |
| `server.port` | otherwise it gets a free one the first time, and keeps it |
| `browser.headless` | `true` for no window; `--headed` and `--headless` override it |
| `network` | `true` to always open it with `--network`, see [below](#recording-traffic) |
| `browser.flags` | list of extra browser flags |
| `extension.sites` | list of the only sites that commands may open, read or act on, such as `["example.com"]`. Includes subdomains. The browser itself can still go elsewhere. |

Everything else is in `~/.local/share/zatypota/profiles/NAME`, including the log,
which `zaty logs` prints. It has the path of each request, but not the content.

### Google Chrome

Chromium is used by default. Branded Google Chrome (which ignores
`--load-extension`) also works when selected explicitly with `--browser` or
`browser.executable`:

```sh
zaty open chrome-work --browser /usr/bin/google-chrome-stable
```

On Linux, `zaty open` registers the unpacked extension directly in the
dedicated profile's `Preferences` file (enabling Developer mode for that
profile) and launches Chrome without `--load-extension` or remote-debugging
flags. Use a dedicated profile directory; `zaty` refuses to modify an existing
personal Chrome profile or switch an existing profile between Chromium and
Chrome. On macOS, where Chrome verifies `Secure Preferences` signatures on
load, load the printed extension directory once from `chrome://extensions` with
Developer mode enabled.

## Plugins

A plugin is a JavaScript file in `~/.config/zatypota/plugins` that turns a site's
steps into one action:

```js
// @action title https://example.com/{page}  Prints a page's heading.
zaty.actions.title = async () => {
  await zaty.wait({ selector: "h1" });
  return document.querySelector("h1").innerText;
};
```

`zaty run example title page=about` opens the address in a tab of its own, runs the
function there, prints the result and closes the tab. `zaty run` lists what your
plugins can do. They can also work in a tab that's already open, or go on and print
things as they happen: [Writing plugins](plugins.md) has the details, and
`zaty run --help` prints them.

Plugins run with the extension's access, so only add ones you trust. Site-specific
code belongs in its own repo, not this one.

## Long-running commands

`zaty network follow` and some plugins' actions run until you stop them. They're
ordinary programs, so `&`, `nohup`, `timeout` and `head` work as usual:

```sh
zaty network follow /socket --type websocket > messages.jsonl &
zaty run chat listen room=17 | head -n 1    # wait for the next message
```

Results go to stdout, one JSON value per line, and everything else to stderr. Like all
commands, they exit with 124 if the time was up, and with 1 after any other error, such
as the tab or the browser closing.

### Background jobs

Use `--background` for an eval or a plugin action that returns one JSON value.
Submission prints just the ID. Generators fail with 422 before the first yield.
Run them in the foreground to stream values.

```sh
id=$(zaty eval --background 'fetch("/data.json").then(r => r.json())')
zaty jobs
zaty jobs show "$id"
zaty jobs follow "$id"               # NDJSON until terminal
zaty jobs wait "$id" --timeout 5000  # print just the terminal summary
zaty jobs result "$id"               # JSON value or the stored error
```

`zaty run --background PLUGIN ACTION NAME=-` still reads stdin. As usual,
`--tab` pins an action and `ZATY_TAB` changes its fallback tab. Once an action
uses real input, it holds that tab's mouse and keyboard until it ends.

Jobs have no default deadline. A submission's `--timeout MS` covers setup and
execution. A wait timeout exits 124 and leaves the job alone. Disconnecting
after acceptance or leaving a follow also leaves it running. Use
`zaty jobs cancel "$id"` to cancel. Plugins receive a cooperative `AbortSignal`.
For eval, cancellation prevents dispatch during setup and stops waiting after
dispatch. JavaScript may continue and side effects can persist. Closing the tab
or replacing its document during execution fails the job with 409.

## HTTP API

The commands are a thin layer over this. Other clients can get the address and
token from `eval "$(zaty env)"`:

```sh
curl -H "Authorization: Bearer $ZATY_TOKEN" $ZATY_URL/tabs
```

or leave both to `zaty call GET /tabs`. Bodies are JSON objects, and errors look
like `{"error": "…", "status": 404}`. Foreground browser requests accept
`?timeout=MS` (1–600000, default 30000).

Each host allows 128 active browser requests, including open streams. If all
slots are in use, new browser requests return 503 before reaching the extension.
Close an idle stream or wait for a request to finish before retrying.

`POST /tabs/ID/wait` uses the full request timeout. If the condition is still
unmet, the server returns 504 and `zaty wait` exits with status 124.

`POST /tabs/ID/eval` always has a deadline (default 30000 ms, up to 600000 ms);
use [background jobs](#jobs-api) for indefinite execution. Timing out or
disconnecting prevents dispatch during setup and stops waiting after dispatch,
discarding any late result without interrupting unrelated work in the tab.
JavaScript already dispatched to the page may continue running and side effects
may still occur.

`ID` is a tab's number, or `current`. A `target` is a ref or a CSS selector.

| Request | Body or query |
| --- | --- |
| `GET /tabs` | |
| `POST /tabs` | `url` and optional `capture` filter. Opens a new window and selects the tab |
| `GET`, `DELETE /tabs/ID` | |
| `POST /tabs/ID/use` | makes it the current tab |
| `POST /tabs/ID/navigate` | `url`, or `to`: `back`, `forward`, `reload` |
| `GET /tabs/ID/snapshot` | `?target=`, `?find=` |
| `GET /tabs/ID/text` | `?target=` |
| `GET /tabs/ID/screenshot` | `?format=png` or `jpeg` |
| `POST /tabs/ID/click` | `target` or `x`, `y`; `button`: `left`, `right`; `count`: 1, 2 |
| `POST /tabs/ID/hover` | `target` or `x`, `y` |
| `POST /tabs/ID/type` | `text`; `target`, `clear`, `submit`, `secret` |
| `POST /tabs/ID/press` | `key`, such as `Control+Enter` |
| `POST /tabs/ID/select` | `target`, `option` |
| `POST /tabs/ID/upload` | `target`, `files`: absolute paths |
| `POST /tabs/ID/scroll` | `dx`, `dy`; `target` |
| `POST /tabs/ID/wait` | `text`, `selector`, `url`; `gone` to invert |
| `GET /tabs/ID/dialog` | |
| `POST /tabs/ID/dialog` | `accept`: `true` or `false`; `text` |
| `POST /tabs/ID/eval` | `expression`; `world`: `isolated` or `main` |
| `POST /tabs/ID/network` | starts recording; `match`: part of a URL, `types`: a list |
| `GET /tabs/ID/network` | lists what was recorded; `?after=N` for newer, `?id=N` for one in full |
| `GET /tabs/ID/network?follow` | everything in full as it comes, recorded separately; `&match=`, `&types=a,b` |
| `DELETE /tabs/ID/network` | stops recording |
| `POST /tabs/ID/detach` | lets go of the tab |
| `GET /plugins` | what the plugins can do |
| `POST /plugins/NAME/ACTION` | the action's arguments; `?tab=ID` for a certain tab, `?log` for what it logs |

`?follow`, `?log` and actions that yield are answered in `application/x-ndjson`, for as
long as you stay connected and without a time limit unless you set one. Each line is a
`{"value": …}` or `{"log": "…"}`, or empty as a sign of life. If something goes wrong on
the way, the last one is an error like the above.

### Jobs API

`POST /jobs` accepts either of these bodies and returns a pending summary (200).
Optional `?timeout=MS` sets the execution deadline. Tab IDs are strings.
Eval defaults to the current tab and isolated world. A plugin accepts optional
`tab` or fallback `current` and defaults to empty arguments.

```json
{"kind":"eval","tab":"current","expression":"document.title","world":"isolated"}
```

```json
{"kind":"plugin","plugin":"chat","action":"send","args":{"room":"17","text":"hi"}}
```

| Request | Response |
| --- | --- |
| `GET /jobs` | Summary array with IDs, kind, label, state, known tab, Unix millisecond timestamps and error status only |
| `GET /jobs/ID` | Summary plus the stored error on failure |
| `GET /jobs/ID/follow` | NDJSON `{"job": …}` summaries from the current snapshot through completion, with blank heartbeats |
| `GET /jobs/ID/result` | JSON value on success, original HTTP error on failure, 409 while active or cancelled |
| `POST /jobs/ID/cancel` | Updated detail, unchanged if already terminal |

Setup is `pending`. The tab ID can appear before execution becomes `running`.
The final state is `succeeded`, `failed` or `cancelled`. A failed result with
status 504 makes `zaty jobs result` exit 124. Errors and results can be sensitive.

Each authenticated profile allows 16 active jobs (429 when full) and retains
up to 100 jobs, 4 MiB per output (413 if larger) and 32 MiB total. The oldest
completed jobs go first. Jobs live in memory. A host disconnect or restart
clears them, and unknown or evicted IDs return 404.

### Recording traffic

> **Avoid following or recording two tabs at once if they may request the same URL.**
> Zaty matches tab information from the extension to responses in Chromium's network
> log. If two tabs request the same URL at about the same time and the responses
> look alike, a stream or saved recording can silently include the other tab's
> response body. This can happen even if you follow only one tab. If attribution
> matters, close other tabs that might make the same requests.

`network` only works in a browser that was opened for it, because that has
[a cost](#what-pages-can-see). `zaty open --network` does that. `zaty network start` and
`follow` do it too if the browser isn't open yet.
If it is, they ask before they restart it, or fail if there's nobody to ask. Its tabs
open again, with their history and sign-ins. `zaty open --restart` goes back to a browser
that doesn't record, in the same way. Over HTTP, `network` answers with a 409 until then.

Even then, nothing is recorded until it's started, and then only the types asked for:
`fetch` (including XHR), `websocket` and `eventsource` by default. The others are
`document`, `stylesheet`, `image`, `media`, `font`, `script`, `other` and `all`.
It covers responses whose request comes after that, and all further messages, also of
connections that were already open. The last 200 responses and 1000 messages are kept,
and reading them doesn't remove them. If something can't be recorded, its entry says so
in `missing`.

Full entries include `type`, `url` and `body`. Responses include `method` and `status`.
Messages include `direction` (`sent` or `received`). A binary body has `base64: true`.

Each tab has one saved recording. Starting again replaces it and resets its
entry numbers. Pass the last number you read as `?after=N` to get newer entries.
The response's `missing` count tells you how many have already been evicted.

Each `?follow` request has its own filters and queue. Closing it leaves other
followers and the saved recording alone. A slow follower gets a log line with
the number of entries it missed when its queue exceeds roughly 50 MB.

To record from the first request, use `zaty open URL --capture`. This enables
`--network` and starts a saved recording before navigating. Add `--match /api` or
`--type document,fetch` to choose what to keep. Include `document` for the initial HTML.

Over HTTP, send `POST /tabs` with the URL and a `capture` object. Use `{}` for
the default filter. The response is the usual tab. Read the recording with
`GET /tabs/ID/network` using the returned id.

```json
{"url":"https://example.com/","capture":{"types":["document","fetch","websocket"]}}
```

To observe an action on an existing tab, wait for the HTTP 200 headers from
`GET /tabs/ID/network?follow` before issuing the command. The headers confirm
the stream is ready even if no traffic has arrived. With the Rust client,
await `follow` before performing the action.

Traffic comes from Chromium's own log of it, which only starts with the browser. Zaty throws
away what nobody asked for, and never saves any of it. What a page finds in its memory
or in its service worker's storage doesn't cross the network, so it isn't recorded. What
a site's shared and service workers do is recorded for all of its tabs.

If the host falls too far behind on tab information, it stops all captures
and discards saved recordings to avoid matching responses with incomplete data.
Other commands keep working. Use `zaty open --network --restart` to record again.

If Chromium ever changes that log, or restarts part of itself, recording stops with an
error, and the rest goes on working. The log needs `mkfifo`, which Linux and macOS
have. It also needs the flag `--test-type`, or Chromium would show a warning that moves
pages down. That flag hides its warnings about your own `--` flags too.

```sh
zaty network start /api --type fetch,websocket
zaty reload
zaty network show              # one line each, with a number
zaty network show 12           # the whole body of number 12
zaty network show --after 12   # only what's newer
zaty network follow /api       # each in full as it comes, until you stop it
```

Snapshots and clicks only cover the top frame: they don't reach into iframes.

## What pages can see

`test/e2e.mjs` checks, headed and headless, that a page sees none of these:

- `navigator.webdriver`, new globals or DOM changes
- synthetic events: input is trusted, with real key events
- a hidden or unfocused page, or clicks at impossible screen coordinates
- the debugger: its `Debugger` and `Runtime` domains stay off, and so does its banner
- `HeadlessChrome` in the user agent, or a headless screen size
- the server's port: requests from pages get a dropped connection, like a closed port

The extension exposes nothing to pages, and has a different ID in every profile.

What can still give you away:

- **Behavior.** Clicks are in the exact center of the element and typing is instant. Servers also see
  how often you act, and when.
- **The browser.** Chromium names itself in its brand list, and is rarer than Chrome.
  `--user-agent` doesn't change that list, so the two would disagree. On Linux, you can
  use branded [Google Chrome](#google-chrome) on a dedicated profile to avoid this.
- **Headless graphics**, which may differ from those of a normal window.
- **Opening it with `--network`.** The extension then watches responses like an ad blocker
  does, and requests take a detour. In about 1 of 50 cases, that changes the order of two
  events that a page can compare. It makes no difference whether you're recording.
- **`eval --main`** runs among the page's own scripts.
- **Characters a US keyboard lacks** arrive without key events, as if from an IME.

## Security

Anyone with a profile's token controls every site it's signed in to. The token is
readable only by you. The server listens only on 127.0.0.1, and drops requests that
come from web pages.

## Rust client

The `zatypota-client` crate exports the generated client and shares payload
types with the host via `zatypota-api`. Only the build tools need Progenitor.
Use `Client::local` to connect with a profile's token.

```rust
use zatypota_client::Client;

async fn list(port: u16, token: &str) -> Result<(), Box<dyn std::error::Error>> {
    let client = Client::local(port, token)?;
    for tab in client.tabs(None).await?.iter() {
        println!("{}  {:?}", tab.id, tab.title);
    }
    Ok(())
}
```

The optional timeout is in milliseconds. Use `follow` for network events,
`plugin_stream` for actions that log or yield, and `follow_job` for job summaries.
Each exposes an asynchronous stream of JSON records.
Dropping a stream ends the subscription. Dropping a request
stops waiting for its reply. JavaScript already executing in a page can continue.

## Development

```sh
npm ci
npm run codegen
npm run check
ZATY="$PWD/target/debug/zaty" HEADLESS=1 npm run test:e2e
```

`nix develop` provides the toolchain and Chromium. `npm run check` builds
the extension, checks TypeScript, runs the Rust tests, exercises the packaged
scripts with simulated browser events and tests both binaries against a simulated
native port. `npm run test:e2e` uses real Chromium and
defaults to the release build. Set `BROWSER` to choose its executable.

`npm run codegen` regenerates `Anelosimus/lib/protocol.ts`, `openapi.json` and
`crates/client/src/generated.rs` from the Rust payloads and `xtask/src/routes.txt`.
Commit those outputs. Rebuild the embedded extension with `npm run build:extension`
before running `cargo build` after a TypeScript change.
