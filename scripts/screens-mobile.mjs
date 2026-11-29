// Mobile layout screenshots + layout checks against the PRODUCTION build (dist/).
//   npm run screens:mobile            (= npm run build && node scripts/screens-mobile.mjs)
//   node scripts/screens-mobile.mjs [outDir]
// Serves dist/ with `vite preview`, drives headless Chromium with touch emulation and writes
//   docs/screens/mobile-collapsed.jpg  initial load, chrome collapsed (iPhone 14, 390x844 @3x)
//   docs/screens/mobile-layers.jpg     layers drawer open
//   docs/screens/mobile-hex.jpg        hex tapped, bottom sheet expanded
// It also checks the layout at other phone sizes, all four UI languages and landscape, and that the desktop
// layout (>= 900px) still has its header, left controls, right panel, legend and minimap.
// Exits 1 on any failed check or page error.
import fs from "node:fs";
import { preview } from "vite";
import { chromium, devices } from "playwright";

const out = process.argv[2] ?? "docs/screens";
if (!fs.existsSync("dist/index.html")) { console.error("dist/ missing: run `npm run build` first"); process.exit(1); }
fs.mkdirSync(out, { recursive: true });

const server = await preview({ preview: { port: 4180, strictPort: false, host: "127.0.0.1" }, logLevel: "error" });
const base = server.resolvedUrls.local[0];
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
const UA = devices["iPhone 14"].userAgent;
const fails = [];
const errors = [];
const fail = (where, msg) => fails.push(`${where}: ${msg}`);

async function open(w, h, dsf, { touch = true, lang = "en" } = {}) {
  const ctx = await browser.newContext(touch
    ? { userAgent: UA, viewport: { width: w, height: h }, screen: { width: w, height: h }, deviceScaleFactor: dsf, isMobile: true, hasTouch: true }
    : { viewport: { width: w, height: h }, deviceScaleFactor: dsf });
  const page = await ctx.newPage();
  const tag = `${w}x${h}`;
  page.on("pageerror", (e) => errors.push(`${tag}: ${e}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${tag}: ${m.text()}`); });
  await page.goto(`${base}?lang=${lang}`, { waitUntil: "networkidle" });
  await page.waitForFunction(() => window.swissCiv, null, { timeout: 60000 });
  await page.waitForTimeout(1500);
  return page;
}

// Runs in the page. Returns a list of problems for the given UI state.
function inspect(state) {
  const W = innerWidth, H = innerHeight, f = [];
  const el = (s) => document.querySelector(s);
  const R = (s) => el(s).getBoundingClientRect();
  const shown = (s) => {
    const e = el(s); const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
    return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0 && r.right > 0 && r.left < W && r.bottom > 0 && r.top < H;
  };
  const overlap = (a, b) => !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
  const inside = (r) => r.left >= -0.5 && r.right <= W + 0.5 && r.top >= -0.5 && r.bottom <= H + 0.5;
  const fmt = (r) => `[${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}]`;

  if (document.documentElement.scrollWidth > W || document.body.scrollWidth > W) f.push(`horizontal overflow (${document.documentElement.scrollWidth} > ${W})`);
  // 1. header: one row, title on one line and not clipped, search + 4 language buttons fully on screen, no overlaps
  const hud = R("#hud");
  if (hud.height > 64) f.push(`header is ${Math.round(hud.height)}px tall`);
  const range = document.createRange(); range.selectNodeContents(el("#title"));
  const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
  if (lines !== 1) f.push(`title wraps onto ${lines} lines`);
  if (el("#title").scrollWidth > el("#title").clientWidth + 1) f.push("title is clipped");
  const parts = [["title", R("#title")], ["search", R("#search")], ...[...document.querySelectorAll("#langs button")].map((b) => [b.textContent, b.getBoundingClientRect()])];
  if (parts.length !== 6) f.push(`expected 4 language buttons, found ${parts.length - 2}`);
  for (const [n, r] of parts) {
    if (!inside(r)) f.push(`${n} ${fmt(r)} is (partly) off-screen`);
    if (r.top < hud.top - 0.5 || r.bottom > hud.bottom + 0.5) f.push(`${n} ${fmt(r)} sticks out of the header`);
  }
  if (R("#search").width < 60) f.push(`search box only ${Math.round(R("#search").width)}px wide`);
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
    const [a, ra] = parts[i], [b, rb] = parts[j];
    // adjacent language buttons share a 1px border
    const shrink = (r) => ({ left: r.left + 1, right: r.right - 1, top: r.top, bottom: r.bottom });
    if (overlap(shrink(ra), shrink(rb))) f.push(`${a} overlaps ${b}`);
  }
  // touch targets
  for (const b of document.querySelectorAll("#langs button")) { const r = b.getBoundingClientRect(); if (r.height < 36 || r.width < 28) f.push(`language button ${b.textContent} only ${Math.round(r.width)}x${Math.round(r.height)}`); }
  for (const s of ["#layers-btn", "#sheet-toggle"]) { const r = R(s); if (r.height < 40) f.push(`${s} only ${Math.round(r.height)}px tall`); }
  if (shown("#minimap-wrap")) f.push("minimap is visible");
  if (shown("#legend")) f.push("floating legend is visible");

  const panel = R("#panel"), btn = R("#layers-btn");
  const expanded = el("#panel").classList.contains("expanded");
  const sideSheet = W > H && H <= 500; // landscape phone: expanded sheet docks on the right
  if (!shown("#layers-btn") && state !== "drawer") f.push("layers button not visible");
  if (overlap(btn, hud)) f.push("layers button overlaps the header");
  if (overlap(btn, panel)) f.push("layers button overlaps the info panel");
  if (!inside(panel)) f.push(`info panel ${fmt(panel)} off-screen`);
  if (state === "collapsed") {
    if (shown("#controls")) f.push("layers drawer is open on load");
    if (expanded) f.push("bottom sheet is expanded on load");
    if (panel.height > 72) f.push(`collapsed sheet is ${Math.round(panel.height)}px tall`);
    const area = (r) => r.width * r.height;
    const free = 1 - (area(hud) + area(panel)) / (W * H);
    if (free < 0.8) f.push(`map keeps only ${Math.round(free * 100)}% of the screen`);
  }
  if (state === "drawer") {
    if (!shown("#controls")) f.push("drawer not visible after tapping the layers button");
    const c = R("#controls");
    if (c.width > 0.86 * W) f.push(`drawer covers ${Math.round((100 * c.width) / W)}% of the width`);
    if (c.top < hud.bottom - 0.5) f.push("drawer overlaps the header");
    if (!shown("#scrim")) f.push("no scrim behind the drawer (tap-outside-to-close)");
    if (!shown("#legend-m")) f.push("legend missing from the drawer");
    for (const o of document.querySelectorAll("#controls .opt")) { const r = o.getBoundingClientRect(); if (r.height < 36) { f.push(`layer row only ${Math.round(r.height)}px tall`); break; } }
  }
  if (state === "hex") {
    const s = window.swissCiv;
    if (s.st.pinned < 0) f.push("tap did not pin a hex");
    if (!expanded) f.push("bottom sheet did not expand on tap");
    if (!shown("#panel-body")) f.push("sheet body not visible");
    if (!sideSheet && (panel.height > 0.6 * H || panel.height < 0.25 * H)) f.push(`expanded sheet is ${Math.round((100 * panel.height) / H)}% of the height`);
    if (s.st.pinned >= 0) {
      const g = s.map.geo, i = s.st.pinned;
      s.map.camera.updateMatrixWorld();
      const p = s.map.project(g.x[i], g.top[i], g.z[i]);
      const freeBottom = sideSheet ? H : panel.top, freeRight = sideSheet ? panel.left : W;
      if (!p || p[1] < hud.bottom || p[1] > freeBottom || p[0] < 0 || p[0] > freeRight) f.push(`tapped hex ended up hidden at ${p && p.map(Math.round)}`);
    }
  }
  if (state === "collapsed-pinned" && expanded) f.push("sheet did not collapse");
  if (state === "dismissed" && (expanded || window.swissCiv.st.pinned >= 0)) f.push("sheet × did not dismiss");
  return f;
}

async function check(page, where, state) {
  for (const m of await page.evaluate(inspect, state)) fail(where, m);
}

const settle = (page, ms = 900) => page.waitForTimeout(ms);
// Software WebGL is slow (frames can take > 1 s), so wait for state instead of fixed delays.
// Also waits for fly-to animations to end and for relief tiles to finish loading (frames can stall for seconds).
const settleCam = (page) => page.waitForFunction(() => {
  const m = window.swissCiv.map, p = m.camera.position, t = m.controls.target, tr = m.terrain;
  const k = [p.x, p.y, p.z, t.x, t.z].map((v) => v.toFixed(2)).join();
  const same = window.__camKey === k && !m.animating && !(tr.inflight + tr.queue.size + tr.toBuild.length);
  window.__camKey = k;
  return same;
}, null, { polling: 400, timeout: 60000 });
const drawerIs = (page, open) => page.waitForFunction((open) => {
  const c = document.querySelector("#controls"), r = c.getBoundingClientRect();
  return open ? getComputedStyle(c).visibility === "visible" && r.left >= -0.5 : getComputedStyle(c).visibility === "hidden";
}, open, { polling: 100, timeout: 15000 }).catch(() => fail("drawer", `did not ${open ? "open" : "close"} within 15 s`));
const shot = async (page, name) => {
  // SwiftShader (CPU) compiles the larger step-3 shaders on the first frames: allow it time
  await page.screenshot({ path: `${out}/${name}.jpg`, type: "jpeg", quality: 82, timeout: 180000 });
  console.log("saved", `${out}/${name}.jpg`);
};

// Tap the top face of hex i (after flying there so the tap is unambiguous).
async function tapHex(page, i, dist) {
  await page.evaluate(([i, dist]) => window.swissCiv.map.flyTo(i, dist), [i, dist]);
  await settle(page, 800);
  await settleCam(page);
  const [x, y] = await page.evaluate((i) => {
    const s = window.swissCiv, g = s.map.geo;
    s.map.camera.updateMatrixWorld();
    return s.map.project(g.x[i], g.top[i], g.z[i]);
  }, i);
  await page.touchscreen.tap(x, y);
  await settle(page, 600);
  await settleCam(page); // the sheet opening may pan the hex into the free map area
}

// ---------- main run: iPhone 14, 390x844 @3x -> the three screenshots
{
  const page = await open(390, 844, 3);
  const where = "iPhone 14 390x844";
  await check(page, `${where} load`, "collapsed");
  await shot(page, "mobile-collapsed");

  await page.tap("#layers-btn");
  await drawerIs(page, true);
  await settle(page, 300);
  await check(page, `${where} drawer`, "drawer");
  await shot(page, "mobile-layers");
  await page.touchscreen.tap(370, 500); // tap outside the drawer (on the scrim) closes it
  await drawerIs(page, false);

  const bern = await page.evaluate(() => window.swissCiv.world.cities.find((c) => c.bfs === 351).hex);
  await tapHex(page, bern, 90);
  await check(page, `${where} hex`, "hex");
  if ((await page.evaluate(() => window.swissCiv.st.pinned)) !== bern) fail(where, "tap on Bern pinned a different hex");
  await shot(page, "mobile-hex");

  await page.tap("#sheet-toggle");
  await settle(page, 400);
  await check(page, `${where} collapse`, "collapsed-pinned");
  await page.tap("#sheet-toggle");
  await settle(page, 400);
  if (!(await page.evaluate(() => document.querySelector("#panel").classList.contains("expanded")))) fail(where, "bar tap did not re-expand the sheet");
  await page.tap("#sheet-close");
  await settle(page, 400);
  await check(page, `${where} dismiss`, "dismissed");

  // search: results fit the screen, picking one pins it and opens the sheet with the place visible
  await page.tap("#search");
  await page.keyboard.type("Zermatt");
  await settle(page, 300);
  const res = await page.evaluate(() => { const r = document.querySelector("#search-results").getBoundingClientRect(); return [r.left, r.right, document.querySelectorAll("#search-results .hit").length]; });
  if (res[2] < 1) fail(where, "search returned no hits");
  if (res[0] < 0 || res[1] > 390) fail(where, `search results off-screen ${res}`);
  await page.tap("#search-results .hit");
  await settle(page, 900);
  await settleCam(page);
  await check(page, `${where} search`, "hex");

  // all four UI languages keep the header on one row
  for (const l of ["DE", "FR", "IT", "EN"]) {
    await page.tap(`#langs button:text-is("${l}")`);
    await settle(page, 300);
    await check(page, `${where} lang ${l}`, "hex");
  }
  await page.context().close();
}

// ---------- other phones / orientations (checks only)
for (const [w, h, label, langs] of [[390, 664, "iPhone 14 Safari with toolbars", ["en"]], [375, 667, "iPhone SE", ["en"]], [360, 800, "Android", ["en"]],
  [320, 568, "iPhone SE 1st gen", ["en", "fr"]], [430, 932, "iPhone 14 Pro Max", ["en"]], [820, 1180, "iPad Air portrait", ["en"]]]) {
  for (const lang of langs) {
    const page = await open(w, h, 1, { lang });
    const where = `${label} ${w}x${h} ${lang}`;
    await check(page, where, "collapsed");
    await page.tap("#layers-btn");
    await drawerIs(page, true);
    await check(page, where, "drawer");
    await page.touchscreen.tap(w - 15, h / 2);
    await drawerIs(page, false);
    const bern = await page.evaluate(() => window.swissCiv.world.cities.find((c) => c.bfs === 351).hex);
    await tapHex(page, bern, 90);
    await check(page, where, "hex");
    await page.context().close();
  }
}
{
  const page = await open(844, 390, 1);
  const where = "iPhone 14 landscape 844x390";
  await check(page, where, "collapsed");
  const bern = await page.evaluate(() => window.swissCiv.world.cities.find((c) => c.bfs === 351).hex);
  await tapHex(page, bern, 90);
  await check(page, where, "hex");
  await page.context().close();
}

// ---------- desktop (>= 900px) keeps its layout
for (const [w, h] of [[1600, 960], [900, 900]]) {
  const page = await open(w, h, 1, { touch: false });
  const where = `desktop ${w}x${h}`;
  const d = await page.evaluate(() => {
    const vis = (s) => { const e = document.querySelector(s); return getComputedStyle(e).display !== "none" && e.getBoundingClientRect().width > 0; };
    const r = (s) => { const b = document.querySelector(s).getBoundingClientRect(); return [b.left, b.top, b.width, b.height].map(Math.round); };
    return { controls: r("#controls"), panel: r("#panel"), hud: r("#hud"), W: innerWidth, H: innerHeight,
      // since step 0 the sheet bar doubles as the desktop panel header (hex name + collapse chevron)
      visible: ["#controls", "#panel", "#legend", "#minimap-wrap", "#subtitle", ".tabs", "#panel-body", ".sheet-bar", "#clean-btn"].filter((s) => !vis(s)),
      hidden: ["#layers-btn", "#scrim", "#controls-close", "#legend-m", "#restore-btn"].filter(vis) };
  });
  if (d.visible.length) fail(where, `not visible: ${d.visible.join(", ")}`);
  if (d.hidden.length) fail(where, `mobile-only elements visible: ${d.hidden.join(", ")}`);
  if (d.controls[0] !== 12 || d.controls[1] !== 66 || d.controls[2] !== 210) fail(where, `left controls moved: ${d.controls}`);
  if (d.panel[0] !== d.W - 352 || d.panel[1] !== 66 || d.panel[2] !== 340 || d.panel[3] !== d.H - 78) fail(where, `right panel moved: ${d.panel}`);
  await page.context().close();
}

await browser.close();
await server.close();
if (errors.length) fail("page", `${errors.length} page/console error(s):\n  ${errors.join("\n  ")}`);
console.log(fails.length ? `\n${fails.length} FAILED CHECK(S):\n- ${fails.join("\n- ")}` : "\nall mobile/desktop layout checks passed, 0 page errors");
process.exit(fails.length ? 1 : 0);
