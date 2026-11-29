// HTML city labels projected from 3D, shown by zoom level with greedy collision avoidance.
// Polish 1: at low pitch, far labels fade out with distance (relative to the zoom), labels right at the horizon fade,
// and labels whose town is hidden behind the relief are not drawn (a short ray test against the loaded relief).
import type { Hexes, World, City } from "./data";
import { fmt, t } from "./i18n";
import { LOW_POWER, type HexMap } from "./map";

/** A labelled place that is not a city (polish 9: long tunnels), anchored on the relief above (x, z). */
export interface Feature { name: string; x: number; z: number; text: string; title: string; cls: string; visible: () => boolean;
  /** a line feature (a tunnel): the label sits at the point of the line nearest the orbit target, so it is on screen
   *  wherever the view follows the line */
  path?: [number, number][] }
interface L { el: HTMLDivElement; city: City | null; feat: Feature | null; group: string; w: number; h: number; prio: number; occ: boolean; occT: number; alpha: number; cur: number; key: number; onScreen: boolean }

const DEG = Math.PI / 180;
const smooth = (e0: number, e1: number, x: number) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

/** Point of a polyline (world x, z) nearest to (x, z). */
function nearestOnPath(path: [number, number][], x: number, z: number): [number, number] {
  let best: [number, number] = path[0], bd = Infinity;
  for (let k = 0; k + 1 < path.length; k++) {
    const [ax, az] = path[k], [bx, bz] = path[k + 1];
    const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz || 1e-9;
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2));
    const px = ax + dx * t, pz = az + dz * t, dd = (px - x) ** 2 + (pz - z) ** 2;
    if (dd < bd) { bd = dd; best = [px, pz]; }
  }
  return best;
}

export class Labels {
  private items: L[] = [];
  private visible = true;
  private lastT = 0;
  /** names that get priority (the stops of the running tour) */
  boost = new Set<string>();

  constructor(private root: HTMLElement, private map: HexMap, _h: Hexes, w: World, always: Set<string> = new Set()) {
    // towns of 1000+ residents, capitals, and the named stops of the tours (shown only while that tour runs)
    const cities = w.cities.filter((c) => c.pop >= 1000 || c.capital || always.has(c.name));
    for (const c of cities) {
      const el = document.createElement("div");
      el.className = "label" + (c.federal ? " federal" : c.capital ? " capital" : "") + (c.pop >= 100000 ? " big" : "");
      root.appendChild(el);
      const prio = c.federal ? 1e9 : c.capital ? 1e8 + c.pop : c.pop;
      this.items.push({ el, city: c, feat: null, group: "", w: 0, h: 0, prio, occ: false, occT: -1e9, alpha: -1, cur: 0, key: prio, onScreen: false });
    }
    this.items.sort((a, b) => b.prio - a.prio);
    this.relabel();
  }

  relabel() {
    for (const it of this.items) {
      const c = it.city, f = it.feat;
      if (f) { it.el.innerHTML = f.text; it.el.title = f.title; it.w = 0; continue; }
      if (!c) continue;
      it.el.innerHTML = `${c.federal ? "★ " : c.capital ? "◆ " : ""}${c.name}<small>${fmt(c.pop)}</small>`;
      it.el.title = `${c.name} · ${t("panel.pop")} ${fmt(c.pop)}${c.capital ? " · " + t("panel.capital") : ""}`;
      it.w = 0;
    }
  }

  /** Extra labels for a group of features (same distance, angle and occlusion culling as the cities); replaces the
   *  group's previous list. */
  setFeatures(group: string, list: (Feature & { prio: number })[]) {
    this.items = this.items.filter((it) => { if (it.group === group) it.el.remove(); return it.group !== group; });
    for (const f of list) {
      const el = document.createElement("div");
      el.className = `label ${f.cls}`;
      this.root.appendChild(el);
      this.items.push({ el, city: null, feat: f, group, w: 0, h: 0, prio: f.prio, occ: false, occT: -1e9, alpha: -1, cur: 0, key: f.prio, onScreen: false });
    }
    this.relabel();
  }

  private flashTimer = 0;
  /** A search result without a card (canton, lake, pass): a label at the place for a few seconds. */
  flash(text: string, x: number, z: number, ms = 7000) {
    clearTimeout(this.flashTimer);
    this.setFeatures("flash", [{ name: text, x, z, cls: "found", prio: 9e9, text: text.replace(/</g, "&lt;"), title: text, visible: () => true }]);
    this.flashTimer = window.setTimeout(() => this.setFeatures("flash", []), ms);
  }

  setVisible(v: boolean) {
    this.visible = v;
    this.root.style.display = v ? "" : "none";
    this.map.setVisible("cityMarks", v);
  }

  update() {
    if (!this.visible) return;
    const d = this.map.distance();
    const minPopAt = (x: number) => (x > 420 ? 90000 : x > 300 ? 35000 : x > 200 ? 15000 : x > 120 ? 7000 : x > 70 ? 4000 : 1500);
    // a label already shown keeps the lower threshold of a slightly closer view (no flicker at the steps)
    const minPop = minPopAt(d), minPopShown = minPopAt(d / 1.12);
    // UI panels count as already-placed boxes, so labels never hide behind them
    const placed: [number, number, number, number][] = ["#hud", "#controls", "#panel", "#legend", "#minimap-wrap", "#layers-btn", "#clean-btn", "#restore-btn", "#tourbar", "#time-chip", "#tl-legend", "#split-handle"].map((sel) => {
      const r = document.querySelector(sel)?.getBoundingClientRect();
      return r && r.width ? [r.left, r.top, r.right, r.bottom] as [number, number, number, number] : [-9, -9, -9, -9] as [number, number, number, number];
    });
    const W = this.root.clientWidth, H = this.root.clientHeight;
    const g = this.map.geo;
    const cam = this.map.camera.position;
    const now = performance.now();
    // distance fade: what is near the orbit target stays, the far background goes. Seen from above it scales with the
    // zoom; for oblique views it is an absolute distance (a tilted country view must not label the skyline)
    const tg = this.map.controls.target;
    const topDown = smooth(25 * DEG, 55 * DEG, Math.asin(Math.min(1, Math.max(-1, (cam.y - tg.y) / Math.max(d, 1e-6)))));
    const near = Math.max(25, 45 + (d * 2.2 - 45) * topDown), far = Math.max(40, 70 + (d * 3.4 - 70) * topDown);
    let shown = 0;
    // labels fade in and out (about 0.18 s) instead of popping; a shown label keeps its place against a slightly bigger
    // newcomer (no flicker), tour stops and capitals go first
    const k = Math.min(1, (now - this.lastT) / 180);
    this.lastT = now;
    // pass 1: every wanted label that is on screen, with its fade from distance and grazing angle
    const cand: { it: L; alpha: number; p: [number, number]; ax: number; ay: number; az: number; dc: number; low: boolean }[] = [];
    for (const it of this.items) {
      const c = it.city, f = it.feat;
      let fx = f?.x ?? 0, fz = f?.z ?? 0;
      if (f?.path && f.path.length > 1) [fx, fz] = nearestOnPath(f.path, this.map.controls.target.x, this.map.controls.target.z);
      const want = c ? (c.capital || c.pop >= (it.cur > 0.5 ? minPopShown : minPop) || this.boost.has(c.name)) && (!this.map.fog || this.map.revealed[c.hex] === 1)
        : !!f && f.visible() && (d < 160 || f.cls === "found") && (!this.map.fog || this.map.revealed[this.map.geo.locate(fx, fz)] === 1);
      // not wanted any more (zoomed out past a density step, layer off): fade out, do not pop
      if (!want && it.cur <= 0.02) { it.onScreen = false; continue; }
      const ground = c ? g.top[c.hex] : (this.map.groundY(fx, fz) ?? 0);
      const ax = c ? g.x[c.hex] : fx, ay = ground + 0.6, az = c ? g.z[c.hex] : fz;
      const hd = Math.hypot(ax - cam.x, az - cam.z);
      const dc = Math.hypot(hd, ay - cam.y);
      let alpha = want ? 1 - smooth(near, far, dc) : 0;
      // seen at a grazing angle (close to the horizon) and well beyond the orbit target: labels pile up there, fade
      // them (the angle is measured to the town's ground, so towns right in front of a low camera keep their labels)
      const graze = smooth(1.2 * DEG, 3.5 * DEG, Math.atan2(cam.y - ground, hd));
      alpha *= 1 - (1 - graze) * smooth(d * 1.5, Math.max(d * 1.6, near), dc);
      if (alpha <= 0.04 && it.cur <= 0.02) { it.onScreen = false; continue; }
      const p = this.map.project(ax, ay, az);
      if (!p || !(p[0] > -50 && p[0] < W + 50 && p[1] > -20 && p[1] < H + 20)) { it.onScreen = false; it.cur = 0; continue; }
      if (!it.onScreen) { it.onScreen = true; it.occT = -1e9; } // just came on screen: must be tested before it shows
      cand.push({ it, alpha, p, ax, ay, az, dc, low: Math.atan2(cam.y - ay, hd) < 60 * DEG });
    }
    // pass 2: occlusion by the relief, for on-screen candidates only, the longest-untested first (fair across labels)
    const budget = LOW_POWER ? 16 : 40;
    const stale = cand.filter((x) => x.low && x.alpha > 0.04 && now - x.it.occT > 250).sort((a, b) => a.it.occT - b.it.occT);
    for (const x of stale.slice(0, budget)) { x.it.occ = this.occluded(x.ax, x.ay, x.az, x.dc); x.it.occT = now; }
    // pass 3: placement in priority order, collision boxes, fades
    for (const x of cand) {
      const it = x.it;
      it.key = it.prio * (it.city && this.boost.has(it.city.name) ? 1e3 : 1) * (it.cur > 0.5 ? 1.6 : 1);
    }
    cand.sort((a, b) => b.it.key - a.it.key);
    const seen = new Set<L>();
    for (const x of cand) {
      const it = x.it;
      seen.add(it);
      let alpha = x.alpha;
      if (x.low && (it.occ || it.occT < 0)) alpha = 0; // hidden behind the relief, or not tested yet
      if (!x.low) it.occ = false;
      let target = 0;
      if (!it.w) { it.el.style.display = "block"; it.w = it.el.offsetWidth; it.h = it.el.offsetHeight; it.alpha = -1; }
      // keep the box inside the screen (long names near an edge are not cut off)
      const x0 = Math.min(Math.max(x.p[0] - it.w / 2, 2), Math.max(2, W - it.w - 2)), y0 = Math.max(2, x.p[1] - it.h - 4);
      if (alpha > 0.04 && shown < 90) {
        const box: [number, number, number, number] = [x0, y0, x0 + it.w, y0 + it.h];
        if (!placed.some((b) => !(box[2] < b[0] || box[0] > b[2] || box[3] < b[1] || box[1] > b[3]))) {
          placed.push(box);
          target = alpha;
          shown++;
        }
      }
      it.el.style.transform = `translate(${x0.toFixed(1)}px, ${y0.toFixed(1)}px)`;
      it.cur += (target - it.cur) * k;
      if (Math.abs(it.cur - target) < 0.02) it.cur = target;
      this.show(it);
    }
    for (const it of this.items) if (!seen.has(it) && it.alpha !== 0) { it.cur = 0; this.show(it); }
  }

  private show(it: L) {
    const a = Math.round(it.cur * 20) / 20;
    if (a !== it.alpha) {
      it.el.style.opacity = a >= 1 ? "" : String(a);
      it.el.style.display = a > 0 ? "block" : "none";
      it.alpha = a;
    }
  }

  /** Is the relief between the camera and this point? (a sample every ~1 km of the line of sight, up to 90; loaded relief) */
  private occluded(x: number, y: number, z: number, dist: number): boolean {
    const c = this.map.camera.position;
    const n = Math.min(90, Math.max(16, Math.round(dist / 1.0)));
    for (let k = 1; k < n; k++) {
      const f = k / n;
      if (f > 0.97) break;
      const px = c.x + (x - c.x) * f, pz = c.z + (z - c.z) * f, py = c.y + (y - c.y) * f;
      const gy = this.map.groundY(px, pz);
      if (gy !== null && gy > py + 0.02) return true;
    }
    return false;
  }
}
