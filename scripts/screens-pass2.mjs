// Pass 2 screenshots + performance numbers against the PRODUCTION build (dist/).
//   npm run screens:pass2            (= npm run build && node scripts/screens-pass2.mjs)
//   node scripts/screens-pass2.mjs [outDir] [shot...]
// Serves dist/ with `vite preview` and drives headless Chromium. It uses the machine's GPU through ANGLE/Metal
// when available (falls back to SwiftShader), so frame times are those of this machine, not of a phone.
// Writes docs/screens/pass2-*.jpg and docs/perf-pass2.json. Exits 1 on page errors.
import fs from "node:fs";
import { preview } from "vite";
import { chromium, devices } from "playwright";

const out = process.argv[2] ?? "docs/screens";
const only = process.argv.slice(3);
if (!fs.existsSync("dist/index.html")) { console.error("dist/ missing: run `npm run build` first"); process.exit(1); }
fs.mkdirSync(out, { recursive: true });

const server = await preview({ preview: { port: 4181, strictPort: false, host: "127.0.0.1" }, logLevel: "error" });
const base = server.resolvedUrls.local[0];
const gpuArgs = ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"];
const swArgs = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
let browser = await chromium.launch({ args: process.platform === "darwin" ? gpuArgs : swArgs });
const errors = [];
const perf = { date: new Date().toISOString(), views: {} };

// world coords: x = (E - 2600000) / 1000, z = -(N - 1200000) / 1000, y = height km x exaggeration
const VIEWS = {
  // desktop
  "pass2-overview": { layer: "terrain" },
  "pass2-alps": { layer: "terrain", tgt: [19.2, 3.1, 105.6], cam: [29.5, 9.4, 96.5] }, // Matterhorn from above Zermatt
  "pass2-alps-x1": { layer: "terrain", tgt: [19.2, 3.1, 105.6], cam: [29.5, 9.4, 96.5], exag: 1 }, // same, true scale
  "pass2-city": { layer: "terrain", tgt: [83.0, 0.42, -47.6], cam: [85.0, 2.0, -42.6], wait: "buildings" }, // Zürich
  "pass2-lake-forest": { layer: "terrain", tgt: [72, 0.45, -4], cam: [64, 3.25, 6] }, // Lake Lucerne, Bürgenstock
  "pass2-cantons": { layer: "canton", tgt: [60, 0.6, 12], cam: [40, 70, 95] },
  "pass2-population": { layer: "population", tgt: [80, 0.45, -45], cam: [62, 22, -10] },
  "pass2-rail": { layer: "terrain", tgt: [42, 0.6, -15], cam: [30, 30, 25] },
  "pass2-valais": { layer: "terrain", tgt: [-5, 0.6, 85], cam: [-40, 26, 108] },
  "pass2-rhine": { layer: "terrain", tgt: [158, 0.6, -20], cam: [150, 19, 22] },
  "pass2-geneva": { layer: "terrain", tgt: [-68, 0.45, 48], cam: [-48, 18, 82] },
  "pass2-jura": { layer: "terrain", tgt: [-30, 1.0, -22], cam: [-14, 13, 4] },
  "pass2-ticino": { layer: "terrain", tgt: [108, 0.4, 98], cam: [104, 24, 64] },
};

async function settle(page, ms = 600) {
  // wait until no relief tile is loading/queued/unbuilt, then a little more
  for (let k = 0; k < 80; k++) {
    const busy = await page.evaluate(() => { const t = window.swissCiv.map.terrain; return t.inflight + t.queue.size + t.toBuild.length; });
    if (!busy) break;
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(ms);
}

async function measure(page, frames = 120) {
  return page.evaluate((frames) => new Promise((res) => {
    const s = window.swissCiv, m = s.map;
    const cpu = [], dt = [];
    let last = performance.now(), n = 0;
    const tick = () => {
      const now = performance.now();
      dt.push(now - last); last = now; cpu.push(m.frameMs);
      if (++n < frames) requestAnimationFrame(tick);
      else {
        const sorted = [...dt].sort((a, b) => a - b);
        const gl = m.renderer.getContext(), dbg = gl.getExtension("WEBGL_debug_renderer_info");
        res({
          gpu: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : "?",
          frameMsMean: +(dt.slice(5).reduce((a, b) => a + b, 0) / (dt.length - 5)).toFixed(2),
          frameMsP95: +sorted[Math.floor(sorted.length * 0.95)].toFixed(2),
          cpuMsMean: +(cpu.reduce((a, b) => a + b, 0) / cpu.length).toFixed(2),
          triangles: m.renderer.info.render.triangles, drawCalls: m.renderer.info.render.calls,
          terrainTiles: m.terrain.stats.rendered, terrainTriangles: m.terrain.stats.triangles,
          tilesLoaded: m.terrain.stats.loaded, tileBytes: m.terrain.stats.bytes,
          trees: s.trees.count, buildings: s.buildings.stats, bootMs: s.bootMs, pixelRatio: m.renderer.getPixelRatio(),
        });
      }
    };
    requestAnimationFrame(tick);
  }), frames);
}

async function shoot(page, name, v) {
  await page.evaluate(async (v) => {
    const s = window.swissCiv;
    await s.geoReady;
    s.map.setExag(v.exag ?? 2);
    s.st.layer = v.layer; s.applyLayer(); s.renderChrome(); // renderChrome redraws the sliders with the new value
    if (v.tgt) {
      const e = 2; // view heights are given for x2; at x1 keep the same camera so the relief difference shows
      s.map.controls.target.set(v.tgt[0], v.tgt[1] * (v.exag ?? 2) / e, v.tgt[2]);
      s.map.camera.position.set(v.cam[0], v.cam[1], v.cam[2]);
    }
  }, v);
  await settle(page, 400);
  if (v.wait === "buildings") {
    await page.waitForFunction(() => window.swissCiv.buildings.stats.cities > 0, null, { timeout: 60000 }).catch(() => {});
  }
  await settle(page, 1200);
  const p = await measure(page, 90);
  await page.screenshot({ path: `${out}/${name}.jpg`, type: "jpeg", quality: 84 });
  perf.views[name] = p;
  console.log(name, JSON.stringify(p));
}

async function openPage(ctxOpts, lang = "en") {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  const t0 = Date.now();
  await page.goto(`${base}?lang=${lang}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.swissCiv, null, { timeout: 120000 });
  const firstFrame = Date.now() - t0;
  await settle(page, 300);
  const settled = Date.now() - t0;
  return { page, ctx, firstFrame, settled };
}

// ---------------- desktop
{
  const { page, ctx, firstFrame, settled } = await openPage({ viewport: { width: 1600, height: 960 }, deviceScaleFactor: 1 });
  perf.desktopLoad = { viewport: "1600x960", interactiveMs: firstFrame, overviewSettledMs: settled };
  for (const [name, v] of Object.entries(VIEWS)) {
    if (only.length && !only.includes(name)) continue;
    await shoot(page, name, v);
  }
  await ctx.close();
}

// ---------------- iPhone 14 (390 x 844 @3x, touch)
const phone = { ...devices["iPhone 14"], deviceScaleFactor: 3 };
if (!only.length || only.some((x) => x.startsWith("pass2-mobile"))) {
  const { page, ctx, firstFrame, settled } = await openPage(phone);
  perf.mobileLoad = { viewport: "390x844@3 (emulated on this machine)", interactiveMs: firstFrame, overviewSettledMs: settled };
  await settle(page, 800);
  perf.views["pass2-mobile-overview"] = await measure(page, 90);
  await page.screenshot({ path: `${out}/pass2-mobile-overview.jpg`, type: "jpeg", quality: 82 });
  console.log("pass2-mobile-overview", JSON.stringify(perf.views["pass2-mobile-overview"]));
  // Alps close-up
  await page.evaluate(() => { const s = window.swissCiv, e = s.map.exag; s.map.controls.target.set(19.2, 3.1 * e / 2, 105.6); s.map.camera.position.set(27, 10.5 * e / 2, 92); });
  await settle(page, 1500);
  perf.views["pass2-mobile-alps"] = await measure(page, 90);
  await page.screenshot({ path: `${out}/pass2-mobile-alps.jpg`, type: "jpeg", quality: 82 });
  console.log("pass2-mobile-alps", JSON.stringify(perf.views["pass2-mobile-alps"]));
  // tap on Bern: the bottom sheet opens with the hex details
  await page.evaluate(() => { const s = window.swissCiv; const b = s.world.cities.find((c) => c.bfs === 351); s.map.flyTo(b.hex, 30); });
  await page.waitForTimeout(1200);
  await settle(page, 800);
  const pt = await page.evaluate(() => { const s = window.swissCiv; const b = s.world.cities.find((c) => c.bfs === 351); s.map.camera.updateMatrixWorld(); return s.map.project(s.map.geo.x[b.hex], s.map.geo.top[b.hex], s.map.geo.z[b.hex]); });
  await page.touchscreen.tap(pt[0], pt[1]);
  await page.waitForTimeout(1200);
  await settle(page, 800);
  const pinned = await page.evaluate(() => { const s = window.swissCiv; return s.st.pinned === s.world.cities.find((c) => c.bfs === 351).hex; });
  if (!pinned) errors.push("mobile: tap on Bern did not pin the Bern hex");
  perf.views["pass2-mobile-hex"] = await measure(page, 90);
  await page.screenshot({ path: `${out}/pass2-mobile-hex.jpg`, type: "jpeg", quality: 82 });
  console.log("pass2-mobile-hex", JSON.stringify(perf.views["pass2-mobile-hex"]));
  // Zürich buildings on the phone
  await page.evaluate(() => { window.swissCiv.pinHex(-1); const s = window.swissCiv, e = s.map.exag; s.map.controls.target.set(83.0, 0.42 * e / 2, -47.6); s.map.camera.position.set(84.6, 3.2 * e / 2, -41.0); });
  await page.waitForFunction(() => window.swissCiv.buildings.stats.cities > 0, null, { timeout: 60000 }).catch(() => {});
  await settle(page, 1500);
  perf.views["pass2-mobile-city"] = await measure(page, 90);
  await page.screenshot({ path: `${out}/pass2-mobile-city.jpg`, type: "jpeg", quality: 82 });
  console.log("pass2-mobile-city", JSON.stringify(perf.views["pass2-mobile-city"]));
  await ctx.close();
}

// ---------------- asset sizes
const du = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((a, d) => a + (d.isDirectory() ? du(`${dir}/${d.name}`) : fs.statSync(`${dir}/${d.name}`).size), 0);
const count = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((a, d) => a + (d.isDirectory() ? count(`${dir}/${d.name}`) : 1), 0);
perf.assets = {
  distMB: +(du("dist") / 1e6).toFixed(1),
  terrainMB: +(du("dist/terrain") / 1e6).toFixed(1), terrainFiles: count("dist/terrain"),
  geoMB: +(du("dist/geo") / 1e6).toFixed(2), buildingsMB: +(du("dist/buildings") / 1e6).toFixed(2), dataMB: +(du("dist/data") / 1e6).toFixed(2),
  jsKB: +(fs.readdirSync("dist/assets").filter((f) => f.endsWith(".js")).reduce((a, f) => a + fs.statSync(`dist/assets/${f}`).size, 0) / 1e3).toFixed(1),
};
if (!only.length) fs.writeFileSync("docs/perf-pass2.json", JSON.stringify(perf, null, 1));
console.log(JSON.stringify(perf.assets), perf.desktopLoad, perf.mobileLoad);
console.log(errors.length ? "PAGE ERRORS:\n" + errors.join("\n") : "0 page errors");
await browser.close();
await server.close();
process.exit(errors.length ? 1 : 0);
