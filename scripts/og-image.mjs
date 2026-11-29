// Link preview image (Open Graph / X card): npm run build && node scripts/og-image.mjs
// Renders the app itself, from dist/ via `vite preview`: 1200x630, English, Clean view (no panels; the attribution line
// stays), the default camera for that screen, relief and labels loaded. Writes public/og-image.jpg (rebuild after).
import { preview } from "vite";
import { chromium } from "playwright";

const server = await preview({ preview: { port: 4198, strictPort: false, host: "127.0.0.1" }, logLevel: "error" });
const args = process.platform === "darwin"
  ? ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"]
  : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
const browser = await chromium.launch({ args });
const page = await (await browser.newContext({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1, locale: "en-US" })).newPage();
await page.goto(server.resolvedUrls.local[0] + "?lang=en");
await page.waitForFunction(() => window.swissCiv && window.swissCiv.map.terrain.stats.rendered > 0, null, { timeout: 60000 });
await page.evaluate(() => { window.swissCiv.setClean(true); });
await page.waitForTimeout(500);
await page.evaluate(() => window.swissCiv.homeView());
// wait until the relief for this view is loaded and built, plus the deferred layers (geography, 100 m land cover, snow)
for (let k = 0; k < 120; k++) {
  const busy = await page.evaluate(() => { const s = window.swissCiv, t = s.map.terrain; return t.inflight + t.queue.size + t.toBuild.length + (s.map.landcover ? 0 : 1) + (s.snowLoaded() ? 0 : 1); });
  if (!busy) break;
  await page.waitForTimeout(250);
}
await page.evaluate(() => window.swissCiv.geoReady);
await page.waitForTimeout(2500);
// the "show panels" button is UI for the viewer, not part of the picture
await page.evaluate(() => { const b = document.querySelector("#restore-btn"); if (b) b.style.visibility = "hidden"; });
await page.screenshot({ path: "public/og-image.jpg", type: "jpeg", quality: 86 });
await browser.close();
await server.close();
console.log("wrote public/og-image.jpg (1200x630)");
