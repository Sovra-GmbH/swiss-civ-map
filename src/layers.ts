// Colour layers. Each layer maps a hex index to a colour; legends are derived from the same scales.
import { Color } from "three";
import type { Hexes, World } from "./data";

export type LayerId = "terrain" | "canton" | "language" | "population" | "growth" | "jobs" | "forest" | "farmland" | "vines" | "energy" | "temp" | "precip" | "sun" | "wonders";
/** Lenses in the layer menu, by group (people, land, climate, more) */
export const LAYER_GROUPS: [string, LayerId[]][] = [
  ["people", ["population", "growth", "jobs", "language"]],
  ["land", ["terrain", "forest", "farmland", "vines"]],
  ["climate", ["temp", "precip", "sun"]],
  ["more", ["energy", "wonders", "canton"]],
];
export const LAYERS: LayerId[] = LAYER_GROUPS.flatMap(([, l]) => l);

// Civ-style terrain palette (index = world.terrainClasses order)
export const TERRAIN_COLORS: Record<string, string> = {
  lake: "#2f6fae",
  glacier: "#eef4f7",
  mountain: "#8c8073",
  hills: "#9aa05a",
  forest: "#2e6a37",
  grassland: "#78ad46",
  plains: "#cdbb5f",
  vineyard: "#8d4b6e",
  urban: "#b7a998",
  marsh: "#5d8a73",
};

// 26 distinct civ colours (cantons in BFS order 1..26)
export const CANTON_COLORS = [
  "#1f77b4", "#d62728", "#2ca02c", "#e6b800", "#9467bd", "#8c564b", "#e377c2", "#17becf", "#bcbd22", "#ff7f0e",
  "#4e79a7", "#f28e2b", "#59a14f", "#b07aa1", "#ff9da7", "#9c755f", "#76b7b2", "#edc948", "#af7aa1", "#e15759",
  "#5b8f29", "#3366cc", "#cc3366", "#66aa99", "#aa5500", "#7744aa",
];

export const LANG_COLORS: Record<number, string> = { 1: "#d9a441", 2: "#3f7fc9", 3: "#3fa66b", 4: "#c0504d", 0: "#888888" };

type Stop = [number, string];
const SEQ_WARM: Stop[] = [[0, "#fff7d6"], [0.35, "#f6c453"], [0.7, "#e0662f"], [1, "#7a1a1a"]];
const SEQ_COOL: Stop[] = [[0, "#f3f8ee"], [0.4, "#8fc7a0"], [0.75, "#2b7b8f"], [1, "#152f5c"]];
const DIVERGE: Stop[] = [[0, "#2c4f9e"], [0.45, "#d8e6f0"], [0.55, "#f7e3c4"], [1, "#b22d1c"]];
const SUN: Stop[] = [[0, "#4a5a78"], [0.5, "#c9b977"], [1, "#ffd21f"]];
const ENERGY: Stop[] = [[0, "#fdf3c4"], [0.5, "#f0a030"], [1, "#9b2d00"]];
const GROWTH: Stop[] = [[0, "#6a2c91"], [0.35, "#c2a5cf"], [0.5, "#f1efe9"], [0.65, "#a6dba0"], [1, "#1b7837"]];
const FOREST: Stop[] = [[0, "#f3efe0"], [0.45, "#8cbf7a"], [1, "#16452a"]];
const FARM: Stop[] = [[0, "#f6f0dc"], [0.5, "#dcb550"], [1, "#7c5a12"]];
const VINES: Stop[] = [[0, "#f4e6ee"], [0.45, "#c0709a"], [1, "#5b1238"]];

const tmp = new Color();
function ramp(stops: Stop[], t: number, out: Color): Color {
  t = Math.min(1, Math.max(0, t));
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1];
      const [t1, c1] = stops[i];
      const f = (t - t0) / (t1 - t0 || 1);
      return out.set(c0).lerp(tmp.set(c1), f);
    }
  }
  return out.set(stops[stops.length - 1][1]);
}

export interface Legend {
  kind: "categorical" | "ramp";
  /** data year or survey period of what the lens shows (from SOURCES.md) */
  vintage?: string;
  /** what exactly is counted, when the name alone does not say it */
  note?: string;
  items?: { color: string; label: string }[];
  stops?: Stop[];
  min?: string;
  max?: string;
  unit?: string;
  /** extra swatch for hexes without a value */
  nodata?: { color: string; label: string };
  /** further swatches for colours outside the scale (e.g. nobody in either year) */
  extra?: { color: string; label: string }[];
}

export interface Layer {
  color(i: number, out: Color): Color;
  legend: Legend;
  /** ramp lenses: position of hex i on the colour scale (0..1; null = not on the scale: no data, nobody, none) */
  pos?(i: number): number | null;
  /** ramp lenses: the value at a scale position, with its unit (brush readout) */
  at?(t: number): string;
  /** categorical lenses: index of hex i's legend item (-1 = none) */
  cat?(i: number): number;
  /** categorical lenses whose classes overlap (wonders): is hex i in class k? (cat gives only the class drawn) */
  inCat?(i: number, k: number): boolean;
}

/** A brushed range of a ramp (scale positions) or one isolated legend class. */
export type Brush = { kind: "range"; t0: number; t1: number } | { kind: "cat"; k: number } | null;

/** Is hex i inside the brush? */
export function inBrush(layer: Layer, b: Brush, i: number): boolean {
  if (!b) return true;
  if (b.kind === "cat") return layer.inCat ? layer.inCat(i, b.k) : (layer.cat?.(i) ?? -1) === b.k;
  const p = layer.pos?.(i);
  return p != null && p >= b.t0 - 1e-9 && p <= b.t1 + 1e-9;
}

const DIM = new Color("#2a2f35");
/** The lens with every hex where keep(i) is false greyed and darkened (the others keep their colours). */
export function dimWhere(layer: Layer, keep: (i: number) => boolean): Layer {
  return {
    ...layer,
    color: (i, o) => {
      layer.color(i, o);
      if (keep(i)) return o;
      const l = 0.3 * o.r + 0.59 * o.g + 0.11 * o.b;
      return o.setRGB(l, l, l).lerp(DIM, 0.7);
    },
  };
}
/** The lens with every hex outside the brush greyed and darkened (the hexes inside keep their colours). */
export function isolate(layer: Layer, b: Brush): Layer {
  // a lens that cannot place hexes on the brush (e.g. a time-slider year without data) is shown as it is
  if (!b || (b.kind === "range" ? !layer.pos : !layer.cat)) return layer;
  const d = dimWhere(layer, (i) => inBrush(layer, b, i));
  // overlapping classes: a hex inside the isolated class is drawn in that class's colour (it may be drawn as another)
  const col = b.kind === "cat" && layer.inCat ? layer.legend.items?.[b.k]?.color : undefined;
  return col ? { ...d, color: (i, o) => (inBrush(layer, b, i) ? o.set(col) : d.color(i, o)) } : d;
}

/** Number with Swiss thousands separators (legend readouts). */
const num = (v: number, nd = 0) => v.toLocaleString("de-CH", { maximumFractionDigits: nd, minimumFractionDigits: nd }).replace(/’/g, "'");
const sig = (v: number) => { const p = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, v))) - 2); return Math.round(v / p) * p; };
const kw = (v: number) => (v >= 1e6 ? `${num(v / 1e6, 1)} GW` : v >= 1e3 ? `${num(v / 1e3, v >= 1e4 ? 0 : 1)} MW` : `${num(v)} kW`);

const NODATA = "#555b61";
const NOBODY = "#3b4148";
const POP_NODATA = "#8d949b"; // population years: lighter than the darkest density colour (#3b4148 = nobody)

/** A ramp lens from a scale position per hex (null = drawn in the `none` colour, outside the scale). */
function rampLayer(stops: Stop[], pos: (i: number) => number | null, none: (i: number) => string, at: (t: number) => string, legend: Omit<Legend, "kind" | "stops">): Layer {
  const p = (i: number) => { const v = pos(i); return v === null || !Number.isFinite(v) ? null : Math.min(1, Math.max(0, v)); };
  return { pos: p, at, color: (i, o) => { const v = p(i); return v === null ? o.set(none(i)) : ramp(stops, v, o); }, legend: { kind: "ramp", stops, ...legend } };
}

/** Growth 2020 -> 2025 needs the historic hectare densities (history.json); without them the lens waits. */
export interface LensData { d2020?: number[]; d2025?: number[]; ch20?: number; ch25?: number }
/** Growth is shown only where at least this many people lived in the hex in 2020 (hectare values 1-2 are published as 3) */
export const GROWTH_MIN_POP = 100;

export function buildLayer(id: LayerId, h: Hexes, w: World, t: (k: string) => string, extra: LensData = {}): Layer {
  const c = h.cols;
  const area = (i: number) => Math.max(c.area_km2[i] ?? (h.hexSize >= 1000 ? 3.46 : 0.2165), h.hexSize >= 1000 ? 0.05 : 0.005);
  const pct = (v: number) => `${num(v * 100)} %`;
  const share = (col: (i: number) => number | null, max: number, stops: Stop[], key: string, zeroNone = false) => rampLayer(
    stops,
    (i) => { const v = col(i); return v == null || (zeroNone && v <= 0) ? null : v / max; },
    (i) => (col(i) == null ? NODATA : NOBODY),
    (x) => pct(x * max),
    { min: "0 %", max: max < 1 ? `≥ ${pct(max)}` : "100 %", unit: t("unit.share"), vintage: t("vint.landuse"), note: t(`note.${key}`),
      nodata: zeroNone ? { color: NOBODY, label: t(`legend.none.${key}`) } : { color: NODATA, label: t("legend.abroad") },
      extra: zeroNone ? [{ color: NODATA, label: t("legend.abroad") }] : undefined },
  );
  switch (id) {
    case "terrain":
      // shading from the data itself: mountains lighten with mean elevation (rock -> high alpine),
      // other land darkens slightly with mean slope. No random variation.
      return {
        color: (i, o) => {
          const k = w.terrainClasses[c.terrain[i]];
          o.set(TERRAIN_COLORS[k]);
          if (k === "mountain") return o.lerp(tmp.set("#c9c1b5"), Math.min(1, Math.max(0, ((c.elev[i] ?? 1500) - 1500) / 1800)) * 0.6);
          if (k !== "lake" && k !== "glacier") return o.multiplyScalar(1.06 - Math.min(0.16, (c.slope[i] ?? 0) / 150));
          return o;
        },
        cat: (i) => c.terrain[i],
        legend: { kind: "categorical", vintage: t("vint.terrain"), items: w.terrainClasses.map((k) => ({ color: TERRAIN_COLORS[k], label: t(`terrain.${k}`) })) },
      };
    case "canton": {
      const at = new Map(w.civs.map((v, k) => [v.id, k]));
      return {
        cat: (i) => at.get(c.canton[i]) ?? -1,
        color: (i, o) => (c.terrain[i] === 0 ? o.set(CANTON_COLORS[c.canton[i] - 1]).lerp(tmp.set("#2f6fae"), 0.55) : o.set(CANTON_COLORS[c.canton[i] - 1] ?? NODATA)),
        legend: { kind: "categorical", vintage: t("vint.canton"), items: w.civs.map((v) => ({ color: CANTON_COLORS[v.id - 1], label: `${v.abbr} ${v.name}` })) },
      };
    }
    case "language":
      return {
        color: (i, o) => o.set(LANG_COLORS[c.lang[i]] ?? NODATA),
        cat: (i) => [4, 0, 1, 2, 3][c.lang[i]] ?? -1,
        legend: { kind: "categorical", vintage: t("vint.language"), items: [1, 2, 3, 4].map((l) => ({ color: LANG_COLORS[l], label: t(`lang.${l}`) })).concat([{ color: LANG_COLORS[0], label: t("lang.0") }]) },
      };
    case "population":
      // log10 density, 1 .. 10'000 per km²
      return rampLayer(SEQ_WARM, (i) => { const d = c.pop[i] / area(i); return d <= 0 ? null : Math.log10(1 + d) / 4; }, () => NOBODY,
        (x) => `${num(sig(Math.max(1, 10 ** (4 * x) - 1)))} ${t("unit.perkm2short")}`,
        { min: "1", max: "≥ 10'000", unit: t("unit.perkm2"), vintage: t("vint.population"), nodata: { color: NOBODY, label: t("legend.nobody") } });
    case "growth": {
      // change in residents 2020 -> 2025 on the same hectares (STATPOP), -20 % .. +20 %, only where >= GROWTH_MIN_POP lived in 2020
      const a0 = extra.d2020, a1 = extra.d2025;
      const g = (i: number) => {
        if (!a0 || !a1) return null;
        const p0 = a0[i] * area(i);
        return p0 >= GROWTH_MIN_POP ? a1[i] / a0[i] - 1 : null;
      };
      const tot0 = a0 ? a0.reduce((s0, d, i) => s0 + d * area(i), 0) : 0, tot1 = a1 ? a1.reduce((s0, d, i) => s0 + d * area(i), 0) : 0;
      const sign = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : "±"}${num(Math.abs(v) * 100, 1)} %`;
      return rampLayer(GROWTH, (i) => { const v = g(i); return v === null ? null : (v + 0.2) / 0.4; },
        (i) => (!a0 ? NODATA : c.pop[i] <= 0 && (a0[i] ?? 0) <= 0 ? NOBODY : POP_NODATA),
        (x) => sign(x * 0.4 - 0.2),
        { min: "≤ −20 %", max: "≥ +20 %", unit: t("unit.growth"), vintage: t("vint.growth"),
          // the national change from the official STATPOP totals when known, else from the hectare sums shown
          note: a0 ? t(extra.ch20 && extra.ch25 ? "note.growthCh" : "note.growth").replace("{ch}", sign(extra.ch20 && extra.ch25 ? extra.ch25 / extra.ch20 - 1 : tot1 / tot0 - 1))
            .replace("{hex}", sign(tot1 / tot0 - 1)).replace("{min}", String(GROWTH_MIN_POP)) : t("ui.loading"),
          nodata: { color: POP_NODATA, label: t("legend.few").replace("{min}", String(GROWTH_MIN_POP)) },
          extra: [{ color: NOBODY, label: t("legend.nobody2") }] });
    }
    case "jobs":
      return rampLayer(SEQ_COOL, (i) => { const d = (c.jobs[i] ?? 0) / area(i); return d <= 0 ? null : Math.log10(1 + d) / 4; }, () => NOBODY,
        (x) => `${num(sig(Math.max(1, 10 ** (4 * x) - 1)))} ${t("unit.jobsshort")}`,
        { min: "1", max: "≥ 10'000", unit: t("unit.jobsperkm2"), vintage: t("vint.jobs"), nodata: { color: NOBODY, label: t("legend.nojobs") } });
    case "forest":
      return share((i) => c.lu_forest[i], 1, FOREST, "forest");
    case "farmland":
      return share((i) => (c.lu_arable[i] == null ? null : (c.lu_arable[i] ?? 0) + (c.lu_meadow[i] ?? 0)), 1, FARM, "farmland");
    case "vines":
      return share((i) => (c.lu_forest[i] == null ? null : c.lu_vineyard?.[i] ?? 0), 0.5, VINES, "vines", true);
    case "energy": {
      const total = (i: number) => (c.kw_hydro[i] ?? 0) + (c.kw_solar[i] ?? 0) + (c.kw_wind[i] ?? 0) + (c.kw_biomass[i] ?? 0) + (c.kw_nuclear[i] ?? 0) + (c.kw_other[i] ?? 0);
      return rampLayer(ENERGY, (i) => { const k = total(i); return k <= 0 ? null : Math.log10(1 + k) / 6.5; }, () => NOBODY,
        (x) => kw(sig(Math.max(1, 10 ** (6.5 * x) - 1))),
        { min: "1 kW", max: "≥ 3.2 GW", unit: t("unit.installed"), vintage: t("vint.energy"), nodata: { color: NOBODY, label: t("legend.noplant") } });
    }
    case "temp":
      return rampLayer(DIVERGE, (i) => (c.temp[i] == null ? null : ((c.temp[i] as number) + 10) / 23), () => NODATA,
        (x) => `${num(x * 23 - 10, 1)} °C`, { min: "≤ −10 °C", max: "≥ 13 °C", unit: t("unit.tempmean"), vintage: t("vint.climate") });
    case "precip":
      return rampLayer(SEQ_COOL, (i) => (c.precip[i] == null ? null : ((c.precip[i] as number) - 500) / 2800), () => NODATA,
        (x) => `${num(500 + x * 2800)} mm`, { min: "≤ 500 mm", max: "≥ 3300 mm", unit: t("unit.precip"), vintage: t("vint.climate") });
    case "sun":
      return rampLayer(SUN, (i) => (c.sun[i] == null ? null : ((c.sun[i] as number) - 38) / 21), () => NODATA,
        (x) => `${num(38 + x * 21)} %`, { min: "≤ 38 %", max: "≥ 59 %", unit: t("unit.sun"), vintage: t("vint.climate") });
    case "wonders": {
      const cols: [keyof typeof w.wonderNames | "kgs", string][] = [["unesco_c", "#f2c14e"], ["unesco_n", "#7bd389"], ["npark", "#2f9e44"], ["bln", "#7f9a6b"], ["ibex", "#8e7458"], ["kgs", "#e07a5f"]];
      return {
        cat: (i) => (c.unesco_c[i] ? 0 : c.unesco_n[i] ? 1 : c.npark[i] ? 2 : c.n_kgs[i] ? 5 : c.bln[i] ? 3 : c.ibex[i] ? 4 : -1),
        // the inventories overlap: isolating a class shows every hex that holds it, not only those drawn in its colour
        inCat: (i, k) => !![c.unesco_c, c.unesco_n, c.npark, c.bln, c.ibex, c.n_kgs][k]?.[i],
        color: (i, o) => {
          if (c.unesco_c[i]) return o.set("#f2c14e");
          if (c.unesco_n[i]) return o.set("#7bd389");
          if (c.npark[i]) return o.set("#2f9e44");
          if (c.n_kgs[i]) return o.set("#e07a5f");
          if (c.bln[i]) return o.set("#7f9a6b");
          if (c.ibex[i]) return o.set("#8e7458");
          return o.set("#4a5056");
        },
        legend: { kind: "categorical", vintage: t("vint.wonders"), items: cols.map(([k, col]) => ({ color: col, label: t(`wonder.${k}`) })) },
      };
    }
  }
}

/** Step 2 time slider: population density for another year (same scale and colours as the population layer).
 *  density(i) = residents per km2 shown on hex i, or null where that year has no value (drawn as "no data"). */
/** Step 2: population density of a past year (null = a year without data: every hex is "no data"). */
export function populationYearLayer(density: ((i: number) => number | null) | null, t: (k: string) => string): Layer {
  const nodata = { color: POP_NODATA, label: t("legend.nodata") };
  if (!density) return { color: (_i, o) => o.set(POP_NODATA), legend: { kind: "categorical", items: [{ color: POP_NODATA, label: t("legend.nodataYear") }] } };
  const pos = (i: number) => { const d = density(i); return d === null || d <= 0 ? null : Math.min(1, Math.log10(1 + d) / 4); };
  return {
    pos,
    at: (x) => `${num(sig(Math.max(1, 10 ** (4 * x) - 1)))} ${t("unit.perkm2short")}`,
    color: (i, o) => {
      const d = density(i);
      if (d === null) return o.set(POP_NODATA);
      return d <= 0 ? o.set(NOBODY) : ramp(SEQ_WARM, Math.log10(1 + d) / 4, o);
    },
    legend: { kind: "ramp", stops: SEQ_WARM, min: "1", max: "≥ 10'000", unit: t("unit.perkm2"), nodata },
  };
}

