// Drives a real browser with zaty. Needs a build (or $ZATY), Chromium (or
// $BROWSER) and, unless HEADLESS is set, a display or xvfb-run. Given a regular
// expression, it only runs the tests whose names match.
import { connect as connectMcp } from "./mcp.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createDeflateRaw } from "node:zlib";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const zatyPath = process.env.ZATY ?? join(root, "target/release/zaty");
const headless = Boolean(process.env.HEADLESS);
const dir = mkdtempSync(join(tmpdir(), "zaty-e2e-"));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const listen = (server) =>
  new Promise((done) => server.listen(0, "127.0.0.1", () => done(server.address().port)));
const freePort = async () => {
  const server = createServer();
  const port = await listen(server);
  await new Promise((done) => server.close(done));
  return port;
};

const port = await freePort();
const closed = await freePort();
const env = {
  ...process.env,
  XDG_CONFIG_HOME: join(dir, "config"),
  XDG_DATA_HOME: join(dir, "data"),
  ZATY_PROFILE: "main",
};
const config = join(dir, "config/zatypota");
const data = join(dir, "data/zatypota/profiles");
const profile = (name, { port, headless: h = headless, browser = process.env.BROWSER, sites } = {}) => {
  const lines = ["[browser]", `headless = ${h}`];
  if (browser) lines.push(`executable = ${JSON.stringify(browser)}`);
  if (process.env.BROWSER_FLAGS) lines.push(`flags = ${JSON.stringify(process.env.BROWSER_FLAGS.split(" "))}`);
  if (port !== undefined) lines.push("", "[server]", `port = ${port}`);
  if (sites !== undefined) lines.push("", "[extension]", `sites = ${JSON.stringify(sites)}`);
  writeFileSync(join(config, `profiles/${name}.toml`), lines.join("\n") + "\n");
};
mkdirSync(join(config, "profiles"), { recursive: true });
mkdirSync(join(config, "plugins"));
profile("main", { port });
const reports = [];
const site = createServer(async (req, res) => {
  if (req.url === "/ports") return res.end(JSON.stringify({ host: port, closed }));
  if (req.url === "/report") {
    let body = "";
    for await (const chunk of req) body += chunk;
    reports.push(JSON.parse(body));
    return res.end();
  }
  if (req.url === "/moved") return res.writeHead(302, { location: `${home}/signin` }).end();
  if (req.url === "/data.json") {
    res.setHeader("content-type", "application/json");
    return res.end('{"answer":42}');
  }
  if (req.url === "/events") {
    res.setHeader("content-type", "text/event-stream");
    return res.write("event: price\ndata: 101\n\n"); // and stays open
  }
  res.setHeader("content-type", "text/html");
  if (req.url === "/live")
    return res.end(`<title>live</title><script>
      new EventSource("/events");
      const socket = new WebSocket("ws://" + location.host + "/socket");
      socket.onopen = () => socket.send("from page");
      socket.onmessage = ({ data }) => { if (data === "last") document.title = "done"; };
    </script>`);
  if (req.url === "/long") return res.end("é".repeat(1_500_000));
  if (req.url === "/child") return res.end(`<script>parent.postMessage("hi", "*")</script>`);
  if (req.url === "/frames") // which comes first, a frame's message or its load event?
    return res.end(`<body><script>(async () => {
      fetch("/long");
      new WebSocket("ws://" + location.host + "/packed");
      window.early = 0;
      for (let i = 0; i < 40; i++) {
        const frame = document.createElement("iframe");
        let seen = "";
        await new Promise((done) => {
          const add = (what) => { seen += what; if (seen.length === 2) done(); };
          onmessage = () => add("m");
          frame.onload = () => add("l");
          frame.src = "/child";
          document.body.append(frame);
        });
        early += seen === "ml";
        frame.remove();
      }
      document.title = "done";
    })()</script>`);
  if (req.url === "/troubled") // it has errors of its own, and would notice others
    return res.end(`<title>fine</title><button id=slow onclick="setTimeout(() =>
        fetch('/report', { method: 'POST', body: '&quot;sent late&quot;' }), 1500)">Send</button>
      <button id=ask onclick="confirm('Sure?')">Ask</button><input id=field><script>
      window.noticed = [];
      const own = "the page's own";
      for (const type of ["error", "unhandledrejection"])
        addEventListener(type, (event) => event.error?.message === own || noticed.push(type), true);
      for (const name of ["log", "info", "warn", "error", "debug"]) console[name] = () => noticed.push(name);
      setInterval(() => { throw new Error(own); }, 20);
    </script>`);
  if (req.url === "/observer") return res.end(readFileSync(join(root, "test/observer.html")));
  res.end(`<title>${req.url}</title><h1>Hello ${req.url}</h1>
    <label>Name <input id=name value=old></label>
    <textarea id=chat aria-label=Chat onkeydown="if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); window.sentChat = this.value; }"></textarea>
    <button onclick="document.title = 'clicked ' + document.querySelector('#name').value">Go</button>
    <div style="position: relative; width: 100px"><button id=under>Under</button>
    <div style="position: absolute; inset: 0; background: red">cover</div></div>
    <button onclick="fetch('/data.json')">Fetch</button>
    <button onclick="document.title = 'said ' + confirm('Sure?')">Ask</button>
    <button ondblclick="document.title = 'double'" oncontextmenu="document.title = 'right'">Mouse</button>
    <p id=hover onmouseenter="document.title = 'hovered'">Hover me</p>
    <a href="/next">Next</a> <a href="/popup" target=_blank rel=opener>Popup</a>
    <form onsubmit="document.title = 'signed in as ' + document.querySelector('#user').value; return false">
      <input id=user aria-label=User><input id=pass type=password aria-label=Password><button hidden></button></form>
    <select aria-label=Color onchange="document.title = event.isTrusted + ' ' + this.value">
      <option value=r>Red<option value=g disabled>Green<option value=b>Blue</select>
    <input type=file aria-label=File onchange="this.files[0].text().then((t) => (document.title = event.isTrusted + ' ' + t))"><p hidden>secret</p>
    <script>const pageVariable = 7</script><div style="height: 5000px">`);
});
// Just enough of a WebSocket server. /socket?N sends N numbered messages, and
// /packed sends compressed ones that refer to each other.
site.on("upgrade", (req, socket) => {
  const accept = createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${
    req.url === "/packed" ? "Sec-WebSocket-Extensions: permessage-deflate\r\n" : ""}\r\n`);
  socket.on("error", () => {});
  if (req.url === "/packed") {
    const packer = createDeflateRaw();
    packer.on("data", (data) => {
      const end = data.length - 4; // which always is an empty block
      socket.write(Buffer.concat([Buffer.from([0xc1, end]), data.subarray(0, end)]));
    });
    const text = "the same text again and again";
    return packer.write(text, () => packer.flush(constants.Z_SYNC_FLUSH, () => {
      packer.write(text);
      packer.flush(constants.Z_SYNC_FLUSH);
    }));
  }
  const send = (opcode, data) => socket.write(Buffer.from([0x80 | opcode, data.length, ...Buffer.from(data)]));
  const count = Number(req.url.split("?")[1] ?? 0);
  for (let i = 0; i < count; i++) send(1, `n${i}`);
  send(2, [0, 255]);
  send(1, "last");
});
const home = `http://127.0.0.1:${await listen(site)}`;

/** Runs zaty, and returns what it prints. Fails if it does. */
const runWith = (program, input, ...args) =>
  new Promise((done, fail) => {
    const child = execFile(program, args, { env }, (error, stdout, stderr) =>
      error ? fail(new Error(stderr.trim() || error.message)) : done(stdout.trimEnd()));
    child.stdin.on("error", () => {}); // it may exit without reading
    child.stdin.end(input);
  });
const zatyWith = (input, ...args) => runWith(zatyPath, input, ...args);
const zaty = (...args) => zatyWith("", ...args);
/** Runs a shell command, and says everything about how it went. */
const shell = (command, extra) =>
  new Promise((done) => {
    execFile("sh", ["-c", command], { env: { ...env, ...extra, zaty: zatyPath } }, (error, stdout, stderr) =>
      done({ code: error?.code ?? 0, out: stdout.trimEnd(), err: stderr.trimEnd() }));
  });
/** Waits for something to become true. */
async function until(what, test) {
  for (let i = 0; i < 100; i++) {
    if (await test()) return;
    await sleep(50);
  }
  assert.fail(`waited 5 seconds for ${what}`);
}
let token;

async function api(method, path, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headers },
    body: body && JSON.stringify(body),
  });
  const type = response.headers.get("content-type");
  const data = type === "application/json" ? await response.json()
    : /text|ndjson/.test(type) ? await response.text() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, data };
}
const ok = async (...args) => {
  const { status, data } = await api(...args);
  assert.equal(status, 200, `${args[0]} ${args[1]}: ${JSON.stringify(data)}`);
  return data;
};
/** Sends exact headers, which fetch() won't, and returns everything received. */
const raw = (...lines) =>
  new Promise((done) => {
    let received = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(`${lines.join("\r\n")}\r\n\r\n`));
    socket.on("data", (chunk) => (received += chunk));
    socket.on("error", () => {});
    socket.on("close", () => done(received));
  });
const plugin = "e2e";
/** Installs a plugin for the length of a test. */
async function withPlugin(source, test) {
  const file = join(config, `plugins/${plugin}.js`);
  try {
    writeFileSync(file, source);
    await test((source) => writeFileSync(file, source));
  } finally {
    rmSync(file, { force: true });
  }
}

const tests = {
  async "MCP drives Chromium over stdio"() {
    profile("agent", {port:await freePort()});
    const { request, call, end } = connectMcp(zatyPath, env, "-p", "agent");
    try {
      await request("initialize", {protocolVersion:"2025-06-18"});
      assert.ok(!existsSync(join(data, "agent/launch.json")));
      await call("navigate", {url:home});
      const snapshot = (await call("snapshot")).text;
      assert.match(snapshot, /Hello/);
      await call("type", {target:"#name", text:"agent"});
      await call("click", {target:"button"});
      assert.equal(JSON.parse((await call("eval", {expression:"document.title"})).text), "clicked agent");
      const image = await call("screenshot");
      assert.equal(image.type, "image");
      assert.equal(image.mimeType, "image/png");
      assert.equal(Buffer.from(image.data,"base64").readUInt32BE(), 0x89504e47);
      const target = "input[type=file]";
      await call("upload", {target, files:["../launch.json"]}, true);
      writeFileSync(join(data, "agent/uploads/sample.txt"), "sample");
      await call("upload", {target, files:["sample.txt"]});
      const id = (await call("eval", {expression:"6*7",background:true})).text;
      const job = await call("jobs", {action:"wait",id,timeout:5000});
      assert.equal(JSON.parse(job.text).state, "succeeded");
      assert.equal((await call("jobs", {action:"result",id})).text, "42");
      await call("close");
    } finally {
      await end();
      await zaty("close", "agent").catch(() => {});
    }
  },

  async "background jobs survive disconnect, follow, cancel and page loss"() {
    const { id } = await ok("POST", "/tabs", { url: home });
    const tab = String(id);
    const wait = async job => JSON.parse(await zaty("jobs", "wait", job, "--timeout", "5000"));
    const running = job => until("running", async () =>
      (await ok("GET", "/jobs/" + job)).state === "running");
    const submit = expression => zaty("eval", "--background", "--tab", tab, expression);
    assert.equal(await ok("POST", "/tabs/" + tab + "/eval", { expression: "null" }), null);
    const job = await submit("new Promise(resolve => setTimeout(resolve, 60000))");
    await running(job);
    const response = await fetch(`http://127.0.0.1:${port}/jobs/${job}/follow`, {
      headers: { authorization: "Bearer " + token },
    });
    await response.body.cancel();
    const events = zaty("jobs", "follow", job);
    await zaty("eval", "--main", "--tab", tab, "1");
    await ok("POST", "/jobs/" + job + "/cancel");
    assert.equal(JSON.parse((await events).split("\n").at(-1)).job.state, "cancelled");
    assert.equal((await wait(job)).state, "cancelled");
    const value = await submit(`new Promise(resolve => {
      document.addEventListener("done", () => resolve(null), { once: true });
      document.title = "waiting";
    })`);
    await until("eval listener", async () => (await ok("GET", "/tabs/" + tab)).title === "waiting");
    const follow = await fetch(`http://127.0.0.1:${port}/jobs/${value}/follow`, {
      headers: { authorization: "Bearer " + token },
    });
    await follow.body.cancel();
    await zaty("eval", "--tab", tab, 'document.dispatchEvent(new Event("done"))');
    assert.equal((await wait(value)).state, "succeeded");
    assert.equal(await zaty("jobs", "result", value), "null");
    await withPlugin(`// @action single ${home}/job
      // @arg key
      zaty.actions.single = async ({ key }) => { console.log(key); return key === "private" ? null : false };
      // @action stream
      zaty.actions.stream = async function* () { document.title = "consumed"; yield 1 };
      // @action hang
      zaty.actions.hang = (_, { signal }) => new Promise(() =>
        signal.addEventListener("abort", () => document.title = "aborted"));`, async () => {
      const single = await zatyWith("private\n", "run", "--background", plugin, "single", "key=-");
      const summary = await wait(single);
      assert.equal(summary.state, "succeeded");
      assert.doesNotMatch(await zaty("jobs"), /private/);
      assert.ok(summary.tab_id && summary.tab_id !== id);
      assert.equal(await ok("GET", "/jobs/" + single + "/result"), null);
      const stream = await zaty("run", "--background", plugin, "stream", "--tab", tab);
      assert.equal((await wait(stream)).error_status, 422);
      await assert.rejects(zaty("jobs", "result", stream), /POST \/plugins\/e2e\/stream/);
      assert.notEqual((await ok("GET", "/tabs/" + tab)).title, "consumed");
      const hang = await zaty("run", "--background", plugin, "hang", "--tab", tab);
      await running(hang);
      await zaty("jobs", "cancel", hang);
      await until("plugin abort", async () => (await ok("GET", "/tabs/" + tab)).title === "aborted");
    });
    for (const close of [false, true]) {
      const lost = await submit("new Promise(resolve => setTimeout(resolve, 60000))");
      await running(lost);
      if (close) await ok("DELETE", "/tabs/" + tab);
      else await ok("POST", "/tabs/" + tab + "/navigate", { url: home + "/changed" });
      assert.equal((await wait(lost)).error_status, 409);
    }
  },

  async "foreground eval cancellation does not interrupt simultaneous work"() {
    const { id } = await ok("POST", "/tabs", { url: home });
    const tab = String(id);
    try {
      // Explicit short deadline on a pending promise fails 504/124 while a
      // simultaneous eval on the same tab still completes cleanly.
      const peer = ok("POST", `/tabs/${tab}/eval`, {
        expression: `new Promise(resolve => {
          document.addEventListener("peer-done", () => resolve("peer-ok"), { once: true });
          document.title = "peer-armed";
        })`,
      });
      await until("peer eval armed", async () => (await ok("GET", "/tabs/" + tab)).title === "peer-armed");
      const timedOut = await shell(
        `"$zaty" eval --tab ${tab} --timeout 250 'new Promise(resolve => {
          document.addEventListener("late-timeout", () => {
            document.title = "timed-out-ran";
            resolve("late");
          }, { once: true });
          document.title = "timeout-armed";
        })'`,
      );
      assert.equal(timedOut.code, 124);
      assert.equal((await ok("GET", "/tabs/" + tab)).title, "timeout-armed");
      await ok("POST", `/tabs/${tab}/eval`, {
        expression: 'document.dispatchEvent(new Event("late-timeout")); document.dispatchEvent(new Event("peer-done"))',
      });
      assert.equal(await peer, "peer-ok");
      assert.equal((await ok("GET", "/tabs/" + tab)).title, "timed-out-ran");

      // Disconnecting before any reply abandons only that call; simultaneous
      // work and subsequent calls continue normally, even if the abandoned promise resolves late.
      const concurrent = ok("POST", `/tabs/${tab}/eval`, {
        expression: `new Promise(resolve => {
          document.addEventListener("concurrent-done", () => resolve("concurrent-ok"), { once: true });
          document.title = "concurrent-armed";
        })`,
      });
      await until("concurrent eval armed", async () => (await ok("GET", "/tabs/" + tab)).title === "concurrent-armed");
      const controller = new AbortController();
      const disconnected = fetch(`http://127.0.0.1:${port}/tabs/${tab}/eval`, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({
          expression: `new Promise(resolve => {
            document.addEventListener("late-disconnect", () => {
              document.title = "disconnected-ran";
              resolve("late");
            }, { once: true });
            document.title = "disconnect-armed";
          })`,
        }),
        signal: controller.signal,
      });
      await until("disconnect eval armed", async () => (await ok("GET", "/tabs/" + tab)).title === "disconnect-armed");
      controller.abort();
      await assert.rejects(disconnected, { name: "AbortError" });
      await ok("POST", `/tabs/${tab}/eval`, {
        expression: 'document.dispatchEvent(new Event("late-disconnect")); document.dispatchEvent(new Event("concurrent-done"))',
      });
      assert.equal(await concurrent, "concurrent-ok");
      assert.equal((await ok("GET", "/tabs/" + tab)).title, "disconnected-ran");
    } finally {
      await ok("DELETE", "/tabs/" + tab);
    }
  },

  async "only authorized local clients get an answer"() {
    const host = `Host: 127.0.0.1:${port}`;
    const auth = `Authorization: Bearer ${token}`;
    assert.match(await raw("GET / HTTP/1.1", host), /^HTTP\/1.1 401/);
    assert.match(await raw("GET / HTTP/1.1", host, `Authorization: Bearer ${"0".repeat(64)}`), /^HTTP\/1.1 401/);
    assert.match(await raw("GET / HTTP/1.1", host, auth, "Connection: close"), /^HTTP\/1.1 200/);
    assert.equal(await raw("GET / HTTP/1.1", host, auth, "Origin: https://evil.example"), "");
    assert.equal(await raw("GET / HTTP/1.1", host, auth, "Sec-Fetch-Site: cross-site"), "");
    assert.equal(await raw("GET / HTTP/1.1", `Host: evil.example:${port}`, auth), "");
    assert.equal(statSync(join(data, "main/token")).mode & 0o777, 0o600);
  },

  async "mistakes get useful errors"() {
    assert.equal((await api("GET", "/nope")).status, 404);
    assert.equal((await api("GET", "/tabs/999999")).status, 404);
    assert.equal((await api("POST", "/tabs", { url: "nope" })).status, 400);
    assert.equal((await api("POST", "/plugins/nope/post", {})).status, 404);
    assert.equal((await api("GET", "/tabs?timeout=0")).status, 400);
    assert.equal((await api("POST", "/tabs", { url: "x".repeat(950 * 1024) })).status, 413);
    assert.equal((await api("POST", "/tabs", { url: `http://127.0.0.1:${closed}/` })).status, 502);
  },

  async "tabs open, navigate and close"() {
    const { id, title } = await ok("POST", "/tabs", { url: `${home}/one` });
    assert.equal(title, "/one");
    assert.equal((await ok("POST", `/tabs/${id}/navigate`, { url: `${home}/two` })).title, "/two");
    assert.equal((await ok("POST", `/tabs/${id}/navigate`, { to: "back" })).title, "/one");
    assert.equal((await ok("POST", `/tabs/${id}/navigate`, { to: "forward" })).title, "/two");
    assert.equal((await api("POST", `/tabs/${id}/navigate`, { to: "forward" })).status, 409);
    await ok("DELETE", `/tabs/${id}`);
    assert.equal((await api("GET", `/tabs/${id}`)).status, 404);
  },

  async "pages can be read and used"() {
    const { id } = await ok("POST", "/tabs", { url: `${home}/form` });
    const tab = `/tabs/${id}`;
    const snapshot = await ok("GET", `${tab}/snapshot`);
    assert.match(snapshot, /- heading "Hello \/form"/);
    assert.match(snapshot, /- textbox "Name" \[e\d+\] value="old"/);
    assert.doesNotMatch(snapshot, /secret/);
    assert.match(await ok("GET", `${tab}/text?target=h1`), /^Hello/);

    const [, input] = snapshot.match(/textbox "Name" \[(e\d+)\]/);
    const [, go] = snapshot.match(/button "Go" \[(e\d+)\]/);
    await ok("POST", `${tab}/type`, { target: input, text: "Héllo, World! 🕷", clear: true });
    await ok("POST", `${tab}/click`, { target: go });
    assert.equal((await ok("GET", tab)).title, "clicked Héllo, World! 🕷");

    await ok("POST", `${tab}/type`, { target: "#chat", text: "line 1\nline 2", clear: true });
    assert.equal(await ok("POST", `${tab}/eval`, { expression: "document.querySelector('#chat').value" }), "line 1\nline 2");
    assert.equal(await ok("POST", `${tab}/eval`, { expression: "window.sentChat ?? ''", world: "main" }), "");
    await ok("POST", `${tab}/type`, { target: "#chat", text: "line 1\nline 2", clear: true, submit: true });
    assert.equal(await ok("POST", `${tab}/eval`, { expression: "window.sentChat ?? ''", world: "main" }), "line 1\nline 2");

    const covered = await api("POST", `${tab}/click`, { target: "#under" });
    assert.equal(covered.status, 422);
    assert.match(covered.data.error, /covered by <div> cover/);

    await ok("POST", `${tab}/scroll`, { dy: 600 });
    await sleep(400);
    assert.ok((await ok("POST", `${tab}/eval`, { expression: "scrollY" })) > 0);
    const png = await ok("GET", `${tab}/screenshot`);
    assert.equal(png.subarray(1, 4).toString(), "PNG");

    assert.equal(await ok("POST", `${tab}/eval`, { expression: "typeof pageVariable" }), "undefined");
    assert.equal(await ok("POST", `${tab}/eval`, { expression: "pageVariable", world: "main" }), 7);
    assert.equal((await api("POST", `${tab}/eval`, { expression: "nope()" })).status, 422);
    assert.equal((await api("POST", `${tab}/wait?timeout=500`, { text: "never" })).status, 504);
    await ok("DELETE", tab);
  },

  async "plugins can be edited without a reload"() {
    const source = (version) => `// @action read ${home}/{page}
      zaty.actions.read = async ({ page }) => {
        await zaty.wait({ selector: "h1" });
        return [${version}, page, document.querySelector("h1").innerText];
      };`;
    await withPlugin(source(1), async (rewrite) => {
      const read = (args) => api("POST", `/plugins/${plugin}/read`, args);
      assert.deepEqual((await read({ page: "a b" })).data, [1, "a b", "Hello /a%20b"]);
      rewrite(source(2));
      assert.deepEqual((await read({ page: "c" })).data, [2, "c", "Hello /c"]);
      assert.equal((await read({ pag: "d" })).status, 400);
      assert.equal((await api("POST", `/plugins/${plugin}/nope`, {})).status, 404);
    });
  },

  async "plugins say what they can do, and check what they're given"() {
    await withPlugin(`// @action greet ${home}/{page}  Says hello.
      // @arg name Whom to greet
      zaty.actions.greet = async ({ name, page }) => [name, page];
      // @action links
      zaty.actions.links = async () => document.links.length;`, async (rewrite) => {
      assert.match(await zaty("run"), /^e2e greet {3}Says hello\.\ne2e links\n/);
      assert.match(await zaty("run", plugin),
        /^zaty run e2e greet name=… \[page=…\]\n {4}Says hello\.\n {4}name {2}Whom to greet\n/);
      assert.deepEqual(await ok("GET", "/plugins"), [{
        name: plugin,
        actions: [
          {
            name: "greet", description: "Says hello.", address: `${home}/{page}`, args: [
              { name: "name", description: "Whom to greet", required: true },
              { name: "page", description: "", required: false },
            ],
          },
          { name: "links", description: "", args: [] },
        ],
      }]);

      await assert.rejects(zaty("run", "nope"), /no plugin called nope, only e2e$/);
      await assert.rejects(zaty("run", "nope", "greet"), /no plugin called nope, only e2e$/);
      await assert.rejects(zaty("run", plugin, "nope"), /e2e has no action called nope, only greet and links$/);
      await assert.rejects(zaty("run", plugin, "greet"), /e2e greet needs name: Whom to greet$/);
      await assert.rejects(zaty("run", plugin, "greet", "nam=Ann"), /e2e greet takes name and page, not nam;/);
      await assert.rejects(zaty("run", plugin, "greet", "name=Ann", "page="), /page is empty$/);
      assert.equal(await zatyWith("Ann\n", "run", plugin, "greet", "name=-", "page=a b"), '["Ann","a b"]');
      rewrite("// @arg early");
      await assert.rejects(zaty("run", plugin), /e2e\.js:1: @arg should be below the @action/);
      await assert.rejects(zaty("run", plugin, "greet"), /e2e\.js:1: @arg should be below the @action/);
    });
  },

  async "an action opens the page it's for, or uses the one you're on"() {
    const { id: other } = await ok("POST", "/tabs", { url: `${home}/other` });
    const { id: room } = await ok("POST", "/tabs", { url: `${home}/room/1` }); // the current one
    const run = (rest, extra) => shell(`"$zaty" run e2e ${rest}`, extra);
    const refused = async (rest, message) => {
      const { code, out, err } = await run(rest);
      assert.deepEqual([code, out], [1, ""]);
      assert.equal(err, `error: ${message}`);
    };
    await withPlugin(`const where = async () => location.pathname;
      // @action where ${home}/room/{room}
      zaty.actions.where = where;
      // @action near ${home}/room/*
      zaty.actions.near = where;
      // @action any
      zaty.actions.any = where;
      // @action moved ${home.replace("127.0.0.1", "localhost")}/moved
      zaty.actions.moved = where;`, async () => {
      // All of the address: a tab of its own, which doesn't get in the way.
      assert.deepEqual(await run("where room=2"), { code: 0, out: '"/room/2"', err: "" });
      assert.equal((await ok("GET", "/tabs/current")).id, room);
      // Only a part of it: the page we're on, which has to fit.
      const here = { code: 0, out: '"/room/1"', err: `in the current tab, ${home}/room/1` };
      assert.deepEqual(await run("where"), here);
      assert.deepEqual(await run("near"), here);
      assert.deepEqual(await run("any"), here);
      assert.deepEqual(await run(`where room=1 --tab ${room}`), { ...here, err: "" });
      assert.equal(await ok("POST", `/plugins/${plugin}/where`, {}), "/room/1");
      await refused(`where room=2 --tab ${room}`,
        `e2e where needs a page at ${home}/room/2, but tab ${room} is at ${home}/room/1`);
      await refused(`near --tab ${other}`,
        `e2e near needs a page at ${home}/room/*, but tab ${other} is at ${home}/other`);
      await refused("moved", `${home.replace("127.0.0.1", "localhost")}/moved led to ${home}/signin; you may have to sign in there first`);

      await zaty("use", String(other));
      await refused("where", `e2e where needs a page at ${home}/room/{room}, but the current tab is at ${home}/other. Give room to open one`);
      assert.equal((await run("any")).out, '"/other"');
      assert.deepEqual(await run("where", { ZATY_TAB: String(room) }), here);
      assert.equal((await run("where room=3", { ZATY_TAB: String(room) })).out, '"/room/3"');
      await zaty("close-tab");
      await refused("any", "there's no current tab; open a page first");
    });
    await ok("DELETE", `/tabs/${room}`);
    await until("their own tabs to close", async () =>
      !(await ok("GET", "/tabs")).some(({ url }) => /\/room\/|signin/.test(url)));
  },

  async "an action can go on until nobody listens"() {
    const { id } = await ok("POST", "/tabs", { url: `${home}/room/1` });
    const title = async () => (await ok("GET", `/tabs/${id}`)).title;
    await withPlugin(`// @action count
      zaty.actions.count = async function* () {
        document.title = "counting";
        try {
          for (let i = 1; ; i++) {
            yield i;
            await zaty.sleep(20);
          }
        } finally {
          document.title = "stopped";
        }
      };
      // @action once
      zaty.actions.once = async function* () {
        yield 1;
        await zaty.wait({ text: "never", timeout: 1e9 });
      };
      // @action three
      zaty.actions.three = function* () { yield* [1, 2, 3]; };`, async () => {
      const abort = new AbortController();
      const response = await fetch(`http://127.0.0.1:${port}/plugins/${plugin}/count`, {
        method: "POST", headers: { authorization: `Bearer ${token}` }, signal: abort.signal,
      });
      assert.equal(response.headers.get("content-type"), "application/x-ndjson");
      let text = "";
      for await (const chunk of response.body) {
        text += Buffer.from(chunk);
        if (text.split("\n").length > 3) break;
      }
      abort.abort();
      assert.match(text, /^\{"value":1\}\n\{"value":2\}\n\{"value":3\}\n/);
      await until("the action to notice", async () => (await title()) === "stopped");

      const start = Date.now();
      assert.equal((await shell('"$zaty" run e2e count | head -n 2')).out, "1\n2");
      assert.equal((await shell('"$zaty" run e2e once | head -n 1')).out, "1");
      assert.ok(Date.now() - start < 5000, "it doesn't wait for more");
      await until("the action to notice", async () => (await title()) === "stopped");
      assert.equal((await shell('"$zaty" run e2e three')).out, "1\n2\n3");

      const limited = await shell('"$zaty" run e2e once --timeout 500');
      assert.deepEqual([limited.code, limited.out], [124, "1"]);
      assert.match(limited.err, /\nerror: timed out/);
      const running = shell('"$zaty" run e2e once');
      await sleep(500);
      await ok("DELETE", `/tabs/${id}`);
      const { code, out, err } = await running;
      assert.deepEqual([code, out], [1, "1"]);
      assert.match(err, /\nerror: the page went away before the action finished$/);
    });
  },

  async "what goes wrong in a plugin gets back to whoever runs it"() {
    const { id } = await ok("POST", "/tabs", { url: `${home}/troubled` });
    const run = (rest) => shell(`"$zaty" run e2e go --tab ${id} ${rest}`);
    await withPlugin("", async (rewrite) => {
      const go = (code) => rewrite(`// @action go\nzaty.actions.go = ${code}`);
      for (const [code, message] of [
        ["async () => { let x = = 1; };", /^error: e2e\.js:2: SyntaxError: /],
        ["async () => {\n  null.x;\n};", /^error: e2e\.js:3: TypeError: /],
        ["async () => {\n  await zaty.click({ target: '#nope' });\n};", /^error: e2e\.js:3: nothing matches #nope$/],
        ["async () => { setTimeout(() => {\n  JSON.parse('{oops');\n}, 20); await zaty.sleep(5000); };", /^error: e2e\.js:3: SyntaxError: /],
        ["async () => {\n  Promise.reject(new Error('nobody waits'));\n  await zaty.sleep(5000); };", /^error: e2e\.js:3: nobody waits$/],
        ["async () => {\n  zaty.press({ key: 'Escape' });\n  return 1; };", /^error: e2e\.js:3: zaty\.press needs an await in front of it$/],
        ["async () => { await zaty.click({ target: '#ask' }); };", /^error: the page is showing a dialog \(confirm: "Sure\?"\)/],
      ]) {
        go(code);
        const { code: exit, out, err } = await run("");
        assert.match(err, message, code);
        assert.deepEqual([exit, out], [1, ""], code);
      }
      await zaty("dialog", "accept", "--tab", String(id));

      go("async () => { console.log('starting', { a: 1 }); console.error(new Error('minor')); return { ok: true }; };");
      assert.deepEqual(await run(""), { code: 0, out: '{"ok":true}', err: 'starting {"a":1}\ne2e.js:2: minor' });
      const path = `/plugins/${plugin}/go?tab=${id}`;
      assert.deepEqual(await ok("POST", path, {}), { ok: true });
      assert.equal(await ok("POST", `${path}&log`, {}),
        '{"log":"starting {\\"a\\":1}"}\n{"log":"e2e.js:2: minor"}\n{"value":{"ok":true}}\n');

      go("() => new Promise(() => {});");
      const { status, data } = await api("POST", `${path}&timeout=500`, {});
      assert.deepEqual([status, data.status], [504, 504]);
      assert.equal((await run("--timeout 500")).code, 124);

      // What an action leaves behind doesn't hurt others.
      go("async () => { (async () => { for (;;) await zaty.sleep(20); })(); await zaty.sleep(500); return 1; };");
      assert.deepEqual(await Promise.all([run(""), sleep(250).then(() => run(""))]),
        Array(2).fill({ code: 0, out: "1", err: "" }));

      // Only one of them can have the keyboard.
      rewrite(`// @action go\n// @arg text\nzaty.actions.go = async ({ text }) => zaty.type({ target: "#field", text });`);
      await Promise.all(["aaaaaaaaaa", "bbbbbbbbbb"].map((text) => ok("POST", path, { text })));
      assert.match(await zaty("eval", "document.querySelector('#field').value", "--tab", String(id)), /^"(a{10}b{10}|b{10}a{10})"$/);
    });
    assert.equal(await zaty("eval", "JSON.stringify(noticed)", "--main", "--tab", String(id)), '"[]"');
    await ok("DELETE", `/tabs/${id}`);
  },

  async "an action's own tab closes, but not too soon"() {
    const open = async () => (await ok("GET", "/tabs")).filter(({ url }) => url === `${home}/troubled`).length;
    await withPlugin(`// @action send ${home}/troubled
      zaty.actions.send = async () => zaty.click({ target: "#slow" });
      // @action hang ${home}/troubled
      zaty.actions.hang = () => new Promise(() => {});`, async () => {
      await ok("POST", `/plugins/${plugin}/send`);
      assert.equal(await open(), 1);
      await until("a message that the page takes its time for", () => reports.includes("sent late"));
      await until("the tab to close", async () => !(await open()));
      assert.equal((await api("POST", `/plugins/${plugin}/hang?timeout=1500`)).status, 504);
      await sleep(200);
      assert.equal(await open(), 0, "it closes at once if the time is up");
    });
  },

  async "a page notices nothing while a plugin uses it"() {
    const text = "Hello, World! 🕷\n\nüber #tag @name";
    await withPlugin(`// @action send ${home}/observer
      // @arg text
      zaty.actions.send = async ({ text }) => {
        await zaty.type({ target: "#editor", text });
        await zaty.click({ target: "#send" });
        while (document.title !== "reported") await zaty.sleep(50);
        return "sent";
      };`, async () => {
      assert.equal(await ok("POST", `/plugins/${plugin}/send`, { text }), "sent");
    });
    const { text: typed, seen } = reports.at(-1);
    console.log("  seen by the page:", JSON.stringify(seen));
    assert.equal(typed.replace(/\s+/g, " ").trim(), text.replace(/\s+/g, " "));
    assert.ok(seen.keys > 20);
    assert.equal(seen.untrusted, 0);
    assert.deepEqual(seen.mutations, []);
    assert.equal(seen.resizes, 0);
    assert.deepEqual(seen.newGlobals, []);
    assert.deepEqual(seen.visibility, ["visible"]);
    assert.equal(seen.focus, true);
    assert.equal(seen.webdriver, false);
    assert.doesNotMatch(seen.userAgent, /Headless/);
    assert.ok(seen.screen >= 1000);
    assert.equal(seen.stackRead, false);
    assert.equal(seen.paused, false);
    assert.ok(seen.clickOffset >= seen.windowY + seen.toolbar - 10, "click ignores the toolbar");
    assert.equal(seen.hostProbe, seen.closedProbe);
  },

  async "an agent can use a page from the command line"() {
    assert.equal(await zaty("goto", `${home}/cli`), `/cli\n${home}/cli`);
    const snapshot = await zaty("snapshot");
    const ref = (name) => snapshot.match(new RegExp(`"${name}" \\[(e\\d+)\\]`))[1];
    const title = async (...args) => (await zaty(...args)).split("\n")[0];

    assert.match(snapshot, /combobox "Color" \[e\d+\] value="Red" options="Red \| Green \| Blue"/);
    assert.match(await zaty("find", "hover ME"), /^…?\n?[^]*Hover me/);
    assert.ok((await zaty("find", "hover ME")).length < snapshot.length / 2);
    await assert.rejects(zaty("find", "nowhere"), /isn't on the page/);
    assert.equal(await zaty("snapshot", "h1"), '- heading "Hello /cli"');

    await zaty("fill", ref("Name"), "Ann");
    assert.equal(await title("click", ref("Go")), "clicked Ann");
    assert.equal(await title("click", ref("Mouse"), "--double"), "double");
    assert.equal(await title("click", ref("Mouse"), "--right"), "right");
    await zaty("press", "Escape");
    assert.equal(await title("hover", "#hover"), "hovered");
    assert.equal(await title("select", ref("Color"), "Blue"), "true b");
    await assert.rejects(zaty("select", ref("Color"), "Green"), /no option/);
    writeFileSync(join(dir, "note.txt"), "file content");
    assert.equal(await title("upload", ref("File"), join(dir, "note.txt")), "true file content");
    await assert.rejects(zaty("click", "e9999"), /take a new snapshot/);
    await assert.rejects(zaty("click", "<nope>"), /neither a ref nor a valid CSS selector/);

    const point = JSON.parse(await zaty("eval",
      "scrollTo(0, 0); const r = document.querySelector('button').getBoundingClientRect(); [r.x + 5, r.y + 5]"));
    await zaty("fill", ref("Name"), "point");
    assert.equal(await title("click", ...point.map(String)), "clicked point");

    const file = join(dir, "page.jpg");
    await zaty("screenshot", file);
    assert.equal(readFileSync(file).subarray(0, 2).toString("hex"), "ffd8");
  },

  async "dialogs are reported instead of hanging"() {
    await zaty("goto", `${home}/dialog`);
    await assert.rejects(zaty("click", "button[onclick*=confirm]"), /dialog \(confirm: "Sure\?"\)/);
    await assert.rejects(zaty("snapshot"), /answer it first/);
    assert.match(await zaty("dialog"), /"message":"Sure\?"/);
    assert.match(await zaty("dialog", "accept"), /^said true/);
    await assert.rejects(zaty("dialog", "accept"), /isn't showing a dialog/);
    // A page doesn't get to decide whether its tab closes.
    await zaty("eval", "onbeforeunload = (event) => event.preventDefault()", "--main");
    await zaty("close-tab");
    assert.doesNotMatch(await zaty("tabs"), /\/dialog/);
  },

  async "secrets stay out of sight"() {
    await zaty("goto", `${home}/login`);
    await zatyWith("hunter2-user\n", "fill", "#user", "--secret");
    const result = await zatyWith("hunter2-pass\n", "fill", "#pass", "--secret", "--submit");
    assert.match(result, /^signed in as hunter2-user\n/); // the page may do what it likes with it
    const snapshot = await zaty("snapshot");
    assert.match(snapshot, /textbox "User" \[e\d+\] \(filled\)/);
    assert.match(snapshot, /textbox "Password" \[e\d+\] \(filled\)/);
    assert.doesNotMatch(snapshot, /hunter2/);
    assert.equal(await zaty("eval", "document.querySelector('#pass').value"), '"hunter2-pass"');
    await assert.rejects(zaty("fill", "#pass", "visible", "--secret"), /stays out of the command/);
    assert.doesNotMatch(readFileSync(join(data, "main/log"), "utf8"), /hunter2/);
  },

  async "commands follow links and tabs"() {
    await zaty("goto", home.slice("http://".length) + "/links");
    const [, popup] = (await zaty("click", "a[target]")).match(/opened tab (\d+)/);
    assert.match(await zaty("use", popup), /^\/popup/);
    await zaty("close-tab");
    await assert.rejects(zaty("snapshot"), /no current tab/);
    await zaty("goto", `${home}/links`);
    assert.match(await zaty("click", "a[href='/next']"), /^\/next\n/);
    assert.match(await zaty("back"), /^\/links\n/);
    assert.match(await zaty("wait", "Hello"), /^\/links\n/);
    assert.deepEqual(await shell('"$zaty" wait never --timeout 300'), {
      code: 124, out: "", err: "error: timed out waiting for never",
    });
    assert.deepEqual(await api("POST", "/tabs/current/wait?timeout=300", { text: "never" }), {
      status: 504, data: { status: 504, error: "timed out waiting for never" },
    });
    assert.equal((await api("POST", "/tabs/current/wait", { selector: "[" })).status, 422);
  },

  async "profiles run side by side"() {
    // Not left to zaty, because runs of this test may overlap.
    profile("other", { port: await freePort(), headless: true, sites: ["localhost"] });
    const opened = await zaty("open", "other");
    const otherPort = Number(opened.match(/:(\d+)\n/)[1]);
    assert.notEqual(otherPort, port);
    assert.match(await zaty("list"), new RegExp(`main +port ${port} [^]*other +port ${otherPort}  headless`));
    assert.notEqual(readFileSync(join(data, "main/extension-secret"), "utf8"), readFileSync(join(data, "other/extension-secret"), "utf8"));
    await assert.rejects(zaty("open", "other", "--headed"), /already running headless/);
    await assert.rejects(zaty("open", "third", "--port", String(port)), /already in use/);
    await assert.rejects(zaty("open", "third", "--user-data-dir", join(data, "other/browser")), /already using/);

    // `other` may only use localhost, which 127.0.0.1 isn't.
    await assert.rejects(zaty("-p", "other", "goto", `${home}/x`), /isn't one of this profile's allowed sites/);
    const local = home.replace("127.0.0.1", "localhost");
    await zaty("-p", "other", "goto", `${local}/x`);
    await zaty("-p", "other", "eval", `location.href = ${JSON.stringify(`${home}/evil`)}`);
    await sleep(500);
    await assert.rejects(zaty("-p", "other", "snapshot"), /allowed sites/);
    assert.doesNotMatch(await zaty("-p", "other", "tabs"), /\/evil {2}http/);
    await zaty("close", "other");
    assert.match(await zaty("list"), /other +not running/);
    await assert.rejects(zaty("-p", "other", "tabs"), /zaty open other/);
  },

  async "a browser only records if it was opened for that"() {
    const name = "asked";
    const browser = JSON.parse(readFileSync(join(data, "main/launch.json"), "utf8")).browser;
    profile(name, { port: await freePort(), headless, browser });
    const flags = () => JSON.parse(readFileSync(join(data, `${name}/launch.json`), "utf8")).network;
    const permissions = () => JSON.parse(readFileSync(join(data, `${name}/extension/manifest.json`), "utf8")).permissions;
    const tabs = async () => (await zaty("-p", name, "tabs")).split("\n").map((line) => line.replace(/\d+ {2}/, ""));
    const answer = (text) => shell(`printf '${text}\\n' | script -qec "'$zaty' -p ${name} network start" /dev/null`);

    // With nothing to lose, it just does it.
    await zaty("open", name);
    assert.deepEqual([flags(), permissions().includes("webRequest")], [false, false]);
    await zaty("-p", name, "network", "start");
    assert.deepEqual([flags(), permissions().includes("webRequest")], [true, true]);
    await zaty("-p", name, "goto", `${home}/recorded`);
    await zaty("-p", name, "eval", "fetch('/data.json').then(() => 1)");
    assert.match(await zaty("-p", name, "network", "show"), /data\.json/);
    assert.match(await zaty("open", name, "--network"), /already running/);

    // And back, with the same pages.
    await zaty("-p", name, "eval", "document.cookie = 'session=kept'", "--main");
    await zaty("-p", name, "goto", `${home}/second`, "--new");
    await zaty("-p", name, "use", (await zaty("-p", name, "tabs")).match(/(\d+) {2}\/recorded/)[1]);
    const before = await tabs();
    await zaty("open", name, "--restart");
    assert.deepEqual([flags(), permissions().includes("webRequest")], [false, false]);
    assert.deepEqual(await tabs(), before);
    assert.match(before.join("\n"), /^\* \/recorded/m);
    assert.equal(await zaty("-p", name, "eval", "document.cookie"), '"session=kept"');

    // Now it asks, or says what to do if there's nobody to ask.
    const refusal = /asked is open, .* Its 2 tabs will open again, .* `zaty open asked --network --restart` does it/;
    await assert.rejects(zaty("-p", name, "network", "follow"), refusal);
    await assert.rejects(zaty("open", name, "--network"), refusal);
    await withPlugin(`// @action a\n// @network\nzaty.actions.a = () => 1;`, () =>
      assert.rejects(zaty("-p", name, "run", plugin, "a"), /@network was removed/));
    assert.match((await zaty("-p", name, "call", "POST", "/tabs/current/network").catch(({ message }) => message)),
      /wasn't opened to record traffic; `zaty open --network` does/);
    const no = await answer("");
    assert.match(no.out, /Restart it now\? \[y\/N\][^]*left it as it is/);
    assert.deepEqual([no.code, flags(), await tabs()], [1, false, before]);
    const yes = await answer("y");
    assert.match(yes.out, /restarted asked/);
    assert.deepEqual([yes.code, flags(), await tabs()], [0, true, before]);

    // Nothing has to be open for it.
    await zaty("close", name);
    await zaty("-p", name, "network", "start");
    await zaty("-p", name, "goto", `${home}/again`);
    await zaty("-p", name, "eval", "fetch('/data.json').then(() => 1)");
    assert.match(await zaty("-p", name, "network", "show"), /data\.json/);
    await zaty("close", name);
  },

  async "updating and rolling back keeps the extension's ID and data"() {
    // The program has the extension inside it, uncompressed, so a copy with one
    // message changed is a different version. Nix puts a wrapper around it.
    const wrapped = join(dirname(realpathSync(zatyPath)), ".zaty-wrapped");
    const program = readFileSync(existsSync(wrapped) ? wrapped : zatyPath);
    const at = program.indexOf("no current tab;");
    assert.ok(at > 0 && program.indexOf("no current tab;", at + 1) < 0);
    program.write("NO CURRENT TAB;", at);
    const changed = join(dir, "zaty-changed");
    copyFileSync(join(dirname(zatyPath), "zaty-server"), join(dir, "zaty-server"));
    writeFileSync(changed, program, { mode: 0o755 });

    const { browser } = JSON.parse(readFileSync(join(data, "main/launch.json"), "utf8"));
    profile("updated", { port: await freePort(), headless: true, browser });
    const ids = new Set();
    await withPlugin(`// @action count ${home}/count
      zaty.actions.count = async () => {
        const { n = 0 } = await chrome.storage.local.get("n");
        await chrome.storage.local.set({ n: n + 1 });
        return { n, id: chrome.runtime.id };
      };`, async () => {
      for (const [i, version] of [zatyPath, changed, zatyPath, changed, changed].entries()) {
        await runWith(version, "", "open", "updated");
        await assert.rejects(runWith(version, "", "-p", "updated", "snapshot"),
          version === changed ? /NO CURRENT TAB/ : /no current tab/);
        const { n, id } = JSON.parse(await runWith(version, "", "-p", "updated", "run", plugin, "count"));
        assert.equal(n, i);
        ids.add(id);
        await runWith(version, "", "close", "updated");
      }
    });
    assert.equal(ids.size, 1);
  },

  async "a reopened browser keeps its port, token and cookies"() {
    await zaty("goto", home);
    await zaty("eval", "document.cookie = 'kept=yes; max-age=1000'", "--main");
    await zaty("close");
    await assert.rejects(api("GET", "/"));
    assert.match(await zaty("open", home.slice("http://".length)), new RegExp(`:${port}\\n`));
    await ok("GET", "/tabs");
    assert.equal(await zaty("eval", "document.cookie"), '"kept=yes"');
    assert.match(await zaty("open"), /already running/);
    assert.match(await zaty("env"), new RegExp(`ZATY_TOKEN=${token}`));
    assert.match(await zaty("logs"), /POST \/tabs 200/);
  },
};

/** These need a browser that was opened to record traffic. */
const recording = {
  async "network responses can be captured"() {
    const { id } = await ok("POST", "/tabs", { url: `${home}/net` });
    await ok("POST", `/tabs/${id}/network`, { match: "data.json" });
    const [, target] = (await ok("GET", `/tabs/${id}/snapshot`)).match(/button "Fetch" \[(e\d+)\]/);
    await ok("POST", `/tabs/${id}/click`, { target });
    await sleep(500);
    const { entries: [entry, ...rest], missing } = await ok("GET", `/tabs/${id}/network`);
    assert.deepEqual([rest, missing], [[], 0]);
    assert.deepEqual(entry, { id: 1, type: "fetch", method: "GET", status: 200, mime: "application/json",
      url: `${home}/data.json`, size: 13, preview: '{"answer":42}' });
    assert.equal((await ok("GET", `/tabs/${id}/network?id=1`)).body, '{"answer":42}');
    assert.deepEqual((await ok("GET", `/tabs/${id}/network?after=1`)).entries, []);
    assert.equal((await api("GET", `/tabs/${id}/network?id=2`)).status, 404);
    assert.equal((await api("POST", `/tabs/${id}/network`, { types: ["nope"] })).status, 400);
    await ok("DELETE", `/tabs/${id}`);
  },

  async "only the network traffic asked for is recorded"() {
    // Numbers depend on what arrives first, so leave them out.
    const show = async (...args) => (await zaty("network", "show", ...args)).split("\n");
    const lines = async (...args) => (await show(...args)).map((line) => line.replace(/^\d+ {2}/, "")).sort();
    const at = home.replace("http:", "ws:");
    const socket = [`websocket  received  ${at}/socket  2 B  (binary)`, `websocket  received  ${at}/socket  4 B  last`,
      `websocket  sent  ${at}/socket  9 B  from page`];
    const event = `eventsource  received  ${home}/events  3 B  price: 101`;
    const record = async (...args) => {
      await zaty("network", "start", ...args);
      await zaty("reload");
      await sleep(400);
    };

    await zaty("goto", `${home}/live`);
    await assert.rejects(zaty("network", "show"), /nothing is being recorded/);
    await record();
    assert.deepEqual(await lines(), [event, ...socket]); // not the page itself
    assert.deepEqual(await lines(), [event, ...socket]); // reading doesn't remove them
    const binary = (await show()).find((line) => line.endsWith("(binary)")).split(" ")[0];
    assert.equal(await zaty("network", "show", binary), Buffer.from([0, 255]).toString());
    assert.deepEqual(await show("--after", "4"), ["nothing yet"]);

    await record("/socket");
    assert.deepEqual(await lines(), socket);
    await record("--type", "eventsource,document");
    const [page, ...others] = await lines();
    assert.ok(page.startsWith(`document  GET 200  ${home}/live  `));
    assert.deepEqual(others, [event]);
    await record("--type", "all");
    assert.ok((await lines()).some((line) => line.startsWith(`document  GET 200  ${home}/live  `)));
    await assert.rejects(zaty("network", "start", "--type", "nope"), /unknown type nope; use document/);

    // More than fits: the newest are kept, and responses aren't pushed out.
    await zaty("network", "start");
    await zaty("eval", "fetch('/data.json').then((r) => r.text()).then(() => { new WebSocket(`ws://${location.host}/socket?1500`) })", "--main");
    await sleep(800);
    const all = await show("--after", "0");
    assert.equal(all.shift(), "(502 had to make room for newer ones)");
    assert.equal(all.length, 1001);
    assert.match(all[0], /^1 {2}fetch {2}GET 200 .*data\.json {2}13 B {2}\{"answer":42\}$/);
    assert.match(all.at(-1), /last$/);
    const short = await show();
    assert.equal(short.length, 52);
    assert.equal(short[1], "(951 older; --after 0 shows them)");
    await assert.rejects(zaty("network", "show", "2"), /had to make room/);
    await zaty("network", "stop");
    await zaty("close-tab");
  },

  async "network traffic can be followed"() {
    await zaty("goto", `${home}/live`);
    const follow = (...args) => {
      const child = spawn(zatyPath, ["network", "follow", ...args], { env });
      const said = { out: "", err: "", stop: () => child.kill() };
      child.stdout.on("data", (data) => (said.out += data));
      child.stderr.on("data", (data) => (said.err += data));
      return said;
    };
    const sockets = follow("/socket");
    const all = follow("--type", "all");
    // This connection was open before.
    await until("both to start", async () => {
      await zaty("eval", "socket.send('early')", "--main");
      return sockets.out && all.out;
    });
    const url = `${home.replace("http:", "ws:")}/socket`;
    assert.deepEqual(JSON.parse(sockets.out.split("\n")[0]), { type: "websocket", url, direction: "sent", body: "early" });
    await zaty("network", "start", "data.json");
    await zaty("reload");
    await zaty("eval", "fetch('/data.json').then((r) => r.text())", "--main");
    await until("all of it", () => all.out.includes("data.json") && sockets.out.includes('"last"'));
    sockets.stop();
    assert.deepEqual(sockets.out.trim().split("\n").filter((line) => !line.includes("early")).sort().map((line) => JSON.parse(line)), [
      { type: "websocket", url, direction: "received", body: "AP8=", base64: true },
      { type: "websocket", url, direction: "received", body: "last" },
      { type: "websocket", url, direction: "sent", body: "from page" },
    ]);
    // One stopped, but the others go on.
    await zaty("eval", "socket.send('late')", "--main");
    await until("the last message", () => all.out.includes('"late"'));
    all.stop();
    assert.ok(all.out.includes(`{"type":"document","url":"${home}/live"`));
    assert.match(await zaty("network", "show"), /^1 {2}fetch {2}GET 200 {2}[^ ]*data\.json {2}13 B {2}\{"answer":42\}$/);
    await zaty("network", "stop");

    await assert.rejects(zaty("network", "follow", "--type", "nope"), /unknown type nope/);
    const limited = await shell('"$zaty" network follow --timeout 300');
    assert.deepEqual(limited, { code: 124, out: "", err: "error: timed out" });
    await zaty("close-tab");
  },

  async "recording misses nothing, and the page doesn't notice"() {
    await zaty("goto", home);
    await zaty("network", "start");
    await zaty("goto", `${home}/frames`);
    await until("all frames", async () => (await ok("GET", "/tabs/current")).title === "done");
    const { entries } = await ok("GET", "/tabs/current/network");
    const [long, ...others] = entries.filter(({ type }) => type === "fetch");
    assert.deepEqual([long.size, others], [3_000_000, []]);
    assert.equal((await ok("GET", `/tabs/current/network?id=${long.id}`)).body, "é".repeat(1_500_000));
    assert.deepEqual(entries.filter(({ type }) => type === "websocket").map(({ preview }) => preview),
      ["the same text again and again", "the same text again and again"]);
    // With the debugger's network events, it would be all of them.
    const early = await ok("POST", "/tabs/current/eval", { expression: "early", world: "main" });
    assert.ok(early < 20, `${early} of 40 messages came before their frame had loaded`);
    await zaty("network", "stop");
    await zaty("close-tab");
  },

  async "open with capture records the initial document and websocket messages"() {
    const { id } = await ok("POST", "/tabs", {
      url: home + "/live",
      capture: { types: ["document", "websocket"] },
    });
    const path = `/tabs/${id}`;
    try {
      await until("the first messages", async () => (await ok("GET", path)).title === "done");
      const { entries } = await ok("GET", path + "/network");
      assert.deepEqual(entries.filter(e => e.type === "document").map(e => e.url), [home + "/live"]);
      assert.equal(entries.length, 4);
      const socket = entries.filter(e => e.type === "websocket");
      const messages = await Promise.all(socket.map(e => ok("GET", path + "/network?id=" + e.id)));
      assert.deepEqual(messages.map(m => m.body).sort(), ["AP8=", "from page", "last"]);
    } finally {
      await ok("DELETE", path);
    }
  },

  async "a page notices no more in a browser that can record"() {
    await tests["a page notices nothing while a plugin uses it"]();
  },
};

let failures = 0;
let recordable = false;
try {
  await zaty("open");
  token = readFileSync(join(data, "main/token"), "utf8");
  for (const [name, test] of Object.entries({ ...tests, ...recording })) {
    if (!new RegExp(process.argv[2] ?? "").test(name)) continue;
    if (name in recording && !recordable) recordable = Boolean(await zaty("open", "--network", "--restart"));
    const start = Date.now();
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("test timed out")), 25_000);
    });
    try {
      await Promise.race([test(), limit]);
      console.log(`ok    ${name} (${Date.now() - start} ms)`);
    } catch (error) {
      failures++;
      console.log(`FAIL  ${name}\n${error.stderr || error.stack}`);
    }
    clearTimeout(timer);
  }
} catch (error) {
  failures++;
  console.log(error.stack);
}
await zaty("close").catch(() => {});
await zaty("close", "other").catch(() => {});
await zaty("close", "updated").catch(() => {});
await zaty("close", "asked").catch(() => {});
rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
process.exit(failures ? 1 : 0);
