// Hex geometry in world units (1 unit = 1 km). x = east, z = south (so north is -z), y = up.
import type { Hexes } from "./data";

export class HexGeo {
  readonly d: number; // flat-to-flat (km)
  readonly R: number; // circumradius (km)
  readonly x: Float32Array;
  readonly z: Float32Array;
  /** Relief height at the hex centre (km, times the vertical exaggeration). */
  readonly top: Float32Array;
  /** Relief height at the hex centre in metres (DEM, from terrain/hexelev.json). */
  readonly elevM: Float32Array;
  private index = new Map<number, number>();
  private ox: number;
  private oy: number;

  constructor(private h: Hexes, hexElev: number[], exag: number) {
    this.d = h.hexSize / 1000;
    this.R = this.d / Math.sqrt(3);
    const n = h.count;
    this.x = new Float32Array(n);
    this.z = new Float32Array(n);
    this.top = new Float32Array(n);
    this.elevM = Float32Array.from(hexElev);
    this.ox = (h.origin[0] - 2600000) / 1000;
    this.oy = (h.origin[1] - 1200000) / 1000;
    const c = h.cols;
    for (let i = 0; i < n; i++) {
      this.x[i] = this.ox + this.d * (c.q[i] + c.r[i] / 2);
      this.z[i] = -(this.oy + 1.5 * this.R * c.r[i]);
      this.index.set(HexGeo.key(c.q[i], c.r[i]), i);
    }
    this.setExag(exag);
  }

  setExag(e: number) {
    for (let i = 0; i < this.h.count; i++) this.top[i] = (this.elevM[i] / 1000) * e;
  }

  static key(q: number, r: number): number {
    return (q + 10000) * 20000 + (r + 10000);
  }

  find(q: number, r: number): number {
    return this.index.get(HexGeo.key(q, r)) ?? -1;
  }

  /** Hex index containing world x/z, or -1. */
  locate(x: number, z: number): number {
    const px = x - this.ox, py = -z - this.oy;
    const rf = py / (1.5 * this.R);
    const qf = px / this.d - rf / 2;
    const sf = -qf - rf;
    let q = Math.round(qf), r = Math.round(rf);
    const s = Math.round(sf);
    const dq = Math.abs(q - qf), dr = Math.abs(r - rf), ds = Math.abs(s - sf);
    if (dq > dr && dq > ds) q = -r - s; else if (dr > ds) r = -q - s;
    return this.find(q, r);
  }

  /** Axial neighbour offsets, k = 0..5 at angles 0°, 60°, ... 300° (east, NE, NW, W, SW, SE). */
  static readonly DIRS: [number, number][] = [[1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, -1]];

  neighbour(i: number, k: number): number {
    const [dq, dr] = HexGeo.DIRS[k];
    return this.find(this.h.cols.q[i] + dq, this.h.cols.r[i] + dr);
  }

  /** LV95 -> world */
  static toWorld(e: number, n: number): [number, number] {
    return [(e - 2600000) / 1000, -(n - 1200000) / 1000];
  }
}
