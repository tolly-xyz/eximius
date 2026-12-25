// node mcp.mjs playwright-mcp|devtools-mcp URL headed|headless
import { spawn } from "node:child_process"; import { mkdtempSync, writeFileSync } from "node:fs";
const [tool, url, mode] = process.argv.slice(2), headless = mode === "headless", bin = process.env.BROWSER, base = new URL("node_modules/", import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let argv;
if (tool === "playwright-mcp") argv = [base + "@playwright/mcp/cli.js", "--executable-path", bin, "--no-sandbox", "--isolated", ...(headless ? ["--headless"] : [])];
else argv = [base + "chrome-devtools-mcp/out/Default/gen/src/bin/chrome-devtools-mcp.js", "--executablePath", bin, "--isolated", "--chromeArg=--no-sandbox", "--chromeArg=--disable-gpu", "--no-usage-statistics", "--no-performance-crux", ...(headless ? ["--headless"] : [])];
const child = spawn(process.execPath, argv, { stdio: ["pipe", "pipe", "pipe"], cwd: mkdtempSync("/tmp/mcp-") }); let buffer = "", nextId = 0, errors = ""; const waiting = new Map();
child.stderr.on("data", (d) => (errors += d));
child.stdout.on("data", (d) => { buffer += d; let at; while ((at = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); try { const m = JSON.parse(line); waiting.get(m.id)?.(m); } catch {} } });
const rpc = (method, params) => new Promise((done, fail) => { const id = ++nextId; waiting.set(id, (m) => (m.error ? fail(new Error(JSON.stringify(m.error))) : done(m.result))); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); setTimeout(() => fail(new Error(method + " timed out " + errors.slice(-400))), 20000); });
let pageId;
const call = async (name, args = {}) => { if (pageId !== undefined && needs.has(name)) args = { pageId, ...args }; const r = await rpc("tools/call", { name, arguments: args }); const text = r.content?.map((c) => c.text ?? "").join("\n") ?? ""; if (r.isError) throw new Error(name + ": " + text.slice(0, 300)); return text; };
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const pw = tool === "playwright-mcp";
const needs = new Set(pw ? [] : (await rpc("tools/list", {})).tools.filter((t) => t.inputSchema?.required?.includes("pageId")).map((t) => t.name));
if (pw) await call("browser_navigate", { url }); else { const made = await call("new_page", { url }); pageId = Number(/(\d+):[^\n]*\[selected\]/.exec(made)?.[1] ?? 2); }
const evaluate = (fn) => (pw ? call("browser_evaluate", { function: fn }) : call("evaluate_script", { function: fn }));
// waiting on the title without running anything in the page
for (let i = 0; i < 100; i++) { const r = await fetch(url.replace("/?id=", "/result?id=")).then((x) => x.json()); if (r) break; await sleep(200); }
await evaluate("() => document.querySelector('#go').textContent");
const snapshot = async () => (pw ? call("browser_snapshot") : call("take_snapshot"));
const s = await snapshot();
const ref = (name) => (pw ? new RegExp(`button "${name}"[^\\n]*?\\[ref=([\\w-]+)\\]`).exec(s)?.[1] : new RegExp(`uid=([\\w_-]+) button "${name}"`).exec(s)?.[1]);
for (const name of ["Go", "Inner"]) { const r = ref(name); if (!r) { console.log("no ref for", name, s.slice(-600)); continue; } if (pw) await call("browser_click", { element: name, target: r, ref: r }); else await call("click", { uid: r }); await sleep(300); }
await sleep(1500);
if (pw) await call("browser_close").catch(() => {});
child.stdin.end(); await sleep(500); child.kill(); process.exit(0);
