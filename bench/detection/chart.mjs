// node chart.mjs: writes index.html from results.json
import { readFileSync, writeFileSync } from "node:fs";
const [first, second] = JSON.parse(readFileSync(new URL("results.json", import.meta.url)));
const tools = [
  ["zaty", "zaty", "default"], ["zaty-net", "zaty", "while recording traffic"],
  ["patchright", "Patchright", "1.66.1"], ["nodriver", "nodriver", "0.50"],
  ["rebrowser", "rebrowser-playwright", "1.64"], ["seleniumbase-cdp", "SeleniumBase", "4.60, CDP mode"],
  ["uc", "undetected-chromedriver", "3.5.5"], ["seleniumbase", "SeleniumBase", "4.60, UC mode"],
  ["playwright", "Playwright", "1.66"], ["playwright-mcp", "Playwright MCP", "0.0.88"],
  ["stealth", "Puppeteer + stealth", "plugin 2.11"], ["puppeteer", "Puppeteer", "26.3"],
  ["selenium", "Selenium", "4.55"], ["devtools-mcp", "Chrome DevTools MCP", "1.17"],
];
const data = { rows: [["clean", "Ordinary browser", "used by hand, for comparison"], ...tools].map(([id, name, note]) => ({ id, name, note,
  ...Object.fromEntries(["headed", "headless"].map((mode) => { const a = first[`${id}-${mode}`], b = second[`${id}-${mode}`]; if (!b) return [mode, null];
    const rates = [a.rate, b.rate].sort((x, y) => x - y); return [mode, { ...b, rate: rates[0] === rates[1] ? [rates[0]] : rates }]; })),
})) };
const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>What a page can detect, tool by tool</title>
<meta name="claude:search" content="A comparison table of browser automation tools, including zaty, Playwright, Puppeteer and Selenium, and the ways a web page can detect each one. Green checks and red crosses come from local tests, with a window or headless. Also known as a bot detection or stealth comparison matrix.">
<style>
:root { color-scheme: light; --page: #f7f7f5; --surface: #ffffff; --text: #191919; --muted: #5f5f5c; --line: #e4e4e0; --good: #087f1c; --bad: #c92f30; --warn: #8a5a00; --warn-bg: #fbb315; --ours: #eef5fd; }
@media (prefers-color-scheme: dark) { :root:where(:not([data-theme="light"])) { color-scheme: dark; --page: #111111; --surface: #191919; --text: #efefef; --muted: #a3a3a0; --line: #303030; --good: #0aac23; --bad: #eb6263; --warn: #fbb315; --ours: #17222f; } }
:root[data-theme="dark"] { color-scheme: dark; --page: #111111; --surface: #191919; --text: #efefef; --muted: #a3a3a0; --line: #303030; --good: #0aac23; --bad: #eb6263; --warn: #fbb315; --ours: #17222f; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--text); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1120px; margin: 0 auto; padding: 28px 16px 48px; }
h1 { font-size: 24px; line-height: 1.25; margin: 0 0 6px; text-wrap: balance; }
h2 { font-size: 17px; margin: 28px 0 8px; }
p { margin: 0 0 10px; max-width: 75ch; } .lede { color: var(--muted); }
.modes { display: inline-flex; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; margin: 8px 0 12px; background: var(--surface); }
.modes button { font: inherit; border: 0; background: none; color: var(--muted); padding: 6px 14px; cursor: pointer; }
.modes button[aria-pressed="true"] { background: var(--text); color: var(--surface); }
.modes button:focus-visible { outline: 2px solid #257de0; outline-offset: -2px; }
.scroll { overflow-x: auto; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; }
table { border-collapse: separate; border-spacing: 0; width: 100%; font-size: 13.5px; }
th, td { border-bottom: 1px solid var(--line); padding: 7px 6px; text-align: center; vertical-align: middle; }
tbody tr:last-child > * { border-bottom: 0; }
thead th { font-weight: 600; font-size: 12px; line-height: 1.25; color: var(--muted); vertical-align: bottom; min-width: 70px; }
th[scope="row"], thead th:first-child { text-align: left; position: sticky; left: 0; background: var(--surface); padding-left: 12px; min-width: 168px; z-index: 1; border-right: 1px solid var(--line); }
th[scope="row"] { font-weight: 600; line-height: 1.25; } th small { display: block; font-weight: 400; color: var(--muted); font-size: 11.5px; }
tr.ours > * , tr.ours > th[scope="row"] { background: var(--ours); }
tr.ref > * { border-bottom: 2px solid var(--muted); }
.mark { font-weight: 700; font-size: 17px; line-height: 1; } .yes { color: var(--good); } .no { color: var(--bad); }
.rare { display: inline-block; background: var(--warn-bg); color: #191919; border-radius: 4px; padding: 0 5px; font-weight: 700; }
td small { display: block; color: var(--muted); font-size: 10.5px; font-variant-numeric: tabular-nums; margin-top: 2px; }
.docs { border-left: 2px dashed var(--muted); }
.key { display: flex; flex-wrap: wrap; gap: 4px 18px; margin: 10px 0 0; color: var(--muted); font-size: 13px; }
dl { display: grid; grid-template-columns: minmax(120px, max-content) 1fr; gap: 6px 16px; margin: 0; }
dt { font-weight: 600; } dd { margin: 0; color: var(--muted); max-width: 70ch; }
@media (max-width: 560px) { dl { grid-template-columns: 1fr; gap: 0; } dd { margin-bottom: 10px; } th[scope="row"], thead th:first-child { min-width: 128px; max-width: 140px; } }
ul { margin: 0; padding-left: 20px; max-width: 75ch; } li { margin-bottom: 4px; }
</style>
</head>
<body>
<main>
<h1>What a page can detect, tool by tool</h1>
<p class="lede">Each tool drove the same local test page, which looks for marks of automation in the browser itself. How someone clicks and types isn't counted, because a script decides that.</p>
<div class="modes" role="group" aria-label="Browser mode"><button type="button" data-mode="headed" aria-pressed="true">With a window</button><button type="button" data-mode="headless" aria-pressed="false">Headless</button></div>
<p id="summary" aria-live="polite"></p>
<div class="scroll"><table id="table"></table></div>
<div class="key"><span><span class="mark yes">✓</span> the page saw nothing</span><span><span class="mark no">✗</span> the page could tell</span><span><span class="rare">✓*</span> seen only now and then</span><span>Dashed column: not tested here, but known about each tool</span></div>
<p style="margin-top:12px"><strong>* zaty while recording traffic:</strong> only if opened with <code>--network</code>. A small frame's message then overtakes its load event more often than usual: in 3–5% of tries here, and in 1–3% in longer earlier runs. An ordinary browser does it in under 1%.</p>
<h2>What a cross means</h2>
<dl id="legend"></dl>
<h2>How much to trust this</h2>
<ul>
<li>zaty's author project wrote the test page, so it covers what we thought to check. It is not a verdict from a real bot-detection service.</li>
<li>Every tool drove the same build, Chrome for Testing 159, on Linux without a graphics card. Each ran with its defaults, except where its documentation names a stealth mode. Many crosses can be removed with extra settings or code.</li>
<li>Patchright recommends Google Chrome, which wasn't available. SeleniumBase's UC mode was driven with ordinary calls, not its special reconnecting ones.</li>
<li>Not tested: graphics fingerprints, network and TLS fingerprints, IP reputation, behavior, Google Chrome itself, and Firefox-based tools such as Camoufox.</li>
<li>Both runs gave the same mark in every cell. Where two event-order rates are shown, they are the two runs.</li>
<li>To check that the page can catch things at all, a deliberately careless script was run too. It was caught by the flag, console, script and event-order checks.</li>
</ul>
</main>
<script>
const data = ${JSON.stringify(data)};
const checks = [
  ["webdriver", "Automation flag", "navigator.webdriver is true in a browser that says it is automated."],
  ["ua", "Headless name", "The browser calls itself HeadlessChrome.", "headless"],
  ["screen", "Headless screen", "The screen is 800×600, which is what headless Chrome reports unless told otherwise.", "headless"],
  ["sizes", "Window adds up", "The window is bigger than the screen, has no frame or a very wide one, or clicks arrive at screen positions that don't match it."],
  ["scripts", "Scripts unseen", "The tool's ordinary way of running JavaScript goes through functions that the page has replaced, so the page sees it."],
  ["finding", "Clicks unseen", "The same, for how the tool finds the element it clicks."],
  ["console", "Console unread", "The page can tell that a debugger is reading its console."],
  ["order", "Event order", "Watching network traffic has changed the order in which some of the page's events arrive, mostly because of debugger features that the tool turns on."],
  ["names", "No leftovers", "Names that the tool added are left on window or document."],
  ["notifications", "Permissions agree", "Two ways of asking about notification permission give answers that contradict each other."],
];
const chrome = (row) => row.id.startsWith("zaty") ? false : true;
const table = document.getElementById("table");
const mark = (value, text) => value === "rare"
  ? '<span class="rare" role="img" aria-label="seen only now and then">✓*</span>'
  : '<span class="mark ' + (value ? "yes" : "no") + '" role="img" aria-label="' + (value ? "pass" : "fail") + (text ? ", " + text : "") + '">' + (value ? "✓" : "✗") + '</span>';
function draw(mode) {
  const shown = checks.filter((c) => !c[3] || c[3] === mode);
  const fails = (row) => shown.filter(([key]) => row[mode][key] === false).length;
  const [ref, ...rest] = data.rows;
  const rows = [ref, ...rest.filter((r) => r[mode]).sort((a, b) => (b.id.startsWith("zaty") - a.id.startsWith("zaty")) || fails(a) - fails(b))];
  table.innerHTML = '<thead><tr><th scope="col">Tool</th>' + shown.map((c) => '<th scope="col" title="' + c[2] + '">' + c[1] + '</th>').join("") + '<th scope="col" class="docs">Can drive Google Chrome</th></tr></thead><tbody>' +
    rows.map((row) => '<tr class="' + (row.id.startsWith("zaty") ? "ours" : row.id === "clean" ? "ref" : "") + '"><th scope="row">' + row.name + '<small>' + row.note + '</small></th>' +
      shown.map(([key]) => '<td>' + mark(row[mode][key]) + (key === "order" ? '<small>' + row[mode].rate.join("–") + '%</small>' : "") + '</td>').join("") +
      '<td class="docs">' + (row.id === "clean" ? "" : mark(chrome(row))) + '</td></tr>').join("") + "</tbody>";
  const clear = rest.filter((r) => r[mode] && !fails(r)).map((r) => r.name + " (" + r.note + ")");
  document.getElementById("summary").innerHTML = mode === "headed"
    ? "<strong>With a window, only zaty passed every tested check.</strong> Patchright came closest, failing one. zaty can't drive Google Chrome, though, which the others can."
    : "<strong>Headless, only zaty passed every tested check.</strong> Even an ordinary headless browser fails two of them. zaty can't drive Google Chrome, though, which the others can.";
  if (mode === "headless") rows[0].name = "Plain headless browser", table.querySelector("tr.ref th").innerHTML = "Plain headless browser<small>no tool, for comparison</small>";
  for (const button of document.querySelectorAll(".modes button")) button.setAttribute("aria-pressed", button.dataset.mode === mode);
}
document.getElementById("legend").innerHTML = checks.map((c) => "<dt>" + c[1] + (c[3] ? " (headless)" : "") + "</dt><dd>" + c[2] + "</dd>").join("");
for (const button of document.querySelectorAll(".modes button")) button.addEventListener("click", () => draw(button.dataset.mode));
draw("headed");
</script>
</body>
</html>
`;
writeFileSync(new URL("index.html", import.meta.url), page.replace("zaty's author project wrote the test page, so it covers what we thought to check.", "The people who build zaty also wrote the test page, so it covers what they thought to check.").replace('rows[0].name = "Plain headless browser", ', ""));
// the claims in the summary, checked against the data
for (const mode of ["headed", "headless"]) {
  const keys = ["webdriver", "sizes", "scripts", "finding", "console", "order", "names", "notifications", ...(mode === "headless" ? ["ua", "screen"] : [])];
  console.log(mode, data.rows.filter((r) => r[mode]).map((r) => `${r.id}:${keys.filter((k) => r[mode][k] === false).length}`).join(" "));
}
