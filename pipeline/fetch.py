"""Download all public sources into data/raw/ and write data/sources_manifest.json.

Usage: uv run python pipeline/fetch.py [source_key ...]

Every source is an anonymous public download. Nothing here needs credentials.
The GTFS host rejects non-browser clients, so we send a generic browser User-Agent.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import re
import sys
import time
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
MANIFEST = ROOT / "data" / "sources_manifest.json"
GEO = "https://data.geo.admin.ch"
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/130 Safari/537.36")

# key -> list of (url, local filename)
SOURCES: dict[str, list[tuple[str, str]]] = {
    "boundaries": [(f"{GEO}/ch.swisstopo.swissboundaries3d/swissboundaries3d_2026-01/swissboundaries3d_2026-01_2056_5728.gpkg.zip", "swissboundaries3d_2026-01.gpkg.zip")],
    "tlmregio": [(f"{GEO}/ch.swisstopo.swisstlmregio/swisstlmregio_2026/swisstlmregio_2026_2056.gpkg.zip", "swisstlmregio_2026.gpkg.zip")],
    "names": [(f"{GEO}/ch.swisstopo.swissnames3d/swissnames3d_2026/swissnames3d_2026_2056.csv.zip", "swissnames3d_2026.csv.zip")],
    "statpop": [
        (f"{GEO}/ch.bfs.statistik-bevoelkerung_haushalte/statistik-bevoelkerung_haushalte_2025/statistik-bevoelkerung_haushalte_2025_ha_2056.parquet", "statpop_2025_ha.parquet"),
        (f"{GEO}/ch.bfs.statistik-bevoelkerung_haushalte/statistik-bevoelkerung_haushalte_2025/statistik-bevoelkerung_haushalte_2025_gmde_2056.parquet", "statpop_2025_gmde.parquet"),
    ],
    "arealstatistik": [(f"{GEO}/ch.bfs.arealstatistik/arealstatistik-zeitreihe/arealstatistik-zeitreihe_2056.csv.zip", "arealstatistik-zeitreihe.csv.zip")],
    "communes": [("https://www.agvchapp.bfs.admin.ch/api/communes/levels?date=01-01-2026&format=csv", "bfs_communes_levels_2026-01-01.csv")],
    "mutations": [("https://www.agvchapp.bfs.admin.ch/api/communes/mutations?startPeriod=01-01-2024&endPeriod=01-01-2026&includeTerritoryExchange=false&format=csv", "bfs_mutations_2024_2026.csv")],
    "statent": [],  # PxWeb POST, handled in fetch_statent()
    "gtfs": [],  # resolved from dataset page, handled in fetch_gtfs()
    "rail_load": [(f"{GEO}/ch.are.belastung-personenverkehr-bahn/belastung-personenverkehr-bahn/belastung-personenverkehr-bahn_2056.gpkg", "belastung-personenverkehr-bahn.gpkg")],
    "hydro": [(f"{GEO}/ch.bfe.statistik-wasserkraftanlagen/statistik-wasserkraftanlagen/statistik-wasserkraftanlagen_2056.gpkg", "statistik-wasserkraftanlagen.gpkg")],
    "elec": [(f"{GEO}/ch.bfe.elektrizitaetsproduktionsanlagen/elektrizitaetsproduktionsanlagen/elektrizitaetsproduktionsanlagen_2056.csv.zip", "elektrizitaetsproduktionsanlagen.csv.zip")],
    "nuclear": [(f"{GEO}/ch.bfe.kernkraftwerke/kernkraftwerke/kernkraftwerke_2056.gpkg", "kernkraftwerke.gpkg")],
    "climate": [
        (f"{GEO}/ch.meteoschweiz.ogd-climate-normals-grid/ch/ogd-climate-normals-grid.{v}_ch01r.swiss.lv95_19910101000000_19910101000000.tif", f"climate_{v}.tif")
        for v in ("tnormy9120", "rnormy9120", "snormy9120")
    ],
    "cableways": [(f"{GEO}/ch.bav.seilbahnen-bundeskonzession/seilbahnen-bundeskonzession/seilbahnen-bundeskonzession_2056_de.gpkg", "seilbahnen-bundeskonzession_de.gpkg")],
    "skilifts": [(f"{GEO}/ch.swisstopo.bahnen-winter/bahnen-winter/bahnen-winter_2056.gpkg", "bahnen-winter.gpkg")],
    "unesco_culture": [(f"{GEO}/ch.bak.schutzgebiete-unesco_weltkulturerbe/schutzgebiete-unesco_weltkulturerbe/schutzgebiete-unesco_weltkulturerbe_2056.gpkg", "unesco-weltkulturerbe.gpkg")],
    "unesco_nature": [(f"{GEO}/ch.bafu.unesco-weltnaturerbe/unesco-weltnaturerbe/unesco-weltnaturerbe_2056.shp.zip", "unesco-weltnaturerbe.shp.zip")],
    "national_park": [(f"{GEO}/ch.bafu.schutzgebiete-schweizerischer_nationalpark/schutzgebiete-schweizerischer_nationalpark/schutzgebiete-schweizerischer_nationalpark_2056.shp.zip", "nationalpark.shp.zip")],
    "bln": [(f"{GEO}/ch.bafu.bundesinventare-bln/bundesinventare-bln/bundesinventare-bln_2056.shp.zip", "bln.shp.zip")],
    "ibex": [(f"{GEO}/ch.bafu.fauna-steinbockkolonien/fauna-steinbockkolonien/fauna-steinbockkolonien_2056.shp.zip", "steinbockkolonien.shp.zip")],
    "kgs": [(f"{GEO}/ch.babs.kulturgueter/kulturgueter/kulturgueter_2056.xtf.zip", "kulturgueter.xtf.zip")],
    "agri": [(f"{GEO}/ch.blw.klimaeignung-kulturland/klimaeignung-kulturland/klimaeignung-kulturland_2056.gdb.zip", "klimaeignung-kulturland.gdb.zip")],
    "timberline": [(f"{GEO}/ch.bafu.wald-obere_waldgrenze/wald-obere_waldgrenze/wald-obere_waldgrenze_2056.tif", "wald-obere_waldgrenze.tif")],
    "foehn": [(f"{GEO}/ch.bafu.wald-foehnhaeufigkeit_jahr/wald-foehnhaeufigkeit_jahr/wald-foehnhaeufigkeit_jahr_2056.tif", "wald-foehnhaeufigkeit_jahr.tif")],
    "dem": [],  # full-resolution read of the COG, handled in fetch_dem_exact()
    "capitals": [],  # Wikidata SPARQL, handled in fetch_capitals()
}


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url: str, dest: Path, headers: dict | None = None, retries: int = 3) -> None:
    if dest.exists() and dest.stat().st_size > 0:
        print(f"  cached {dest.name}")
        return
    tmp = dest.with_suffix(dest.suffix + ".part")
    for attempt in range(retries):
        try:
            with requests.get(url, stream=True, timeout=120, headers=headers or {}) as r:
                r.raise_for_status()
                with tmp.open("wb") as f:
                    for chunk in r.iter_content(1 << 20):
                        f.write(chunk)
            tmp.rename(dest)
            return
        except Exception as e:  # noqa: BLE001
            print(f"  attempt {attempt + 1} failed: {e}")
            time.sleep(3 * (attempt + 1))
    raise RuntimeError(f"download failed: {url}")


def fetch_statent() -> list[tuple[str, str]]:
    url = "https://www.pxweb.bfs.admin.ch/api/v1/de/px-x-0602010000_102/px-x-0602010000_102.px"
    dest = RAW / "statent_gemeinde.json"
    if not dest.exists():
        meta = requests.get(url, timeout=60).json()
        years = [v for v in meta["variables"] if v["code"] == "Jahr"][0]["values"]
        latest = max(years)
        q = {
            "query": [
                {"code": "Jahr", "selection": {"filter": "item", "values": [latest]}},
                {"code": "Gemeinde", "selection": {"filter": "all", "values": ["*"]}},
                {"code": "Wirtschaftssektor", "selection": {"filter": "all", "values": ["*"]}},
                {"code": "Beobachtungseinheit", "selection": {"filter": "item", "values": ["1", "2", "5"]}},
            ],
            "response": {"format": "json-stat2"},
        }
        r = requests.post(url, json=q, timeout=300)
        r.raise_for_status()
        dest.write_bytes(r.content)
    return [(url + " (POST, latest year, all Gemeinden)", dest.name)]


def fetch_gtfs() -> list[tuple[str, str]]:
    page = "https://data.opentransportdata.swiss/en/dataset/timetable-2026-gtfs2020"
    html = requests.get(page, headers={"User-Agent": UA}, timeout=60).text
    urls = set(re.findall(r'https://[^"\']+/download/gtfs_fp2026_(\d{8})\.zip', html))
    links = re.findall(r'https://[^"\']+/download/gtfs_fp2026_\d{8}\.zip', html)
    newest = max(urls)
    url = [u for u in links if newest in u][0]
    dest = RAW / f"gtfs_fp2026_{newest}.zip"
    download(url, dest, headers={"User-Agent": UA})
    return [(url, dest.name)]


DEM_URL = f"{GEO}/ch.swisstopo.swissaltiregio/swissaltiregio/swissaltiregio_2056_5728.tif"
# Both relief grids come from one read of the 10 m source at FULL resolution, block-averaged here. Never let GDAL
# resample through the COG's overviews: up to the 2026-11 fix the 50 m and 100 m grids were read that way and came out
# shifted by half an overview pixel (50 m grid: 20 m east and 20 m south; 100 m grid: about 35-40 m), see SOURCES.md.
# The grids carry dem.TAG; every reader opens them with dem.open_dem(), which refuses an untagged (stale, shifted) grid.
DEM_E0, DEM_E1, DEM_N0, DEM_N1 = 2455000, 2870000, 1040000, 1330000  # pass 2 extent: Switzerland + ~25 km margin
DEM_STRIPE = 100  # 50 m rows per stripe (= 500 source rows)
DEM_ENV = dict(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_HTTP_MULTIRANGE="YES", GDAL_HTTP_MERGE_CONSECUTIVE_RANGES="YES",
               GDAL_HTTP_MAX_RETRY="5", GDAL_HTTP_RETRY_DELAY="2")


def _reduce_stripe(a: "np.ndarray", rows50: int, n50c: int, n100c: int) -> tuple["np.ndarray", "np.ndarray"]:
    """One stripe of source rows (5 rows50 + 3 rows of 10 m pixels, from the half pixel of its first 50 m row) ->
    rows50 rows of the 50 m grid and rows50 / 2 rows of the 100 m grid."""
    import numpy as np

    assert a.shape == (5 * rows50 + 3, 5 * (n50c - 1) + 6), a.shape
    valid = np.isfinite(a) & (a > -1000) & (a < 1e30)
    v = np.where(valid, a, 0).astype(np.float32)
    m = valid.astype(np.float32)
    # 50 m: the cell centred on (E, N), both multiples of 50 m, spans E-25..E+25: in 10 m pixels (edges on multiples of
    # 10 m) that is 4 whole pixels and half of the pixel on either side -> weights 0.5 1 1 1 1 0.5, symmetric (no shift)
    w = np.array([0.5, 1, 1, 1, 1, 0.5])
    ci = 5 * np.arange(n50c)
    num = sum(w[t] * v[:, ci + t].astype(np.float64) for t in range(6))
    den = sum(w[t] * m[:, ci + t].astype(np.float64) for t in range(6))
    ri = 5 * np.arange(rows50)
    num = sum(w[t] * num[ri + t] for t in range(6))
    den = sum(w[t] * den[ri + t] for t in range(6))
    g50 = np.where(den > 0, num / np.maximum(den, 1e-9), np.nan).astype(np.float32)
    # 100 m: pixel [E, E+100] x [N-100, N] (edges on multiples of 100 m) = mean of its 10 x 10 source pixels; the source
    # window starts 3 pixels before E0 and N1 (the 50 m cells' half pixel)
    rows100 = rows50 // 2
    vb = v[3:3 + 10 * rows100, 3:3 + 10 * n100c].reshape(rows100, 10, n100c, 10).sum(axis=(1, 3), dtype=np.float64)
    mb = m[3:3 + 10 * rows100, 3:3 + 10 * n100c].reshape(rows100, 10, n100c, 10).sum(axis=(1, 3), dtype=np.float64)
    g100 = np.where(mb > 0, vb / np.maximum(mb, 1e-9), np.nan).astype(np.float32)
    return g50, g100


def dem_layout(t, e0: int, e1: int, n0: int, n1: int) -> dict:
    """Grid sizes and source rows/columns for the extent [e0, e1] x [n0, n1] (km multiples of 100 m)."""
    assert t.a == 10 and t.e == -10 and (t.c % 10, t.f % 10) == (0, 0), t
    assert e0 % 100 == 0 and e1 % 100 == 0 and n0 % 100 == 0 and n1 % 100 == 0
    n50c, n50r = (e1 - e0) // 50 + 1, (n1 - n0) // 50 + 1
    L = dict(n50c=n50c, n50r=n50r, n100c=(e1 - e0) // 100, n100r=(n1 - n0) // 100,
             c0=round((e0 - 30 - t.c) / 10),  # first source column: [e0-30, e0-20], the half pixel of cell 0
             r0=round((t.f - (n1 + 30)) / 10), width=5 * (n50c - 1) + 6)
    L["spans"] = []  # per stripe: first source row, number of source rows, number of 50 m rows
    for s in range(-(-n50r // DEM_STRIPE)):
        rows50 = min(DEM_STRIPE, n50r - s * DEM_STRIPE)
        L["spans"].append((L["r0"] + 5 * s * DEM_STRIPE, 5 * rows50 + 3, rows50))
    return L


def read_dem_grids(url: str, e0: int, e1: int, n0: int, n1: int, threads: int = 4, progress=None):
    """The 50 m and 100 m grids of [e0, e1] x [n0, n1] from the full-resolution COG at `url`.

    The source is read in bands that follow the COG's own tile rows (256 source rows), each band once, by `threads`
    workers that keep one open dataset each, at most 2 x threads bands ahead. The stripes (whose source rows overlap
    by 3 rows and straddle tile rows) are cut from that in-memory band stream, so every COG tile is fetched exactly
    once. Up to 2026-11-28 every stripe opened the file anew and fetched the tile row it shares with its neighbour
    again: 7.3 GB for 4.8 GB of tiles over the full extent (pipeline/check_fetch.py measures both)."""
    import threading
    from collections import deque
    from concurrent.futures import ThreadPoolExecutor

    import numpy as np
    import rasterio
    from rasterio.windows import Window

    with rasterio.Env(**DEM_ENV), rasterio.open("/vsicurl/" + url) as src:
        t, nodata, prof, bh = src.transform, src.nodata, src.profile.copy(), src.block_shapes[0][0]
        sw, sh = src.width, src.height
    L = dem_layout(t, e0, e1, n0, n1)
    spans, W = L["spans"], L["width"]
    K0, K1 = spans[0][0], max(k + nr for k, nr, _ in spans)
    assert L["c0"] >= 0 and L["c0"] + W <= sw and K0 >= 0 and K1 <= sh
    bands = [(max(K0, b * bh), min(K1, (b + 1) * bh)) for b in range(K0 // bh, (K1 - 1) // bh + 1)]
    tl, opened, lock = threading.local(), [], threading.Lock()

    def fetch(band):
        r0, r1 = band
        with rasterio.Env(**DEM_ENV):
            ds = getattr(tl, "ds", None)
            if ds is None:
                ds = tl.ds = rasterio.open("/vsicurl/" + url)
                with lock:
                    opened.append(ds)
            # full resolution: no out_shape, integer window inside the file -> GDAL copies source pixels, no resampling
            a = ds.read(1, window=Window(L["c0"], r0, W, r1 - r0))
        assert a.shape == (r1 - r0, W), a.shape
        return r0, a

    g50 = np.full((L["n50r"], L["n50c"]), np.nan, np.float32)
    g100 = np.full((L["n100r"], L["n100c"]), np.nan, np.float32)
    buf, buf_k0 = np.empty((0, W), np.float32), K0
    try:
        with ThreadPoolExecutor(threads) as ex:
            pending, todo = deque(), iter(bands)

            def top_up():
                while len(pending) < 2 * threads:
                    b = next(todo, None)
                    if b is None:
                        return
                    pending.append(ex.submit(fetch, b))

            top_up()
            for s, (k0, nrows, rows50) in enumerate(spans):
                while buf_k0 + buf.shape[0] < k0 + nrows:
                    r0, a = pending.popleft().result()
                    top_up()
                    assert r0 == buf_k0 + buf.shape[0], (r0, buf_k0, buf.shape)
                    buf = np.concatenate([buf, a])
                a50, a100 = _reduce_stripe(buf[k0 - buf_k0:k0 - buf_k0 + nrows], rows50, L["n50c"], L["n100c"])
                g50[s * DEM_STRIPE:s * DEM_STRIPE + rows50] = a50
                r100 = s * DEM_STRIPE // 2
                n = min(a100.shape[0], g100.shape[0] - r100)
                g100[r100:r100 + n] = a100[:n]
                nxt = spans[s + 1][0] if s + 1 < len(spans) else K1  # rows before the next stripe are done with
                buf, buf_k0 = buf[nxt - buf_k0:], nxt
                if progress:
                    progress(s, len(spans))
    finally:
        for ds in opened:
            ds.close()
    return g50, g100, (nodata, prof)


def fetch_dem_exact() -> list[tuple[str, str]]:
    """swissALTIRegio at 50 m (pass 2 relief: pixel centres on multiples of 50 m, i.e. on the vertices of the terrain
    tile pyramid, pipeline/build_terrain.py) and at 100 m (hex statistics: pixels on the 100 m hectare grid), both from
    one full-resolution read of the national 10 m COG over E 2455-2870 km, N 1040-1330 km: 18,745 COG tiles, 4.8 GB,
    each fetched once (read_dem_grids; ~4 minutes at 20 MB/s)."""
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    d50, d100 = RAW / "swissaltiregio_50m.tif", RAW / "swissaltiregio_100m.tif"
    out = [(DEM_URL + " (full 10 m resolution, exact 50 m box average centred on multiples of 50 m, E 2455-2870 km N 1040-1330 km)", d50.name),
           (DEM_URL + " (full 10 m resolution, exact 100 m block average on the hectare grid, E 2455-2870 km N 1040-1330 km)", d100.name)]
    from dem import TAG, tagged

    if tagged(d50) and tagged(d100):
        return out
    g50, g100, (nodata, prof) = read_dem_grids(DEM_URL, DEM_E0, DEM_E1, DEM_N0, DEM_N1,
                                               progress=lambda s, n: print(f"  DEM stripe {s + 1}/{n}", flush=True))
    for g, dest, tr in ((g50, d50, from_origin(DEM_E0 - 25, DEM_N1 + 25, 50, 50)), (g100, d100, from_origin(DEM_E0, DEM_N1, 100, 100))):
        p = prof.copy()
        p.update(width=g.shape[1], height=g.shape[0], transform=tr, dtype="float32", nodata=nodata,
                 compress="deflate", predictor=3, tiled=True, blockxsize=256, blockysize=256)
        p.pop("photometric", None)
        tmp = dest.with_suffix(".tmp.tif")
        with rasterio.open(tmp, "w", **p) as dst:
            dst.write(np.where(np.isfinite(g), g, nodata).astype(np.float32), 1)
            dst.update_tags(**{TAG[0]: TAG[1]})
        tmp.replace(dest)
    return out


def fetch_dem() -> list[tuple[str, str]]:
    """Both relief grids (one read, see fetch_dem_exact); recorded together under the manifest key "dem"."""
    return fetch_dem_exact()


# Pass 2: swissBUILDINGS3D 3.0 (CityGML tiles) for the largest cities only. Radius per city in km.
BUILDING_CITIES = 10
BUILDING_RADIUS_KM = {0: 3.2, 1: 2.8, 2: 2.6, 3: 2.4, 4: 2.4}  # by population rank, default 2.0


def building_cities() -> list[dict]:
    """The largest cities of public/data/world.json with an LV95 centre (centre of their main hex)."""
    root = RAW.parent.parent
    world = json.loads((root / "public" / "data" / "world.json").read_text())
    hexes = json.loads((root / "public" / "data" / "hexes.json").read_text())
    d = hexes["hexSize"]
    R = d / 3 ** 0.5
    out = []
    for k, c in enumerate(sorted(world["cities"], key=lambda c: -c["pop"])[:BUILDING_CITIES]):
        q, r = hexes["cols"]["q"][c["hex"]], hexes["cols"]["r"][c["hex"]]
        out.append({"bfs": c["bfs"], "name": c["name"], "pop": c["pop"],
                    "e": hexes["origin"][0] + d * (q + r / 2), "n": hexes["origin"][1] + 1.5 * R * r,
                    "radius_km": BUILDING_RADIUS_KM.get(k, 2.0)})
    return out


def fetch_buildings() -> list[tuple[str, str]]:
    """swissBUILDINGS3D 3.0 tiles covering each city circle (newest release of every tile; CityGML, else FileGDB)."""
    from pyproj import Transformer

    to_wgs = Transformer.from_crs("EPSG:2056", "EPSG:4326", always_xy=True)
    col = f"{GEO}/api/stac/v0.9/collections/ch.swisstopo.swissbuildings3d_3_0/items"
    files: list[tuple[str, str]] = []
    (RAW / "bld").mkdir(exist_ok=True)
    tiles: dict[str, tuple[str, str]] = {}  # tile code -> (year, href)
    for c in building_cities():
        r = c["radius_km"] * 1000 + 1000  # 1 km margin: LV95 boxes are slightly rotated in lon/lat
        lon0, lat0 = to_wgs.transform(c["e"] - r, c["n"] - r)
        lon1, lat1 = to_wgs.transform(c["e"] + r, c["n"] + r)
        items = requests.get(col, params={"bbox": f"{lon0},{lat0},{lon1},{lat1}", "limit": 100}, timeout=60).json()["features"]
        for it in items:
            m = re.fullmatch(r"swissbuildings3d_3_0_(\d{4})_(\d{4}-\d{2})", it["id"])
            if not m:
                continue  # the whole-country releases
            hrefs = [a["href"] for a in it["assets"].values()]
            # CityGML where available; older releases (e.g. Geneva, Lausanne) only have FileGDB
            href = next((h for h in hrefs if h.endswith(".citygml.zip")), None) or next((h for h in hrefs if h.endswith(".gdb.zip")), None)
            if href and (m.group(2) not in tiles or tiles[m.group(2)][0] < m.group(1)):
                tiles[m.group(2)] = (m.group(1), href)
        print(f"  {c['name']}: {len(items)} items")
    for code, (year, href) in sorted(tiles.items()):
        name = f"bld/{href.rsplit('/', 1)[1]}"
        download(href, RAW / name)
        files.append((href, name))
    return files


# Step 2 (time slider): real historic sources only. See SOURCES.md "Time slider".
SGI = {"1850": "inventory_sgi1850_r1992", "1931": "inventory_sgi1931_r2022", "1973": "inventory_sgi1973_r1976",
       "2016": "inventory_sgi2016_r2020", "2023": "inventory_sgi2023_r2026"}
# only feeds in the "GTFS 2020" format (same route types and stop ids as the 2026 feed); older archived feeds file many
# regional railways as trams/buses (route type 0) and the 2019 snapshots lack most of the Zurich S-Bahn
GTFS_HIST = {"2020": ("timetable-2020-gtfs2020", "-09-"), "2022": ("timetable-2022-gtfs2020", "-03-")}


def fetch_history() -> list[tuple[str, str]]:
    """Glacier inventories (GLAMOS, CC BY 4.0), STATPOP / census hectare population, the 1850-2000 census per Gemeinde
    (PxWeb), the Gemeinde correspondence 2000 -> 2026, and archived GTFS timetables (opentransportdata.swiss)."""
    files: list[tuple[str, str]] = []
    (RAW / "hist").mkdir(exist_ok=True)
    for year, name in SGI.items():
        url = f"https://doi.glamos.ch/data/inventory/{name}.zip"
        download(url, RAW / "hist" / f"{name}.zip")
        files.append((url, f"hist/{name}.zip"))
    base = f"{GEO}/ch.bfs.statistik-bevoelkerung_haushalte"
    for y in ("2010", "2015", "2020"):
        url = f"{base}/statistik-bevoelkerung_haushalte_{y}/statistik-bevoelkerung_haushalte_{y}_ha_2056.parquet"
        download(url, RAW / "hist" / f"statpop_{y}_ha.parquet")
        files.append((url, f"hist/statpop_{y}_ha.parquet"))
    # (c) step 2 cards: residents per Gemeinde 2020 (#34) and the Gemeinde correspondence 31 Dec 2020 -> 2026 (#35)
    url = f"{base}/statistik-bevoelkerung_haushalte_2020/statistik-bevoelkerung_haushalte_2020_gmde_2056.parquet"
    download(url, RAW / "hist" / "statpop_2020_gmde.parquet")
    files.append((url, "hist/statpop_2020_gmde.parquet"))
    c20 = "https://www.agvchapp.bfs.admin.ch/api/communes/correspondances?startPeriod=31-12-2020&endPeriod=01-01-2026&includeTerritoryExchange=false&format=csv"
    download(c20, RAW / "hist" / "correspondances_2020_2026.csv")
    files.append((c20, "hist/correspondances_2020_2026.csv"))
    for y in ("1990", "2000"):
        url = f"{base}/statistik-bevoelkerung_haushalte_{y}/statistik-bevoelkerung_haushalte_{y}_ha_21781.csv"
        download(url, RAW / "hist" / f"census_{y}_ha.csv")
        files.append((url, f"hist/census_{y}_ha.csv"))
    px = "https://www.pxweb.bfs.admin.ch/api/v1/de/px-x-4004000000_101/px-x-4004000000_101.px"
    dest = RAW / "hist" / "census_1850_2000_gemeinden.json"
    if not dest.exists():
        r = requests.post(px, json={"query": [], "response": {"format": "json-stat2"}}, timeout=180)
        r.raise_for_status()
        dest.write_bytes(r.content)
    files.append((px + " (POST json-stat2, all regions and years)", "hist/census_1850_2000_gemeinden.json"))
    corr = "https://www.agvchapp.bfs.admin.ch/api/communes/correspondances?startPeriod=05-12-2000&endPeriod=01-01-2026&format=csv"
    download(corr, RAW / "hist" / "correspondances_2000_2026_noexchange.csv")
    files.append((corr, "hist/correspondances_2000_2026_noexchange.csv"))
    # Gemeinde mutations 1848-2000: which Gemeinde a later split-off still belonged to in a census year
    mut = "https://www.agvchapp.bfs.admin.ch/api/communes/mutations?startPeriod=12-09-1848&endPeriod=05-12-2000&format=csv"
    download(mut, RAW / "hist" / "mutations_1848_2000.csv")
    files.append((mut, "hist/mutations_1848_2000.csv"))
    snap = "https://www.agvchapp.bfs.admin.ch/api/communes/snapshot?date=05-12-2000&format=csv"
    download(snap, RAW / "hist" / "snapshot_2000.csv")
    files.append((snap, "hist/snapshot_2000.csv"))
    # GTFS: from the archive listing, the first snapshot of each timetable year dated March (mid-year, well inside the feed)
    listing = requests.get("https://archive.opentransportdata.swiss/timetable_gtfs.php", headers={"User-Agent": UA}, timeout=120).text
    for year, (slug, month) in GTFS_HIST.items():
        names = sorted(set(re.findall(rf"{slug}/(GTFS_FP{year}_{year}-\d\d-\d\d(?:_\d\d-\d\d)?\.zip)", listing)))
        pick = next((n for n in names if f"_{year}{month}" in n), names[0])
        url = f"https://archive.opentransportdata.swiss/timetable_gtfs/{slug}/{pick}"
        download(url, RAW / "hist" / pick, headers={"User-Agent": UA})
        files.append((url, f"hist/{pick}"))
    return files


def fetch_snow() -> list[tuple[str, str]]:
    """Step 3: SLF snow-depth climatology 1991-2020 (EnviDat 10.16904/envidat.759, CC BY 4.0). Only the one netCDF we
    need is cut out of the 3.8 GB data.zip with an HTTP Range request (its local zip entry) and inflated here."""
    import struct
    import zlib

    url = "https://zhw-b.s3.cloud.switch.ch/envicloud/doi/envidat.759/data.zip"
    dest = RAW / "hist" / "hs_reference_1991_2020.nc"
    (RAW / "hist").mkdir(exist_ok=True)
    if not dest.exists():
        # find the entry in the zip's central directory (end of file)
        size = int(requests.head(url, timeout=60).headers["content-length"])
        tail = requests.get(url, headers={"Range": f"bytes={size - 65536}-{size - 1}"}, timeout=120).content
        k = tail.rfind(b"PK\x05\x06")
        cd_size, cd_off = struct.unpack("<II", tail[k + 12:k + 20])
        cd = requests.get(url, headers={"Range": f"bytes={cd_off}-{cd_off + cd_size - 1}"}, timeout=120).content
        pos, entry = 0, None
        while pos < len(cd):
            (sig, _v, _vn, _fl, meth, _t, _d, _crc, csize, usize, nlen, xlen, clen, _dn, _ia, _ea, loff) = struct.unpack("<IHHHHHHIIIHHHHHII", cd[pos:pos + 46])
            name = cd[pos + 46:pos + 46 + nlen].decode()
            extra = cd[pos + 46 + nlen:pos + 46 + nlen + xlen]
            if csize == 0xFFFFFFFF or usize == 0xFFFFFFFF or loff == 0xFFFFFFFF:  # zip64 sizes / offset in the extra field
                vals = []
                j = 0
                while j < len(extra):
                    hid, hsz = struct.unpack("<HH", extra[j:j + 4])
                    if hid == 1:
                        vals = list(struct.unpack("<" + "Q" * (hsz // 8), extra[j + 4:j + 4 + hsz]))
                    j += 4 + hsz
                if usize == 0xFFFFFFFF: usize = vals.pop(0)
                if csize == 0xFFFFFFFF: csize = vals.pop(0)
                if loff == 0xFFFFFFFF: loff = vals.pop(0)
            if name.endswith("data_reference/hs_reference_1991_2020.nc"):
                entry = (meth, csize, usize, loff)
                break
            pos += 46 + nlen + xlen + clen
        assert entry, "hs_reference_1991_2020.nc not found in data.zip"
        meth, csize, usize, loff = entry
        hdr = requests.get(url, headers={"Range": f"bytes={loff}-{loff + 29}"}, timeout=60).content
        nlen, xlen = struct.unpack("<HH", hdr[26:30])
        start = loff + 30 + nlen + xlen
        body = requests.get(url, headers={"Range": f"bytes={start}-{start + csize - 1}"}, timeout=600).content
        assert len(body) == csize
        data = zlib.decompressobj(-15).decompress(body) if meth == 8 else body
        assert len(data) == usize, (len(data), usize)
        dest.write_bytes(data)
    return [(url + " (Range read of data_reference/hs_reference_1991_2020.nc only)", "hist/hs_reference_1991_2020.nc")]


WIKIDATA_Q = """SELECT ?canton ?cantonLabel ?code ?cap ?capLabel ?bfs WHERE {
  ?canton wdt:P31 wd:Q23058; wdt:P300 ?code; wdt:P36 ?cap.
  OPTIONAL { ?cap wdt:P771 ?bfs. }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "de". } }"""


def fetch_capitals() -> list[tuple[str, str]]:
    """Cantonal capitals (P36) with BFS Gemeinde number (P771) from Wikidata (CC0)."""
    url = "https://query.wikidata.org/sparql"
    dest = RAW / "wikidata_canton_capitals.csv"
    if not dest.exists():
        r = requests.get(url, params={"query": WIKIDATA_Q}, timeout=120,
                         headers={"Accept": "text/csv", "User-Agent": "swiss-civ-map-pipeline/0.1 (open-data hobby project)"})
        r.raise_for_status()
        dest.write_bytes(r.content)
    return [(url + " (SPARQL: canton P36 capital, P771 BFS number)", dest.name)]


SPECIAL = {"statent": fetch_statent, "gtfs": fetch_gtfs, "dem": fetch_dem, "buildings": fetch_buildings, "history": fetch_history, "snow": fetch_snow, "capitals": fetch_capitals}
# "dem50" was the pass 2 key of the 50 m grid; one read now writes both grids, recorded under "dem"
ALIASES = {"dem50": "dem"}


def main(keys: list[str]) -> None:
    RAW.mkdir(parents=True, exist_ok=True)
    manifest = json.loads(MANIFEST.read_text()) if MANIFEST.exists() else {}
    for key in dict.fromkeys(ALIASES.get(k, k) for k in (keys or list(SOURCES))):
        print(f"[{key}]")
        for old, new in ALIASES.items():
            if new == key:
                manifest.pop(old, None)
        try:
            files = SPECIAL[key]() if key in SPECIAL else SOURCES[key]
            entries = []
            for url, name in files:
                dest = RAW / name
                if key not in SPECIAL:
                    download(url, dest)
                entries.append({"url": url, "file": name, "bytes": dest.stat().st_size,
                                "sha256": sha256(dest),
                                "fetched": dt.datetime.fromtimestamp(dest.stat().st_mtime, dt.UTC).isoformat(timespec="seconds")})
                print(f"  ok {name} {dest.stat().st_size / 1e6:.1f} MB")
            manifest[key] = {"status": "ok", "files": entries}
        except Exception as e:  # noqa: BLE001
            print(f"  FAILED {key}: {e}")
            manifest[key] = {"status": "failed", "error": str(e)[:300]}
        MANIFEST.write_text(json.dumps(manifest, indent=1, sort_keys=True))


if __name__ == "__main__":
    main(sys.argv[1:])
