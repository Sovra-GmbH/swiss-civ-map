// Step 3: real sun + seasonal snow. The sun position comes from sun.ts (NOAA equations) for a chosen date and Swiss
// local time, seen from Bern or from the centre of the view. Snow is the SLF 1991-2020 snow-depth climatology
// (monthly mean of the daily median depth, 1 km), for the month of the chosen date; nothing is interpolated.
import { sunPosition, sunVector, zurichToUtc } from "./sun";

export const BERN = { lat: 46.94809, lon: 7.44744 };
export const YEAR = 2026; // the calendar used for dates (only matters for daylight saving time and the equation of time)

/** swisstopo's approximate formulas LV95 -> WGS84 (about 1 m; "Approximate formulas for the transformation between
 *  Swiss projection coordinates and WGS84", swisstopo). */
export function lv95ToWgs84(e: number, n: number): { lat: number; lon: number } {
  const y = (e - 2600000) / 1e6, x = (n - 1200000) / 1e6;
  const lam = 2.6779094 + 4.728982 * y + 0.791484 * y * x + 0.1306 * y * x * x - 0.0436 * y * y * y;
  const phi = 16.9023892 + 3.238272 * x - 0.270978 * y * y - 0.002528 * x * x - 0.0447 * y * y * x - 0.014 * x * x * x;
  return { lat: (phi * 100) / 36, lon: (lam * 100) / 36 };
}

export interface SkyState {
  /** "map": the fixed relief-map light (WSW); "real": the computed sun */
  mode: "map" | "real";
  /** day of year 1..365 and minutes since local midnight (Swiss time, CET/CEST) */
  doy: number;
  minutes: number;
  place: "bern" | "view";
  snow: boolean;
}

export const DEFAULT_SKY: SkyState = { mode: "map", doy: 172, minutes: 13 * 60 + 30, place: "bern", snow: true };

/** Month (0..11) and day of month for a day of the year in YEAR. */
export function dateOf(doy: number): { month: number; day: number } {
  const d = new Date(Date.UTC(YEAR, 0, doy));
  return { month: d.getUTCMonth(), day: d.getUTCDate() };
}

export interface SunLight {
  elevation: number; azimuth: number;
  /** unit vector towards the sun (x east, y up, z south) */
  dir: [number, number, number];
  sunIntensity: number; sunColor: [number, number, number];
  skyIntensity: number;
  lat: number; lon: number;
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (e0: number, e1: number, x: number) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

/** Sun position + a simple light model from its elevation (display choice: warmer and dimmer near the horizon). */
export function sunLight(s: SkyState, viewE: number, viewN: number): SunLight {
  const { lat, lon } = s.place === "bern" ? BERN : lv95ToWgs84(viewE, viewN);
  const { month, day } = dateOf(s.doy);
  const utc = zurichToUtc(YEAR, month, day, Math.floor(s.minutes / 60), s.minutes % 60);
  const p = sunPosition(utc, lat, lon);
  const el = p.elevation;
  const warm = smooth(0, 25, el);
  return {
    elevation: el, azimuth: p.azimuth, dir: sunVector(Math.max(el, 0.5), p.azimuth),
    sunIntensity: 2.8 * smooth(-0.5, 10, el),
    sunColor: [1, mix(0.62, 0.95, warm), mix(0.38, 0.86, warm)],
    skyIntensity: mix(0.18, 1.05, smooth(-8, 18, el)),
    lat, lon,
  };
}

/** "13:30" */
export const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
