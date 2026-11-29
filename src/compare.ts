// Step 4: compare. Two lenses: a divider on the 3D map (map.setSplit). Two cantons: side by side in the panel, each with
// a small map of its hexes in the current lens (same colours and scale as the big map) and its figures (cards.ts).
import { Color } from "three";
import type { Hexes } from "./data";
import type { HexGeo } from "./geo";
import type { Layer } from "./layers";

/** km per CSS pixel that fits the larger of the cantons into a W x H box (both maps then share one scale). */
export function cantonScale(ids: number[], hexes: Hexes, geo: HexGeo, W: number, H: number): number {
  let s = Infinity;
  for (const id of ids) {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < hexes.count; i++) {
      if (hexes.cols.canton[i] !== id) continue;
      x0 = Math.min(x0, geo.x[i]); x1 = Math.max(x1, geo.x[i]); z0 = Math.min(z0, geo.z[i]); z1 = Math.max(z1, geo.z[i]);
    }
    if (x0 === Infinity) continue;
    const pad = geo.R * 1.2;
    s = Math.min(s, (W - 8) / (x1 - x0 + 2 * pad), (H - 22) / (z1 - z0 + 2 * pad));
  }
  return Number.isFinite(s) ? s : 1;
}

/** Draw canton `id`'s hexes, coloured by `layer`, centred in the canvas at `scale` px per km (north up), with a scale bar. */
export function drawCantonMini(canvas: HTMLCanvasElement, id: number, hexes: Hexes, geo: HexGeo, layer: Layer, scale: number) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return false; // hidden (collapsed sheet): drawn when it shows
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  const ids: number[] = [];
  for (let i = 0; i < hexes.count; i++) {
    if (hexes.cols.canton[i] !== id) continue;
    ids.push(i);
    x0 = Math.min(x0, geo.x[i]); x1 = Math.max(x1, geo.x[i]); z0 = Math.min(z0, geo.z[i]); z1 = Math.max(z1, geo.z[i]);
  }
  if (!ids.length) return;
  const s = scale;
  const ox = (W - (x1 - x0) * s) / 2 - x0 * s, oz = (H - 14 - (z1 - z0) * s) / 2 - z0 * s;
  const r = geo.R * s * 1.03, c = new Color();
  for (const i of ids) {
    layer.color(i, c);
    ctx.fillStyle = `#${c.getHexString()}`;
    const x = geo.x[i] * s + ox, y = geo.z[i] * s + oz;
    ctx.beginPath();
    for (let k = 0; k < 6; k++) {
      const a = ((90 + 60 * k) * Math.PI) / 180;
      const px = x + r * Math.cos(a), py = y - r * Math.sin(a);
      if (k) ctx.lineTo(px, py); else ctx.moveTo(px, py);
    }
    ctx.fill();
  }
  // scale bar: a round number of km close to a quarter of the width
  const km = [1, 2, 5, 10, 20, 50].find((k) => k * s >= W * 0.22) ?? 50;
  ctx.fillStyle = "rgba(236,230,216,0.85)"; ctx.font = "10px system-ui, sans-serif";
  ctx.fillRect(6, H - 7, km * s, 2);
  ctx.fillText(`${km} km`, 10 + km * s, H - 3);
  return true;
}
