// Cold first load of the production build: npm run build && node scripts/perf-cold.mjs <label> [runs]
// Serves dist/ with `vite preview`, opens it in headless Chromium (GPU through ANGLE/Metal on macOS, else SwiftShader)
// with an empty cache (new context, cache disabled over CDP), on desktop 1440x900 and phone 390x844 (iPhone 14 profile),
// unthrottled and on a fast-3G-like link (Lighthouse mobile profile: 1.6 Mbit/s down, 750 kbit/s up, 150 ms RTT).
// Measures:
//   first render  the first frame that draws relief tiles after the loading curtain lifts (performance mark
//                 "map:first-render", set by src/main.ts)
//   interactive   the first moment a mouse move over the map hovers a hex (st.hovered >= 0); probed every 50 ms
//   bytes / reqs  transferred bytes (encoded, as on the wire) and requests until interactive, and until the network
//                 has been idle for 3 s (the whole cold load)
// Results are stored under <label> in docs/perf-cold.json, and docs/perf-cold.md is rewritten from all labels.
// vite preview gzips text responses (JSON), like a production static host; the .bin files are gzip streams already.
import fs from "node:fs";
import { preview } from "vite";
import { chromium, devices } from "playwright";

const label = process.argv[2] ?? "run";
const runs = Number(process.argv[3] ?? 3);
const mdOnly = label === "--md"; // only rewrite docs/perf-cold.md from docs/perf-cold.json
const jf = "docs/perf-cold.json";
if (mdOnly) { writeMd(JSON.parse(fs.readFileSync(jf, "utf8")), runs); process.exit(0); }
const server = await preview({ preview: { port: 4190, strictPort: false, host: "127.0.0.1" }, logLevel: "error" });
const base = server.resolvedUrls.local[0];
const args = process.platform === "darwin"
  ? ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"]
  : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
const browser = await chromium.launch({ args });
const PROFILES = {
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  phone: { ...devices["iPhone 14"], viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 },
};
const NETS = {
  unthrottled: null,
  fast3g: { offline: false, latency: 150, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 },
};

async function once(profile, net) {
  const ctx = await browser.newContext({ ...PROFILES[profile], locale: "en-US" });
  const page = await ctx.newPage();
  const errors = [], warnings = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); if (m.type() === "warning") warnings.push(m.text()); });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  if (NETS[net]) await cdp.send("Network.emulateNetworkConditions", NETS[net]);
  const reqs = new Map(); // id -> {url, start, end, bytes}
  let lastActivity = Date.now();
  cdp.on("Network.requestWillBeSent", (e) => { if (!e.request.url.startsWith("data:")) { reqs.set(e.requestId, { url: e.request.url, start: Date.now(), end: 0, bytes: 0 }); lastActivity = Date.now(); } });
  cdp.on("Network.loadingFinished", (e) => { const r = reqs.get(e.requestId); if (r) { r.end = Date.now(); r.bytes = e.encodedDataLength; lastActivity = Date.now(); } });
  cdp.on("Network.loadingFailed", (e) => { const r = reqs.get(e.requestId); if (r) { r.end = Date.now(); lastActivity = Date.now(); } });
  const t0 = Date.now();
  await page.goto(base + "?lang=en", { waitUntil: "commit" });
  const box = PROFILES[profile].viewport;
  const limit = net === "fast3g" ? 240000 : 60000;
  let firstRender = null, tti = null, k = 0;
  while (Date.now() - t0 < limit && tti === null) {
    const r = await page.evaluate(() => {
      const m = performance.getEntriesByName("map:first-render")[0];
      const sc = window.swissCiv;
      return { fr: m ? m.startTime : null, hov: sc ? sc.st.hovered : -2, now: performance.now() };
    }).catch(() => ({ fr: null, hov: -2, now: 0 }));
    if (r.fr !== null && firstRender === null) firstRender = r.fr;
    if (firstRender !== null && r.hov >= 0) { tti = r.now; break; }
    if (firstRender !== null) await page.mouse.move(box.width * (0.45 + 0.02 * (k++ % 5)), box.height * 0.45).catch(() => {});
    await page.waitForTimeout(50);
  }
  const at = (ms) => { const lim = t0 + ms; let b = 0, n = 0; for (const r of reqs.values()) if (r.start <= lim) { n++; if (r.end && r.end <= lim) b += r.bytes; } return { bytes: b, requests: n }; };
  const untilTti = tti !== null ? at(tti) : null;
  // the whole cold load: until nothing is in flight and nothing new started for 3 s
  while (Date.now() - t0 < limit + 60000) {
    const busy = [...reqs.values()].some((r) => !r.end);
    if (!busy && Date.now() - lastActivity > 3000) break;
    await page.waitForTimeout(200);
  }
  let bytes = 0;
  for (const r of reqs.values()) bytes += r.bytes;
  const byType = {};
  for (const r of reqs.values()) {
    const p = new URL(r.url).pathname;
    const key = p.match(/\/(terrain\/\d)\//) ? "relief tiles" : p.match(/\/fine\//) ? "fine/*" : p.match(/\/buildings\//) ? "buildings/*" : p.match(/\/assets\//) ? "assets (js/css)" : p.replace(/^\//, "") || "index.html";
    byType[key] ??= { n: 0, bytes: 0 };
    byType[key].n++; byType[key].bytes += r.bytes;
  }
  await ctx.close();
  return { firstRender: firstRender && Math.round(firstRender), tti: tti && Math.round(tti), untilTti, total: { bytes, requests: reqs.size }, byType, errors, warnings };
}

const median = (a) => { const s = a.filter((x) => x !== null).sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
const result = {};
for (const profile of Object.keys(PROFILES)) {
  for (const net of Object.keys(NETS)) {
    const n = net === "fast3g" ? 1 : runs;
    const rs = [];
    for (let i = 0; i < n; i++) rs.push(await once(profile, net));
    const pick = rs.slice().sort((a, b) => (a.tti ?? 1e9) - (b.tti ?? 1e9))[Math.floor((rs.length - 1) / 2)];
    result[`${profile}/${net}`] = {
      runs: n, firstRender: median(rs.map((r) => r.firstRender)), tti: median(rs.map((r) => r.tti)),
      untilTti: pick.untilTti, total: pick.total, byType: pick.byType,
      errors: [...new Set(rs.flatMap((r) => r.errors))], warnings: [...new Set(rs.flatMap((r) => r.warnings))],
    };
    const x = result[`${profile}/${net}`];
    console.log(`${label} ${profile}/${net}: first render ${x.firstRender} ms, interactive ${x.tti} ms, until interactive ${(x.untilTti?.bytes / 1e6).toFixed(2)} MB / ${x.untilTti?.requests} req, whole load ${(x.total.bytes / 1e6).toFixed(2)} MB / ${x.total.requests} req, ${x.errors.length} errors, ${x.warnings.length} warnings`);
  }
}
await browser.close();
await server.close();

const all = fs.existsSync(jf) ? JSON.parse(fs.readFileSync(jf, "utf8")) : {};
all[label] = { measured: new Date().toISOString(), result };
fs.writeFileSync(jf, JSON.stringify(all, null, 1));
writeMd(all, runs);

function writeMd(all, runs) {
const mb = (b) => (b / 1e6).toFixed(2);
let md = `# Cold first load\n\nMeasured by \`scripts/perf-cold.mjs\`: production build (\`dist/\`) served by \`vite preview\` (it gzips JSON like a production\nhost; the .bin files are gzip streams already), headless Chromium with an empty cache. Desktop 1440×900; phone 390×844 (iPhone 14 profile). "fast 3G" = Lighthouse's mobile\nlink: 1.6 Mbit/s down, 750 kbit/s up, 150 ms RTT. Unthrottled values are the median of ${runs} runs; fast 3G is one run.\n\n`;
md += "- **First render**: the first frame that draws relief tiles after the loading curtain lifts (mark `map:first-render`).\n";
md += "- **Interactive**: the first moment a mouse move over the map hovers a hex.\n";
md += "- **Bytes / requests**: as transferred (encoded), until interactive and for the whole cold load (until the network is idle for 3 s).\n";
md += "  Unthrottled, the deferred files (100 m land cover, geography) already arrive before the hover probe answers, so the\n  bytes \"until interactive\" there include them; on fast 3G they do not.\n";
md += "- On fast 3G the first view (8.8 s after items 1-4) has no geography yet (lake surfaces, rivers, roads), and the search\n  does not know lake and pass names yet: they follow, about 0.9 MB more. Each fast-3G figure is a single run.\n\n";
md += "| Run | Viewport / network | First render | Interactive | Until interactive | Whole cold load |\n|---|---|---|---|---|---|\n";
for (const [lab, v] of Object.entries(all)) {
  for (const [k, x] of Object.entries(v.result)) {
    md += `| ${lab} | ${k} | ${x.firstRender ?? "–"} ms | ${x.tti ?? "–"} ms | ${x.untilTti ? `${mb(x.untilTti.bytes)} MB, ${x.untilTti.requests} req` : "–"} | ${mb(x.total.bytes)} MB, ${x.total.requests} req |\n`;
  }
}
for (const [lab, v] of Object.entries(all)) {
  const x = v.result["desktop/unthrottled"];
  if (!x) continue;
  md += `\n## ${lab}: what the desktop cold load transfers (${v.measured.slice(0, 16).replace("T", " ")} UTC)\n\n| File | Requests | MB |\n|---|---|---|\n`;
  for (const [f, y] of Object.entries(x.byType).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 18)) md += `| ${f} | ${y.n} | ${mb(y.bytes)} |\n`;
}
fs.writeFileSync("docs/perf-cold.md", md);
console.log("wrote docs/perf-cold.md");
}
