// Per-step screenshots + behaviour checks for pass 2b / pass 3, against the PRODUCTION build (dist/).
//   npm run build && node scripts/screens-steps.mjs step0 [step1 ...]
// Serves dist/ with `vite preview`, drives headless Chromium (GPU through ANGLE/Metal on macOS, else SwiftShader).
// Writes docs/screens/<names from the brief>.jpg. Exits 1 on any failed check or page error.
import fs from "node:fs";
import { preview } from "vite";
import { chromium, devices } from "playwright";

const steps = process.argv.slice(2);
if (!steps.length) { console.error("usage: node scripts/screens-steps.mjs step0 [step1 ...]"); process.exit(2); }
if (!fs.existsSync("dist/index.html")) { console.error("dist/ missing: run `npm run build` first"); process.exit(1); }
const out = "docs/screens";
fs.mkdirSync(out, { recursive: true });

const server = await preview({ preview: { port: 4182, strictPort: false, host: "127.0.0.1" }, logLevel: "error" });
const base = server.resolvedUrls.local[0];
const args = process.platform === "darwin"
  ? ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"]
  : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
const browser = await chromium.launch({ args });
const fails = [];
const errors = [];
const warnings = new Set();
const fail = (where, msg) => { fails.push(`${where}: ${msg}`); console.log(`  FAIL ${where}: ${msg}`); };
const ok = (cond, where, msg) => { if (!cond) fail(where, msg); return cond; };

export const DESKTOP = { viewport: { width: 1600, height: 960 }, deviceScaleFactor: 1 };
export const PHONE = { ...devices["iPhone 14"], deviceScaleFactor: 3 };

async function open(ctxOpts, query = "lang=en", setup = null, expectErr = null) {
  const ctx = await browser.newContext(ctxOpts);
  if (setup) await setup(ctx);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    const exp = expectErr && expectErr.test(m.text());
    if (m.type() === "error" && !exp) errors.push(m.text());
    if (m.type() === "warning" && !exp) warnings.add(m.text().slice(0, 300)); // public launch: no warnings either
  });
  await page.goto(`${base}?${query}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.swissCiv, null, { timeout: 120000 });
  await settle(page, 500);
  return { ctx, page };
}

async function settle(page, ms = 800) {
  for (let k = 0; k < 80; k++) {
    const busy = await page.evaluate(() => { const s = window.swissCiv, t = s.map.terrain; return t.inflight + t.queue.size + t.toBuild.length + (s.map.animating ? 1 : 0); });
    if (!busy) break;
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(ms);
}

async function shot(page, name, q = 84) {
  await page.screenshot({ path: `${out}/${name}.jpg`, type: "jpeg", quality: q });
  console.log("  saved", `${out}/${name}.jpg`);
}

/** In-page: visibility + rect of a selector. */
const vis = (page, sel) => page.evaluate((sel) => {
  const e = document.querySelector(sel);
  if (!e) return { exists: false, shown: false };
  const cs = getComputedStyle(e), r = e.getBoundingClientRect();
  return { exists: true, shown: cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0, x: r.x, y: r.y, w: r.width, h: r.height, radius: parseFloat(cs.borderTopLeftRadius) };
}, sel);

const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.body.scrollWidth <= innerWidth);

// ------------------------------------------------------------------ step 0: collapse / expand + clean view
async function step0() {
  console.log("step0: collapse/expand + clean view");
  const CARDS = ["layers", "overlays", "view", "legend", "minimap"];
  const PANELS = ["#hud", "#controls", "#panel", "#legend", "#minimap-wrap"];
  // ---- desktop
  {
    const { ctx, page } = await open(DESKTOP);
    const W = "desktop";
    // a pinned hex so the info panel shows content in the expanded shot
    await page.evaluate(() => { const s = window.swissCiv; const z = s.world.cities.find((c) => c.bfs === 261).hex; s.pinHex(z); });
    await settle(page, 600);
    for (const c of CARDS) {
      const r = await page.evaluate((c) => { const e = document.querySelector(`.card[data-card="${c}"]`); const h = e?.querySelector(".card-h"); return e && h ? { chev: !!h.querySelector(".chev"), exp: h.getAttribute("aria-expanded"), body: getComputedStyle(e.querySelector(".card-b")).display } : null; }, c);
      ok(r && r.chev && r.exp === "true" && r.body !== "none", W, `card ${c} should start expanded with a chevron (${JSON.stringify(r)})`);
    }
    ok((await vis(page, "#sheet-toggle .chev")).shown, W, "info panel header has a chevron");
    ok((await vis(page, "#clean-btn")).shown, W, "clean-view button visible in the header");
    await shot(page, "pass2b-desktop-expanded");
    // collapse every card + the info panel by clicking the headers
    for (const c of CARDS) await page.click(`.card[data-card="${c}"] .card-h`);
    await page.click("#sheet-toggle");
    await page.waitForTimeout(300);
    for (const c of CARDS) {
      const r = await page.evaluate((c) => { const e = document.querySelector(`.card[data-card="${c}"]`); return { col: e.classList.contains("collapsed"), body: getComputedStyle(e.querySelector(".card-b")).display, exp: e.querySelector(".card-h").getAttribute("aria-expanded") }; }, c);
      ok(r.col && r.body === "none" && r.exp === "false", W, `card ${c} did not collapse (${JSON.stringify(r)})`);
    }
    const p = await vis(page, "#panel");
    ok(p.shown && p.h < 60, W, `info panel should collapse to its header bar (h=${p.h})`);
    ok((await vis(page, "#sheet-title")).shown, W, "collapsed panel still shows the hex name");
    await shot(page, "pass2b-desktop-collapsed");
    // state survives a reload
    await page.reload({ waitUntil: "load" });
    await page.waitForFunction(() => window.swissCiv, null, { timeout: 120000 });
    await settle(page, 300);
    const restored = await page.evaluate((cards) => cards.map((c) => document.querySelector(`.card[data-card="${c}"]`).classList.contains("collapsed")).concat(document.querySelector("#panel").classList.contains("collapsed")), CARDS);
    ok(restored.every(Boolean), W, `collapsed state not restored after reload (${restored})`);
    // expand again, then clean view via the keyboard
    for (const c of CARDS) await page.click(`.card[data-card="${c}"] .card-h`);
    await page.click("#sheet-toggle");
    await page.evaluate(() => { const s = window.swissCiv; s.pinHex(-1); });
    await page.mouse.move(800, 500);
    await page.keyboard.press("h");
    await page.waitForTimeout(400);
    for (const sel of PANELS) ok(!(await vis(page, sel)).shown, W, `${sel} still visible in clean view`);
    const rb = await vis(page, "#restore-btn");
    ok(rb.shown && rb.w >= 60 && rb.h >= 30, W, `restore button missing or tiny (${JSON.stringify(rb)})`);
    await settle(page, 400);
    await shot(page, "pass2b-desktop-clean");
    await page.keyboard.press("h");
    await page.waitForTimeout(300);
    for (const sel of PANELS) ok((await vis(page, sel)).shown, W, `${sel} not back after pressing H again`);
    // the button + restore pill route
    await page.click("#clean-btn");
    await page.waitForTimeout(200);
    ok(!(await vis(page, "#hud")).shown, W, "clean button did not hide the panels");
    await page.click("#restore-btn");
    await page.waitForTimeout(200);
    ok((await vis(page, "#hud")).shown && !(await vis(page, "#restore-btn")).shown, W, "restore pill did not bring the panels back");
    // typing an h into the search box must not toggle the clean view
    await page.click("#search");
    await page.keyboard.type("Chur");
    await page.waitForTimeout(200);
    ok(!(await page.evaluate(() => document.body.classList.contains("clean"))), W, "typing 'h' in search toggled clean view");
    ok((await page.evaluate(() => document.querySelectorAll("#search-results .hit").length)) > 0, W, "search still works");
    ok(await noOverflow(page), W, "horizontal overflow");
    // review fixes: H works after clicking a layer radio; H is ignored while the credits dialog is open
    await page.keyboard.press("Escape");
    await page.click('#layers input[value="canton"]');
    await page.keyboard.press("h");
    await page.waitForTimeout(200);
    ok(await page.evaluate(() => document.body.classList.contains("clean")), W, "H ignored after clicking a layer radio");
    ok(await page.evaluate(() => document.activeElement?.id === "restore-btn"), W, "focus not moved to the restore pill");
    await page.keyboard.press("h");
    await page.click('#layers input[value="terrain"]');
    await page.click("#credits-btn");
    await page.keyboard.press("h");
    await page.waitForTimeout(200);
    ok(!(await page.evaluate(() => document.body.classList.contains("clean"))), W, "H toggled clean view behind the credits dialog");
    await page.keyboard.press("Escape");
    await ctx.close();
  }
  // narrow desktop in German / French: the header must stay one row
  for (const lang of ["de", "fr"]) {
    const { ctx, page } = await open({ viewport: { width: 900, height: 900 }, deviceScaleFactor: 1 }, `lang=${lang}`);
    const hud = await vis(page, "#hud"), ctl = await vis(page, "#controls");
    ok(hud.h <= 66 && ctl.y >= hud.y + hud.h, `desktop 900px ${lang}`, `header ${hud.h}px tall, controls start at ${ctl.y}`);
    await ctx.close();
  }
  // ---- phone (iPhone 14)
  {
    const { ctx, page } = await open(PHONE);
    const W = "phone";
    ok((await vis(page, "#clean-btn")).shown, W, "clean-view button visible");
    const cb = await vis(page, "#clean-btn"), lb = await vis(page, "#layers-btn"), hud = await vis(page, "#hud");
    ok(cb.w >= 40 && cb.h >= 40, W, `clean button touch target ${cb.w}x${cb.h}`);
    ok(cb.y >= hud.y + hud.h - 0.5 && (cb.x >= lb.x + lb.w || cb.y >= lb.y + lb.h), W, "clean button overlaps header or layers pill");
    // drawer: collapse the three cards -> compact pills
    await page.tap("#layers-btn");
    await page.waitForFunction(() => getComputedStyle(document.querySelector("#controls")).visibility === "visible", null, { timeout: 15000 });
    for (const c of ["layers", "overlays", "view"]) await page.tap(`.card[data-card="${c}"] .card-h`);
    await page.waitForTimeout(400);
    for (const c of ["layers", "overlays", "view"]) {
      const h = await vis(page, `.card[data-card="${c}"] .card-h`);
      ok(h.shown && h.h >= 40 && h.h <= 48 && h.radius >= 16, W, `collapsed ${c} card is not a compact pill (${JSON.stringify(h)})`);
    }
    await settle(page, 300);
    await shot(page, "pass2b-mobile-collapsed", 82);
    // expand them back (the existing mobile checks expect expanded cards), close the drawer
    for (const c of ["layers", "overlays", "view"]) await page.tap(`.card[data-card="${c}"] .card-h`);
    await page.tap("#controls-close");
    await page.waitForFunction(() => getComputedStyle(document.querySelector("#controls")).visibility === "hidden", null, { timeout: 15000 });
    // clean view
    await page.tap("#clean-btn");
    await page.waitForTimeout(400);
    for (const sel of ["#hud", "#layers-btn", "#panel", "#clean-btn"]) ok(!(await vis(page, sel)).shown, W, `${sel} still visible in clean view`);
    const rb = await vis(page, "#restore-btn");
    ok(rb.shown && rb.h >= 44 && rb.x + rb.w <= 390 && rb.x >= 0, W, `restore pill missing / too small / off screen (${JSON.stringify(rb)})`);
    ok(await noOverflow(page), W, "horizontal overflow in clean view");
    await settle(page, 300);
    await shot(page, "pass2b-mobile-clean", 82);
    await page.tap("#restore-btn");
    await page.waitForTimeout(300);
    for (const sel of ["#hud", "#layers-btn", "#panel", "#clean-btn"]) ok((await vis(page, sel)).shown, W, `${sel} not back after restore`);
    // review fixes: in clean view a tap on the map keeps the camera on Switzerland; the search list sits above the clean button
    await page.tap("#clean-btn");
    await page.waitForTimeout(300);
    await page.touchscreen.tap(195, 430);
    await settle(page, 600);
    const tg = await page.evaluate(() => window.swissCiv.map.controls.target.toArray());
    ok(tg[0] > -130 && tg[0] < 250 && tg[2] > -110 && tg[2] < 140, W, `clean-view tap moved the camera off the map (${tg.map((v) => v.toFixed(1))})`);
    await page.evaluate(() => window.swissCiv.pinHex(-1));
    await page.tap("#restore-btn");
    await page.waitForTimeout(300);
    await page.tap("#search");
    await page.keyboard.type("Zu");
    await page.waitForTimeout(300);
    const top = await page.evaluate(() => { const b = document.querySelector("#clean-btn").getBoundingClientRect(); const e = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return e?.closest("#search-results") ? "results" : e?.id || e?.tagName; });
    ok(top === "results", W, `the clean button covers the search results (${top})`);
    await page.evaluate(() => { const s = document.querySelector("#search"); s.value = ""; s.dispatchEvent(new Event("input")); s.blur(); });
    // the bottom sheet still opens and closes
    await page.tap("#sheet-toggle");
    await page.waitForTimeout(300);
    ok(await page.evaluate(() => document.querySelector("#panel").classList.contains("expanded")), W, "bottom sheet did not expand");
    await page.tap("#sheet-toggle");
    await page.waitForTimeout(300);
    ok(!(await page.evaluate(() => document.querySelector("#panel").classList.contains("expanded"))), W, "bottom sheet did not collapse");
    await ctx.close();
  }
}


// ------------------------------------------------------------------ step 1: camera tours
/** In-page: seek the loaded tour to the fraction where its target is closest to a named stop (offset in fraction). */
async function seekNear(page, stopName, offset = 0) {
  return page.evaluate(([stopName, offset]) => {
    const T = window.swissCiv.tours;
    const st = T.tour.stops.find((s) => s.name === stopName);
    const x = (st.e - 2600000) / 1000, z = -(st.n - 1200000) / 1000;
    let best = 0, bd = Infinity;
    for (let f = 0; f <= 1.0001; f += 0.002) {
      T.seek(f);
      const tg = window.swissCiv.map.controls.target;
      const d = Math.hypot(tg.x - x, tg.z - z);
      if (d < bd) { bd = d; best = f; }
    }
    T.seek(Math.max(0, Math.min(1, best + offset)));
    return { f: best, d: bd };
  }, [stopName, offset]);
}

/** In-page: walk the whole tour and check the camera never goes below the relief + clearance. */
const clearanceScan = (page) => page.evaluate(() => {
  const s = window.swissCiv, T = s.tours, m = s.map;
  const bad = [];
  for (let k = 0; k <= 40; k++) {
    T.seek(k / 40);
    const c = m.camera.position, g = m.groundY(c.x, c.z);
    if (g !== null && c.y < g + 0.2) bad.push([k / 40, +(c.y - g).toFixed(3)]);
  }
  return bad;
});

async function step1() {
  console.log("step1: camera tours");
  const W = "desktop";
  const { ctx, page } = await open(DESKTOP, "lang=en#tour=gotthard");
  const started = await page.waitForFunction(() => window.swissCiv.tours.playing, null, { timeout: 30000 }).then(() => true, () => false);
  ok(started, W, "#tour=gotthard did not start the tour");
  ok((await vis(page, "#tourbar")).shown, W, "tour bar not shown");
  ok(await page.evaluate(() => location.hash === "#tour=gotthard"), W, "hash not kept");
  ok(await page.evaluate(() => window.swissCiv.st.overlays.rail === true), W, "Gotthard tour should show rail");
  // the fly-in from the overview: speed changes gradually (no frame more than 2.5x the previous one once moving)
  // the fly-in (wall clock; the tour clock waits for it): speed changes gradually; slow frames are skipped
  const intro = await page.evaluate(() => new Promise((res) => {
    const m = window.swissCiv.map, T = window.swissCiv.tours, v = [], slow = [];
    let prev = m.camera.position.clone(), w0 = performance.now(), held = T.t;
    const f = (now) => {
      const c = m.camera.position, dt = (now - w0) / 1000;
      if (dt > 0.04) slow.push(Math.round(dt * 1000)); else if (dt > 0.004) v.push(c.distanceTo(prev) / dt);
      prev = c.clone(); w0 = now;
      if (T.blending && v.length < 600) requestAnimationFrame(f); else res({ v, slow, held: T.t - held });
    };
    requestAnimationFrame(f);
  }));
  const iv = intro.v;
  const spikes = iv.slice(2).filter((s, k) => s > 20 && iv[k + 1] > 5 && s > iv[k + 1] * 2.5);
  ok(!spikes.length, W, `fly-in has sudden speed changes (${spikes.slice(0, 4).map((x) => x.toFixed(0))} km/s)`);
  ok(intro.held < 50, W, `the tour clock ran during the fly-in (${intro.held} ms): the first stop would be skipped`);
  console.log(`  fly-in: ${iv.length} frames, ${intro.slow.length} frames slower than 40 ms (${intro.slow.slice(0, 8).join(", ")} ms)`);
  // smooth playback after the fly-in: camera speed per unit of tour time changes gradually, camera stays above ground
  const play = await page.evaluate(() => new Promise((res) => {
    const m = window.swissCiv.map, T = window.swissCiv.tours, v = [], low = [], slow = [];
    let prev = m.camera.position.clone(), t0 = T.t, w0 = performance.now(), n = 0;
    const f = (now) => {
      const c = m.camera.position, dt = (T.t - t0) / 1000;
      if (now - w0 > 50) slow.push(Math.round(now - w0));
      w0 = now;
      if (dt > 0.004) { v.push(c.distanceTo(prev) / dt); prev = c.clone(); t0 = T.t; }
      const g = m.groundY(c.x, c.z);
      if (g !== null && c.y < g + 0.1) low.push(+(c.y - g).toFixed(3));
      if (++n < 240) requestAnimationFrame(f); else res({ v, low, slow });
    };
    requestAnimationFrame(f);
  }));
  const pv = play.v;
  const jumps = pv.slice(2).filter((x, k) => x > 2 && pv[k + 1] > 0.5 && x > pv[k + 1] * 2.5);
  ok(!jumps.length, W, `camera path jumps during playback (${jumps.slice(0, 4).map((x) => x.toFixed(1))} km/s of tour time)`);
  ok(!play.low.length, W, `camera below ground + 100 m while playing: ${play.low.slice(0, 5)}`);
  console.log(`  playback: ${pv.length} samples, max ${Math.max(...pv).toFixed(1)} km/s, ${play.slow.length} frames slower than 50 ms`);
  // controls
  await page.click("#tour-pp");
  ok(!(await page.evaluate(() => window.swissCiv.tours.playing)), W, "pause button did not pause");
  await page.click("#tour-pp");
  ok(await page.evaluate(() => window.swissCiv.tours.playing), W, "play button did not resume");
  await page.mouse.move(700, 500); await page.mouse.down(); await page.mouse.up();
  ok(!(await page.evaluate(() => window.swissCiv.tours.playing)), W, "a click/drag on the map did not pause the tour");
  ok(await page.evaluate(() => window.swissCiv.st.pinned === -1), W, "the click that paused the tour also pinned a hex");
  await page.mouse.move(1595, 955); // keep the pointer off the map for the screenshots
  // review fixes: vertical camera motion in the mountains is smooth; the Röstigraben flight does not stop at path points
  await page.evaluate(() => { const s = window.swissCiv; s.startTour("gotthard"); s.tours.pause(); });
  await seekNear(page, "Göschenen", -0.01);
  await page.evaluate(() => window.swissCiv.tours.play());
  await page.waitForFunction(() => !window.swissCiv.tours.blending, null, { timeout: 15000 });
  const vert = await page.evaluate(() => new Promise((res) => {
    const m = window.swissCiv.map, dy = [];
    let prev = m.camera.position.y, w0 = performance.now(), n = 0;
    const f = (now) => { const y = m.camera.position.y; if (now - w0 < 40) dy.push(Math.abs(y - prev)); prev = y; w0 = now; if (++n < 180) requestAnimationFrame(f); else res(dy); };
    requestAnimationFrame(f);
  }));
  ok(Math.max(...vert) < 0.2, W, `camera jumps vertically in the mountains (max ${Math.max(...vert).toFixed(3)} km in one frame)`);
  await page.evaluate(() => { const s = window.swissCiv; s.startTour("rostigraben"); s.tours.pause(); s.tours.seek(0.3); s.tours.play(); });
  await page.waitForFunction(() => !window.swissCiv.tours.blending, null, { timeout: 15000 });
  const rs = await page.evaluate(() => new Promise((res) => {
    const m = window.swissCiv.map, T = window.swissCiv.tours, v = [];
    let prev = m.controls.target.clone(), t0 = T.t, n = 0, dwell = 0;
    const f = () => { const c = m.controls.target, dt = (T.t - t0) / 1000; if (dt > 0.004) { v.push(Math.hypot(c.x - prev.x, c.z - prev.z) / dt); prev = c.clone(); t0 = T.t; } if (++n < 360) requestAnimationFrame(f); else res(v); };
    requestAnimationFrame(f);
  }));
  const slowShare = rs.filter((x) => x < 0.3).length / Math.max(1, rs.length);
  ok(slowShare < 0.3, W, `Röstigraben flight keeps stopping (${(slowShare * 100).toFixed(0)} % of samples below 0.3 km/s)`);
  // search while a tour plays: the tour pauses and the camera really reaches the place
  await page.fill("#search", "Chur");
  await page.waitForTimeout(250);
  await page.click("#search-results .hit");
  await page.waitForTimeout(1500);
  const chur = await page.evaluate(() => { const s = window.swissCiv, h = s.world.cities.find((c) => c.name === "Chur").hex, tg = s.map.controls.target; return { playing: s.tours.playing, d: Math.hypot(tg.x - s.map.geo.x[h], tg.z - s.map.geo.z[h]) }; });
  ok(!chur.playing && chur.d < 3, W, `search during a tour: playing=${chur.playing}, camera ${chur.d.toFixed(1)} km from Chur`);
  // Esc: one thing at a time (first the pinned hex, then the tour)
  await page.keyboard.press("Escape");
  ok(await page.evaluate(() => window.swissCiv.st.pinned === -1 && !!window.swissCiv.tours.tour), W, "first Esc should unpin and keep the tour");
  await page.keyboard.press("Escape");
  ok(await page.evaluate(() => !window.swissCiv.tours.tour), W, "second Esc should stop the tour");
  // terrain: whole path
  for (const id of ["gotthard", "lakes", "rostigraben"]) {
    await page.evaluate((id) => window.swissCiv.startTour(id), id);
    await page.evaluate(() => window.swissCiv.tours.pause());
    const bad = await clearanceScan(page);
    ok(!bad.length, W, `${id}: camera too close to the relief at ${JSON.stringify(bad.slice(0, 6))}`);
  }
  // screenshots: Gotthard pass, Thunersee, Fribourg on the Röstigraben
  await page.evaluate(() => window.swissCiv.startTour("gotthard"));
  await page.evaluate(() => window.swissCiv.tours.pause());
  const gp = await seekNear(page, "Gotthardpass", -0.012);
  ok(gp.d < 1.5, W, `could not reach the Gotthard pass (${gp.d.toFixed(2)} km)`);
  await settle(page, 1500);
  await shot(page, "pass3-tours-gotthard");
  // share button copies the URL (clipboard may be blocked headless: then the toast shows the URL)
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
  await page.click("#tour-share");
  await page.waitForTimeout(300);
  const toastTxt = await page.evaluate(() => document.querySelector("#tour-toast").textContent);
  ok(/copied|tour=gotthard/i.test(toastTxt), W, `share gave no feedback (${toastTxt})`);
  // stop restores the previous look and clears the hash
  await page.click("#tour-stop");
  ok(!(await vis(page, "#tourbar")).shown && (await page.evaluate(() => location.hash === "")), W, "stop did not hide the bar / clear the hash");
  // start from the list
  await page.click('.tour[data-tour="lakes"]');
  ok(await page.evaluate(() => window.swissCiv.tours.playing && location.hash === "#tour=lakes"), W, "list button did not start the lakes tour");
  await page.evaluate(() => window.swissCiv.tours.pause());
  await seekNear(page, "Thunersee", -0.01);
  ok(await page.evaluate(() => window.swissCiv.tours.stopName === "Thunersee"), W, `stop label near Thunersee is ${await page.evaluate(() => window.swissCiv.tours.stopName)}`);
  await settle(page, 1500);
  await shot(page, "pass3-tours-lakes");
  // hash change starts the Röstigraben flight with the language layer
  await page.evaluate(() => { location.hash = "tour=rostigraben"; });
  await page.waitForFunction(() => window.swissCiv.tours.tour?.id === "rostigraben", null, { timeout: 10000 }).catch(() => {});
  ok(await page.evaluate(() => window.swissCiv.st.layer === "language" && window.swissCiv.st.overlays.rosti), W, "Röstigraben tour should show the language layer + Röstigraben");
  await page.evaluate(() => window.swissCiv.tours.pause());
  await seekNear(page, "Fribourg", -0.02);
  await settle(page, 1500);
  await shot(page, "pass3-tours-rostigraben");
  await page.keyboard.press("Escape");
  ok(await page.evaluate(() => !window.swissCiv.tours.tour && window.swissCiv.st.layer === "terrain"), W, "Esc did not stop the tour / restore the layer");
  await ctx.close();
  // 1024 px desktop: the tour bar sits between the controls and the hex panel, below the search results
  {
    const N = "desktop 1024";
    const { ctx, page } = await open({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1 }, "lang=de&tour=lakes");
    await page.waitForFunction(() => window.swissCiv.tours.playing, null, { timeout: 30000 }).catch(() => {});
    await page.evaluate(() => window.swissCiv.tours.pause());
    const tb = await vis(page, "#tourbar"), pn = await vis(page, "#panel"), ct = await vis(page, "#controls");
    ok(tb.shown && tb.x >= ct.x + ct.w && tb.x + tb.w <= pn.x, N, `tour bar overlaps the side panels (${JSON.stringify([tb.x, tb.w, ct.x + ct.w, pn.x])})`);
    await page.fill("#search", "Zu");
    await page.waitForTimeout(250);
    const top = await page.evaluate(() => { const r = document.querySelector("#search-results").getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + Math.min(r.height - 4, 40)); return e?.closest("#search-results") ? "results" : e?.id || e?.tagName; });
    ok(top === "results", N, `search results are covered (${top})`);
    await page.evaluate(() => { const s = document.querySelector("#search"); s.value = ""; s.dispatchEvent(new Event("input")); });
    await page.click("#tour-stop");
    ok(await page.evaluate(() => !/tour=/.test(location.search + location.hash)), N, "stop did not clear ?tour= from the URL");
    await ctx.close();
  }
  // phone
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=de#tour=lakes");
    const started = await page.waitForFunction(() => window.swissCiv.tours.playing, null, { timeout: 30000 }).then(() => true, () => false);
    ok(started, P, "#tour=lakes did not start on the phone");
    await page.evaluate(() => window.swissCiv.tours.pause());
    await seekNear(page, "Vierwaldstättersee", -0.015);
    await settle(page, 1500);
    const tb = await vis(page, "#tourbar"), pn = await vis(page, "#panel");
    ok(tb.shown && tb.x >= 0 && tb.x + tb.w <= 390 && tb.y + tb.h <= pn.y + 0.5, P, `tour bar off screen or over the sheet (${JSON.stringify(tb)} / sheet y ${pn.y})`);
    const b = await vis(page, "#tour-pp");
    ok(b.w >= 44 && b.h >= 44, P, `tour buttons too small (${b.w}x${b.h})`);
    ok(await noOverflow(page), P, "horizontal overflow");
    await shot(page, "pass3-tours-mobile", 82);
    await page.tap("#tour-pp");
    ok(await page.evaluate(() => window.swissCiv.tours.playing), P, "play did not resume on the phone");
    await ctx.close();
  }
}

// ------------------------------------------------------------------ step 2: time slider
async function step2() {
  console.log("step2: time slider");
  const W = "desktop";
  const { ctx, page } = await open(DESKTOP, "lang=en");
  const note = () => page.evaluate(() => ({ text: document.querySelector("#time-note").textContent, blank: document.querySelector("#time-note").classList.contains("blank") }));
  const year = () => page.evaluate(() => Number(document.querySelector("#time-year-o").textContent));
  // first pick of a theme on a year without data jumps to the latest year with data (2026 -> 2025)
  await page.click('#time-themes button[data-theme="population"]');
  await page.waitForFunction(() => !!window.swissCiv.time.h, null, { timeout: 30000 });
  await page.waitForTimeout(200);
  ok(await year() === 2025, W, `first Population pick should go to 2025 (got ${await year()})`);
  // population: a blank year, a hectare year, a Gemeinde census year
  await page.evaluate(() => window.swissCiv.setTimeYear(1931));
  let n = await note();
  ok(n.blank && /1931/.test(n.text) && /1850, 1900/.test(n.text), W, `population 1931 should be blank with a reason (${n.text})`);
  ok(await page.evaluate(() => /No population data/.test(document.querySelector("#legend-body").textContent)), W, "blank population year: the legend should say there is no data");
  await page.evaluate(() => window.swissCiv.setTimeYear(2020));
  n = await note();
  ok(!n.blank && /STATPOP/.test(n.text) && !/permanent/.test(n.text), W, `population 2020 should be STATPOP hectare data (${n.text})`);
  await page.evaluate(() => window.swissCiv.setTimeYear(1900));
  n = await note();
  ok(!n.blank && /1900/.test(n.text) && /Gemeinde/.test(n.text), W, `population 1900 should be the Gemeinde census (${n.text})`);
  ok(await page.evaluate(() => /Population 1900/.test(document.querySelector("#legend-h").textContent) && /No data/.test(document.querySelector("#legend-body").textContent)), W, "legend title should name the year and show a no-data swatch");
  const ticks = await page.evaluate(() => [...document.querySelectorAll("#time-ticks i")].map((i) => i.classList.contains("data")));
  ok(ticks.filter(Boolean).length === 10, W, `population should mark 10 data years (got ${ticks.filter(Boolean).length})`);
  // the ticks sit under the slider stops: clicking a tick's x selects that year
  const tickHit = async (pg, tap) => {
    const bad = [];
    const n = await pg.evaluate(() => document.querySelectorAll("#time-ticks i").length);
    for (let k = 0; k < n; k++) {
      const p = await pg.evaluate((k) => {
        // start with the thumb far away: a click on the thumb itself does not move it
        const inp = document.querySelector("#time-year"), n = document.querySelectorAll("#time-ticks i").length;
        inp.value = String(k < n / 2 ? n - 1 : 0);
        const r = inp.getBoundingClientRect(), b = document.querySelectorAll("#time-ticks i")[k].getBoundingClientRect();
        return { x: b.left + b.width / 2, y: r.top + r.height / 2 };
      }, k);
      if (tap) await pg.touchscreen.tap(p.x, p.y); else await pg.mouse.click(p.x, p.y);
      await pg.waitForTimeout(60);
      const v = await pg.evaluate(() => Number(document.querySelector("#time-year").value));
      if (v !== k) bad.push(`${k}->${v}`);
    }
    return bad;
  };
  let bad = await tickHit(page, false);
  ok(bad.length === 0, W, `clicking a tick should select its year (${bad.join(", ")})`);
  await page.evaluate(() => window.swissCiv.setTimeYear(1900));
  await settle(page, 800);
  await shot(page, "pass3-time-pop");
  // picking a colour layer ends the population theme
  await page.click('#layers input[value="language"]');
  await page.waitForTimeout(200);
  ok(await page.evaluate(() => window.swissCiv.time.theme === "off" && /Language/i.test(document.querySelector("#legend-h").textContent)), W, "a picked map layer should replace the population theme");
  // keyboard: arrows move the theme selection and keep focus
  await page.focus('#time-themes button[data-theme="off"]');
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(200);
  ok(await page.evaluate(() => window.swissCiv.time.theme === "population" && document.activeElement?.dataset.theme === "population"), W, "ArrowRight should select Population and keep focus");
  if (await page.isChecked('#overlays input[value="rail"]')) await page.click('#overlays input[value="rail"]');
  await page.focus('#time-themes button[data-theme="population"]');
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(300);
  ok(await page.evaluate(() => window.swissCiv.time.theme === "rail" && document.activeElement?.dataset.theme === "rail"), W, "ArrowRight to Rail should keep focus on the theme buttons");
  // rail: a blank year, then 2020 around Bellinzona - Lugano (base tunnel not drawn yet, the summit line has trains)
  await page.evaluate(() => window.swissCiv.setTimeYear(2010));
  n = await note();
  ok(n.blank && /2020/.test(n.text), W, `rail 2010 should be blank (no comparable timetables before 2020): ${n.text}`);
  ok(await page.evaluate(() => !!window.swissCiv.map.getObject("railNoData~c")), W, "rail in a blank year should be drawn as grey track");
  await page.evaluate(() => window.swissCiv.setTimeYear(2020));
  n = await note();
  ok(!n.blank && /2020-09-16/.test(n.text), W, `rail 2020 note (${n.text})`);
  await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(118.5, 0.35 * e, 102); m.camera.position.set(112, 26 * e / 2, 133); });
  await settle(page, 1500);
  await shot(page, "pass3-time-rail");
  // a tour shows today's map and gives the time theme back when it stops
  await page.evaluate(() => window.swissCiv.startTour("lakes"));
  await page.waitForTimeout(300);
  ok(await page.evaluate(() => window.swissCiv.time.theme === "off"), W, "a tour should switch the time theme off");
  await page.evaluate(() => window.swissCiv.stopTour());
  await page.waitForTimeout(300);
  ok(await page.evaluate(() => window.swissCiv.time.theme === "rail"), W, "stopping the tour should restore the time theme");
  // glaciers: the non-comparable 2010 inventory, then 1850 at the Aletsch glacier
  await page.click('#time-themes button[data-theme="glaciers"]');
  await page.evaluate(() => window.swissCiv.setTimeYear(2010));
  n = await note();
  ok(n.blank && /2010/.test(n.text), W, `glaciers 2010 should be blank with the method reason (${n.text})`);
  ok(await page.evaluate(() => window.swissCiv.map.surface.uGlacierBit.value === -2), W, "glacier bit for 2010 should be -2 (no inventory)");
  await page.evaluate(() => window.swissCiv.setTimeYear(1850));
  n = await note();
  ok(!n.blank && /1850/.test(n.text) && /1[.,'’ ]?788/.test(n.text), W, `glaciers 1850 note (${n.text})`);
  ok(await page.evaluate(() => window.swissCiv.map.surface.uGlacierBit.value === 0), W, "glacier bit for 1850 should be 0");
  await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(45.5, 2.6 * e, 55.5); m.camera.position.set(52, 16 * e / 2, 76); });
  await settle(page, 1500);
  await shot(page, "pass3-time-glacier");
  // off again: today's map
  await page.click('#time-themes button[data-theme="off"]');
  await page.waitForTimeout(300);
  ok(await page.evaluate(() => window.swissCiv.map.surface.uGlacierBit.value === -1 && !window.swissCiv.map.getObject("railNoData~c")), W, "Off should restore today's glaciers and rail");
  await ctx.close();
  // slow loads: a theme change made while the glacier raster or the geography is loading must win
  {
    const { ctx, page } = await open(DESKTOP, "lang=en", async (c) => {
      await c.route("**/terrain/glacier-years.bin", async (r) => { await new Promise((res) => setTimeout(res, 2500)); await r.continue(); });
    });
    await page.click('#time-themes button[data-theme="glaciers"]');
    await page.waitForTimeout(400);
    await page.click('#time-themes button[data-theme="off"]');
    await page.waitForTimeout(3500);
    ok(await page.evaluate(() => window.swissCiv.map.surface.uGlacierBit.value === -1 && window.swissCiv.time.theme === "off"), W, "Off during the glacier load should stay off");
    await ctx.close();
  }
  // history.json fails: the reason is shown, Off is selected, and picking again retries
  {
    let fail = true;
    const { ctx, page } = await open(DESKTOP, "lang=en", async (c) => {
      await c.route("**/data/history.json", (r) => (fail ? r.fulfill({ status: 404, body: "" }) : r.continue()));
    }, /404/);
    await page.click('#time-themes button[data-theme="population"]');
    await page.waitForTimeout(800);
    const st1 = await page.evaluate(() => ({ th: window.swissCiv.time.theme, on: document.querySelector('#time-themes button.on')?.dataset.theme, note: document.querySelector("#time-note").textContent }));
    ok(st1.th === "off" && st1.on === "off" && /404/.test(st1.note), W, `failed history load should show why (${JSON.stringify(st1)})`);
    fail = false;
    await page.click('#time-themes button[data-theme="population"]');
    await page.waitForFunction(() => !!window.swissCiv.time.h, null, { timeout: 30000 });
    ok(await page.evaluate(() => window.swissCiv.time.theme === "population"), W, "retry after a failed load should work");
    await ctx.close();
  }
  // phone: the time card works in the drawer, ticks match the stops under a finger
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=fr");
    await page.tap("#layers-btn");
    await page.waitForFunction(() => getComputedStyle(document.querySelector("#controls")).visibility === "visible", null, { timeout: 15000 });
    await page.evaluate(() => document.querySelector('.card[data-card="time"]').scrollIntoView());
    await page.tap('#time-themes button[data-theme="glaciers"]');
    await page.waitForFunction(() => !!window.swissCiv.time.h, null, { timeout: 30000 });
    const b = await vis(page, '#time-themes button[data-theme="glaciers"]');
    ok(b.h >= 40, P, `time theme buttons too small (${b.h})`);
    bad = await tickHit(page, true);
    ok(bad.length === 0, P, `tapping a tick should select its year (${bad.join(", ")})`);
    ok(await noOverflow(page), P, "horizontal overflow");
    await ctx.close();
  }
}

async function step3() {
  console.log("step3: real sun + seasonal snow");
  const W = "desktop";
  const { ctx, page } = await open(DESKTOP, "lang=en");
  const note = () => page.evaluate(() => document.querySelector("#sky-note").textContent);
  const sunDir = () => page.evaluate(() => { const d = window.swissCiv.map.sunDir; return [d.x, d.y, d.z]; });
  // share of snow-like pixels (bright, unsaturated) in the rendered map
  const whiteShare = () => page.evaluate(() => new Promise((res) => {
    const m = window.swissCiv.map;
    m.renderer.render(m.scene, m.camera);
    const url = m.renderer.domElement.toDataURL("image/png");
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas"); c.width = 320; c.height = 200;
      const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0, 320, 200);
      const d = g.getImageData(0, 0, 320, 200).data;
      let w = 0;
      for (let i = 0; i < d.length; i += 4) { const lo = Math.min(d[i], d[i + 1], d[i + 2]), hi = Math.max(d[i], d[i + 1], d[i + 2]); if (lo > 165 && hi - lo < 45) w++; }
      res(w / (320 * 200));
    };
    img.src = url;
  }));
  // map light by default; the note says so
  ok(/west-south-west/.test(await note()), W, `default should be the map light (${await note()})`);
  // Bern, 21 June 13:30 (CEST): the sun is ~66.5 deg high, due south
  await page.click('#sky-mode button[data-v="real"]');
  await page.evaluate(() => window.swissCiv.setSky({ doy: 172, minutes: 13 * 60 + 30, place: "bern" }));
  let n = await note();
  ok(/Bern/.test(n) && /66\.\d° high/.test(n) && /\(S\)/.test(n), W, `Bern noon on 21 June (${n})`);
  // a view over the Jungfrau region from the south: morning, noon, evening on 21 June
  await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(41, 1.9 * e, 58); m.camera.position.set(36, 13 * e / 2, 78); });
  await page.evaluate(() => window.swissCiv.setSky({ doy: 172, minutes: 7 * 60 + 30, place: "view" }));
  let d = await sunDir();
  n = await note();
  ok(d[0] > 0.3 && d[1] > 0 && /View centre \(46\.\d+° N/.test(n), W, `morning sun should shine from the east (${d.map((v) => v.toFixed(2))}; ${n})`);
  await settle(page, 1500);
  await shot(page, "pass3-sun-morning");
  await page.evaluate(() => window.swissCiv.setSky({ minutes: 13 * 60 + 30 }));
  d = await sunDir();
  ok(Math.abs(d[0]) < 0.15 && d[2] > 0 && d[1] > 0.8, W, `noon sun should be high in the south (${d.map((v) => v.toFixed(2))})`);
  await settle(page, 800);
  await shot(page, "pass3-sun-noon");
  await page.evaluate(() => window.swissCiv.setSky({ minutes: 19 * 60 + 50 }));
  d = await sunDir();
  ok(d[0] < -0.3 && d[1] > 0, W, `evening sun should shine from the west (${d.map((v) => v.toFixed(2))})`);
  await settle(page, 800);
  await shot(page, "pass3-sun-evening");
  // just after sunset: twilight; later: night
  await page.evaluate(() => window.swissCiv.setSky({ minutes: 21 * 60 + 40 }));
  n = await note();
  ok(/below the horizon, twilight/.test(n), W, `21:40 on 21 June should be twilight (${n})`);
  await page.evaluate(() => window.swissCiv.setSky({ minutes: 23 * 60 + 30 }));
  n = await note();
  ok(/below the horizon, night/.test(n), W, `23:30 should be night (${n})`);
  // the time slider switches the map light to the real sun
  await page.click('#sky-mode button[data-v="map"]');
  await page.evaluate(() => { const el = document.querySelector("#sky-time"); el.value = "720"; el.dispatchEvent(new Event("input", { bubbles: true })); });
  ok(await page.evaluate(() => window.swissCiv.sky.mode === "real"), W, "moving the time should switch to the real sun");
  // snow: January vs July (SLF climatology), seen over the Alps from the north-west
  await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(30, 1.4 * e, 62); m.camera.position.set(-2, 70 * e / 2, 2); });
  ok(await page.evaluate(() => document.querySelector("#sky-snow").checked), W, "snow should be on by default");
  await page.evaluate(() => window.swissCiv.setSky({ snow: true, doy: 196, minutes: 12 * 60 + 30, place: "bern" }));
  await page.waitForFunction(() => window.swissCiv.snowLoaded(), null, { timeout: 30000 });
  await page.evaluate(() => window.swissCiv.setSky({}));
  n = await note();
  ok(/July/.test(n) && /SLF/.test(n) && await page.evaluate(() => window.swissCiv.map.surface.uSnowInfo.value.w === 6), W, `July snow note and month (${n})`);
  await settle(page, 1500);
  const wSummer = await whiteShare();
  await shot(page, "pass3-snow-summer");
  await page.evaluate(() => window.swissCiv.setSky({ doy: 15 }));
  ok(await page.evaluate(() => window.swissCiv.map.surface.uSnowInfo.value.w === 0), W, "January should use month 0");
  await settle(page, 800);
  const wWinter = await whiteShare();
  await shot(page, "pass3-snow-winter");
  ok(wWinter > wSummer * 1.5 && wWinter > 0.08, W, `January should be much snowier than July (snow-like share ${wWinter.toFixed(3)} vs ${wSummer.toFixed(3)})`);
  // a data layer: no snow (it would change the colours the legend explains)
  await page.click('#layers input[value="temp"]');
  await page.waitForTimeout(200);
  ok(await page.evaluate(() => window.swissCiv.map.surface.uSnowInfo.value.w === -1 && /Terrain layer only/.test(document.querySelector("#sky-note").textContent)), W, "snow should be hidden on a data layer, with the reason");
  await page.click('#layers input[value="terrain"]');
  await page.waitForTimeout(200);
  ok(await page.evaluate(() => window.swissCiv.map.surface.uSnowInfo.value.w === 0), W, "snow should come back on the Terrain layer");
  // snow off and the map light again: back to the plain map
  await page.click("#sky-snow");
  await page.click('#sky-mode button[data-v="map"]');
  ok(await page.evaluate(() => window.swissCiv.map.surface.uSnowInfo.value.w === -1), W, "snow off should clear the snow");
  // the tilted country view: no dark floor filling the screen below the horizon
  await page.evaluate(() => { const s = window.swissCiv; s.setClean(true); const m = s.map; m.resetView(); const tg = m.controls.target, c = m.camera.position, d = c.distanceTo(tg), a = m.controls.maxPolarAngle - 0.01; c.set(tg.x, tg.y + d * Math.cos(a), tg.z + d * Math.sin(a)); });
  await settle(page, 1200);
  const dark = await page.evaluate(() => new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas"); c.width = 80; c.height = 100;
      const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0, 80, 100);
      let rows = 0;
      for (let y = 0; y < 100; y++) { const d = g.getImageData(0, y, 80, 1).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255; if (s / 80 < 0.13) rows++; }
      res(rows / 100);
    };
    img.src = window.swissCiv.map.renderer.domElement.toDataURL("image/png");
  }));
  ok(dark < 0.2, W, `tilted country view: ${Math.round(dark * 100)} % of the rows are near-black`);
  await page.evaluate(() => window.swissCiv.setClean(false));
  // keyboard on the light switch
  await page.focus('#sky-mode button[data-v="map"]');
  await page.keyboard.press("ArrowRight");
  ok(await page.evaluate(() => window.swissCiv.sky.mode === "real" && document.activeElement?.dataset.v === "real"), W, "ArrowRight should select Real sun and keep focus");
  await ctx.close();
  // phone: the card in the drawer
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=de");
    await page.tap("#layers-btn");
    await page.waitForFunction(() => getComputedStyle(document.querySelector("#controls")).visibility === "visible", null, { timeout: 15000 });
    await page.evaluate(() => document.querySelector('.card[data-card="sky"]').scrollIntoView());
    await page.tap('#sky-mode button[data-v="real"]');
    const b = await vis(page, '#sky-mode button[data-v="real"]');
    ok(b.h >= 40, P, `sun buttons too small (${b.h})`);
    const sl = await vis(page, "#sky-time");
    ok(sl.shown && sl.h >= 24, P, `time slider too small (${sl.h})`);
    await page.evaluate(() => window.swissCiv.setSky({ snow: true, doy: 30, minutes: 15 * 60 }));
    await page.waitForFunction(() => window.swissCiv.snowLoaded(), null, { timeout: 30000 });
    ok(/Sonne in Bern/.test(await page.evaluate(() => document.querySelector("#sky-note").textContent)), P, "German sun note");
    ok(await noOverflow(page), P, "horizontal overflow");
    await settle(page, 800);
    await shot(page, "pass3-sun-mobile");
    await ctx.close();
  }
  // a broken snow file (a server's fallback page) must not become a snowline
  {
    const { ctx, page } = await open(DESKTOP, "lang=en", async (c) => {
      await c.route("**/terrain/snow/*.bin", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body>fallback</body></html>" }));
    }, /snow/); // the app reports the broken file (console.warn "snow ...") on purpose
    await page.waitForTimeout(1500);
    const st = await page.evaluate(() => ({ w: window.swissCiv.map.surface.uSnowInfo.value.w, loaded: window.swissCiv.snowLoaded(), note: document.querySelector("#sky-note").textContent }));
    ok(st.w === -1 && !st.loaded && /could not be loaded/.test(st.note), W, `a wrong snow file should be rejected (${JSON.stringify(st)})`);
    await ctx.close();
  }
  // polish 3 + 6 at iPhone size: a sky instead of a black void at low pitch, and snow on the high peaks
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=en");
    const topLum = () => page.evaluate(() => new Promise((res) => {
      const m = window.swissCiv.map;
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas"); c.width = 60; c.height = 120;
        const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0, 60, 120);
        const d = g.getImageData(0, 0, 60, 12).data; // top tenth of the screen
        let s = 0; for (let i = 0; i < d.length; i += 4) s += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
        res(s / (d.length / 4));
      };
      img.src = m.renderer.domElement.toDataURL("image/png");
    }));
    // the Gotthard tour's view near Airolo, looking north up the Leventina at low pitch
    await page.evaluate(() => { const s = window.swissCiv; s.setClean(true); s.setSky({ snow: true, doy: 240, mode: "map" }); const m = s.map, e = m.exag; m.controls.target.set(87, 1.3 * e, 59); m.camera.position.set(96, 2.6 * e, 82); });
    await settle(page, 2000);
    const lum = await topLum();
    ok(lum > 0.35, P, `low pitch should show a sky, not a dark void (top luminance ${lum.toFixed(2)})`);
    await shot(page, "pass3-polish-sky");
    // high Alps in late August: snow only on the highest peaks
    await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(18, 3.0 * e, 95); m.camera.position.set(22, 7 * e, 112); });
    await settle(page, 2000);
    await shot(page, "pass3-polish-snow-peaks");
    ok(await noOverflow(page), P, "horizontal overflow");
    await ctx.close();
  }
}

// ---------- Gotthard polish (docs/GOTTHARD_POLISH_BRIEF.md): iPhone 14 first
const phoneView = (page, fn) => page.evaluate(fn);
const shownLabels = (page) => page.evaluate(() => [...document.querySelectorAll("#labels .label")].filter((e) => e.style.display === "block")
  .map((e) => ({ name: e.textContent.replace(/[\d,'’ ]+$/, "").replace(/^[★◆] /, ""), alpha: Number(e.style.opacity || 1) })));

async function polish1() {
  console.log("polish 1: labels at low pitch");
  const P = "phone";
  const { ctx, page } = await open(PHONE, "lang=en");
  await phoneView(page, () => window.swissCiv.setClean(true));
  // above Lugano at low pitch, looking north-west towards Valais (the recording at 0:59)
  await phoneView(page, () => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(112, 0.6 * e, 100); m.camera.position.set(120, 2.4 * e, 112); });
  await settle(page, 1500);
  let ls = await shownLabels(page);
  const far = ls.filter((l) => /Zermatt|Sion|Martigny|Evolène|Bern|Zürich|Luzern/.test(l.name));
  ok(far.length === 0 && ls.length >= 3, P, `low pitch at Lugano: far labels should be gone, near ones kept (${ls.map((l) => l.name).join(", ")})`);
  await shot(page, "pass3-polish-labels");
  // the Gotthard tour's low views: no label beyond the fade distance
  await phoneView(page, () => { window.swissCiv.startTour("gotthard"); window.swissCiv.tours.pause(); });
  for (const f of [0.35, 0.55, 0.75, 0.97]) {
    await page.evaluate((f) => window.swissCiv.tours.seek(f), f);
    await settle(page, 900);
    const bad = await page.evaluate(() => {
      const s = window.swissCiv, m = s.map, g = m.geo, c = m.camera.position, d = m.distance(), tg = m.controls.target, D = Math.PI / 180;
      const sm = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
      const top = sm(25 * D, 55 * D, Math.asin(Math.min(1, Math.max(-1, (c.y - tg.y) / d))));
      const far = Math.max(40, 70 + (d * 3.4 - 70) * top); // as in labels.ts
      const byName = new Map(s.world.cities.map((x) => [x.name, x]));
      return [...document.querySelectorAll("#labels .label")].filter((e) => e.style.display === "block").map((e) => {
        const name = e.textContent.replace(/[\d,'’ ]+$/, "").replace(/^[★◆] /, ""), x = byName.get(name);
        return x ? { name, d: Math.hypot(g.x[x.hex] - c.x, g.top[x.hex] - c.y, g.z[x.hex] - c.z) } : null;
      }).filter((x) => x && x.d > far * 1.01).map((x) => `${x.name} ${x.d.toFixed(0)} km`);
    });
    ok(bad.length === 0, P, `Gotthard tour at ${f}: labels beyond the fade distance (${bad.join(", ")})`);
  }
  // Göschenen (482 residents, a tour stop) is labelled while the tour is there; the Gotthardpass stop too
  await page.evaluate(() => window.swissCiv.tours.seek(0.46));
  await settle(page, 2500);
  ls = await shownLabels(page);
  ok(ls.some((l) => /Göschenen|Gotthardpass/.test(l.name)), P, `tour stops should be labelled (${ls.map((l) => l.name).join(", ")})`);
  // Zug leg of the tour: Gersau is hidden by the Rigi, so it has no label (review repro)
  await page.evaluate(() => window.swissCiv.tours.seek(0.13));
  await settle(page, 2500);
  ls = await shownLabels(page);
  ok(!ls.some((l) => l.name === "Gersau"), P, `Gersau (behind the Rigi) should not be labelled (${ls.map((l) => l.name).join(", ")})`);
  await phoneView(page, () => window.swissCiv.stopTour());
  // maximum tilt close to Lugano: the towns in front of the camera keep their labels (review repro)
  await phoneView(page, () => { const m = window.swissCiv.map, e = m.exag, tx = 117.2, tz = 104, ty = m.groundY(tx, tz) ?? 0.6, d = 4, a = m.controls.maxPolarAngle - 0.005, az = 0.6;
    m.controls.target.set(tx, ty, tz); m.camera.position.set(tx + d * Math.sin(a) * Math.sin(az), ty + d * Math.cos(a), tz + d * Math.sin(a) * Math.cos(az)); });
  await settle(page, 2500);
  ls = await shownLabels(page);
  ok(ls.some((l) => /Lugano|Massagno|Paradiso|Vezia|Sorengo/.test(l.name)), P, `max tilt at Lugano should keep near labels (${ls.map((l) => l.name).join(", ")})`);
  // the whole country at maximum tilt: no labels left on the skyline (review repro)
  await phoneView(page, () => { const m = window.swissCiv.map; m.resetView(); const tg = m.controls.target, c = m.camera.position, d = c.distanceTo(tg), a = m.controls.maxPolarAngle - 0.005; c.set(tg.x, tg.y + d * Math.cos(a), tg.z + d * Math.sin(a)); });
  await settle(page, 2000);
  const sky = await page.evaluate(() => [...document.querySelectorAll("#labels .label")].filter((e) => e.style.display === "block" && Number(e.style.opacity || 1) > 0.3).map((e) => {
    const r = e.getBoundingClientRect(); return window.swissCiv.map.groundAt(r.left + r.width / 2, r.bottom + 6) ? null : e.textContent; }).filter(Boolean));
  ok(sky.length === 0, P, `tilted country view: labels in the sky (${sky.join(", ")})`);
  // straight down at the whole country: labels unchanged (all fully opaque)
  await phoneView(page, () => window.swissCiv.map.resetView());
  await settle(page, 1200);
  ls = await shownLabels(page);
  ok(ls.length >= 8 && ls.every((l) => l.alpha === 1), P, `country view should keep its labels (${ls.length}, ${ls.filter((l) => l.alpha < 1).length} faded)`);
  await ctx.close();
  // desktop default view: the whole country framed between the panels (polish item 4), its labels all fully shown
  {
    const { ctx, page } = await open(DESKTOP, "lang=en");
    const ls = await shownLabels(page);
    ok(ls.length >= 15 && ls.every((l) => l.alpha === 1), "desktop", `default view labels (${ls.length})`);
    await ctx.close();
  }
}

async function polish2() {
  console.log("polish 2: no pop when zooming in at Lugano");
  const P = "phone";
  const { ctx, page } = await open(PHONE, "lang=en");
  await phoneView(page, () => window.swissCiv.setClean(true));
  const place = (d) => page.evaluate((d) => {
    const m = window.swissCiv.map, e = m.exag, tx = 117.3, tz = 104.5, ty = 0.32 * e;
    const dir = new m.camera.position.constructor(0.15, 0.47, 0.87).normalize();
    m.controls.target.set(tx, ty, tz); m.camera.position.set(tx + dir.x * d, ty + dir.y * d, tz + dir.z * d);
  }, d);
  await place(16);
  await settle(page, 1500);
  // trees reach the far slopes at low pitch (not only a small circle around the target)
  const farTrees = () => page.evaluate(() => {
    const t = window.swissCiv.trees, set = t.sets[t.front], c = window.swissCiv.map.camera.position, m4 = new (window.swissCiv.map.camera.matrix.constructor)();
    let far = 0, n = 0;
    for (const mesh of [set.cones, set.blobs]) for (let i = 0; i < mesh.count; i++) { mesh.getMatrixAt(i, m4); const x = m4.elements[12], z = m4.elements[14]; n++; if (Math.hypot(x - c.x, z - c.z) > 12) far++; }
    return { n, far };
  });
  let ft = await farTrees();
  ok(ft.n > 3000 && ft.far > 300, P, `trees at d=16 should reach beyond 12 km from the camera (${JSON.stringify(ft)})`);
  // dolly in to 5 km like a pinch: the tree sets crossfade (both drawn for a moment), buildings fade, nothing snaps
  const seen = { cross: 0, bFade: [] };
  for (let k = 0; k <= 24; k++) {
    await place(16 * Math.pow(5 / 16, k / 24));
    await page.waitForTimeout(60);
    const st = await page.evaluate(() => {
      const t = window.swissCiv.trees, b = window.swissCiv.buildings;
      const fades = [...b.meshes.values()].filter((m) => m !== "loading").map((m) => m.material.userData.fade.value);
      return { cross: t.fadeT >= 0 && t.sets[0].count > 0 && t.sets[1].count > 0, bf: fades.length ? Math.min(...fades) : -1 };
    });
    if (st.cross) seen.cross++;
    seen.bFade.push(st.bf);
  }
  ok(seen.cross >= 2, P, `tree rebuilds while zooming should crossfade (seen ${seen.cross} frames with both sets)`);
  await settle(page, 1200);
  ft = await farTrees();
  ok(ft.n > 2000, P, `trees should stay around Lugano at d=5 (${JSON.stringify(ft)})`);
  await shot(page, "pass3-polish-lugano");
  // buildings fade in when they come into range (not all at once)
  await place(40);
  await page.waitForTimeout(1200);
  const fadeSeq = [];
  await place(15);
  for (let k = 0; k < 8; k++) { await page.waitForTimeout(70); fadeSeq.push(await page.evaluate(() => window.swissCiv.buildings.groupFade)); }
  ok(fadeSeq.some((f) => f > 0.02 && f < 0.98), P, `buildings should fade in over a few frames (${fadeSeq.map((f) => f.toFixed(2)).join(" ")})`);
  // the Buildings switch hides them (review repro)
  await page.evaluate(() => { const s = window.swissCiv; s.st.overlays.buildings = false; s.applyOverlays(); });
  await page.waitForTimeout(700);
  ok(await page.evaluate(() => !window.swissCiv.buildings.group.visible), P, "the Buildings switch should hide the buildings");
  await page.evaluate(() => { const s = window.swissCiv; s.st.overlays.buildings = true; s.applyOverlays(); });
  // the forest fades at its distance limit instead of switching (review repro)
  await place(20);
  await page.waitForTimeout(800);
  await place(34);
  const gseq = [];
  for (let k = 0; k < 8; k++) { await page.waitForTimeout(60); gseq.push(await page.evaluate(() => window.swissCiv.trees.group01.value)); }
  ok(gseq.some((v) => v > 0.02 && v < 0.98), P, `trees should fade out at their distance limit (${gseq.map((v) => v.toFixed(2)).join(" ")})`);
  // snow: back to the first month shows that month (review repro: Nov -> Jul -> Jan -> Nov)
  const cnt = () => page.evaluate(() => { const d = window.swissCiv.map.surface.uSnow.value.image.data; let n = 0; for (let i = 0; i < d.length; i++) if (d[i]) n++; return n; });
  await page.evaluate(() => window.swissCiv.setSky({ snow: true, doy: 320 }));
  await page.waitForFunction(() => window.swissCiv.snowLoaded(), null, { timeout: 20000 });
  await page.waitForTimeout(500);
  const nov = await cnt();
  for (const doy of [196, 15, 320]) { await page.evaluate((doy) => window.swissCiv.setSky({ doy }), doy); await page.waitForTimeout(900); }
  const nov2 = await cnt();
  ok(nov > 0 && nov === nov2, P, `snow after a month round trip should be the same month (${nov} vs ${nov2} cells)`);
  await ctx.close();
}

async function polish1b() {
  console.log("polish 1b: fading labels, search with fly-to");
  const W = "desktop";
  {
    const { ctx, page } = await open(DESKTOP, "lang=en");
    // "/" opens the search; arrows + Enter fly there
    await page.keyboard.press("/");
    ok(await page.evaluate(() => document.activeElement?.id === "search"), W, "/ should focus the search box");
    await page.keyboard.type("Lugano");
    await page.waitForTimeout(150);
    let hits = await page.evaluate(() => [...document.querySelectorAll("#search-results .hit")].map((h) => h.textContent));
    ok(hits.length > 0 && /Lugano/.test(hits[0]), W, `search hits for Lugano (${hits.join(" | ")})`);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(100);
    ok(await page.evaluate(() => window.swissCiv.map.animating), W, "Enter should start a fly-to");
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 10000 });
    const lug = await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Lugano"), g = s.map.geo, tg = s.map.controls.target; return Math.hypot(g.x[c.hex] - tg.x, g.z[c.hex] - tg.z); });
    ok(lug < 3, W, `fly-to should end at Lugano (${lug.toFixed(1)} km off)`);
    // a lake by one of its names, listed once
    await page.click("#search");
    await page.keyboard.type("Lemano");
    await page.waitForTimeout(150);
    hits = await page.evaluate(() => [...document.querySelectorAll("#search-results .hit")].map((h) => h.textContent));
    ok(hits.length === 1 && /≈/.test(hits[0]), W, `lake hit (${hits.join(" | ")})`);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 10000 });
    const tg = await page.evaluate(() => { const t = window.swissCiv.map.controls.target; return [t.x, t.z]; });
    ok(tg[0] < -40 && tg[1] > 40, W, `fly-to Lac Léman (${tg.map((v) => v.toFixed(0))})`);
    // a canton: the whole canton fits, its card opens on the capital's hex (step c2), a label marks the result
    await page.click("#search");
    await page.keyboard.type("Graub");
    await page.waitForTimeout(150);
    hits = await page.evaluate(() => [...document.querySelectorAll("#search-results .hit")].map((h) => h.textContent));
    ok(hits.some((h) => /Graub/.test(h) && /Canton/i.test(h)), W, `canton hit (${hits.join(" | ")})`);
    await page.evaluate(() => window.swissCiv.pinHex(window.swissCiv.world.cities.find((x) => x.name === "Bern").hex));
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 10000 });
    await page.waitForTimeout(500);
    ok(await page.evaluate(() => { const s = window.swissCiv, chur = s.world.cities.find((x) => x.name === "Chur").hex; return s.st.pinned === chur && s.st.tab === "civ" && [...document.querySelectorAll("#labels .label.found")].some((e) => e.style.display === "block" && /Graub/.test(e.textContent)); }), W, "canton result: the canton card opens on its capital, result labelled");
    // exact city names beat cantons of the same name; a lake shows the name in the UI language or the local one
    for (const [q, want] of [["Basel", /^Basel\s/], ["Bern", /^Bern\s/]]) {
      await page.fill("#search", q); await page.waitForTimeout(150);
      const first = await page.evaluate(() => document.querySelector("#search-results .hit")?.textContent ?? "");
      ok(want.test(first) && !/Canton/i.test(first), W, `"${q}": the town should come first (${first})`);
    }
    await page.fill("#search", "Lugano"); await page.waitForTimeout(150);
    hits = await page.evaluate(() => [...document.querySelectorAll("#search-results .hit")].map((h) => h.textContent));
    ok(hits.some((h) => /Lago di Lugano/.test(h)) && !hits.some((h) => /Lai da Lugano/.test(h)), W, `lake name (${hits.join(" | ")})`);
    await page.keyboard.press("Escape");
    // labels fade instead of popping: right after a jump some labels are part-way
    await page.keyboard.press("Escape");
    await page.evaluate(() => { const m = window.swissCiv.map; m.resetView(); });
    await page.waitForTimeout(400);
    await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(30, 0.6 * e, 0); m.camera.position.set(30, 60 * e / 2, 40); });
    let part = 0;
    for (let k = 0; k < 6; k++) { await page.waitForTimeout(40); part += await page.evaluate(() => [...document.querySelectorAll("#labels .label")].filter((e) => e.style.display === "block" && Number(e.style.opacity) > 0 && Number(e.style.opacity) < 1).length); }
    ok(part > 0, W, "labels should fade in after a jump (none part-way)");
    await ctx.close();
  }
  // iPhone: search, tap a hit, fly there
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=de");
    await page.tap("#search");
    await page.keyboard.type("Airolo");
    await page.waitForTimeout(200);
    await page.tap("#search-results .hit");
    await page.waitForTimeout(100);
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 10000 });
    await settle(page, 1500);
    const off = await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Airolo"), g = s.map.geo, tg = s.map.controls.target; return Math.hypot(g.x[c.hex] - tg.x, g.z[c.hex] - tg.z); });
    ok(off < 6, P, `phone fly-to Airolo (${off.toFixed(1)} km off)`);
    await shot(page, "pass3-polish-search");
    ok(await noOverflow(page), P, "horizontal overflow");
    await ctx.close();
  }
}

async function polish4() {
  console.log("polish 4: buildings read as buildings");
  const P = "phone";
  const { ctx, page } = await open(PHONE, "lang=en");
  await phoneView(page, () => { const s = window.swissCiv; s.setClean(true); const m = s.map, e = m.exag, tx = 0.3, tz = 0.4, ty = 0.54 * e, d = 1.4; m.controls.target.set(tx, ty, tz); m.camera.position.set(tx - 0.4 * d, ty + 0.55 * d, tz + 0.75 * d); });
  await page.waitForFunction(() => [...window.swissCiv.buildings.meshes.values()].some((m) => m !== "loading"), null, { timeout: 30000 });
  await settle(page, 2000);
  const st = await page.evaluate(() => [...window.swissCiv.buildings.meshes.values()].filter((m) => m !== "loading").map((m) => ({ city: m.userData.city, n: m.userData.n, pitched: m.userData.pitched })));
  const bern = st.find((x) => x.city === "Bern");
  ok(bern && bern.pitched > bern.n * 0.3, P, `Bern: pitched roofs drawn (${JSON.stringify(bern)})`);
  // roofs and walls differ in colour (not one flat grey)
  const spread = await page.evaluate(() => {
    const m = [...window.swissCiv.buildings.meshes.values()].find((x) => x !== "loading");
    const c = m.geometry.getAttribute("color"), seen = new Set();
    for (let i = 0; i < c.count; i += 7) seen.add(`${Math.round(c.getX(i) * 20)},${Math.round(c.getY(i) * 20)},${Math.round(c.getZ(i) * 20)}`);
    return seen.size;
  });
  ok(spread > 20, P, `building colours should vary (${spread} distinct)`);
  await shot(page, "pass3-polish-buildings");
  await ctx.close();
}

// mean colour of a screen rectangle (CSS px) of the rendered map
const rectColour = (page, x, y, w, h) => page.evaluate(([x, y, w, h]) => new Promise((res) => {
  const cv = window.swissCiv.map.renderer.domElement, img = new Image();
  img.onload = () => {
    const sx = cv.width / cv.clientWidth, c = document.createElement("canvas"); c.width = Math.round(w * sx); c.height = Math.round(h * sx);
    const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, x * sx, y * sx, w * sx, h * sx, 0, 0, c.width, c.height);
    const d = g.getImageData(0, 0, c.width, c.height).data; const m = [0, 0, 0];
    for (let i = 0; i < d.length; i += 4) { m[0] += d[i]; m[1] += d[i + 1]; m[2] += d[i + 2]; }
    res(m.map((v) => v / (d.length / 4)));
  };
  img.src = cv.toDataURL("image/png");
}), [x, y, w, h]);

async function polish5() {
  console.log("polish 5: lakes are water, not plastic cut-outs");
  const P = "phone";
  const { ctx, page } = await open(PHONE, "lang=en");
  await page.evaluate(() => window.swissCiv.geoReady);
  // the lakes tour, half way (Zugersee / Vierwaldstättersee area)
  await phoneView(page, () => { const s = window.swissCiv; s.setClean(true); s.startTour("lakes"); s.tours.pause(); s.tours.seek(0.62); });
  await settle(page, 2000);
  await shot(page, "pass3-polish-lakes");
  await phoneView(page, () => window.swissCiv.stopTour());
  // Zugersee from above and at a low angle: the water reflects more sky at grazing angles (Fresnel)
  const lake = await page.evaluate(async () => { const j = await (await fetch("data/names.json")).json(); const l = j.lakes.find((x) => x.name === "Zugersee"); return [(l.e - 2600000) / 1000, -(l.n - 1200000) / 1000]; });
  const at = () => page.evaluate(([x, z]) => { const m = window.swissCiv.map; m.camera.updateMatrixWorld(); return m.project(x, 0.413 * m.exag, z); }, lake);
  await page.evaluate(([x, z]) => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(x, 0.413 * e, z); m.camera.position.set(x + 0.2, 0.413 * e + 9, z + 1); }, lake);
  await settle(page, 1500);
  let p = await at();
  const top = await rectColour(page, p[0] - 30, p[1] - 30, 60, 60);
  await page.evaluate(([x, z]) => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(x, 0.413 * e, z - 1.5); m.camera.position.set(x + 0.5, 0.413 * e + 0.9, z + 7); }, lake);
  await settle(page, 1500);
  p = await at();
  const low = await rectColour(page, p[0] - 30, p[1] - 15, 60, 30);
  const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  ok(top[2] > top[0] + 40 && lum(low) > lum(top) + 8, P, `water: blue from above, brighter (sky reflection) at a low angle (top ${top.map(Math.round)}, low ${low.map(Math.round)})`);
  await shot(page, "pass3-polish-lake-lowangle");
  await ctx.close();
}

async function polish7() {
  console.log("polish 7: the city blends into its surroundings (no grey disc, no slab into the lake)");
  const P = "phone";
  const { ctx, page } = await open(PHONE, "lang=en");
  await page.evaluate(() => window.swissCiv.geoReady);
  await phoneView(page, () => { const s = window.swissCiv; s.setClean(true); const m = s.map, e = m.exag, c = [81, 0.43, -46.8], d = 9; m.controls.target.set(c[0], c[1] * e, c[2]); m.camera.position.set(c[0] + 0.2 * d, c[1] * e + 0.5 * d, c[2] + 0.87 * d); });
  await page.waitForFunction(() => [...window.swissCiv.buildings.meshes.values()].some((m) => m !== "loading"), null, { timeout: 30000 });
  await settle(page, 2500);
  // every building inside the circle is drawn (review: the old band dropped 26-76 % of the Altstadt and lakefront);
  // beyond it, in the extra ring, they thin out
  const dens = await page.evaluate(() => {
    const b = window.swissCiv.buildings, m = [...b.meshes.values()].find((x) => x !== "loading" && x.userData.city === "Zürich");
    const c = b.cities.find((x) => x.name === "Zürich"), cx = (c.e - 2600000) / 1000, cz = -(c.n - 1200000) / 1000, R = c.radius_km, O = c.outer_km;
    const p = m.geometry.getAttribute("position"), h = m.geometry.getAttribute("aH");
    let edge = 0, ring = 0;
    for (let i = 0; i < p.count; i++) {
      if (h.getX(i) >= 0) continue;
      const r = Math.hypot(p.getX(i) - cx, p.getZ(i) - cz);
      if (r > 0.85 * R && r < R) edge++; else if (r > R + 0.6 * (O - R) && r < O) ring++;
    }
    const area = (a, b2) => Math.PI * (b2 * b2 - a * a);
    return { edge: edge / area(0.85 * R, R), ring: ring / area(R + 0.6 * (O - R), O), thinnedInside: m.userData.thinnedInside, O, R };
  });
  ok(dens.thinnedInside === 0, P, `no building inside the city circle is thinned (${dens.thinnedInside})`);
  ok(dens.O > dens.R && dens.ring < dens.edge * 0.5, P, `buildings thin out beyond the circle (wall feet per km²: circle edge ${dens.edge.toFixed(0)}, outer ring ${dens.ring.toFixed(0)})`);
  await shot(page, "pass3-polish-city-edge");
  // Lugano's waterfront: city ground meets the water without a grey band
  await phoneView(page, () => { const m = window.swissCiv.map, e = m.exag, tx = 117.6, tz = 104.0, ty = 0.32 * e, d = 8; m.controls.target.set(tx, ty, tz); m.camera.position.set(tx + 0.2 * d, ty + 0.5 * d, tz + 0.87 * d); });
  await settle(page, 2500);
  await shot(page, "pass3-polish-lugano-shore");
  await ctx.close();
}

async function polish8() {
  console.log("polish 8: small alpine lakes lie flat at their water level");
  const P = "phone";
  const { ctx, page } = await open(PHONE, "lang=en");
  await page.evaluate(() => window.swissCiv.geoReady);
  await phoneView(page, () => { const s = window.swissCiv; s.setClean(true); s.startTour("gotthard"); s.tours.pause(); s.tours.seek(0.57); });
  await settle(page, 2500);
  // Lago di Lucendro / Lago della Sella (swissNAMES3D label points): the relief inside is flat at the water level
  const res = await page.evaluate(async () => {
    const j = await (await fetch("data/names.json")).json(), m = window.swissCiv.map, out = [];
    for (const name of ["Lago di Lucendro", "Lago della Sella"]) {
      const l = j.lakes.find((x) => x.name === name);
      if (!l) { out.push({ name, missing: true }); continue; }
      const x = (l.e - 2600000) / 1000, z = -(l.n - 1200000) / 1000, lv = m.terrain.lakeLevelAt(x, z);
      const hs = [[0, 0], [0.05, 0], [-0.05, 0], [0, 0.05], [0, -0.05]].map(([dx, dz]) => m.terrain.heightAt(x + dx, z + dz)).filter((h) => h !== null && m.terrain.lakeLevelAt(x, z) !== null);
      out.push({ name, level: lv, hs: hs.map((h) => Math.round(h)) });
    }
    return out;
  });
  for (const r of res) {
    if (r.missing) { ok(false, P, `${r.name} not in names.json`); continue; }
    ok(r.level !== null && r.hs.length >= 3 && r.hs.every((h) => Math.abs(h - r.level) <= 1.5), P, `${r.name}: relief inside should be at the water level (${r.level} m: ${r.hs.join(", ")})`);
  }
  await shot(page, "pass3-polish-alpine-lakes");
  // review repros: lakes that touch only at a corner keep their own level (Oberer Märetschisee 2359 m per swissNAMES3D,
  // not the 2304 m of the lower lake); the east/south shore strip of a lake cell is flat too (Lago di Leìt, rendered
  // L0 tile); shore cliffs keep their height (Axen on the Urnersee: the line stays on the relief)
  const rv = await page.evaluate(async () => {
    const j = await (await fetch("data/names.json")).json(), m = window.swissCiv.map, T = m.terrain;
    const at = (e, n) => [(e - 2600000) / 1000, -(n - 1200000) / 1000];
    const om = j.lakes.find((x) => x.name === "Oberer Märetschisee");
    const lvOM = om ? T.lakeLevelAt(...at(om.e, om.n)) : null;
    return { lvOM, hOM: om?.h ?? null };
  });
  ok(rv.lvOM !== null && Math.abs(rv.lvOM - rv.hOM) < 3, P, `Oberer Märetschisee keeps its own level (${rv.lvOM} m, swissNAMES3D ${rv.hOM} m)`);
  // Lago di Leìt: every point of the painted water within 100 m of the label point lies on flat relief (rendered tile)
  await phoneView(page, () => { const s = window.swissCiv; s.stopTour(); const m = s.map, e = m.exag; m.controls.target.set(98.6, 2.26 * e, 53.2); m.camera.position.set(98.6 + 0.3, 2.26 * e + 1.2, 53.2 + 1.2); });
  await settle(page, 3000);
  const leit = await page.evaluate(async () => {
    const j = await (await fetch("data/names.json")).json(), m = window.swissCiv.map, T = m.terrain;
    const l = j.lakes.find((x) => /Le[iì]t/.test(x.name));
    if (!l) return null;
    const x0 = (l.e - 2600000) / 1000, z0 = -(l.n - 1200000) / 1000, lv = T.lakeLevelAt(x0, z0);
    let n = 0, above = 0, worst = 0;
    for (let dz = -0.15; dz <= 0.15; dz += 0.0125) for (let dx = -0.15; dx <= 0.15; dx += 0.0125) {
      const x = x0 + dx, z = z0 + dz, own = T.lakeLevelAt(x, z);
      if (own === null || Math.abs(own - lv) > 0.5) continue; // a sample inside this lake's own cells
      const h = T.heightAt(x, z), dry = T.dryAt(x, z) ?? 0;
      if (h === null) continue;
      // water as the shader draws it on the relief (the lake-cell share is ~1 here): faded out toward "dry" samples
      const sm = (a, b, v) => { const q = Math.min(1, Math.max(0, (v - a) / (b - a))); return q * q * (3 - 2 * q); };
      const water = 1 - sm(0.0, 0.3, dry);
      if (water < 0.5) continue; // drawn as land (steep shore land the 100 m cell covers)
      n++; if (h - lv > 3) { above++; worst = Math.max(worst, h - lv); }
    }
    return { name: l.name, lv, n, above, worst: Math.round(worst) };
  });
  // painted water lies on flat relief: only the narrow fade toward steep shore land is above the level (before the
  // review fix: 126 of 304 points, up to 63 m above)
  ok(!!leit && leit.n > 10 && leit.above / leit.n < 0.15 && leit.worst < 10, P, `Lago di Leìt: painted water lies flat (${JSON.stringify(leit)})`);
  await phoneView(page, () => window.swissCiv.stopTour());
  await ctx.close();
}

async function polish9() {
  console.log("polish 9: the Gotthard Base Tunnel is drawn as a tunnel, from swissTLMRegio");
  const P = "phone";
  const { ctx, page } = await open(PHONE, "lang=en");
  const tun = await page.evaluate(async () => (await window.swissCiv.geoReady).tunnels.find((t) => t.name === "Gotthard-Basistunnel"));
  ok(!!tun && tun.km > 56 && tun.km < 58, P, `Gotthard-Basistunnel in the data (${JSON.stringify(tun)})`);
  await page.evaluate((t) => { const s = window.swissCiv; s.setClean(true); const m = s.map, e = m.exag; m.controls.target.set(t.x, 1.2 * e, t.z); m.camera.position.set(t.x + 8, 1.2 * e + 45, t.z + 38); }, tun);
  await settle(page, 2500);
  const st = await page.evaluate(() => {
    const m = window.swissCiv.map, dashed = [];
    m.relief.traverse((o) => { if (o.material && o.material.dashed && /^rail\dt/.test([...m.overlays.entries()].find(([, v]) => v === o)?.[0] ?? "")) dashed.push(o); });
    const lbl = [...document.querySelectorAll("#labels .label.tunnel")].filter((e) => e.style.display === "block").map((e) => e.textContent);
    return { dashed: dashed.length, lbl };
  });
  ok(st.dashed > 0, P, "rail tunnels should be drawn dashed");
  ok(st.lbl.some((l) => /Gotthard-Basistunnel\s*57 km/.test(l)), P, `tunnel label (${st.lbl.join(" | ")})`);
  await shot(page, "pass3-polish-tunnel");
  // on the Gotthard tour the label follows the tunnel line (review repro: it never appeared on the phone tour)
  await page.evaluate(() => { const s = window.swissCiv; s.startTour("gotthard"); s.tours.pause(); });
  let seen = 0;
  for (let f = 0.30; f <= 0.78; f += 0.04) {
    await page.evaluate((f) => window.swissCiv.tours.seek(f), f);
    await settle(page, 700);
    if (await page.evaluate(() => [...document.querySelectorAll("#labels .label.tunnel")].some((e) => e.style.display === "block" && /Gotthard-Basistunnel/.test(e.textContent) && Number(e.style.opacity || 1) > 0.3))) seen++;
  }
  ok(seen >= 2, P, `the Gotthard-Basistunnel label should show during the Gotthard tour (${seen} of 13 points)`);
  await page.evaluate(() => window.swissCiv.stopTour());
  // rail 2020: the Ceneri base tunnel is not in service, so no label; years without data keep dashes
  await page.evaluate(async () => { const s = window.swissCiv; s.setTimeTheme("rail"); await s.setTimeYear(2020); });
  await page.waitForTimeout(400);
  const cen = await page.evaluate(async () => { const g = await window.swissCiv.geoReady; return g.tunnels.findIndex((t) => /Ceneri/.test(t.name)); });
  ok(!(await page.evaluate(async (k) => (await window.swissCiv.geoReady).tunnelDrawn(k), cen)), P, "Ceneri base tunnel not drawn in 2020");
  await page.evaluate(async () => { await window.swissCiv.setTimeYear(2010); });
  await page.waitForTimeout(400);
  ok(await page.evaluate(() => { const m = window.swissCiv.map; let n = 0; m.relief.traverse((o) => { if (o.material && o.material.dashed && o.visible !== false) n++; }); return n > 0; }), P, "rail years without data keep tunnel dashes");
  await page.evaluate(() => window.swissCiv.setTimeTheme("off"));
  // rail off: the rail tunnel label goes with it
  await page.click("#restore-btn").catch(() => {});
  await page.evaluate(() => { const s = window.swissCiv; s.st.overlays.rail = false; s.applyOverlays(); });
  await page.waitForTimeout(600);
  await page.waitForTimeout(400);
  ok(await page.evaluate(() => ![...document.querySelectorAll("#labels .label.tunnel")].some((e) => e.style.display === "block" && /Basistunnel/.test(e.textContent) && Number(e.style.opacity || 1) > 0.3)), P, "rail tunnel label should fade out with the rail layer");
  await ctx.close();
}

async function camera() {
  console.log("camera: eased zoom to the cursor, curved fly-to, no snap on tap at low pitch");
  const W = "desktop";
  {
    const { ctx, page } = await open(DESKTOP, "lang=en");
    await page.evaluate(() => window.swissCiv.setClean(true));
    // wheel zoom eases over several frames and keeps the point under the cursor in place
    await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(0, 0.55 * e, 0); m.camera.position.set(0, 0.55 * e + 30, 22); });
    await settle(page, 800);
    const at = [1100, 380];
    const g0 = await page.evaluate(([x, y]) => { const p = window.swissCiv.map.groundAt(x, y); return p && [p.x, p.z]; }, at);
    const d0 = await page.evaluate(() => window.swissCiv.map.distance());
    await page.mouse.move(at[0], at[1]);
    await page.mouse.wheel(0, -300);
    const ds = [];
    for (let k = 0; k < 8; k++) { await page.waitForTimeout(40); ds.push(await page.evaluate(() => window.swissCiv.map.distance())); }
    await page.waitForTimeout(700);
    const d1 = await page.evaluate(() => window.swissCiv.map.distance());
    const g1 = await page.evaluate(([x, y]) => { const p = window.swissCiv.map.groundAt(x, y); return p && [p.x, p.z]; }, at);
    const steps = new Set(ds.map((v) => v.toFixed(3))).size;
    ok(d1 < d0 * 0.75 && steps >= 3, W, `wheel zoom should ease in over several frames (${d0.toFixed(1)} -> ${d1.toFixed(1)} km, ${steps} distinct steps)`);
    ok(g0 && g1 && Math.hypot(g0[0] - g1[0], g0[1] - g1[1]) < 0.6, W, `the point under the cursor should stay (moved ${g0 && g1 ? Math.hypot(g0[0] - g1[0], g0[1] - g1[1]).toFixed(2) : "?"} km)`);
    // a long fly-to arcs: zoom out, travel, zoom in; trees crossfade during the flight
    await page.evaluate(() => { const m = window.swissCiv.map, s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Zürich"); m.flyTo(c.hex, 30); });
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 10000 });
    await settle(page, 1500);
    const t0 = Date.now();
    await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Genève"); s.map.flyTo(c.hex, 30); });
    const track = [];
    let cross = 0;
    while (await page.evaluate(() => window.swissCiv.map.animating)) {
      const r = await page.evaluate(() => ({ d: window.swissCiv.map.distance(), x: window.swissCiv.trees.fadeT >= 0 }));
      track.push(r.d); if (r.x) cross++;
      await page.waitForTimeout(30);
      if (Date.now() - t0 > 6000) break;
    }
    const ms = Date.now() - t0, peak = Math.max(...track);
    ok(peak > 30 * 1.8 && ms < 3500, W, `Zürich -> Genève should arc out (peak ${peak.toFixed(0)} km, ${ms} ms)`);
    const end = await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Genève"), g = s.map.geo, tg = s.map.controls.target; return Math.hypot(g.x[c.hex] - tg.x, g.z[c.hex] - tg.z); });
    ok(end < 1, W, `fly-to should end at Genève (${end.toFixed(2)} km off)`);
    await settle(page, 1200);
    ok(cross > 0 || (await page.evaluate(() => window.swissCiv.trees.count)) > 0, W, `trees should rebuild with a crossfade during or after the flight (crossfade frames ${cross})`);
    // review repros ------------------------------------------------------------------------------------------
    // per-frame recorder of the orbit target (in the page)
    const rec = (ms) => page.evaluate((ms) => new Promise((res) => {
      const m = window.swissCiv.map, out = [], t0 = performance.now();
      const f = () => { const t = m.controls.target; out.push([t.x, t.z, m.distance(), window.swissCiv.trees.groupFade]); if (performance.now() - t0 < ms) requestAnimationFrame(f); else res(out); };
      requestAnimationFrame(f);
    }), ms);
    const accel = (tr) => { let a = 0; for (let k = 1; k < tr.length - 1; k++) a = Math.max(a, Math.hypot(tr[k + 1][0] - 2 * tr[k][0] + tr[k - 1][0], tr[k + 1][1] - 2 * tr[k][1] + tr[k - 1][1])); return a; };
    // (1) a fling, then a fly-to 60 ms later: no one-frame jump out and back
    await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.cancelCamera(); m.controls.target.set(0, 0.55 * e, 0); m.camera.position.set(0, 0.55 * e + 30, 22); });
    await settle(page, 600);
    await page.mouse.move(900, 500); await page.mouse.down();
    for (let k = 1; k <= 4; k++) { await page.mouse.move(900 - 80 * k, 500); await page.waitForTimeout(8); }
    await page.mouse.up();
    await page.waitForTimeout(60);
    const recP = rec(900);
    await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Luzern"); s.map.flyTo(c.hex, 40); });
    const fl = await recP;
    ok(accel(fl) < 0.6, W, `a fly-to right after a fling has no one-frame jump (max change of step ${accel(fl).toFixed(2)} km)`);
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 8000 });
    // (2) reset during a wheel ease wins; the minimap during a flight wins
    await page.mouse.move(700, 400);
    for (let k = 0; k < 5; k++) await page.mouse.wheel(0, -100);
    await page.waitForTimeout(80);
    await page.evaluate(() => document.querySelector("#reset-btn").click());
    await page.waitForTimeout(1200);
    const rs = await page.evaluate(() => { const m = window.swissCiv.map; return { d: m.distance(), x: m.controls.target.x, z: m.controls.target.z }; });
    ok(rs.d > 250, W, `reset during a wheel zoom stays reset (d ${rs.d.toFixed(0)} km)`);
    await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Genève"); s.map.flyTo(c.hex, 20); });
    await page.waitForTimeout(300);
    await page.evaluate(() => { const c = document.querySelector("#minimap"), r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: r.left + r.width * 0.62, clientY: r.top + r.height * 0.85 })); });
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 8000 });
    await settle(page, 400);
    const mm = await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Genève"), g = s.map.geo, t = s.map.controls.target; return Math.hypot(g.x[c.hex] - t.x, g.z[c.hex] - t.z); });
    ok(mm > 40, W, `a minimap click during a flight wins (ends ${mm.toFixed(0)} km from Genève)`);
    // (3) wheel at low pitch: zoom in keeps the point under the cursor (Jungfrau), zoom out never throws the target off
    await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag, x = 41.5, z = 44.9, y = m.groundY(x, z) ?? 3 * e, d = 15, a = m.controls.maxPolarAngle - 0.02;
      m.cancelCamera(); m.controls.target.set(x, y, z); m.camera.position.set(x, y + d * Math.cos(a), z + d * Math.sin(a)); });
    await settle(page, 1500);
    const cur = [800, 400];
    const pin = await page.evaluate(([x, y]) => { const p = window.swissCiv.map.groundAt(x, y); return p && [p.x, p.y, p.z]; }, cur);
    await page.mouse.move(cur[0], cur[1]);
    for (let k = 0; k < 3; k++) { await page.mouse.wheel(0, -100); await page.waitForTimeout(60); }
    await page.waitForTimeout(1200);
    const scr = await page.evaluate((p) => window.swissCiv.map.project(p[0], p[1], p[2]), pin);
    ok(pin && scr && Math.hypot(scr[0] - cur[0], scr[1] - cur[1]) < 30, W, `low-pitch wheel zoom keeps the point under the cursor (${scr ? scr.map((v) => v.toFixed(0)).join(",") : "?"} vs ${cur})`);
    await page.mouse.move(800, 230);
    for (let k = 0; k < 12; k++) { await page.mouse.wheel(0, 100); await page.waitForTimeout(40); }
    await page.waitForTimeout(1500);
    const zo = await page.evaluate(() => { const m = window.swissCiv.map, t = m.controls.target, g = m.groundY(t.x, t.z); return { x: t.x, z: t.z, y: t.y, g }; });
    ok(zo.x > -140 && zo.x < 260 && zo.z > -120 && zo.z < 150 && zo.g !== null && Math.abs(zo.y - zo.g) < 0.3, W, `low-pitch zoom out keeps the target on the map and on the ground (${JSON.stringify(zo)})`);
    // (4) trackpad pinch (ctrl+wheel) is as strong as before (about 0.95x per 10 px)
    await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.cancelCamera(); m.controls.target.set(0, 0.55 * e, 0); m.camera.position.set(0, 0.55 * e + 30, 22); });
    await settle(page, 500);
    const dA = await page.evaluate(() => window.swissCiv.map.distance());
    await page.evaluate(() => { const c = document.querySelector("#map canvas") ?? document.querySelector("canvas"); for (let k = 0; k < 5; k++) c.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, ctrlKey: true, clientX: 800, clientY: 480, bubbles: true, cancelable: true })); });
    await page.waitForTimeout(1200);
    const dB = await page.evaluate(() => window.swissCiv.map.distance());
    ok(dB / dA < 0.82, W, `trackpad pinch zooms like before (${(dB / dA).toFixed(2)}x for 5 x 10 px)`);
    // (5) a tour resumed during a zoom ease: no stale zoom goal; from far away the tour flies in on an arc
    await page.evaluate(() => { const s = window.swissCiv; s.startTour("lakes"); });
    await page.waitForTimeout(2500);
    await page.mouse.move(800, 300);
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(30);
    await page.evaluate(() => window.swissCiv.tours.play());
    await page.waitForTimeout(2500);
    const tz = await page.evaluate(() => window.swissCiv.map.zoomGoal);
    ok(!tz, W, `resuming a tour clears the zoom ease (zoomGoal ${tz})`);
    await page.evaluate(() => window.swissCiv.stopTour());
    await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Genève"); s.map.flyTo(c.hex, 20); });
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 8000 });
    await settle(page, 300);
    const recT = rec(4500);
    await page.evaluate(() => window.swissCiv.startTour("gotthard"));
    const ti = await recT;
    const peakT = Math.max(...ti.map((r) => r[2]));
    ok(peakT > 60, W, `a tour started far away flies in on an arc (peak ${peakT.toFixed(0)} km)`);
    ok(await page.evaluate(() => window.swissCiv.tours.playing), W, "the tour plays after its fly-in");
    await page.evaluate(() => window.swissCiv.stopTour());
    await ctx.close();
  }
  // iPhone: a tap at low pitch opens the card without throwing the camera
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=en");
    await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag, tx = 117.2, tz = 102, ty = m.groundY(tx, tz) ?? 0.6, d = 6, a = m.controls.maxPolarAngle - 0.01;
      m.controls.target.set(tx, ty, tz); m.camera.position.set(tx, ty + d * Math.cos(a), tz + d * Math.sin(a)); });
    await settle(page, 1500);
    const before = await page.evaluate(() => { const t = window.swissCiv.map.controls.target; return [t.x, t.z, window.swissCiv.map.distance()]; });
    await page.touchscreen.tap(195, 560);
    await page.waitForTimeout(900);
    const after = await page.evaluate(() => { const t = window.swissCiv.map.controls.target; return [t.x, t.z, window.swissCiv.st.pinned]; });
    const moved = Math.hypot(after[0] - before[0], after[1] - before[1]);
    ok(after[2] >= 0 && moved < 1.05 * before[2] + 0.2, P, `tap at low pitch: card opens, the view moves at most about one view distance (${moved.toFixed(2)} km at d=${before[2].toFixed(1)})`);
    await shot(page, "pass3-polish-camera");
    // review repro: in the paused Gotthard tour, taps open the card and the tapped place stays visible above it
    let hidden = 0, taps = 0;
    const tapLog = [];
    for (const [seek, y] of [[0.75, 450], [0.75, 500], [0.25, 520], [0.5, 470]]) {
      await page.evaluate((f) => { const s = window.swissCiv; s.pinHex?.(-1); s.startTour("gotthard"); s.tours.pause(); s.tours.seek(f); }, seek);
      await settle(page, 900);
      await page.touchscreen.tap(195, y);
      await page.waitForTimeout(200);
      await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 8000 }); // the glide has ended
      await page.waitForTimeout(150);
      const v = await page.evaluate(() => {
        const s = window.swissCiv, i = s.st.pinned, g = s.map.geo;
        if (i < 0) return null;
        const p = s.map.project(g.x[i], g.top[i], g.z[i]) ?? [-1, -1], sheet = document.querySelector("#panel").getBoundingClientRect();
        return { y: p[1], x: p[0], top: sheet.top, h: innerHeight, w: innerWidth };
      });
      if (!v) continue;
      taps++;
      if (!(v.y > 0 && v.y < v.top - 4 && v.x > 0 && v.x < v.w)) { hidden++; tapLog.push(`${seek}/${y}: ${v.x.toFixed(0)},${v.y.toFixed(0)} card ${v.top.toFixed(0)}`); }
    }
    await page.evaluate(() => window.swissCiv.stopTour());
    ok(taps >= 3 && hidden <= 1, P, `tour taps: the tapped place stays visible above the card (${hidden} of ${taps} hidden ${tapLog.join("; ")})`);
    // trees fade (no one-frame pop) when a flight crosses their distance limit: Luzern -> Lugano at 10 km
    await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Luzern"); s.map.flyTo(c.hex, 10); });
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 8000 });
    await settle(page, 1200);
    const recF = page.evaluate(() => new Promise((res) => {
      const out = [], t0 = performance.now();
      const f = () => { out.push(window.swissCiv.trees.groupFade); if (performance.now() - t0 < 3500) requestAnimationFrame(f); else res(out); };
      requestAnimationFrame(f);
    }));
    await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Lugano"); s.map.flyTo(c.hex, 10); });
    const gf = await recF;
    let jump = 0, mid = 0;
    for (let k = 1; k < gf.length; k++) { jump = Math.max(jump, Math.abs(gf[k] - gf[k - 1])); if (gf[k] > 0.05 && gf[k] < 0.95) mid++; }
    ok(jump < 0.5 && mid >= 2, P, `trees fade at their distance limit mid-flight (largest one-frame change ${jump.toFixed(2)}, ${mid} frames mid-fade)`);
    // a pinch zooms around the point between the fingers (CDP touch events)
    await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.cancelCamera(); m.controls.target.set(0, 0.55 * e, 0); m.camera.position.set(0, 0.55 * e + 50, 30); });
    await settle(page, 800);
    const cdp = await ctx.newCDPSession(page);
    const cx = 110, cy = 260;
    const g0 = await page.evaluate(([x, y]) => { const p = window.swissCiv.map.groundAt(x, y); return p && [p.x, p.y, p.z]; }, [cx, cy]);
    const pts = (r) => [{ x: cx - r, y: cy, id: 1 }, { x: cx + r, y: cy, id: 2 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pts(20) });
    for (let r = 25; r <= 80; r += 5) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(r) }); await page.waitForTimeout(16); }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(800);
    const pr = await page.evaluate((p) => ({ s: window.swissCiv.map.project(p[0], p[1], p[2]) ?? [-999, -999], d: window.swissCiv.map.distance() }), g0);
    ok(g0 && pr.d < 40 && Math.hypot(pr.s[0] - cx, pr.s[1] - cy) < 60, P, `pinch zooms toward the fingers (point now at ${pr.s.map((v) => v.toFixed(0)).join(",")}, was ${cx},${cy}; d ${pr.d.toFixed(1)})`);
    await ctx.close();
  }
}

async function almanac() {
  console.log("almanac: sources with vintage, licence and credit lines, linked from cards and legends");
  const W = "desktop";
  {
    const { ctx, page } = await open(DESKTOP, "lang=en");
    // the legend cites the layer's sources
    const lg = await page.evaluate(() => document.querySelector("#legend-body .lg-src")?.textContent ?? "");
    ok(/swisstopo/.test(lg) && /Arealstatistik/.test(lg), W, `legend should cite the terrain sources (${lg.slice(0, 160)})`);
    // the Almanac button sits at the foot of the scrollable controls panel: reachable by scrolling the panel
    const reach = await page.evaluate(() => { const b = document.querySelector("#credits-btn"); b.scrollIntoView({ block: "nearest" }); const r = b.getBoundingClientRect(), c = document.querySelector("#controls").getBoundingClientRect(); return r.top >= c.top - 1 && r.bottom <= c.bottom + 1; });
    ok(reach, W, "the Almanac button should be reachable in the controls panel");
    await page.evaluate(() => document.querySelector("#credits-btn").click());
    await page.waitForTimeout(200);
    const st = await page.evaluate(() => {
      const arts = [...document.querySelectorAll("#credits-body .alm-src")];
      const txt = document.querySelector("#credits-body").textContent;
      return { n: arts.length, swisstopo: /© swisstopo/.test(txt), fso: /Federal Statistical Office/.test(txt), meteo: /MeteoSwiss/.test(txt), sfoe: /SFOE/.test(txt), alti: /Tarquini/.test(txt), notes: document.querySelectorAll("#credits-body .alm-note").length, invented: /Nothing is invented/.test(txt) };
    });
    ok(st.n >= 30 && st.swisstopo && st.fso && st.meteo && st.sfoe && st.alti && st.notes >= 5 && st.invented, W, `Almanac content (${JSON.stringify(st)})`);
    // links: no trailing punctuation in hrefs; the swissALTIRegio credit keeps its wording; terms_by_ask links to its own terms
    const links = await page.evaluate(() => {
      const a = [...document.querySelectorAll("#credits-body a")].map((x) => x.getAttribute("href"));
      const c1 = document.querySelector("#src-1 .alm-credit").textContent;
      const lic6 = document.querySelector("#src-6 dd a[href*='opendata.swiss']")?.getAttribute("href") ?? "";
      const licText = document.querySelector(".alm-lic").textContent;
      return { bad: a.filter((h) => /[.,;:]$/.test(h)), c1, lic6, licText };
    });
    ok(links.bad.length === 0, W, `no hrefs ending in punctuation (${links.bad.join(" ")})`);
    ok(/rgealti#telechargement5m, mise à jour/.test(links.c1) && /tinitaly\/1\.1;/.test(links.c1), W, `swissALTIRegio credit kept as written (${links.c1.slice(0, 140)}…)`);
    ok(/#terms_by_ask$/.test(links.lic6) && /requires permission of the data owner/.test(links.licText), W, `terms_by_ask (${links.lic6})`);
    await page.fill("#alm-filter", "glacier");
    await page.waitForTimeout(100);
    const vis = await page.evaluate(() => [...document.querySelectorAll("#credits-body .alm-src")].filter((e) => !e.hidden).map((e) => e.id));
    ok(vis.includes("src-32") && vis.length <= 4, W, `filter "glacier" (${vis.join(", ")})`);
    await shot(page, "pass3-almanac");
    await page.keyboard.press("Escape");
    // a card's "Sources" link opens the Almanac on its sources
    await page.evaluate(() => document.querySelector('.card[data-card="time"] .card-src').scrollIntoView({ block: "nearest" }));
    await page.click('.card[data-card="time"] .card-src');
    await page.waitForTimeout(300);
    const foc = await page.evaluate(() => [...document.querySelectorAll("#credits-body .alm-src.focus")].map((e) => e.id));
    ok(foc.includes("src-28") && foc.includes("src-32"), W, `time card sources highlighted (${foc.join(", ")})`);
    await page.keyboard.press("Escape");
    ok(await page.evaluate(() => !document.querySelector("#credits").classList.contains("open")), W, "Esc closes the Almanac");
    await ctx.close();
  }
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=de");
    await page.tap("#layers-btn");
    await page.waitForFunction(() => getComputedStyle(document.querySelector("#controls")).visibility === "visible", null, { timeout: 15000 });
    await page.evaluate(() => document.querySelector('.card[data-card="sky"] .card-src').scrollIntoView());
    await page.tap('.card[data-card="sky"] .card-src');
    await page.waitForTimeout(500);
    const st = await page.evaluate(() => ({ open: document.querySelector("#credits").classList.contains("open"), focus: [...document.querySelectorAll("#credits-body .alm-src.focus")].map((e) => e.id), title: document.querySelector("#credits-body h2")?.textContent }));
    ok(st.open && st.focus.includes("src-33") && st.title === "Almanach", P, `phone: Almanac from the sun card (${JSON.stringify(st)})`);
    // the close button stays on screen while the list is scrolled to the highlighted source (review repro)
    const cl = await page.evaluate(() => { const r = document.querySelector("#credits-close").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
    ok(cl, P, "the close button should stay on screen");
    ok(await page.evaluate(() => getComputedStyle(document.querySelector("#alm-filter")).fontSize === "16px"), P, "filter 16px on phones (no iOS zoom)");
    ok(await page.evaluate(() => window.swissCiv.map.paused === true), P, "the map should not draw behind the full-screen Almanac");
    await page.tap("#credits-close");
    await page.waitForTimeout(300);
    ok(await page.evaluate(() => !document.querySelector("#credits").classList.contains("open") && document.querySelector("#controls").classList.contains("open") && window.swissCiv.map.paused === false), P, "closing returns to the drawer and the map");
    ok(await noOverflow(page), P, "horizontal overflow");
    await shot(page, "pass3-almanac-mobile");
    await ctx.close();
  }
}

async function lenses() {
  console.log("lenses (c1): sourced, brushable legend; growth, forest, farmland, vineyards");
  const W = "desktop";
  {
    const { ctx, page } = await open(DESKTOP, "lang=en");
    const pick = async (id) => { await page.evaluate((id) => { const r = document.querySelector(`#layers input[value="${id}"]`); r.scrollIntoView({ block: "nearest" }); r.click(); }, id); await page.waitForTimeout(250); };
    // every lens: a legend that cites its source and its vintage
    for (const id of ["population", "growth", "jobs", "language", "terrain", "forest", "farmland", "vines", "temp", "precip", "sun", "energy", "wonders", "canton"]) {
      await pick(id);
      if (id === "growth") await page.waitForFunction(() => !/Loading/.test(document.querySelector("#legend-body .lg-note")?.textContent ?? "Loading"), null, { timeout: 15000 });
      const lg = await page.evaluate(() => document.querySelector("#legend-body .lg-src")?.textContent ?? "");
      ok(/Source:/.test(lg) && /Vintage:/.test(lg), W, `${id}: legend cites source and vintage (${lg.slice(0, 140)})`);
    }
    // growth: real 2020 and 2025 hectare sums (+5.2 %), small hexes suppressed
    await pick("growth");
    const g = await page.evaluate(() => document.querySelector("#legend-body .lg-note").textContent);
    ok(/Switzerland \+5\.3 % \(official STATPOP totals; \+5\.2 % on the hectares shown\)/.test(g), W, `growth note gives the official national change and the hectare one (${g})`);
    // vineyards: Lavaux / Valais hexes coloured, Zürich city none
    await pick("vines");
    const v = await page.evaluate(() => { const s = window.swissCiv, c = s.hexes.cols; let n = 0; for (let i = 0; i < s.hexes.count; i++) if ((c.lu_vineyard[i] ?? 0) > 0.2) n++; return n; });
    ok(v > 30, W, `vineyard hexes with > 20 % vines (${v})`);
    // brush: drag along the population scale isolates a range; hexes outside are greyed
    await pick("population");
    await page.evaluate(() => document.querySelector("#legend-body .lg-ramp-wrap").scrollIntoView({ block: "nearest" }));
    const r = await page.evaluate(() => { const b = document.querySelector("#legend-body .lg-ramp-wrap").getBoundingClientRect(); return [b.left, b.top + b.height / 2, b.width]; });
    await page.mouse.move(r[0] + r[2] * 0.62, r[1]);
    await page.mouse.down();
    for (let k = 1; k <= 6; k++) await page.mouse.move(r[0] + r[2] * (0.62 + 0.04 * k), r[1]);
    await page.mouse.up();
    await page.waitForTimeout(250);
    const st = await page.evaluate(() => {
      const s = window.swissCiv, L = s.lensState(), m = s.map, c = s.hexes.cols, area = (i) => Math.max(c.area_km2[i] ?? 3.46, 0.05);
      // one hex inside (dense city) and one outside (sparse village) the brushed density range
      let inI = -1, outI = -1;
      for (let i = 0; i < s.hexes.count; i++) { const d = c.pop[i] / area(i), t = Math.log10(1 + d) / 4; if (inI < 0 && t > L.brush.t0 + 0.02 && t < L.brush.t1 - 0.02) inI = i; if (outI < 0 && d > 5 && t < L.brush.t0 - 0.1) outI = i; }
      const col = (i) => { const k = m.hexTexel(i) * 4; return [m.hexCol[k], m.hexCol[k + 1], m.hexCol[k + 2]]; };
      return { brush: L.brush, read: document.querySelector("#legend-body .lg-read").textContent, inC: col(inI), outC: col(outI), clear: !document.querySelector("#legend-body .lg-clear").hidden };
    });
    const grey = (c) => Math.max(...c) - Math.min(...c) < 18;
    ok(st.brush && st.brush.kind === "range" && st.brush.t1 - st.brush.t0 > 0.15, W, `dragging the scale brushes a range (${JSON.stringify(st.brush)})`);
    ok(/\/ km²/.test(st.read) && /hexes/.test(st.read) && /residents/.test(st.read), W, `readout gives the range, hexes and residents (${st.read})`);
    ok(!grey(st.inC) && grey(st.outC), W, `inside keeps its colour, outside is greyed (${st.inC} / ${st.outC})`);
    await shot(page, "pass3-lens-brush");
    // keyboard: arrows move the brushed range (width kept), Esc clears
    await page.focus("#legend-body .lg-ramp-wrap");
    const b0 = await page.evaluate(() => window.swissCiv.lensState().brush);
    await page.keyboard.press("ArrowRight");
    const b1 = await page.evaluate(() => window.swissCiv.lensState().brush);
    ok(b1 && b0 && Math.abs((b1.t1 - b1.t0) - (b0.t1 - b0.t0)) < 1e-6 && (Math.abs(b1.t0 - b0.t0 - 0.05) < 1e-6 || b1.t1 >= 0.999), W, `ArrowRight moves the range, width kept (${JSON.stringify(b0)} -> ${JSON.stringify(b1)})`);
    // review repros: a brush at the scale's end reads "≥"; overlapping wonder classes count every hex that holds them
    await page.evaluate(() => window.swissCiv.setBrush({ kind: "range", t0: 0.9, t1: 1 }));
    await page.waitForTimeout(150);
    const endRead = await page.evaluate(() => document.querySelector("#legend-body .lg-read").textContent);
    ok(/≥ 10'000/.test(endRead), W, `the top end of the scale reads "≥" (${endRead})`);
    await page.keyboard.press("Escape");
    ok(await page.evaluate(() => window.swissCiv.lensState().brush === null), W, "Esc clears the brush");
    // hover previews without a click; leaving restores
    await page.mouse.move(r[0] + r[2] * 0.3, r[1]);
    await page.waitForTimeout(150);
    const hv = await page.evaluate(() => window.swissCiv.lensState().hover);
    await page.mouse.move(r[0] + r[2] * 0.3, r[1] + 120);
    await page.waitForTimeout(150);
    ok(hv?.kind === "range" && (await page.evaluate(() => window.swissCiv.lensState().hover)) === null, W, "hovering the scale previews a range, leaving clears it");
    // wonders: isolating ibex colonies counts every hex with one (also where BLN or KGS is drawn)
    await pick("wonders");
    await page.evaluate(() => window.swissCiv.setBrush({ kind: "cat", k: 4 }));
    await page.waitForTimeout(150);
    const ib = await page.evaluate(() => { const c = window.swissCiv.hexes.cols; const n = c.ibex.filter((x) => x).length; return { n, read: document.querySelector("#legend-body .lg-read").textContent }; });
    ok(new RegExp(`${ib.n.toLocaleString("en")} of`).test(ib.read), W, `isolating a wonder class counts all its hexes (${ib.n}: ${ib.read})`);
    await page.evaluate(() => window.swissCiv.setBrush(null));
    // terrain lens: an isolation brings the hex colours up so it can be seen
    await pick("terrain");
    const a0 = await page.evaluate(() => window.swissCiv.map.surface.uOverlay.value);
    await page.evaluate(() => window.swissCiv.setBrush({ kind: "cat", k: 1 }));
    await page.waitForTimeout(150);
    const a1 = await page.evaluate(() => window.swissCiv.map.surface.uOverlay.value);
    ok(a1 > a0 * 2, W, `isolating on the terrain lens shows (${a0.toFixed(2)} -> ${a1.toFixed(2)})`);
    // a tour starts without the old brush
    await page.evaluate(() => { window.swissCiv.startTour("rostigraben"); });
    await page.waitForTimeout(300);
    ok(await page.evaluate(() => window.swissCiv.lensState().brush === null), W, "a tour clears an old brush");
    await page.evaluate(() => window.swissCiv.stopTour());
    // categorical: click a language class isolates it, click again shows all
    await pick("language");
    await page.evaluate(() => document.querySelectorAll("#legend-body .lg-item")[2].click());
    await page.waitForTimeout(200);
    const cat = await page.evaluate(() => ({ b: window.swissCiv.lensState().brush, read: document.querySelector("#legend-body .lg-read").textContent }));
    ok(cat.b?.kind === "cat" && cat.b.k === 2 && /Italian/.test(cat.read), W, `a language class isolates (${cat.read})`);
    await shot(page, "pass3-lens-language");
    await page.evaluate(() => document.querySelectorAll("#legend-body .lg-item")[2].click());
    ok(await page.evaluate(() => window.swissCiv.lensState().brush === null), W, "clicking the class again shows all");
    // growth with a brush: the strongest growth
    await pick("growth");
    await page.waitForTimeout(300);
    await page.evaluate(() => window.swissCiv.setBrush({ kind: "range", t0: 0.75, t1: 1 }));
    await page.waitForTimeout(300);
    await shot(page, "pass3-lens-growth");
    // the brush stays while the time slider changes the year (same scale), and goes with another lens
    await page.evaluate(() => window.swissCiv.setTimeTheme("population"));
    await page.evaluate(async () => { await window.swissCiv.setTimeYear(2000); });
    await page.waitForTimeout(300);
    await page.evaluate(() => window.swissCiv.setBrush({ kind: "range", t0: 0.6, t1: 0.9 }));
    await page.evaluate(async () => { await window.swissCiv.setTimeYear(2020); });
    await page.waitForTimeout(300);
    ok(await page.evaluate(() => window.swissCiv.lensState().brush?.t0 === 0.6), W, "the brush stays across years of the time slider");
    await page.evaluate(() => window.swissCiv.setTimeTheme("off"));
    await ctx.close();
  }
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=de");
    await page.tap("#layers-btn");
    await page.waitForTimeout(300);
    await page.evaluate(() => { const r = document.querySelector('#layers input[value="vines"]'); r.scrollIntoView({ block: "center" }); r.click(); });
    await page.waitForTimeout(400);
    await page.evaluate(() => document.querySelector("#legend-m .lg-ramp-wrap").scrollIntoView({ block: "center" }));
    const r = await page.evaluate(() => { const b = document.querySelector("#legend-m .lg-ramp-wrap").getBoundingClientRect(); return [b.left, b.top + b.height / 2, b.width]; });
    await page.touchscreen.tap(r[0] + r[2] * 0.5, r[1]);
    await page.waitForTimeout(300);
    const st = await page.evaluate(() => ({ b: window.swissCiv.lensState().brush, read: document.querySelector("#legend-m .lg-read").textContent, src: document.querySelector("#legend-m .lg-src").textContent }));
    ok(st.b?.kind === "range" && st.b.t1 - st.b.t0 > 0.1, P, `a tap on the scale isolates a band (${JSON.stringify(st.b)})`);
    // the German readout is not cut; the drawer does not scroll sideways
    const rd = await page.evaluate(() => { const b = document.querySelector("#legend-m .lg-brushbar"), c = document.querySelector("#controls"); return { bar: b.scrollHeight <= b.clientHeight + 1, side: c.scrollWidth <= c.clientWidth + 1 }; });
    ok(rd.bar && rd.side, P, `readout not cut, drawer without sideways scroll (${JSON.stringify(rd)})`);
    ok(/Hexfeldern/.test(st.read) && /Stand:/.test(st.src) && /Arealstatistik/.test(st.src), P, `German readout and vintage (${st.read} | ${st.src.slice(0, 120)})`);
    await shot(page, "pass3-lens-vines-mobile");
    // closing the drawer: a chip on the map says what is isolated and clears it
    await page.evaluate(() => window.swissCiv.setDrawer(false));
    await page.waitForTimeout(200);
    const chip = await page.evaluate(() => { const c = document.querySelector("#brush-chip"); return { shown: !c.hidden, txt: c.textContent }; });
    ok(chip.shown && /%/.test(chip.txt), P, `the brush chip shows on the map (${chip.txt})`);
    await page.tap("#brush-chip");
    await page.waitForTimeout(200);
    ok(await page.evaluate(() => window.swissCiv.lensState().brush === null && document.querySelector("#brush-chip").hidden), P, "tapping the chip clears the brush");
    await ctx.close();
  }
}

async function cards() {
  console.log("cards (c2): canton and Gemeinde cards with real figures, ranks, the Swiss average and sources");
  const W = "desktop";
  {
    const { ctx, page } = await open(DESKTOP, "lang=en");
    const pinCity = (name) => page.evaluate((name) => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === name); s.pinHex(c.hex); }, name);
    const table = () => page.evaluate(() => [...document.querySelectorAll("#panel-body .card-tbl tbody tr")].map((r) => [...r.children].map((x) => x.textContent.trim())));
    await pinCity("Zürich");
    await page.click("#tab-gem");
    await page.waitForFunction(() => document.querySelector("#panel-body .card-tbl"), null, { timeout: 15000 });
    const g = await table();
    const row = (t, k) => t.find((r) => r[0] === k) ?? [];
    ok(row(g, "Residents 2025")[1] === "440,935" && /^1\/2,110$/.test(row(g, "Residents 2025")[2]), W, `Zürich: residents and rank of 2,110 (${row(g, "Residents 2025").join(" | ")})`);
    ok(/^Ø 4,326$/.test(row(g, "Residents 2025")[3]), W, `Swiss average per Gemeinde (${row(g, "Residents 2025")[3]})`);
    ok(/^[+−]\d/.test(row(g, "Change 2020–2025")[1]) && /\+5\.3 %/.test(row(g, "Change 2020–2025")[3]), W, `change 2020-2025 with the Swiss value (${row(g, "Change 2020–2025").join(" | ")})`);
    const foot = await page.evaluate(() => document.querySelector("#panel-body .card-foot").textContent);
    ok(/STATPOP 2020 and 2025/.test(foot) && /GDP/.test(foot), W, `source footer and the GDP note (${foot.slice(0, 120)})`);
    await shot(page, "pass3-cards-gemeinde");
    await page.click("#tab-civ");
    await page.waitForTimeout(200);
    const c = await table();
    ok(row(c, "Residents 2025")[1] === "1,632,918" && /^1\/26$/.test(row(c, "Residents 2025")[2]), W, `canton Zürich: residents rank 1 of 26 (${row(c, "Residents 2025").join(" | ")})`);
    ok(/^Ø /.test(row(c, "Residents 2025")[3]) && /%/.test(row(c, "Wooded area")[3]), W, `canton: Swiss average and national shares (${row(c, "Wooded area").join(" | ")})`);
    await shot(page, "pass3-cards-canton");
    // names as the sources write them (local language): Genève, Graubünden / Grigioni / Grischun
    await pinCity("Genève");
    await page.click("#tab-gem");
    await page.waitForTimeout(200);
    ok(await page.evaluate(() => document.querySelector("#panel-body .h-title").textContent === "Genève"), W, "Gemeinde name in the local language (Genève)");
    // search: a Gemeinde opens its card; a canton opens the canton card
    await page.fill("#search", "Lugano");
    await page.waitForTimeout(250);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(600);
    ok(await page.evaluate(() => window.swissCiv.st.tab === "gem" && /Lugano/.test(document.querySelector("#panel-body .h-title")?.textContent ?? "")), W, "searching a Gemeinde opens its card");
    await page.fill("#search", "Graubünden");
    await page.waitForTimeout(250);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(600);
    ok(await page.evaluate(() => window.swissCiv.st.tab === "civ" && /Graubünden \/ Grigioni \/ Grischun/.test(document.querySelector("#panel-body .h-title")?.textContent ?? "")), W, "searching a canton opens its card (name in all its languages)");
    // review repros: a searched Gemeinde opens its own card, also where its seat hex is mostly lake or a neighbour
    const wrong = [];
    for (const name of ["Thalwil", "Carouge", "Windisch", "Feuerthalen", "Küsnacht"]) {
      await page.fill("#search", name);
      await page.waitForTimeout(250);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(500);
      const h = await page.evaluate(() => document.querySelector("#panel-body .h-title")?.textContent ?? "(none)");
      if (!h.startsWith(name)) wrong.push(`${name} -> ${h}`);
    }
    ok(!wrong.length, W, `searched Gemeinden open their own card (${wrong.join("; ") || "all right"})`);
    await ctx.close();
  }
  // German desktop: the table fits the panel (long compounds wrap)
  {
    const { ctx, page } = await open(DESKTOP, "lang=de");
    await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Zürich"); s.pinHex(c.hex); });
    await page.click("#tab-gem");
    await page.waitForFunction(() => document.querySelector("#panel-body .card-tbl"), null, { timeout: 15000 });
    const fit = await page.evaluate(() => { const b = document.querySelector("#panel-body"); return [b.scrollWidth, b.clientWidth]; });
    ok(fit[0] <= fit[1] + 1, W, `German card fits the panel (${fit[0]} <= ${fit[1]})`);
    await ctx.close();
  }
  // cards.json missing: one request, an error in the panel, no retry on every hover
  {
    let n = 0;
    const { ctx, page } = await open(DESKTOP, "lang=en", async (c) => { await c.route("**/data/cards.json", (r) => { n++; r.abort(); }); }, /cards|Failed to load|net::/);
    await page.click("#tab-gem");
    for (let k = 0; k < 20; k++) await page.mouse.move(700 + k * 10, 500);
    await page.waitForTimeout(600);
    const txt = await page.evaluate(() => document.querySelector("#panel-body").textContent);
    ok(n <= 2 && /could not be loaded/.test(txt), W, `a failed card load shows an error and does not refetch per hover (${n} requests)`);
    await ctx.close();
  }
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=fr");
    await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Lugano"); s.pinHex(c.hex); });
    await page.waitForTimeout(400);
    await page.tap("#tab-gem");
    await page.waitForFunction(() => document.querySelector("#panel-body .card-tbl"), null, { timeout: 15000 });
    const fit = await page.evaluate(() => { const b = document.querySelector("#panel-body"), t = b.querySelector(".card-tbl"); return { tw: t.scrollWidth, bw: b.clientWidth, head: document.querySelector("#panel-body thead").textContent }; });
    ok(fit.tw <= fit.bw + 1, P, `the card table fits the sheet (${fit.tw} <= ${fit.bw})`);
    ok(/Commune/.test(fit.head) && /Rang/.test(fit.head) && /Suisse/.test(fit.head), P, `French headings (${fit.head})`);
    await page.evaluate(() => document.querySelector("#panel-body").scrollTo(0, 0));
    await shot(page, "pass3-cards-mobile");
    // a canton search opens the sheet: the canton is framed above it (review: 30-50 % was hidden under it)
    for (const name of ["Vaud", "Bern / Berne"]) {
      await page.fill("#search", name.split(" ")[0]);
      await page.waitForTimeout(300);
      await page.evaluate((nm) => { const h = [...document.querySelectorAll("#search-results .hit")].find((x) => x.querySelector("b").textContent === nm); h?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); h?.click(); }, name);
      await page.waitForTimeout(400);
      await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 8000 });
      const vis = await page.evaluate((nm) => {
        const s = window.swissCiv, id = s.world.civs.find((c) => c.name === nm).id, g = s.map.geo, top = document.querySelector("#panel").getBoundingClientRect().top;
        let n = 0, inside = 0;
        for (let i = 0; i < s.hexes.count; i++) { if (s.hexes.cols.canton[i] !== id) continue; n++; const p = s.map.project(g.x[i], g.top[i], g.z[i]); if (p && p[1] < top && p[1] > 0 && p[0] > 0 && p[0] < innerWidth) inside++; }
        return inside / n;
      }, name);
      ok(vis > 0.9, P, `${name}: the canton is framed above the sheet (${(vis * 100).toFixed(0)} % visible)`);
    }
    await ctx.close();
  }
}

async function timeline() {
  console.log("timeline (c3): Play through the real years, one colour scale, source and vintage per year");
  const W = "desktop";
  const year = (page) => page.evaluate(() => Number(document.querySelector("#time-year-o").textContent));
  const pressed = (page) => page.evaluate(() => document.querySelector("#time-play").getAttribute("aria-pressed") === "true");
  {
    const { ctx, page } = await open(DESKTOP, "lang=en");
    await page.evaluate(() => { window.swissCiv.time.playMs = 350; document.querySelector('.card[data-card="time"]').scrollIntoView({ block: "nearest" }); });
    await page.click("#time-play");
    await page.waitForFunction(() => document.querySelector("#time-play").getAttribute("aria-pressed") === "true", null, { timeout: 15000 });
    const seen = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 15000) {
      const y = await year(page);
      if (seen[seen.length - 1] !== y) seen.push(y);
      if (seen.length > 2 && !(await pressed(page))) break;
      await page.waitForTimeout(60);
    }
    ok(JSON.stringify(seen) === JSON.stringify([1850, 1900, 1950, 1970, 1990, 2000, 2010, 2015, 2020, 2025]), W, `Play steps through the population years with data, in order (${seen.join(", ")})`);
    ok(!(await pressed(page)), W, "Play stops at the last year");
    // the legend names each year's source and vintage; the scale is the same in every year
    const lg = async (y) => { await page.evaluate(async (y) => { await window.swissCiv.setTimeYear(y); }, y); await page.waitForTimeout(150); return page.evaluate(() => ({ src: document.querySelector("#legend-body .lg-src").textContent, ends: document.querySelector("#legend-body .lg-ends")?.textContent ?? "" })); };
    const l50 = await lg(1950), l00 = await lg(2000), l20 = await lg(2020);
    ok(/federal census 1950, per Gemeinde/.test(l50.src) && /federal census 2000, per hectare/.test(l00.src) && /STATPOP 2020 \(31 Dec\)/.test(l20.src), W, `vintage per year (${[l50.src, l00.src, l20.src].map((x) => x.split("Vintage:")[1]?.slice(0, 50)).join(" | ")})`);
    ok(l50.ends === l00.ends && l00.ends === l20.ends, W, `one colour scale across years (${l50.ends})`);
    // the city labels' 2025 residents are hidden while a past year is shown, and back for 2025
    const small = () => page.evaluate(() => { const e = document.querySelector("#labels .label small"); return e ? getComputedStyle(e).display : "none-found"; });
    const s20 = await small();
    await lg(2025);
    const s25 = await small();
    ok(s20 === "none" && s25 !== "none", W, `label residents hidden in past years, shown for 2025 (${s20} / ${s25})`);
    // review repros: a blank year has no vintage; tunnel lengths stay; labels stay centred on their towns
    await lg(2026);
    const blank = await page.evaluate(() => document.querySelector("#legend-body .lg-src").textContent);
    ok(!/Vintage:/.test(blank), W, `a year without data has no vintage line (${blank.slice(-80)})`);
    await page.evaluate(async () => { await window.swissCiv.setTimeYear(1950); const d = document.createElement("div"); d.className = "label tunnel"; d.id = "tmp-tun"; d.innerHTML = "T<small>57 km</small>"; document.querySelector("#labels").appendChild(d); });
    ok(await page.evaluate(() => { const v = getComputedStyle(document.querySelector("#tmp-tun small")).display; document.querySelector("#tmp-tun").remove(); return v !== "none"; }), W, "tunnel lengths stay in past years");
    await page.evaluate(() => { const s = window.swissCiv, c = s.world.cities.find((x) => x.name === "Bern"); s.map.flyTo(c.hex, 60); });
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 8000 });
    await page.waitForTimeout(900);
    const off = await page.evaluate(() => {
      const s = window.swissCiv, g = s.map.geo, out = [];
      for (const el of document.querySelectorAll("#labels .label")) {
        if (el.style.display !== "block" || el.classList.contains("tunnel")) continue;
        const name = el.textContent.replace(/^[★◆]\s*/, "").replace(/[\d',.\u2019\s]+$/, "").trim(), c = s.world.cities.find((x) => x.name === name);
        if (!c) continue;
        const p = s.map.project(g.x[c.hex], g.top[c.hex], g.z[c.hex]), r = el.getBoundingClientRect();
        if (p && r.left > 5 && r.right < innerWidth - 5) out.push(Math.abs((r.left + r.right) / 2 - p[0]));
      }
      return out.length ? Math.max(...out) : -1;
    });
    ok(off >= 0 && off < 6, W, `city labels stay centred on their towns in a past year (review: 15-24 px before; max offset ${off.toFixed(1)} px)`);
    // pause: Play from 2020 goes on to 2025 only; Play at the end starts again at the first year; the button and the slider pause
    await page.evaluate(() => { window.swissCiv.time.playMs = 600; });
    await page.evaluate(async () => { await window.swissCiv.setTimeYear(2025); });
    await page.click("#time-play");
    await page.waitForTimeout(150);
    ok((await year(page)) === 1850, W, "Play at the last year starts again from the first");
    await page.waitForTimeout(800);
    await page.click("#time-play");
    const yP = await year(page);
    await page.waitForTimeout(1300);
    ok(!(await pressed(page)) && (await year(page)) === yP, W, `Pause holds the year (${yP})`);
    await page.click("#time-play");
    await page.waitForTimeout(100);
    await page.evaluate(() => { const r = document.querySelector("#time-year"); r.value = "12"; r.dispatchEvent(new Event("input", { bubbles: true })); });
    ok(!(await pressed(page)), W, "moving the slider pauses Play");
    await page.evaluate(async () => { await window.swissCiv.setTimeYear(1950); });
    await shot(page, "pass3-timeline");
    // rail: 2020, 2022, 2026 with the timetable source per year in the legend
    await page.evaluate(() => window.swissCiv.setTimeTheme("rail"));
    await page.waitForTimeout(300);
    await page.evaluate(async () => { await window.swissCiv.setTimeYear(2022); });
    await page.waitForTimeout(200);
    const rl = await page.evaluate(() => document.querySelector("#legend-body .lg-src").textContent);
    ok(/Rail 2022: archived GTFS .*weekday 2022-03-16/.test(rl), W, `rail year source in the legend (${rl.slice(-90)})`);
    ok(await page.evaluate(() => !!document.querySelector("#legend-body .lg-rail .lg-ramp")), W, "the rail years have their trains-per-day scale in the legend");
    await page.evaluate(() => window.swissCiv.setTimeTheme("glaciers"));
    await page.waitForTimeout(300);
    await page.evaluate(async () => { await window.swissCiv.setTimeYear(1973); });
    await page.waitForTimeout(200);
    const gl = await page.evaluate(() => document.querySelector("#legend-body .lg-src").textContent);
    ok(/Glaciers 1973: .*Swiss Glacier Inventory 1973/.test(gl), W, `glacier inventory source in the legend (${gl.slice(-110)})`);
    await page.evaluate(() => window.swissCiv.setTimeTheme("off"));
    await ctx.close();
  }
  // review repros: two clicks while history.json loads start one Play; the slider during the load cancels it
  {
    const { ctx, page } = await open(DESKTOP, "lang=en", async (c) => { await c.route("**/data/history.json", async (r) => { await new Promise((ok2) => setTimeout(ok2, 1800)); await r.continue(); }); });
    await page.evaluate(() => { window.swissCiv.time.playMs = 500; document.querySelector('.card[data-card="time"]').scrollIntoView({ block: "nearest" }); });
    await page.click("#time-play");
    await page.waitForTimeout(150);
    await page.click("#time-play");
    await page.waitForFunction(() => document.querySelector("#time-play").getAttribute("aria-pressed") === "true", null, { timeout: 15000 });
    const seen = [];
    for (let k = 0; k < 30; k++) { const y = await year(page); if (seen[seen.length - 1] !== y) seen.push(y); await page.waitForTimeout(100); }
    ok(JSON.stringify(seen.slice(0, 4)) === JSON.stringify([1850, 1900, 1950, 1970]), W, `two clicks during the load: one Play, no year skipped (${seen.join(", ")})`);
    await page.click("#time-play");
    const yP = await year(page);
    await page.waitForTimeout(1500);
    ok(!(await pressed(page)) && (await year(page)) === yP, W, "Pause holds after a double start");
    await ctx.close();
  }
  {
    const { ctx, page } = await open(DESKTOP, "lang=en", async (c) => { await c.route("**/data/history.json", async (r) => { await new Promise((ok2) => setTimeout(ok2, 1500)); await r.continue(); }); });
    await page.evaluate(() => { window.swissCiv.time.playMs = 400; document.querySelector('.card[data-card="time"]').scrollIntoView({ block: "nearest" }); });
    await page.click("#time-play");
    await page.waitForTimeout(200);
    await page.evaluate(() => { const r = document.querySelector("#time-year"); r.value = "4"; r.dispatchEvent(new Event("input", { bubbles: true })); });
    await page.waitForTimeout(2600);
    ok(!(await pressed(page)), W, "moving the slider while Play waits for the data cancels it");
    await ctx.close();
  }
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=de");
    await page.evaluate(() => { window.swissCiv.time.playMs = 900; });
    await page.tap("#layers-btn");
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector("#time-play").scrollIntoView({ block: "center" }));
    await page.tap("#time-play");
    await page.waitForTimeout(1300);
    const st = await page.evaluate(() => ({ drawer: document.querySelector("#controls").classList.contains("open"), chip: !document.querySelector("#time-chip").hidden, label: document.querySelector("#time-chip-l").textContent }));
    ok(!st.drawer && st.chip && /Bevölkerung/.test(st.label), P, `Play closes the drawer and shows the year chip (${JSON.stringify(st)})`);
    const tl = await page.evaluate(() => { const e = document.querySelector("#tl-legend"); return { shown: !e.hidden && getComputedStyle(e).display !== "none", ramp: !!e.querySelector(".lg-ramp"), txt: e.textContent }; });
    ok(tl.shown && tl.ramp && /Stand:/.test(tl.txt) && /Quelle:/.test(tl.txt), P, `while playing a small legend shows scale, source and vintage (${tl.txt.slice(0, 120)})`);
    await shot(page, "pass3-timeline-mobile");
    await page.tap("#time-chip");
    await page.waitForTimeout(200);
    const y0 = await year(page);
    await page.waitForTimeout(1200);
    ok((await page.evaluate(() => document.querySelector("#time-chip").hidden)) && (await year(page)) === y0, P, `the chip pauses (${y0})`);
    // clean view pauses Play (no year would be shown anywhere)
    await page.evaluate(() => document.querySelector("#time-play").click());
    await page.waitForTimeout(300);
    await page.evaluate(() => window.swissCiv.setClean(true));
    const y1 = await year(page);
    await page.waitForTimeout(2000);
    ok(!(await pressed(page)) && (await year(page)) === y1, P, "clean view pauses Play");
    await page.evaluate(() => window.swissCiv.setClean(false));
    await ctx.close();
  }
}

async function split() {
  console.log("step 4: compare two layers (divider on the map) or two cantons (side by side)");
  const W = "desktop";
  {
    const { ctx, page } = await open(DESKTOP, "lang=en");
    await page.evaluate(() => { document.querySelector('#layers input[value="population"]').click(); document.querySelector('.card[data-card="compare"]').scrollIntoView({ block: "nearest" }); });
    await page.click('#cmp-mode [data-v="lens"]');
    await page.waitForFunction(() => !/Loading/.test(document.querySelector("#legend-body .lg-cmp")?.textContent ?? "Loading"), null, { timeout: 15000 });
    await page.waitForTimeout(400);
    const st = await page.evaluate(() => {
      const m = window.swissCiv.map, u = m.surface.uSplit.value;
      let nb = 0; for (let k = 0; k < m.hexColB.length; k += 4) if (m.hexColB[k] + m.hexColB[k + 1] + m.hexColB[k + 2] > 0) nb++;
      return { on: u.y, x: u.x, W: m.width, dpr: m.renderer.getPixelRatio(), nb, shown: !document.querySelector("#split").hidden, a: document.querySelector("#split-a").textContent, b: document.querySelector("#split-b").textContent, lg: document.querySelector("#legend-body .lg-cmp").textContent };
    });
    ok(st.on === 1 && Math.abs(st.x - 0.5 * st.W * st.dpr) < 2 && st.nb > 10000 && st.shown, W, `the divider splits the map at the middle; the right lens is coloured (${JSON.stringify({ on: st.on, x: st.x, nb: st.nb })})`);
    ok(st.a === "Population" && /Population growth/.test(st.b) && /Right of the divider: Population growth/.test(st.lg) && /Vintage: STATPOP 2020 and 2025/.test(st.lg), W, `tags and the right lens's legend with source and vintage (${st.a} | ${st.b} | ${st.lg.slice(0, 120)})`);
    // drag the handle, then the arrow keys
    const hb = await page.evaluate(() => { const r = document.querySelector("#split-handle").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
    await page.mouse.move(hb[0], hb[1]); await page.mouse.down();
    for (let k = 1; k <= 5; k++) await page.mouse.move(hb[0] - 60 * k, hb[1]);
    await page.mouse.up();
    const f1 = await page.evaluate(() => window.swissCiv.map.surface.uSplit.value.x / window.swissCiv.map.renderer.getPixelRatio() / window.swissCiv.map.width);
    await page.focus("#split-handle"); await page.keyboard.press("ArrowRight");
    const f2 = await page.evaluate(() => window.swissCiv.map.surface.uSplit.value.x / window.swissCiv.map.renderer.getPixelRatio() / window.swissCiv.map.width);
    ok(Math.abs(f1 - (hb[0] - 300) / 1600) < 0.01 && Math.abs(f2 - f1 - 0.05) < 0.005, W, `dragging and the arrow keys move the divider (${f1.toFixed(3)} -> ${f2.toFixed(3)})`);
    // review repros: the divider stays out from under the side panels; the right legend follows the language
    await page.evaluate(() => { const r = document.querySelector("#split-handle").getBoundingClientRect(); window.__h = [r.left + r.width / 2, r.top + r.height / 2]; });
    const h2 = await page.evaluate(() => window.__h);
    await page.mouse.move(h2[0], h2[1]); await page.mouse.down(); await page.mouse.move(1550, h2[1], { steps: 6 }); await page.mouse.up();
    const cl = await page.evaluate(() => { const m = window.swissCiv.map, x = m.surface.uSplit.value.x / m.renderer.getPixelRatio(), p = document.querySelector("#panel").getBoundingClientRect(); return { x, panel: p.left }; });
    ok(cl.x <= cl.panel - 20, W, `the divider stops before the side panel (${cl.x.toFixed(0)} < ${cl.panel.toFixed(0)})`);
    await page.click('#langs [data-lang="de"]');
    await page.waitForTimeout(400);
    const lgDe = await page.evaluate(() => document.querySelector("#legend-body .lg-cmp").textContent);
    ok(/Rechts vom Trenner/.test(lgDe) && /Veränderung der Einwohner/.test(lgDe) && /Stand: STATPOP 2020 und 2025/.test(lgDe), W, `the right legend follows the language (${lgDe.slice(0, 120)})`);
    ok(/unter 100 Einwohner/.test(lgDe), W, "the right legend has its no-data swatch");
    await page.click('#langs [data-lang="en"]');
    await page.waitForTimeout(300);
    await page.evaluate(() => { window.swissCiv.map.cancelCamera?.(); });
    await page.evaluate(() => { const m = window.swissCiv.map, e = m.exag; m.controls.target.set(-14, 0.5 * e, 30); m.camera.position.set(-14, 0.5 * e + 110, 30 + 120); });
    await page.evaluate(() => { const h = document.querySelector("#split-handle"); h.focus(); });
    for (let k = 0; k < 8; k++) await page.keyboard.press("ArrowLeft");
    await settle(page, 1500);
    await shot(page, "pass3-split-layers");
    // two cantons: side by side in the panel, the others greyed on the map
    await page.click('#cmp-mode [data-v="canton"]');
    await page.waitForFunction(() => document.querySelector("#panel-body .cmp-tbl"), null, { timeout: 15000 });
    await settle(page, 600);
    const cc = await page.evaluate(() => {
      const s = window.swissCiv, m = s.map, c = s.hexes.cols;
      const rows = [...document.querySelectorAll("#panel-body .cmp-tbl tbody tr")].map((r) => [...r.children].map((x) => x.textContent.trim()));
      const ink = [...document.querySelectorAll("#panel-body canvas.cmp-mini")].map((cv) => { const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data; let n = 0; for (let k = 3; k < d.length; k += 4) if (d[k] > 0) n++; return n; });
      const col = (i) => { const k = m.hexTexel(i) * 4; return [m.hexCol[k], m.hexCol[k + 1], m.hexCol[k + 2]]; };
      const be = c.canton.findIndex((x, i) => x === 2 && c.pop[i] > 500), zh = c.canton.findIndex((x, i) => x === 1 && c.pop[i] > 500);
      return { rows, ink, be: col(be), zh: col(zh), split: document.querySelector("#split").hidden, title: document.querySelector("#sheet-title").textContent };
    });
    const grey = (c) => Math.max(...c) - Math.min(...c) < 18;
    const res = cc.rows.find((r) => r[0] === "Residents 2025") ?? [];
    ok(/1,632,918\s*1\/26/.test(res[1] ?? "") && /537,084\s*\d+\/26/.test(res[2] ?? ""), W, `the two cantons' figures with ranks (${res.join(" | ")})`);
    ok(cc.ink.length === 2 && cc.ink.every((n) => n > 500), W, `a small map of each canton (${cc.ink})`);
    ok(grey(cc.be) && !grey(cc.zh) && cc.split, W, `other cantons greyed, the compared ones in colour, no divider (${cc.be} / ${cc.zh})`);
    ok(/Compare: ZH ↔ GE/.test(cc.title), W, `panel title (${cc.title})`);
    await shot(page, "pass3-split-cantons");
    // review repros: both mini maps at one scale (GE drawn smaller than ZH); the greying shows on the terrain lens;
    // a lens change updates the comparison; a search shows its card with a way back
    const inkRatio = cc.ink[1] / cc.ink[0];
    ok(inkRatio < 0.5, W, `both mini maps at the same scale (GE/ZH drawn area ${inkRatio.toFixed(2)}; hexes 107/505)`);
    await page.evaluate(() => { const r = document.querySelector('#layers input[value="terrain"]'); r.click(); });
    await page.waitForTimeout(300);
    const al = await page.evaluate(() => ({ a: window.swissCiv.map.surface.uOverlay.value, cap: document.querySelector("#panel-body .cmp-same").textContent }));
    ok(al.a > 0.5 && /Terrain/.test(al.cap), W, `terrain lens: the greying is drawn at full strength, the caption follows (${al.a.toFixed(2)}, ${al.cap})`);
    await page.fill("#search", "Lugano");
    await page.waitForTimeout(250);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(700);
    const sr = await page.evaluate(() => ({ title: document.querySelector("#panel-body .h-title")?.textContent ?? "", back: !!document.querySelector("#panel-body [data-cmp-back]") }));
    ok(/Lugano/.test(sr.title) && sr.back, W, `a search while comparing shows its card with a way back (${JSON.stringify(sr)})`);
    await page.evaluate(() => document.querySelector("#panel-body [data-cmp-back]").click());
    await page.waitForTimeout(300);
    ok(await page.evaluate(() => !!document.querySelector("#panel-body .cmp-tbl")), W, "back to the comparison");
    await page.click('#cmp-mode [data-v="off"]');
    await page.waitForTimeout(300);
    ok(await page.evaluate(() => window.swissCiv.map.surface.uSplit.value.y === 0 && !document.querySelector("#panel-body .cmp-tbl")), W, "Off ends the compare");
    await ctx.close();
  }
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=it");
    await page.tap("#layers-btn");
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector('#cmp-mode [data-v="lens"]').scrollIntoView({ block: "center" }));
    await page.tap('#cmp-mode [data-v="lens"]');
    await page.waitForTimeout(800);
    const st = await page.evaluate(() => ({ drawer: document.querySelector("#controls").classList.contains("open"), split: !document.querySelector("#split").hidden, h: document.querySelector("#split-handle").getBoundingClientRect().width }));
    ok(!st.drawer && st.split && st.h >= 40, P, `two layers: the drawer closes and the divider shows, with a 40 px handle (${JSON.stringify(st)})`);
    const hb = await page.evaluate(() => { const r = document.querySelector("#split-handle").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: hb[0], y: hb[1], id: 1 }] });
    for (let k = 1; k <= 6; k++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: hb[0] + 15 * k, y: hb[1], id: 1 }] }); await page.waitForTimeout(16); }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(200);
    const f = await page.evaluate(() => window.swissCiv.map.surface.uSplit.value.x / window.swissCiv.map.renderer.getPixelRatio() / window.swissCiv.map.width);
    ok(Math.abs(f - (hb[0] + 90) / 390) < 0.02, P, `the divider follows a finger (${f.toFixed(3)})`);
    await settle(page, 800);
    await shot(page, "pass3-split-mobile");
    // two cantons on the phone: both framed above the sheet; no dead tabs
    await page.tap("#layers-btn");
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector('#cmp-mode [data-v="canton"]').scrollIntoView({ block: "center" }));
    await page.tap('#cmp-mode [data-v="canton"]');
    await page.waitForTimeout(400);
    await page.waitForFunction(() => !window.swissCiv.map.animating, null, { timeout: 8000 });
    await page.waitForTimeout(600);
    const fr = await page.evaluate(() => {
      const s = window.swissCiv, g = s.map.geo, top = document.querySelector("#panel").getBoundingClientRect().top, hud = document.querySelector("#hud").getBoundingClientRect().bottom;
      const share = (id) => { let n = 0, v = 0; for (let i = 0; i < s.hexes.count; i++) { if (s.hexes.cols.canton[i] !== id) continue; n++; const p = s.map.project(g.x[i], g.top[i], g.z[i]); if (p && p[1] > hud && p[1] < top && p[0] > 0 && p[0] < innerWidth) v++; } return v / n; };
      return { zh: share(1), ge: share(25), tabs: getComputedStyle(document.querySelector("#panel .tabs")).display };
    });
    ok(fr.zh > 0.85 && fr.ge > 0.85 && fr.tabs === "none", P, `two cantons framed above the sheet, no tabs (${JSON.stringify(fr)})`);
    await shot(page, "pass3-split-cantons-mobile");
    await ctx.close();
  }
}

async function alti() {
  console.log("step 5: swissALTI3D 2 m in the high Alps, only when zoomed in");
  const W = "desktop";
  // the camera north-east of the target (inside Switzerland, looking south-west at the Matterhorn from the Zermatt side)
  const view = (page, x, z, d, polar = 1.0) => page.evaluate(([x, z, d, polar]) => { const m = window.swissCiv.map, y = m.groundY(x, z) ?? 3 * m.exag; m.cancelCamera(); m.controls.target.set(x, y, z); m.camera.position.set(x + d * Math.sin(polar) * 0.6, y + d * Math.cos(polar), z - d * Math.sin(polar) * 0.8); }, [x, z, d, polar]);
  const waitTiles = (page, n) => page.waitForFunction((n) => window.swissCiv.alti3d.stats.active >= n, n, { timeout: 60000 }).then(() => true).catch(() => false);
  const mx = 17.4, mz = 108.3; // Matterhorn (E 2617400 / N 1091700)
  {
    const { ctx, page } = await open(DESKTOP, "lang=en");
    await page.evaluate(() => { const s = window.swissCiv; s.setClean(true); s.setSky({ snow: false }); }); // rock, not snow, shows the 2 m detail
    await view(page, mx, mz, 60, 1.05);
    await settle(page, 2500);
    const far = await page.evaluate(() => window.swissCiv.alti3d.stats);
    ok(far.active === 0 && far.loaded === 0, W, `zoomed out: no 2 m tiles (${JSON.stringify(far)})`);
    await shot(page, "pass3-alti-overview");
    await view(page, mx, mz, 4.5, 1.12);
    const got = await waitTiles(page, 8); // the 3 x 3 ring here holds 8 region tiles; the 2 m centre one is the largest
    await settle(page, 2500);
    const st = await page.evaluate(() => { const a = window.swissCiv.alti3d; return { ...a.stats, rects: a.rects.filter((r) => r.x < 1e5).length, steps: a.group.children.filter((m) => m.visible).map((m) => m.userData.step) }; });
    ok(got && st.active >= 3 && st.rects === st.active && st.triangles > 50000 && st.steps.includes(2), W, `close to the Matterhorn: 2 m tiles stream in (${JSON.stringify(st)})`);
    await shot(page, "pass3-alti-alps-close");
    // the 2 m tiles are really drawn (not cut away with the coarse relief): with the 50 m relief hidden, the centre of
    // the screen changes when the 2 m tiles are shown or hidden (a shader that discarded them would change nothing)
    const clip = () => page.screenshot({ type: "png", clip: { x: 840, y: 520, width: 60, height: 60 } }); // on the face, below the target
    // bright light for the two clips: whatever is drawn stands out from the (unlit) background
    const light = await page.evaluate(() => { const m = window.swissCiv.map, l = [m.hemi.intensity, m.sun.intensity]; m.hemi.intensity = 12; m.sun.intensity = 12; m.terrain.group.visible = false; return l; });
    await page.waitForTimeout(400);
    const withD = await clip();
    await page.evaluate(() => { window.swissCiv.alti3d.group.visible = false; });
    await page.waitForTimeout(400);
    const without = await clip();
    await page.evaluate((l) => { const m = window.swissCiv.map; window.swissCiv.alti3d.group.visible = true; m.terrain.group.visible = true; m.hemi.intensity = l[0]; m.sun.intensity = l[1]; }, light);
    const cover = await page.evaluate(async ([a, b]) => {
      const px = async (b64) => { const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob()); const c = new OffscreenCanvas(img.width, img.height), g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0); return g.getImageData(0, 0, img.width, img.height).data; };
      const d1 = await px(a), d0 = await px(b);
      let n = 0;
      for (let k = 0; k < d1.length; k += 4) if (Math.abs(d1[k] - d0[k]) + Math.abs(d1[k + 1] - d0[k + 1]) + Math.abs(d1[k + 2] - d0[k + 2]) > 6) n++;
      return n / (d1.length / 4);
    }, [withD.toString("base64"), without.toString("base64")]);
    ok(cover > 0.9, W, `the 2 m relief is drawn where the coarse relief yields (${(cover * 100).toFixed(0)} % of the centre covered)`);
    // review repro: no see-through slits at the tile seams or along the ring's edge (Zinalrothorn, camera due south):
    // with a magenta background and no sky, the 2 m tiles must not add background pixels
    await page.evaluate(() => { const m = window.swissCiv.map, x = 14.6, z = 99.3, d = 4.5, p = 1.05, y = m.groundY(x, z) ?? 7; m.cancelCamera(); m.controls.target.set(x, y, z); m.camera.position.set(x, y + d * Math.cos(p), z + d * Math.sin(p)); });
    await waitTiles(page, 8);
    await settle(page, 2500);
    const magenta = async () => {
      await page.evaluate(() => { const m = window.swissCiv.map; window.__bg ??= m.scene.background.getHex(); m.scene.background.set("#ff00ff"); m.skyDome.visible = false; });
      await page.waitForTimeout(400);
      const png = await page.screenshot({ type: "png" });
      return page.evaluate(async (b64) => {
        const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
        const c = new OffscreenCanvas(img.width, img.height), g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, img.width, img.height).data; let n = 0;
        for (let k = 0; k < d.length; k += 4) if (d[k] > 200 && d[k + 1] < 60 && d[k + 2] > 200) n++;
        return n;
      }, png.toString("base64"));
    };
    const bgWith = await magenta();
    await page.evaluate(() => { window.swissCiv.alti3d.enabled = false; });
    await page.waitForTimeout(500);
    const bgWithout = await magenta();
    await page.evaluate(() => { const m = window.swissCiv.map, s = window.swissCiv; s.alti3d.enabled = true; m.skyDome.visible = true; m.scene.background.setHex(window.__bg); });
    ok(bgWith <= bgWithout + 60, W, `no slits at the 2 m tile seams or the ring edge (background pixels ${bgWith} with, ${bgWithout} without)`);
    // outside the region (Zürich, below 2000 m) nothing is fetched even when close
    await view(page, 81, -46.8, 4);
    await settle(page, 2500);
    const zh = await page.evaluate(() => window.swissCiv.alti3d.stats.active);
    ok(zh === 0, W, `outside the high Alps: no 2 m tiles (${zh})`);
    await page.evaluate(() => window.swissCiv.setClean(false));
    await ctx.close();
  }
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=en");
    await page.evaluate(() => window.swissCiv.setClean(true));
    await view(page, mx, mz, 4, 1.1);
    const got = await waitTiles(page, 3);
    await settle(page, 2000);
    const st = await page.evaluate(() => { const a = window.swissCiv.alti3d; return { ...a.stats, steps: [...new Set(a.group.children.filter((m) => m.visible).map((m) => m.userData.step))] }; });
    ok(got && st.steps.every((s) => s >= 12) && st.triangles < 160000, P, `phones: lighter 12 m tiles from the 4 m overview (${JSON.stringify(st)})`);
    await shot(page, "pass3-alti-mobile");
    await ctx.close();
  }
  // swisstopo unreachable: no page error, the coarse relief stays
  {
    const { ctx, page } = await open(DESKTOP, "lang=en", async (c) => { await c.route("https://data.geo.admin.ch/**", (r) => r.abort()); }, /alti3d|Failed to fetch|net::/);
    await view(page, mx, mz, 4.5, 1.12);
    await page.waitForTimeout(6000);
    const st = await page.evaluate(() => { const a = window.swissCiv.alti3d; return { ...a.stats, rects: a.rects.filter((r) => r.x < 1e5).length }; });
    ok(st.active === 0 && st.rects === 0, W, `tiles unreachable: the 50 m relief stays (${JSON.stringify(st)})`);
    await ctx.close();
  }
}

async function civ() {
  console.log("step 6: Civ look: ~500 m hexes when zoomed in, board tiles, tile card, deep links, compact layer menu");
  const W = "desktop";
  const at = (page, x, z, d, k = 0.75) => page.evaluate(([x, z, d, k]) => { const m = window.swissCiv.map, y = m.groundY(x, z) ?? 0.6 * m.exag; m.cancelCamera(); m.controls.target.set(x, y, z); m.camera.position.set(x + d * 0.3, y + d * k, z + d * 0.6); }, [x, z, d, k]);
  {
    const { ctx, page } = await open(DESKTOP, "lang=en");
    await settle(page, 800);
    await shot(page, "pass3-civ-overview");
    ok(await page.evaluate(() => window.swissCiv.fine.mix === 0), W, "zoomed out: the 2 km hexes");
    // zoomed in at Zürich: the fine tiles load and replace the 2 km hexes
    await page.evaluate(() => { const r = document.querySelector('#layers input[value="terrain"]'); r.click(); });
    await at(page, 81, -46.8, 14);
    await page.waitForFunction(() => window.swissCiv.fine.mix > 0.99 && window.swissCiv.fine.stats.tiles >= 2, null, { timeout: 20000 });
    await settle(page, 1500);
    const f = await page.evaluate(() => { const s = window.swissCiv, u = s.map.surface.uFineCtl.value; return { st: s.fine.stats, tiles: u.y, pattern: u.w, grid: u.z }; });
    ok(f.st.hexes > 3000 && f.tiles === 1 && f.pattern === 1, W, `zoomed in: 500 m tiles with the board look (${JSON.stringify(f)})`);
    await page.evaluate(() => window.swissCiv.setClean(true));
    await page.waitForTimeout(600);
    await shot(page, "pass3-civ-zoom");
    await page.evaluate(() => window.swissCiv.setClean(false));
    // a lens without fine data (energy plants) stays on the 2 km grid; nothing is made up
    await page.evaluate(() => document.querySelector('#layers input[value="energy"]').click());
    await page.waitForTimeout(1200);
    ok(await page.evaluate(() => !window.swissCiv.fine.supported && window.swissCiv.fine.mix < 0.05), W, "energy plants: no fine data, the 2 km hexes stay");
    await page.evaluate(() => document.querySelector('#layers input[value="population"]').click());
    await page.waitForTimeout(1200);
    // tap a tile: the tile card with its own (500 m) values
    await page.mouse.click(800, 520);
    await page.waitForTimeout(600);
    const card = await page.evaluate(() => { const c = document.querySelector("#panel-body .tile-card"); return c ? c.textContent : ""; });
    ok(/500 m tile/.test(card) && /Elevation/.test(card) && /Residents 2025/.test(card) && /re-aggregated/.test(card) && /1 km grid/.test(card), W, `the tile card (${card.slice(0, 160)})`);
    // review repros: the brush counts the 500 m tiles it isolates; patterns only on the terrain lens; climate and jobs
    // stay on 2 km; the grid checkbox works zoomed in
    await page.evaluate(() => window.swissCiv.setBrush({ kind: "range", t0: 0.9, t1: 1 }));
    await page.waitForTimeout(200);
    const rd = await page.evaluate(() => document.querySelector("#legend-body .lg-read").textContent);
    ok(/loaded 500 m tiles/.test(rd), W, `zoomed in, the brush counts 500 m tiles (${rd})`);
    await page.evaluate(() => window.swissCiv.setBrush(null));
    ok(await page.evaluate(() => window.swissCiv.map.surface.uFineCtl.value.w === 0), W, "no terrain patterns on the population lens");
    for (const id of ["temp", "jobs"]) {
      await page.evaluate((id) => document.querySelector(`#layers input[value="${id}"]`).click(), id);
      await page.waitForTimeout(300);
      ok(await page.evaluate(() => !window.swissCiv.fine.supported), W, `${id}: stays on the 2 km grid (1 km climate grid / modelled jobs)`);
    }
    await page.evaluate(() => document.querySelector('#layers input[value="growth"]').click());
    await page.waitForFunction(() => window.swissCiv.fine.supported && window.swissCiv.fine.mix > 0.9, null, { timeout: 20000 });
    ok(true, W, "growth on 500 m tiles (from their own 2020 and 2025 hectares)");
    await page.evaluate(() => document.querySelector('#layers input[value="population"]').click());
    await page.evaluate(() => { const c = document.querySelector('#overlays input[value="grid"]'); c.click(); });
    ok(await page.evaluate(() => window.swissCiv.map.surface.uFineCtl.value.z === 0), W, "the hex grid checkbox turns the 500 m grid off");
    await page.evaluate(() => { const c = document.querySelector('#overlays input[value="grid"]'); c.click(); });
    // two lenses compared: 2 km both sides; off again: the 500 m tiles come back
    await page.evaluate(() => document.querySelector('#cmp-mode [data-v="lens"]').click());
    await page.waitForTimeout(1200);
    ok(await page.evaluate(() => !window.swissCiv.fine.supported && window.swissCiv.fine.mix < 0.1), W, "two lenses compared: 2 km on both sides");
    await page.evaluate(() => document.querySelector('#cmp-mode [data-v="off"]').click());
    await page.waitForFunction(() => window.swissCiv.fine.mix > 0.9, null, { timeout: 15000 });
    ok(true, W, "compare off: the 500 m tiles come back");
    await shot(page, "pass3-civ-tileinfo");
    // compact layer menu: energy and roads toggle
    await page.click('#quick [data-q="energy"]');
    await page.click('#quick [data-q="roads"]');
    await page.waitForTimeout(300);
    const q = await page.evaluate(() => ({ roads: window.swissCiv.st.overlays.roads, btn: [...document.querySelectorAll("#quick button")].map((b) => b.getAttribute("aria-pressed")) }));
    ok(!q.roads && q.btn[0] === "false" && q.btn[2] === "false" && q.btn[3] === "true", W, `compact menu toggles roads and energy (${JSON.stringify(q)})`);
    await page.click('#quick [data-q="roads"]');
    // deep link: lens, camera, selection (the 500 m tile too) come back from the link alone (the tile tapped above is
    // still pinned; a second tap on it would unpin it)
    if (await page.evaluate(() => window.swissCiv.st.pinned < 0)) await page.mouse.click(800, 520);
    await page.waitForTimeout(900);
    const link = await page.evaluate(() => window.swissCiv.viewHash());
    ok(/v=81\.\d+,-46\.\d+/.test(link) && /l=population/.test(link) && /s=\d+/.test(link) && /f=-?\d+,-?\d+/.test(link), W, `the view as a link (${link})`);
    await page.waitForTimeout(1300);
    ok(await page.evaluate(() => location.hash === window.swissCiv.viewHash()), W, "the address bar follows the view");
    const p2 = await ctx.newPage();
    await p2.goto(`${base}?lang=en${link}`, { waitUntil: "load" });
    await p2.waitForFunction(() => window.swissCiv, null, { timeout: 120000 });
    await p2.waitForTimeout(1500);
    const back = await p2.evaluate(() => { const s = window.swissCiv, t = s.map.controls.target; return { layer: s.st.layer, pinned: s.st.pinned, x: t.x, z: t.z, d: s.map.distance() }; });
    const orig = await page.evaluate(() => { const s = window.swissCiv, t = s.map.controls.target; return { pinned: s.st.pinned, x: t.x, z: t.z, d: s.map.distance() }; });
    ok(back.layer === "population" && back.pinned === orig.pinned && Math.hypot(back.x - orig.x, back.z - orig.z) < 0.5 && Math.abs(back.d / orig.d - 1) < 0.1, W, `opening the link restores the view (${JSON.stringify(back)})`);
    await p2.waitForFunction(() => !!document.querySelector("#panel-body .tile-card"), null, { timeout: 20000 }).catch(() => {});
    ok(await p2.evaluate(() => !!document.querySelector("#panel-body .tile-card")), W, "the link restores the pinned 500 m tile's card");
    await p2.close();
    // zoomed out, the pinned place keeps an outline (the 2 km one), and Reset updates the link
    await page.evaluate(() => document.querySelector("#reset-btn").click());
    await page.waitForTimeout(2500);
    const zo = await page.evaluate(() => ({ pin: window.swissCiv.map.surface.uPin.value.x, hash: location.hash }));
    const zd = Number((zo.hash.match(/v=-?[\d.]+,-?[\d.]+,([\d.]+)/) || [])[1]); // the default view: the whole country, far out
    ok(zo.pin < 99999 && zd >= 150, W, `zoomed out: the 2 km outline is back; the link follows Reset (${JSON.stringify(zo)})`);
    await ctx.close();
  }
  // the compact menu clear of the minimap on smaller desktops
  {
    const { ctx, page } = await open({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 }, "lang=en");
    const ov = await page.evaluate(() => { const a = document.querySelector("#quick").getBoundingClientRect(), b = document.querySelector("#minimap-wrap").getBoundingClientRect(); return !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top); });
    ok(!ov, W, "1280x800: the compact menu does not cover the minimap");
    await ctx.close();
  }
  {
    const P = "phone";
    const { ctx, page } = await open(PHONE, "lang=de");
    await at(page, 81, -46.8, 9, 0.8);
    await page.waitForFunction(() => window.swissCiv.fine.mix > 0.99 && window.swissCiv.fine.stats.tiles >= 1, null, { timeout: 20000 });
    await settle(page, 1500);
    await page.touchscreen.tap(195, 360);
    await page.waitForTimeout(900);
    const st = await page.evaluate(() => ({ card: document.querySelector("#panel-body .tile-card")?.textContent ?? "", quick: getComputedStyle(document.querySelector("#quick")).display }));
    ok(/500-m-Kachel/.test(st.card) && /Einwohner 2025/.test(st.card), P, `the tile card on the phone (${st.card.slice(0, 100)})`);
    await shot(page, "pass3-civ-mobile");
    await ctx.close();
  }
  // review repro (390x664, Safari with its toolbars): a tap on the map pins a tile and opens the sheet; the same tap's
  // click must not land on the sheet bar that slid up under the finger and close it again. A tap on the bar still closes.
  {
    const P = "phone 390x664";
    const { ctx, page } = await open({ ...PHONE, viewport: { width: 390, height: 664 } }, "lang=en");
    await at(page, 81, -46.8, 9, 0.8);
    await settle(page, 1500);
    const res = [];
    for (const [x, y] of [[195, 420], [120, 470], [280, 500]]) {
      if (await page.evaluate(() => document.querySelector("#panel").classList.contains("expanded"))) { await page.tap("#sheet-toggle"); await page.waitForTimeout(700); }
      await page.touchscreen.tap(x, y);
      await page.waitForTimeout(900);
      res.push(await page.evaluate(() => ({ pinned: window.swissCiv.st.pinned, open: document.querySelector("#panel").classList.contains("expanded") })));
    }
    ok(res.every((r) => r.pinned >= 0 && r.open), P, `a map tap opens the sheet and it stays open (${JSON.stringify(res)})`);
    await page.tap("#sheet-toggle");
    await page.waitForTimeout(700);
    ok(!(await page.evaluate(() => document.querySelector("#panel").classList.contains("expanded"))), P, "a tap on the sheet bar still closes it");
    await ctx.close();
  }
}

const STEPS = { lenses, cards, timeline, split, alti, civ, step0, step1, step2, step3, polish1, polish2, polish1b, polish4, polish5, polish7, polish8, polish9, camera, almanac };
for (const s of steps) {
  if (!STEPS[s]) { console.error("unknown step", s); continue; }
  await STEPS[s]();
}
console.log(fails.length ? `\n${fails.length} FAILED CHECK(S)` : "\nall step checks passed");
console.log(errors.length ? "PAGE ERRORS:\n" + errors.join("\n") : "0 page errors");
console.log(warnings.size ? `CONSOLE WARNINGS (${warnings.size}):\n` + [...warnings].join("\n") : "0 console warnings");
await browser.close();
await server.close();
process.exit(fails.length || errors.length || warnings.size ? 1 : 0);
