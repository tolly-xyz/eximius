// Drives a real browser with zaty. Needs a build (or $ZATY), Chromium (or
// $BROWSER) and, unless HEADLESS is set, a display or xvfb-run.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const zatyPath = process.env.ZATY ?? join(root, "zig-out/bin/zaty");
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
const profile = (name, settings) =>
  writeFileSync(join(config, `profiles/${name}.json`), JSON.stringify({
    browser: process.env.BROWSER, flags: process.env.BROWSER_FLAGS?.split(" "), headless, ...settings,
  }));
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
  if (req.url === "/observer") return res.end(readFileSync(join(root, "test/observer.html")));
  res.end(`<title>${req.url}</title><h1>Hello ${req.url}</h1>
    <label>Name <input id=name value=old></label>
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
// Just enough of a WebSocket server. /socket?N sends N numbered messages.
site.on("upgrade", (req, socket) => {
  const accept = createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const send = (opcode, data) => socket.write(Buffer.from([0x80 | opcode, data.length, ...Buffer.from(data)]));
  const count = Number(req.url.split("?")[1] ?? 0);
  for (let i = 0; i < count; i++) send(1, `n${i}`);
  send(2, [0, 255]);
  send(1, "last");
  socket.on("error", () => {});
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
let token;

async function api(method, path, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headers },
    body: body && JSON.stringify(body),
  });
  const type = response.headers.get("content-type");
  const data = type.includes("json") ? await response.json()
    : type.includes("text") ? await response.text() : Buffer.from(await response.arrayBuffer());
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
    assert.equal((await api("POST", `${tab}/wait?timeout=500`, { text: "never" })).status, 422);
    await ok("DELETE", tab);
  },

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
      assert.equal((await read({})).status, 400);
      assert.equal((await api("POST", `/plugins/${plugin}/nope`, {})).status, 404);
    });
  },

  async "a plugin that times out is stopped"() {
    const before = (await ok("GET", "/tabs")).length;
    await withPlugin(`// @action hang ${home}/hang
      zaty.actions.hang = () => new Promise(() => {});`, async () => {
      assert.equal((await api("POST", `/plugins/${plugin}/hang?timeout=1500`, {})).status, 504);
    });
    await sleep(200);
    assert.equal((await ok("GET", "/tabs")).length, before);
  },

  async "a page notices nothing while a plugin uses it"() {
    const before = (await ok("GET", "/tabs")).length;
    const text = "Hello, World! 🕷\n\nüber #tag @name";
    await withPlugin(`// @action send ${home}/observer
      zaty.actions.send = async ({ text }) => {
        await zaty.type({ target: "#editor", text });
        await zaty.click({ target: "#send" });
        while (document.title !== "reported") await zaty.sleep(50);
        return "sent";
      };`, async () => {
      assert.equal(await ok("POST", `/plugins/${plugin}/send`, { text }), "sent");
    });
    assert.equal(reports.length, 1);
    const [{ text: typed, seen }] = reports;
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
    await sleep(200);
    assert.equal((await ok("GET", "/tabs")).length, before, "the plugin's tab is closed");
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
    await zaty("goto", `${home}/links`);
    const [, popup] = (await zaty("click", "a[target]")).match(/opened tab (\d+)/);
    assert.match(await zaty("use", popup), /^\/popup/);
    await zaty("close-tab");
    await assert.rejects(zaty("snapshot"), /no current tab/);
    await zaty("goto", `${home}/links`);
    assert.match(await zaty("click", "a[href='/next']"), /^\/next\n/);
    assert.match(await zaty("back"), /^\/links\n/);
    assert.match(await zaty("wait", "Hello"), /^\/links\n/);
    await assert.rejects(zaty("wait", "never", "--timeout", "1000"), /timed out waiting for never/);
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

  async "updating and rolling back keeps the extension's ID and data"() {
    // The program has the extension inside it, uncompressed, so a copy with one
    // message changed is a different version. Nix puts a wrapper around it.
    const wrapped = join(dirname(realpathSync(zatyPath)), ".zaty-wrapped");
    const program = readFileSync(existsSync(wrapped) ? wrapped : zatyPath);
    const at = program.indexOf("no current tab;");
    assert.ok(at > 0 && program.indexOf("no current tab;", at + 1) < 0);
    program.write("NO CURRENT TAB;", at);
    const changed = join(dir, "zaty-changed");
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
    assert.match(await zaty("open", home), new RegExp(`:${port}\\n`));
    await ok("GET", "/tabs");
    assert.equal(await zaty("eval", "document.cookie"), '"kept=yes"');
    assert.match(await zaty("open"), /already running/);
    assert.match(await zaty("env"), new RegExp(`ZATY_TOKEN=${token}`));
    assert.match(await zaty("logs"), /POST \/tabs 200/);
  },
};

let failures = 0;
try {
  await zaty("open");
  token = readFileSync(join(data, "main/token"), "utf8");
  for (const [name, test] of Object.entries(tests)) {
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
rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
process.exit(failures ? 1 : 0);
