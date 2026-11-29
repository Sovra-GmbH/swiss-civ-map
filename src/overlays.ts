// Resource / wonder icons (sprites). Borders and the Röstigraben are drawn by the relief shader (surface.ts);
// rail, rivers, roads are real line geometry (geography.ts).
import * as THREE from "three";
import type { Hexes, World } from "./data";
import { HexGeo } from "./geo";
import type { HexMap } from "./map";

// ---------- icons (canvas-drawn so they don't depend on emoji fonts)
type Draw = (x: CanvasRenderingContext2D) => void;
const ICONS: Record<string, { bg: string; draw: Draw }> = {
  hydro: { bg: "#2f6fae", draw: (x) => { x.beginPath(); x.moveTo(32, 12); x.bezierCurveTo(44, 28, 46, 34, 46, 39); x.arc(32, 39, 14, 0, Math.PI); x.bezierCurveTo(18, 34, 20, 28, 32, 12); x.fill(); } },
  nuclear: { bg: "#e3b505", draw: (x) => { x.fillStyle = "#1b1b1b"; for (let k = 0; k < 3; k++) { const a = (k * 120 - 90) * Math.PI / 180; x.beginPath(); x.moveTo(32, 32); x.arc(32, 32, 19, a - 0.5, a + 0.5); x.fill(); } x.beginPath(); x.arc(32, 32, 4.5, 0, 7); x.fill(); } },
  wind: { bg: "#4aa3a2", draw: (x) => { x.lineWidth = 4; x.lineCap = "round"; x.beginPath(); x.moveTo(32, 32); x.lineTo(32, 54); x.stroke(); for (let k = 0; k < 3; k++) { const a = (k * 120 - 90) * Math.PI / 180; x.beginPath(); x.moveTo(32, 32); x.lineTo(32 + 18 * Math.cos(a), 32 + 18 * Math.sin(a)); x.stroke(); } } },
  cableway: { bg: "#7a5c99", draw: (x) => { x.lineWidth = 3; x.beginPath(); x.moveTo(10, 18); x.lineTo(54, 30); x.stroke(); x.beginPath(); x.moveTo(32, 24); x.lineTo(32, 32); x.stroke(); x.fillRect(22, 32, 20, 16); } },
  ski: { bg: "#5b7fa6", draw: (x) => { x.lineWidth = 3.5; x.lineCap = "round"; x.beginPath(); x.moveTo(16, 50); x.lineTo(48, 14); x.moveTo(26, 52); x.lineTo(54, 22); x.stroke(); x.beginPath(); x.moveTo(12, 44); x.lineTo(52, 44); x.stroke(); } },
  unesco_c: { bg: "#c8962e", draw: (x) => { x.beginPath(); x.moveTo(12, 24); x.lineTo(32, 12); x.lineTo(52, 24); x.fill(); for (const cx of [18, 29, 40]) x.fillRect(cx, 27, 6, 18); x.fillRect(12, 46, 40, 5); } },
  unesco_n: { bg: "#3f8f5a", draw: (x) => { x.beginPath(); x.moveTo(8, 50); x.lineTo(26, 18); x.lineTo(36, 34); x.lineTo(42, 26); x.lineTo(56, 50); x.fill(); x.fillStyle = "#2f6f45"; x.beginPath(); x.moveTo(26, 18); x.lineTo(21, 27); x.lineTo(31, 27); x.fill(); } },
  npark: { bg: "#2f7d32", draw: (x) => { x.beginPath(); x.moveTo(32, 10); x.lineTo(48, 34); x.lineTo(40, 34); x.lineTo(52, 48); x.lineTo(12, 48); x.lineTo(24, 34); x.lineTo(16, 34); x.fill(); x.fillRect(29, 48, 6, 8); } },
  ibex: { bg: "#8b6a43", draw: (x) => { x.lineWidth = 4.5; x.lineCap = "round"; x.beginPath(); x.arc(22, 34, 16, Math.PI * 1.1, Math.PI * 1.75); x.stroke(); x.beginPath(); x.arc(42, 34, 16, Math.PI * 1.25, Math.PI * 1.9); x.stroke(); x.beginPath(); x.ellipse(32, 44, 8, 10, 0, 0, 7); x.fill(); } },
};
const texCache = new Map<string, THREE.Texture>();
function iconTexture(kind: string): THREE.Texture {
  const hit = texCache.get(kind);
  if (hit) return hit;
  const cv = document.createElement("canvas");
  cv.width = cv.height = 64;
  const x = cv.getContext("2d")!;
  const ic = ICONS[kind];
  // hex badge
  x.beginPath();
  for (let k = 0; k < 6; k++) { const a = (90 + 60 * k) * Math.PI / 180; const px = 32 + 30 * Math.cos(a), py = 32 - 30 * Math.sin(a); k ? x.lineTo(px, py) : x.moveTo(px, py); }
  x.closePath();
  x.fillStyle = ic.bg; x.fill();
  x.lineWidth = 3; x.strokeStyle = "#f3e3b5"; x.stroke();
  x.fillStyle = "#fff"; x.strokeStyle = "#fff";
  ic.draw(x);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  texCache.set(kind, t);
  return t;
}

/** Pick one representative hex per cluster of hexes sharing a feature index (clusters = hexes within `km`). */
function clusterCentres(map: HexMap, idx: number[], km: number): Map<number, number[]> {
  const byFeat = new Map<number, number[]>();
  idx.forEach((f, i) => { if (f) { const a = byFeat.get(f) ?? []; a.push(i); byFeat.set(f, a); } });
  const out = new Map<number, number[]>();
  const g = map.geo;
  for (const [f, hs] of byFeat) {
    const reps: number[] = [];
    const left = new Set(hs);
    while (left.size) {
      const seed = left.values().next().value as number;
      const members = [...left].filter((j) => Math.hypot(g.x[j] - g.x[seed], g.z[j] - g.z[seed]) <= km);
      const mx = members.reduce((a, j) => a + g.x[j], 0) / members.length, mz = members.reduce((a, j) => a + g.z[j], 0) / members.length;
      reps.push(members.reduce((b, j) => (Math.hypot(g.x[j] - mx, g.z[j] - mz) < Math.hypot(g.x[b] - mx, g.z[b] - mz) ? j : b), members[0]));
      members.forEach((j) => left.delete(j));
    }
    out.set(f, reps);
  }
  return out;
}

const KIND_GROUP: Record<string, "energy" | "wonders" | "leisure"> = { nuclear: "energy", hydro: "energy", wind: "energy", cableway: "leisure", ski: "leisure", unesco_c: "wonders", unesco_n: "wonders", npark: "wonders", ibex: "wonders" };
const kinds = { energy: true, wonders: true };
/** Step 6 compact layer menu: show the energy and/or wonder icons (leisure icons go with either). */
export function setResourceKinds(k: { energy: boolean; wonders: boolean }) { kinds.energy = k.energy; kinds.wonders = k.wonders; }
const kindOn = (kind: string) => { const g = KIND_GROUP[kind]; return g === "energy" ? kinds.energy : g === "wonders" ? kinds.wonders : kinds.energy || kinds.wonders; };

export function buildResources(map: HexMap, h: Hexes, w: World) {
  const g = map.geo;
  const c = h.cols;
  const group = new THREE.Group();
  const used = new Map<number, number>(); // hex -> number of icons already stacked there
  // tier 1 = always shown, 2 = regional zoom, 3 = close zoom
  const add = (kind: string, i: number, size = 1, tier = 3) => {
    if (i < 0) return;
    const n = used.get(i) ?? 0;
    used.set(i, n + 1);
    const m = new THREE.SpriteMaterial({ map: iconTexture(kind), depthTest: true, sizeAttenuation: false, transparent: true });
    const s = new THREE.Sprite(m);
    s.center.set(0.5, 0);
    s.position.set(g.x[i] + n * 1.1, g.top[i] + 0.25, g.z[i]);
    s.userData.dx = n * 1.1;
    s.scale.setScalar(0.024 * size);
    s.renderOrder = 8;
    s.userData = { kind, hex: i, tier, base: 0.024 * size };
    group.add(s);
  };
  for (const n of w.nuclear) add("nuclear", n.hex, 1.15, 1);
  for (const p of w.hydro) if (p.mw >= 50) add("hydro", p.hex, p.mw >= 300 ? 1.1 : 0.9, p.mw >= 300 ? 1 : p.mw >= 100 ? 2 : 3);
  c.kw_wind.forEach((v, i) => { if ((v ?? 0) > 0) add("wind", i, 0.85, 2); });
  const cwHex = new Set(w.cableways.filter((x) => (x.dz ?? 0) >= 500).map((x) => x.hex));
  cwHex.forEach((i) => add("cableway", i, 0.75, 3));
  c.n_skilift.forEach((v, i) => { if (v >= 3) add("ski", i, 0.75, 3); });
  for (const [col, km, kind, size] of [["unesco_c", 8, "unesco_c", 1.15], ["unesco_n", 25, "unesco_n", 1.15], ["npark", 50, "npark", 1.2], ["ibex", 40, "ibex", 0.85]] as const) {
    for (const [f, reps] of clusterCentres(map, c[col], km)) {
      const name = col === "npark" ? "" : w.wonderNames[col][f - 1] ?? "";
      const tier = col === "ibex" ? 3 : /pile dwellings/i.test(name) ? 2 : 1;
      reps.forEach((i) => add(kind, i, size, tier));
    }
  }
  map.addObject("resources", group);
  map.onExag.push(() => { for (const o of group.children) o.position.y = g.top[o.userData.hex] + 0.25; });
  // level of detail: hide lower tiers when zoomed out
  map.onFrame.push(() => {
    if (!group.visible) return;
    const d = map.distance();
    const maxTier = d > 260 ? 1 : d > 140 ? 2 : 3;
    const grow = d < 60 ? 1.35 : 1;
    for (const o of group.children) {
      if (!kindOn(o.userData.kind)) { o.visible = false; continue; }
      o.visible = o.userData.tier <= maxTier && (!map.fog || map.revealed[o.userData.hex] === 1);
      o.scale.setScalar(o.userData.base * grow * map.iconScale);
    }
  });
}

export { HexGeo };
