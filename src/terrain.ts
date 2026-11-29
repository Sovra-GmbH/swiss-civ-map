// Relief: a quadtree of height tiles (pipeline/build_terrain.py) loaded on demand and drawn as meshes.
// World units: x = east (km from E 2600000), z = south (km from N 1200000), y = true height in km. The relief
// group that holds the tiles is scaled by the vertical exaggeration, so nothing here depends on it except LOD.
import * as THREE from "three";

/** A land-cover raster's grid: north-west corner (LV95 m), cell (m), size. */
export interface LCGrid { e0: number; n1: number; cell: number; w: number; h: number }

export interface TerrainIndex {
  e0: number; n0: number; s0: number; cells: number; levels: number; quant: number; apron: number; bytes: number;
  /** level -> [tx, ty, maxErrorM, minH, maxH, hasChildren] */
  tiles: Record<string, [number, number, number, number, number, number][]>;
  landcover: LCGrid & { coarse?: { f: number; cell: number; w: number; h: number; landcover: string; lakesd: string } };
  border: { e0: number; n1: number; cell: number; w: number; h: number; unit_km: number };
}

const BASE = "terrain/";

/** fetch + gunzip (the files are gzip streams; if a server already decoded them, use the bytes as they are). */
export async function fetchBin(url: string): Promise<Uint8Array> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) return buf;
  const ds = new DecompressionStream("gzip");
  return new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(ds)).arrayBuffer());
}

export class Tile {
  state: "idle" | "loading" | "ready" | "failed" = "idle";
  heights: Float32Array | null = null; // (cells+3)^2 metres, with apron
  /** per height sample: 255 = in or next to a lake cell but left above the water level (shore land the 100 m cell
   *  covers): the surface shader draws land there, not water on a slope */
  dry: Uint8Array | null = null;
  mesh: THREE.Mesh | null = null;
  children: Tile[] | null = null;
  lastUsed = 0;
  readonly s: number; // spacing (m)
  readonly x0: number; readonly z0: number; readonly size: number; // world km
  readonly box = new THREE.Box3();
  constructor(readonly L: number, readonly tx: number, readonly ty: number, readonly err: number, readonly hmin: number, readonly hmax: number, readonly kids: boolean, ix: TerrainIndex) {
    this.s = ix.s0 * 2 ** L;
    const span = ix.cells * this.s;
    this.x0 = (ix.e0 + tx * span - 2600000) / 1000;
    this.z0 = -(ix.n0 - ty * span - 1200000) / 1000;
    this.size = span / 1000;
  }
  get key() { return `${this.L}/${this.tx}_${this.ty}`; }
}

export interface TerrainOpts { tau: number; maxTiles: number; maxCached: number; maxBuildsPerFrame: number; concurrency: number }

/** Relief samples at most this many metres above a lake's level are lowered to it (see loadTile). */
const LAKE_TOL = 20;

export class Terrain {
  readonly group = new THREE.Group();
  private tiles = new Map<string, Tile>();
  private roots: Tile[] = [];
  private index!: Grid; // shared index buffer
  private queue = new Set<Tile>();
  private inflight = 0;
  private toBuild: Tile[] = [];
  private frustum = new THREE.Frustum();
  private m4 = new THREE.Matrix4();
  private tmpBox = new THREE.Box3();
  private frameNo = 0;
  rendered: Tile[] = [];
  stats = { loaded: 0, bytes: 0, triangles: 0, rendered: 0, cached: 0, firstReadyMs: 0 };
  onTileReady: (() => void)[] = [];
  /** polish 8: water level runs on the land-cover grid (pipeline/build_lakelevels.py); heights inside lakes are
   *  clamped to the level when a tile loads, so lakes lie flat even on coarse tiles */
  private lakeStart: Uint32Array | null = null;
  private lakeLen: Uint16Array | null = null;
  private lakeLev: Uint16Array | null = null;
  private lakeGrid: { e0: number; n1: number; cell: number; w: number; h: number } | null = null;

  setLakeLevels(buf: Uint8Array, grid: { e0: number; n1: number; cell: number; w: number; h: number }) {
    const b = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const n = new Uint32Array(b, 0, 1)[0];
    if (b.byteLength !== 4 + n * 8) throw new Error(`lakelevels.bin: ${b.byteLength} bytes for ${n} runs`);
    const dv = new DataView(b, 4);
    this.lakeStart = new Uint32Array(n); this.lakeLen = new Uint16Array(n); this.lakeLev = new Uint16Array(n);
    for (let k = 0; k < n; k++) {
      this.lakeStart[k] = dv.getUint32(8 * k, true); this.lakeLen[k] = dv.getUint16(8 * k + 4, true); this.lakeLev[k] = dv.getUint16(8 * k + 6, true);
    }
    this.lakeGrid = grid;
  }

  /** Shadow-pass material for the relief tiles (step 5: it discards where the 2 m tiles are drawn). */
  private depthMaterial: THREE.Material | null = null;
  setDepthMaterial(m: THREE.Material) {
    this.depthMaterial = m;
    this.group.traverse((o) => { if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).customDepthMaterial = m; });
  }

  /** Water level (m) at world x/z if it lies in a lake cell, else null. */
  lakeLevelAt(x: number, z: number): number | null {
    const g = this.lakeGrid, S = this.lakeStart;
    if (!g || !S || !S.length) return null;
    const c = Math.floor((2600000 + x * 1000 - g.e0) / g.cell), r = Math.floor((g.n1 - (1200000 - z * 1000)) / g.cell);
    if (c < 0 || r < 0 || c >= g.w || r >= g.h) return null;
    const idx = r * g.w + c;
    let lo = 0, hi = S.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (S[mid] <= idx) lo = mid; else hi = mid - 1; }
    return S[lo] <= idx && idx < S[lo] + this.lakeLen![lo] ? this.lakeLev![lo] / 10 : null;
  }

  constructor(readonly ix: TerrainIndex, readonly material: THREE.Material, readonly opts: TerrainOpts) {
    const N = ix.cells + 1;
    this.index = new Grid(N);
    for (const [Ls, list] of Object.entries(ix.tiles)) {
      const L = Number(Ls);
      for (const [tx, ty, err, hmin, hmax, kids] of list) {
        const t = new Tile(L, tx, ty, err, hmin, hmax, kids === 1, ix);
        this.tiles.set(t.key, t);
        if (L === ix.levels - 1) this.roots.push(t);
      }
    }
    this.group.name = "terrain";
  }

  static async load(material: THREE.Material, opts: TerrainOpts, lakes: { buf: Uint8Array; grid: LCGrid } | null, ix: TerrainIndex): Promise<Terrain> {
    const t = new Terrain(ix, material, opts); // the index is fetched once, with the other first-view files (map.ts)
    if (lakes) { try { t.setLakeLevels(lakes.buf, lakes.grid); } catch (e) { console.warn("lake levels", e); } }
    const t0 = performance.now();
    await Promise.all(t.roots.map((x) => t.loadTile(x)));
    t.roots.forEach((x) => t.build(x));
    t.stats.firstReadyMs = Math.round(performance.now() - t0);
    return t;
  }

  childrenOf(t: Tile): Tile[] {
    if (!t.kids) return [];
    if (!t.children) {
      t.children = [];
      for (const [i, j] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const c = this.tiles.get(`${t.L - 1}/${2 * t.tx + i}_${2 * t.ty + j}`);
        if (c) t.children.push(c);
      }
    }
    return t.children;
  }

  private async loadTile(t: Tile) {
    if (t.state !== "idle") return;
    t.state = "loading";
    this.inflight++;
    try {
      const raw = await fetchBin(`${BASE}${t.L}/${t.tx}_${t.ty}.bin`);
      this.stats.bytes += raw.byteLength;
      const d = new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
      const A = this.ix.cells + 3;
      const h = new Float32Array(A * A);
      const q = this.ix.quant;
      let prevRow = 0;
      for (let j = 0; j < A; j++) {
        let v = (prevRow + d[j * A]) & 0xffff;
        prevRow = v;
        h[j * A] = v * q;
        for (let i = 1; i < A; i++) {
          v = (v + d[j * A + i]) & 0xffff;
          h[j * A + i] = v * q;
        }
      }
      // lakes lie flat: a height sample goes down to the water level (never up) of the lowest lake cell around it: the
      // cells touching the vertex, or on coarser tiles the cells inside its footprint, so a lake's east and south shore
      // cells and small lakes on coarse tiles are flat too. Only samples within LAKE_TOL above the level: higher ones
      // are shore land that a 100 m cell happens to cover (cliffs and the lines on them keep their height).
      let dry: Uint8Array | null = null;
      if (this.lakeStart && this.lakeGrid) {
        const skm = t.s / 1000, cellKm = this.lakeGrid.cell / 1000;
        // probes from -reach to +reach on both axes (50 m tiles: just either side of the vertex), at most 5 per axis
        const reach = Math.max(0.001, skm / 2 - 0.001), nP = Math.min(4, Math.max(1, Math.ceil((2 * reach) / cellKm)));
        const off = Array.from({ length: nP + 1 }, (_, k) => -reach + (2 * reach * k) / nP);
        for (let j = 0; j < A; j++) for (let i = 0; i < A; i++) {
          const x = t.x0 + (i - 1) * skm, z = t.z0 + (j - 1) * skm;
          let lv = Infinity;
          for (const dz of off) for (const dx of off) {
            const l = this.lakeLevelAt(x + dx, z + dz);
            if (l !== null && l < lv) lv = l;
          }
          const k = j * A + i;
          if (lv === Infinity || h[k] <= lv) continue;
          if (h[k] - lv <= LAKE_TOL) h[k] = lv;
          else (dry ??= new Uint8Array(A * A))[k] = 255;
        }
      }
      t.heights = h;
      t.dry = dry;
      t.state = "ready";
      this.stats.loaded++;
      this.toBuild.push(t);
    } catch (e) {
      console.warn("tile", t.key, e);
      t.state = "failed";
    } finally {
      this.inflight--;
    }
  }

  /** Make the mesh of a loaded tile (positions in km, int8 normals, skirts hide LOD cracks). */
  private build(t: Tile) {
    if (t.mesh || !t.heights) return;
    const N = this.ix.cells + 1, A = this.ix.cells + 3;
    const H = t.heights;
    const nv = N * N + 4 * N;
    const pos = new Float32Array(nv * 3);
    const nrm = new Int8Array(nv * 3);
    const dryA = t.dry ? new Uint8Array(nv) : null;
    const sk = t.s; // spacing in m
    const skm = sk / 1000;
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const a = (j + 1) * A + (i + 1);
        const k = j * N + i;
        pos[3 * k] = t.x0 + i * skm;
        pos[3 * k + 1] = H[a] / 1000;
        pos[3 * k + 2] = t.z0 + j * skm;
        const dx = (H[a + 1] - H[a - 1]) / (2 * sk);
        const dz = (H[a + A] - H[a - A]) / (2 * sk);
        const inv = 127 / Math.hypot(dx, 1, dz);
        nrm[3 * k] = Math.round(-dx * inv);
        nrm[3 * k + 1] = Math.round(inv);
        nrm[3 * k + 2] = Math.round(-dz * inv);
        if (dryA) dryA[k] = t.dry![a];
      }
    }
    // skirts: a copy of every edge vertex, pushed down
    const drop = Math.max(t.err * 2.5, sk * 0.6, 20) / 1000;
    let k = N * N;
    for (const e of this.index.edges) {
      for (const src of e) {
        pos[3 * k] = pos[3 * src]; pos[3 * k + 1] = pos[3 * src + 1] - drop; pos[3 * k + 2] = pos[3 * src + 2];
        nrm[3 * k] = nrm[3 * src]; nrm[3 * k + 1] = nrm[3 * src + 1]; nrm[3 * k + 2] = nrm[3 * src + 2];
        if (dryA) dryA[k] = dryA[src];
        k++;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("normal", new THREE.BufferAttribute(nrm, 3, true));
    if (dryA) g.setAttribute("aDry", new THREE.BufferAttribute(dryA, 1, true)); // tiles without: the attribute reads 0
    g.setIndex(this.index.attr);
    g.boundingBox = new THREE.Box3(new THREE.Vector3(t.x0, t.hmin / 1000 - drop, t.z0), new THREE.Vector3(t.x0 + t.size, t.hmax / 1000, t.z0 + t.size));
    g.boundingSphere = g.boundingBox.getBoundingSphere(new THREE.Sphere());
    const m = new THREE.Mesh(g, this.material);
    m.matrixAutoUpdate = false;
    m.castShadow = true;
    if (this.depthMaterial) m.customDepthMaterial = this.depthMaterial;
    m.receiveShadow = true;
    m.visible = false;
    m.userData.tile = t.key;
    t.mesh = m;
    this.group.add(m);
  }

  private dispose(t: Tile) {
    if (!t.mesh) return;
    this.group.remove(t.mesh);
    t.mesh.geometry.dispose();
    t.mesh = null;
  }

  /** Choose the tiles to draw for this camera, request missing ones, build a few meshes. */
  update(camera: THREE.PerspectiveCamera, exag: number, viewportH: number) {
    this.frameNo++;
    // finish a few loaded tiles per frame
    for (let n = 0; n < this.opts.maxBuildsPerFrame && this.toBuild.length; n++) {
      const t = this.toBuild.shift()!;
      this.build(t);
      for (const f of this.onTileReady) f();
    }
    this.m4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.m4);
    const K = viewportH / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
    const cam = camera.position;
    const want: Tile[] = [];
    let tau = this.opts.tau;
    for (let pass = 0; pass < 4; pass++) {
      want.length = 0;
      const missing: [Tile, number][] = [];
      const visit = (t: Tile) => {
        this.tmpBox.min.set(t.x0, (t.hmin / 1000) * exag, t.z0);
        this.tmpBox.max.set(t.x0 + t.size, (t.hmax / 1000) * exag, t.z0 + t.size);
        if (!this.frustum.intersectsBox(this.tmpBox)) return;
        const dist = Math.max(this.tmpBox.distanceToPoint(cam), 0.05);
        const errKm = ((t.err * exag) + t.s * 0.08) / 1000;
        const sse = (errKm * K) / dist;
        if (t.kids && sse > tau) {
          const kids = this.childrenOf(t);
          let ready = true;
          for (const c of kids) {
            if (c.state === "ready" && c.mesh) continue;
            // a child out of view does not block refinement
            this.tmpBox.min.set(c.x0, (c.hmin / 1000) * exag, c.z0);
            this.tmpBox.max.set(c.x0 + c.size, (c.hmax / 1000) * exag, c.z0 + c.size);
            if (!this.frustum.intersectsBox(this.tmpBox)) continue;
            ready = false;
            if (c.state === "idle") missing.push([c, sse]);
          }
          if (ready) { kids.forEach(visit); return; }
        }
        if (t.state === "ready" && t.mesh) want.push(t);
      };
      this.roots.forEach(visit);
      // budget: too many tiles -> coarser
      if (want.length <= this.opts.maxTiles || pass === 3) {
        missing.sort((a, b) => b[1] - a[1]);
        for (const [c] of missing) {
          if (this.queue.size + this.inflight >= this.opts.concurrency * 4) break;
          this.queue.add(c);
        }
        break;
      }
      tau *= 1.5;
    }
    // start queued loads
    for (const t of this.queue) {
      if (this.inflight >= this.opts.concurrency) break;
      this.queue.delete(t);
      if (t.state === "idle") this.loadTile(t);
    }
    // show / hide
    for (const t of this.rendered) if (t.mesh) t.mesh.visible = false;
    let tris = 0;
    for (const t of want) { t.mesh!.visible = true; t.lastUsed = this.frameNo; tris += this.index.triangles; }
    this.rendered = want;
    this.stats.triangles = tris;
    this.stats.rendered = want.length;
    // evict least recently used meshes. Only "leaves" of the built tree go (no built children), finest first,
    // so the parent of anything that is missing is always there to draw instead. Roots stay.
    if (this.frameNo % 30 === 0) {
      const built = [...this.tiles.values()].filter((t) => t.mesh);
      this.stats.cached = built.length;
      let over = built.length - this.opts.maxCached;
      if (over > 0) {
        const leaves = built.filter((t) => t.L !== this.ix.levels - 1 && t.lastUsed !== this.frameNo && !this.childrenOf(t).some((c) => c.mesh || c.state === "loading"));
        leaves.sort((a, b) => a.lastUsed - b.lastUsed || a.L - b.L);
        for (const t of leaves) {
          if (over-- <= 0) break;
          this.dispose(t);
          t.heights = null;
          t.state = "idle";
        }
      }
    }
  }

  /** Height (m) at world x/z from the finest loaded tile, or null outside the terrain. */
  heightAt(x: number, z: number): number | null {
    return this.sample(x, z, false);
  }

  /** 0..1: how far the point is in the "dry" part of a lake cell (see Tile.dry; the shader draws no water above ~0.45) */
  dryAt(x: number, z: number): number | null {
    return this.sample(x, z, true);
  }

  private sample(x: number, z: number, dryField: boolean): number | null {
    const ix = this.ix;
    const E = 2600000 + x * 1000, Nn = 1200000 - z * 1000;
    const top = ix.levels - 1;
    const span = ix.cells * ix.s0 * 2 ** top;
    let t = this.tiles.get(`${top}/${Math.floor((E - ix.e0) / span)}_${Math.floor((ix.n0 - Nn) / span)}`);
    if (!t || !t.heights) return null;
    for (;;) {
      if (!t.kids) break;
      const half = (ix.cells * t.s) / 2;
      const i = (E - (ix.e0 + t.tx * ix.cells * t.s)) >= half ? 1 : 0;
      const j = ((ix.n0 - t.ty * ix.cells * t.s) - Nn) >= half ? 1 : 0;
      const c = this.tiles.get(`${t.L - 1}/${2 * t.tx + i}_${2 * t.ty + j}`);
      if (!c || !c.heights) break;
      t = c;
    }
    const A = ix.cells + 3;
    const fx = (E - (ix.e0 + t.tx * ix.cells * t.s)) / t.s;
    const fz = ((ix.n0 - t.ty * ix.cells * t.s) - Nn) / t.s;
    const i0 = Math.min(ix.cells, Math.max(0, Math.floor(fx))), j0 = Math.min(ix.cells, Math.max(0, Math.floor(fz)));
    const u = Math.min(1, Math.max(0, fx - i0)), v = Math.min(1, Math.max(0, fz - j0));
    const H: ArrayLike<number> | null = dryField ? t.dry : t.heights!;
    if (!H) return 0;
    const sc = dryField ? 1 / 255 : 1;
    const a = (j0 + 1) * A + i0 + 1;
    return ((H[a] * (1 - u) + H[a + 1] * u) * (1 - v) + (H[a + A] * (1 - u) + H[a + A + 1] * u) * v) * sc;
  }

  /** First hit of a world-space ray with the relief (heights scaled by exag), by marching + bisection. */
  raycast(ray: THREE.Ray, exag: number, maxDist = 3000): THREE.Vector3 | null {
    const o = ray.origin, d = ray.direction;
    const p = new THREE.Vector3();
    const above = (t: number) => {
      p.copy(o).addScaledVector(d, t);
      const h = this.heightAt(p.x, p.z);
      return h === null ? null : p.y - (h / 1000) * exag;
    };
    // start where the ray dips below the highest summit
    const hmax = (4.81 * exag);
    let t = 0;
    if (o.y > hmax) {
      if (d.y >= 0) return null;
      t = (o.y - hmax) / -d.y;
    }
    let prev = t, prevA = above(t);
    let step = Math.max(0.01, t * 0.002);
    while (t < maxDist) {
      t += step;
      const a = above(t);
      if (a !== null && a <= 0 && prevA !== null) {
        let lo = prev, hi = t;
        for (let k = 0; k < 18; k++) {
          const m = (lo + hi) / 2;
          const am = above(m);
          if (am !== null && am <= 0) hi = m; else lo = m;
        }
        return o.clone().addScaledVector(d, hi);
      }
      if (p.y < -1) return null;
      prev = t; prevA = a;
      step = Math.max(0.01, t * 0.002);
    }
    return null;
  }
}

/** Shared index buffer for a (N x N) grid plus skirts along the four edges. */
class Grid {
  readonly attr: THREE.BufferAttribute;
  readonly edges: number[][];
  readonly triangles: number;
  constructor(N: number) {
    const top = [...Array(N).keys()];
    const bottom = top.map((i) => (N - 1) * N + i);
    const left = top.map((j) => j * N);
    const right = top.map((j) => j * N + N - 1);
    this.edges = [top, bottom, left, right];
    const idx: number[] = [];
    for (let j = 0; j < N - 1; j++) {
      for (let i = 0; i < N - 1; i++) {
        const a = j * N + i, b = a + 1, c = a + N, d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
    let base = N * N;
    for (const e of this.edges) {
      for (let k = 0; k < N - 1; k++) {
        const a = e[k], b = e[k + 1], sa = base + k, sb = base + k + 1;
        idx.push(a, sa, b, b, sa, sb, a, b, sa, b, sb, sa); // both windings, so skirts face either way
      }
      base += N;
    }
    this.attr = new THREE.BufferAttribute(new Uint16Array(idx), 1);
    this.triangles = idx.length / 3;
  }
}
