// node node.mjs TOOL URL headed|headless
import { createRequire } from "node:module"; import { mkdtempSync } from "node:fs"; import { spawn } from "node:child_process";
const require = createRequire(import.meta.url);
const [tool, url, mode] = process.argv.slice(2), headless = mode === "headless", bin = process.env.BROWSER, args = ["--no-sandbox", "--disable-gpu"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ready = async (title) => { for (let i = 0; i < 200; i++) { if ((await title()) === "ready") return; await sleep(100); } throw new Error("never ready"); };
if (["playwright", "patchright", "rebrowser"].includes(tool)) {
  const { chromium } = require({ playwright: "playwright", patchright: "patchright", rebrowser: "rebrowser-playwright" }[tool]);
  let page, close;
  if (tool === "patchright") { const c = await chromium.launchPersistentContext(mkdtempSync("/tmp/pr-"), { headless, executablePath: bin, args, viewport: null }); page = c.pages()[0] ?? (await c.newPage()); close = () => c.close(); }
  else { const b = await chromium.launch({ headless, executablePath: bin, args }); page = await b.newPage(); close = () => b.close(); }
  await page.goto(url); await ready(() => page.title());
  await page.evaluate(() => document.querySelector("#go").textContent);
  await page.click("#go"); await sleep(300); await page.frameLocator("#box").locator("#inner").click(); await sleep(1500); await close();
} else if (tool === "puppeteer" || tool === "stealth") {
  let puppeteer = require("puppeteer-core");
  if (tool === "stealth") { const { addExtra } = require("puppeteer-extra"); puppeteer = addExtra(puppeteer); puppeteer.use(require("puppeteer-extra-plugin-stealth")()); }
  const b = await puppeteer.launch({ headless, executablePath: bin, args }); const page = await b.newPage(); await page.goto(url); await ready(() => page.title());
  await page.evaluate(() => document.querySelector("#go").textContent);
  await page.click("#go"); await sleep(300); const frame = await (await page.$("#box")).contentFrame(); await frame.click("#inner"); await sleep(1500); await b.close();
}
process.exit(0);
