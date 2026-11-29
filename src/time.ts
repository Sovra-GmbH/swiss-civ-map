// Step 2: time slider over real historic data only (public/data/history.json, pipeline/build_history.py).
// For every theme and year it either returns real values or a reason why the year is blank; nothing is
// interpolated between years.
import type { Hexes } from "./data";

export type TimeTheme = "off" | "population" | "rail" | "glaciers";
export const TIME_THEMES: TimeTheme[] = ["off", "population", "rail", "glaciers"];

export interface History {
  population: {
    hexDensity: Record<string, number[]>;
    gemDensity: Record<string, Record<string, number | null>>;
    kind: Record<string, "hectare" | "gemeinde">;
    total: Record<string, number>;
  };
  /** trips per railEdges entry; -1 = track not in service yet that year (not drawn) */
  rail: { trips: Record<string, number[]>; day: Record<string, string>; trips_total: Record<string, number>; notBuilt: Record<string, number> };
  glaciers: { years: string[]; bit: Record<string, number>; areaKm2: Record<string, number> };
  checks: Record<string, unknown>;
}

/** Slider positions: every year that at least one theme has data for (so switching theme shows blanks honestly). */
export const TIME_YEARS = [1850, 1900, 1931, 1950, 1970, 1973, 1990, 2000, 2010, 2015, 2016, 2020, 2022, 2023, 2025, 2026];

/** Glacier inventories: label shown with the year (mapping dates per inventory). */
const GLACIER_LABEL: Record<string, string> = { 1850: "1850", 1931: "~1931 (1919–1947)", 1973: "1973", 2016: "~2016 (2013–2018)", 2023: "~2023 (2021–2024)" };

let cache: Promise<History> | null = null;
export function loadHistory(): Promise<History> {
  cache ??= fetch("data/history.json").then((r) => {
    if (!r.ok) throw new Error(`history.json: HTTP ${r.status}`);
    return r.json() as Promise<History>;
  }).catch((e) => { cache = null; throw e; }); // a failed load can be retried
  return cache;
}

export interface TimeStatus { ok: boolean; key: string; vars: Record<string, string> }

/** What the slider shows for a theme in a year: real data (ok) or a blank with its reason (i18n key + values). */
export function timeStatus(h: History, theme: TimeTheme, year: number, fmt: (n: number) => string): TimeStatus {
  const y = String(year);
  if (theme === "population") {
    const kind = h.population.kind[y];
    if (kind === "hectare") return { ok: true, key: year >= 2010 ? "time.pop.statpop" : "time.pop.census", vars: { year: y, total: fmt(h.population.total[y]) } };
    if (kind === "gemeinde") {
      const blank = Object.values(h.population.gemDensity[y]).filter((v) => v === null).length;
      return { ok: true, key: "time.pop.gemeinde", vars: { year: y, total: fmt(h.population.total[y]), blank: fmt(blank) } };
    }
    return { ok: false, key: "time.pop.none", vars: { year: y } };
  }
  if (theme === "rail") {
    if (h.rail.trips[y]) return { ok: true, key: "time.rail.ok", vars: { year: y, day: h.rail.day[y] } };
    if (year < 2020) return { ok: false, key: "time.rail.before", vars: { year: y } };
    return { ok: false, key: "time.rail.notbuilt", vars: { year: y, built: Object.keys(h.rail.trips).sort().join(", ") } };
  }
  if (theme === "glaciers") {
    if (h.glaciers.bit[y] !== undefined) return { ok: true, key: year === 1850 ? "time.gl.1850" : "time.gl.ok", vars: { year: GLACIER_LABEL[y] ?? y, area: fmt(h.glaciers.areaKm2[y]) } };
    if (year === 2010) return { ok: false, key: "time.gl.2010", vars: { year: y } };
    return { ok: false, key: "time.gl.none", vars: { year: y } };
  }
  return { ok: true, key: "", vars: {} };
}

/** Residents per km2 on hex i in that year (hectare years: the hex itself; census years: its Gemeinde), or null. */
export function populationDensity(h: History, hexes: Hexes, year: number): ((i: number) => number | null) | null {
  const y = String(year);
  const kind = h.population.kind[y];
  if (kind === "hectare") {
    const d = h.population.hexDensity[y];
    return (i) => d[i];
  }
  if (kind === "gemeinde") {
    const g = h.population.gemDensity[y];
    // the hex's main land Gemeinde: a shore hex whose largest part is lake belongs to its town
    const gl = hexes.cols.gem_land ?? hexes.cols.gem;
    return (i) => {
      const v = g[String(gl[i])];
      return v === undefined ? null : v;
    };
  }
  return null;
}

/** Trains per rail edge (world.json railEdges order) for that year, or null when the year has no service data. */
export function railTrips(h: History, year: number): number[] | null {
  return h.rail.trips[String(year)] ?? null;
}

/** Glacier inventory bit for that year (0..4), or -2 when the year has no inventory. */
export function glacierBit(h: History, year: number): number {
  const b = h.glaciers.bit[String(year)];
  return b === undefined ? -2 : b;
}

/** Fill a template "Text {year} {total}" with values. */
export function fill(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
}
