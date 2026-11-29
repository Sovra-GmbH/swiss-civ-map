import "./style.css";
import { Vector3 } from "three";
import { loadAll, type Hexes, type Meta, type World } from "./data";
import { detectLang, fmt, getLang, LANGS, setLang, t, type Lang } from "./i18n";
import { buildLayer, CANTON_COLORS, dimWhere, inBrush, isolate, LAYER_GROUPS, type Brush, type Layer, type LayerId, type LensData, type Legend } from "./layers";
import { cantonScale, drawCantonMini } from "./compare";
import { COMPACT, HexMap, LOW_POWER, type ScreenRect } from "./map";
import { civHtml, hexHtml, hexName } from "./panel";
import { buildResources } from "./overlays";
import { buildGeography } from "./geography";
import { Trees } from "./trees";
import { Buildings } from "./buildings";
import { Alti3d } from "./alti3d";
import { FineGrid, FINE_LENSES } from "./fine";
import { tileCardHtml } from "./tilecard";
import { formatHash, parseHash } from "./deeplink";
import { setResourceKinds } from "./overlays";
import { TourPlayer, type TourData } from "./tours";
import { fill, glacierBit, loadHistory, populationDensity, railTrips, TIME_THEMES, TIME_YEARS, timeStatus, type History, type TimeTheme } from "./time";
import { populationYearLayer } from "./layers";
import { setGlacierRaster, setSnowMask } from "./surface";
import { dateOf, DEFAULT_SKY, hhmm, sunLight, YEAR, type SkyState, type SunLight } from "./sky";
import { fetchBin } from "./terrain";
import type { GeographyHandle } from "./geography";
import { DEFAULT_EXAG } from "./map";
import { Labels } from "./labels";
import { renderAlmanac, type AlmanacData, type Credit } from "./almanac";
import { cantonCardHtml, compareTableHtml, gemCardHtml, loadCards, type Cards } from "./cards";
import { Minimap } from "./minimap";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type OverlayId = "borders" | "rosti" | "rail" | "cities" | "resources" | "fog" | "water" | "roads" | "forest" | "buildings" | "grid" | "tiles";
const OVERLAYS: OverlayId[] = ["borders", "rail", "roads", "water", "forest", "buildings", "cities", "resources", "tiles", "grid", "rosti", "fog"];

interface State {
  layer: LayerId;
  overlays: Record<OverlayId, boolean>;
  pinned: number;
  /** the Gemeinde whose card is shown (set by a search; else the hex's labelled town, else its main Gemeinde) */
  gemBfs: number | null;
  hovered: number;
  tab: "hex" | "gem" | "civ";
}

async function boot() {
  setLang(detectLang());
  document.documentElement.lang = getLang();
  $("#loading-text").textContent = t("ui.loading");
  let data: { hexes: Hexes; world: World; meta: Meta };
  let map: HexMap;
  const tBoot = performance.now();
  // first-load speed: the hex data, the first view's terrain files and the tours are all requested at once
  const terrainFirst = HexMap.prefetch();
  const toursLoad: Promise<{ tours: TourData[] }> = fetch("data/tours.json").then((r) => (r.ok ? r.json() : { tours: [] })).catch(() => ({ tours: [] }));
  terrainFirst.catch(() => {}); // a failure is reported below, once
  // what the first frame does not need (geography, names, the 100 m land cover, snow, buildings) waits for it
  let firstRendered: () => void = () => {};
  const afterFirstRender = new Promise<void>((res) => { firstRendered = res; });
  try {
    data = await loadAll();
    map = await HexMap.create($("#map"), data.hexes, await terrainFirst);
  } catch (e) {
    $("#loading-text").textContent = `Error: ${(e as Error).message}`;
    return;
  }
  const { hexes, world, meta } = data;
  const st: State = {
    layer: "terrain",
    overlays: { borders: true, rosti: false, rail: true, cities: true, resources: true, fog: false, water: true, roads: true, forest: true, buildings: true, grid: true, tiles: true },
    pinned: -1, hovered: -1, gemBfs: null, tab: "hex",
  };

  // ---------- overlays
  buildResources(map, hexes, world);
  const trees = new Trees(map);
  map.addObject("forest", trees.group, true);
  const buildings = new Buildings(map);
  // step 5: swissALTI3D 2 m relief, streamed from swisstopo only when the camera is close to the high Alps
  const alti3d = new Alti3d(map, map.terrain.material);
  map.relief.add(alti3d.group);
  map.surface.uDetail.value = alti3d.rects;
  map.terrain.setDepthMaterial(alti3d.coarseDepthMaterial());
  // step 6: the fine (~500 m) hexes when zoomed in
  const fine = new FineGrid(map);
  let finePin = -1, fineHover = -1, sheetOpenedAt = -1e9;
  const fineAt = (x: number, y: number) => { if (fine.mix < 0.5) return -1; const g = map.groundAt(x, y); return g ? fine.locate(g.x, g.z) : -1; };
  const fineVisible = () => fine.supported && fine.mix > 0.5;
  const shownFine = () => (!fineVisible() ? -1 : st.pinned >= 0 ? finePin : fineHover);
  function updateFinePin() {
    const i = finePin;
    const c = fine.hexes.cols;
    map.surface.uFinePin.value.set(i >= 0 ? c.q[i] : 99999, i >= 0 ? c.r[i] : 99999);
    // with a fine tile pinned and shown, the 2 km outline would only confuse; zoomed out (or on a lens without 500 m
    // data) the 2 km outline comes back
    map.placeOutline("pin", i >= 0 && fineVisible() ? -1 : st.pinned);
  }
  map.addObject("buildings", buildings.group, true);
  const tourData = await toursLoad;
  const tours = new TourPlayer(map, tourData.tours);
  let geo: GeographyHandle | null = null;
  const geoReady = afterFirstRender.then(() => buildGeography(map)).then((r) => {
    geo = r; applyOverlays(); if (time.theme === "rail") applyTime();
    // polish 9: long tunnels (swissTLMRegio, >= 10 km) get a label above their middle, with their measured length
    // a bilingual source name ("Gotthard-Strassentunnel/Galleria stradale del San Gottardo") shows the part in the
    // UI language (Italian part for IT, else the first); the full name stays in the tooltip
    const short = (n: string) => { const p = n.split("/").map((q) => q.trim()); return p.length > 1 && getLang() === "it" ? p[1] : p[0]; };
    // priority like a town of 20-80k (they no longer push towns away); rail tunnels show only in years their track is drawn
    labels.setFeatures("tunnels", r.tunnels.map((x, k) => ({ name: x.name, x: x.x, z: x.z, path: x.path, cls: "tunnel", prio: 2e4 + x.km * 1e3,
      get text() { return `${short(x.name).replace(/</g, "&lt;")}<small>${fmt(Math.round(x.km))} km</small>`; },
      get title() { return `${x.name} · ${fmt(x.km, 1)} km (swissTLMRegio)`; },
      visible: () => (x.kind === "rail" ? st.overlays.rail && r.tunnelDrawn(k) : st.overlays.roads) })));
    return r;
  }).catch((e) => { console.warn("geography", e); return null; });
  const labels = new Labels($("#labels"), map, hexes, world, new Set(tourData.tours.flatMap((x) => x.stops.map((q) => q.name)).filter(Boolean) as string[]));
  const minimap = new Minimap($("#minimap"), map, hexes);
  map.onFrame.push(() => {
    if (st.overlays.cities) labels.update();
    if (!COMPACT.matches && !ui.clean && !ui.collapsed.minimap) { // skip the overview when it cannot be seen
      if (mmDirty && mmLayer) { minimap.paint(mmLayer); mmDirty = false; } // a lens change while it was hidden
      minimap.drawView();
    }
  });

  // fog of war: start with the 26 capitals revealed; hovering/clicking reveals more
  for (const c of world.cities) if (c.capital) map.reveal(c.hex, 4);

  function applyOverlays() {
    map.setSurfaceFlags(st.overlays.borders, st.overlays.rosti, st.overlays.grid ? 0.22 : 0);
    map.setVisible("rail", st.overlays.rail);
    map.setVisible("water", st.overlays.water);
    map.setVisible("lakes", st.overlays.water);
    map.setVisible("roads", st.overlays.roads);
    map.setVisible("forest", st.overlays.forest);
    trees.enabled = st.overlays.forest;
    map.setVisible("buildings", st.overlays.buildings);
    buildings.enabled = st.overlays.buildings;
    map.setVisible("resources", st.overlays.resources && (res.energy || res.wonders));
    setResourceKinds(res);
    // step 6: board tiles (bevel, and on the terrain lens a faint pattern per terrain class) and the fine grid lines
    applyFineCtl();
    renderQuick();
    labels.setVisible(st.overlays.cities);
    if (map.fog !== st.overlays.fog) { map.fog = st.overlays.fog; map.recolor(); }
  }

  // (c) step 1: the current lens, and a brushed range or isolated class of its legend (hexes outside are greyed)
  let lens: Layer | null = null, lensKey = "", lensAlpha = 0.72;
  let mmLayer: Layer | null = null, mmDirty = false; // the minimap's layer, painted when the minimap can be seen
  let brush: Brush = null, hoverBrush: Brush = null, brushRaf = 0;
  const lensData: LensData = {};
  // step 4: compare two lenses (divider on the map) or two cantons (side by side in the panel)
  const cmp: { mode: "off" | "lens" | "canton"; lensB: LayerId; frac: number; a: number; b: number } = { mode: "off", lensB: "growth", frac: 0.5, a: 1, b: 25 };
  let cmpLayerB: Layer | null = null;
  let cards: Cards | null = null, cardsErr = "", cardsLoading = false;
  function applyLayer() {
    // step 2: the time slider's population theme replaces the colour layer with that year's density
    const popYear = time.theme === "population" && time.h ? TIME_YEARS[time.yi] : 0;
    const dens = popYear ? populationDensity(time.h!, hexes, popYear) : null;
    if (!popYear && st.layer === "growth" && !lensData.d2020) {
      // growth 2020 -> 2025 uses the historic hectare densities: load them, then draw again
      loadHistory().then((h) => { lensData.d2020 = h.population.hexDensity["2020"]; lensData.d2025 = h.population.hexDensity["2025"]; if (st.layer === "growth") applyLayer(); }).catch((e) => console.warn("history", e));
    }
    if (!popYear && st.layer === "growth" && lensData.ch20 === undefined) {
      lensData.ch20 = 0; // asked once
      loadCards().then((c) => { cards = c; lensData.ch20 = c.ch.pop20; lensData.ch25 = c.ch.pop; if (st.layer === "growth") applyLayer(); }).catch(() => {});
    }
    const layer = popYear ? populationYearLayer(dens, t) : buildLayer(st.layer, hexes, world, t, lensData);
    const past = !!popYear && popYear !== 2025;
    if ($("#labels").classList.contains("past") !== past) { $("#labels").classList.toggle("past", past); labels.relabel(); } // widths change
    // the brush stays while only the year changes (same scale); another lens starts without one
    const key = popYear ? "popyear" : st.layer;
    if (key !== lensKey) { brush = null; hoverBrush = null; lensKey = key; }
    lens = layer;
    lensAlpha = popYear ? 0.72 : st.layer === "terrain" ? 0.28 : 0.72;
    paintLens();
    applyCompare(false); // (before the legend: the right lens's legend block is rebuilt in the new language)
    renderLegend(layer.legend);
    if (cmp.mode === "canton") renderPanel();
    $("#layers-btn-label").textContent = popYear ? `${t("layer.population")} ${popYear}` : t(`layer.${st.layer}`);
    scheduleHash();
  }
  function paintLens() {
    if (!lens) return;
    const b = hoverBrush ?? brush;
    let shown = isolate(lens, b);
    // step 4: comparing two cantons, the other cantons are greyed
    if (cmp.mode === "canton") { const ca = cmp.a, cb = cmp.b, base = shown; shown = dimWhere(base, (i) => hexes.cols.canton[i] === ca || hexes.cols.canton[i] === cb); }
    // on the terrain lens (drawn faintly) an isolation would hardly show: the hex colours come up while it is active
    map.setLayer(shown, (b || cmp.mode === "canton") && st.layer === "terrain" && lensKey === "terrain" ? 0.72 : lensAlpha);
    mmLayer = shown;
    if (!COMPACT.matches && !ui.clean && !ui.collapsed.minimap) { minimap.paint(shown); mmDirty = false; } else mmDirty = true;
    paintFine();
    updateBrushUI();
  }
  /** board tiles (bevel; patterns on the terrain lens only) and the fine grid lines (with the hex grid checkbox) */
  function applyFineCtl() {
    const fc = map.surface.uFineCtl.value;
    fc.y = st.overlays.tiles ? 1 : 0;
    fc.w = st.overlays.tiles && st.layer === "terrain" && lensKey !== "popyear" ? 1 : 0;
    fc.z = st.overlays.grid ? (st.overlays.tiles ? 0.3 : 0.2) : 0;
  }
  /** the fine grid in the current lens (same scale, brush and canton greying); lenses without fine data stay on 2 km */
  let fineLayer: Layer | null = null;
  function paintFine(from = 0) {
    fine.supported = lensKey !== "popyear" && FINE_LENSES.includes(st.layer) && cmp.mode !== "lens";
    applyFineCtl();
    if (!fine.supported || !fine.hexes.count) { fineLayer = null; return; }
    if (fine.mix === 0 && map.distance() > 45) { fine.dirty = true; return; } // repainted when it fades in again
    fine.dirty = false;
    // growth on 500 m tiles from their own 2020 and 2025 hectares; the national change from the official totals
    const fc = fine.hexes.cols as unknown as Record<string, (number | null)[]>;
    const fdat: LensData = st.layer === "growth"
      ? { d2020: fc.pop2020.map((p, i) => (p ?? 0) / Math.max(fc.area_km2[i] ?? 0.2165, 0.005)), d2025: fc.pop.map((p, i) => (p ?? 0) / Math.max(fc.area_km2[i] ?? 0.2165, 0.005)), ch20: lensData.ch20, ch25: lensData.ch25 }
      : lensData;
    fineLayer = buildLayer(st.layer, fine.hexes, world, t, fdat);
    let fl = isolate(fineLayer, hoverBrush ?? brush);
    if (cmp.mode === "canton") { const ca = cmp.a, cb = cmp.b, fc = fine.hexes.cols.canton, base = fl; fl = dimWhere(base, (i) => fc[i] === ca || fc[i] === cb); }
    fine.paint(fl, from);
  }
  function setBrush(b: Brush, hover = false) {
    if (hover) hoverBrush = b; else { brush = b; hoverBrush = null; }
    if (!brushRaf) brushRaf = requestAnimationFrame(() => { brushRaf = 0; paintLens(); });
  }
  /** The brushed range on the scale, the isolated class, and what they hold (hexes, residents) */
  function updateBrushUI() {
    const b = hoverBrush ?? brush, L = lens;
    let read = "";
    if (b && L) {
      let n = 0, pop = 0;
      const fl = fineVisible() ? fineLayer : null;
      if (fl) { for (let i = 0; i < fine.hexes.count; i++) if (inBrush(fl, b, i)) { n++; pop += fine.hexes.cols.pop[i] ?? 0; } }
      else for (let i = 0; i < hexes.count; i++) if (inBrush(L, b, i)) { n++; pop += hexes.cols.pop[i] ?? 0; }
      // the scale ends hold every value beyond them: an end of the brush there reads "≤" / "≥"
      const lo = b.kind === "range" ? (b.t0 <= 0.001 ? `≤ ${L.at?.(0) ?? ""}` : L.at?.(b.t0) ?? "") : "";
      const hi = b.kind === "range" ? (b.t1 >= 0.999 ? `≥ ${L.at?.(1) ?? ""}` : L.at?.(b.t1) ?? "") : "";
      const what = b.kind === "range" ? `${lo} – ${hi}` : L.legend.items?.[b.k]?.label ?? "";
      const popTxt = lensKey === "popyear" ? "" : ` · ${fill(t("legend.residents"), { n: fmt(pop) })}`;
      read = `<b>${esc(what)}</b> · ${fill(t(fl ? "legend.tiles" : "legend.hexes"), { n: fmt(n), all: fmt(fl ? fine.hexes.count : hexes.count) })}${popTxt}`;
    }
    document.querySelectorAll<HTMLElement>(".lg-read").forEach((el) => {
      el.innerHTML = read || esc(t(lens?.legend.kind === "ramp" ? (COMPACT.matches ? "legend.brushTouch" : "legend.brush") : (COMPACT.matches ? "legend.isolateTouch" : "legend.isolate")));
      el.classList.toggle("on", !!read);
    });
    document.querySelectorAll<HTMLElement>(".lg-clear").forEach((el) => { el.hidden = !brush; });
    // phones: the legend is in the drawer; a chip on the map says what is isolated and clears it
    const chip = $("#brush-chip") as HTMLButtonElement;
    chip.hidden = !(brush && COMPACT.matches && !ui.clean && !$("#controls").classList.contains("open"));
    if (!chip.hidden && L) {
      const b2 = brush!;
      $("#brush-chip-l").textContent = b2.kind === "range" ? `${b2.t0 <= 0.001 ? `≤ ${L.at?.(0)}` : L.at?.(b2.t0)} – ${b2.t1 >= 0.999 ? `≥ ${L.at?.(1)}` : L.at?.(b2.t1)}` : L.legend.items?.[b2.k]?.label ?? "";
      chip.setAttribute("aria-label", `${t("legend.all")}: ${$("#brush-chip-l").textContent}`);
    }
    document.querySelectorAll<HTMLElement>(".lg-sel").forEach((el) => {
      if (b?.kind === "range") { el.hidden = false; el.style.left = `${b.t0 * 100}%`; el.style.width = `${Math.max(0.6, (b.t1 - b.t0) * 100)}%`; } else el.hidden = true;
    });
    document.querySelectorAll<HTMLElement>(".lg-ramp-wrap").forEach((el) => {
      el.setAttribute("aria-valuetext", b?.kind === "range" ? `${L?.at?.(b.t0)} – ${L?.at?.(b.t1)}` : t("legend.all"));
    });
    document.querySelectorAll<HTMLElement>(".lg-item").forEach((el) => {
      const on = b?.kind === "cat" && Number(el.dataset.k) === b.k;
      el.classList.toggle("on", on); el.classList.toggle("off", b?.kind === "cat" && !on);
      el.setAttribute("aria-pressed", String(brush?.kind === "cat" && Number(el.dataset.k) === brush.k));
    });
  }

  // ---------- UI text
  function renderChrome() {
    $("#attrib-t").textContent = t("attrib.data");
    $("#attrib-btn").textContent = t("attrib.link");
    $("#title").textContent = t("title");
    $("#subtitle").textContent = t("subtitle");
    $("#layers-h").textContent = t("ui.layers");
    $("#overlays-h").textContent = t("ui.overlays");
    $("#credits-btn").textContent = t("ui.credits");
    $("#reset-btn").title = t("ui.reset");
    ($("#search") as HTMLInputElement).placeholder = t(COMPACT.matches ? "ui.searchShort" : "ui.search");
    $("#layers-btn").setAttribute("aria-label", t("ui.layers"));
    for (const id of ["#controls-close", "#sheet-close", "#credits-close"]) $(id).setAttribute("aria-label", t("ui.close"));
    $("#layers").innerHTML = LAYER_GROUPS.map(([g, ls]) => `<div class="opt-grp" role="group" aria-label="${t(`lgroup.${g}`)}"><div class="opt-g">${t(`lgroup.${g}`)}</div>${ls.map((l) => `<label class="opt"><input type="radio" name="layer" value="${l}" ${l === st.layer ? "checked" : ""}><span>${t(`layer.${l}`)}</span></label>`).join("")}</div>`).join("");
    $("#overlays").innerHTML = OVERLAYS.map((o) => `<label class="opt"><input type="checkbox" value="${o}" ${st.overlays[o] ? "checked" : ""}><span>${t(`overlay.${o}`)}</span></label>`).join("");
    $("#langs").innerHTML = LANGS.map((l) => `<button data-lang="${l}" class="${l === getLang() ? "on" : ""}">${l.toUpperCase()}</button>`).join("");
    renderQuick();
    $("#compare-h").textContent = t("cmp.title");
    $("#cmp-mode").setAttribute("aria-label", t("cmp.title"));
    $("#cmp-mode").innerHTML = (["off", "lens", "canton"] as const).map((m) => `<button type="button" role="radio" data-v="${m}">${t(`cmp.${m}`)}</button>`).join("");
    $("#cmp-lens-l").textContent = t("cmp.right");
    $("#cmp-lens-b").innerHTML = LAYER_GROUPS.map(([g, ls]) => `<optgroup label="${esc(t(`lgroup.${g}`))}">${ls.map((l) => `<option value="${l}">${esc(t(`layer.${l}`))}</option>`).join("")}</optgroup>`).join("");
    for (const id of ["#cmp-a", "#cmp-b"]) $(id).innerHTML = world.civs.map((c) => `<option value="${c.id}">${c.abbr} · ${esc(c.name)}</option>`).join("");
    renderCompareUI();
    $("#tab-hex").textContent = t("panel.terrain");
    $("#tab-civ").textContent = t("panel.canton");
    $("#tab-gem").textContent = t("panel.gemeinde");
    $("#minimap-h").textContent = t("ui.minimap");
    $("#view-h").textContent = t("ui.view");
    $("#tours-h").textContent = t("ui.tours");
    document.querySelectorAll<HTMLElement>(".card-src").forEach((b) => { b.textContent = t("alm.link"); });
    $("#sky-h").textContent = t("ui.sky");
    $("#sky-date-l").textContent = t("sky.date");
    $("#sky-time-l").textContent = t("sky.time");
    $("#sky-snow-l").textContent = t("sky.snow");
    for (const [id, opts, cur] of [["#sky-mode", ["map", "real"], sky.mode], ["#sky-place", ["bern", "view"], sky.place]] as const) {
      const focused = (document.activeElement as HTMLElement | null)?.closest(id) ? cur : null;
      $(id).setAttribute("aria-label", t(id === "#sky-mode" ? "sky.light" : "sky.place"));
      $(id).innerHTML = opts.map((o) => `<button type="button" role="radio" aria-checked="${o === cur}" tabindex="${o === cur ? 0 : -1}" class="${o === cur ? "on" : ""}" data-v="${o}">${t(`sky.${o}`)}</button>`).join("");
      if (focused) ($(`${id} [data-v="${focused}"]`) as HTMLElement).focus();
    }
    skyKey = "";
    $("#time-h").textContent = t("ui.time");
    $("#time-year-l").textContent = t("time.year");
    const focusTheme = (document.activeElement as HTMLElement | null)?.closest("#time-themes") ? time.theme : null;
    $("#time-themes").setAttribute("aria-label", t("ui.time"));
    $("#time-themes").innerHTML = TIME_THEMES.map((th) => `<button type="button" role="radio" aria-checked="${th === time.theme}" tabindex="${th === time.theme ? 0 : -1}" class="${th === time.theme ? "on" : ""}" data-theme="${th}">${t(`time.${th}`)}</button>`).join("");
    if (focusTheme) ($(`#time-themes [data-theme="${focusTheme}"]`) as HTMLElement).focus();
    renderTime();
    $("#tours").innerHTML = tours.tours.map((x) => {
      const a = x.stops[0]?.name ?? "", b = x.stops[x.stops.length - 1]?.name ?? "";
      const via = x.id === "rostigraben" ? `${x.stops.find((q) => q.name)?.name ?? ""} → ${[...x.stops].reverse().find((q) => q.name)?.name ?? ""}` : `${a} → ${b}`;
      return `<button class="tour${tours.tour?.id === x.id ? " on" : ""}" data-tour="${x.id}"><span class="tri" aria-hidden="true">▶</span><span>${t(`tour.${x.id}`)}<small>${via}</small></span></button>`;
    }).join("");
    $("#tour-stop").setAttribute("aria-label", t("tour.stop"));
    $("#tour-stop").title = t("tour.stop");
    $("#tour-share").setAttribute("aria-label", t("tour.copy"));
    $("#tour-share").title = t("tour.share");
    renderTourBar(true);
    $("#clean-btn-label").textContent = t("ui.clean");
    $("#clean-btn").title = t("ui.cleanTitle");
    $("#clean-btn").setAttribute("aria-label", t("ui.cleanTitle"));
    $("#restore-label").textContent = t("ui.restore");
    $("#restore-btn").title = `${t("ui.restore")} (H)`;
    $("#sliders").innerHTML = `<label class="sld"><span>${t("ui.relief")}</span><input id="exag" type="range" min="1" max="4" step="0.1" value="${map.exag}"><output>×${map.exag.toFixed(1)}</output></label>`
      + `<label class="sld"><span>${t("ui.hexColour")}</span><input id="hexop" type="range" min="0" max="1" step="0.05" value="${map.overlayStrength}"><output>${Math.round(map.overlayStrength * 100)}%</output></label>`;
    renderPanel();
  }

  function renderLegend(lg: Legend) {
    let s = "";
    const canBrush = lg.kind === "categorical" ? !!lens?.cat : !!lens?.pos;
    if (lg.kind === "categorical") {
      // a class isolates on hover and (sticky) on click or tap (only lenses that say which class a hex is in)
      s += `<div class="lg-items ${lg.items!.length > 12 ? "cols" : ""}">${lg.items!.map((x, k) => (canBrush
        ? `<button type="button" class="lg-item" data-k="${k}" aria-pressed="false"><i style="background:${x.color}"></i>${x.label}</button>`
        : `<span><i style="background:${x.color}"></i>${x.label}</span>`)).join("")}</div>`;
    } else if (!canBrush) {
      const grad = lg.stops!.map(([p, c]) => `${c} ${p * 100}%`).join(",");
      s += `<div class="lg-ramp" style="background:linear-gradient(90deg,${grad})"></div><div class="lg-ends"><span>${lg.min}</span><span>${lg.max}</span></div><div class="lg-unit">${lg.unit ?? ""}</div>`;
    } else {
      // brushable scale: drag to isolate a range, tap for a band around a value, hover to preview (mouse), arrows (keys)
      const grad = lg.stops!.map(([p, c]) => `${c} ${p * 100}%`).join(",");
      s += `<div class="lg-ramp-wrap" tabindex="0" role="slider" aria-label="${esc(t("legend.brush"))}" aria-valuemin="0" aria-valuemax="100"><div class="lg-ramp" style="background:linear-gradient(90deg,${grad})"></div><div class="lg-sel" hidden></div></div><div class="lg-ends"><span>${lg.min}</span><span>${lg.max}</span></div><div class="lg-unit">${lg.unit ?? ""}</div>`;
    }
    if (canBrush) s += `<div class="lg-brushbar"><span class="lg-read" aria-live="polite"></span><button type="button" class="lg-clear" hidden>${t("legend.all")}</button></div>`;
    if (lg.nodata || lg.extra) s += `<div class="lg-items lg-nd">${[lg.nodata, ...(lg.extra ?? [])].filter(Boolean).map((x) => `<span><i style="background:${x!.color}"></i>${x!.label}</span>`).join("")}</div>`;
    if (lg.note) s += `<p class="lg-note">${esc(lg.note)}</p>`;
    const popYear = time.theme === "population" ? TIME_YEARS[time.yi] : 0;
    $("#legend-h").textContent = popYear ? `${t("layer.population")} ${popYear}` : t(`layer.${st.layer}`);
    // the lens cites its sources (credit lines as SOURCES.md requires them) and links to the Almanac
    // a long credit (the swissALTIRegio wording) shows its first part here; the Almanac has it in full
    const short = (c: string) => {
      const b = c.replace(/^(Data source|Source|Data|Quelle|Fonte):\s*/i, "").split(/;\s/)[0];
      return b.length > 120 ? `${b.slice(0, b.lastIndexOf(" ", 120))}…` : b;
    };
    const lines = [...new Set(layerSrc().map((n) => credits.find((c) => c.n === n)?.credit).filter(Boolean).map((c) => short(c!)))];
    // source and vintage (data year or survey period, from SOURCES.md)
    // a vintage only for a year that has data (a blank year has none: the time note gives the reason)
    const kind = popYear && time.h ? time.h.population.kind[String(popYear)] : undefined;
    const vint = popYear ? (kind ? fill(t(kind === "gemeinde" ? "vint.popGem" : popYear >= 2010 ? "vint.popStatpop" : "vint.popCensus"), { year: String(popYear) }) : "") : lg.vintage;
    // the time slider's rail and glacier years recolour the map too: the legend names their source and year
    const tyear = TIME_YEARS[time.yi];
    const tline = time.h && (time.theme === "rail" || time.theme === "glaciers") && hasData(time.theme, tyear)
      ? `<br>${t(`time.${time.theme}`)} ${tyear}: ${time.theme === "rail"
        ? esc(fill(t(tyear === 2026 ? "time.railSrcNow" : "time.railSrcArch"), { day: time.h.rail.day[String(tyear)] ?? "" }))
        : esc(short((credits.find((c) => c.n === "32")?.credit ?? "").replace("<year>", String(tyear))))}` : "";
    // the rail years recolour the track: their scale (trains per weekday, the same in every year)
    if (time.h && time.theme === "rail") {
      s += `<div class="lg-cmp lg-rail"><div class="lg-title">${t("time.rail")} ${hasData("rail", tyear) ? tyear : ""}</div><div class="lg-ramp" style="background:linear-gradient(90deg,#4b3020,#ff9a1f)"></div><div class="lg-ends"><span>1</span><span>≥ 1'300</span></div><div class="lg-unit">${t("legend.railUnit")}</div>`
        + `<div class="lg-items lg-nd"><span><i style="background:#6d655a"></i>${t("legend.railIdle")}</span><span><i style="background:#8a8f88"></i>${t("legend.railNoData")}</span></div></div>`;
    }
    s += `<p class="lg-src">${t("legend.source")}: ${lines.map((l) => esc(l!)).join(" · ")}${vint ? `<br>${t("legend.vintage")}: ${esc(vint)}` : ""}${tline} <button type="button" class="card-src" data-src="legend">${t("alm.link")}</button></p>`;
    // step 4: the lens right of the divider has its own legend (same rules: colours, ends, source, vintage)
    if (cmp.mode === "lens" && cmpLayerB) {
      const lb = cmpLayerB.legend;
      const grad = lb.kind === "ramp" ? lb.stops!.map(([p, c]) => `${c} ${p * 100}%`).join(",") : "";
      const srcB = [...new Set((LAYER_SRC[cmp.lensB] ?? []).map((n) => credits.find((c) => c.n === n)?.credit).filter(Boolean).map((c) => short(c!)))];
      s += `<div class="lg-cmp"><div class="lg-title">${t("cmp.right")}: ${t(`layer.${cmp.lensB}`)}</div>`
        + (lb.kind === "ramp" ? `<div class="lg-ramp" style="background:linear-gradient(90deg,${grad})"></div><div class="lg-ends"><span>${lb.min}</span><span>${lb.max}</span></div><div class="lg-unit">${lb.unit ?? ""}</div>`
          : `<div class="lg-items ${lb.items!.length > 12 ? "cols" : ""}">${lb.items!.map((x) => `<span><i style="background:${x.color}"></i>${x.label}</span>`).join("")}</div>`)
        + (lb.nodata || lb.extra ? `<div class="lg-items lg-nd">${[lb.nodata, ...(lb.extra ?? [])].filter(Boolean).map((x) => `<span><i style="background:${x!.color}"></i>${x!.label}</span>`).join("")}</div>` : "")
        + (lb.note ? `<p class="lg-note">${esc(lb.note)}</p>` : "")
        + `<p class="lg-src">${t("legend.source")}: ${srcB.map((l) => esc(l!)).join(" · ")}${lb.vintage ? `<br>${t("legend.vintage")}: ${esc(lb.vintage)}` : ""}</p></div>`;
    }
    $("#legend-body").innerHTML = s;
    $("#legend-m").innerHTML = `<div class="lg-title">${popYear ? `${t("layer.population")} ${popYear}` : t(`layer.${st.layer}`)}</div>${s}`; // inside the layers drawer on phones
    document.querySelectorAll<HTMLElement>(".card-src").forEach((b) => { b.textContent = t("alm.link"); });
    updateBrushUI();
  }

  // the desktop controls panel ends above the legend card, whatever the legend's height
  new ResizeObserver(() => {
    const lg = $("#legend"), h = getComputedStyle(lg).display === "none" ? 0 : lg.getBoundingClientRect().height;
    document.documentElement.style.setProperty("--legend-h", `${Math.round(h)}px`);
  }).observe($("#legend"));

  // ---------- step 4: compare
  /** the lens on the map as named in the UI (the time slider's population year when it is shown) */
  function shownLensName(): string {
    const popYear = time.theme === "population" && time.h ? TIME_YEARS[time.yi] : 0;
    return popYear ? `${t("layer.population")} ${popYear}` : t(`layer.${st.layer}`);
  }
  /** both canton mini maps at one scale (km per pixel), so their sizes compare */
  function drawMinis() {
    const cvs = [...document.querySelectorAll<HTMLCanvasElement>("#panel-body canvas.cmp-mini")];
    if (!cvs.length || !lens) return;
    const W = cvs[0].clientWidth, H = cvs[0].clientHeight;
    if (!W || !H) return;
    const sc = cantonScale([cmp.a, cmp.b], hexes, map.geo, W, H);
    for (const cv of cvs) drawCantonMini(cv, Number(cv.dataset.canton), hexes, map.geo, lens, sc);
  }
  new ResizeObserver(() => { if (cmp.mode === "canton") drawMinis(); }).observe($("#panel-body"));
  function placeSplit() {
    cmp.frac = clampSplit(cmp.frac);
    const W = map.width, x = cmp.frac * W;
    const el = $("#split");
    el.style.setProperty("--x", `${x}px`);
    const h = $("#split-handle");
    h.setAttribute("aria-valuenow", String(Math.round(cmp.frac * 100)));
    h.setAttribute("aria-valuetext", `${Math.round(cmp.frac * 100)} %`);
    map.setSplitX(x);
  }
  function applyCompare(fly = false) {
    const lensOn = cmp.mode === "lens";
    if (lensOn) {
      if (cmp.lensB === "growth" && !lensData.d2020) {
        loadHistory().then((h) => { lensData.d2020 = h.population.hexDensity["2020"]; lensData.d2025 = h.population.hexDensity["2025"]; applyCompare(); if (lens) renderLegend(lens.legend); }).catch((e) => console.warn("history", e));
      }
      cmpLayerB = buildLayer(cmp.lensB, hexes, world, t, lensData);
      map.setSplit(cmpLayerB, cmp.lensB === "terrain" ? 0.28 : 0.72, cmp.frac * map.width);
    } else { cmpLayerB = null; map.setSplit(null); }
    $("#split").hidden = !lensOn;
    if (lensOn) {
      placeSplit();
      $("#split-a").textContent = shownLensName();
      $("#split-b").textContent = t(`layer.${cmp.lensB}`);
      $("#split-handle").setAttribute("aria-label", t("cmp.handle"));
    }
    if (fly && cmp.mode === "canton") {
      // frame both cantons; on phones the drawer closes and the sheet opens with the comparison
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (let i = 0; i < hexes.count; i++) {
        const k = hexes.cols.canton[i];
        if (k !== cmp.a && k !== cmp.b) continue;
        x0 = Math.min(x0, map.geo.x[i]); x1 = Math.max(x1, map.geo.x[i]); z0 = Math.min(z0, map.geo.z[i]); z1 = Math.max(z1, map.geo.z[i]);
      }
      if (COMPACT.matches) { setDrawer(false); setSheet(true); }
      if (x0 < Infinity) { yieldCamera(); flyToBoxFree([x0, z0, x1, z1]); }
    }
    renderCompareUI();
  }
  function renderCompareUI() {
    $("#cmp-mode").querySelectorAll("button").forEach((b) => { const on = (b as HTMLElement).dataset.v === cmp.mode; b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; });
    $("#cmp-lens").hidden = cmp.mode !== "lens";
    $("#cmp-canton").hidden = cmp.mode !== "canton";
    ($("#cmp-lens-b") as HTMLSelectElement).value = cmp.lensB;
    ($("#cmp-a") as HTMLSelectElement).value = String(cmp.a);
    ($("#cmp-b") as HTMLSelectElement).value = String(cmp.b);
    $("#cmp-note").textContent = cmp.mode === "lens" ? t("cmp.noteLens") : cmp.mode === "canton" ? t("cmp.noteCanton") : "";
    $(".card[data-card=\"compare\"]").classList.toggle("off", cmp.mode === "off");
  }
  function setCompare(mode: "off" | "lens" | "canton") {
    if (mode === cmp.mode) return;
    cmp.mode = mode;
    paintLens(); // canton greying on or off; the 500 m grid off while two lenses are compared, back after
    applyCompare(mode === "canton");
    renderLegend(lens!.legend);
    renderPanel();
    scheduleHash();
    if (mode === "lens" && COMPACT.matches) setDrawer(false); // the divider is on the map: show it
  }
  $("#cmp-mode").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("button") as HTMLElement | null;
    if (b?.dataset.v) setCompare(b.dataset.v as "off" | "lens" | "canton");
  });
  $("#cmp-mode").addEventListener("keydown", (e) => {
    const modes = ["off", "lens", "canton"] as const, k = modes.indexOf(cmp.mode);
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const m = modes[(k + d + 3) % 3];
    setCompare(m);
    ($(`#cmp-mode [data-v="${m}"]`) as HTMLElement).focus();
  });
  $("#cmp-lens-b").addEventListener("change", (e) => { cmp.lensB = (e.target as HTMLSelectElement).value as LayerId; applyCompare(); renderLegend(lens!.legend); });
  for (const id of ["#cmp-a", "#cmp-b"]) $(id).addEventListener("change", (e) => {
    const v = Number((e.target as HTMLSelectElement).value);
    if (id === "#cmp-a") cmp.a = v; else cmp.b = v;
    paintLens(); applyCompare(true); renderPanel();
  });
  // the divider: drag (mouse, touch, pen) or arrow keys on its handle
  let splitDrag = -1;
  /** the divider's range: the map area that no side panel covers (desktop), 5-95 % of the width (phones) */
  const splitRange = (): [number, number] => {
    const W = map.width;
    if (COMPACT.matches || ui.clean) return [0.05, 0.95];
    const vis = (sel: string) => { const e = document.querySelector<HTMLElement>(sel); return e && getComputedStyle(e).display !== "none" ? e.getBoundingClientRect() : null; };
    const l = Math.max(vis("#controls")?.right ?? 0, vis("#legend")?.right ?? 0) + 24, r = (vis("#panel")?.left ?? W) - 24;
    return r - l > 80 ? [l / W, r / W] : [0.05, 0.95];
  };
  const clampSplit = (f: number) => { const [a, b] = splitRange(); return Math.min(b, Math.max(a, f)); };
  const splitMove = (x: number) => { cmp.frac = clampSplit(x / map.width); placeSplit(); };
  $("#split").addEventListener("pointerdown", (e) => {
    if (!(e.target as HTMLElement).closest("#split-handle, .split-line")) return;
    e.preventDefault();
    splitDrag = e.pointerId;
    ($("#split") as HTMLElement).setPointerCapture?.(e.pointerId);
  });
  $("#split").addEventListener("pointermove", (e) => { if (e.pointerId === splitDrag) splitMove(e.clientX); });
  const splitEnd = (e: PointerEvent) => { if (e.pointerId === splitDrag) splitDrag = -1; };
  $("#split").addEventListener("pointerup", splitEnd);
  $("#split").addEventListener("pointercancel", splitEnd);
  $("#split-handle").addEventListener("keydown", (e) => {
    const d = e.key === "ArrowRight" ? 0.05 : e.key === "ArrowLeft" ? -0.05 : e.key === "Home" ? -1 : e.key === "End" ? 1 : 0;
    if (!d) return;
    e.preventDefault();
    cmp.frac = clampSplit(cmp.frac + d);
    placeSplit();
  });
  window.addEventListener("resize", () => { if (cmp.mode === "lens") placeSplit(); });

  // ---------- step 6 (Europeciv (d)): a compact layer menu on the map for roads, rail, energy and wonders
  const res = { energy: true, wonders: true };
  function renderQuick() {
    const on: Record<string, boolean> = { roads: st.overlays.roads, rail: st.overlays.rail, energy: st.overlays.resources && res.energy, wonders: st.overlays.resources && res.wonders };
    document.querySelectorAll<HTMLButtonElement>("#quick button").forEach((b) => { const v = on[b.dataset.q!]; b.classList.toggle("on", v); b.setAttribute("aria-pressed", String(v)); b.title = t(`quick.${b.dataset.q}`); b.setAttribute("aria-label", t(`quick.${b.dataset.q}`)); });
  }
  $("#quick").addEventListener("click", (e) => {
    const q = (e.target as HTMLElement).closest<HTMLButtonElement>("button")?.dataset.q;
    if (!q) return;
    if (q === "roads" || q === "rail") st.overlays[q] = !st.overlays[q];
    else {
      const k = q as "energy" | "wonders";
      if (!st.overlays.resources) { st.overlays.resources = true; res.energy = false; res.wonders = false; }
      res[k] = !res[k];
      st.overlays.resources = res.energy || res.wonders;
    }
    const cb = $(`#overlays input[value="${q === "energy" || q === "wonders" ? "resources" : q}"]`) as HTMLInputElement | null;
    if (cb) cb.checked = q === "roads" || q === "rail" ? st.overlays[q as "roads" | "rail"] : st.overlays.resources;
    applyOverlays();
    scheduleHash();
  });

  // ---------- step 6 (Europeciv (d)): the link is the view (camera, lens, selection, year, compare); #tour= still wins
  let hashTimer = 0, applyingHash = false, pendingFine: [number, number] | null = null;
  function viewHash(): string {
    if (tours.tour) return formatHash({ tour: tours.tour.id });
    const tg = map.controls.target, cam = map.camera.position, off = cam.clone().sub(tg), d = off.length();
    const az = (Math.atan2(off.x, off.z) * 180) / Math.PI, pol = (Math.acos(Math.min(1, Math.max(-1, off.y / d))) * 180) / Math.PI;
    return formatHash({
      cam: { x: tg.x, z: tg.z, d, az, pol }, lens: st.layer, sel: st.pinned >= 0 ? st.pinned : undefined,
      fine: finePin >= 0 ? [fine.hexes.cols.q[finePin], fine.hexes.cols.r[finePin]] : undefined,
      time: time.theme !== "off" ? { theme: time.theme, year: TIME_YEARS[time.yi] } : undefined,
      cmp: cmp.mode === "lens" ? `lens:${cmp.lensB}:${cmp.frac.toFixed(2)}` : cmp.mode === "canton" ? `canton:${cmp.a}:${cmp.b}` : undefined,
    });
  }
  function scheduleHash() {
    if (applyingHash) return;
    clearTimeout(hashTimer);
    hashTimer = window.setTimeout(() => { if (applyingHash) return; const h = viewHash(); if (h !== location.hash) history.replaceState(null, "", h || location.pathname + location.search); }, 600);
  }
  map.controls.addEventListener("end", () => scheduleHash());
  map.onUserCamera.push(() => scheduleHash());
  async function applyViewHash(h: string) {
    const v = parseHash(h);
    if (v.tour || (!v.cam && !v.lens && v.sel === undefined && !v.time && !v.cmp)) return false;
    applyingHash = true;
    clearTimeout(hashTimer);
    try {
      if (v.lens && (LAYER_GROUPS.some(([, ls]) => ls.includes(v.lens as LayerId)))) { st.layer = v.lens as LayerId; const r = $(`#layers input[value="${v.lens}"]`) as HTMLInputElement | null; if (r) r.checked = true; applyLayer(); }
      if (v.time && TIME_THEMES.includes(v.time.theme as TimeTheme) && TIME_YEARS.includes(v.time.year)) { setTimeTheme(v.time.theme as TimeTheme); await applyTime(); time.yi = TIME_YEARS.indexOf(v.time.year); renderTime(); await applyTime(); }
      if (v.cmp) {
        const [m, a, b] = v.cmp.split(":");
        if (m === "lens" && LAYER_GROUPS.some(([, ls]) => ls.includes(a as LayerId))) { cmp.lensB = a as LayerId; cmp.frac = Math.min(0.95, Math.max(0.05, Number(b))); setCompare("lens"); }
        if (m === "canton" && Number(a) >= 1 && Number(a) <= 26 && Number(b) >= 1 && Number(b) <= 26) { cmp.a = Number(a); cmp.b = Number(b); setCompare("canton"); }
      }
      if (v.sel !== undefined && v.sel < hexes.count) pinHex(v.sel);
      pendingFine = v.fine ?? null; // pinned when its tile has loaded
      if (v.cam) {
        const { x, z, d, az, pol } = v.cam, y = map.groundY(x, z) ?? 0.6 * map.exag;
        const a = (az * Math.PI) / 180, p = (pol * Math.PI) / 180;
        map.cancelCamera();
        map.controls.target.set(x, y, z);
        map.camera.position.set(x + d * Math.sin(p) * Math.sin(a), y + d * Math.cos(p), z + d * Math.sin(p) * Math.cos(a));
      }
      return true;
    } finally { applyingHash = false; scheduleHash(); }
  }

  // ---------- legend brushing (both copies of the legend: the desktop card and the phone drawer)
  let drag: { el: HTMLElement; t0: number; x0: number; moved: boolean; id: number } | null = null;
  const tAt = (el: HTMLElement, x: number) => { const r = el.getBoundingClientRect(); return Math.min(1, Math.max(0, (x - r.left) / (r.width || 1))); };
  const band = (x: number, w = 0.06): Brush => ({ kind: "range", t0: Math.max(0, x - w), t1: Math.min(1, x + w) });
  document.addEventListener("pointerdown", (e) => {
    const w = (e.target as HTMLElement).closest<HTMLElement>(".lg-ramp-wrap");
    if (!w || e.button > 0) return;
    e.preventDefault();
    w.setPointerCapture?.(e.pointerId);
    drag = { el: w, t0: tAt(w, e.clientX), x0: e.clientX, moved: false, id: e.pointerId };
  });
  document.addEventListener("pointermove", (e) => {
    if (drag && e.pointerId === drag.id) {
      const t1 = tAt(drag.el, e.clientX);
      if (Math.abs(e.clientX - drag.x0) > (e.pointerType === "touch" ? 10 : 4)) drag.moved = true;
      if (drag.moved) setBrush({ kind: "range", t0: Math.min(drag.t0, t1), t1: Math.max(drag.t0, t1) });
      return;
    }
    const w = (e.target as HTMLElement).closest<HTMLElement>(".lg-ramp-wrap");
    if (e.pointerType === "mouse" && !brush) {
      if (w) setBrush(band(tAt(w, e.clientX), 0.05), true);
      else if (hoverBrush?.kind === "range") setBrush(null, true);
    }
  });
  const endDrag = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.moved && e.type === "pointerup") setBrush(band(drag.t0)); // a tap: a band around that value
    drag = null;
  };
  document.addEventListener("pointerup", endDrag);
  document.addEventListener("pointercancel", endDrag);
  document.addEventListener("keydown", (e) => {
    const w = (e.target as HTMLElement).closest?.(".lg-ramp-wrap");
    if (!w) return;
    // arrows move the brushed range as it is (its width kept); without one they start a band in the middle
    const move = (d: number) => {
      if (brush?.kind !== "range") { setBrush(band(0.5)); return; }
      const w = brush.t1 - brush.t0, t0 = Math.min(1 - w, Math.max(0, brush.t0 + d));
      setBrush({ kind: "range", t0, t1: t0 + w });
    };
    if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); move(0.05); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); move(-0.05); }
    else if ((e.key === "Escape" || e.key === "Delete" || e.key === "Backspace") && brush) { e.preventDefault(); e.stopPropagation(); setBrush(null); }
  }, true);
  document.addEventListener("click", (e) => {
    const el = e.target as HTMLElement;
    const it = el.closest<HTMLElement>(".lg-item");
    if (it) { const k = Number(it.dataset.k); setBrush(brush?.kind === "cat" && brush.k === k ? null : { kind: "cat", k }); return; }
    if (el.closest(".lg-clear, #brush-chip")) setBrush(null);
    if (el.closest("[data-cmp-back]")) pinHex(-1); // back to the canton comparison
  });
  document.addEventListener("pointerover", (e) => {
    if (e.pointerType !== "mouse" || brush) return;
    const it = (e.target as HTMLElement).closest<HTMLElement>(".lg-item");
    if (it) setBrush({ kind: "cat", k: Number(it.dataset.k) }, true);
    else if (hoverBrush?.kind === "cat") setBrush(null, true);
  });

  function renderPanel() {
    const i = st.pinned >= 0 ? st.pinned : st.hovered;
    const body = $("#panel-body");
    $("#panel").classList.toggle("pinned", st.pinned >= 0);
    // the bar is the phone sheet handle and, on desktop, the panel header (shown even when the panel is collapsed)
    const bar = $("#sheet-title");
    const named = st.pinned >= 0 ? st.pinned : COMPACT.matches ? -1 : st.hovered;
    bar.classList.toggle("hint", named < 0);
    bar.textContent = named >= 0 ? `${hexName(named, hexes, world)} · ${world.civs[hexes.cols.canton[named] - 1]?.abbr ?? ""}` : t(COMPACT.matches ? "ui.tapHint" : "ui.hexInfo");
    // step 4: comparing two cantons, the panel shows them side by side (no tabs: they would change nothing)
    const showCmp = cmp.mode === "canton" && st.pinned < 0;
    $("#panel").classList.toggle("cmp", showCmp);
    if (showCmp) {
      // the same view on every hover: drawn once per state (no rebuild, focus kept)
      const key = `${cmp.a}|${cmp.b}|${lensKey}|${getLang()}|${!!cards}|${time.yi}`;
      if (body.dataset.cmpKey === key && body.querySelector(".cmp-tbl")) return;
      body.dataset.cmpKey = key;
      bar.classList.remove("hint");
      bar.textContent = `${t("cmp.title")}: ${world.civs[cmp.a - 1]?.abbr} ↔ ${world.civs[cmp.b - 1]?.abbr}`;
      if (!cards) { loadCards().then((c) => { cards = c; renderPanel(); }).catch((e) => console.warn("cards", e)); body.innerHTML = `<p class="about">${t("ui.loading")}</p>`; return; }
      const head = (id: number) => { const v = world.civs[id - 1]; return `<div class="cmp-col"><div class="cmp-name"><span class="civ-badge" style="background:${CANTON_COLORS[id - 1]}">${v.abbr}</span>${esc(v.name)}</div><canvas class="cmp-mini" data-canton="${id}" aria-label="${esc(v.name)}"></canvas></div>`; };
      body.innerHTML = `<div class="cmp-cols">${head(cmp.a)}<div class="cmp-div" aria-hidden="true"></div>${head(cmp.b)}</div><p class="small cmp-same">${t("cmp.sameScale")}: ${esc(shownLensName())}</p>${compareTableHtml(cmp.a, cmp.b, cards)}`;
      drawMinis();
      return;
    }
    delete body.dataset.cmpKey;
    // comparing two cantons with a place pinned: its card, and a way back to the comparison
    const back = cmp.mode === "canton" ? `<button type="button" class="cmp-back" data-cmp-back="1">← ${t("cmp.title")}: ${world.civs[cmp.a - 1]?.abbr} ↔ ${world.civs[cmp.b - 1]?.abbr}</button>` : "";
    if (i < 0) {
      body.innerHTML = `<div class="hint">${t(COMPACT.matches ? "panel.hintTouch" : "panel.hint")}</div><div class="about">${t("ui.about")} <button type="button" class="card-src" data-src="overlays" style="display:inline">${t("alm.link")}</button></div>`;
      return;
    }
    // (c) step 2: the Gemeinde and canton cards need cards.json (loaded once, on first use)
    if (st.tab !== "hex" && !cards && !cardsErr && !cardsLoading) {
      cardsLoading = true;
      loadCards().then((c) => { cards = c; }).catch((e) => { console.warn("cards", e); cardsErr = String((e as Error).message ?? e); })
        .finally(() => { cardsLoading = false; renderPanel(); });
    }
    const waitBack = back;
    const wait = cardsErr ? `<p class="about blank">${fill(t("card.err"), { err: esc(cardsErr) })}</p>` : `<p class="about">${t("ui.loading")}</p>`;
    // the card of the Gemeinde searched for, else of the town the hex is labelled with, else of its main Gemeinde
    const gemOf = st.gemBfs ?? (hexes.cols.city[i] || (hexes.cols.gem_land ?? hexes.cols.gem)[i]);
    const sf = shownFine();
    body.innerHTML = st.tab === "hex" ? (sf >= 0 ? tileCardHtml(sf, fine.hexes, world) : "") + hexHtml(i, hexes, world)
      : st.tab === "gem" ? (cards ? gemCardHtml(gemOf, cards, (l) => t(`lang.${l}`)) : wait)
        : civHtml(hexes.cols.canton[i], world, cards ? cantonCardHtml(hexes.cols.canton[i], cards) : wait);
    if (waitBack) body.insertAdjacentHTML("afterbegin", waitBack);
    for (const k of ["hex", "gem", "civ"] as const) {
      $(`#tab-${k}`).classList.toggle("on", st.tab === k);
      $(`#tab-${k}`).setAttribute("aria-selected", String(st.tab === k));
    }
  }

  // ---------- collapsible cards + clean view, remembered in localStorage (the page works without it)
  const UI_KEY = "swissCiv.ui.v1";
  const ui: { collapsed: Record<string, boolean>; clean: boolean } = (() => {
    try {
      const j = JSON.parse(localStorage.getItem(UI_KEY) ?? "{}");
      const c = j && typeof j.collapsed === "object" && !Array.isArray(j.collapsed) ? j.collapsed : {};
      return { collapsed: c as Record<string, boolean>, clean: j?.clean === true };
    } catch { return { collapsed: {}, clean: false }; }
  })();
  /** Save one change, merged into what is stored now (another tab may have changed other cards meanwhile). */
  const saveUi = (key?: string) => {
    try {
      let cur: { collapsed?: Record<string, boolean>; clean?: boolean } = {};
      try { cur = JSON.parse(localStorage.getItem(UI_KEY) ?? "{}") ?? {}; } catch { cur = {}; }
      const collapsed = cur.collapsed && typeof cur.collapsed === "object" && !Array.isArray(cur.collapsed) ? cur.collapsed : {};
      if (key) collapsed[key] = ui.collapsed[key] === true;
      localStorage.setItem(UI_KEY, JSON.stringify({ collapsed, clean: key ? cur.clean === true : ui.clean }));
    } catch { /* storage blocked: state just is not kept */ }
  };
  /** Collapse or expand one card (layers, overlays, view, legend, minimap) or the hex panel ("panel", desktop header bar). */
  function setCard(name: string, collapsed: boolean, save = true) {
    if (name === "panel") {
      $("#panel").classList.toggle("collapsed", collapsed);
      if (!COMPACT.matches) $("#sheet-toggle").setAttribute("aria-expanded", String(!collapsed));
    } else {
      const card = document.querySelector<HTMLElement>(`.card[data-card="${name}"]`);
      if (!card) return;
      card.classList.toggle("collapsed", collapsed);
      card.querySelector(".card-h")?.setAttribute("aria-expanded", String(!collapsed));
    }
    ui.collapsed[name] = collapsed;
    if (save) saveUi(name);
  }
  /** Clean view: hide every panel, leaving the map and the restore pill. */
  function setClean(on: boolean, save = true) {
    document.body.classList.toggle("clean", on);
    $("#clean-btn").setAttribute("aria-pressed", String(on));
    if (on) { setDrawer(false); $("#search-results").innerHTML = ""; stopPlay(); } // clean view shows no year: the timeline pauses
    const was = ui.clean;
    ui.clean = on;
    if (save) saveUi();
    // keep keyboard focus on a visible control: the restore pill in clean view, the clean button after it
    if (save && was !== on) ($(on ? "#restore-btn" : "#clean-btn") as HTMLButtonElement).focus({ preventScroll: true });
  }
  document.querySelectorAll<HTMLElement>(".card").forEach((card) => {
    const name = card.dataset.card!;
    card.querySelector(".card-h")!.addEventListener("click", () => setCard(name, !card.classList.contains("collapsed")));
  });
  $("#clean-btn").addEventListener("click", () => setClean(true));
  $("#restore-btn").addEventListener("click", () => setClean(false));

  // ---------- phone/tablet chrome (< 900px): layers drawer + bottom sheet. CSS ignores these classes on desktop.
  const controls = $("#controls"), scrim = $("#scrim"), panel = $("#panel");
  function setDrawer(open: boolean) {
    controls.classList.toggle("open", open);
    queueMicrotask(() => { try { updateBrushUI(); } catch { /* early in boot, before the lens exists */ } }); // the phone brush chip shows when the drawer is closed
    scrim.classList.toggle("open", open);
    $("#layers-btn").setAttribute("aria-expanded", String(open));
  }
  /** fromBar: opened from the sheet's own bar (tap or swipe). Any other opening (a tap on the map) arms a short guard:
   *  that same tap's click can land on the bar that just slid up under the finger and must not close the sheet again. */
  /** The screen area the panels leave free (CSS px), and what must not cover the country inside it. */
  function freeArea(): { free: ScreenRect; exclude: ScreenRect[] } {
    const W = window.innerWidth, H = window.innerHeight, m = 12, mx = COMPACT.matches ? 28 : 12;
    const vis = (sel: string) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) return null;
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      return cs.display === "none" || cs.visibility === "hidden" || r.width < 1 || r.height < 1 ? null : r;
    };
    const ex = (r: DOMRect) => ({ left: r.left - m, top: r.top - m, right: r.right + m, bottom: r.bottom + m });
    let left = 0, right = W, top = vis("#hud")?.bottom ?? 0, bottom = H;
    const exclude: ScreenRect[] = [];
    // the compact menu is a short column at the top right: the country may pass beside or below it, not under it
    const q = vis("#quick");
    if (q) exclude.push(ex(q));
    const at = vis("#attrib");
    if (at) exclude.push(ex(at));
    if (COMPACT.matches) {
      // the layers and clean-view buttons sit under the top bar; the sheet at the bottom
      for (const sel of ["#layers-btn", "#clean-btn"]) { const r = vis(sel); if (r && r.top < H / 2) top = Math.max(top, r.bottom); }
      const p = vis("#panel");
      if (p && p.top > H / 2) bottom = Math.min(bottom, p.top);
    } else {
      for (const sel of ["#controls", "#legend"]) { const r = vis(sel); if (r && r.left < W / 2) left = Math.max(left, r.right); }
      const p = vis("#panel");
      if (p && p.left > W / 2) right = Math.min(right, p.left);
      const mm = vis("#minimap-wrap");
      if (mm && mm.left < right) exclude.push(ex(mm));
    }
    return { free: { left: left + mx, top: top + m, right: right - mx, bottom: bottom - m }, exclude };
  }
  function homeView() { const a = freeArea(); map.resetView(a.free, a.exclude); }

  function setSheet(open: boolean, fromBar = false) {
    if (open && !fromBar && !panel.classList.contains("expanded")) sheetOpenedAt = performance.now();
    if (open && tours.playing) tours.pause(); // the tour bar is hidden under an open sheet on phones
    panel.classList.toggle("expanded", open);
    document.body.classList.toggle("sheet-open", open);
    if (COMPACT.matches) $("#sheet-toggle").setAttribute("aria-expanded", String(open));
    if (open && st.pinned >= 0) keepClear(st.pinned);
  }
  /** Pan so hex i sits in the free map area between the header and the bottom sheet (compact only). */
  function keepClear(i: number) {
    if (!COMPACT.matches || ui.clean) return; // clean view: header and sheet are hidden, nothing to keep clear of
    const top = $("#hud").getBoundingClientRect().bottom + 12;
    const bottom = panel.getBoundingClientRect().top - 12;
    const W = window.innerWidth, H = window.innerHeight;
    const p = map.project(map.geo.x[i], map.geo.top[i], map.geo.z[i]);
    const span = bottom - top; // leave it alone if it is already well inside the free area
    if (p && p[1] > top + 0.15 * span && p[1] < bottom - 0.25 * span && p[0] > 24 && p[0] < W - 24) return;
    const sx = p && p[0] > 24 && p[0] < W - 24 ? p[0] : W / 2;
    map.panTo(i, (sx / W) * 2 - 1, 1 - ((top + bottom) / 2 / H) * 2);
  }
  /** Pin hex i (or unpin with -1) and open/close the bottom sheet to match on compact screens. */
  function pinHex(i: number, fi = -1) {
    finePin = i >= 0 ? fi : -1;
    st.pinned = i;
    st.gemBfs = null;
    map.placeOutline("pin", i);
    if (i >= 0 && st.overlays.fog) { map.reveal(i, 5); map.recolor(); }
    updateFinePin();
    renderPanel();
    scheduleHash();
    if (COMPACT.matches && !ui.clean) setSheet(i >= 0);
  }
  $("#layers-btn").addEventListener("click", () => setDrawer(!controls.classList.contains("open")));
  scrim.addEventListener("click", () => setDrawer(false));
  $("#controls-close").addEventListener("click", () => setDrawer(false));
  $("#sheet-close").addEventListener("click", () => pinHex(-1));
  // the bar toggles on tap; a vertical swipe on it opens (up) or collapses (down)
  let barY: number | null = null, swiped = false;
  const sheetBar = panel.querySelector(".sheet-bar") as HTMLElement;
  sheetBar.addEventListener("pointerdown", (e) => { if (!COMPACT.matches) return; barY = e.clientY; swiped = false; });
  sheetBar.addEventListener("pointerup", (e) => {
    if (barY === null) return;
    const dy = e.clientY - barY;
    barY = null;
    if (Math.abs(dy) > 24) { swiped = true; setSheet(dy < 0, true); }
  });
  $("#sheet-toggle").addEventListener("click", () => {
    if (swiped) { swiped = false; return; }
    if (performance.now() - sheetOpenedAt < 400) return;
    if (COMPACT.matches) setSheet(!panel.classList.contains("expanded"), true);
    else setCard("panel", !panel.classList.contains("collapsed")); // desktop: collapse the panel to its header bar
  });
  COMPACT.addEventListener("change", () => {
    setDrawer(false); setSheet(false);
    // desktop again: the panel header reflects the remembered collapse state
    if (!COMPACT.matches) setCard("panel", ui.collapsed.panel === true, false);
    else $("#sheet-toggle").setAttribute("aria-expanded", "false");
    renderChrome(); labels.relabel();
  });

  // ---------- step 2: time slider (real historic data only; blank years show their reason)
  const time: { theme: TimeTheme; yi: number; h: History | null; err: string; playMs: number } = { theme: "off", yi: TIME_YEARS.length - 1, h: null, err: "", playMs: 1500 };
  let playTimer = 0; // (c) step 3: the timeline's Play (see startPlay)
  let lastTimeLayer = ""; // which colour layer the time slider last applied (see applyTime)
  let timeGen = 0; // bumped on every change: a slow load must not apply a state the user has already left
  let glacierLoad: Promise<void> | null = null;
  const incident = new Map<number, number[]>(); // hex -> rail edges touching it (for track inside one hex)
  world.railEdges.forEach(([a, b], k) => { for (const h of [a, b]) incident.set(h, [...(incident.get(h) ?? []), k]); });
  const hasData = (th: TimeTheme, y: number) => !!time.h && timeStatus(time.h, th, y, String).ok;
  function renderTime() {
    const yearEl = $("#time-year") as HTMLInputElement;
    yearEl.max = String(TIME_YEARS.length - 1);
    yearEl.value = String(time.yi);
    const year = TIME_YEARS[time.yi];
    $("#time-year-o").textContent = String(year);
    yearEl.setAttribute("aria-valuetext", String(year));
    $(".card[data-card=\"time\"]").classList.toggle("off", time.theme === "off");
    $("#time-themes").querySelectorAll("button").forEach((b) => {
      const on = (b as HTMLElement).dataset.theme === time.theme;
      b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1;
    });
    const note = $("#time-note");
    const ticks = (cls: (y: number) => string) => TIME_YEARS.map((y, k) => `<i class="${cls(y)}" style="left:calc(var(--th) / 2 + (100% - var(--th)) * ${k / (TIME_YEARS.length - 1)})"></i>`).join("");
    if (time.err || time.theme === "off" || !time.h) {
      note.textContent = time.err ? fill(t("time.err"), { err: time.err }) : time.theme === "off" ? "" : t("ui.loading");
      note.classList.toggle("blank", !!time.err);
      $("#time-ticks").innerHTML = ticks(() => "");
      renderPlay();
      return;
    }
    const stt = timeStatus(time.h, time.theme, year, (n) => fmt(n));
    note.textContent = fill(t(stt.key), stt.vars);
    note.classList.toggle("blank", !stt.ok);
    $("#time-ticks").innerHTML = ticks((y) => (hasData(time.theme, y) ? "data" : ""));
    renderPlay();
  }
  async function applyTime(reveal = false) {
    const gen = ++timeGen;
    if (time.theme !== "off" && !time.h) {
      time.err = "";
      renderTime();
      try { time.h = await loadHistory(); } catch (e) {
        if (gen !== timeGen) return;
        console.warn("history", e);
        time.err = String((e as Error).message ?? e);
        time.theme = "off";
      }
      if (gen !== timeGen) return; // the user changed theme or year meanwhile: that call applies the newest state
      // first pick of a theme on a year without data for it: go to the latest year that has data
      if (time.theme !== "off" && !hasData(time.theme, TIME_YEARS[time.yi])) time.yi = latestYear(time.theme);
    }
    const theme = time.theme, year = TIME_YEARS[time.yi];
    // population: the colour layer (rail and glacier years leave it as it is: only the track or the ice changes)
    const layerKey = theme === "population" ? `p${year}` : "base";
    if (layerKey !== lastTimeLayer) { lastTimeLayer = layerKey; applyLayer(); } else if (lens) renderLegend(lens.legend);
    // rail: re-colour the real track for that timetable year (grey track when the year has no service data)
    if (geo) {
      if (theme === "rail" && time.h) {
        const trips = railTrips(time.h, year);
        geo.setRailYear(trips ? (ref, t26) => (ref >= 0 ? trips[ref] : ref <= -2 ? Math.max(0, ...(incident.get(-2 - ref) ?? []).map((k) => trips[k])) : t26) : null);
        if (!st.overlays.rail) {
          st.overlays.rail = true; applyOverlays();
          const cb = $("#overlays input[value=\"rail\"]") as HTMLInputElement | null;
          if (cb) cb.checked = true;
        }
      } else geo.setRailYear((_ref, t26) => t26);
    }
    // glaciers: the inventory of that year (the raster is loaded once, on first use)
    if (theme === "glaciers" && time.h) {
      try {
        // the glacier bits are on the 100 m land-cover grid: that raster must be the one on the GPU
        glacierLoad ??= Promise.all([fetchBin("terrain/glacier-years.bin"), map.loadFullLandcover()]).then(([bits]) => {
          const { w, h } = map.terrainIndex.landcover;
          if (bits.length !== w * h) throw new Error(`glacier-years.bin: ${bits.length} bytes, expected ${w * h}`);
          setGlacierRaster(map.surface, bits, w, h);
        });
        await glacierLoad;
      } catch (e) {
        glacierLoad = null;
        if (gen === timeGen) { console.warn("glaciers", e); time.err = String((e as Error).message ?? e); map.surface.uGlacierBit.value = -1; renderTime(); }
        return;
      }
      if (gen !== timeGen) return;
      map.surface.uGlacierBit.value = glacierBit(time.h, year);
    } else map.surface.uGlacierBit.value = -1;
    renderTime();
    if (reveal) revealInControls($("#time-note")); // the reason must be readable, not below the fold
  }
  /** Scroll the controls panel (only it, never the page) so that el is visible. */
  const revealInControls = (el: HTMLElement) => {
    const box = el.closest("#controls") as HTMLElement | null;
    if (!box || box.scrollHeight <= box.clientHeight) return;
    const r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
    if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom + 8;
    else if (r.top < b.top) box.scrollTop -= b.top - r.top + 8;
  };
  const latestYear = (th: TimeTheme) => { for (let k = TIME_YEARS.length - 1; k >= 0; k--) if (hasData(th, TIME_YEARS[k])) return k; return time.yi; };
  function setTimeTheme(th: TimeTheme, reveal = false) {
    if (th === time.theme && !time.err) return;
    stopPlay(); // another theme: the play of this one ends (also a start that is still loading)
    const from = time.theme;
    time.theme = th;
    time.err = "";
    // picking a theme on a year without data for it: go to the latest year that has data (a blank map is no start)
    if (from === "off" && th !== "off" && time.h && !hasData(th, TIME_YEARS[time.yi])) time.yi = latestYear(th);
    renderTime();
    applyTime(reveal);
  }
  $("#time-themes").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("button") as HTMLElement | null;
    if (b?.dataset.theme) setTimeTheme(b.dataset.theme as TimeTheme, true);
  });
  // radio group keys: arrows move the selection (and focus), like native radio buttons
  $("#time-themes").addEventListener("keydown", (e) => {
    const k = TIME_THEMES.indexOf(time.theme);
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const th = TIME_THEMES[(k + d + TIME_THEMES.length) % TIME_THEMES.length];
    setTimeTheme(th, true);
    ($(`#time-themes [data-theme="${th}"]`) as HTMLElement).focus();
  });
  $("#time-year").addEventListener("input", (e) => {
    time.yi = Number((e.target as HTMLInputElement).value);
    if (time.theme === "off" || time.err) { time.theme = "off"; setTimeTheme("population"); return; }
    renderTime();
    applyTime();
  });
  // after a drag (not during it: the slider must not move under the finger), bring the reason into view
  $("#time-year").addEventListener("change", () => revealInControls($("#time-note")));

  // (c) step 3: Play steps through the years that have data for the theme (one colour scale for all years; blank years
  // are skipped, never filled); it stops at the last year. Moving the slider, another theme or the chip pauses it.
  // function declarations (hoisted): renderTime may call renderPlay before this point runs
  function playing() { return playTimer !== 0; }
  function dataYears(th: TimeTheme) { return th === "off" ? [] : TIME_YEARS.map((y, k) => (hasData(th, y) ? k : -1)).filter((k) => k >= 0); }
  let playReq = 0, playLoading = false; // a start that waits for history.json can be cancelled (Pause, slider, theme)
  function renderPlay() {
    const on = playing(), year = TIME_YEARS[time.yi];
    const b = $("#time-play");
    b.setAttribute("aria-pressed", String(on));
    b.setAttribute("aria-busy", String(playLoading));
    b.querySelector(".tl-ico")!.textContent = on ? "❚❚" : playLoading ? "…" : "▶";
    $("#time-play-l").textContent = t(on ? "time.pause" : "time.play");
    const ks = time.h && time.theme !== "off" ? dataYears(time.theme) : [];
    $("#time-play-hint").textContent = ks.length ? fill(t("time.playHint"), { n: String(ks.length), a: String(TIME_YEARS[ks[0]]), b: String(TIME_YEARS[ks[ks.length - 1]]) }) : "";
    const chip = $("#time-chip") as HTMLButtonElement;
    chip.hidden = !(on && COMPACT.matches);
    $("#time-chip-l").textContent = `${year} · ${t(`time.${time.theme}`)}`;
    chip.setAttribute("aria-label", `${t("time.pause")} ${year}`);
    // phones: the legend is in the closed drawer, so a small legend (scale, vintage, source) sits under the chip
    const tl = $("#tl-legend");
    tl.hidden = chip.hidden;
    if (!tl.hidden) {
      const src = $("#legend-m .lg-src")?.innerHTML ?? "";
      const scale = time.theme === "rail" ? $("#legend-m .lg-rail")?.outerHTML ?? ""
        : time.theme === "population" ? `<div class="lg-title">${esc($("#legend-m .lg-title")?.textContent ?? "")}</div>${$("#legend-m .lg-ramp")?.outerHTML ?? ""}${$("#legend-m .lg-ends")?.outerHTML ?? ""}` : "";
      tl.innerHTML = `${scale}<p class="lg-src">${src}</p>`;
      tl.querySelectorAll("button").forEach((x) => x.remove());
    }
  }
  function stopPlay() {
    playReq++; // cancels a start that is still loading
    if (playLoading) { playLoading = false; renderPlay(); }
    if (!playTimer) return;
    clearTimeout(playTimer); playTimer = 0;
    renderPlay();
  }
  function playStep() {
    const ks = dataYears(time.theme);
    const next = ks.find((k) => k > time.yi);
    if (next === undefined) { stopPlay(); return; }
    // population: the census years are per Gemeinde, from 1990 per hectare; the change of method gets a longer beat
    const h = time.h!, from = h.population.kind[String(TIME_YEARS[time.yi])], to = h.population.kind[String(TIME_YEARS[next])];
    time.yi = next; renderTime(); applyTime();
    renderPlay();
    clearTimeout(playTimer);
    playTimer = window.setTimeout(playStep, time.theme === "population" && from !== to ? time.playMs * 2.2 : time.playMs);
  }
  async function startPlay() {
    if (playing() || playLoading) return;
    if (time.theme === "off") setTimeTheme("population"); // (its stopPlay must come before this start's token)
    const req = ++playReq;
    if (!time.h) {
      playLoading = true; renderPlay();
      try { time.h = await loadHistory(); } catch { playLoading = false; renderPlay(); return; }
      playLoading = false;
    }
    if (req !== playReq || time.theme === "off" || playing()) { renderPlay(); return; } // paused, moved or switched meanwhile
    const ks = dataYears(time.theme);
    if (!ks.length) { renderPlay(); return; }
    // from the first year with data when at (or past) the last one; otherwise on from here
    if (time.yi >= ks[ks.length - 1] || !ks.includes(time.yi) && time.yi < ks[0]) { time.yi = ks[0]; renderTime(); applyTime(); }
    clearTimeout(playTimer);
    playTimer = window.setTimeout(playStep, time.playMs);
    if (COMPACT.matches) setDrawer(false); // watch the map; the chip and its small legend show the year, scale and source
    renderPlay();
  }
  $("#time-play").addEventListener("click", () => { if (playing()) stopPlay(); else startPlay(); });
  $("#time-chip").addEventListener("click", () => stopPlay());
  $("#time-year").addEventListener("input", () => stopPlay(), true);

  // ---------- step 3: real sun (NOAA solar position) + seasonal snow (SLF 1991-2020 climatology)
  function nowInZurich(): { doy: number; minutes: number } {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" })
      .formatToParts(new Date()).map((x) => [x.type, x.value]));
    const doy = Math.round((Date.UTC(YEAR, Number(p.month) - 1, Number(p.day)) - Date.UTC(YEAR, 0, 0)) / 86400000);
    return { doy: Math.min(365, Math.max(1, doy)), minutes: (Math.round((Number(p.hour) * 60 + Number(p.minute)) / 10) * 10) % 1440 };
  }
  const sky: SkyState = { ...DEFAULT_SKY, ...nowInZurich() };
  if (sky.snow) queueMicrotask(() => ensureSnow());
  let skyKey = "", snowReady = false, snowErr = "";
  const skyDate = (doy: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(getLang(), { ...o, timeZone: "UTC" }).format(new Date(Date.UTC(YEAR, 0, doy)));
  const viewEN = () => { const tg = map.controls.target; return [2600000 + tg.x * 1000, 1200000 - tg.z * 1000]; };
  /** Snow is drawn on the Terrain layer only (on a data layer it would change the colours the legend explains), and not
   *  while the time slider shows glacier inventories or a population year (both replace what the ground means). */
  const snowShown = () => st.layer === "terrain" && time.theme !== "glaciers" && time.theme !== "population";
  function applySky(force = false) {
    const [E, N] = viewEN();
    const key = [sky.mode, sky.doy, sky.minutes, sky.place, sky.place === "view" ? `${Math.round(E / 2000)},${Math.round(N / 2000)}` : "", sky.snow, snowReady, snowErr, map.exag, time.theme, st.layer].join("|");
    if (!force && key === skyKey) return;
    skyKey = key;
    let l: SunLight | null = null;
    if (sky.mode === "real") {
      l = sunLight(sky, E, N);
      map.setSunLight({ dir: l.dir, intensity: l.sunIntensity, color: l.sunColor, sky: l.skyIntensity, elevation: l.elevation });
    } else map.setSunLight(null);
    const month = dateOf(sky.doy).month;
    if (sky.snow && month !== snowMonth && month !== snowWanted) ensureSnow(); // a new month: its mask loads, the old one stays until then
    map.surface.uSnowInfo.value.w = sky.snow && snowReady && !snowErr && snowShown() ? month : -1;
    renderSky(l);
  }
  function renderSky(l: SunLight | null) {
    ($("#sky-date") as HTMLInputElement).value = String(sky.doy);
    ($("#sky-time") as HTMLInputElement).value = String(sky.minutes);
    ($("#sky-snow") as HTMLInputElement).checked = sky.snow;
    const date = skyDate(sky.doy, { day: "numeric", month: "short" });
    $("#sky-date-o").textContent = date;
    $("#sky-time-o").textContent = hhmm(sky.minutes);
    ($("#sky-date") as HTMLInputElement).setAttribute("aria-valuetext", skyDate(sky.doy, { day: "numeric", month: "long" }));
    ($("#sky-time") as HTMLInputElement).setAttribute("aria-valuetext", hhmm(sky.minutes));
    $(".card[data-card=\"sky\"]").classList.toggle("map-light", sky.mode === "map");
    for (const [id, cur] of [["#sky-mode", sky.mode], ["#sky-place", sky.place]] as const) {
      $(id).querySelectorAll("button").forEach((b) => { const on = (b as HTMLElement).dataset.v === cur; b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; });
    }
    const parts: string[] = [];
    if (!l) parts.push(t("sky.note.map"));
    else {
      const place = sky.place === "bern" ? t("sky.bern") : `${t("sky.view")} (${l.lat.toFixed(2)}° N, ${l.lon.toFixed(2)}° E)`;
      const dirs = t("sky.compass").split(",");
      const el = new Intl.NumberFormat(getLang(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.abs(l.elevation));
      const vars = { place, date: skyDate(sky.doy, { day: "numeric", month: "long" }), time: hhmm(sky.minutes), el, az: String(Math.round(l.azimuth)), dir: dirs[Math.round(l.azimuth / 45) % 8] };
      // civil twilight down to -6 deg; phones draw no cast shadows (light and shading only)
      parts.push(fill(t(l.elevation > 0 ? (LOW_POWER ? "sky.note.sunPhone" : "sky.note.sun") : l.elevation > -6 ? "sky.note.dusk" : "sky.note.night"), vars));
    }
    if (sky.snow) {
      const month = skyDate(sky.doy, { month: "long" });
      parts.push(snowErr ? fill(t("sky.note.snowerr"), { err: snowErr }) : !snowReady ? t("sky.note.snowload")
        : time.theme === "glaciers" ? t("sky.note.snowgl") : !snowShown() ? t("sky.note.snowlayer") : fill(t("sky.note.snow"), { month }));
    }
    $("#sky-note").textContent = parts.join(" ");
  }
  // snow: one small file per month (a bit per 100 m cell), fetched when that month is first shown; only the packed bits
  // are kept per month (1.3 MB), decoded into one shared buffer when shown
  const snowFiles = new Map<number, Promise<Uint8Array>>();
  let snowBuf: Uint8Array | null = null;
  let snowMonth = -1; // month whose mask is on the GPU
  let snowWanted = -1; // month being loaded, or the month whose load failed (no automatic retry until the date or switch changes)
  const snowFile = (m: number) => {
    if (!snowFiles.has(m)) {
      const lc = map.terrainIndex.landcover, n = lc.w * lc.h;
      snowFiles.set(m, fetchBin(`terrain/snow/m${String(m + 1).padStart(2, "0")}.bin`).then((bits) => {
        if (bits.length !== Math.ceil(n / 8)) throw new Error(`snow/m${m + 1}.bin: ${bits.length} bytes, expected ${Math.ceil(n / 8)}`);
        return bits;
      }).catch((e) => { snowFiles.delete(m); throw e; }));
    }
    return snowFiles.get(m)!;
  };
  async function ensureSnow() {
    const m = dateOf(sky.doy).month;
    if (snowReady && snowMonth === m) {
      if (snowErr) { snowErr = ""; snowWanted = -1; applySky(true); } // back on a month that is loaded: a failure elsewhere no longer applies
      return;
    }
    snowWanted = m;
    snowErr = "";
    try {
      // the mask is on the 100 m land-cover grid: after the first view, once that raster is on the GPU
      await afterFirstRender;
      const [bits] = await Promise.all([snowFile(m), map.loadFullLandcover()]);
      if (dateOf(sky.doy).month !== m) return; // the date moved on meanwhile; that call loads its own month
      const lc = map.terrainIndex.landcover, n = lc.w * lc.h;
      snowBuf ??= new Uint8Array(n);
      for (let i = 0; i < n; i++) snowBuf[i] = bits[i >> 3] & (1 << (i & 7)) ? 255 : 0;
      setSnowMask(map.surface, snowBuf, lc.w, lc.h);
      snowMonth = m; snowReady = true;
    } catch (e) {
      if (dateOf(sky.doy).month !== m) return; // a late failure of a month no longer shown must not hide the current one
      snowErr = String((e as Error).message ?? e); console.warn("snow", e);
    }
    applySky(true);
  }
  function setSky(p: Partial<SkyState>) {
    Object.assign(sky, p);
    if (p.snow !== undefined || p.doy !== undefined) snowWanted = -1; // the user acted: a failed month may be tried again
    if (sky.snow) ensureSnow();
    applySky(true);
  }
  map.onFrame.push(() => applySky());
  $("#sky-mode").addEventListener("click", (e) => { const b = (e.target as HTMLElement).closest("button") as HTMLElement | null; if (b?.dataset.v) setSky({ mode: b.dataset.v as SkyState["mode"] }); });
  $("#sky-place").addEventListener("click", (e) => { const b = (e.target as HTMLElement).closest("button") as HTMLElement | null; if (b?.dataset.v) setSky({ place: b.dataset.v as SkyState["place"] }); });
  // moving the date or time switches to the real sun (the map light has no date or time); the date alone also drives snow
  $("#sky-date").addEventListener("input", (e) => setSky({ doy: Number((e.target as HTMLInputElement).value) }));
  $("#sky-time").addEventListener("input", (e) => setSky({ minutes: Number((e.target as HTMLInputElement).value), mode: "real" }));
  $("#sky-snow").addEventListener("change", (e) => setSky({ snow: (e.target as HTMLInputElement).checked }));
  // radio-group keys for the two-way switches: arrows move the selection and keep focus
  for (const id of ["#sky-mode", "#sky-place"]) {
    $(id).addEventListener("keydown", (e) => {
      const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const bs = [...$(id).querySelectorAll("button")] as HTMLElement[];
      const k = bs.findIndex((b) => b.classList.contains("on"));
      const nb = bs[(k + d + bs.length) % bs.length];
      nb.click(); nb.focus();
    });
  }

  // ---------- step 1: camera tours (#tour=<id> in the URL starts one; dragging the map pauses it)
  const TOUR_LOOK: Record<string, { layer: LayerId; overlays: Partial<Record<OverlayId, boolean>> }> = {
    gotthard: { layer: "terrain", overlays: { rail: true, roads: true } },
    lakes: { layer: "terrain", overlays: { water: true } },
    rostigraben: { layer: "language", overlays: { rosti: true, borders: true } },
  };
  let tourPrev: { layer: LayerId; overlays: Record<OverlayId, boolean>; time: TimeTheme } | null = null;
  /** The shareable link of a tour (keeps other parameters like ?lang); null = the page without any tour. */
  const tourUrl = (id: string | null) => {
    const u = new URL(location.href);
    u.searchParams.delete("tour");
    u.hash = id ? `tour=${id}` : "";
    return u.toString();
  };
  const setTourHash = (id: string | null) => history.replaceState(null, "", tourUrl(id));
  let tourTouched = false; // the user started or stopped a tour: a pending ?tour= / #tour= link must not override it
  function startTour(id: string) {
    if (brush) setBrush(null); // the tour's own look, not an isolation left from before
    map.cancelCamera();
    const timeBefore = time.theme;
    if (time.theme !== "off") setTimeTheme("off"); // a tour shows today's map
    if (!tours.tour && !tourPrev) tourPrev = { layer: st.layer, overlays: { ...st.overlays }, time: timeBefore };
    // switching tours: go back to the look from before the first tour, then apply this tour's look
    else if (tourPrev) { st.layer = tourPrev.layer; st.overlays = { ...tourPrev.overlays }; }
    if (!tours.load(id)) { if (!tours.tour) tourPrev = null; return; }
    const look = TOUR_LOOK[id];
    if (look) { st.layer = look.layer; Object.assign(st.overlays, look.overlays); applyLayer(); applyOverlays(); }
    pinHex(-1);
    setDrawer(false);
    if (COMPACT.matches) setSheet(false);
    renderChrome();
    tours.play();
    setTourHash(id);
    labels.boost = new Set(tours.tour!.stops.map((x) => x.name).filter(Boolean) as string[]); // tour stops keep their labels
    // stops that are no town (a pass, a lake) get their own label while the tour runs
    const towns = new Set(world.cities.map((c) => c.name));
    labels.setFeatures("stops", tours.tour!.stops.filter((q) => q.name && !towns.has(q.name)).map((q) => ({
      name: q.name!, x: (q.e - 2600000) / 1000, z: -(q.n - 1200000) / 1000, cls: "stop", prio: 9e8,
      text: q.name!.replace(/</g, "&lt;"), title: q.name!, visible: () => !!tours.tour })));
  }
  function stopTour() {
    tours.stop();
    labels.boost = new Set();
    labels.setFeatures("stops", []);
    if (tourPrev) {
      const prev = tourPrev;
      st.layer = prev.layer; st.overlays = { ...prev.overlays }; tourPrev = null;
      applyLayer(); applyOverlays(); renderChrome();
      if (prev.time !== "off") setTimeTheme(prev.time);
    }
    setTourHash(null);
  }
  const tourText = { name: "", where: "", pp: "" };
  function renderTourBar(force = false) {
    const bar = $("#tourbar");
    const on = !!tours.tour;
    if (bar.hidden === on) bar.hidden = !on;
    if (!on) return;
    const name = t(`tour.${tours.tour!.id}`), where = tours.stopName, pp = tours.playing ? "pause" : "play";
    if (force || name !== tourText.name) { $("#tour-name").textContent = name; tourText.name = name; }
    if (force || where !== tourText.where) { $("#tour-where").textContent = where; tourText.where = where; }
    if (force || pp !== tourText.pp) {
      $("#tour-pp").innerHTML = tours.playing
        ? '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>'
        : '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>';
      $("#tour-pp").setAttribute("aria-label", t(tours.playing ? "tour.pause" : "tour.play"));
      $("#tour-pp").title = t(tours.playing ? "tour.pause" : "tour.play");
      tourText.pp = pp;
    }
    ($("#tour-prog") as HTMLElement).style.width = `${(tours.progress * 100).toFixed(1)}%`;
  }
  tours.onChange.push(() => renderTourBar());
  $("#tours").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest(".tour") as HTMLElement | null;
    if (b?.dataset.tour) { tourTouched = true; startTour(b.dataset.tour); }
  });
  $("#tour-pp").addEventListener("click", () => { if (tours.playing) tours.pause(); else tours.play(); });
  $("#tour-stop").addEventListener("click", () => { tourTouched = true; stopTour(); });
  const toast = (msg: string) => { const el = $("#tour-toast"); el.textContent = msg; el.classList.add("on"); setTimeout(() => el.classList.remove("on"), 1800); };
  $("#tour-share").addEventListener("click", async () => {
    if (!tours.tour) return;
    const url = tourUrl(tours.tour.id);
    try { await navigator.clipboard.writeText(url); toast(t("tour.copied")); return; } catch { /* insecure context or denied */ }
    const ta = document.createElement("textarea");
    ta.value = url; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    let done = false;
    try { done = document.execCommand("copy"); } catch { done = false; }
    ta.remove();
    if (done) toast(t("tour.copied"));
    else window.prompt(t("tour.share"), url); // last resort: a selectable field the user can copy from
  });
  const tourFromUrl = () => {
    const m = /(?:^#|&)tour=([a-z]+)/.exec(location.hash) ?? /[?&]tour=([a-z]+)/.exec(location.search);
    return m ? m[1] : null;
  };
  window.addEventListener("hashchange", () => { const id = tourFromUrl(); if (id && id !== tours.tour?.id) { tourTouched = true; startTour(id); } });
  /** Anything else that moves the camera pauses a playing tour (otherwise the tour pulls the camera back). */
  const yieldCamera = () => { if (tours.playing) tours.pause(); };

  // ---------- events
  $("#layers").addEventListener("change", (e) => {
    st.layer = (e.target as HTMLInputElement).value as LayerId;
    if (time.theme === "population") setTimeTheme("off"); // the population theme replaces the colour layer: a picked layer wins
    else applyLayer();
  });
  $("#overlays").addEventListener("change", (e) => {
    const el = e.target as HTMLInputElement;
    st.overlays[el.value as OverlayId] = el.checked;
    if (el.value === "resources" && el.checked && !res.energy && !res.wonders) { res.energy = true; res.wonders = true; }
    applyOverlays();
  });
  $("#langs").addEventListener("click", (e) => {
    const l = (e.target as HTMLElement).dataset.lang as Lang | undefined;
    if (!l) return;
    setLang(l);
    document.documentElement.lang = l;
    const u = new URL(location.href); u.searchParams.set("lang", l); history.replaceState(null, "", u);
    renderChrome(); applyLayer(); labels.relabel();
  });
  $("#sliders").addEventListener("input", (e) => {
    const el = e.target as HTMLInputElement;
    const v = Number(el.value);
    if (el.id === "exag") { map.setExag(v); el.nextElementSibling!.textContent = `×${v.toFixed(1)}`; }
    if (el.id === "hexop") { map.setOverlayStrength(v); el.nextElementSibling!.textContent = `${Math.round(v * 100)}%`; }
  });
  $("#tab-hex").addEventListener("click", () => { st.tab = "hex"; renderPanel(); });
  $("#tab-civ").addEventListener("click", () => { st.tab = "civ"; cardsErr = ""; renderPanel(); });
  $("#tab-gem").addEventListener("click", () => { st.tab = "gem"; cardsErr = ""; renderPanel(); });
  $("#reset-btn").addEventListener("click", () => { yieldCamera(); if (COMPACT.matches) setDrawer(false); homeView(); });
  $("#minimap").addEventListener("pointerdown", yieldCamera);

  let pending: PointerEvent | null = null;
  const canvas = map.renderer.domElement;
  canvas.addEventListener("pointermove", (e) => {
    if (e.buttons) return; // dragging
    if (!pending) requestAnimationFrame(() => {
      if (!pending) return;
      const i = map.pick(pending.clientX, pending.clientY);
      const fi = fineAt(pending.clientX, pending.clientY);
      pending = null;
      if (fi !== fineHover) {
        fineHover = fi;
        const c = fine.hexes.cols;
        map.surface.uFineHover.value.set(fi >= 0 ? c.q[fi] : 99999, fi >= 0 ? c.r[fi] : 99999);
        map.placeOutline("hover", fi >= 0 ? -1 : i); // a 500 m tile under the pointer: its own outline, not the 2 km one
        if (st.pinned < 0 && i === st.hovered) renderPanel();
      }
      if (i !== st.hovered) {
        st.hovered = i;
        map.placeOutline("hover", fi >= 0 ? -1 : i);
        if (st.overlays.fog && i >= 0 && !map.revealed[i]) { map.reveal(i, 2); map.recolor(); }
        if (st.pinned < 0) renderPanel();
      }
    });
    pending = e;
  });
  let down: [number, number] = [0, 0];
  const active = new Set<number>();
  let multi = false; // a second finger touched down: this gesture is a pinch/rotate, not a tap
  canvas.addEventListener("wheel", () => { if (tours.playing) tours.pause(); }, { passive: true });
  // the pointer left the map: no hovered hex any more (the panel falls back to the pinned hex or the hint)
  canvas.addEventListener("pointerleave", () => {
    pending = null;
    if (st.hovered < 0) return;
    st.hovered = -1;
    map.placeOutline("hover", -1);
    renderPanel();
  });
  let pausedTour = false; // this gesture paused a tour: it must not also pin a hex
  canvas.addEventListener("pointerdown", (e) => {
    pausedTour = tours.playing;
    if (tours.playing) tours.pause(); // the user takes the camera; the tour waits
    active.add(e.pointerId);
    if (active.size === 1) { multi = false; down = [e.clientX, e.clientY]; } else multi = true;
  });
  canvas.addEventListener("pointercancel", (e) => { active.delete(e.pointerId); if (!active.size) multi = false; });
  canvas.addEventListener("pointerup", (e) => {
    active.delete(e.pointerId);
    const wasMulti = multi;
    if (!active.size) multi = false;
    if (wasMulti || pausedTour) { pausedTour = false; return; }
    if (Math.hypot(e.clientX - down[0], e.clientY - down[1]) > (e.pointerType === "touch" ? 10 : 5)) return; // was a drag
    const i = map.pick(e.clientX, e.clientY), fi = fineAt(e.clientX, e.clientY);
    const same = i === st.pinned && fi === finePin;
    pinHex(same ? -1 : i, same ? -1 : fi);
  });
  canvas.addEventListener("dblclick", (e) => { const i = map.pick(e.clientX, e.clientY); if (i >= 0) { yieldCamera(); map.flyTo(i, 45); } });
  window.addEventListener("keydown", (e) => {
    // Esc closes one thing at a time: credits, drawer, clean view, the pinned hex, then the tour
    if (e.key === "Escape") {
      if ($("#credits").classList.contains("open")) closeAlmanac();
      else if (brush) setBrush(null);
      else if ($("#controls").classList.contains("open")) setDrawer(false);
      else if (ui.clean) setClean(false);
      else if (st.pinned >= 0) pinHex(-1);
      else if (tours.tour) { tourTouched = true; stopTour(); }
    }
    // H toggles the clean view (not while typing, not with modifier keys)
    const tgt = e.target as HTMLElement | null;
    const typing = !!tgt && (tgt.isContentEditable || tgt.tagName === "TEXTAREA" || tgt.tagName === "SELECT"
      || (tgt instanceof HTMLInputElement && !/^(radio|checkbox|range|button|submit|reset|color|file|image)$/.test(tgt.type)));
    const modal = $("#credits").classList.contains("open");
    // Space plays/pauses a tour, unless a checkbox, radio or another control button has focus (Space activates those)
    const ownButton = tgt instanceof HTMLButtonElement && !["clean-btn", "restore-btn", "tour-pp"].includes(tgt.id);
    const toggleInput = tgt instanceof HTMLInputElement && /^(radio|checkbox)$/.test(tgt.type);
    if (e.key === " " && tours.tour && !typing && !modal && !ownButton && !toggleInput) {
      e.preventDefault(); // also stops Space from "clicking" a focused clean / restore / play button
      if (!e.repeat) { if (tours.playing) tours.pause(); else tours.play(); }
    }
    // "/" opens the search (from anywhere but a text field)
    if (e.key === "/" && !typing && !modal && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (ui.clean) setClean(false);
      if (COMPACT.matches) setDrawer(false);
      search.focus();
      return;
    }
    if ((e.key === "h" || e.key === "H") && !typing && !modal && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
      e.preventDefault();
      setClean(!ui.clean);
    }
  });

  /** Pin hex i and fly to it. On compact screens the sheet opens and the hex lands in the map area above it. */
  /** Fit a box into the map area left free by the header, the side panels (desktop) and the open sheet (phones). */
  function flyToBoxFree(b: [number, number, number, number]) {
    if (ui.clean) { map.flyToBox(...b); return; }
    const top = $("#hud").getBoundingClientRect().bottom + 8;
    if (COMPACT.matches) {
      if (!panel.classList.contains("expanded")) { map.flyToBox(...b, top, window.innerHeight - 70); return; }
      map.flyToBox(...b, top, panel.getBoundingClientRect().top - 8);
      return;
    }
    const vis = (sel: string) => { const e = document.querySelector<HTMLElement>(sel); return e && getComputedStyle(e).display !== "none" ? e.getBoundingClientRect() : null; };
    const left = Math.max(vis("#controls")?.right ?? 0, vis("#legend")?.right ?? 0) + 8;
    const right = (vis("#panel")?.left ?? window.innerWidth) - 8;
    map.flyToBox(...b, top, window.innerHeight - 8, left, right);
  }
  function focusHex(i: number) {
    yieldCamera();
    pinHex(i);
    if (!COMPACT.matches || ui.clean) { map.flyTo(i, 34); return; }
    const top = $("#hud").getBoundingClientRect().bottom, bottom = panel.getBoundingClientRect().top;
    map.flyTo(i, 34, 1 - ((top + bottom) / 2 / window.innerHeight) * 2);
  }

  // search: Gemeinden + places + peaks (hexes), cantons (their hexes), lakes and road passes (swissNAMES3D, names.json).
  // "/" opens it; arrows + Enter pick; a result flies the camera there.
  const search = $("#search") as HTMLInputElement;
  const results = $("#search-results");
  // kind: i18n key or a symbol; tier for ties: towns first, then cantons, lakes, passes, peaks
  interface Hit { name: string; kind: string; prio: number; rank: number; where: string; go: () => void; key: string; lang?: string; local?: number }
  const index: Hit[] = [];
  const civAbbr = (i: number) => world.civs[hexes.cols.canton[i] - 1]?.abbr ?? "";
  const lv = (e: number, n: number) => ({ x: (e - 2600000) / 1000, z: -(n - 1200000) / 1000 });
  const hexHit = (name: string, i: number, kind: string, prio: number, rank: number): Hit => ({ name, kind, prio, rank, where: civAbbr(i), go: () => { st.tab = "hex"; focusHex(i); }, key: `h${i}` });
  // a Gemeinde result opens its card
  for (const c of world.cities) index.push({ ...hexHit(c.name, c.hex, "panel.gemeinde", 0, c.pop), go: () => { st.tab = "gem"; focusHex(c.hex); st.gemBfs = c.bfs; renderPanel(); } });
  hexes.cols.place.forEach((p, i) => { if (p) index.push(hexHit(p, i, "panel.place", 1, hexes.cols.pop[i] / 10)); });
  hexes.cols.peak.forEach((p, i) => { if (p) index.push(hexHit(p, i, "▲", 5, (hexes.cols.peak_z[i] ?? 0) / 100)); });
  /** A result without its own card: unpin the old card, fly, and show a label at the place for a few seconds. */
  const goPlace = (name: string, x: number, z: number, fly: () => void) => { yieldCamera(); pinHex(-1); fly(); labels.flash(name, x, z); };
  // cantons: fly so that the canton's hexes fit the screen
  const box = new Map<number, [number, number, number, number]>();
  for (let i = 0; i < hexes.count; i++) {
    const k = hexes.cols.canton[i];
    if (!k) continue;
    const b = box.get(k) ?? [Infinity, Infinity, -Infinity, -Infinity];
    b[0] = Math.min(b[0], map.geo.x[i]); b[1] = Math.min(b[1], map.geo.z[i]); b[2] = Math.max(b[2], map.geo.x[i]); b[3] = Math.max(b[3], map.geo.z[i]);
    box.set(k, b);
  }
  world.civs.forEach((c, k) => {
    const b = box.get(k + 1);
    // a canton result shows the whole canton and opens its card (pinned on the capital's hex)
    const cap = world.cities.find((x) => x.canton === k + 1 && x.capital);
    if (b) index.push({ name: c.name, kind: "panel.canton", prio: 2, rank: c.pop, where: c.abbr, key: `c${k}`,
      go: () => { if (!cap) { goPlace(c.name, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2, () => map.flyToBox(...b)); return; }
        yieldCamera(); st.tab = "civ"; pinHex(cap.hex); flyToBoxFree(b); labels.flash(c.name, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2); } });
  });
  afterFirstRender.then(() => fetch("data/names.json")).then((r) => (r.ok ? r.json() : null)).then((j: { lakes: { name: string; e: number; n: number; km2: number; lang: string; local: number }[]; passes: { name: string; e: number; n: number; h: number }[] } | null) => {
    if (!j) return;
    for (const l of j.lakes) {
      const p = lv(l.e, l.n), d = Math.min(120, Math.max(6, Math.sqrt(l.km2) * 3.2));
      index.push({ name: l.name, kind: "≈", prio: 3, rank: l.km2 * 1000, where: "", key: `l${l.e},${l.n}`, lang: l.lang, local: l.local,
        go: () => goPlace(l.name, p.x, p.z, () => map.flyToPoint(new Vector3(p.x, map.groundY(p.x, p.z) ?? 0.5, p.z), d)) });
    }
    for (const q of j.passes) {
      const p = lv(q.e, q.n);
      index.push({ name: q.name, kind: `⛰ ${fmt(q.h)} m`, prio: 4, rank: q.h / 10, where: "", key: `p${q.e},${q.n}`,
        go: () => goPlace(q.name, p.x, p.z, () => map.flyToPoint(new Vector3(p.x, (q.h / 1000) * map.exag, p.z), 14)) });
    }
  }).catch(() => {});
  let hits: Hit[] = [], hitActive = -1;
  const renderHits = () => {
    results.innerHTML = hits.map((x, k) => `<div class="hit${k === hitActive ? " on" : ""}" role="option" aria-selected="${k === hitActive}" data-k="${k}"><b>${x.name.replace(/</g, "&lt;")}</b> <small>${x.kind.startsWith("panel.") ? t(x.kind) : x.kind}${x.where ? ` · ${x.where}` : ""}</small></div>`).join("");
  };
  search.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase();
    hitActive = -1;
    if (q.length < 2) { hits = []; results.innerHTML = ""; return; }
    const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const nq = norm(q);
    // match quality first (exact name or one of its "A / B" variants, then starts with, then contains), then the kind
    // (towns before cantons, lakes, passes, peaks), then size. A lake with names in several languages is listed once:
    // the name that matches best, then the UI language, then the local name.
    const tier = (x: Hit) => { const n = norm(x.name); return n === nq || n.split(" / ").includes(nq) ? 0 : n.startsWith(nq) ? 1 : 2; };
    const lang: string = getLang();
    const pref = (x: Hit) => (x.lang === lang ? 0 : 2) + (x.local ? 0 : 1) + (x.lang === "rm" ? 4 : 0);
    const best = new Map<string, Hit>();
    for (const x of index) {
      if (!norm(x.name).includes(nq)) continue;
      const o = best.get(x.key);
      if (!o || tier(x) < tier(o) || (tier(x) === tier(o) && pref(x) < pref(o))) best.set(x.key, x);
    }
    hits = [...best.values()].sort((a, b) => tier(a) - tier(b) || a.prio - b.prio || b.rank - a.rank).slice(0, 8);
    renderHits();
  });
  const pick = (k: number) => {
    const x = hits[k];
    if (!x) return;
    x.go();
    hits = []; results.innerHTML = ""; search.value = "";
    search.blur(); // closes the on-screen keyboard on phones
  };
  results.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest(".hit") as HTMLElement | null;
    if (el) pick(Number(el.dataset.k));
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!hits.length) return;
      e.preventDefault();
      hitActive = (hitActive + (e.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length;
      renderHits();
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(hitActive >= 0 ? hitActive : 0);
    } else if (e.key === "Escape") {
      e.stopPropagation();
      hits = []; results.innerHTML = ""; search.value = ""; search.blur();
    }
  });

  // Almanac (Europeciv brief b): every source with vintage, licence and credit line, from SOURCES.md via meta.json
  const credits = (meta as unknown as { credits: Credit[] }).credits ?? [];
  const almanacData = (meta as unknown as { almanac?: AlmanacData }).almanac;
  const nFiles = Object.values((meta as unknown as { sourceFiles?: Record<string, unknown[]> }).sourceFiles ?? {}).reduce((a, v) => a + v.length, 0);
  // the dialog: focus moves in and is kept inside (Tab), and goes back to what opened it on close; on phones the drawer
  // reopens if the Almanac was opened from it, and the map stops drawing behind the full-screen sheet
  let almOpener: HTMLElement | null = null, almFromDrawer = false;
  function openAlmanac(focus: string[] = []) {
    if (!$("#credits").classList.contains("open")) {
      almOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      almFromDrawer = COMPACT.matches && controls.classList.contains("open");
    }
    setDrawer(false);
    const tx = {
      title: t("alm.title"), intro: t("alm.intro"), filter: t("alm.filter"), sources: t("alm.sources"), licences: t("alm.licences"), notes: t("alm.notes"),
      dataset: t("alm.dataset"), download: t("alm.download"), licence: t("alm.licence"), credit: t("alm.credit"), status: t("alm.status"), all: t("alm.all"), focus: t("alm.focus"),
      built: `${t("ui.built")}: ${meta.built} · hex ${fmt(meta.hexSizeM)} m · ${fmt(meta.hexAreaKm2, 2)} km² · GTFS ${meta.gtfsDay}`,
      footer: fill(t("alm.footer"), { files: fmt(nFiles) }), none: t("alm.none"),
    };
    const body = $("#credits-body");
    body.innerHTML = renderAlmanac(credits, almanacData, tx, focus);
    body.scrollTop = 0;
    $("#credits").classList.add("open");
    map.paused = COMPACT.matches; // the sheet covers the whole phone screen
    const filter = $("#alm-filter") as HTMLInputElement;
    filter.addEventListener("input", () => {
      const q = filter.value.trim().toLowerCase();
      let n = 0;
      body.querySelectorAll<HTMLElement>(".alm-src").forEach((el) => { el.hidden = !!q && !(el.dataset.text ?? "").includes(q); if (!el.hidden) n++; });
      ($(".alm-none") as HTMLElement).hidden = n > 0;
    });
    $("#alm-all")?.addEventListener("click", () => openAlmanac());
    const first = focus.length ? body.querySelector<HTMLElement>(`#src-${CSS.escape(focus[0])}`) : null;
    if (first) requestAnimationFrame(() => first.scrollIntoView({ block: "center" }));
    ($("#credits-close") as HTMLElement).focus();
  }
  function closeAlmanac() {
    if (!$("#credits").classList.contains("open")) return;
    $("#credits").classList.remove("open");
    map.paused = false;
    if (almFromDrawer) setDrawer(true);
    almOpener?.focus?.();
    almOpener = null; almFromDrawer = false;
  }
  $("#credits").addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const f = [...$("#credits").querySelectorAll<HTMLElement>("button, a[href], input, summary")].filter((x) => x.offsetParent !== null);
    if (!f.length) return;
    const i = f.indexOf(document.activeElement as HTMLElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
  });
  $("#credits-btn").addEventListener("click", () => openAlmanac());
  $("#attrib-btn").addEventListener("click", () => openAlmanac());
  // which sources a card or a legend is about (numbers of the SOURCES.md rows)
  const LAYER_SRC: Record<LayerId, string[]> = {
    terrain: ["1", "6", "3", "36"], canton: ["2", "26"], language: ["7"], population: ["5"], growth: ["28", "5"], jobs: ["8"], energy: ["11", "12", "13"],
    forest: ["6"], farmland: ["6"], vines: ["6"],
    temp: ["14"], precip: ["14"], sun: ["14"], wonders: ["17", "18", "19", "20", "21", "22", "15", "16"],
  };
  // the population years cite the source of the year shown: census per Gemeinde (+ the Gemeinde correspondence),
  // census or STATPOP per hectare, STATPOP 2025
  const layerSrc = () => {
    if (time.theme !== "population") return LAYER_SRC[st.layer] ?? [];
    const y = TIME_YEARS[time.yi], kind = time.h?.population.kind[String(y)];
    return !kind ? ["28", "29", "30", "5"] : kind === "gemeinde" ? ["29", "30"] : y === 2025 ? ["5"] : ["28"];
  };
  const CARD_SRC: Record<string, () => string[]> = {
    layers: layerSrc, legend: layerSrc, minimap: layerSrc, tours: () => ["4", "3", "7"], view: () => ["1"],
    time: () => (time.theme === "rail" ? ["31", "9", "3"] : time.theme === "glaciers" ? ["32", "3"] : time.theme === "population" ? ["28", "29", "30", "5"] : ["28", "29", "30", "31", "32", "5"]),
    sky: () => ["33", "1"],
    compare: () => (cmp.mode === "canton" ? ["2", "5", "34", "35", "8", "6", "7"] : [...layerSrc(), ...(LAYER_SRC[cmp.lensB] ?? [])]),
    // everything the overlays draw: borders, track and trains, roads and water, forests, buildings, city labels and
    // their populations, resources and wonders, the Röstigraben
    overlays: () => ["2", "3", "9", "10", "6", "27", "4", "5", "7", "11", "12", "13", "15", "16", "17", "18", "19", "20", "21", "22"],
  };
  document.querySelectorAll<HTMLElement>(".card[data-card]").forEach((card) => {
    const name = card.dataset.card!;
    if (!CARD_SRC[name] || name === "legend") return;
    const b = document.createElement("button");
    b.type = "button"; b.className = "card-src"; b.dataset.src = name;
    card.querySelector(".card-b")?.appendChild(b);
  });
  document.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest(".card-src, [data-alm]") as HTMLElement | null;
    if (!b) return;
    if (b.dataset.alm) openAlmanac(b.dataset.alm.split(","));
    else if (b.dataset.src && CARD_SRC[b.dataset.src]) openAlmanac(CARD_SRC[b.dataset.src]());
  });
  $("#credits-close").addEventListener("click", () => closeAlmanac());

  document.querySelectorAll<HTMLElement>(".card").forEach((c) => setCard(c.dataset.card!, ui.collapsed[c.dataset.card!] === true, false));
  setCard("panel", ui.collapsed.panel === true, false);
  setClean(ui.clean, false);
  const ex = Number(new URLSearchParams(location.search).get("exag"));
  if (ex >= 1 && ex <= 4 && ex !== DEFAULT_EXAG) map.setExag(ex);
  renderChrome();
  applyLayer();
  applyOverlays();
  $("#loading").classList.add("done");
  const bootMs = Math.round(performance.now() - tBoot);
  // load timing (scripts/perf-cold.mjs): the app is wired up; the first frame with relief tiles after the curtain lifts
  performance.mark("app:ready");
  let firstRender = false;
  map.onFrame.push(() => {
    if (firstRender || map.terrain.stats.rendered === 0) return;
    firstRender = true;
    performance.mark("map:first-render");
    firstRendered();
  });
  // and at the latest 5 s after the app is ready, even if no relief tile ever renders (all tiles failed, a lost WebGL
  // context): the deferred layers must not wait forever (review r1, P3-1). The first-render mark stays a real frame.
  window.setTimeout(() => firstRendered(), 5000);
  // after the first view: the 100 m land cover, the buildings' city list (geography, names and snow wait above)
  afterFirstRender.then(() => {
    buildings.start();
    map.loadFullLandcover().catch((e) => console.warn("land cover", e));
  });
  fine.onTiles.push((from) => {
    paintFine(from);
    if (pendingFine) { const fi = fine.indexOf(pendingFine[0], pendingFine[1]); if (fi >= 0) { pendingFine = null; finePin = fi; updateFinePin(); renderPanel(); } }
  });
  fine.onReset.push(() => { finePin = -1; fineHover = -1; updateFinePin(); });
  // every second while the camera is still: the link follows the view (flights, reset, minimap, time, compare...); the
  // pin outline follows the 500 m grid's visibility; a stale fine texture is repainted before it fades in
  let syncFrame = 0, lastFineVis = false, urlTourWaiting = !!tourFromUrl(); // a #tour= link stays until its tour runs
  map.onFrame.push(() => {
    if (fine.dirty && fine.mix > 0) paintFine();
    const fv = fineVisible();
    if (fv !== lastFineVis) { lastFineVis = fv; updateFinePin(); if (shownFine() >= 0 || finePin >= 0) renderPanel(); }
    if (++syncFrame % 60 || applyingHash || !map.settled) return;
    if (urlTourWaiting) { if (!tours.tour && !tourTouched) return; urlTourWaiting = false; }
    const h = viewHash();
    if (h !== location.hash) history.replaceState(null, "", h || location.pathname + location.search);
  });
  // the default view: the whole country in the screen area no panel covers (a deep link below overrides it)
  homeView();
  // deep links: "#v=…&l=…&s=…&t=…&c=…" (the link is the view); the older ?hex=1234 still works
  const fromHash = await applyViewHash(location.hash);
  const hx = Number(new URLSearchParams(location.search).get("hex"));
  if (!fromHash && Number.isInteger(hx) && hx > 0 && hx < hexes.count) focusHex(hx);
  window.addEventListener("hashchange", () => { if (!tourFromUrl()) applyViewHash(location.hash); });
  const urlTour = tourFromUrl();
  if (urlTour) geoReady.then(() => setTimeout(() => { if (!tourTouched) startTour(urlTour); }, 400));
  (window as unknown as { swissCiv: unknown }).swissCiv = { lensState: () => ({ brush, hover: hoverBrush, key: lensKey, legend: lens?.legend }), setBrush, homeView, sky, setSky, snowLoaded: () => snowReady, map, hexes, world, st, applyLayer, applyOverlays, renderPanel, renderChrome, pinHex, setDrawer, setSheet, setCard, setClean, ui, bootMs, trees, buildings, alti3d, fine, geoReady, viewHash, applyViewHash, tours, startTour, stopTour,
    time, setTimeTheme, setTimeYear: (y: number) => { const k = TIME_YEARS.indexOf(y); if (k >= 0) { time.yi = k; return applyTime(); } }, applyTime };
}

boot();
