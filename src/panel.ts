// Hex detail panel + civ (canton) panel. Every block names its source.
import type { Hexes, World } from "./data";
import { fmt, t } from "./i18n";
import { CANTON_COLORS, LANG_COLORS, TERRAIN_COLORS } from "./layers";

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);
const pct = (v: number | null | undefined) => (v == null ? "–" : `${fmt(v * 100)} %`);
// a section's sources, as a link into the Almanac (numbers of the SOURCES.md rows)
const src = (s: string, alm = "") => (alm
  ? `<button type="button" class="src" data-alm="${alm}" title="${t("panel.source")} · ${t("alm.title")}">${esc(s)}</button>`
  : `<span class="src" title="${t("panel.source")}">${esc(s)}</span>`);
const row = (k: string, v: string) => `<div class="row"><span class="k">${k}</span><span class="v">${v}</span></div>`;

function bar(parts: { v: number; color: string; label: string }[]): string {
  const tot = parts.reduce((a, p) => a + p.v, 0) || 1;
  const segs = parts.filter((p) => p.v > 0).map((p) => `<span style="width:${(100 * p.v) / tot}%;background:${p.color}" title="${esc(p.label)}: ${fmt((100 * p.v) / tot)} %"></span>`).join("");
  return `<div class="bar">${segs}</div>`;
}

const LU_COLORS: Record<string, string> = {
  settlement: "#b7a998", orchard_vine: "#8d4b6e", arable: "#cdbb5f", meadow: "#78ad46", alpine: "#a9c77a", forest: "#2e6a37",
  water: "#2f6fae", unprod_veg: "#8f9a70", bare: "#8c8073", glacier: "#eef4f7",
};
const KW_COLORS: Record<string, string> = { hydro: "#3b82c4", solar: "#f2c14e", wind: "#9ad1d4", biomass: "#6a994e", nuclear: "#c0504d", other: "#888" };

/** Display name of a hex: its Gemeinde seat, else the largest place, peak or Gemeinde. */
export function hexName(i: number, h: Hexes, w: World): string {
  const c = h.cols;
  const city = c.city[i] ? w.cities.find((x) => x.bfs === c.city[i]) : undefined;
  return city?.name ?? (c.place[i] || c.peak[i] || (w.gemeinden[String(c.gem[i])] ?? "–"));
}

export function hexHtml(i: number, h: Hexes, w: World): string {
  const c = h.cols;
  const civ = w.civs[c.canton[i] - 1];
  const terrain = w.terrainClasses[c.terrain[i]];
  const city = c.city[i] ? w.cities.find((x) => x.bfs === c.city[i]) : undefined;
  const gemName = w.gemeinden[String(c.gem[i])] ?? "–";
  const title = hexName(i, h, w);
  let s = `<div class="hex-head"><span class="swatch" style="background:${TERRAIN_COLORS[terrain]}"></span><div><div class="h-title">${esc(title)}</div>`;
  s += `<div class="h-sub">${t(`terrain.${terrain}`)} · <span style="color:${CANTON_COLORS[c.canton[i] - 1]}">■</span> ${esc(civ?.name ?? "")}</div></div></div>`;

  if (city) {
    const badges = [city.federal ? `<span class="badge gold">★ ${t("panel.federal")}</span>` : "", city.capital ? `<span class="badge">${t("panel.capital")}</span>` : ""].join("");
    s += `<section><h4>${t("panel.city")} ${src("FSO STATPOP 2025 · STATENT " + "2024", "5,8")}</h4>${badges}`;
    s += row(t("panel.pop"), fmt(city.pop)) + row(t("civ.jobs"), fmt(city.jobs)) + "</section>";
  }

  s += `<section><h4>${t("panel.canton")} / ${t("panel.gemeinde")} ${src("© swisstopo swissBOUNDARIES3D · swissNAMES3D", "2,4")}</h4>`;
  s += row(t("panel.canton"), esc(civ?.name ?? "–")) + row(t("panel.gemeinde"), esc(gemName));
  if (c.place[i]) s += row(t("panel.place"), esc(c.place[i]));
  if (c.peak[i]) s += row(t("panel.peak"), `${esc(c.peak[i])}${c.peak_z[i] ? ` (${fmt(c.peak_z[i])} m)` : ""}`);
  s += row(t("panel.area"), `${fmt(c.area_km2[i], 2)} km²${c.edge[i] ? ` · ${t("panel.partial")}` : ""}`);
  s += "</section>";

  s += `<section><h4>${t("panel.terrain")} ${src("© swisstopo swissALTIRegio · swissTLMRegio", "1,3")}</h4>`;
  s += row(t("panel.elev"), `${fmt(c.elev[i])} / ${fmt(c.elev_min[i])} / ${fmt(c.elev_max[i])} m`);
  s += row(t("panel.slope"), `${fmt(c.slope[i], 1)}°`);
  const tl = [["lake", c.lake[i]], ["glacier", c.glacier[i]], ["marsh", c.marsh[i]]] as const;
  for (const [k, v] of tl) if (v) s += row(t(`terrain.${k}`), pct(v));
  s += "</section>";

  const lu = Object.keys(LU_COLORS);
  s += `<section><h4>${t("panel.landuse")} ${src("FSO Arealstatistik", "6")}</h4>`;
  s += bar(lu.map((k) => ({ v: (c[`lu_${k}` as keyof typeof c] as (number | null)[])[i] ?? 0, color: LU_COLORS[k], label: t(`lu.${k}`) })));
  s += `<div class="mini-legend">${lu.filter((k) => ((c[`lu_${k}` as keyof typeof c] as (number | null)[])[i] ?? 0) >= 0.05)
    .map((k) => `<span><i style="background:${LU_COLORS[k]}"></i>${t(`lu.${k}`)} ${pct((c[`lu_${k}` as keyof typeof c] as (number | null)[])[i])}</span>`).join("")}</div>`;
  s += `<div class="note">${pct(c.as25[i])} ${t("panel.as25")}</div></section>`;

  s += `<section><h4>${t("panel.pop")} · ${t("panel.jobs")} ${src("FSO STATPOP 2025 · STATENT 2024", "5,8")}</h4>`;
  s += row(t("panel.pop"), fmt(c.pop[i])) + row(t("panel.jobs"), fmt(c.jobs[i]));
  if (c.jobs[i]) s += bar([1, 2, 3].map((k) => ({ v: (c[`jobs_s${k}` as "jobs_s1"][i] ?? 0), color: ["#6a994e", "#bc6c25", "#457b9d"][k - 1], label: t(`civ.s${k}`) })));
  s += row(t("panel.lang"), `<span style="color:${LANG_COLORS[c.lang[i]]}">■</span> ${t(`lang.${c.lang[i]}`)}`) + "</section>";

  s += `<section><h4>${t("panel.climate")} ${src("MeteoSwiss (CC BY) · FOEN · FOAG", "14,24b,23")}</h4>`;
  s += row(t("panel.temp"), `${fmt(c.temp[i], 1)} °C`) + row(t("panel.precip"), `${fmt(c.precip[i])} mm`) + row(t("panel.sun"), `${fmt(c.sun[i])} %`);
  if (c.foehn[i]) s += row(t("panel.foehn"), `${fmt(c.foehn[i], 1)} %`);
  s += row(t("panel.agri"), t(`agri.${c.agri[i]}`)) + "</section>";

  const kinds = ["hydro", "solar", "wind", "biomass", "nuclear", "other"] as const;
  const kw = kinds.map((k) => c[`kw_${k}`][i] ?? 0);
  if (kw.some((v) => v > 0)) {
    s += `<section><h4>${t("panel.energy")} ${src("SFOE", "11,12,13")}</h4>`;
    kinds.forEach((k, j) => { if (kw[j] > 0) s += row(t(`kw.${k}`), kw[j] >= 1000 ? `${fmt(kw[j] / 1000, 1)} MW` : `${fmt(kw[j])} kW`); });
    for (const p of w.hydro.filter((x) => x.hex === i).slice(0, 4)) s += row(`💧 ${esc(p.name)}`, `${fmt(p.mw, 1)} MW · ${fmt(p.gwh)} GWh/a`);
    for (const p of w.nuclear.filter((x) => x.hex === i)) s += row(`☢ ${esc(p.name)}`, p.reactors.map((r) => `${esc(r.name)} ${fmt(r.mw_net)} MW (${esc(r.phase)})`).join(", "));
    s += "</section>";
  }

  if (c.rail[i] || c.trains[i] || c.n_cableway[i] || c.n_skilift[i]) {
    s += `<section><h4>${t("panel.rail")} ${src("opentransportdata.swiss GTFS · ARE · FOT · © swisstopo", "9,10,15,16")}</h4>`;
    if (c.station[i]) s += row(t("panel.station"), esc(c.station[i]));
    if (c.trains[i]) s += row(t("panel.trains"), fmt(c.trains[i]));
    if (c.n_cableway[i]) s += row(t("panel.cableways"), `${c.n_cableway[i]}: ${w.cableways.filter((x) => x.hex === i).slice(0, 3).map((x) => esc(x.name)).join(", ")}`);
    if (c.n_skilift[i]) s += row(t("panel.skilifts"), String(c.n_skilift[i]));
    s += "</section>";
  }

  const wn: string[] = [];
  if (c.unesco_c[i]) wn.push(`🏛 ${esc(w.wonderNames.unesco_c[c.unesco_c[i] - 1])}`);
  if (c.unesco_n[i]) wn.push(`🏔 ${esc(w.wonderNames.unesco_n[c.unesco_n[i] - 1])}`);
  if (c.npark[i]) wn.push(`🌲 ${t("wonder.npark")}`);
  if (c.bln[i]) wn.push(`🌄 BLN: ${esc(w.wonderNames.bln[c.bln[i] - 1])}`);
  if (c.ibex[i]) wn.push(`🐐 ${t("wonder.ibex")}: ${esc(w.wonderNames.ibex[c.ibex[i] - 1])}`);
  const kgs = w.kgsByHex[String(i)];
  if (kgs) wn.push(`🏰 ${t("wonder.kgs")} (${c.n_kgs[i]}): ${kgs.slice(0, 4).map(esc).join(" · ")}${c.n_kgs[i] > 4 ? " …" : ""}`);
  if (wn.length) s += `<section><h4>${t("panel.wonders")} ${src("FOC · FOEN · FOCP", "17,18,19,20,21,22")}</h4>${wn.map((x) => `<div class="wonder">${x}</div>`).join("")}</section>`;
  return s;
}

export function civHtml(id: number, w: World, figures = ""): string {
  const v = w.civs[id - 1];
  const col = CANTON_COLORS[id - 1];
  let s = `<div class="civ-head" style="border-color:${col}"><span class="civ-badge" style="background:${col}">${v.abbr}</span><div><div class="h-title">${esc(v.name)}</div>`;
  s += `<div class="h-sub">${t("civ.capital")}: ${v.capitals.map((x) => (x === "Bern" ? `★ ${esc(x)}` : esc(x))).join(" / ")}</div></div></div>`;
  s += figures; // (c) step 2: key figures with ranks and the Swiss average (cards.ts)
  s += `<section><h4>${t("civ.title")} ${src("FSO STATPOP 2025 · STATENT 2024 · © swisstopo", "5,8,2")}</h4>`;
  s += row(t("civ.pop"), fmt(v.pop)) + row(t("civ.jobs"), fmt(v.jobs)) + row(t("civ.area"), `${fmt(v.area_km2)} km²`) + row(t("civ.hexes"), fmt(v.hexes));
  s += `<div class="sub">${t("civ.sectors")}</div>` + bar([1, 2, 3].map((k) => ({ v: v[`jobs_s${k}` as "jobs_s1"], color: ["#6a994e", "#bc6c25", "#457b9d"][k - 1], label: t(`civ.s${k}`) })));
  s += `<div class="mini-legend">${[1, 2, 3].map((k) => `<span><i style="background:${["#6a994e", "#bc6c25", "#457b9d"][k - 1]}"></i>${t(`civ.s${k}`)} ${fmt((100 * v[`jobs_s${k}` as "jobs_s1"]) / (v.jobs || 1))} %</span>`).join("")}</div></section>`;
  const langs = Object.entries(v.lang_pop).sort((a, b) => b[1] - a[1]);
  const lnum: Record<string, number> = { de: 1, fr: 2, it: 3, rm: 4 };
  s += `<section><h4>${t("civ.lang")} ${src("FSO", "7")}</h4>` + bar(langs.map(([l, p]) => ({ v: p, color: LANG_COLORS[lnum[l] ?? 0], label: t(`lang.${lnum[l] ?? 0}`) })));
  s += `<div class="mini-legend">${langs.map(([l, p]) => `<span><i style="background:${LANG_COLORS[lnum[l] ?? 0]}"></i>${t(`lang.${lnum[l] ?? 0}`)} ${fmt((100 * p) / (v.pop || 1))} %</span>`).join("")}</div></section>`;
  const terr = Object.entries(v.terrain).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  s += `<section><h4>${t("civ.terrain")}</h4>` + bar(terr.map(([k, n]) => ({ v: n, color: TERRAIN_COLORS[k], label: t(`terrain.${k}`) })));
  s += `<div class="mini-legend">${terr.slice(0, 6).map(([k, n]) => `<span><i style="background:${TERRAIN_COLORS[k]}"></i>${t(`terrain.${k}`)} ${n}</span>`).join("")}</div></section>`;
  const kw = Object.entries(v.kw).filter(([, x]) => x > 0).sort((a, b) => b[1] - a[1]);
  const tot = kw.reduce((a, [, x]) => a + x, 0);
  s += `<section><h4>${t("civ.energy")} · ${fmt(tot / 1000)} MW ${src("SFOE", "11,12,13")}</h4>` + bar(kw.map(([k, x]) => ({ v: x, color: KW_COLORS[k], label: t(`kw.${k}`) })));
  s += `<div class="mini-legend">${kw.map(([k, x]) => `<span><i style="background:${KW_COLORS[k]}"></i>${t(`kw.${k}`)} ${fmt(x / 1000)} MW</span>`).join("")}</div></section>`;
  return s;
}
