// node other.mjs zaty|zaty-net|clean|cdp URL headed|headless PORT
import { spawn, execFile, execSync } from "node:child_process"; import { mkdtempSync, rmSync } from "node:fs";
const [tool, url, mode, port] = process.argv.slice(2), headless = mode === "headless", bin = process.env.BROWSER, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const result = () => fetch(url.replace("/?id=", "/result?id=")).then((x) => x.json());
const wait = async () => { for (let i = 0; i < 150; i++) { if (await result()) return; await sleep(200); } throw new Error("no result"); };
const dir = mkdtempSync("/tmp/other-");
if (tool.startsWith("zaty")) {
  const env = { ...process.env, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir }, zaty = process.env.ZATY;
  const run = (...a) => new Promise((ok, no) => execFile(zaty, a, { env, timeout: 30000 }, (e, o, err) => (e ? no(new Error(a.join(" ") + ": " + err)) : ok(o.trim()))));
  await run("open", headless ? "--headless" : "--headed", `--port=${port}`, `--browser=${bin}`, ...(tool === "zaty-net" ? ["--network"] : []), "--", "--no-sandbox", "--disable-gpu");
  if (tool === "zaty-net") await run("network", "start");
  await run("goto", url); await wait();
  if (process.env.SHOT) { await sleep(500); execSync(`cp ${process.env.SHOT}/Xvfb_screen0 ${process.env.SHOT}/copy`); }
  await run("eval", "document.querySelector('#go').textContent");
  await run("click", "#go"); await sleep(300); await run("click", "350", "330"); await sleep(1500); await run("close");
} else if (tool === "clean") {
  // an untouched browser, with a real mouse
  const c = spawn(bin, ["--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${dir}`, ...(headless ? ["--headless=new"] : []), url], { stdio: "ignore", detached: true });
  await wait();
  if (process.env.SHOT) { await sleep(500); execSync(`cp ${process.env.SHOT}/Xvfb_screen0 ${process.env.SHOT}/copy`); }
  if (!headless) {
    const d = (await result()).dims, top = d.oh - d.ih;
    for (const [x, y] of [[80, 40], [350, 330]]) { execSync(`xdotool mousemove ${d.sx + x} ${d.sy + top + y}`); await sleep(100); execSync("xdotool click 1"); await sleep(400); }
  }
  await sleep(1200); process.kill(-c.pid, "SIGKILL");
} else {
  // the control that should be caught: a script that turns everything on over the debugger
  const c = spawn(bin, ["--no-sandbox", "--disable-gpu", "--no-first-run", "--enable-automation", "--remote-debugging-port=0", `--user-data-dir=${dir}`, ...(headless ? ["--headless=new"] : []), "about:blank"], { stdio: ["ignore", "ignore", "pipe"], detached: true });
  const ws = await new Promise((done) => c.stderr.on("data", (d) => { const m = /ws:\/\/\S+/.exec(d); if (m) done(m[0]); }));
  const socket = new WebSocket(ws); await new Promise((r) => (socket.onopen = r)); let id = 0; const waiting = new Map(); socket.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m.result); };
  const send = (method, params = {}, sessionId) => new Promise((r) => { waiting.set(++id, r); socket.send(JSON.stringify({ id, method, params, sessionId })); });
  const { targetInfos } = await send("Target.getTargets"); const { sessionId } = await send("Target.attachToTarget", { targetId: targetInfos.find((t) => t.type === "page").targetId, flatten: true });
  await send("Runtime.enable", {}, sessionId); await send("Network.enable", {}, sessionId); await send("Page.navigate", { url }, sessionId); await wait();
  await send("Runtime.evaluate", { expression: "document.querySelector('#go').textContent" }, sessionId);
  for (const [x, y] of [[80, 40], [350, 330]]) { for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, sessionId); await sleep(400); }
  await sleep(1200); process.kill(-c.pid, "SIGKILL");
}
await sleep(300); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); process.exit(0);
