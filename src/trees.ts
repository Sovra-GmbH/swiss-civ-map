// Forests as instanced tree clusters. Positions come from the forest cells of the 100 m land-cover raster
// (Arealstatistik forest classes inside Switzerland, swissTLMRegio forest abroad); nothing is invented
// about where forest is. Tree shapes, sizes and colours are symbolic. Only a window around the view gets
// trees, with a hard cap on instances (lower on phones), rebuilt as the camera moves.
import * as THREE from "three";
import { LOW_POWER, type HexMap } from "./map";

const FOREST: Record<number, number> = { 10: 1, 22: 1, 11: 0.55, 12: 0.75 }; // class -> relative density

function hash(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

/** Screen-door crossfade: an incoming set draws where a per-pixel noise is below uFade, the outgoing set the rest, so
 *  every pixel shows exactly one of them (no transparency sorting, no double trees). */
const DITHER = `
  float nz = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  if (uDir > 0.5 ? nz >= uFade : nz < uFade) discard;
  // the whole forest fading in or out at its distance limit: a second, independent screen noise
  if (fract(sin(dot(gl_FragCoord.yx, vec2(12.9898, 78.233))) * 43758.5453) >= uGroup) discard;`;

function fadeMaterial(group: { value: number }): { mat: THREE.MeshStandardMaterial; depth: THREE.MeshDepthMaterial; fade: { value: number }; dir: { value: number } } {
  const fade = { value: 1 }, dir = { value: 1 };
  const inject = (sh: THREE.WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uFade = fade;
    sh.uniforms.uDir = dir;
    sh.uniforms.uGroup = group;
    sh.fragmentShader = "uniform float uFade;\nuniform float uDir;\nuniform float uGroup;\n" + sh.fragmentShader.replace("#include <clipping_planes_fragment>", `#include <clipping_planes_fragment>${DITHER}`);
  };
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, flatShading: true });
  mat.onBeforeCompile = inject;
  mat.customProgramCacheKey = () => "swiss-trees-fade-2";
  // shadows fade with the trees (the default depth material would cast both sets' shadows at full strength)
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depth.onBeforeCompile = inject;
  depth.customProgramCacheKey = () => "swiss-trees-depth-1";
  return { mat, depth, fade, dir };
}

interface TreeSet { cones: THREE.InstancedMesh; blobs: THREE.InstancedMesh; fade: { value: number }; dir: { value: number }; count: number }

export class Trees {
  readonly group = new THREE.Group();
  /** two sets: the shown one and the one being filled / faded in */
  private sets: TreeSet[];
  private front = 0;
  private fadeT = -1; // start of the running crossfade (ms), -1 = none
  /** fade of the whole forest at its distance limit (shared by both sets' materials) */
  private group01 = { value: 0 };
  /** 0..1: the whole forest's fade at its distance limit (tests) */
  get groupFade(): number { return this.group01.value; }
  private lastT = 0;
  /** Hard cap on tree instances (both meshes together). */
  readonly cap: number;
  private capCone: number;
  private capBlob: number;
  private last = { x: 1e9, z: 1e9, d: 0, exag: 0, t: 0, fx: 0, fz: 0 };
  private dirty = true;
  count = 0;
  enabled = true;

  constructor(private map: HexMap) {
    this.cap = LOW_POWER ? 10000 : 50000;
    this.capCone = Math.ceil(this.cap * 0.7);
    this.capBlob = Math.ceil(this.cap * 0.5);
    const cone = new THREE.ConeGeometry(1, 1, 6, 1, true).translate(0, 0.5, 0);
    const blob = new THREE.IcosahedronGeometry(1, 0).scale(1, 0.85, 1).translate(0, 0.8, 0);
    this.sets = [0, 1].map(() => {
      const f = fadeMaterial(this.group01);
      const set: TreeSet = { cones: new THREE.InstancedMesh(cone, f.mat, this.capCone), blobs: new THREE.InstancedMesh(blob, f.mat, this.capBlob), fade: f.fade, dir: f.dir, count: 0 };
      for (const m of [set.cones, set.blobs]) {
        m.customDepthMaterial = f.depth;
        m.count = 0;
        m.castShadow = !LOW_POWER;
        m.receiveShadow = !LOW_POWER;
        m.frustumCulled = false;
        m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        this.group.add(m);
      }
      return set;
    });
    map.terrain.onTileReady.push(() => { this.dirty = true; });
    map.onExag.push(() => { this.dirty = true; });
    map.onFrame.push(() => this.update());
  }

  /** Advance the crossfade; returns true while one is running. */
  private stepFade(now: number): boolean {
    if (this.fadeT < 0) return false;
    const f = Math.min(1, (now - this.fadeT) / 320);
    const inc = this.sets[this.front], out = this.sets[1 - this.front];
    inc.fade.value = f; inc.dir.value = 1;
    out.fade.value = f; out.dir.value = 0;
    if (f >= 1) {
      this.fadeT = -1;
      out.cones.count = 0; out.blobs.count = 0; out.count = 0;
      inc.fade.value = 1;
      return false;
    }
    return true;
  }

  private update() {
    const visible = this.enabled && this.group.parent?.visible !== false;
    const d = this.map.distance();
    const maxD = LOW_POWER ? 28 : 48;
    const now = performance.now();
    const dt = this.lastT ? Math.min(100, now - this.lastT) : 16;
    this.lastT = now;
    // the forest fades in and out at its distance limit (0.4 s) instead of switching
    const wasOff = this.group01.value <= 0;
    this.group01.value = Math.min(1, Math.max(0, this.group01.value + ((visible && d < maxD ? 1 : -1) * dt) / 400));
    this.group.visible = this.group01.value > 0;
    if (wasOff && this.group.visible) this.dirty = true; // coming back: rebuild for this view before it shows
    const fading = this.stepFade(now);
    if (!this.group.visible) return;
    const tg = this.map.controls.target, cam = this.map.camera.position;
    // window: around the orbit target, pushed forward along the view when the camera is low (so the trees reach as far
    // as the visible slopes), with a radius that changes slowly with the zoom
    const hx = tg.x - cam.x, hz = tg.z - cam.z, hl = Math.hypot(hx, hz) || 1;
    const low = 1 - Math.min(1, Math.max(0, (cam.y - tg.y) / d)); // 0 = straight down, 1 = horizontal
    const Rmax = LOW_POWER ? 12 : 22;
    const R = Math.min(Rmax, Math.max(2.5, d * (LOW_POWER ? 1.1 : 1.3) * (0.7 + 0.6 * low)));
    const fx = tg.x + (hx / hl) * R * 0.35 * low, fz = tg.z + (hz / hl) * R * 0.35 * low;
    const moved = Math.hypot(fx - this.last.fx, fz - this.last.fz) > R * 0.2 || d / this.last.d > 1.25 || this.last.d / d > 1.25;
    if (!(moved || this.dirty || this.map.exag !== this.last.exag)) return;
    if (!this.map.landcover) return; // the 100 m land cover is not in yet (first-load speed): fill once it is
    if (fading || now - this.last.t < (this.map.animating ? 600 : 250)) return; // fewer rebuilds while a tour / fly-to moves the camera
    this.last = { x: tg.x, z: tg.z, d, exag: this.map.exag, t: now, fx, fz };
    this.dirty = false;
    // fill the back set and crossfade to it
    const back = this.sets[1 - this.front];
    this.fill(back, fx, fz, R, cam.x, cam.z, Math.max(1, d * 0.7));
    this.front = 1 - this.front;
    if (this.sets[1 - this.front].count === 0) { back.fade.value = 1; back.dir.value = 1; this.fadeT = -1; }
    else { this.fadeT = now; this.stepFade(now); }
    this.count = back.count;
  }

  private fill(set: TreeSet, cx: number, cz: number, R: number, camX: number, camZ: number, near: number) {
    const ix = this.map.terrainIndex.landcover;
    const lc = this.map.landcover!;
    const cell = ix.cell / 1000;
    const x0 = (ix.e0 - 2600000) / 1000, z0 = -(ix.n1 - 1200000) / 1000;
    const i0 = Math.max(0, Math.floor((cx - R - x0) / cell)), i1 = Math.min(ix.w - 1, Math.ceil((cx + R - x0) / cell));
    const j0 = Math.max(0, Math.floor((cz - R - z0) / cell)), j1 = Math.min(ix.h - 1, Math.ceil((cz + R - z0) / cell));
    // weight of a place: full near the camera, thinner further away (far trees are drawn bigger, see below)
    const wAt = (x: number, z: number) => Math.min(1, (near / Math.max(near, Math.hypot(x - camX, z - camZ))) ** 1.5);
    // pass 1: weighted forest cells in the circle
    let total = 0;
    for (let j = j0; j <= j1; j++) {
      const z = z0 + (j + 0.5) * cell;
      for (let i = i0; i <= i1; i++) {
        const dens = FOREST[lc[j * ix.w + i]];
        if (!dens) continue;
        const x = x0 + (i + 0.5) * cell;
        const r2 = (x - cx) ** 2 + (z - cz) ** 2;
        if (r2 <= R * R) total += dens * wAt(x, z) * Math.min(1, (1 - Math.sqrt(r2) / R) * 3); // incl. the thinning edge
      }
    }
    const per = Math.max(1, Math.min(4, Math.floor(this.cap / Math.max(1, total)))); // trees per full-density cell
    const keep = Math.min(1, (this.cap * 0.97) / Math.max(1, total * per));
    // tree size from the spacing, capped (75 m) so a wide, thin window does not grow giant trees
    const spacing = Math.min(cell / Math.sqrt(per), 0.075);
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    const col = new THREE.Color();
    const exag = this.map.exag;
    let nc = 0, nb = 0;
    for (let j = j0; j <= j1 && nc + nb < this.cap; j++) {
      for (let i = i0; i <= i1; i++) {
        const cls = lc[j * ix.w + i];
        const dens = FOREST[cls];
        if (!dens) continue;
        for (let k = 0; k < per; k++) {
          const x = x0 + (i + hash(i, j * 7 + k)) * cell;
          const z = z0 + (j + hash(i * 13 + k, j)) * cell;
          const w = wAt(x, z);
          const hk = hash(i * 4 + k, j);
          if (hk > keep * dens * w) continue;
          const r2 = (x - cx) ** 2 + (z - cz) ** 2;
          if (r2 > R * R) continue;
          const h = this.map.terrain.heightAt(x, z);
          if (h === null) continue;
          // the outer third of the window thins out instead of ending in a hard circle
          const edge = Math.min(1, (1 - Math.sqrt(r2) / R) * 3);
          if (hash(j + 3, i * 5 + k) > edge) continue;
          // fewer trees further away, each one a little bigger, so the forest keeps its look (capped at 1.5x)
          const grow = Math.min(1.5, 1 / Math.sqrt(Math.max(w, 0.2)));
          const rad = spacing * (0.42 + 0.22 * hash(j, i + k)) * grow;
          const isCone = cls !== 11 && hash(i + 7, j * 3 + k) < 0.62;
          const tall = rad * (isCone ? 2.6 : 1.5);
          p.set(x, h / 1000, z);
          s.set(rad, tall / exag, rad);
          m4.compose(p, q, s);
          const v = hash(i * 3 + k, j * 5);
          col.setRGB(0.09 + 0.06 * v, 0.2 + 0.1 * v, 0.08 + 0.04 * v);
          if (cls === 11) col.offsetHSL(0.03, -0.05, 0.05);
          if (nc + nb >= this.cap) break;
          if (isCone && nc < this.capCone) { set.cones.setMatrixAt(nc, m4); set.cones.setColorAt(nc, col); nc++; }
          else if (!isCone && nb < this.capBlob) { set.blobs.setMatrixAt(nb, m4); set.blobs.setColorAt(nb, col.offsetHSL(0.04, 0, 0.03)); nb++; }
        }
      }
    }
    for (const [m, n] of [[set.cones, nc], [set.blobs, nb]] as const) {
      m.count = n;
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    set.count = nc + nb;
  }
}
