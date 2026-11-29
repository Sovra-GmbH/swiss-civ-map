// three.js scene: tiled relief with the hex layer draped on it, geography, overlays, picking.
import * as THREE from "three";
import { MapControls } from "three/examples/jsm/controls/MapControls.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import type { Hexes } from "./data";
import { HexGeo } from "./geo";
import type { Layer } from "./layers";
import { makeSurface, setLandcover, SKY_GLSL, type SurfaceUniforms } from "./surface";
import { fetchBin, Terrain, type LCGrid, type TerrainIndex } from "./terrain";

/** A screen rectangle in CSS px (client coordinates). */
export interface ScreenRect { left: number; top: number; right: number; bottom: number }

/** The terrain files the first view needs, all requested at once (see HexMap.prefetch). */
export interface TerrainFirst { ix: TerrainIndex; grid: LCGrid; lc: Uint8Array; full: boolean; sd: Uint8Array | null; bd: Uint8Array; he: number[]; lakes: Uint8Array | null }

export const CENTER = new THREE.Vector3(60, 0, 12);
/** Phone/tablet layout (< 900 px wide), same breakpoint as the CSS. */
export const COMPACT = window.matchMedia("(max-width: 899.98px)");
/** Phones and tablets get a lighter renderer (no shadows, coarser relief, fewer trees). */
export const LOW_POWER = COMPACT.matches || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && Math.min(screen.width, screen.height) < 900);
export const DEFAULT_EXAG = 2;
const DESKTOP_DIST = Math.hypot(10, 250, 235); // camera distance of the desktop reset view
const SUN_DIR = new THREE.Vector3(-0.72, 0.6, 0.3).normalize(); // from the west-south-west, ~37 deg high (lights the slopes facing the default view)

// Step 3 (polish 3): sky dome behind everything. Directions above the horizon go from haze to the zenith colour,
// below it from haze to the dark map ground (what you see around the country from above). Fog uses the haze colour,
// so distant relief fades into the horizon instead of a black void.
const SKY_VERT = `varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position.z = gl_Position.w * 0.99999; // on the far plane, never clipped
}`;
const SKY_FRAG = `uniform vec3 uZenith; uniform vec3 uHorizon; uniform vec3 uGround; uniform vec3 uGlow; uniform vec3 uSunDir;
varying vec3 vDir;
${SKY_GLSL}
void main() {
  gl_FragColor = vec4(skyColour(normalize(vDir), uHorizon, uZenith, uGround, uGlow, uSunDir), 1.0);
  #include <colorspace_fragment>
}`;
const GROUND = new THREE.Color("#0f1a24");
type SkyStop = [number, string, string]; // sun elevation (deg), horizon, zenith
const SKY_STOPS: SkyStop[] = [[-12, "#141d2b", "#060a12"], [-4, "#4a4258", "#121a30"], [1, "#d39a74", "#34507a"], [8, "#d9c2a4", "#4d77a6"], [20, "#b9cde0", "#3f73ad"], [90, "#b3c9de", "#3a6ea8"]];
const MAP_SKY = { horizon: new THREE.Color("#a9bccb"), zenith: new THREE.Color("#3e6b97") };

/** Add a constant depth bias (clip space) to a material so draped lines/water win against the relief. */
export function depthBias(m: THREE.Material, bias: number) {
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (sh, r) => {
    prev?.call(m, sh, r);
    sh.uniforms.uDepthBias = { value: bias };
    sh.vertexShader = "uniform float uDepthBias;\n" + sh.vertexShader.replace(/}\s*$/, "  gl_Position.z -= uDepthBias * gl_Position.w;\n}\n");
  };
  const key = m.customProgramCacheKey.bind(m);
  m.customProgramCacheKey = () => key() + `|bias${bias}`;
}

export class HexMap {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: MapControls;
  readonly geo: HexGeo;
  /** Everything draped on the relief lives in here; its y scale is the vertical exaggeration. */
  readonly relief = new THREE.Group();
  readonly terrain: Terrain;
  readonly surface: SurfaceUniforms;
  /** the 100 m land cover (CPU copy, for the trees); null until loadFullLandcover() has swapped it in */
  landcover: Uint8Array | null = null;
  private fullLC: Promise<void> | null = null;
  readonly terrainIndex: TerrainIndex;
  private hexCol: Uint8Array;
  private hexColB: Uint8Array;
  /** step 4 compare: the second lens (right of the divider), its colour strength, and the divider (CSS px from the left) */
  private split: { layer: Layer; alpha: number; x: number } | null = null;
  private hexAttr: Uint8Array;
  private hexTexel: (i: number) => number;
  private ray = new THREE.Raycaster();
  private sun: THREE.DirectionalLight;
  private skyU = {
    uZenith: { value: new THREE.Color() }, uHorizon: { value: new THREE.Color() }, uGround: { value: GROUND.clone() },
    uGlow: { value: new THREE.Color(0, 0, 0) }, uSunDir: { value: new THREE.Vector3(0, 1, 0) },
  };
  private skyDome: THREE.Mesh;
  private hemi: THREE.HemisphereLight;
  /** unit vector towards the sun in the (exaggerated) scene */
  private sunDir = SUN_DIR.clone();
  /** step 3: the real sun (direction in the real world: x east, y up, z south), or null for the fixed map light */
  private realSun: { dir: [number, number, number]; intensity: number; color: [number, number, number]; sky: number } | null = null;
  private lineMaterials: LineMaterial[] = [];
  private overlays = new Map<string, THREE.Object3D>();
  private layer: Layer | null = null;
  private layerAlpha = 0.3;
  overlayStrength = 1;
  exag = DEFAULT_EXAG;
  fog = false;
  /** Resource icons are sized relative to screen height; narrow portrait screens shrink them. */
  iconScale = 1;
  revealed: Uint8Array;
  onFrame: (() => void)[] = [];
  /** Called every frame before rendering with the frame's vsync timestamp (ms), e.g. for camera tours. */
  beforeRender: ((time: number) => void)[] = [];
  onExag: ((e: number) => void)[] = [];
  frameMs = 0;

  /** First-load speed: request every terrain file of the first view at once, before the hex data has arrived. The
   *  land cover and its lake-shore distance come as the 400 m first-view versions (1/12 of the bytes); the 100 m ones
   *  follow with loadFullLandcover() once the map is interactive. */
  static prefetch(): Promise<TerrainFirst> {
    const json = <T>(u: string) => fetch(u).then((r) => { if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`); return r.json() as Promise<T>; });
    return Promise.all([
      json<TerrainIndex>("terrain/index.json"),
      fetchBin("terrain/landcover-c4.bin").catch(() => null),
      fetchBin("terrain/lakesd-c4.bin").catch(() => null),
      fetchBin("terrain/border.bin"),
      json<number[]>("terrain/hexelev.json"),
      fetchBin("terrain/lakelevels.bin").catch((e) => { console.warn("lake levels", e); return null; }),
    ]).then(async ([ix, lcc, sdc, bd, he, lakes]) => {
      const co = ix.landcover.coarse;
      if (co && lcc && lcc.length === co.w * co.h) {
        const grid = { e0: ix.landcover.e0, n1: ix.landcover.n1, cell: co.cell, w: co.w, h: co.h };
        return { ix, grid, lc: lcc, full: false, sd: sdc && sdc.length === co.w * co.h ? sdc : null, bd, he, lakes };
      }
      // no first-view files (older data): the 100 m ones now
      const [lc, sd] = await Promise.all([fetchBin("terrain/landcover.bin"), fetchBin("terrain/lakesd.bin").catch(() => null)]);
      return { ix, grid: ix.landcover, lc, full: true, sd, bd, he, lakes };
    });
  }

  static async create(container: HTMLElement, hexes: Hexes, first: TerrainFirst): Promise<HexMap> {
    const { ix, grid, lc, sd, bd, he, lakes } = first;
    const s = makeSurface(hexes, ix, grid, lc, bd, sd);
    // polish 8: lake levels go in before any tile loads, so every tile gets its lakes flat
    const terrain = await Terrain.load(s.material, LOW_POWER
      ? { tau: 7, maxTiles: 60, maxCached: 110, maxBuildsPerFrame: 2, concurrency: 6 }
      : { tau: 4, maxTiles: 120, maxCached: 260, maxBuildsPerFrame: 4, concurrency: 8 }, lakes ? { buf: lakes, grid: ix.landcover } : null, ix);
    const m = new HexMap(container, hexes, ix, terrain, s, he);
    if (first.full) { m.landcover = lc; m.fullLC = Promise.resolve(); }
    return m;
  }

  /** Swap in the 100 m land cover and lake-shore distance (once; the snow, glacier and tree code wait for it). */
  loadFullLandcover(): Promise<void> {
    this.fullLC ??= (async () => {
      const g = this.terrainIndex.landcover;
      const [lc, sd] = await Promise.all([fetchBin("terrain/landcover.bin"),
        fetchBin("terrain/lakesd.bin").catch((e) => { console.warn("lake shores", e); return null; })]);
      if (lc.length !== g.w * g.h) throw new Error(`landcover.bin: ${lc.length} bytes, expected ${g.w * g.h}`);
      setLandcover(this.surface, g, lc, sd);
      this.landcover = lc;
    })().catch((e) => { this.fullLC = null; throw e; }); // a failed load is not remembered: the next call retries
    return this.fullLC;
  }

  private constructor(private container: HTMLElement, readonly hexes: Hexes, ix: TerrainIndex, terrain: Terrain,
    s: ReturnType<typeof makeSurface>, hexElev: number[]) {
    this.terrainIndex = ix;
    this.terrain = terrain;
    this.surface = s.uniforms;
    this.hexCol = s.hexCol;
    this.hexColB = s.hexColB;
    this.hexAttr = s.hexAttr;
    this.hexTexel = s.hexTexel;
    this.geo = new HexGeo(hexes, hexElev, this.exag);
    this.revealed = new Uint8Array(hexes.count);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = !LOW_POWER;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    container.appendChild(this.renderer.domElement);

    this.scene.background = GROUND.clone();
    this.scene.fog = new THREE.Fog("#0f1a24", 420, 900);
    this.skyDome = new THREE.Mesh(new THREE.SphereGeometry(10, 48, 24), new THREE.ShaderMaterial({
      uniforms: this.skyU, vertexShader: SKY_VERT, fragmentShader: SKY_FRAG,
      side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false, toneMapped: false,
    }));
    this.skyDome.name = "sky";
    this.skyDome.renderOrder = -1000;
    this.skyDome.frustumCulled = false;
    this.scene.add(this.skyDome);
    this.applySky(null);

    this.camera = new THREE.PerspectiveCamera(38, 1, 0.5, 3000);
    this.controls = new MapControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    // smooth camera (Europeciv brief a2): wheel zoom eases toward the point under the cursor (handled before the
    // controls see the wheel; pinch zoom stays with the controls); a drag ends a running zoom ease or flight
    container.addEventListener("wheel", (e) => this.onWheel(e), { passive: false, capture: true });
    this.controls.addEventListener("start", () => { this.zoomGoal = 0; if (this.flight) this.endFlight(); });
    // a pinch zooms toward the point between the fingers (the controls' own touch dolly; the wheel is handled above)
    this.controls.zoomToCursor = true;
    this.controls.maxPolarAngle = Math.PI * 0.45;
    this.controls.minDistance = 1.2;
    this.controls.maxDistance = 650;
    this.controls.screenSpacePanning = false;
    this.resetView();

    // light: sky fill + low sun from the west-south-west, shadows on desktop
    this.hemi = new THREE.HemisphereLight("#d6e6ff", "#4a4032", 1.05);
    this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight("#fff3dc", 2.6);
    this.sun.castShadow = !LOW_POWER;
    this.sun.shadow.mapSize.set(4096, 4096);
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.02;
    this.scene.add(this.sun, this.sun.target);

    this.relief.scale.y = this.exag;
    this.relief.add(terrain.group);
    this.scene.add(this.relief);

    window.addEventListener("resize", () => this.resize());
    this.resize();
    this.renderer.setAnimationLoop((time: number) => this.frame(time));
  }

  /** Vertical exaggeration of the relief (1 = true scale). */
  setExag(e: number) {
    this.exag = e;
    this.relief.scale.y = e;
    this.relief.updateMatrixWorld(true);
    this.geo.setExag(e);
    this.applySun();
    for (const f of this.onExag) f(e);
  }

  /** The default view: the whole country, north up and tilted, as large as it fits into `free` (CSS px; the screen
   *  area no panel covers) while no point of it lies under an `exclude` rect (e.g. the minimap). Every boundary hex
   *  and every 8th hex, at its height, is projected; the distance is the smallest that fits, the target centres the
   *  country in `free`. Without `free` (before the UI exists) the whole screen. */
  resetView(free?: ScreenRect, exclude: ScreenRect[] = []) {
    if (this.controls) this.cancelCamera(); // a running fly-to or zoom ease would overwrite the reset
    const W = this.container.clientWidth || window.innerWidth, H = this.container.clientHeight || window.innerHeight;
    const f = free ?? { left: 0, top: 0, right: W, bottom: H };
    const polar = COMPACT.matches ? 0.6 : 0.72, az = -0.04;
    const c = this.hexes.cols, pts: THREE.Vector3[] = [];
    for (let i = 0; i < this.hexes.count; i++) {
      if (c.edge[i] || i % 8 === 0) pts.push(new THREE.Vector3(this.geo.x[i], ((this.geo.elevM[i] || 0) / 1000) * this.exag, this.geo.z[i]));
    }
    const right = new THREE.Vector3(Math.cos(az), 0, -Math.sin(az)), fwd = new THREE.Vector3(-Math.sin(az), 0, -Math.cos(az));
    const tg = new THREE.Vector3(CENTER.x, 0.6 * this.exag, CENTER.z), v = new THREE.Vector3();
    const tanV = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const place = (d: number) => {
      this.camera.position.set(tg.x + d * Math.sin(polar) * Math.sin(az), tg.y + d * Math.cos(polar), tg.z + d * Math.sin(polar) * Math.cos(az));
      this.camera.lookAt(tg);
      this.camera.updateMatrixWorld();
    };
    const box = () => {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const p of pts) {
        v.copy(p).project(this.camera);
        const x = (v.x + 1) / 2 * W, y = (1 - v.y) / 2 * H;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      return { x0, x1, y0, y1 };
    };
    const centre = (d: number) => { // move the target until the country's projection is centred in `free`
      for (let k = 0; k < 10; k++) {
        place(d);
        const b = box(), s = (2 * d * tanV) / H;
        const ex = (f.left + f.right) / 2 - (b.x0 + b.x1) / 2, ey = (f.top + f.bottom) / 2 - (b.y0 + b.y1) / 2;
        if (Math.abs(ex) < 0.5 && Math.abs(ey) < 0.5) break;
        tg.addScaledVector(right, -ex * s).addScaledVector(fwd, (ey * s) / Math.max(0.3, Math.cos(polar)));
      }
      place(d);
    };
    const fits = (d: number) => {
      centre(d);
      for (const p of pts) {
        v.copy(p).project(this.camera);
        const x = (v.x + 1) / 2 * W, y = (1 - v.y) / 2 * H;
        if (v.z > 1 || x < f.left || x > f.right || y < f.top || y > f.bottom) return false;
        for (const r of exclude) if (x > r.left && x < r.right && y > r.top && y < r.bottom) return false;
      }
      return true;
    };
    let lo = 20, hi = 1600;
    if (!fits(hi)) lo = hi;
    for (let k = 0; k < 24 && hi - lo > 0.5; k++) { const m = (lo + hi) / 2; if (fits(m)) hi = m; else lo = m; }
    centre(hi);
    this.controls.target.copy(tg);
    this.controls.maxDistance = Math.max(650, hi * 1.4);
    this.controls.update();
  }

  /** Fly so that a world box (km) fits the screen, or the band between CSS y top and bottom (e.g. above a sheet). */
  flyToBox(x0: number, z0: number, x1: number, z1: number, top = 0, bottom = 0, left = 0, right = 0) {
    const w = this.container.clientWidth || window.innerWidth, h = this.container.clientHeight || window.innerHeight;
    const bot = bottom > top ? bottom : h, rgt = right > left ? right : w;
    const freeY = Math.max(80, bot - top) / h, freeX = Math.max(80, rgt - left) / w;
    const tanV = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const d = Math.max(((x1 - x0) / 2 + 3) / (tanV * (w / h) * freeX), ((z1 - z0) / 2 + 3) / (tanV * 0.8 * freeY), 12);
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const ndcY = bottom > top ? 1 - ((top + bot) / 2 / h) * 2 : 0;
    const ndcX = right > left ? ((left + rgt) / 2 / w) * 2 - 1 : 0;
    this.flyToPoint(new THREE.Vector3(cx, this.groundY(cx, cz) ?? this.controls.target.y, cz), Math.min(d, this.controls.maxDistance), ndcY, 700, ndcX);
  }

  /** Fly to hex i at distance dist. ndcY != 0 places the hex above/below the screen centre (NDC units). */
  flyTo(i: number, dist = 70, ndcY = 0) {
    this.flyToPoint(new THREE.Vector3(this.geo.x[i], this.geo.top[i], this.geo.z[i]), dist, ndcY);
  }

  flyToPoint(tgt: THREE.Vector3, dist: number, ndcY = 0, ms = 700, ndcX = 0) {
    const off = this.camera.position.clone().sub(this.controls.target).setLength(dist);
    let endTgt = tgt;
    const endPos = tgt.clone().add(off);
    if (ndcY || ndcX) {
      const cam = this.camera.clone();
      cam.position.copy(endPos);
      cam.lookAt(tgt);
      cam.updateMatrixWorld();
      const dv = this.shiftFor(cam, tgt, ndcX, ndcY);
      endTgt = tgt.clone().add(dv);
      endPos.add(dv);
    }
    this.animateTo(endTgt, endPos, ms);
  }

  /** Pan (same zoom and angle) so that hex i appears at screen point (ndcX, ndcY). */
  panTo(i: number, ndcX: number, ndcY: number) {
    const dv = this.shiftFor(this.camera, new THREE.Vector3(this.geo.x[i], this.geo.top[i], this.geo.z[i]), ndcX, ndcY);
    // longer moves take longer, so the glide stays gentle (450 ms for a small nudge, up to 1.1 s)
    const ms = 450 + Math.min(650, (650 * dv.length()) / Math.max(0.5, this.distance()));
    this.animateTo(this.controls.target.clone().add(dv), this.camera.position.clone().add(dv), ms);
  }

  /** Horizontal camera translation that moves world point p to NDC (nx, ny) for camera cam. */
  private shiftFor(cam: THREE.Camera, p: THREE.Vector3, nx: number, ny: number): THREE.Vector3 {
    this.ray.setFromCamera(new THREE.Vector2(nx, ny), cam);
    const hit = this.ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -p.y), new THREE.Vector3());
    const v = hit ? new THREE.Vector3(p.x - hit.x, 0, p.z - hit.z) : new THREE.Vector3();
    // polish 10: at low pitch a ray meets the plane at a grazing angle, so a small screen offset means a huge move:
    // cap it at the view distance (the move is eased, and a grazing tap may leave the hex a little off the ideal spot)
    const cap = 1.0 * cam.position.distanceTo(p);
    if (v.length() > cap) v.setLength(cap);
    return v;
  }

  /** True while a fly-to / pan animation runs. */
  animating = false;
  /** called when the user zooms with the wheel (e.g. to pause a tour) */
  onUserCamera: (() => void)[] = [];
  private zoomGoal = 0; // camera distance the wheel zoom eases to (0 = none)
  private zoomAnchor = new THREE.Vector3();
  private zoomRestore = 0;
  private lastT = 0;
  private flight: { t0: number; ms: number; tgt0: THREE.Vector3; tgt1: THREE.Vector3; dir0: THREE.Vector3; dir1: THREE.Vector3; len0: number; len1: number; lift: number; damping: boolean } | null = null;

  private onWheel(e: WheelEvent) {
    if (!this.controls.enabled) return;
    e.preventDefault();
    // the controls' own (instant) wheel zoom is skipped for this event; pinch zoom is untouched
    // (a timeout, not a microtask: microtasks run between the listeners of one event)
    this.controls.enableZoom = false;
    clearTimeout(this.zoomRestore);
    this.zoomRestore = window.setTimeout(() => { this.controls.enableZoom = true; }, 0);
    if (this.flight) this.endFlight();
    this.killInertia(); // a rotate or pan fling would keep turning against the zoom
    const px = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
    // a trackpad pinch arrives as ctrl+wheel with small deltas: about 3x stronger, as the controls did before
    const dy = Math.max(-240, Math.min(240, e.deltaY * px * (e.ctrlKey ? 3.2 : 1)));
    const d = this.zoomGoal || this.distance();
    this.zoomGoal = THREE.MathUtils.clamp(d * Math.exp(dy * 0.0016), this.controls.minDistance, this.controls.maxDistance);
    // zoom in toward the point under the cursor; zoom out around the orbit target (at low pitch the point under the
    // cursor can be far away near the horizon, and scaling away from it would throw the view off the map)
    this.zoomAnchor.copy(dy < 0 ? this.groundAt(e.clientX, e.clientY) ?? this.controls.target : this.controls.target);
    for (const f of this.onUserCamera) f();
  }

  /** Drop the controls' leftover pan/rotate/zoom inertia, so a fly-to or zoom ease does not get it applied at once. */
  private killInertia() {
    const c = this.controls as unknown as { _panOffset?: THREE.Vector3; _sphericalDelta?: { set(a: number, b: number, c: number): void }; _scale?: number };
    c._panOffset?.set(0, 0, 0);
    c._sphericalDelta?.set(0, 0, 0);
    if (c._scale !== undefined) c._scale = 1;
  }

  /** Move the orbit target along the view ray onto the ground (what is on screen does not change). */
  private targetToGround() {
    const tg = this.controls.target, cam = this.camera.position;
    const dir = tg.clone().sub(cam).normalize();
    if (dir.y > -0.05) return; // looking almost level: leave it
    for (let k = 0; k < 4; k++) {
      const gy = this.groundY(tg.x, tg.z);
      if (gy === null || Math.abs(tg.y - gy) < 0.003) break;
      const step = (tg.y - gy) / -dir.y;
      const nd = tg.distanceTo(cam) + step;
      if (nd < this.controls.minDistance || nd > this.controls.maxDistance) break;
      tg.addScaledVector(dir, step);
    }
  }

  /** Eased zoom: a scaling of camera and target around the anchor, so the point under the cursor stays put. */
  private stepZoom(dt: number) {
    if (!this.zoomGoal) return;
    const d = this.distance();
    let nd = d + (this.zoomGoal - d) * (1 - Math.exp(-dt / 110));
    if (Math.abs(this.zoomGoal - nd) < d * 0.002) { nd = this.zoomGoal; this.zoomGoal = 0; }
    const s = nd / d, a = this.zoomAnchor;
    this.camera.position.sub(a).multiplyScalar(s).add(a);
    this.controls.target.sub(a).multiplyScalar(s).add(a);
    // while the ease runs the target may float off the ground (followGround waits, so the point under the cursor stays
    // put); at the end it goes back onto the ground along the view ray, which leaves the picture unchanged
    if (!this.zoomGoal) this.targetToGround();
  }

  /** Fly to a target and camera position. Long hops arc out (zoom out, travel, zoom in); short ones just ease. */
  private animateTo(endTgt: THREE.Vector3, endPos: THREE.Vector3, ms: number) {
    this.zoomGoal = 0;
    const tgt0 = this.controls.target.clone();
    const off0 = this.camera.position.clone().sub(tgt0), off1 = endPos.clone().sub(endTgt);
    const len0 = off0.length(), len1 = off1.length();
    const travel = Math.hypot(endTgt.x - tgt0.x, endTgt.z - tgt0.z);
    const dRef = Math.max(len0, len1);
    const lift = travel > dRef * 0.6 ? Math.max(0, Math.min(this.controls.maxDistance - dRef, travel * 0.55)) : 0;
    const dur = lift > 0 ? Math.min(2600, ms * (1 + 0.45 * Math.log2(1 + travel / dRef))) : ms;
    const damping = this.flight ? this.flight.damping : this.controls.enableDamping;
    this.flight = { t0: -1, ms: dur, tgt0, tgt1: endTgt.clone(), dir0: off0.normalize(), dir1: off1.normalize(), len0, len1, lift, damping };
    // no inertia fighting the flight: drop what a fling left (else the controls apply it in one frame) and stop damping
    this.killInertia();
    this.controls.enableDamping = false;
    this.animating = true;
  }

  /** Stop a running fly-to or zoom ease (a tour, a reset or the minimap takes the camera). */
  cancelCamera() { if (this.zoomGoal) { this.zoomGoal = 0; this.targetToGround(); } this.endFlight(); }

  /** True while a fly-to runs. */
  get flying(): boolean { return this.flight !== null; }
  /** No fly-to, zoom ease or tour moves the camera. */
  get settled(): boolean { return !this.flight && !this.zoomGoal && !this.animating; }

  /** Fly (arc for long hops) to an exact target and camera position, e.g. the first pose of a tour. */
  flyToPose(tgt: THREE.Vector3, cam: THREE.Vector3, ms = 900) { this.animateTo(tgt, cam, ms); }

  private endFlight() {
    if (!this.flight) return;
    this.controls.enableDamping = this.flight.damping;
    this.flight = null;
    this.animating = false;
  }

  private stepFlight(time: number) {
    const fl = this.flight;
    if (!fl) return;
    if (fl.t0 < 0) fl.t0 = time;
    const f = Math.min(1, (time - fl.t0) / fl.ms);
    const e = f < 0.5 ? 4 * f * f * f : 1 - Math.pow(-2 * f + 2, 3) / 2;
    this.controls.target.lerpVectors(fl.tgt0, fl.tgt1, e);
    const dir = fl.dir0.clone().lerp(fl.dir1, e).normalize();
    const len = fl.len0 + (fl.len1 - fl.len0) * e + fl.lift * Math.sin(Math.PI * f);
    this.camera.position.copy(this.controls.target).addScaledVector(dir, len);
    if (f >= 1) this.endFlight();
  }

  placeOutline(which: "hover" | "pin", i: number) {
    const u = which === "hover" ? this.surface.uHover : this.surface.uPin;
    if (i < 0) u.value.set(99999, 99999);
    else u.value.set(this.hexes.cols.q[i], this.hexes.cols.r[i]);
  }

  /** Data layers are drawn over the natural ground colour with this opacity (times overlayStrength). */
  setLayer(layer: Layer, alpha: number) {
    this.layer = layer;
    this.layerAlpha = alpha;
    this.surface.uOverlay.value = alpha * this.overlayStrength;
    // the terrain layer leaves water alone (lakes are real geography); data layers tint it lightly
    this.surface.uWaterOverlay.value = alpha < 0.5 ? 0 : 0.55;
    this.recolor();
  }

  setOverlayStrength(v: number) {
    this.overlayStrength = v;
    this.surface.uOverlay.value = this.layerAlpha * v;
    this.applySplit();
  }

  /** Shader switches: canton/national borders, Röstigraben, hex grid strength. */
  setSurfaceFlags(borders: boolean, rosti: boolean, grid: number) {
    const f = this.surface.uFlags.value;
    f.x = borders ? 1 : 0; f.y = rosti ? 1 : 0; f.z = grid;
  }

  /** Width of the map in CSS px (the divider of the compare mode is placed in it). */
  get width(): number { return this.container.clientWidth; }

  /** Compare two lenses: `layer` right of the divider at CSS x (null ends the split). */
  setSplit(layer: Layer | null, alpha = 0.72, x = 0) {
    this.split = layer ? { layer, alpha, x } : null;
    if (layer) this.recolorB();
    this.applySplit();
  }
  /** Move the divider (CSS px from the left of the map). */
  setSplitX(x: number) { if (this.split) { this.split.x = x; this.applySplit(); } }
  private applySplit() {
    const u = this.surface.uSplit.value, sp = this.split;
    if (!sp) { u.y = 0; return; }
    u.set(sp.x * this.renderer.getPixelRatio(), 1, sp.alpha * this.overlayStrength, sp.alpha < 0.5 ? 0 : 0.55);
  }
  private recolorB() {
    const sp = this.split;
    if (!sp) return;
    const c = new THREE.Color(), rgb = { r: 0, g: 0, b: 0 };
    for (let i = 0; i < this.hexes.count; i++) {
      sp.layer.color(i, c);
      c.getRGB(rgb, THREE.SRGBColorSpace);
      const k = this.hexTexel(i) * 4;
      this.hexColB[k] = Math.round(Math.min(1, Math.max(0, rgb.r)) * 255);
      this.hexColB[k + 1] = Math.round(Math.min(1, Math.max(0, rgb.g)) * 255);
      this.hexColB[k + 2] = Math.round(Math.min(1, Math.max(0, rgb.b)) * 255);
      this.hexColB[k + 3] = this.hexCol[k + 3];
    }
    this.surface.uHexColB.value.needsUpdate = true;
  }

  recolor() {
    if (!this.layer) return;
    const c = new THREE.Color();
    const rgb = { r: 0, g: 0, b: 0 };
    for (let i = 0; i < this.hexes.count; i++) {
      this.layer.color(i, c);
      c.getRGB(rgb, THREE.SRGBColorSpace);
      const k = this.hexTexel(i) * 4;
      this.hexCol[k] = Math.round(Math.min(1, Math.max(0, rgb.r)) * 255);
      this.hexCol[k + 1] = Math.round(Math.min(1, Math.max(0, rgb.g)) * 255);
      this.hexCol[k + 2] = Math.round(Math.min(1, Math.max(0, rgb.b)) * 255);
      this.hexAttr[k + 2] = this.revealed[i] ? 255 : 0;
    }
    this.surface.uFlags.value.w = this.fog ? 1 : 0;
    this.surface.uHexCol.value.needsUpdate = true;
    this.surface.uHexAttr.value.needsUpdate = true;
  }

  reveal(i: number, radius: number) {
    const q0 = this.hexes.cols.q[i], r0 = this.hexes.cols.r[i];
    for (let dq = -radius; dq <= radius; dq++)
      for (let dr = Math.max(-radius, -dq - radius); dr <= Math.min(radius, -dq + radius); dr++) {
        const j = this.geo.find(q0 + dq, r0 + dr);
        if (j >= 0) this.revealed[j] = 1;
      }
  }

  /** Screen-space line segments. draped = positions are (x, true height km, z) inside the relief group. */
  setOverlay(name: string, positions: ArrayLike<number>, colors: ArrayLike<number>, widthPx: number, opts: { opacity?: number; draped?: boolean; bias?: number; cull?: boolean; dashed?: boolean } = {}) {
    this.removeOverlay(name);
    if (!positions.length) return;
    const g = new LineSegmentsGeometry();
    g.setPositions(positions as number[]);
    g.setColors(colors as number[]);
    const opacity = opts.opacity ?? 1;
    const m = new LineMaterial({ linewidth: widthPx, vertexColors: true, transparent: opacity < 1, opacity, worldUnits: false });
    m.userData.baseWidth = widthPx;
    m.resolution.set(this.container.clientWidth, this.container.clientHeight);
    if (opts.bias) depthBias(m, opts.bias);
    this.lineMaterials.push(m);
    const l = new LineSegments2(g, m);
    if (opts.dashed) { m.dashed = true; m.userData.dashed = true; l.computeLineDistances(); } // dash length follows the zoom (lineScale)
    l.renderOrder = 5;
    l.frustumCulled = opts.cull ?? false;
    this.overlays.set(name, l);
    (opts.draped ? this.relief : this.scene).add(l);
  }

  addObject(name: string, obj: THREE.Object3D, draped = false) {
    this.removeOverlay(name);
    this.overlays.set(name, obj);
    (draped ? this.relief : this.scene).add(obj);
  }

  getObject(name: string) { return this.overlays.get(name); }

  removeOverlay(name: string) {
    const o = this.overlays.get(name);
    if (!o) return;
    o.parent?.remove(o);
    o.traverse((x) => {
      const anyx = x as THREE.Mesh;
      anyx.geometry?.dispose?.();
      const mm = anyx.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mm)) mm.forEach((q) => q.dispose()); else mm?.dispose?.();
      if (mm && (mm as LineMaterial).isLineMaterial) this.lineMaterials = this.lineMaterials.filter((q) => q !== mm);
    });
    this.overlays.delete(name);
  }

  private links = new Map<string, string[]>();
  linkOverlay(parent: string, child: string) {
    this.links.set(parent, [...(this.links.get(parent) ?? []), child]);
  }

  setVisible(name: string, v: boolean) {
    const o = this.overlays.get(name);
    if (o) o.visible = v;
    for (const ch of this.links.get(name) ?? []) this.setVisible(ch, v);
  }

  /** World point under a screen position (on the relief), or null. */
  groundAt(clientX: number, clientY: number): THREE.Vector3 | null {
    const r = this.renderer.domElement.getBoundingClientRect();
    const p = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(p, this.camera);
    return this.terrain.raycast(this.ray.ray, this.exag);
  }

  pick(clientX: number, clientY: number): number {
    const hit = this.groundAt(clientX, clientY);
    return hit ? this.geo.locate(hit.x, hit.z) : -1;
  }

  /** Project a world point to CSS pixels; null if behind the camera. */
  project(x: number, y: number, z: number): [number, number] | null {
    const v = new THREE.Vector3(x, y, z).project(this.camera);
    if (v.z > 1) return null;
    return [((v.x + 1) / 2) * this.container.clientWidth, ((1 - v.y) / 2) * this.container.clientHeight];
  }

  distance(): number {
    return this.camera.position.distanceTo(this.controls.target);
  }

  /** Surface height (km, exaggerated) at world x/z, from the finest loaded relief tile. */
  groundY(x: number, z: number): number | null {
    const h = this.terrain.heightAt(x, z);
    return h === null ? null : (h / 1000) * this.exag;
  }

  /** Keep the orbit pivot on the ground and the camera above it. */
  private followGround() {
    const tg = this.controls.target, cam = this.camera.position;
    if (!this.animating && !this.zoomGoal) {
      const gy = this.groundY(tg.x, tg.z);
      if (gy !== null) {
        const dy = (gy - tg.y) * 0.12;
        if (Math.abs(dy) > 1e-4) { tg.y += dy; cam.y += dy; }
      }
    }
    const cy = this.groundY(cam.x, cam.z);
    // while a fly-to or tour drives the camera it keeps its own clearance; only stop it from going underground
    const clear = this.animating ? 0.12 : Math.max(0.12, this.distance() * 0.04);
    if (cy !== null && cam.y < cy + clear) cam.y = cy + clear;
  }

  /** Fog, near and far planes scale with the camera distance (from 1 km city views to the whole country). */
  private depthRange() {
    const fog = this.scene.fog as THREE.Fog;
    const d = this.distance();
    const k = COMPACT.matches ? Math.max(1, d / DESKTOP_DIST) : 1;
    fog.near = Math.max(420 * k, d * 1.25 + 25);
    fog.far = Math.max(900 * k, d * 2.7 + 220);
    if (d < 150) { fog.near = d * 2.2 + 12; fog.far = d * 9 + 120; }
    const near = Math.max(0.004, d / 300);
    const far = fog.far * 1.3;
    if (near !== this.camera.near || far !== this.camera.far) {
      this.camera.near = near; this.camera.far = far; this.camera.updateProjectionMatrix();
    }
    const bg = this.surface.uBg.value;
    bg.copy(this.scene.background as THREE.Color);
  }

  /** true while the real sun lights the map (its height is stretched by the relief exaggeration, see applySun) */
  get realSunOn(): boolean { return this.realSun !== null; }

  /** Step 3: light the map with the real sun (null = the fixed map light from the west-south-west). */
  setSunLight(l: { dir: [number, number, number]; intensity: number; color: [number, number, number]; sky: number; elevation: number } | null) {
    this.realSun = l;
    this.applySun();
    this.applySky(l ? l.elevation : null);
  }

  /** Sky colours: a fixed soft day sky for the map light, or by the real sun's elevation (night, dusk, day). */
  private applySky(elevation: number | null) {
    const u = this.skyU;
    if (elevation === null) {
      u.uHorizon.value.copy(MAP_SKY.horizon); u.uZenith.value.copy(MAP_SKY.zenith); u.uGlow.value.setRGB(0, 0, 0);
    } else {
      const e = Math.max(SKY_STOPS[0][0], Math.min(90, elevation));
      let k = 0;
      while (k < SKY_STOPS.length - 2 && e > SKY_STOPS[k + 1][0]) k++;
      const [e0, h0, z0] = SKY_STOPS[k], [e1, h1, z1] = SKY_STOPS[k + 1];
      const f = Math.min(1, Math.max(0, (e - e0) / (e1 - e0)));
      u.uHorizon.value.set(h0).lerp(new THREE.Color(h1), f);
      u.uZenith.value.set(z0).lerp(new THREE.Color(z1), f);
      const g = Math.max(0, Math.min(1, (elevation + 3) / 6));
      u.uGlow.value.setRGB(1, 0.85, 0.6).multiplyScalar(g);
      u.uSunDir.value.set(this.realSun!.dir[0], this.realSun!.dir[1], this.realSun!.dir[2]).normalize();
    }
    (this.scene.fog as THREE.Fog).color.copy(u.uHorizon.value);
    this.surface.uSkyHorizon.value.copy(u.uHorizon.value);
    this.surface.uSkyGround.value.copy(u.uGround.value);
    this.surface.uSkyZenith.value.copy(u.uZenith.value);
    this.surface.uSkyGlow.value.copy(u.uGlow.value);
    this.surface.uSkySunDir.value.copy(u.uSunDir.value);
  }

  private applySun() {
    const l = this.realSun;
    if (!l) {
      this.sunDir.copy(SUN_DIR);
      this.sun.intensity = 2.6; this.sun.color.set("#fff3dc"); this.hemi.intensity = 1.05;
      return;
    }
    // the relief is drawn exag times higher: stretch the sun's height the same way, so shadows and the line between
    // lit and unlit slopes fall where they would on the real relief
    this.sunDir.set(l.dir[0], l.dir[1] * this.exag, l.dir[2]).normalize();
    this.sun.intensity = l.intensity; this.sun.color.setRGB(l.color[0], l.color[1], l.color[2]); this.hemi.intensity = l.sky;
  }

  /** Shadow box follows the view: tight around the orbit target when close, the whole country when far. */
  private fitShadow() {
    const d = this.distance();
    const half = Math.min(260, Math.max(4, d * 1.15));
    const tg = this.controls.target;
    this.sun.target.position.copy(tg);
    this.sun.position.copy(tg).addScaledVector(this.sunDir, half * 3 + 20);
    if (!this.sun.castShadow) return;
    const sc = this.sun.shadow.camera;
    if (sc.right !== half) {
      sc.left = -half; sc.right = half; sc.top = half; sc.bottom = -half;
      sc.near = 1; sc.far = half * 6 + 60;
      sc.updateProjectionMatrix();
    }
    this.sun.shadow.normalBias = half * 0.0009;
  }

  private resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.iconScale = COMPACT.matches ? Math.min(1, Math.max(0.45, w / h / (1600 / 960))) : 1;
    for (const m of this.lineMaterials) m.resolution.set(w, h);
  }

  /** Screen-space line widths: thinner at country scale (and on phones), a bit bolder up close. */
  private lineScale() {
    const f = Math.min(1.25, Math.max(0.55, Math.pow(350 / this.distance(), 0.35))) * (COMPACT.matches ? 0.8 : 1);
    // km; stepped in powers of two so the dash pattern stays fixed to the track while zooming (no shimmer)
    const dash = 0.04 * 2 ** Math.round(Math.log2(Math.max(0.04, this.distance() * 0.006) / 0.04));
    for (const m of this.lineMaterials) {
      m.linewidth = m.userData.baseWidth * f;
      if (m.userData.dashed) { m.dashSize = dash; m.gapSize = dash * 0.8; }
    }
  }

  /** true while something covers the whole map (the Almanac sheet on phones): skip drawing */
  paused = false;

  private frame(time: number) {
    if (this.paused) return;
    const t0 = performance.now();
    const dt = this.lastT ? Math.min(100, time - this.lastT) : 16;
    this.lastT = time;
    this.stepFlight(time);
    this.stepZoom(dt);
    this.controls.update();
    for (const f of this.beforeRender) f(time);
    this.lineScale();
    this.followGround();
    this.depthRange();
    this.camera.updateMatrixWorld();
    this.terrain.update(this.camera, this.exag, this.container.clientHeight);
    this.fitShadow();
    this.skyDome.position.copy(this.camera.position);
    this.renderer.render(this.scene, this.camera);
    for (const f of this.onFrame) f();
    this.frameMs = performance.now() - t0;
  }
}
