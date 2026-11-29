// Take screenshots of the running viewer: node scripts/screens.mjs [baseUrl] [outDir] [shotName...]
// Uses headless Chromium with WebGL (SwiftShader/ANGLE). Each shot = URL params + JS setup in the page.
import { chromium } from "playwright";
import fs from "node:fs";

const base = process.argv[2] ?? "http://localhost:5173/";
const out = process.argv[3] ?? "docs/screens";
const only = process.argv.slice(4);
fs.mkdirSync(out, { recursive: true });

const SHOTS = {
  terrain: { setup: (s) => { s.st.layer = "terrain"; s.applyLayer(); } },
  cantons: { setup: (s) => { s.st.layer = "canton"; s.applyLayer(); } },
  language: { lang: "fr", setup: (s) => { s.st.layer = "language"; s.st.overlays.rosti = true; s.applyLayer(); s.applyOverlays(); } },
  population: { lang: "de", setup: (s) => { s.st.layer = "population"; s.applyLayer(); } },
  rail: { setup: (s) => { s.st.layer = "terrain"; s.st.overlays.rail = true; s.applyLayer(); s.applyOverlays(); s.map.controls.target.set(70, 0, -30); s.map.camera.position.set(60, 120, 70); } },
  alps: { lang: "it", setup: (s) => { s.st.layer = "terrain"; s.applyLayer(); s.map.controls.target.set(20, 0, 85); s.map.camera.position.set(-15, 70, 150); } },
  bern: { lang: "de", hex: "bern", setup: (s) => { s.st.layer = "terrain"; s.applyLayer(); } },
  wonders: { lang: "en", setup: (s) => { s.st.layer = "wonders"; s.applyLayer(); } },
  energy: { lang: "en", setup: (s) => { s.st.layer = "energy"; s.applyLayer(); } },
  fog: { lang: "en", setup: (s) => { s.st.layer = "terrain"; s.st.overlays.fog = true; s.applyLayer(); s.applyOverlays(); } },
  civ: { lang: "de", setup: (s) => { s.st.layer = "canton"; s.applyLayer(); const i = s.world.cities.find((c) => c.bfs === 6266).hex; s.st.pinned = i; s.st.tab = "civ"; s.map.placeOutline("pin", i); s.renderPanel(); } },
};

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
const page = await browser.newPage({ viewport: { width: 1600, height: 960 }, deviceScaleFactor: 1 });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
for (const [name, shot] of Object.entries(SHOTS)) {
  if (only.length && !only.includes(name)) continue;
  const u = new URL(base);
  u.searchParams.set("lang", shot.lang ?? "en");
  await page.goto(u.toString(), { waitUntil: "networkidle" });
  await page.waitForFunction(() => window.swissCiv, null, { timeout: 60000 });
  await page.evaluate(`(${shot.setup.toString()})(window.swissCiv); window.swissCiv.renderChrome();`);
  if (shot.hex === "bern") {
    await page.evaluate(() => { const s = window.swissCiv; const b = s.world.cities.find((c) => c.bfs === 351); s.st.pinned = b.hex; s.map.placeOutline("pin", b.hex); s.map.flyTo(b.hex, 55); s.renderPanel(); });
  }
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${out}/${name}.jpg`, type: "jpeg", quality: 85 });
  console.log("saved", `${out}/${name}.jpg`);
}
console.log(errors.length ? "PAGE ERRORS:\n" + errors.join("\n") : "no page errors");
await browser.close();
