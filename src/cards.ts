// (c) step 2: canton and Gemeinde cards: real figures (public/data/cards.json, pipeline/build_cards.py), their rank among
// all cantons / Gemeinden, the Swiss average, and a source footer. Names as the official sources write them (local
// language). No GDP, income or "gold": there is no official open series for them in SOURCES.md.
import { fmt, t } from "./i18n";

export interface LandUse { settle: number; agri: number; wood: number; unprod: number; alp: number; vine: number; water: number }
export interface CardRec { name: string; area: number; lake: number; pop: number | null; pop20: number | null; jobs: number | null; ha: number; lu?: LandUse | null }
export interface GemRec extends CardRec { canton: number; lang: number | null }
export interface CantonRec extends CardRec { abbr: string; gemeinden: number }
export interface Cards {
  gemeinden: Record<string, GemRec>;
  cantons: Record<string, CantonRec>;
  ch: { pop: number; jobs: number; area: number; pop20: number; land: number; lu: LandUse };
}

let cache: Promise<Cards> | null = null;
export function loadCards(): Promise<Cards> {
  cache ??= fetch("data/cards.json").then((r) => {
    if (!r.ok) throw new Error(`cards.json: HTTP ${r.status}`);
    return r.json() as Promise<Cards>;
  }).catch((e) => { cache = null; throw e; });
  return cache;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);
const sign = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : "±"}${fmt(Math.abs(v) * 100, 1)} %`;
const pc = (v: number) => `${fmt(v * 100, v < 0.1 ? 1 : 0)} %`;

/** One figure: how it is read from a record, how it is shown, and how Switzerland's value is formed. */
interface Fig {
  key: string;
  get: (r: CardRec) => number | null;
  show: (v: number) => string;
  /** "mean": the average per canton / Gemeinde (counts); "ratio": the national value (rates and shares) */
  ch: "mean" | "ratio";
}
// land area: the Arealstatistik hectares inside the boundary that are not water (the official lake area is 0 for many
// Gemeinden with lakes); without land-use data, the official area minus the official lake area
const land = (r: CardRec) => Math.max(0.01, r.lu && r.ha ? (r.ha * (1 - r.lu.water)) / 100 : r.area - r.lake);
const FIGS: Fig[] = [
  { key: "pop", get: (r) => r.pop, show: (v) => fmt(v), ch: "mean" },
  { key: "growth", get: (r) => (r.pop != null && r.pop20 ? r.pop / r.pop20 - 1 : null), show: sign, ch: "ratio" },
  { key: "area", get: (r) => r.area, show: (v) => `${fmt(v, v < 10 ? 1 : 0)} km²`, ch: "mean" },
  { key: "density", get: (r) => (r.pop != null ? r.pop / land(r) : null), show: (v) => `${fmt(v)} / km²`, ch: "ratio" },
  { key: "jobs", get: (r) => r.jobs, show: (v) => fmt(v), ch: "mean" },
  { key: "jobsper", get: (r) => (r.jobs != null && r.pop ? (100 * r.jobs) / r.pop : null), show: (v) => fmt(v), ch: "ratio" },
  { key: "wood", get: (r) => r.lu?.wood ?? null, show: pc, ch: "ratio" },
  { key: "agri", get: (r) => r.lu?.agri ?? null, show: pc, ch: "ratio" },
  { key: "settle", get: (r) => r.lu?.settle ?? null, show: pc, ch: "ratio" },
  { key: "vine", get: (r) => r.lu?.vine ?? null, show: pc, ch: "ratio" },
];

/** Switzerland's value of a figure: the national rate or share, or for counts the average over the units shown
 *  (the 26 cantons or the 2,110 Gemeinden: their own sum divided by their number). */
function chValue(f: Fig, c: Cards, recs: Record<string, CardRec>): number | null {
  const ch = c.ch;
  if (f.ch === "mean") {
    const vals = Object.values(recs).map((r) => f.get(r)).filter((v): v is number => v != null);
    return vals.length ? vals.reduce((a, v) => a + v, 0) / vals.length : null;
  }
  switch (f.key) {
    case "growth": return ch.pop / ch.pop20 - 1;
    case "density": return ch.pop / ch.land;
    case "jobsper": return (100 * ch.jobs) / ch.pop;
    default: return ch.lu[f.key as keyof LandUse] ?? null;
  }
}

/** Rank (1 = highest) of every unit for every figure; ties share the rank. */
const rankCache = new WeakMap<object, Map<string, Map<string, number>>>();
function ranks(recs: Record<string, CardRec>): Map<string, Map<string, number>> {
  let m = rankCache.get(recs);
  if (m) return m;
  m = new Map();
  for (const f of FIGS) {
    const vals = Object.entries(recs).map(([id, r]) => [id, f.get(r)] as const).filter((x): x is readonly [string, number] => x[1] != null && Number.isFinite(x[1]));
    vals.sort((a, b) => b[1] - a[1]);
    const r = new Map<string, number>();
    let prev = NaN, rank = 0;
    vals.forEach(([id, v], k) => { if (v !== prev) { rank = k + 1; prev = v; } r.set(id, rank); });
    m.set(f.key, r);
  }
  rankCache.set(recs, m);
  return m;
}

function table(id: string, r: CardRec, recs: Record<string, CardRec>, c: Cards, unit: "canton" | "gem"): string {
  const n = Object.keys(recs).length, rk = ranks(recs);
  const rows = FIGS.map((f) => {
    const v = f.get(r);
    if (v == null || !Number.isFinite(v)) return "";
    const chv = chValue(f, c, recs);
    const rank = rk.get(f.key)?.get(id);
    const avg = chv == null ? "–" : `${f.ch === "mean" ? "Ø " : ""}${f.show(chv)}`;
    return `<tr><th scope="row">${t(`card.${f.key}`)}</th><td>${f.show(v)}</td><td class="rk">${rank ? `${fmt(rank)}<small>/${fmt(n)}</small>` : "–"}</td><td class="chv">${avg}</td></tr>`;
  }).join("");
  return `<table class="card-tbl"><thead><tr><th></th><th>${t(unit === "canton" ? "card.canton" : "card.gem")}</th><th>${t("card.rank")}</th><th title="${esc(t("card.chTitle"))}">${t("card.ch")}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

const LU_PARTS: [keyof LandUse, string][] = [["settle", "#b7a998"], ["agri", "#cdbb5f"], ["wood", "#2e6a37"], ["unprod", "#8c8073"]];
function landBar(lu: LandUse | null | undefined): string {
  if (!lu) return "";
  const segs = LU_PARTS.map(([k, col]) => `<span style="width:${(lu[k] * 100).toFixed(2)}%;background:${col}" title="${esc(t(`card.lu.${k}`))}: ${pc(lu[k])}"></span>`).join("");
  const leg = LU_PARTS.map(([k, col]) => `<span><i style="background:${col}"></i>${t(`card.lu.${k}`)} ${pc(lu[k])}</span>`).join("");
  return `<div class="sub">${t("card.landuse")}</div><div class="bar">${segs}</div><div class="mini-legend">${leg}</div>`;
}

/** Sources of the cards (numbers of the SOURCES.md rows) and the note on what is not shown. */
function footer(): string {
  return `<p class="card-foot">${t("card.sources")} <button type="button" class="src" data-alm="2,5,34,35,8,6,7">${t("alm.link")}</button><br>${t("card.nogdp")}</p>`;
}

/** Step 4: two cantons side by side: each figure with its value and rank (of 26) for both, and Switzerland's value. */
export function compareTableHtml(a: number, b: number, c: Cards): string {
  const ra = c.cantons[String(a)], rb = c.cantons[String(b)];
  if (!ra || !rb) return "";
  const n = Object.keys(c.cantons).length, rk = ranks(c.cantons);
  const cell = (f: Fig, id: number, r: CardRec) => {
    const v = f.get(r);
    if (v == null || !Number.isFinite(v)) return "<td>–</td>";
    const rank = rk.get(f.key)?.get(String(id));
    return `<td>${f.show(v)}${rank ? `<small class="rk">${fmt(rank)}/${fmt(n)}</small>` : ""}</td>`;
  };
  const rows = FIGS.map((f) => {
    const chv = chValue(f, c, c.cantons);
    return `<tr><th scope="row">${t(`card.${f.key}`)}</th>${cell(f, a, ra)}${cell(f, b, rb)}<td class="chv">${chv == null ? "–" : `${f.ch === "mean" ? "Ø " : ""}${f.show(chv)}`}</td></tr>`;
  }).join("");
  return `<table class="card-tbl cmp-tbl"><thead><tr><th></th><th>${esc(ra.abbr)}</th><th>${esc(rb.abbr)}</th><th title="${esc(t("card.chTitle"))}">${t("card.ch")}</th></tr></thead><tbody>${rows}</tbody></table>${footer()}`;
}

export function cantonCardHtml(id: number, c: Cards): string {
  const r = c.cantons[String(id)];
  if (!r) return "";
  return `<section class="card-sec"><h4>${t("card.figures")}</h4>${table(String(id), r, c.cantons, c, "canton")}${landBar(r.lu)}</section>${footer()}`;
}

export function gemCardHtml(bfs: number, c: Cards, langLabel: (l: number) => string): string {
  const r = c.gemeinden[String(bfs)];
  if (!r) return `<p class="about">${t("card.nogem")}</p>`;
  const ct = c.cantons[String(r.canton)];
  let s = `<div class="civ-head gem-head"><div><div class="h-title">${esc(r.name)}</div><div class="h-sub">${esc(ct?.name ?? "")} · BFS ${bfs}${r.lang ? ` · ${langLabel(r.lang)}` : ""}</div></div></div>`;
  s += `<section class="card-sec"><h4>${t("card.figures")}</h4>${table(String(bfs), r, c.gemeinden, c, "gem")}${landBar(r.lu)}</section>`;
  return s + footer();
}
