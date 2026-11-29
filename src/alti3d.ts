// Step 5: swissALTI3D 2 m relief, streamed only when the camera is close to the high Alps.
// Tiles (1 km, Cloud Optimized GeoTIFF, float32) are read straight from data.geo.admin.ch with HTTP range requests
// (geotiff.js, loaded on demand). public/terrain/alti3d.json lists the newest release of every 1 km tile of the region
// (Switzerland: swissALTIRegio max >= 2000 m, or >= 600 m of relief within the tile). Elsewhere, and when zoomed out,
// the 50-800 m tile pyramid stays as it is.
// Desktop: the tile under the view centre at the full 2 m (image 0), the 8 around it at 4 m from the file's 4 m overview
// (image 1). Phones: 3 x 3 tiles at 12 m from the 4 m overview (about 120k triangles). The coarse relief is hidden
// (shader discard, also in the shadow pass) under every loaded detail tile.
import * as THREE from "three";
import { LOW_POWER, type HexMap } from "./map";

interface Manifest { url: string; years: Record<string, number[]> }
interface DTile { key: number; e: number; n: number; step: number; state: "loading" | "ready" | "failed"; mesh?: THREE.Mesh; used: number; failedAt?: number }

const ON_KM = LOW_POWER ? 9 : 15; // camera distance below which detail tiles stream in
const OFF_KM = LOW_POWER ? 11 : 17; // ... and above which they are hidden again (hysteresis: no flicker at the threshold)
export const MAX_DETAIL = 9; // tiles drawn at once (3 x 3), = shader rect slots
const LAKE_TOL = 20; // m: like the 50 m relief (terrain.ts), samples higher above a lake level are shore land ("dry")

type GeoTiffMod = typeof import("geotiff");

export class Alti3d {
  readonly group = new THREE.Group();
  private manifest: Map<number, string> | null = null; // e*10000+n -> url
  private manifestFailedAt = -1e9;
  private tiles = new Map<string, DTile>(); // `${key}@${step}`
  private mod: Promise<GeoTiffMod> | null = null;
  private pool: InstanceType<GeoTiffMod["Pool"]> | null = null;
  private frame = 0;
  private inflight = 0;
  private on = false;
  enabled = true;
  stats = { loaded: 0, bytes: 0, triangles: 0, active: 0, failed: 0 };
  /** rects (x0, z0, x1, z1 in world km) of the detail tiles currently drawn; the base relief discards fragments inside */
  readonly rects: THREE.Vector4[] = Array.from({ length: MAX_DETAIL }, () => new THREE.Vector4(1e6, 1e6, -1e6, -1e6));

  constructor(private map: HexMap, private material: THREE.Material) {
    this.group.name = "alti3d";
    map.onFrame.push(() => this.update());
  }

  /** The coarse relief's shadow-pass material: hidden under the loaded 2 m tiles there too (else it shades them). */
  coarseDepthMaterial(): THREE.Material {
    const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    m.onBeforeCompile = (sh) => {
      sh.uniforms.uDetail = { value: this.rects };
      sh.vertexShader = "varying vec2 vXZ;\n" + sh.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n  vXZ = (modelMatrix * vec4(transformed, 1.0)).xz;");
      sh.fragmentShader = "uniform vec4 uDetail[9];\nvarying vec2 vXZ;\n" + sh.fragmentShader.replace("void main() {", "void main() {\n  for (int k = 0; k < 9; k++) { vec4 r = uDetail[k]; if (vXZ.x > r.x && vXZ.x < r.z && vXZ.y > r.y && vXZ.y < r.w) discard; }");
    };
    m.customProgramCacheKey = () => "relief-depth-detail";
    return m;
  }

  private async loadManifest() {
    const r = await fetch("terrain/alti3d.json");
    if (!r.ok) throw new Error(`alti3d.json: HTTP ${r.status}`);
    const m = (await r.json()) as Manifest;
    const map = new Map<number, string>();
    for (const [y, keys] of Object.entries(m.years)) {
      for (const k of keys) {
        const e = Math.floor(k / 10000), n = k % 10000;
        map.set(k, m.url.replace(/\{y\}/g, y).replace(/\{e\}/g, String(e)).replace(/\{n\}/g, String(n)));
      }
    }
    this.manifest = map;
  }

  private update() {
    this.frame++;
    const d = this.map.distance(), now = performance.now();
    this.on = this.enabled && (this.on ? d < OFF_KM : d < ON_KM);
    if (this.on && !this.manifest && now - this.manifestFailedAt > 30000 && this.frame % 30 === 1) {
      this.manifestFailedAt = now; // retried after 30 s if it fails (a network blip must not end the 2 m relief)
      this.loadManifest().then(() => { this.manifestFailedAt = -1e9; }).catch((e) => console.warn(e));
    }
    const tg = this.map.controls.target;
    const E = 2600000 + tg.x * 1000, N = 1200000 - tg.z * 1000;
    const ce = Math.floor(E / 1000), cn = Math.floor(N / 1000);
    // the wanted tiles and their step, the centre tile first
    const want: { k: number; step: number }[] = [];
    if (this.on && this.manifest) {
      for (let dn = -1; dn <= 1; dn++) for (let de = -1; de <= 1; de++) {
        const k = (ce + de) * 10000 + (cn + dn);
        if (this.manifest.has(k)) want.push({ k, step: LOW_POWER ? 12 : de === 0 && dn === 0 ? 2 : 4 });
      }
      want.sort((a, b) => a.step - b.step);
    }
    // no new downloads while a tour or a fly-to drives the camera (the target moves faster than tiles arrive)
    const moving = this.map.animating;
    if (!moving) {
      for (const w of want) {
        if (this.inflight >= 3) break;
        const t = this.tiles.get(`${w.k}@${w.step}`);
        if (!t || (t.state === "failed" && now - (t.failedAt ?? 0) > 20000)) this.load(w.k, w.step);
      }
    }
    // show each wanted tile at its step, or (until that arrives) a ready tile of the same square at another step
    const shown = new Set<DTile>();
    for (const w of want) {
      const exact = this.tiles.get(`${w.k}@${w.step}`);
      const t = exact?.state === "ready" ? exact : [...this.tiles.values()].find((x) => x.key === w.k && x.state === "ready");
      if (t) shown.add(t);
    }
    let slot = 0, tris = 0;
    for (const t of this.tiles.values()) {
      const show = shown.has(t) && !!t.mesh;
      if (t.mesh) t.mesh.visible = show;
      if (show) {
        t.used = this.frame;
        const x0 = (t.e * 1000 - 2600000) / 1000, z1 = -(t.n * 1000 - 1200000) / 1000;
        if (slot < MAX_DETAIL) this.rects[slot++].set(x0, z1 - 1, x0 + 1, z1);
        tris += t.mesh!.geometry.index!.count / 3;
      }
    }
    for (; slot < MAX_DETAIL; slot++) this.rects[slot].set(1e6, 1e6, -1e6, -1e6);
    this.stats.active = shown.size;
    this.stats.triangles = tris;
    // evict tiles not shown for a while (keep at most 2 x the ring)
    if (this.frame % 60 === 0 && this.tiles.size > MAX_DETAIL * 2) {
      const old = [...this.tiles.entries()].filter(([, t]) => t.state !== "loading" && !shown.has(t)).sort((a, b) => a[1].used - b[1].used);
      for (const [id, t] of old.slice(0, this.tiles.size - MAX_DETAIL * 2)) { this.drop(t); this.tiles.delete(id); }
    }
  }

  private drop(t: DTile) {
    if (t.mesh) { this.group.remove(t.mesh); t.mesh.geometry.dispose(); t.mesh = undefined; }
  }

  private async load(key: number, step: number) {
    const e = Math.floor(key / 10000), n = key % 10000, id = `${key}@${step}`;
    const old = this.tiles.get(id);
    if (old) this.drop(old);
    const t: DTile = { key, e, n, step, state: "loading", used: this.frame };
    this.tiles.set(id, t);
    this.inflight++;
    try {
      this.mod ??= import("geotiff");
      const gt = await this.mod;
      this.pool ??= new gt.Pool();
      const tiff = await gt.fromUrl(this.manifest!.get(key)!);
      // image 0 = 2 m (500 x 500); image 1 = 4 m overview (the 4 m ring and the phones: a quarter of the bytes)
      const img = await tiff.getImage(step >= 4 ? Math.min(1, (await tiff.getImageCount()) - 1) : 0);
      const w = img.getWidth(), h = img.getHeight();
      const ras = (await img.readRasters({ interleave: true, pool: this.pool })) as unknown as Float32Array;
      this.stats.bytes += w * h * 4;
      t.mesh = this.build(e, n, ras, w, h, step);
      t.state = "ready";
      this.stats.loaded++;
      this.group.add(t.mesh);
    } catch (err) {
      console.warn("alti3d", key, err);
      t.state = "failed";
      t.failedAt = performance.now();
      this.stats.failed++;
    } finally {
      this.inflight--;
    }
  }

  /** Grid mesh of one 1 km tile at `step` metres (samples taken from the source raster, no smoothing). The outer rows
   *  and columns sit exactly on the tile border, so neighbouring tiles share their edges and the hidden coarse relief
   *  leaves no slit. A skirt along the border closes the step to the 50 m relief around it, up or down. */
  private build(e: number, n: number, ras: Float32Array, w: number, h: number, step: number): THREE.Mesh {
    const px = 1000 / w; // source pixel size (m)
    const terrain = this.map.terrain;
    const xw = (e * 1000 - 2600000) / 1000, zn = -((n + 1) * 1000 - 1200000) / 1000; // north-west corner (row 0 = north)
    // a sample without data (none were found in the region's files) takes the 50 m relief's height
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      const k = r * w + c, v = ras[k];
      if (v > -1000 && Number.isFinite(v)) continue;
      ras[k] = terrain.heightAt(xw + ((c + 0.5) * px) / 1000, zn + ((r + 0.5) * px) / 1000) ?? 0;
    }
    const stride = Math.max(1, Math.round(step / px));
    const cols = Math.floor((w - 1) / stride) + 1, rows = Math.floor((h - 1) / stride) + 1;
    const N = cols * rows;
    const nSkirt = 2 * (cols + rows);
    const pos = new Float32Array((N + nSkirt) * 3);
    const nrm = new Float32Array(pos.length);
    const dry = new Uint8Array(N + nSkirt);
    const Hs = new Float32Array(N); // heights of the mesh grid (m)
    const X = (c: number) => (c === 0 ? xw : c === cols - 1 ? xw + 1 : xw + ((c * stride + 0.5) * px) / 1000);
    const Z = (r: number) => (r === 0 ? zn : r === rows - 1 ? zn + 1 : zn + ((r * stride + 0.5) * px) / 1000);
    let hmin = Infinity;
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const z = ras[Math.min(h - 1, r * stride) * w + Math.min(w - 1, c * stride)];
      const k = r * cols + c;
      Hs[k] = z;
      hmin = Math.min(hmin, z);
      pos[3 * k] = X(c); pos[3 * k + 1] = z / 1000; pos[3 * k + 2] = Z(r);
      // lakes: like the 50 m relief, a sample more than LAKE_TOL above its lake's level is shore land, drawn as land
      const lv = terrain.lakeLevelAt(X(c), Z(r));
      if (lv !== null && z - lv > LAKE_TOL) dry[k] = 255;
    }
    // normals from the mesh grid itself (central differences at the mesh spacing): no aliasing on the coarser grids
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const k = r * cols + c;
      const cl = Math.max(0, c - 1), cr = Math.min(cols - 1, c + 1), ru = Math.max(0, r - 1), rd = Math.min(rows - 1, r + 1);
      const dzx = (Hs[r * cols + cr] - Hs[r * cols + cl]) / ((X(cr) - X(cl)) * 1000);
      const dzz = (Hs[rd * cols + c] - Hs[ru * cols + c]) / ((Z(rd) - Z(ru)) * 1000);
      const L = Math.hypot(dzx, 1, dzz);
      nrm[3 * k] = -dzx / L; nrm[3 * k + 1] = 1 / L; nrm[3 * k + 2] = -dzz / L;
    }
    const idx: number[] = [];
    for (let r = 0; r < rows - 1; r++) for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c, b = a + 1, cc = a + cols, d = cc + 1;
      idx.push(a, cc, b, b, cc, d);
    }
    // skirts: from the edge up to the 50 m surface beside it where that is higher (it is hidden inside the rect, so the
    // step would show as a slit), else 40 m down
    let k = N;
    const edges = [[...Array(cols).keys()].map((c) => c), [...Array(cols).keys()].map((c) => (rows - 1) * cols + c),
      [...Array(rows).keys()].map((r) => r * cols), [...Array(rows).keys()].map((r) => r * cols + cols - 1)];
    for (const ed of edges) {
      const base = k;
      for (const src of ed) {
        const x = pos[3 * src], z = pos[3 * src + 2], hd = pos[3 * src + 1];
        const hb = terrain.heightAt(x, z);
        const y = hb !== null && hb / 1000 > hd ? hb / 1000 + 0.002 : Math.min(hd - 0.04, hb !== null ? hb / 1000 - 0.005 : hd - 0.04);
        pos[3 * k] = x; pos[3 * k + 1] = y; pos[3 * k + 2] = z;
        nrm[3 * k] = nrm[3 * src]; nrm[3 * k + 1] = nrm[3 * src + 1]; nrm[3 * k + 2] = nrm[3 * src + 2];
        dry[k] = dry[src];
        k++;
      }
      for (let i = 0; i < ed.length - 1; i++) {
        const a = ed[i], b = ed[i + 1], sa = base + i, sb = base + i + 1;
        idx.push(a, sa, b, b, sa, sb, a, b, sa, b, sb, sa);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos.subarray(0, k * 3), 3));
    g.setAttribute("normal", new THREE.BufferAttribute(nrm.subarray(0, k * 3), 3));
    g.setAttribute("aDetail", new THREE.BufferAttribute(new Uint8Array(k).fill(255), 1, true)); // normalized: 255 = 1.0; the coarse relief yields to it
    g.setAttribute("aDry", new THREE.BufferAttribute(dry.subarray(0, k), 1, true));
    g.setIndex(k > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, this.material);
    m.castShadow = !LOW_POWER;
    m.receiveShadow = !LOW_POWER;
    m.userData = { e, n, step: stride * px, hmin };
    return m;
  }
}
