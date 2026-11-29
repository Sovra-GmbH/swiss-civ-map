# Swiss Civ Map

A Civilization-style 3D hex map of Switzerland in which every hex is filled from **public Swiss open data**.

Live: [https://map.sovra.ch](https://map.sovra.ch)

It was inspired by [Andrej Karpathy's Civilization-style map of the US](https://x.com/karpathy/status/2125779541952246039). The 26 cantons are treated as 26 civilizations, and Bern is the capital (Bundesstadt). Place names stay in their local language (DE/FR/IT/RM); the UI is in DE/FR/IT/EN.

The software was built with [Claude Code](https://claude.com/claude-code) (Opus 5.5). The code in this repository is original; it is not a fork of that US map, and it does not include any of its source.

Some interface ideas (search fly-to, lenses, cards, a timeline) were studied from [Mathieu Astruc's EuropeCiv](https://mathieuastruc.com/europeciv/). No EuropeCiv code, sprites, icons, or processed data were copied.

![Switzerland in 3D, terrain layer](docs/screens/pass2-overview.jpg)

| | |
|---|---|
| ![Matterhorn above Zermatt](docs/screens/pass2-alps.jpg) | ![Zürich with swissBUILDINGS3D buildings](docs/screens/pass2-city.jpg) |
| ![Lake Lucerne and forests](docs/screens/pass2-lake-forest.jpg) | ![Cantons draped over the relief](docs/screens/pass2-cantons.jpg) |
| ![Ticino](docs/screens/pass2-ticino.jpg) | ![Rail by trains per day on the real track](docs/screens/pass2-rail.jpg) |

## What's on the map

- **Real 3D relief**: swisstopo's swissALTIRegio at 50 m, streamed as a 5-level tile pyramid, with swissALTI3D 2 m in the high Alps when you zoom in. Vertical exaggeration is adjustable (default ×2). Hex layers are draped over the relief.
- **Real geography**: lakes, rivers, roads, rail coloured by trains/day, glaciers, land cover, forest tree clusters, and 3D buildings (swissBUILDINGS3D 3.0) for the 10 largest cities.
- **12,445 pointy-top hexes**, 2 km flat-to-flat, in Swiss LV95 metres.
- **26 cantons** as civs, with borders along hex edges; Bern is marked as the federal capital. All 2,110 Gemeinden are shown, sized by STATPOP 2025 population.
- **Layers**: terrain, cantons, language regions (Röstigraben), population, jobs, electricity, temperature, precipitation, sunshine, wonders. A time slider plays real historic years only (no interpolation).
- Hover or click a hex to see every value and its source. Search, tours, a minimap, and deep links are included.

**invent = NO.** Every number comes from a listed source. When a source could not be used, it was dropped and logged in [SOURCES.md](SOURCES.md) rather than filled in.

## Run it

The processed map data is included, so you can view the map without running the data pipeline:

```bash
npm install
npm run dev          # http://localhost:5173
npm run build        # static site in dist/ (then: npm run preview)
```

Requirements: Node.js 20+. A modern browser with WebGL 2.

Processed data in `public/` is about 55 MB (hex values, relief tiles, geography, buildings). Raw downloads stay out of git (`data/raw/` is gitignored).

### Rebuild the data (optional)

You need [uv](https://docs.astral.sh/uv/) (Python 3.12) and, for the Geneva/Lausanne building tiles, GDAL `ogr2ogr`. The raw downloads are large (about 0.9 GB compressed; several GB once extracted, plus a multi-GB remote read of the swissALTIRegio COG).

```bash
uv sync
uv run python pipeline/fetch.py
uv run python pipeline/gtfs_rail.py
uv run python pipeline/build_hexes.py
uv run python pipeline/check.py
uv run python pipeline/fetch.py dem buildings
uv run python pipeline/build_terrain.py
uv run python pipeline/build_geo.py
uv run python pipeline/build_buildings.py
uv run python pipeline/credits.py        # refresh in-app credits from SOURCES.md
```

Further checks and screenshot scripts are documented in the pipeline and `scripts/` folders.

## Data sources and attribution

35 public datasets are used. The full list, with URLs, licences, and the exact credit line shown in the app, is in **[SOURCES.md](SOURCES.md)**. The in-app *Sources & credits* dialog is generated from that file.

Publishers: swisstopo, Federal Statistical Office (FSO / BFS), Swiss Federal Office of Energy (SFOE / BFE), MeteoSwiss, Federal Office for the Environment (FOEN / BAFU), Federal Office of Transport (FOT / BAV), Federal Office of Culture (FOC / BAK), Federal Office for Civil Protection (FOCP / BABS), Federal Office for Agriculture (FOAG / BLW), Federal Office for Spatial Development (ARE), opentransportdata.swiss, GLAMOS, WSL/SLF, and Wikidata.

Required short credit:

> Map data: © swisstopo (incl. swissALTIRegio, swissTLMRegio, swissBUILDINGS3D 3.0); Federal Statistical Office (FSO); Swiss Federal Office of Energy (SFOE); MeteoSwiss (CC BY 4.0); Federal Office for the Environment (FOEN); Federal Office of Transport (FOT); Federal Office of Culture (FOC); Federal Office for Civil Protection (FOCP); Federal Office for Agriculture (FOAG); Federal Office for Spatial Development (ARE); opentransportdata.swiss; GLAMOS; WSL/SLF; Wikidata (CC0).

swissALTIRegio also requires its product-specific line, including TINITALY (INGV), DGM Österreich (geoland.at), Bayerische Vermessungsverwaltung, LGL Baden-Württemberg, and IGN (RGE Alti). That full wording is in SOURCES.md and in the app.

Two datasets are licensed “open use, source required, commercial use needs the owner's permission” (opendata.swiss *terms_by_ask*): FSO Arealstatistik and FOC UNESCO World Cultural Heritage. This project is published as a free, non-commercial map. Ask the data owner before any commercial reuse of those layers (or of derivatives that include them). GLAMOS dataset pages are CC BY 4.0; the GLAMOS imprint also mentions scientific and non-commercial use, so confirm with GLAMOS before commercial use of the glacier series.

No OpenStreetMap data and no third-party font or texture files are included. The UI uses system fonts (system-ui, and Palatino / Iowan Old Style / Georgia where the OS provides them).

## Licence

The **software** in this repository (TypeScript, Python, CSS, HTML, and scripts) is released under the [MIT License](LICENSE), Copyright (c) 2026 Sovra GmbH.

The **data** under `public/` and any data you download with the pipeline remain under their original licences. MIT does not replace those terms. Give the required attribution if you redistribute the map or its data.

Runtime libraries: [three.js](https://threejs.org/) (MIT) and [geotiff](https://github.com/geotiffjs/geotiff.js) (MIT). The viewer is built with Vite and TypeScript.

## Layout

```
pipeline/         download and build the hex grid, relief, geography, buildings, credits
src/              browser viewer (three.js)
public/data       hex values, places, history, credits
public/terrain    relief tiles, land cover, snow, lake levels
public/geo        lakes, rivers, roads, rail
public/buildings  3D buildings for the 10 largest cities
public/fine       ~500 m hexes when zoomed in
docs/screens      screenshots
SOURCES.md        every dataset, licence, and credit line
```

## Disclaimer

This is an unofficial visualisation of public open data. It is not an official map of the Swiss Confederation or of any of the data publishers. Heights, lake levels, and other values can be approximated by the processing described in SOURCES.md.
