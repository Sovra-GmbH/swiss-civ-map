# Sources

Every value on the map comes from one of the public open-data sources below. Nothing is
hand-filled or invented. All downloads are anonymous (no account, no token).
Files, byte sizes, SHA-256 hashes and fetch times are in [`data/sources_manifest.json`](data/sources_manifest.json),
written by `pipeline/fetch.py`. Licence links were read from each collection's STAC
metadata (`https://data.geo.admin.ch/api/stac/v0.9/collections/<id>`) on 27 Nov 2026.

Licence keys:
- **swisstopo OGD**: free use incl. commercial; source reference mandatory ("© swisstopo"). https://www.swisstopo.admin.ch/ogd-conditions
- **terms_by** (opendata.swiss "Open use. Must provide the source."): https://opendata.swiss/en/terms-of-use/#terms_by
- **terms_by_ask** ("Open use. Must provide the source. Use for commercial purposes requires permission of the data owner."): https://opendata.swiss/en/terms-of-use/#terms_by_ask. This project is non-commercial.
- **terms_open** ("Open use."): https://opendata.swiss/en/terms-of-use/#terms_open
- **CC BY 4.0**: https://creativecommons.org/licenses/by/4.0/

| # | Layer | Publisher | Dataset / id | What we downloaded | Licence | Credit line used on the map | Status |
|---|---|---|---|---|---|---|---|
| 1 | Elevation, slope; 3D relief (pass 2) | swisstopo | `ch.swisstopo.swissaltiregio` (10 m national DTM, 2026-05 release) | `swissaltiregio_2056_5728.tif` (COG, 9.6 GB), read remotely at its full 10 m resolution (one pass over 4.8 GB of COG tiles, each tile fetched once: 5.1 GB transferred incl. GDAL read-ahead, `pipeline/check_fetch.py`) and block-averaged by `pipeline/fetch.py`: exact 100 m hectare means for the hexes and centred 50 m means over Switzerland + 25 km for the relief tiles (re-read 28 Nov 2026; the first reads went through the COG overviews and were shifted, see "Relief alignment") | swisstopo OGD, with product-specific wording | Bundesamt für Landestopografie swisstopo; Tarquini S., I. Isola, M. Favalli, A. Battistini, G. Dotta (2023). TINITALY, a digital elevation model of Italy with a 10 meters cell size (Version 1.1). Istituto Nazionale di Geofisica e Vulcanologia (INGV). https://doi.org/10.13127/tinitaly/1.1; DGM Österreich, geoland.at; DGM1, Bayerische Vermessungsverwaltung – www.geodaten.bayern.de; DGM1, Baden-Württemberg: LGL, www.lgl-bw.de, dl-de/by-2-0; RGEAlti, Institut National de l'information géographique et forestière, données originales téléchargées sur https://geoservices.ign.fr/rgealti#telechargement5m, mise à jour du juillet 2023 | ok |
| 2 | Cantons, Gemeinden, national border | swisstopo | `ch.swisstopo.swissboundaries3d` item `swissboundaries3d_2026-01` | GPKG zip | swisstopo OGD | © swisstopo (swissBOUNDARIES3D) | ok |
| 3 | Lakes, landcover (glacier, rock, marsh, vineyard, orchard), railways; pass 2: lake surfaces, rivers, roads, rail track, glaciers, land cover abroad | swisstopo | `ch.swisstopo.swisstlmregio` item `swisstlmregio_2026` | GPKG zip | swisstopo OGD | © swisstopo (swissTLMRegio) | ok |
| 4 | Place names (local language), peaks | swisstopo | `ch.swisstopo.swissnames3d` item `swissnames3d_2026` | CSV zip (points) | swisstopo OGD | © swisstopo (swissNAMES3D) | ok |
| 5 | Population per hectare and per Gemeinde (31 Dec 2025) | BFS / FSO | `ch.bfs.statistik-bevoelkerung_haushalte` item `_2025` | `_ha_2056.parquet`, `_gmde_2056.parquet` | terms_by | Source: Federal Statistical Office (FSO), STATPOP 2025 | ok |
| 6 | Land use per hectare (NOAS04, 17 classes); pass 2: ground colours of the relief and forest positions | BFS / FSO | `ch.bfs.arealstatistik` item `arealstatistik-zeitreihe` | CSV zip (4.13 M hectare points) | terms_by_ask | Source: Federal Statistical Office (FSO), Arealstatistik | ok |
| 7 | Language region, typologies per Gemeinde | BFS / FSO | Gemeinden app API `https://www.agvchapp.bfs.admin.ch/api/communes/levels?date=01-01-2026&format=csv` | CSV (`SPRGEB2020`, `MONT2019`, `GDETYP2020_9`, ...) | terms_by | Source: Federal Statistical Office (FSO), Swiss official commune register | ok |
| 8 | Jobs (employees, FTE, workplaces) per Gemeinde and sector | BFS / FSO | STATENT PxWeb `px-x-0602010000_102` (latest year in table: 2024) | json-stat2 via PxWeb POST | terms_by | Source: Federal Statistical Office (FSO), STATENT | ok |
| 9 | Rail service: trains per day per station | opentransportdata.swiss (SBB on behalf of FOT) | Timetable 2026 GTFS, dataset `timetable-2026-gtfs2020`, newest file `gtfs_fp2026_20261125.zip` | GTFS zip (needs browser User-Agent) | opentransportdata.swiss terms of use (§5.1: cite source) https://opentransportdata.swiss/en/terms-of-use/ | Source: opentransportdata.swiss | ok |
| 10 | Rail passenger load per segment | ARE | `ch.are.belastung-personenverkehr-bahn` | GPKG | terms_by | Source: Federal Office for Spatial Development ARE | ok |
| 11 | Hydropower plants (WASTA) | BFE / SFOE | `ch.bfe.statistik-wasserkraftanlagen` | GPKG | terms_by | Source: Swiss Federal Office of Energy SFOE | ok |
| 12 | All electricity production plants (PV, wind, biomass, ...) | BFE / SFOE | `ch.bfe.elektrizitaetsproduktionsanlagen` | CSV zip | terms_by | Source: Swiss Federal Office of Energy SFOE | ok (only aggregated per hex; no addresses shipped) |
| 13 | Nuclear power plants | BFE / SFOE | `ch.bfe.kernkraftwerke` | GPKG | terms_by | Source: Swiss Federal Office of Energy SFOE | ok |
| 14 | Climate normals 1991–2020 (temperature, precipitation, relative sunshine) | MeteoSwiss | `ch.meteoschweiz.ogd-climate-normals-grid` assets `tnormy9120`, `rnormy9120`, `snormy9120` (1 km LV95 GeoTIFF) | GeoTIFF | CC BY 4.0 | Source: MeteoSwiss | ok |
| 15 | Cableways with a federal licence | BAV / FOT | `ch.bav.seilbahnen-bundeskonzession` (DE) | GPKG | terms_by | Source: Federal Office of Transport FOT | ok |
| 16 | Ski lifts / winter cableways | swisstopo | `ch.swisstopo.bahnen-winter` | GPKG | swisstopo OGD | © swisstopo | ok |
| 17 | UNESCO World Cultural Heritage | BAK / FOC | `ch.bak.schutzgebiete-unesco_weltkulturerbe` | GPKG | terms_by_ask | Source: Federal Office of Culture FOC | ok |
| 18 | UNESCO World Natural Heritage | BAFU / FOEN | `ch.bafu.unesco-weltnaturerbe` | SHP zip | terms_by | Source: Federal Office for the Environment FOEN | ok |
| 19 | Swiss National Park | BAFU / FOEN | `ch.bafu.schutzgebiete-schweizerischer_nationalpark` | SHP zip (LV03, reprojected) | terms_by | Source: Federal Office for the Environment FOEN | ok |
| 20 | Landscapes and natural monuments of national importance (BLN) | BAFU / FOEN | `ch.bafu.bundesinventare-bln` | SHP zip | terms_by | Source: Federal Office for the Environment FOEN | ok |
| 21 | Ibex colonies | BAFU / FOEN | `ch.bafu.fauna-steinbockkolonien` | SHP zip | terms_by | Source: Federal Office for the Environment FOEN | ok |
| 22 | Cultural property of national importance (A objects) | BABS / FOCP | `ch.babs.kulturgueter` | INTERLIS 2 `.xtf` (parsed as XML) | admin.ch terms https://www.admin.ch/gov/en/start/terms-and-conditions.html | Source: Federal Office for Civil Protection FOCP, KGS Inventory | ok |
| 23 | Climate suitability for agriculture | BLW / FOAG | `ch.blw.klimaeignung-kulturland` | FileGDB zip | terms_by | Source: Federal Office for Agriculture FOAG | ok |
| 24a | Upper timberline (modelled) | BAFU / FOEN | `ch.bafu.wald-obere_waldgrenze` | GeoTIFF 25 m | terms_open | Source: Federal Office for the Environment FOEN | **dropped** (see below) |
| 24b | Föhn frequency (% of hours per year) | BAFU / FOEN | `ch.bafu.wald-foehnhaeufigkeit_jahr` | GeoTIFF 25 m | terms_open | Source: Federal Office for the Environment FOEN | ok |

### Extra sources (official/open, added during the build)

| # | Layer | Publisher | Dataset | Format | Licence | Credit line | Status |
|---|---|---|---|---|---|---|---|
| 25 | Gemeinde mergers 2024–2026 (to map STATENT 2024 and STATPOP 2025 Gemeinde numbers onto the 2026 boundaries) | BFS / FSO | Gemeinden app API `https://www.agvchapp.bfs.admin.ch/api/communes/mutations?startPeriod=01-01-2024&endPeriod=01-01-2026` | CSV | terms_by | Source: Federal Statistical Office (FSO), Swiss official commune register | ok |
| 26 | Cantonal capitals (Hauptort) | Wikidata | SPARQL `https://query.wikidata.org/sparql`: canton (Q23058) → capital (P36) → BFS number (P771) | CSV | CC0 1.0 | Wikidata (CC0) | ok; cross-checked against swissTLMRegio "Regierungsstelle" POIs (cantonal government buildings), which sit in the same Gemeinden. Appenzell Ausserrhoden has two (Herisau, Trogen); both are kept. Appenzell (AI) has no P771 on Wikidata and is matched by name. |
| 27 | 3D buildings of the 10 largest cities (pass 2) | swisstopo | `ch.swisstopo.swissbuildings3d_3_0` (swissBUILDINGS3D 3.0 Beta), tiles `swissbuildings3d_3_0_<year>_<sheet>-<tile>` | 87 tiles around the 10 largest cities, newest release of each tile: CityGML zip where offered (69 tiles, releases 2019-2025), FileGDB zip for older tiles that have no CityGML (18 tiles in Geneva and Lausanne, releases 2015/2020); 3.4 GB, fetched 28 Nov 2026 | swisstopo OGD (the product page links the free-geodata terms of use https://www.swisstopo.admin.ch/en/terms-of-use-free-geodata-and-geoservices, checked 28 Nov 2026; the STAC `license` field says "proprietary", as for every swisstopo collection) | © swisstopo (swissBUILDINGS3D 3.0) | ok (simplified, see below) |
| 28 | Historic population per hectare 1990, 2000 (census) and 2010, 2015, 2020 (STATPOP), time slider | BFS / FSO | `ch.bfs.statistik-bevoelkerung_haushalte` items `_1990`, `_2000` (`_ha_21781.csv`), `_2010`, `_2015`, `_2020` (`_ha_2056.parquet`) | CSV (LV03) / Parquet, fetched 28 Nov 2026 | terms_by | Source: Federal Statistical Office (FSO), Federal Population Census 1990 / 2000 (GEOSTAT), STATPOP 2010-2020 | ok |
| 29 | Population per Gemeinde 1850-2000 (federal censuses), time slider | BFS / FSO | PxWeb `px-x-4004000000_101` (Gemeinde list of 5 Dec 2000) | json-stat2 via POST, fetched 28 Nov 2026 | terms_by | Source: FSO, Eidgenössische Volkszählung (1850-2000) | ok (1850, 1900, 1950, 1970 used) |
| 30 | Gemeinde correspondence 5 Dec 2000 -> 1 Jan 2026 (mergers and splits, without territory exchanges) and Gemeinde mutations 12 Sep 1848 -> 5 Dec 2000, snapshot 5 Dec 2000 | BFS / FSO | Gemeinden app API `https://www.agvchapp.bfs.admin.ch/api/communes/correspondances?startPeriod=05-12-2000&endPeriod=01-01-2026`, `.../api/communes/mutations?startPeriod=12-09-1848&endPeriod=05-12-2000`, `.../api/communes/snapshot?date=05-12-2000` | CSV, fetched 28 Nov 2026 | terms_by | Source: FSO, Swiss official commune register | ok |
| 31 | Rail timetables 2020 and 2022 (archived GTFS, 'GTFS 2020' format), time slider | opentransportdata.swiss | archive.opentransportdata.swiss `GTFS_FP2020_2020-09-02.zip`, `GTFS_FP2022_2022-03-02_09-15.zip` | GTFS zip, fetched 28 Nov 2026 | opentransportdata.swiss terms of use (§5.1 cite source) | Source: opentransportdata.swiss | ok (2017/2019 fetched and rejected: not comparable, see below) |
| 32 | Swiss Glacier Inventories 1850, ~1931, 1973, ~2016, ~2023, time slider | GLAMOS (ETH Zurich, Univ. Fribourg, Univ. Zurich) | DOIs 10.18750/inventory.sgi1850.r1992, .sgi1931.r2022, .sgi1973.r1976, .sgi2016.r2020, .sgi2023.r2026 (`doi.glamos.ch/data/inventory/*.zip`) | Shapefile zips, fetched 28 Nov 2026 | CC BY 4.0 (dataset DOI pages, DataCite, GLAMOS data policy; note: the glamos.ch imprint says "scientific and non-commercial use" - fine for this non-commercial map, confirm with GLAMOS before any commercial use) | Data source: Glacier Monitoring Switzerland (GLAMOS), Swiss Glacier Inventory <year> | ok |
| 33 | Snow-depth climatology 1991-2020 (1 km, daily median and 5/95 % quantiles), seasonal snow | WSL Institute for Snow and Avalanche Research SLF (EnviDat) | Richter & Marty, gridded snow depth for Switzerland, doi:10.16904/envidat.759; one member `data_reference/hs_reference_1991_2020.nc` range-read from `https://zhw-b.s3.cloud.switch.ch/envicloud/doi/envidat.759/data.zip` | netCDF (861 MB inflated, in data/raw only), fetched 28 Nov 2026 | CC BY 4.0 | Data: SLF, EnviDat doi:10.16904/envidat.759 (CC BY 4.0) | ok |
| 34 | Population per Gemeinde 31 Dec 2020 (STATPOP), canton and Gemeinde cards (change 2020-2025) | BFS / FSO | `ch.bfs.statistik-bevoelkerung_haushalte` item `_2020` (`_gmde_2056.parquet`) | Parquet, fetched 28 Nov 2026 | terms_by | Source: Federal Statistical Office (FSO), STATPOP 2020 | ok (8,670,300 residents, all mapped onto the 2026 Gemeinden) |
| 35 | Gemeinde correspondence 31 Dec 2020 -> 1 Jan 2026 (mergers, without territory exchanges), canton and Gemeinde cards | BFS / FSO | Gemeinden app API `https://www.agvchapp.bfs.admin.ch/api/communes/correspondances?startPeriod=31-12-2020&endPeriod=01-01-2026&includeTerritoryExchange=false&format=csv` | CSV, fetched 28 Nov 2026 | terms_by | Source: FSO, Swiss official commune register | ok |
| 36 | 2 m relief of the high Alps when zoomed in (pass 3 step 5) | swisstopo | `ch.swisstopo.swissalti3d` (swissALTI3D, 2 m grid, newest release of each 1 km tile; 16,606 tiles where the swissALTIRegio maximum (50 m grid, the tile's border samples included) is >= 2,000 m or the tile holds >= 600 m of relief; releases 2021-2026), Cloud Optimized GeoTIFF `swissalti3d_<year>_<E>-<N>_2_2056_5728.tif` | not downloaded: the browser range-reads the tiles from data.geo.admin.ch (CORS allowed, checked 28 Nov 2026) only when the camera is closer than 15 km (phones 9 km); only the tile list (`public/terrain/alti3d.json`, 150 kB) is in the repo | swisstopo OGD | © swisstopo (swissALTI3D) | ok |

## Dropped / degraded layers

None of the 24 downloads failed (see `data/sources_manifest.json`). Degradations made during
processing are listed here as they happen:

- **Elevation** is read at 100 m instead of 10 m (averaged). Enough for 2 km hexes.
- **Upper timberline (24a): dropped.** The GeoTIFF holds class codes 1–5 and neither the file nor the
  geo.admin legend text says what each code means. Guessing would break invent=NO, so it is not used.
- **UNESCO cultural heritage**: the 62 buffer-zone polygons are excluded. Only the 71 World Heritage
  property polygons count as wonders (the Rhaetian Railway buffer zone alone is 109,000 ha).
- **Electricity plants**: 2,574 of 345,190 plants (2.29 GW, including Limmern/Linthal 1.5 GW) have no
  coordinates. 2,541 of them are placed on the main hex of the Gemeinde (or swissNAMES3D place) named in
  their own `Municipality` field, in the same canton. The rest (2.9 MW) stay unlocated; they are still
  counted in the canton totals, which use the plant's `Canton` field.
- **Population per hex** sums the STATPOP hectare cells. The FSO publishes hectare values of 1–2 as 3
  (data protection), so the hex sum (9,200,103) is 0.8% above the official total (9,127,125). Canton and
  city populations use the exact Gemeinde totals.
- **Jobs per hex are modelled**: STATENT gives jobs per Gemeinde. Each Gemeinde's jobs are spread over its
  hexes by resident share (or by area when it has no residents). Canton and Gemeinde job totals are exact.
- **Rail trains/day** come from one weekday of GTFS (Wednesday 2 Dec 2026). Each consecutive stop pair of
  every rail trip is routed along the swissTLMRegio track graph (hex level). Trips per day per track edge are
  therefore counts of trains that pass. Stop pairs abroad or across the border are ignored.
- **Arealstatistik**: the 2020/25 survey (AS25) covers 1.11 M of 4.13 M hectares so far; for the
  rest the 2013/18 survey (AS18) is used. Each hex records which share is AS25.

## Pass 2: 3D relief and real geography (28 Nov 2026)

Pass 2 adds one new source (#27, swissBUILDINGS3D 3.0) and uses three existing ones in new ways. Everything is built by
`pipeline/build_terrain.py`, `pipeline/build_geo.py` and `pipeline/build_buildings.py`. Here is what is approximate or simplified:

- **Relief** (#1): the 50 m swissALTIRegio grid is cut into a 5-level tile pyramid (50, 100, 200, 400, 800 m; 2,152 tiles,
  39 MB, heights in 0.5 m steps). Coarser levels are box-filtered from the 50 m grid. Each tile stores its maximum error against
  the 50 m grid, and the viewer uses that error to pick the level. 50 m tiles exist only within 4 km of Switzerland,
  coarser ones up to 20 km beyond the border (faded out). The 50 m averages smooth summits (Matterhorn 4,453 m, true
  4,478 m; over the named summits a median 16.5 m low in the tiles, far more on the coarse levels). So the tiles put the
  published height of every named swissNAMES3D summit (#4) back, on ONE vertex per level:
  - 50 m: the grid's own highest vertex within 100 m of the summit point, only upwards, at most 80 m (5,066 vertices);
  - coarser levels: the vertex nearest that summit.

  Every other vertex keeps its box mean: on each level only summit vertices differ, at most one per summit, none lowered.
  On the coarser levels the overview is therefore partly an upper envelope, by design. Summits keep their published
  height on every level, at the cost of single-vertex peaks above their neighbours. Each such peak also sits on the
  vertex nearest the summit, up to 0.71 × the vertex spacing away from it. Measured 28 Nov 2026 (`pipeline/check_peaks.py`
  prints this table and fails beyond the bounds, the measured maxima rounded up):

  | Level | Summit vertices raised | Raise over the box mean, median / p99 / max | Max distance from the summit's 50 m vertex | Height above the highest of the 8 neighbours, median / max | Check bound: raise / above neighbours |
  |---|---|---|---|---|---|
  | 50 m | 5,066 | 16 / 42 / 69 m (over the 50 m grid) | (the summit vertex itself; ≤ 180 m from the name point) | 22 / 86 m | 80 m / 90 m |
  | 100 m | 5,044 | 50 / 129 / 210 m | 71 m | 47 / 133 m | 210 m / 140 m |
  | 200 m | 5,021 | 82 / 196 / 370 m | 141 m | 74 / 208 m | 380 m / 210 m |
  | 400 m | 4,943 | 139 / 313 / 442 m | 283 m | 60 / 409 m | 450 m / 410 m |
  | 800 m | 4,468 | 224 / 492 / 706 m | 566 m | −44 / 698 m | 710 m / 700 m |

  Mont Blanc has no swissNAMES3D summit point (France): 4,791 m (true 4,806 m). The vertical exaggeration (default ×2)
  is a display setting.
- **Ground colours** (#6, #3): one 100 m land-cover raster. Inside Switzerland it uses the Arealstatistik 17 classes (latest
  survey per hectare). Abroad it uses swissTLMRegio land-cover polygons; land with no polygon there is drawn as neutral open land.
  Glaciers come from the 2026 swissTLMRegio glacier polygons, because the Arealstatistik surveys date from 2013–2025. Hectares surveyed
  as glacier that are no longer in the glacier layer are drawn as bare land. The colours per class are a style choice.
- **Lakes** (#3): 974 swissTLMRegio lake polygons, simplified to 15 m. A lake with a swissNAMES3D name point takes that
  point's height, its published water level (640 polygons; as the relief's lake levels below). Any other lake's level is
  the median of the 50 m DEM inside it, since the DEM holds the water surface there.
- **Rivers, roads** (#3): rivers are swissTLMRegio classes 4–7 (the larger rivers). Roads are motorways, expressways and main
  roads only; phones show motorways and expressways only. All lines are densified to 100 m and draped on the 50 m DEM.
  Rivers, roads and rail are kept up to 6 km beyond the border, lakes up to 15 km.
- **Rail track** (#3, #9): the real swissTLMRegio track geometry. Trains/day on it are mapped back from the hex-level GTFS routing
  of phase 3: each 100 m piece takes the count of the hex edge it crosses, and pieces inside one hex take the nearest crossing on the
  same line. Where two lines share a corridor of hexes, both show the combined count (same limitation as before).
  Track abroad is drawn thin and grey, because trains there are not counted.
- **Forests** (#6, #3): tree clusters stand on forest hectares (Arealstatistik classes 10–12 inside Switzerland, swissTLMRegio
  forest abroad). Their positions come from the data; their shapes, sizes, colours and the jitter inside a hectare are symbolic.
  Density is thinned to a hard cap (50,000 instances on desktop, 10,000 on phones) in a window around the view, so a "tree" can
  stand for 1–4 per hectare up close and for one hectare further out.
- **Buildings** (#27): the 10 largest cities by population, within a 2.0–3.2 km circle around the city's main hex: 105,662
  buildings, 2.9 MB.
  - Each building is simplified to a flat-roofed prism. The footprint is the union of its ground surfaces, simplified to 0.5 m.
    The height is the area-weighted mean height of its roof surfaces above its lowest ground point.
  - The base sits on the 50 m relief, and walls continue 15 m below it to hide small mismatches with the smoothed terrain.
    Building heights are true metres, not exaggerated.
  - Geneva and Lausanne only have older FileGDB tiles (2015/2020 releases). Their TIN footprint and roof layers were converted with
    GDAL's ogr2ogr, and roofs are joined to footprints by UUID, or else spatially. 1,488 of 45,962 footprints there (3.2 %)
    have no roof surface and are dropped.
- **Hex layers** are drawn over the relief as a colour overlay (Terrain layer 28 % opacity, data layers 72 %, adjustable),
  with hex edges, borders and outlines drawn on the surface by the shader. The hex values themselves are unchanged from phase 3.

## Pass 3 steps (28 Nov 2026)

### Step 1 — camera tours
No new source. `pipeline/build_tours.py` uses:
- **swissNAMES3D** (#4): town (Ort) and pass points, and lake label points (See) with the water level.
- **swissTLMRegio** lakes (#3): only to keep each lake stop on the water.
- **Hex language regions** (#7, via `hexes.json`): the Röstigraben path. The path is the mean of the de|fr hex-edge midpoints in 6 km
  bands, north to south, with a 3-band moving average.

### Step 2 — time slider (real historic data only)
Built by `pipeline/build_history.py` -> `public/data/history.json` (0.5 MB) and `public/terrain/glacier-years.bin` (0.1 MB).
Nothing is interpolated between years; a year without a source is shown blank, with its reason in the UI.

| Theme | Years with data | Unit / method | Blank years and why |
|---|---|---|---|
| Population | hectare: 1990, 2000 (federal census, residents at their economic residence), 2010, 2015, 2020, 2025 (STATPOP hectare data, 31 Dec); per Gemeinde: 1850, 1900, 1950, 1970 (federal census) | residents per km². Hectare years: the hex's own residents; the 1990 file also covers Liechtenstein, whose 28,827 residents are dropped. Census years: the density of a unit of today's Gemeinden. The census Gemeinde list of 2000 is mapped to 2026 with #30 (mergers and splits only; Gemeinden that only exchanged territory keep their own figure). A Gemeinde created after the census ('...' in the table) is joined to the Gemeinde it was then part of, found in the BFS mutation register (#30); that Gemeinde's figure includes it. Blank: 6 Gemeinden in 1850 (Gonten, Rüte, Schlatt-Haslen, Orges, Onex, Confignon: no figure and no later creation in the register), none in 1900, 1950, 1970 | 1931, 1973, 2016, 2022, 2023, 2026: no population file for that year in this build (STATPOP exists for every year 2010-2025 and censuses every 10 years until 2000; they are not included). The definition changes in 2010 (census: economic residence; STATPOP: its own hectare count), the UI says so. The STATPOP hectare totals (BBTOT) are about 0.8 % above the FSO's published permanent resident population (2020: 8,742,213 vs 8,670,300), so they probably also count non-permanent residents; the UI calls them "residents", not "permanent residents" |
| Rail | 2020, 2022 (archived GTFS in the GTFS 2020 format) and 2026 | trains on one weekday (2020-09-16, 2022-03-16, 2026-12-02), routed exactly like the 2026 layer on today's track (hex graph). Rail = route types 2 and 100-117 as in 2026, plus rack railways that the 2022 feed files as 1400 'CC'; funiculars stay out in every year. Stations take their 2026 position (UIC number), so a station lands in the same hex in every year. The Ceneri base tunnel (service from 13 Dec 2020) is removed from the graph for 2020 and not drawn; the Monte Ceneri summit line stays (166 trains in 2020). Re-routing 2026 reproduces all 3,058 edges. 2020 is during the COVID-19 pandemic | before 2020: the archive has GTFS from Dec 2016, but in an older format that is not comparable. Checked: the 2017 feed files many regional and narrow-gauge railways as route type 0 (e.g. Zermatt, LEB, BOB), and the 2019 snapshot lacks most Zürich S-Bahn trips (27 trips at Stadelhofen in the whole feed vs 3,207 in 2022). Both were fetched and rejected. 2021, 2023-2025: open timetables exist but are not routed in this build. Completeness check (`pipeline/check.py`): edges with at least 20 trains in two years but under 30 % of both in the third: 2020 37, 2022 14, 2026 56. Spot checks show works closures in that day's feed (e.g. 2020: Vendlincourt served by 46 replacement-bus trips, Läufelfingen 3 trains; 2022: Bulle-Broc during its gauge conversion; 2026: Tavannes-Moutier). They are the feed's real service that day, not filled |
| Glaciers | 1850 (reconstruction from maps and moraines), ~1931 (mapped 1919-1947), 1973, ~2016 (2013-2018), ~2023 (2021-2024) | GLAMOS outlines rasterised to the 100 m land-cover grid, inside Switzerland only (glaciers abroad keep today's swissTLMRegio extent). Areas: 1,788 / 1,494 / 1,311 / 961 / 860 km² | 2010: the SGI2010 exists but used another method (961 km² in 2016 vs 944 km² in 2010 would show growth), so it is left out; other years: no inventory |

### Step 3 — real sun and seasonal snow (with polish items 3 and 6)
**Sun** (no data file): solar elevation and azimuth from the NOAA solar calculator equations (Meeus-based, about 0.01°;
https://gml.noaa.gov/grad/solcalc/calcdetails.html). The date and time are Swiss local time; daylight saving follows the
EU rule (last Sunday of March and October, 01:00 UTC). Places: Bern (46.948° N, 7.447° E), or the centre of the view,
converted from LV95 with swisstopo's approximate formulas (about 1 m). In the scene, the sun direction's height is
multiplied by the relief exaggeration, so shadows and the line between lit and unlit slopes fall where they would on the
real relief. Light colour and strength by sun elevation, and the sky colours, are display choices.

**Snow** (source #33, `pipeline/build_snow.py` -> `public/terrain/snow/m01.bin` … `m12.bin`, 15-99 kB each, loaded for the
month shown, + `snow-months.json`):
1. For each calendar month and 1 km cell: the mean over that month's days of the daily median snow depth, 1991-2020.
2. A snowline for each month, on a 4 km grid of overlapping 12 × 12 km windows:
   - a cell is "snow" when its monthly depth is ≥ 5.0 cm (unrounded). This threshold is our method rule, not part of the
     data, and the UI says so;
   - its elevation is the mean of swissALTIRegio 50 m inside it;
   - the snowline is the elevation that separates snow cells from snow-free cells with the fewest misclassified cells;
     among equally good splits, the middle one is taken;
   - a window whose best split is "no cell is snow" has no snowline; a window where every cell has snow gets a line
     100 m below its lowest cell.
3. Median snowline over the windows: Jan 761 m, Mar 984 m, May 1,706 m, Jul 2,618 m, Sep 3,055 m, Nov 1,572 m.

The source is a modelled climatology: SPASS snow-depth analyses, not observed snow cover. The UI says "modelled,
SPASS-based".

4. Snow per 100 m cell (polish 2): computed here on the 50 m relief, so it is the same at every zoom level. Each 50 m
   sample gets a cover of smoothstep(line − 60 m, line + 60 m, elevation) × (1 − smoothstep(40°, 60°, slope)). The samples
   lie on the corners, edge middles and centre of each 100 m cell; the cell is snow when their mean, weighted 1-2-1 per
   axis (centred on the cell), is ≥ 0.5. Before this, the viewer tested the relief as drawn: distant coarse
   tiles average valleys and ridges, which put whole valleys above the line and showed a straight band where the tile
   level changed.

How the viewer draws it:
- The month's 100 m snow cells turn white, with bilinear soft edges.
- There is less snow on slopes over 40° and none over 60°, because snow does not stay on rock faces. This display rule is
  applied on the 50 m relief.
- Snow is cut at the Swiss border, because the climatology has no values abroad.
- Snow is on by default for the month of the chosen date (default: today). It is drawn on the Terrain layer only, because
  on data layers it would change the colours the legend explains. It is hidden while the time slider shows glacier
  inventories or a population year.

Gaps:
- It is a typical month of 1991-2020, not a particular year or today's snow.
- Peaks abroad are bare.
- The snowline is regional (about 12 km), so sunny and shady slopes at the same height get the same snow.
- Lakes have no values.
- Trees and buildings get no snow.

**Sky and distance haze** (polish item 3): this is a display element, not data. A sky dome goes from haze at the horizon
to the zenith colour; below the horizon it blends from haze into the dark map ground. Fog uses the haze colour, so distant
relief fades into the horizon. Terrain abroad fades into the same sky colour behind it (one shared colour function).
With the real sun, the sky colours follow its elevation: day, golden hour, civil twilight (down to -6°, shown as
"twilight"), and night.

### Search index additions (polish 1b)
`pipeline/build_names.py` -> `public/data/names.json` (58 kB), from source #4 (swissNAMES3D 2026) and swissTLMRegio lakes:
- lake names: label points of OBJEKTART "See" that lie on a swissTLMRegio lake polygon, ranked by that polygon's area;
- road passes: OBJEKTART "Strassenpass", with their height.

Cantons come from the hex grid (swissBOUNDARIES3D).

### Relief alignment (fixed 28 Nov 2026)
Until 28 Nov 2026 the 50 m relief grid and the 100 m hex grid were read through the source COG's overviews (40 m and
80 m), with GDAL resampling them to 50 m and 100 m. Both came out shifted by about half an overview pixel: the 50 m
heights sat 20 m east and 20 m south of the terrain, the 100 m heights about 35–40 m east and south. Everything built
from them carried that offset: the relief tiles, hex elevation and slope, the lake levels, the snow cells, the draped
geography, the building bases and the tour heights.

`pipeline/fetch.py` now reads the 10 m source at full resolution and averages it itself, with symmetric weights:
- **50 m grid**: each vertex at a multiple of 50 m averages the 50 m square centred on it. In 10 m pixels, whose edges
  lie on multiples of 10 m, that is four whole pixels plus half of the pixel on each side.
- **100 m grid**: each hectare pixel is the mean of its 10 × 10 source pixels.

Everything downstream was rebuilt from the new grids.

Checked against swisstopo references that do not depend on swissALTIRegio (mean error = mean absolute height
difference at zero shift; best fit = the shift of the grid that matches the reference best):

| Reference | Old 50 m grid | New 50 m grid |
|---|---|---|
| swisstopo height service (api3.geo.admin.ch), 320 points, half on slopes > 18° | mean error 10.3 m; best fit when shifted +17.5 m E, −22.5 m N | mean error 2.8 m; best fit at 0, 0 |
| swissALTI3D 2 m, box-averaged onto the same 50 m cells, 6 areas of 3 × 3 km (Matterhorn, Zermatt, Eiger, Lauterbrunnen, Pilatus, Säntis) | mean error 15–23 m; best fit at +20 m E, −20 m N | mean error 0.1–0.3 m; best fit at 0, 0 |
| swissNAMES3D summits: grid maximum within 120 m of the named point (about 4,900 summits) | mean offset +17.7 m E, −19.8 m N | mean offset −0.2 m E, −1.9 m N (median 0, 0) |
| 100 m grid vs swissALTI3D hectare means (5,400 hectares) | mean error 28 m; best fit at +35 m E, −35 m N | mean error 0.09 m; best fit at 0, 0 |

The shift search ran in 2.5 m steps (5 m for the 100 m grid and the summits). `pipeline/check_relief.py` repeats all
four tests; it exits with an error when a best fit is more than one step from (0, 0).

The 50 m mean is now centred exactly, and that flattens sharp summits a little more than the shifted read did: the
Matterhorn's 50 m maximum is 4,453 m, against 4,477 m before (true 4,478 m). The Dufourspitze is unchanged (4,611 m).
The relief tiles put the published summit heights back on top (see Pass 2, Relief).

The independent review of the fix found a second, older offset of the same kind. The 50 m samples lie ON multiples of
50 m: on the corners, edge middles and centre of every 100 m land-cover cell. But the snow cells, the lake levels and the
swissALTI3D region rule treated them as if centred at +25 m, so each 100 m cell (and each 1 km window) was judged 25 m
west and north of its centre. All three now use the samples symmetrically:
- snow: the cell mean of its 3 × 3 samples, weighted 1-2-1 per axis;
- lake levels: the samples inside the lake;
- region rule: the 1 km window with its border samples.

Every builder (and `check_raw.py`) opens the grids through `pipeline/dem.py`, which refuses a grid without the tag of the
full-resolution read. `check_relief.py` measures any grid it is given and warns when the tag is missing.

### Lake levels (polish 8)
`pipeline/build_lakelevels.py` -> `public/terrain/lakelevels.bin` (90 kB), from the land cover (#6 Arealstatistik /
swissTLMRegio lake classes) and swissALTIRegio:
- each connected group of lake cells (4-neighbourhood: lakes touching only at a corner stay apart) is one lake;
- its level is the flat water surface of the 50 m heights inside it (the samples at its cell centres, and on the edges
  and corners between its own cells): the most frequent 0.5 m height when at least a fifth
  of the samples share it, else the median (polish 8 review; before: the 10th percentile, which sank some lakes tens of
  metres).

A named lake takes its published water level instead: the swissNAMES3D height at its name point (public/data/names.json,
rounded to 1 m). The 50 m estimate cannot resolve small lakes: a 50 m sample averages a square that is mostly shore, so
their median climbs the banks (55 of 672 named lakes were more than 2 m above their published level, 18 more than 5 m).
Each cell of a group takes the level of its nearest name point in that group. A cell whose centre sample lies more than
5 m below that level belongs to another, lower lake in the same group and keeps the 50 m estimate. Two lakes at
different levels can touch through a narrow chain of lake cells and form one group (Lai Sura, 2,627 m, beside a lake at
2,613 m).

A lake cell whose own nine 50 m samples all lie more than 2 m above its level keeps the lowest of them as its level
(699 of 296,710 lake cells). That only ever raises a level; flat lakes are unchanged.

`pipeline/check_lakes.py` guards this. Against the swissNAMES3D heights of the 672 named lakes whose name point lies on a
lake cell: none is more than 1 m below its published level, and 3 are more than 2 m above. They are three small lakes
whose name point's cell has no 50 m sample within 2 m of the water, so the cell keeps its lowest sample: Mittlers
Seewji +3.3 m, Lai la Scotga +2.8 m, Lac des Faverges +2.5 m. Where the 50 m relief does hold a flat water surface,
it agrees with the published level: all 106 named lakes of 1 km² or more within 1.5 m. Before this (28 Nov 2026,
relief aligned): 55 lakes more than 2 m off, 18 more than 5 m. Before the relief alignment fix: Lej da l'Isla −17.7 m,
62 more than 5 m off.

The viewer lowers relief samples near a lake to that level only when they are within 20 m above it. Higher samples are shore
land that a 100 m cell happens to cover: they keep their height, and the water fades out toward them, so cliffs and the
lines on them stay. It never invents a level: a lake without DEM data is left out.

The same script writes `public/terrain/lakesd.bin` (393 kB): the signed distance from every 100 m cell to the shore of
those lake cells (exact Euclidean distance transform, 1/16 cell steps). The viewer draws the water edge where it is 0 and
tints water slightly lighter near the shore. That tint is a display choice, not bathymetry. Lakes get no snow: the snow
climatology has no values on water. In glacier years, cells under that inventory's ice show ice, not water.

### Map lenses (Europeciv brief (c) 1)
New lenses, all from sources already in the table:
- **Population growth 2020–2025** (#28 STATPOP 2020, #5 STATPOP 2025): the change in residents on the same hectares,
  summed per hex.
  - Method rule: it is shown only where at least 100 people lived in the hex in 2020. The FSO publishes hectare values of
    1–2 as 3, so small counts would give noise.
  - National change: the legend gives the official STATPOP totals (+5.3 %, 8,670,300 → 9,127,125, from cards.json) and
    the change on the hectares shown (+5.2 %, 8,742,213 → 9,200,103; cells of 1–2 people are published as 3).
- **Forest, farmland, vineyards** (#6 Arealstatistik, latest survey per hectare: AS25 2020/25 where surveyed, else AS18
  2013/18): the share of the hex's hectares.
  - Forest = NOAS04 classes 10–12: base categories 50–56 forest (incl. damaged forest and afforestation), 57 brush forest,
    58 groves and hedges, 59–60 clusters of trees. The names come from the official layer.
  - Farmland = classes 7–8: arable land, meadows and home pastures. Alpine pastures, orchards and vineyards are not
    included.
  - Vineyards = base category 39 "Rebbauflächen / Vineyards" (new hex column `lu_vineyard`, 15,544 hectares).
    - The code comes from the official layer `ch.bfs.arealstatistik` on api3.geo.admin.ch (find service on
      `desc_as_72_de`, 28 Nov 2026), not a guess.
    - The 17-class group 6 also holds orchards and horticulture, so it is not used for this lens.
- **Vintage** shown in each legend, from this file:
  - STATPOP 31 Dec 2025 (hectares);
  - STATENT 2024;
  - SPRGEB2020 on the Gemeinden of 1 Jan 2026;
  - climate normals 1991–2020;
  - swissBOUNDARIES3D 2026-01;
  - the SFOE plant registers and the federal inventories as fetched on 27 Nov 2026 (`data/raw` file dates). These are
    live registers with no data year of their own.
- **Not available**: income, education (degrees) and GDP. There is no official open per-hectare or per-Gemeinde series
  in this table, so there are no lenses for them.

### Canton and Gemeinde cards (Europeciv brief (c) 2)
`pipeline/build_cards.py` -> `public/data/cards.json` (441 kB, loaded when a card is first opened):
- Per 2026 Gemeinde (2,110) and canton:
  - official name and area (#2 swissBOUNDARIES3D 2026-01, `gem_flaeche`, `kantonsflaeche`, lake area separately);
  - residents 2025 (#5) and 2020 (#34, summed onto the 2026 Gemeinden with #35; a 2020 Gemeinde split between several
    2026 Gemeinden would get no value; there is none in this period);
  - jobs 2024 (#8);
  - language region (#7);
  - land use of the hectares whose sample point lies inside the boundary (#6, latest survey per hectare: 2020/25 where
    surveyed, else 2013/18): the NOAS04 4 main domains, vineyards (base category 39) and water (17-class 13–14);
  - canton land use is counted over the whole canton polygon, including lake parts and Kommunanzen that belong to no
    Gemeinde;
  - land area for densities = hectares that are not water. The official lake area (`see_flaeche`) is 0 for many
    Gemeinden with lakes, so it is not used.
- Checks:
  - 2020: 8,670,300 residents, all on 2026 Gemeinden.
  - 2025: 9,127,125.
  - Every one of the 4,129,072 hectares lies in a canton; 4,084,047 lie in a Gemeinde. The rest are lake parts and
    Kommunanzen outside any Gemeinde.
  - National land use: settlement 8.0 %, agriculture 35.1 %, wooded 31.8 %, unproductive 25.1 % (water 4.3 %).
  - Thurgau: agriculture 50.8 % including its part of the Bodensee.
- The viewer ranks every canton (of 26) and Gemeinde (of 2,110) per figure, ties sharing a rank. The Swiss value is the
  national rate or share; for counts it is the average over the units shown (marked Ø). Density is per km² of land (not
  water). Jobs per 100 residents divides STATENT 2024 jobs by STATPOP 2025 residents (the label says so).
- **Not shown**: GDP, income and "gold"/yields. They are not among this map's sources, so they are omitted, not
  estimated.

### Timeline (Europeciv brief (c) 3)
- Census years per Gemeinde (1850–1970) are drawn on each hex's main land Gemeinde (new hex column `gem_land`: lake areas
  without a Gemeinde, codes 9000+, are left out). Shore hexes that are mostly lake thus belong to their town. 2 populated
  hexes remain without a figure, one of them open water.
- Play steps only through the years with data. The step from 1970 (per Gemeinde) to 1990 (per hectare) is a change of
  method, not of population: the legend's vintage line names it, and Play pauses longer there.

### swissALTI3D 2 m in the high Alps (pass 3 step 5)
`pipeline/build_alti3d.py` -> `public/terrain/alti3d.json` lists the high Alps: every 1 km tile in Switzerland whose 50 m
swissALTIRegio maximum is ≥ 2,000 m, or which holds ≥ 600 m of relief within its square (steep valleys such as
Lauterbrunnen). The newest swissALTI3D release of each tile was looked up in the swisstopo STAC API.

The viewer:
- range-reads the Cloud Optimized GeoTIFFs straight from data.geo.admin.ch, only when the camera is closer than 15 km
  (phones 9 km), and not while a tour or a fly-to moves the camera;
- loads the 3 × 3 tiles around the view centre, the centre first:
  - desktop: the centre tile at the full 2 m, the 8 around it at 4 m from the files' 4 m overview;
  - phones: 12 m from the 4 m overview;
- hides the 50 m relief under each loaded tile, in the colour and the shadow pass;
- puts the tile edges on the 1 km border, and closes the step to the 50 m relief beside them with a skirt;
- applies the polish 8 shore rule to the 2 m tiles as well (water is not drawn up shore cliffs);
- fills no-data samples from the 50 m relief. None were found: the region's files cover their whole square, also abroad.

No raster goes into git or `public/`.

Honest gaps:
- Trees, labels and picking use the 50 m relief. Up close on the 2 m tiles the 50 m surface differs from the 2 m one by
  a median of 2–3 m and a 95th percentile of 10–20 m. On the steepest faces it can be up to about 160 m (Matterhorn,
  Eiger). All of this is doubled by the display exaggeration. Before the relief alignment fix the median was 12–15 m.
- Snow cells are 100 m. The surface itself removes snow on faces steeper than 60° (less from 40°), so the 2 m faces stay
  bare as the note says.

### Fine hex grid (pass 3 step 6)
`pipeline/build_hexes.py --hex 500 --fine` -> `public/fine/` (index.json + 146 gzip tiles of 20 km, 3.2 MB). It
computes 39 of the 2 km grid's per-hex values again, plus the 2020 residents, on a ~500 m grid (192,676 hexes), from
the same sources
(#1, #3, #5, #6, #7, #8, #14, #23, and #28 for the 2020 residents) at 100 m: about 21 cells per hex. That includes
the relief, land cover, Arealstatistik shares, residents 2020 and 2025, canton, Gemeinde, language and terrain class.

What the 500 m tiles do not show finer than the source:
- **Climate** (temperature, precipitation, sunshine): the MeteoSwiss normals are a 1 km grid. A tile holds the 1 km
  grid's value there, not a finer measurement. The card says "1 km grid" and the climate lenses stay on the 2 km hexes.
- **Jobs**: STATENT is per Gemeinde, spread over the hectares by residents (as on the 2 km grid). At 500 m that model
  would paint workplaces without residents as "no jobs", so the jobs lens stays on the 2 km hexes. The card marks the
  value as modelled.
- **Not on the fine grid at all**: the 2 km grid's other 22 columns, all points and networks:
  - places and cities, peaks;
  - rail, stations and trains;
  - power plants by type, solar roofs, cableways and ski lifts;
  - the wonders (UNESCO, BLN, national parks, cultural property, ibex colonies).

  The time slider's years (1850–2025, `history.json`) are not on it either. Those lenses stay on the 2 km grid when
  zoomed in. Nothing is stretched or made up for them.

The growth lens runs on the 500 m tiles from their own STATPOP 2020 and 2025 hectares (tiles under 100 residents in 2020
are greyed, as on 2 km).

The board-tile bevel and patterns are a display choice drawn from each tile's terrain class; they are not data.

