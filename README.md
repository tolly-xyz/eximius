# zatypota

> “The [*Zatypota*] wasp completely hijacks the [*Anelosimus*] spider’s behaviour and
> brain and makes it do something it would never do…”
>
> — Samantha Straus, [UBC News](https://news.ubc.ca/2018/11/newly-discovered-wasp-turns-social-spiders-into-zombies/)

zatypota is a tool for controlling a Chromium browser from the command line, from an
AI agent or over HTTP. It is built to be hard for websites to detect. The program is
called `zaty`.

It can be used to automate sites that have no API, or whose API is too limited.

## What it does

- Opens pages, reads them, clicks, types, uploads files and takes screenshots.
- Sends real mouse and keyboard input, not events made by scripts.
- Runs with a window or headless.
- Keeps separate profiles, each with its own cookies and sign-ins. Several can run at
  the same time.
- Lets you pipe in passwords, so that an AI agent doesn't need to see them.
- Records network traffic, including WebSocket messages. This is off unless you ask
  for it, because it makes the browser easier to detect.
- Runs plugins: JavaScript files that turn a series of steps on a site into one
  command.

No tool is undetectable. See [what sites can still detect](docs/reference.md#what-pages-can-see).

## Install

It runs on Linux. It should also run on macOS, but that hasn't been tested.

With Nix, on Linux. This includes Chromium:

```sh
nix profile add git+ssh://git@github.com/tolly-xyz/eximius
```

To build from source, install Chromium, stable Rust, Node.js 24 and npm.

```sh
git clone git@github.com:tolly-xyz/eximius.git
cd eximius
npm ci
npm run build
install -Dm755 -t ~/.local/bin target/release/zaty target/release/zaty-server
```

Keep `zaty` and `zaty-server` together so the CLI can find the native host.
Make sure `~/.local/bin` is on your `PATH`.

If `zaty` can't find Chromium, pass `--browser PATH`. Branded Google Chrome also
works on Linux on dedicated profiles (`zaty open --browser /usr/bin/google-chrome-stable`);
see [the reference](docs/reference.md#google-chrome) for details.

## Usage

```sh
zaty open                  # start a browser in the background
zaty goto example.com
zaty snapshot              # outline of the page, with refs such as [e12]
zaty click e12
zaty close
```

`zaty --help` lists all commands.

For agents with an MCP client, run [`zaty mcp`](docs/reference.md#mcp) over stdio.

To teach an AI agent to use it, save the output of `zaty skill` as a skill:

```sh
mkdir -p ~/.claude/skills/zaty && zaty skill > ~/.claude/skills/zaty/SKILL.md
```

## How it works

```
zaty command, or any HTTP client
        |  HTTP, on 127.0.0.1 only
zaty server
        |  native messaging
browser extension
        |  Chrome debugger and extension APIs
web page
```

1. `zaty open` starts Chromium as an ordinary process and has it load the zaty
   extension. It doesn't use a remote debugging port or WebDriver.
2. The extension opens a native messaging port. Chromium starts `zaty-server`
   using the native host manifest that `zaty open` installed in this profile.
3. The server listens on loopback and authenticates requests with a profile token.
   It validates commands before forwarding them to the extension.
4. The extension checks the live tab and the profile's allowed sites, then runs
   the command and sends back the result.

The CLI and native host are separate Rust programs. The CLI uses the same
[async Rust client](crates/client) available to other applications. The
[HTTP API](openapi.json) also works with curl. The extension lives in
[Anelosimus](Anelosimus) and is written in TypeScript.

## Security

Anyone who has a profile's token can control every site that the profile is signed
in to. Only your user account can read the token.

## More

- [Reference](docs/reference.md): profiles, plugins, the HTTP API, recording traffic,
  what sites can detect, and development.
- [Writing plugins](docs/plugins.md)
