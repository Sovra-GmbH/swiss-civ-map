// Pass 3 step 6: the tile card of a tapped fine (~500 m) hex: its own values, re-aggregated from the 100 m sources (the
// same columns as the 2 km hex, on a finer grid), laid out like a game tile: terrain badge, then relief, land, people,
// climate. Nothing is estimated: a value the tile does not have is not shown.
import type { Hexes, World } from "./data";
import { fmt, t } from "./i18n";
import { TERRAIN_COLORS } from "./layers";

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);
const LU: [string, string][] = [["lu_settlement", "#b7a998"], ["lu_arable", "#cdbb5f"], ["lu_meadow", "#78ad46"], ["lu_orchard_vine", "#8d4b6e"],
  ["lu_alpine", "#a9c77a"], ["lu_forest", "#2e6a37"], ["lu_water", "#2f6fae"], ["lu_unprod_veg", "#8f9a70"], ["lu_bare", "#8c8073"], ["lu_glacier", "#eef4f7"]];

export function tileCardHtml(i: number, f: Hexes, w: World): string {
  const c = f.cols as unknown as Record<string, (number | null)[]>;
  const v = (k: string) => c[k]?.[i] ?? null;
  const terr = w.terrainClasses[(v("terrain") ?? 0) as number] ?? "grassland";
  const area = v("area_km2") ?? 0.2165;
  const row = (k: string, val: string) => `<div class="trow"><span>${k}</span><b>${val}</b></div>`;
  let s = `<div class="tile-card"><div class="tile-head"><span class="tile-badge" style="background:${TERRAIN_COLORS[terr]}"></span><div><div class="tile-title">${t(`terrain.${terr}`)}</div><div class="tile-sub">${t("tile.sub").replace("{a}", fmt(area, 2))}</div></div></div>`;
  s += `<div class="tile-grid">`;
  if (v("elev") != null) s += row(t("tile.elev"), `${fmt(v("elev")!)} m <small>(${fmt(v("elev_min") ?? 0)}–${fmt(v("elev_max") ?? 0)})</small>`);
  if (v("slope") != null) s += row(t("tile.slope"), `${fmt(v("slope")!, 1)}°`);
  const pop = v("pop") ?? 0;
  s += row(t("tile.pop"), pop > 0 ? `${fmt(pop)} <small>(${fmt(pop / area)} / km²)</small>` : "0");
  if (v("pop2020") != null && (v("pop2020") ?? 0) >= 100) s += row(t("tile.growth"), `${(pop / v("pop2020")! - 1) >= 0 ? "+" : "−"}${fmt(Math.abs(pop / v("pop2020")! - 1) * 100, 1)} %`);
  if (v("jobs") != null) s += row(t("tile.jobs"), `${fmt(v("jobs")!)} <small>${t("tile.modelled")}</small>`);
  // climate: the MeteoSwiss normals are a 1 km grid; the tile shows the grid's value there, not a finer measurement
  if (v("temp") != null) s += row(t("tile.temp"), `${fmt(v("temp")!, 1)} °C <small>${t("tile.km1")}</small>`);
  if (v("precip") != null) s += row(t("tile.precip"), `${fmt(v("precip")!)} mm <small>${t("tile.km1")}</small>`);
  if (v("sun") != null) s += row(t("tile.sun"), `${fmt(v("sun")!)} % <small>${t("tile.km1")}</small>`);
  s += `</div>`;
  const parts = LU.map(([k, col]) => [k, col, v(k) ?? 0] as const).filter(([, , x]) => x > 0);
  if (parts.length) {
    s += `<div class="tile-lu">${parts.map(([k, col, x]) => `<span style="width:${(x * 100).toFixed(1)}%;background:${col}" title="${esc(t(`lu.${k.slice(3)}`))} ${fmt(x * 100)} %"></span>`).join("")}</div>`;
    s += `<div class="mini-legend">${parts.filter(([, , x]) => x >= 0.05).map(([k, col, x]) => `<span><i style="background:${col}"></i>${t(`lu.${k.slice(3)}`)} ${fmt(x * 100)} %</span>`).join("")}</div>`;
  }
  s += `<p class="tile-src">${t("tile.src")} <button type="button" class="src" data-alm="1,3,5,28,6,8,14">${t("alm.link")}</button></p></div>`;
  return s;
}
