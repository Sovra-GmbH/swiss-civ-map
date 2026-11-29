// Step 1: scripted camera tours (public/data/tours.json, built from swissNAMES3D + the hex language regions by
// pipeline/build_tours.py). The camera flies a centripetal Catmull-Rom spline through the stops, looking along
// the direction of travel; it never goes below the relief (ground height + clearance at the camera position).
import * as THREE from "three";
import { LOW_POWER, type HexMap } from "./map";

export interface TourStop { e: number; n: number; h: number; name: string }
export interface TourData { id: string; source: string; stops: TourStop[] }
export interface TourStyle {
  /** camera distance from the moving target (km) and polar angle from vertical (rad) */
  dist: number; polar: number;
  /** travel speed along the path (km/s) and pause at named stops (ms) */
  speed: number; dwell: number;
}

export const TOUR_STYLE: Record<string, TourStyle> = {
  gotthard: { dist: 13, polar: 1.08, speed: 4.2, dwell: 900 },
  lakes: { dist: 20, polar: 1.0, speed: 7.5, dwell: 1100 },
  rostigraben: { dist: 26, polar: 0.95, speed: 6.0, dwell: 700 },
};

interface Seg { a: THREE.Vector3; b: THREE.Vector3; c: THREE.Vector3; d: THREE.Vector3; len: number; t0: number; t1: number; name: string; next: string; legStart: boolean; legEnd: boolean }

const world = (e: number, n: number, h: number) => new THREE.Vector3((e - 2600000) / 1000, h / 1000, -(n - 1200000) / 1000);

/** Centripetal Catmull-Rom point between p1 and p2 at u in [0, 1]. */
function catmull(p0: THREE.Vector3, p1: THREE.Vector3, p2: THREE.Vector3, p3: THREE.Vector3, u: number, out: THREE.Vector3) {
  const a = 0.5;
  const t0 = 0;
  const t1 = t0 + Math.pow(p0.distanceTo(p1) || 1e-4, a);
  const t2 = t1 + Math.pow(p1.distanceTo(p2) || 1e-4, a);
  const t3 = t2 + Math.pow(p2.distanceTo(p3) || 1e-4, a);
  const t = t1 + (t2 - t1) * u;
  const A1 = p0.clone().multiplyScalar((t1 - t) / (t1 - t0)).addScaledVector(p1, (t - t0) / (t1 - t0));
  const A2 = p1.clone().multiplyScalar((t2 - t) / (t2 - t1)).addScaledVector(p2, (t - t1) / (t2 - t1));
  const A3 = p2.clone().multiplyScalar((t3 - t) / (t3 - t2)).addScaledVector(p3, (t - t2) / (t3 - t2));
  const B1 = A1.multiplyScalar((t2 - t) / (t2 - t0)).addScaledVector(A2, (t - t0) / (t2 - t0));
  const B2 = A2.clone().multiplyScalar((t3 - t) / (t3 - t1)).addScaledVector(A3, (t - t1) / (t3 - t1));
  return out.copy(B1.multiplyScalar((t2 - t) / (t2 - t1)).addScaledVector(B2, (t - t1) / (t2 - t1)));
}

export class TourPlayer {
  tour: TourData | null = null;
  style: TourStyle | null = null;
  playing = false;
  /** elapsed tour time (ms) and total duration */
  t = 0;
  total = 0;
  private segs: Seg[] = [];
  private last = 0;
  private heading = new THREE.Vector3(0, 0, -1);
  private blend = 0; // 0..1 ease-in from the current camera when (re)starting
  private introMs = 1200;
  private hop = 0; // extra height (km) of the fly-in arc
  private ty: number | null = null; // smoothed target height (km): the camera does not copy every bump of the ground
  private fromTgt = new THREE.Vector3();
  private fromCam = new THREE.Vector3();
  onChange: (() => void)[] = [];

  constructor(private map: HexMap, readonly tours: TourData[]) {
    map.beforeRender.push((time) => this.frame(time)); // vsync timestamps, before the frame is drawn
  }

  /** Name of the nearer named stop: the segment's start for its first half, the next stop after that. */
  get stopName(): string {
    const s = this.segAt(this.t);
    if (!s) return "";
    const u = (this.t - s.t0) / Math.max(1, s.t1 - s.t0);
    return (u < 0.5 ? s.name || s.next : s.next || s.name) ?? "";
  }

  get progress(): number { return this.total ? Math.min(1, this.t / this.total) : 0; }

  /** True while the camera is still easing from where it was onto the tour path. */
  get blending(): boolean { return this.playing && this.blend < 1; }

  /** Prepare a tour (positions only; no camera change until play). */
  load(id: string): boolean {
    const tour = this.tours.find((t) => t.id === id);
    if (!tour) return false;
    const base = TOUR_STYLE[id] ?? TOUR_STYLE.lakes;
    // phones: a higher camera (coarser relief tiles) and a faster path
    this.style = LOW_POWER ? { ...base, dist: base.dist * 1.25, speed: base.speed * 1.4, dwell: base.dwell * 0.6 } : base;
    this.tour = tour;
    const pts = tour.stops.map((s) => world(s.e, s.n, s.h));
    const P = [pts[0].clone().multiplyScalar(2).sub(pts[1]), ...pts, pts[pts.length - 1].clone().multiplyScalar(2).sub(pts[pts.length - 2])];
    this.segs = [];
    let t = 0;
    for (let k = 1; k < P.length - 2; k++) {
      const a = P[k - 1], b = P[k], c = P[k + 1], d = P[k + 2];
      // arc length by sampling (horizontal km)
      let len = 0;
      const prev = b.clone(), cur = new THREE.Vector3();
      for (let s = 1; s <= 16; s++) { catmull(a, b, c, d, s / 16, cur); len += Math.hypot(cur.x - prev.x, cur.z - prev.z); prev.copy(cur); }
      const name = tour.stops[k - 1].name;
      // pause only where the stop name changes (the Röstigraben path has many unnamed / repeated points)
      const nextName = tour.stops[k]?.name;
      const dwellHere = k === 1 || (name && name !== tour.stops[k - 2]?.name) ? this.style.dwell : 0;
      const dur = Math.max(1200, (len / this.style.speed) * 1000);
      this.segs.push({ a, b, c, d, len, t0: t + dwellHere, t1: t + dwellHere + dur, name: name || "", next: nextName || name || "", legStart: dwellHere > 0, legEnd: false });
      t += dwellHere + dur;
    }
    // a "leg" runs between two pauses: the camera only slows down at its ends, not at every path point
    this.segs.forEach((sg, k) => { sg.legEnd = k === this.segs.length - 1 || this.segs[k + 1].legStart; });
    this.total = t + this.style.dwell;
    this.t = 0;
    return true;
  }

  play() {
    if (!this.tour) return;
    // a running zoom ease or fly-to would keep its own goal under the tour and pull the camera away when it pauses
    this.map.cancelCamera();
    this.waitFly = false;
    if (this.t >= this.total) this.t = 0;
    this.playing = true;
    this.last = -1; // set from the next frame's timestamp
    this.blend = 0;
    this.fromTgt.copy(this.map.controls.target);
    this.fromCam.copy(this.map.camera.position);
    // the further the camera is from the path, the longer (and gentler) the fly-in: 1.2 s + 10 ms per km, at most 4.7 s
    this.ty = null;
    const { C } = this.pose(true);
    const far = this.fromCam.distanceTo(C);
    this.introMs = 1200 + Math.min(3500, far * 10);
    // the fly-in arcs up so the straight line between the two cameras cannot cut through the mountains
    let peak = 0;
    for (let k = 1; k < 16; k++) {
      const x = this.fromCam.x + (C.x - this.fromCam.x) * (k / 16), z = this.fromCam.z + (C.z - this.fromCam.z) * (k / 16);
      const g = this.map.groundY(x, z);
      const lineY = this.fromCam.y + (C.y - this.fromCam.y) * (k / 16);
      if (g !== null) peak = Math.max(peak, g + Math.max(0.5, this.style!.dist * 0.06) - lineY);
    }
    this.hop = Math.max(0, peak) + Math.min(20, far * 0.08);
    // from far away (another region, the whole country): the map's curved fly-to (zoom out, travel, zoom in) to the
    // tour's first pose, like search and place select; the tour's own glide then only covers the last metres
    if (far > Math.max(25, this.style!.dist * 3)) {
      const { T } = this.pose(true);
      this.map.flyToPose(T, C, 1100);
      this.waitFly = true;
      this.emit();
      return;
    }
    // MapControls inertia from a drag would otherwise keep nudging the camera after the tour takes over
    this.map.controls.enableDamping = false;
    this.map.animating = true; // the map stops pulling the orbit target to the ground on its own
    this.emit();
  }

  /** true while the map's fly-to brings the camera to the tour's first pose */
  private waitFly = false;

  pause() {
    if (!this.playing) return;
    if (this.waitFly) { this.waitFly = false; this.map.cancelCamera(); }
    this.playing = false;
    this.map.animating = false;
    this.map.controls.enableDamping = true;
    this.emit();
  }

  stop() {
    if (this.waitFly) { this.waitFly = false; this.map.cancelCamera(); }
    this.playing = false;
    this.map.animating = false;
    this.map.controls.enableDamping = true;
    this.tour = null;
    this.style = null;
    this.t = 0;
    this.emit();
  }

  /** Jump to a fraction of the tour (0..1) and place the camera there (used by tests/screenshots). */
  seek(f: number) {
    this.t = Math.max(0, Math.min(1, f)) * this.total;
    this.blend = 1;
    this.ty = null;
    this.place(true);
    this.emit();
  }

  private emit() { for (const f of this.onChange) f(); }

  private segAt(t: number): Seg | null {
    if (!this.segs.length) return null;
    for (const s of this.segs) if (t <= s.t1) return s;
    return this.segs[this.segs.length - 1];
  }

  /** Target point on the path at time t (km world, true height in km in y). */
  private targetAt(t: number, out: THREE.Vector3): THREE.Vector3 {
    const s = this.segAt(t)!;
    let u = (t - s.t0) / (s.t1 - s.t0);
    u = Math.min(1, Math.max(0, u));
    // ease in at the start of a leg and out at its end; constant speed through the path points in between
    if (s.legStart && s.legEnd) u = u * u * (3 - 2 * u);
    else if (s.legStart) u = u * u * (2 - u);
    else if (s.legEnd) u = u * (1 + u - u * u);
    return catmull(s.a, s.b, s.c, s.d, u, out);
  }

  private frame(now: number) {
    if (!this.playing || !this.tour) return;
    if (this.waitFly) {
      if (this.map.flying) return;
      // arrived (or the flight was cut short): take the camera over with a short glide from wherever it is now
      this.waitFly = false;
      this.fromTgt.copy(this.map.controls.target);
      this.fromCam.copy(this.map.camera.position);
      this.blend = 0; this.introMs = 500; this.hop = 0; this.last = -1;
      this.map.controls.enableDamping = false;
      this.map.animating = true;
      return;
    }
    const dt = this.last < 0 ? 16.7 : Math.min(100, now - this.last); // a stalled frame does not jump the tour
    this.last = now;
    // the tour clock waits for the fly-in, so the first stop (and its pause) is really shown
    if (this.blend >= 1) this.t += dt;
    this.blend = Math.min(1, this.blend + dt / this.introMs);
    this.lastDt = dt;
    this.place(false);
    if (this.t >= this.total) { this.t = this.total; this.pause(); }
    this.emit();
  }

  private lastDt = 16;

  private place(snap: boolean) {
    const { T, C } = this.pose(snap);
    if (this.blend < 1 && !snap) {
      // smootherstep (zero velocity and acceleration at both ends) from the old camera onto the path, on an arc
      const b = this.blend, k = b * b * b * (b * (b * 6 - 15) + 10);
      T.lerpVectors(this.fromTgt, T, k);
      C.lerpVectors(this.fromCam, C, k);
      C.y += this.hop * 4 * k * (1 - k);
      this.clear(C, T);
    }
    this.map.controls.target.copy(T);
    this.map.camera.position.copy(C);
  }

  /** Never inside the relief: the line of sight at 0 %, 25 % and 50 % of the way to the target stays above the
   *  ground + a clearance (smaller towards the target). Raising the camera by D raises that point by (1 - f) * D. */
  private clear(C: THREE.Vector3, T: THREE.Vector3) {
    const clear = Math.max(0.35, this.style!.dist * 0.06);
    for (const f of [0, 0.25, 0.5]) {
      const x = C.x + (T.x - C.x) * f, z = C.z + (T.z - C.z) * f;
      const g = this.map.groundY(x, z);
      if (g === null) continue;
      const y = C.y + (T.y - C.y) * f;
      const need = g + clear * (1 - f);
      if (y < need) C.y += (need - y) / (1 - f);
    }
  }

  /** Orbit target and camera on the path at the current time (heading is smoothed unless snap). */
  private pose(snap: boolean): { T: THREE.Vector3; C: THREE.Vector3 } {
    const st = this.style!;
    const map = this.map;
    const tgt = this.targetAt(this.t, new THREE.Vector3());
    const ahead = this.targetAt(Math.min(this.total, this.t + 2500), new THREE.Vector3());
    const behind = this.targetAt(Math.max(0, this.t - 2500), new THREE.Vector3());
    const dir = new THREE.Vector3(ahead.x - behind.x, 0, ahead.z - behind.z);
    if (dir.lengthSq() > 1e-6) {
      dir.normalize();
      if (snap) this.heading.copy(dir);
      else this.heading.lerp(dir, 0.035).normalize(); // slow turns
    }
    const e = map.exag;
    const gy = map.groundY(tgt.x, tgt.z) ?? tgt.y * e;
    // smoothed target height: follows the ground with a ~0.6 s time constant (never more than 0.3 km below it)
    if (snap || this.ty === null) this.ty = gy;
    else this.ty += (gy - this.ty) * (1 - Math.exp(-this.lastDt / 600));
    this.ty = Math.max(this.ty, gy - 0.3);
    const T = new THREE.Vector3(tgt.x, this.ty, tgt.z);
    const C = T.clone().addScaledVector(this.heading, -st.dist * Math.sin(st.polar));
    C.y += st.dist * Math.cos(st.polar);
    this.clear(C, T);
    return { T, C };
  }
}
