// node site.mjs PORT: the test page. GET /result?id=X returns what it saw, DELETE forgets it.
import { createServer } from "node:http";
const port = Number(process.argv[2]), results = {};
const frame = `<!doctype html><body style="margin:0"><button id=inner style="position:absolute;inset:0;width:100%;height:100%">Inner</button><script>
addEventListener("mousedown", (e) => parent.postMessage({ inner: { dx: e.screenX - e.clientX, dy: e.screenY - e.clientY, trusted: e.isTrusted } }, "*"), true);</script>`;
const page = `<!doctype html><meta charset=utf-8><title>loading</title><body style="margin:0;height:600px">
<button id=go style="position:absolute;left:20px;top:20px;width:120px;height:40px">Go</button>
<iframe id=box src="FRAME" style="position:absolute;left:300px;top:300px;width:200px;height:100px;border:0"></iframe>
<script>
const id = new URLSearchParams(location.search).get("id");
const qs = document.querySelector.bind(document);
const seen = { id, hooked: {}, runtime: false };
const post = () => fetch("/result?id=" + id, { method: "POST", body: JSON.stringify(seen) }).catch(() => {});
// calls that the page didn't make: someone's script runs among the page's own
let own = false;
for (const [proto, name] of [[Document.prototype, "querySelector"], [Document.prototype, "querySelectorAll"], [Document.prototype, "getElementById"], [Element.prototype, "getBoundingClientRect"]]) {
  const real = proto[name];
  proto[name] = function (...a) { if (!own) seen.hooked[name] = (new Error().stack || "").split("\\n").slice(2, 4).join(" | ").slice(0, 200); return real.apply(this, a); };
}
// is something reading the console over the debugger?
function probe() {
  const before = Error.prepareStackTrace;
  own = true; Error.prepareStackTrace = (error, calls) => { seen.runtime = true; return ""; }; console.debug(new Error()); Error.prepareStackTrace = before; own = false;
}
const statics = async () => {
  seen.webdriver = navigator.webdriver;
  seen.ua = navigator.userAgent;
  seen.brands = navigator.userAgentData?.brands.map((b) => b.brand).join(",");
  seen.uaHeadless = /Headless/i.test(navigator.userAgent + seen.brands);
  seen.windowProps = Object.getOwnPropertyNames(window);
  seen.documentProps = Object.getOwnPropertyNames(document);
  seen.navigatorOwn = Object.getOwnPropertyNames(navigator);
  seen.dims = { iw: innerWidth, ih: innerHeight, ow: outerWidth, oh: outerHeight, sw: screen.width, sh: screen.height, aw: screen.availWidth, ah: screen.availHeight, sx: screenX, sy: screenY, dpr: devicePixelRatio };
  seen.notification = [Notification.permission, (await navigator.permissions.query({ name: "notifications" })).state];
  seen.plugins = navigator.plugins.length;
  seen.languages = navigator.languages.join(",");
  seen.chrome = typeof window.chrome;
  // the toString of a natively implemented getter says so
  const get = Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver")?.get;
  seen.webdriverNative = get ? /\\[native code\\]/.test(Function.prototype.toString.call(get)) : false;
  seen.patched = [[Navigator.prototype, ["webdriver", "plugins", "languages", "vendor", "hardwareConcurrency", "userAgent", "permissions"]], [HTMLIFrameElement.prototype, ["contentWindow"]], [HTMLMediaElement.prototype, ["canPlayType"]], [WebGLRenderingContext.prototype, ["getParameter"]], [Permissions.prototype, ["query"]]].flatMap(([proto, names]) => names.filter((n) => { const d = Object.getOwnPropertyDescriptor(proto, n); const fn = d && (d.get || d.value); return fn && !/\\{\\s*\\[native code\\]\\s*\\}$/.test(Function.prototype.toString.call(fn)); }).map((n) => proto.constructor.name + "." + n));
};
const once = () => new Promise((done) => {
  const f = document.createElement("iframe"); let order = "";
  const add = (c) => { order += c; if (order.length === 2) { removeEventListener("message", on); f.remove(); done(order); } };
  const on = (e) => e.data === "hi" && add("m");
  addEventListener("message", on); f.onload = () => add("l"); f.src = "/child"; document.body.append(f);
});
document.addEventListener("mousedown", (e) => { if (e.target.id !== "go") return; seen.outer = { dx: e.screenX - e.clientX, dy: e.screenY - e.clientY, trusted: e.isTrusted }; post(); }, true);
addEventListener("message", (e) => { if (e.data?.inner) { seen.inner = e.data.inner; post(); } });
addEventListener("load", async () => {
  own = true; await statics(); own = false;
  const timer = setInterval(probe, 250); probe();
  await new Promise((r) => setTimeout(r, 300));
  let early = 0; const N = 600; for (let i = 0; i < N; i++) early += (await once()) === "ml";
  seen.order = { early, of: N };
  setInterval(post, 500); await post();
  document.title = "ready";
});
</script>`;
createServer((q, r) => {
  const url = new URL(q.url, "http://x");
  if (url.pathname === "/result") {
    if (q.method === "POST") { let b = ""; q.on("data", (d) => (b += d)); return q.on("end", () => { results[url.searchParams.get("id")] = JSON.parse(b); r.end(); }); }
    if (q.method === "DELETE") delete results[url.searchParams.get("id")];
    return r.end(JSON.stringify(results[url.searchParams.get("id")] ?? null));
  }
  r.setHeader("content-type", "text/html");
  r.end(url.pathname === "/child" ? `<script>parent.postMessage("hi", "*")</script>` : url.pathname === "/frame" ? frame : page.replace("FRAME", `http://localhost:${port}/frame`));
}).listen(port);
