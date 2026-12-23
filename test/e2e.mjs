// Drives a real browser through zatypota. Needs a built extension and host, a
// display (or xvfb-run), openssl, and Chromium or Chrome for Testing in $BROWSER.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const root = resolve(import.meta.dirname, "..");
const extension = join(root, ".output/chrome-mv3");
const bin = (name) => join(root, "zig-out/bin", name);
const dir = mkdtempSync(join(tmpdir(), "eximius-e2e-"));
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
const env = { ...process.env, ZATYPOTA_CONFIG_DIR: join(dir, "config"), ZATYPOTA_PORT: String(port) };

const posts = [];
const key = join(dir, "key.pem");
const cert = join(dir, "cert.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key,
  "-out", cert, "-days", "2", "-subj", "/CN=x.com"], { stdio: "ignore" });
const x = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
  if (req.url === "/ports") return res.end(JSON.stringify({ host: port, closed }));
  if (req.url === "/posted") {
    let body = "";
    for await (const chunk of req) body += chunk;
    posts.push(JSON.parse(body));
    return res.end();
  }
  res.setHeader("content-type", "text/html");
  res.end(readFileSync(join(root, "test/x.html")));
});
const site = createServer((req, res) => {
  if (req.url === "/data.json") {
    res.setHeader("content-type", "application/json");
    return res.end('{"answer":42}');
  }
  res.setHeader("content-type", "text/html");
  res.end(`<title>${req.url}</title><h1>Hello ${req.url}</h1>
    <label>Name <input id=name value=old></label>
    <button onclick="document.title = 'clicked ' + document.querySelector('#name').value">Go</button>
    <div style="position: relative; width: 100px"><button id=under>Under</button>
    <div style="position: absolute; inset: 0; background: red">cover</div></div>
    <button onclick="fetch('/data.json')">Fetch</button><p hidden>secret</p>
    <script>const pageVariable = 7</script><div style="height: 5000px">`);
});
const [xPort, sitePort] = await Promise.all([listen(x), listen(site)]);
const home = `http://127.0.0.1:${sitePort}`;

execFileSync(bin("zatypota"), ["install", "--user-data-dir", join(dir, "profile")], { env });
const token = execFileSync(bin("zatypota"), ["token"], { env }).toString().trim();

const start = () => spawn(process.env.BROWSER ?? "chromium", [
  `--user-data-dir=${join(dir, "profile")}`,
  `--load-extension=${extension}`,
  "--no-first-run",
  "--no-proxy-server", // a proxy would resolve the real x.com
  `--host-resolver-rules=MAP x.com:443 127.0.0.1:${xPort}`,
  "--ignore-certificate-errors",
  ...(process.env.BROWSER_FLAGS?.split(" ") ?? []),
  "about:blank",
], { env, stdio: "ignore" });
let browser = start();
const stop = async () => {
  const exited = new Promise((done) => browser.on("exit", done));
  browser.kill();
  await Promise.race([exited, sleep(3000)]);
};
const waitForHost = async () => {
  for (let i = 0; i < 100; i++) {
    if (await api("GET", "/tabs").then(({ status }) => status === 200, () => false)) return;
    await sleep(100);
  }
  throw new Error("zatypota never started listening");
};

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
const xeet = (...args) => promisify(execFile)(bin("xeet"), args, { env });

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
    assert.equal(statSync(join(dir, "config/token")).mode & 0o777, 0o600);
  },

  async "mistakes get useful errors"() {
    assert.equal((await api("GET", "/nope")).status, 404);
    assert.equal((await api("GET", "/tabs/999999")).status, 404);
    assert.equal((await api("POST", "/tabs", { url: "nope" })).status, 400);
    assert.equal((await api("POST", "/plugins/nope/post", {})).status, 404);
    assert.equal((await api("POST", "/plugins/x/nope", {})).status, 404);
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
    assert.match(await ok("GET", `${tab}/text?selector=h1`), /^Hello/);

    const [, input] = snapshot.match(/textbox "Name" \[(e\d+)\]/);
    const [, go] = snapshot.match(/button "Go" \[(e\d+)\]/);
    await ok("POST", `${tab}/type`, { ref: input, text: "Héllo, World! 🕷", clear: true });
    await ok("POST", `${tab}/click`, { ref: go });
    assert.equal((await ok("GET", tab)).title, "clicked Héllo, World! 🕷");

    const covered = await api("POST", `${tab}/click`, { selector: "#under" });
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
    const [, ref] = (await ok("GET", `/tabs/${id}/snapshot`)).match(/button "Fetch" \[(e\d+)\]/);
    await ok("POST", `/tabs/${id}/click`, { ref });
    await sleep(500);
    const [entry] = await ok("GET", `/tabs/${id}/network`);
    assert.equal(entry.status, 200);
    assert.deepEqual(JSON.parse(entry.body), { answer: 42 });
    assert.deepEqual(await ok("GET", `/tabs/${id}/network`), []);
    await ok("DELETE", `/tabs/${id}`);
  },

  async "plugins can be edited without a reload"() {
    const file = join(extension, "plugins/e2e-temporary.js");
    const plugin = (version) => `// @action read ${home}/{page}
      eximius.actions.read = async ({ page }) => {
        await eximius.wait({ selector: "h1" });
        return [${version}, page, document.querySelector("h1").innerText];
      };`;
    try {
      for (const version of [1, 2]) {
        writeFileSync(file, plugin(version));
        assert.deepEqual(await ok("POST", "/plugins/e2e-temporary/read", { page: "a b" }),
          [version, "a b", "Hello /a%20b"]);
      }
      assert.equal((await api("POST", "/plugins/e2e-temporary/read", {})).status, 400);
    } finally {
      rmSync(file);
    }
  },

  async "xeet posts, and X notices nothing"() {
    const before = (await ok("GET", "/tabs")).length;
    const text = "Hello from xeet! 🕷\n\nüber #zig @tolly";
    const { stdout } = await xeet("post", text);
    assert.equal(stdout, "https://x.com/tolly/status/123\n");
    assert.equal(posts.length, 1);
    const [{ text: posted, seen }] = posts;
    assert.equal(posted.replace(/\s+/g, " ").trim(), text.replace(/\s+/g, " "));
    console.log("  seen by the page:", JSON.stringify(seen));
    assert.ok(seen.keys > 20);
    assert.equal(seen.untrusted, 0);
    assert.deepEqual(seen.mutations, []);
    assert.equal(seen.resizes, 0);
    assert.deepEqual(seen.newGlobals, []);
    assert.deepEqual(seen.visibility, ["visible"]);
    assert.equal(seen.focus, true);
    assert.equal(seen.webdriver, false);
    assert.equal(seen.stackRead, false);
    assert.equal(seen.paused, false);
    assert.ok(seen.clickOffset >= seen.windowY + seen.toolbar - 10, "click ignores the toolbar");
    assert.equal(seen.hostProbe, seen.closedProbe);
    await sleep(200);
    assert.equal((await ok("GET", "/tabs")).length, before, "the plugin's tab is closed");
  },

  async "xeet doesn't post what X would refuse"() {
    await assert.rejects(xeet("post", "x".repeat(281)), /not posted/);
    await assert.rejects(xeet("post", " "), /nothing to post/);
    assert.equal(posts.length, 1);
  },

  async "xeet reads the timeline"() {
    const { stdout } = await xeet("timeline");
    assert.match(stdout, /^User 0 @user0 · 2026-01-01T00:00:00Z\nPost 0\nhttps:\/\/x.com\/user0\/status\/0\n/);
    assert.equal(stdout.match(/^Post \d+$/gm).length, 10);
  },

  async "a second browser can't take over the port"() {
    const second = spawn(bin("zatypota"), ["chrome-extension://test/"], { env });
    let output = "";
    second.stdout.on("data", (chunk) => (output += chunk));
    const [code] = await new Promise((done) => second.on("exit", (...args) => done(args)));
    assert.equal(code, 1);
    assert.match(output, /"fatal":"port \d+ is already in use/);
  },

  async "a restarted browser gets its port back"() {
    await stop();
    await assert.rejects(api("GET", "/"));
    browser = start();
    await waitForHost();
  },
};

let failures = 0;
try {
  await waitForHost();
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
await stop();
rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
process.exit(failures ? 1 : 0);
