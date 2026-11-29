// Pass 3 step 6: the fine (~500 m) hex grid shown when zoomed in. public/fine/ (pipeline/build_hexes.py --fine) holds
// the same per-hex aggregates as the 2 km grid, re-computed from the 100 m sources, as typed columns in 20 km tiles. The
// tiles around the view load when the camera is close; their hexes get the current lens's colours through the same
// lens functions (layers.ts), so scales, brushes and legends stay the ones of the 2 km grid.
import * as THREE from "three";
import type { Hexes, HexCols } from "./data";
import type { HexMap } from "./map";
import type { Layer, LayerId } from "./layers";
import { fetchBin } from "./terrain";

interface FineCol { name: string; type: string; scale: number; null: number | null }
interface FineIndex { hexSize: number; origin: [number, number]; count: number; tileKm: number; tileOrigin: [number, number]; qr: [number, number, number, number]; cols: FineCol[]; tiles: Record<string, number> }

/** Lenses whose values exist on the fine grid (the others: energy plants, wonders, growth, the time slider's years,
 *  stay on the 2 km grid; nothing is made up for them) */
export const FINE_LENSES: LayerId[] = ["population", "growth", "forest", "farmland", "vines", "terrain", "canton", "language"];
// not on the 500 m grid: climate (MeteoSwiss normals are a 1 km grid: finer tiles would only interpolate), jobs (STATENT is
// per Gemeinde, spread by residents: at 500 m that model would paint workplaces as "no jobs"), energy, wonders, the time
// slider's years

const NEAR_KM = 26, FAR_KM = 40; // fine fully on below NEAR_KM camera distance, off above FAR_KM

export class FineGrid {
  index: FineIndex | null = null;
  /** loaded fine hexes, in the same shape as the 2 km grid (columns by name; values or null) */
  readonly hexes: Hexes;
  private key = new Map<number, number>(); // (q,r) key -> index
  private tiles = new Map<string, "loading" | "ready" | "failed">();
  private inflight = 0;
  private ixLoad: Promise<void> | null = null;
  readonly tex: THREE.DataTexture;
  private data: Uint8Array;
  private W = 1; private H = 1; private q0 = 0; private r0 = 0;
  /** 0..1, how much the fine grid replaces the 2 km grid (camera distance; 0 when the lens has no fine data) */
  mix = 0;
  supported = false;
  /** called when tiles arrive (the caller recolours them) */
  onTiles: ((from: number) => void)[] = [];
  stats = { tiles: 0, hexes: 0, failed: 0, bytes: 0 };
  /** the colours are stale (the lens changed while the grid was faded out): repaint before it shows again */
  dirty = false;

  constructor(private map: HexMap) {
    this.hexes = { hexSize: 500, origin: [2600000, 1200000], count: 0, cols: {} as unknown as HexCols };
    this.data = new Uint8Array(4);
    this.tex = new THREE.DataTexture(this.data, 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    map.onFrame.push(() => this.update());
  }

  private async loadIndex() {
    const r = await fetch("fine/index.json");
    if (!r.ok) throw new Error(`fine/index.json: HTTP ${r.status}`);
    const ix = (await r.json()) as FineIndex;
    this.index = ix;
    this.hexes.hexSize = ix.hexSize;
    this.hexes.origin = ix.origin;
    for (const c of ix.cols) (this.hexes.cols as unknown as Record<string, (number | null)[]>)[c.name] = [];
    [this.q0, , this.r0] = [ix.qr[0], ix.qr[1], ix.qr[2]];
    this.W = ix.qr[1] - ix.qr[0] + 1; this.H = ix.qr[3] - ix.qr[2] + 1;
    this.data = new Uint8Array(this.W * this.H * 4);
    this.tex.image = { data: this.data, width: this.W, height: this.H };
    this.tex.needsUpdate = true;
    const u = this.map.surface;
    u.uFineCol.value = this.tex;
    u.uFineInfo.value.set(this.q0, this.r0, this.W, this.H);
    const d = ix.hexSize, R = d / Math.sqrt(3);
    u.uFineGeo.value.set(d, R, (ix.origin[0] - 2600000) / 1000, -(ix.origin[1] - 1200000) / 1000);
  }

  private update() {
    const d = this.map.distance();
    const want = this.supported && d < FAR_KM;
    // fade in only where there is something to show (an index and at least one tile; offline the 2 km grid stays)
    const target = want && this.stats.tiles > 0 ? Math.min(1, Math.max(0, (FAR_KM - d) / (FAR_KM - NEAR_KM))) : 0;
    this.mix += (target - this.mix) * 0.15; // a soft fade, not a pop
    if (Math.abs(this.mix - target) < 0.005) this.mix = target;
    this.map.surface.uFineCtl.value.x = this.mix;
    if (!want) return;
    if (!this.index) { this.ixLoad ??= this.loadIndex().catch((e) => { console.warn("fine", e); this.ixLoad = null; }); return; }
    // memory: when far too many tiles are held, start again with those around the view
    if (this.hexes.count > 90000 && this.inflight === 0) this.reset();
    // tiles within reach of the view: around the orbit target, more when farther out
    const ix = this.index, tg = this.map.controls.target, tk = ix.tileKm;
    const E = 2600000 + tg.x * 1000, N = 1200000 - tg.z * 1000, reach = Math.min(30, Math.max(8, d * 0.9)) * 1000;
    const tx0 = Math.floor((E - reach - ix.tileOrigin[0]) / (tk * 1000)), tx1 = Math.floor((E + reach - ix.tileOrigin[0]) / (tk * 1000));
    const ty0 = Math.floor((N - reach - ix.tileOrigin[1]) / (tk * 1000)), ty1 = Math.floor((N + reach - ix.tileOrigin[1]) / (tk * 1000));
    const near: [string, number][] = [];
    for (let tx = tx0; tx <= tx1; tx++) for (let ty = ty0; ty <= ty1; ty++) {
      const k = `${tx}_${ty}`;
      if (!ix.tiles[k] || this.tiles.has(k)) continue;
      const cx = ix.tileOrigin[0] + (tx + 0.5) * tk * 1000, cy = ix.tileOrigin[1] + (ty + 0.5) * tk * 1000;
      near.push([k, Math.hypot(cx - E, cy - N)]);
    }
    near.sort((a, b) => a[1] - b[1]);
    for (const [k] of near) { if (this.inflight >= 3) break; this.loadTile(k); }
  }

  private async loadTile(k: string) {
    this.tiles.set(k, "loading");
    this.inflight++;
    try {
      const buf = await fetchBin(`fine/${k}.bin`);
      this.stats.bytes += buf.length;
      const n = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, true);
      let o = 4;
      const cols = this.hexes.cols as unknown as Record<string, (number | null)[]>;
      const from = this.hexes.count;
      for (const c of this.index!.cols) {
        const T = c.type === "int16" ? Int16Array : c.type === "uint16" ? Uint16Array : c.type === "uint32" ? Uint32Array : Uint8Array;
        const bytes = n * T.BYTES_PER_ELEMENT;
        const a = new T(buf.slice(o, o + bytes).buffer);
        o += bytes;
        const out = cols[c.name];
        for (let i = 0; i < n; i++) out.push(c.null !== null && a[i] === c.null ? null : a[i] / c.scale);
      }
      for (let i = from; i < from + n; i++) this.key.set(this.k(cols.q[i]!, cols.r[i]!), i);
      this.hexes.count += n;
      this.tiles.set(k, "ready");
      this.stats.tiles++; this.stats.hexes = this.hexes.count;
      for (const f of this.onTiles) f(from);
    } catch (e) {
      console.warn("fine tile", k, e);
      this.tiles.set(k, "failed");
      this.stats.failed++;
    } finally {
      this.inflight--;
    }
  }

  private k(q: number, r: number) { return (q + 10000) * 20000 + (r + 10000); }

  /** Drop every loaded tile (they reload around the view). */
  private reset() {
    const cols = this.hexes.cols as unknown as Record<string, (number | null)[]>;
    for (const name of Object.keys(cols)) cols[name] = [];
    this.hexes.count = 0; this.key.clear(); this.tiles.clear(); this.data.fill(0); this.tex.needsUpdate = true;
    this.stats.tiles = 0; this.stats.hexes = 0;
    for (const f of this.onReset) f();
  }
  onReset: (() => void)[] = [];

  /** fine hex index of axial (q, r), or -1 */
  indexOf(q: number, r: number): number { return this.key.get(this.k(q, r)) ?? -1; }

  /** Colour the fine hexes from index `from` on with `layer` (a lens built on this.hexes). */
  paint(layer: Layer, from = 0) {
    if (!this.index) return;
    const c = new THREE.Color(), rgb = { r: 0, g: 0, b: 0 };
    const cols = this.hexes.cols;
    for (let i = from; i < this.hexes.count; i++) {
      layer.color(i, c);
      c.getRGB(rgb, THREE.SRGBColorSpace);
      const t = ((cols.r[i] - this.r0) * this.W + (cols.q[i] - this.q0)) * 4;
      this.data[t] = Math.round(Math.min(1, Math.max(0, rgb.r)) * 255);
      this.data[t + 1] = Math.round(Math.min(1, Math.max(0, rgb.g)) * 255);
      this.data[t + 2] = Math.round(Math.min(1, Math.max(0, rgb.b)) * 255);
      this.data[t + 3] = 128 + (cols.terrain[i] ?? 0); // the hex exists; its terrain class (tile look)
    }
    this.tex.needsUpdate = true;
  }

  /** Fine hex index at world x/z (km), or -1 (not loaded). */
  locate(x: number, z: number): number {
    if (!this.index) return -1;
    const d = this.index.hexSize, R = d / Math.sqrt(3);
    const px = (2600000 + x * 1000) - this.index.origin[0], py = (1200000 - z * 1000) - this.index.origin[1];
    const rf = py / (1.5 * R), qf = px / d - rf / 2, sf = -qf - rf;
    let q = Math.round(qf), r = Math.round(rf);
    const s = Math.round(sf), dq = Math.abs(q - qf), dr = Math.abs(r - rf), ds = Math.abs(s - sf);
    if (dq > dr && dq > ds) q = -r - s; else if (dr > ds) r = -q - s;
    return this.key.get(this.k(q, r)) ?? -1;
  }

  /** World x/z (km) of fine hex i's centre. */
  centre(i: number): [number, number] {
    const ix = this.index!, d = ix.hexSize, R = d / Math.sqrt(3), c = this.hexes.cols;
    const x = ix.origin[0] + d * (c.q[i] + c.r[i] / 2), y = ix.origin[1] + 1.5 * R * c.r[i];
    return [(x - 2600000) / 1000, -(y - 1200000) / 1000];
  }
}
