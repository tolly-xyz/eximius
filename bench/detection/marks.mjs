// node marks.mjs DIR DIR: writes results.json, with pass or fail per check, tool and mode
// from two runs' raw results. With one DIR, only prints them.
import { readFileSync, writeFileSync } from "node:fs";
export const tools = ["clean", "cdp", "zaty", "zaty-net", "playwright", "patchright", "rebrowser", "puppeteer", "stealth", "selenium", "uc", "seleniumbase", "seleniumbase-cdp", "nodriver", "playwright-mcp", "devtools-mcp"];
export function marks(dir) {
  const all = {};
  for (const mode of ["headed", "headless"]) {
    const base = JSON.parse(readFileSync(`${dir}/clean-headed.json`));
    for (const t of tools) {
      let r; try { r = JSON.parse(readFileSync(`${dir}/${t}-${mode}.json`)); } catch { continue; }
      if (!r) continue;
      const d = r.dims, rate = r.order.early / r.order.of, c = r.outer;
      const off = c ? Math.abs(c.dy - d.sy - (d.oh - d.ih)) : null;
      const m = (all[`${t}-${mode}`] = {
        webdriver: !r.webdriver,
        scripts: !r.hooked.querySelector,
        finding: !r.hooked.getBoundingClientRect && !r.hooked.getElementById,
        console: !r.runtime,
        order: rate <= 0.01 ? true : rate <= 0.08 ? "rare" : false,
        names: !r.windowProps.some((p) => p.startsWith("cdc_") || p.startsWith("__")) && !r.documentProps.some((p) => !base.documentProps.includes(p)),
        notifications: (r.notification[0] === "default") === (r.notification[1] === "prompt"),
        sizes: d.ow <= d.sw && d.oh <= d.sh && d.ow - d.iw <= 20 && d.oh > d.ih && (off === null || off <= 20),
        ua: !r.uaHeadless,
        screen: !(d.sw === 800 && d.sh === 600),
      });
      m.rate = +(rate * 100).toFixed(1);
    }
  }
  return all;
}
if (process.argv[1]?.endsWith("marks.mjs")) {
  const runs = process.argv.slice(2).map((dir) => marks(dir));
  const keys = Object.keys(Object.values(runs[0])[0]).filter((k) => k !== "rate");
  console.log("".padEnd(26), keys.map((k) => k.slice(0, 6).padEnd(6)).join(" "), "order%");
  for (const [id, m] of Object.entries(runs[0])) console.log(id.padEnd(26), keys.map((k) => (m[k] === true ? "ok" : m[k] === "rare" ? "*" : "X").padEnd(6)).join(" "), m.rate);
  if (runs.length === 2) {
    const differ = Object.keys(runs[0]).flatMap((id) => keys.filter((k) => runs[0][id][k] !== runs[1][id]?.[k]).map((k) => `${id} ${k}`));
    console.log(differ.length ? `differ between the runs: ${differ.join(", ")}` : "both runs agree");
    writeFileSync(new URL("results.json", import.meta.url), JSON.stringify(runs, null, 1) + "\n");
  }
}
