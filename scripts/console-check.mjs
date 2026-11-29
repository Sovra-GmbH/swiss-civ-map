// Console check for the public launch: npm run build && node scripts/console-check.mjs [shots-dir] [--webkit]
// Serves dist/ with `vite preview`, opens it in headless Chromium (GPU through ANGLE/Metal on macOS, else SwiftShader)
// at 1920x1080, 1440x900, 820x1180 (iPad portrait) and 390x844 (iPhone 14), and records EVERY console error and warning:
// the page's console calls, uncaught errors, and the browser's own messages (CDP Log domain: deprecations,
// interventions, network errors, Canvas/WebGL advice), which DevTools shows as warnings too. A session per viewport:
// the cold load, 8 s idle (the deferred loads), hover over the map, an orbit drag, a zoom into the Alps (2 m relief,
// 500 m hexes, buildings), a lens switch and the Almanac. Exit code 1 on any error or warning.
// With a folder argument it also saves the default view of each viewport as <dir>/default-<w>x<h>.png.
// --webkit: the same session in WebKit (Safari's engine; the page's console and uncaught errors, no CDP Log domain).
import { preview } from "vite";
import { chromium, devices, webkit } from "playwright";

const useWebkit = process.argv.includes("--webkit");
const shots = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? null;
const server = await preview({ preview: { port: 4196, strictPort: false, host: "127.0.0.1" }, logLevel: "error" });
const base = server.resolvedUrls.local[0];
const args = process.platform === "darwin"
  ? ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"]
  : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
const browser = useWebkit ? await webkit.launch() : await chromium.launch({ args });
const VIEWS = {
  "1920x1080": { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
  "1440x900": { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  "820x1180": { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
  "390x844": { ...devices["iPhone 14"], viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 },
};
let total = 0;
for (const [name, opts] of Object.entries(VIEWS)) {
  const ctx = await browser.newContext({ ...opts, locale: "en-US" });
  const page = await ctx.newPage();
  const msgs = [];
  const add = (kind, text) => { msgs.push(`${kind}: ${text.slice(0, 300)}`); };
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") add(`console.${m.type()}`, m.text()); });
  page.on("pageerror", (e) => add("pageerror", String(e)));
  if (!useWebkit) {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Log.enable");
    cdp.on("Log.entryAdded", ({ entry }) => { if (entry.level === "error" || entry.level === "warning") add(`browser.${entry.source}.${entry.level}`, `${entry.text}${entry.url ? ` (${entry.url})` : ""}`); });
  }
  await page.goto(base + "?lang=en");
  await page.waitForFunction(() => window.swissCiv && window.swissCiv.map.terrain.stats.rendered > 0, null, { timeout: 60000 });
  await page.waitForTimeout(8000);
  if (shots) await page.screenshot({ path: `${shots}/default-${name}${useWebkit ? "-webkit" : ""}.png` });
  const { width: w, height: h } = opts.viewport;
  for (let k = 0; k < 6; k++) { await page.mouse.move(w * (0.35 + 0.05 * k), h * 0.5); await page.waitForTimeout(120); }
  await page.mouse.move(w * 0.5, h * 0.55); await page.mouse.down(); await page.mouse.move(w * 0.62, h * 0.5, { steps: 8 }); await page.mouse.up();
  await page.waitForTimeout(800);
  await page.evaluate(() => { const m = window.swissCiv.map, x = 17.4, z = 105.2, y = m.groundY(x, z) ?? 3; m.cancelCamera(); m.controls.target.set(x, y, z); m.camera.position.set(x, y + 6, z + 5); });
  await page.waitForTimeout(6000);
  await page.evaluate(() => { const m = window.swissCiv.map, x = 81.0, z = -46.8, y = m.groundY(x, z) ?? 0.5; m.cancelCamera(); m.controls.target.set(x, y, z); m.camera.position.set(x, y + 3, z + 3); });
  await page.waitForTimeout(5000);
  await page.evaluate(() => { const r = document.querySelector('#layers input[value="population"]'); if (r) r.click(); });
  await page.waitForTimeout(800);
  await page.evaluate(() => { const a = [...document.querySelectorAll("a, button")].find((x) => /Sources|Almanac/.test(x.textContent ?? "")); a?.click(); });
  await page.waitForTimeout(1200);
  const uniq = [...new Set(msgs)];
  total += uniq.length;
  console.log(`${useWebkit ? "webkit " : ""}${name}: ${uniq.length ? uniq.length + " error/warning message(s)" : "no errors or warnings"}`);
  for (const m of uniq) console.log("   " + m);
  await ctx.close();
}
await browser.close();
await server.close();
console.log(total ? `\n${total} console error/warning message(s)` : "\nconsole clean: 0 errors, 0 warnings");
process.exit(total ? 1 : 0);
