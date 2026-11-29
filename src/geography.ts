// Real geography from swissTLMRegio draped on the relief (pipeline/build_geo.py -> public/geo/geo.json):
// lake surfaces, rivers, motorways + main roads, and the real rail track coloured by GTFS trains/day.
import * as THREE from "three";
import { LOW_POWER, type HexMap } from "./map";
import { makeWaterMaterial } from "./surface";

interface GeoJson {
  lakes: [number, ...number[][]][];
  rivers: [number, number[]][];
  /** [kind, line, tunnel 0/1] */
  roads: [number, number[], number?][];
  /** [gauge, trains 2026, line, ref, tunnel 0/1]: ref = world.json railEdges index the count comes from, -2 - hex inside
   *  one hex, -1 abroad */
  rail: [number, number, number[], number?, number?, number?][];
  /** polish 9: named rail/road tunnels >= 10 km: [kind, name, km, E, N of the line middle, path E,N,...] (swissTLMRegio) */
  tunnels?: ["rail" | "road", string, number, number, number, number[]?][];
}

export interface Tunnel { kind: "rail" | "road"; name: string; km: number; x: number; z: number; path: [number, number][] }

/** Trains per day for a rail run in some year: by railEdges index (ref >= 0) or, for track inside one hex, the busiest
 *  edge touching that hex (ref = -2 - hex). Return null when the year has no service data. */
export type RailTripsOf = ((ref: number, trips2026: number) => number) | null;

export interface GeographyHandle { lakes: number; segments: number; setRailYear: (tripsOf: RailTripsOf) => void; tunnels: Tunnel[]; tunnelDrawn: (i: number) => boolean }

/** Decode a delta-coded line (10 m units, height in m) to world xyz (km, true height). */
function decodeLine(d: number[]): Float32Array {
  const n = d.length / 3;
  const out = new Float32Array(n * 3);
  let x = 0, y = 0, h = 0;
  for (let k = 0; k < n; k++) {
    x += d[3 * k]; y += d[3 * k + 1]; h += d[3 * k + 2];
    out[3 * k] = x / 100; out[3 * k + 1] = h / 1000; out[3 * k + 2] = -y / 100;
  }
  return out;
}

function decodeRing(d: number[]): THREE.Vector2[] {
  const pts: THREE.Vector2[] = [];
  let x = 0, y = 0;
  for (let k = 0; k < d.length; k += 2) {
    x += d[k]; y += d[k + 1];
    pts.push(new THREE.Vector2(x / 100, -y / 100));
  }
  return pts;
}

/** Collects polylines into segment pairs for LineSegments2. */
class Segs {
  pos: number[] = [];
  col: number[] = [];
  add(p: Float32Array, c: THREE.Color) {
    for (let k = 0; k + 5 < p.length; k += 3) {
      this.pos.push(p[k], p[k + 1], p[k + 2], p[k + 3], p[k + 4], p[k + 5]);
      this.col.push(c.r, c.g, c.b, c.r, c.g, c.b);
    }
  }
}

export const RAIL_BANDS: { min: number; max: number; px: number }[] = [
  { min: 0, max: 0, px: 1.4 }, { min: 1, max: 59, px: 2 }, { min: 60, max: 149, px: 2.8 }, { min: 150, max: 399, px: 3.8 }, { min: 400, max: 1e9, px: 5.2 },
];

export async function buildGeography(map: HexMap): Promise<GeographyHandle> {
  const r = await fetch("geo/geo.json");
  if (!r.ok) throw new Error(`geo.json: HTTP ${r.status}`);
  const g = (await r.json()) as GeoJson;
  let segments = 0;

  // ---- lakes: flat water at the lake level, same hex/border shader as the ground
  const pos: number[] = [];
  const idx: number[] = [];
  for (const [level, ...rings] of g.lakes) {
    const contour = decodeRing(rings[0]);
    const holes = rings.slice(1).map(decodeRing);
    if (THREE.ShapeUtils.isClockWise(contour)) contour.reverse();
    holes.forEach((h) => { if (!THREE.ShapeUtils.isClockWise(h)) h.reverse(); });
    const tris = THREE.ShapeUtils.triangulateShape(contour, holes);
    const base = pos.length / 3;
    const y = level / 1000 + 0.0015;
    for (const v of [contour, ...holes].flat()) pos.push(v.x, y, v.y);
    const all = [contour, ...holes].flat();
    for (const t of tris) {
      // keep every triangle facing up (+y): in x/z, (b-a) x (c-a) must have a positive y component
      const a = all[t[0]], b = all[t[1]], cc = all[t[2]];
      const up = (b.y - a.y) * (cc.x - a.x) - (b.x - a.x) * (cc.y - a.y) > 0;
      if (up) idx.push(base + t[0], base + t[1], base + t[2]); else idx.push(base + t[0], base + t[2], base + t[1]);
    }
  }
  const lg = new THREE.BufferGeometry();
  lg.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  lg.setAttribute("normal", new THREE.Float32BufferAttribute(new Float32Array(pos.length).map((_, k) => (k % 3 === 1 ? 1 : 0)), 3));
  lg.setIndex(idx);
  const lakes = new THREE.Mesh(lg, makeWaterMaterial(map.surface));
  lakes.receiveShadow = true;
  lakes.renderOrder = 1;
  map.addObject("lakes", lakes, true);

  // ---- lines with two levels of detail: every 5th point (~500 m) for country-scale views as one object per
  // class, and the full 100 m lines in 40 km chunks (frustum-culled) for close views.
  interface Cat { parent: "water" | "roads" | "rail"; px: number; opacity: number; bias: number; maxDist: number; coarse: Segs; fine: Map<string, Segs>; dashed: boolean }
  const cats = new Map<string, Cat>();
  const cat = (name: string, parent: Cat["parent"], px: number, bias: number, maxDist = 1e9, opacity = 1, dashed = false) => {
    if (!cats.has(name)) cats.set(name, { parent, px, opacity, bias, maxDist, coarse: new Segs(), fine: new Map(), dashed });
    return cats.get(name)!;
  };
  const put = (k: Cat, p: Float32Array, c: THREE.Color) => {
    const n = p.length / 3;
    const keep: number[] = [];
    for (let i = 0; i < n; i += 5) keep.push(i);
    if (keep[keep.length - 1] !== n - 1) keep.push(n - 1);
    const q = new Float32Array(keep.length * 3);
    keep.forEach((i, j) => q.set(p.subarray(3 * i, 3 * i + 3), 3 * j));
    k.coarse.add(q, c);
    const cell = `${Math.floor(p[0] / 40)}_${Math.floor(p[2] / 40)}`;
    if (!k.fine.has(cell)) k.fine.set(cell, new Segs());
    k.fine.get(cell)!.add(p, c);
  };

  // rivers, by swissTLMRegio class (4 = largest)
  const river = new THREE.Color("#3b7bc4");
  const riverPx: Record<number, number> = { 4: 2.6, 5: 2.0, 6: 1.6, 7: 1.2 };
  const riverMax: Record<number, number> = { 6: 320, 7: 140 };
  for (const [k, d] of g.rivers) put(cat(`river${k}`, "water", riverPx[k] ?? 1, 0.00018, riverMax[k]), decodeLine(d), river);

  // roads: motorways, expressways, main roads; neutral greys, so roads never read as rail
  const roadTunnel = new THREE.Color("#7d7464");
  const roadCol: Record<number, THREE.Color> = { 1: new THREE.Color("#ece7dc"), 2: new THREE.Color("#ddd6c8"), 3: new THREE.Color("#cfc7b6") };
  const roadPx: Record<number, number> = { 1: 1.9, 2: 1.5, 3: 1.1 };
  const roadMax: Record<number, number> = { 2: 260, 3: 110 };
  for (const [k, d, tun] of g.roads) {
    if (LOW_POWER && k === 3) continue; // phones: motorways and expressways only
    // polish 9: road tunnels dashed, in a darker tone that stays visible on snow and rock (they run under the relief)
    if (tun) put(cat(`road${k}t`, "roads", roadPx[k], 0.0002, roadMax[k], 0.8, true), decodeLine(d), roadTunnel);
    else put(cat(`road${k}`, "roads", roadPx[k], 0.0002, roadMax[k], 0.85), decodeLine(d), roadCol[k]);
  }

  // rail: real track, width + colour by trains/day (same bands as before), narrow gauge tinted blue.
  // Built by a function so the time slider (step 2) can re-colour it for another timetable year.
  const lo = new THREE.Color("#4b3020"), hi = new THREE.Color("#ff9a1f"), narrow = new THREE.Color("#1f4f9a"), fun = new THREE.Color("#7b2fa8"), idle = new THREE.Color("#6d655a"), abroad = new THREE.Color("#3c3c3c"), nodata = new THREE.Color("#8a8f88");
  const railRuns = g.rail.map(([gauge, trips, d, ref, tun, tid]) => ({ gauge, trips, p: decodeLine(d), ref: ref ?? -1, tunnel: tun === 1, tid: tid ?? -1 }));
  const drawnTunnels = new Set<number>(); // named tunnels with track drawn in the current rail year
  const railCats = (tripsOf: RailTripsOf) => {
    const c = new THREE.Color();
    drawnTunnels.clear();
    // a named tunnel counts as in service that year when most of its pieces have train counts; then its few in-hex
    // portal pieces of a tunnel that is not yet in service are not drawn either
    const tot = new Map<number, number>(), live = new Map<number, number>();
    if (tripsOf) for (const r of railRuns) if (r.tid >= 0 && r.trips >= 0) {
      tot.set(r.tid, (tot.get(r.tid) ?? 0) + 1);
      if (tripsOf(r.ref, r.trips) >= 0) live.set(r.tid, (live.get(r.tid) ?? 0) + 1);
    }
    const inService = (tid: number) => !tripsOf || !tot.get(tid) || (live.get(tid) ?? 0) / tot.get(tid)! >= 0.5;
    for (const r of railRuns) {
      // abroad and years without service data keep the tunnel dashes too
      if (r.trips < 0) { put(r.tunnel ? cat("railAbroadT", "rail", 1.1, 0.00025, 1e9, 0.55, true) : cat("railAbroad", "rail", 1.1, 0.00025, 1e9, 0.8), r.p, abroad); if (r.tid >= 0) drawnTunnels.add(r.tid); continue; }
      if (!tripsOf) { put(r.tunnel ? cat("railNoDataT", "rail", 1.3, 0.00025, 1e9, 0.6, true) : cat("railNoData", "rail", 1.3, 0.00025, 1e9, 0.9), r.p, nodata); if (r.tid >= 0) drawnTunnels.add(r.tid); continue; } // year without service data
      const trips = tripsOf(r.ref, r.trips);
      if (trips < 0) continue; // track not in service yet that year (e.g. the Ceneri base tunnel before Dec 2020)
      if (r.tid >= 0 && !inService(r.tid)) continue;
      if (r.tid >= 0) drawnTunnels.add(r.tid);
      if (trips === 0) c.copy(idle);
      else if (r.gauge === 4) c.copy(fun);
      else c.copy(lo).lerp(hi, Math.min(1, Math.log10(trips) / Math.log10(1300)));
      if (r.gauge === 2 && trips > 0) c.lerp(narrow, 0.55);
      const b = RAIL_BANDS.findIndex((x) => trips >= x.min && trips <= x.max);
      // polish 9: tunnels dashed and faded (the track runs under the relief), same colour and width band
      if (r.tunnel) put(cat(`rail${b}t`, "rail", RAIL_BANDS[b].px, 0.00025, 1e9, 0.6, true), r.p, c);
      else put(cat(`rail${b}`, "rail", RAIL_BANDS[b].px, 0.00025), r.p, c);
    }
  };
  railCats((_ref, t) => t);

  for (const parent of ["rail", "water", "roads"]) map.addObject(parent, new THREE.Group());
  let lod: { name: string; k: Cat; fine: boolean }[] = [];
  const addCats = (only?: (name: string) => boolean) => {
    for (const [name, k] of cats) {
      if (only && !only(name)) continue;
      map.setOverlay(`${name}~c`, k.coarse.pos, k.coarse.col, k.px, { draped: true, bias: k.bias, opacity: k.opacity, dashed: k.dashed });
      lod.push({ name: `${name}~c`, k, fine: false });
      for (const [cell, f] of k.fine) {
        map.setOverlay(`${name}~f${cell}`, f.pos, f.col, k.px, { draped: true, bias: k.bias, opacity: k.opacity, cull: true, dashed: k.dashed });
        lod.push({ name: `${name}~f${cell}`, k, fine: true });
        segments += f.pos.length / 6;
      }
    }
  };
  addCats();
  const isRail = (name: string) => /^rail/.test(name);
  /** Step 2: re-colour the rail for another year (null = a year without service data: grey track). */
  const setRailYear = (tripsOf: RailTripsOf) => {
    for (const l of lod) if (isRail(l.name)) map.removeOverlay(l.name);
    lod = lod.filter((l) => !isRail(l.name));
    for (const name of [...cats.keys()]) if (isRail(name)) cats.delete(name);
    railCats(tripsOf);
    addCats(isRail);
  };
  const FINE_KM = LOW_POWER ? 45 : 75;
  map.onFrame.push(() => {
    const dist = map.distance();
    const fine = dist < FINE_KM;
    const parentOn: Record<string, boolean> = {};
    for (const p of ["rail", "water", "roads"]) parentOn[p] = map.getObject(p)?.visible ?? true;
    for (const l of lod) {
      const o = map.getObject(l.name);
      if (o) o.visible = parentOn[l.k.parent] && dist < l.k.maxDist && l.fine === fine;
    }
  });
  const tunnels: Tunnel[] = (g.tunnels ?? []).map(([kind, name, km, e, n, path]) => {
    const pts: [number, number][] = [];
    for (let k = 0; path && k + 1 < path.length; k += 2) pts.push([(path[k] - 2600000) / 1000, -(path[k + 1] - 1200000) / 1000]);
    return { kind, name, km, x: (e - 2600000) / 1000, z: -(n - 1200000) / 1000, path: pts };
  });
  return { lakes: g.lakes.length, segments, setRailYear, tunnels, tunnelDrawn: (i: number) => drawnTunnels.has(i) };
}
