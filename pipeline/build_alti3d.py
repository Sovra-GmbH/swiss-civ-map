"""Step 5: manifest of swissALTI3D 2 m tiles for the high Alps (the viewer streams them from swisstopo when zoomed in).

Usage: uv run python pipeline/build_alti3d.py   -> public/terrain/alti3d.json

Region ("high Alps"): every 1 km tile inside Switzerland whose 50 m swissALTIRegio maximum is >= 2000 m. For each such
tile the newest swissALTI3D release is looked up in the swisstopo STAC API (collection ch.swisstopo.swissalti3d, items
swissalti3d_<year>_<E km>-<N km>). Nothing is downloaded here; the browser fetches the 2 m Cloud Optimized GeoTIFFs from
data.geo.admin.ch (CORS and HTTP Range are allowed) only when the camera is close, so no raster goes into git or public/.
Licence: swisstopo OGD (free geodata), source "© swisstopo".
"""
from __future__ import annotations

import json
import re
import time
from pathlib import Path

import geopandas as gpd
import numpy as np
import rasterio
from dem import open_dem  # the aligned relief grids (refuses a stale read)
import requests
import shapely
from pyproj import Transformer

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
BND = RAW / "x" / "swissboundaries3d_2026-01.gpkg" / "swissBOUNDARIES3D_1_5_LV95_LN02.gpkg"
OUT = ROOT / "public" / "terrain" / "alti3d.json"
STAC = "https://data.geo.admin.ch/api/stac/v1/search"
MIN_ELEV = 2000
MIN_RELIEF = 600  # m of relief within one 1 km tile
WIN = 20  # km, STAC query windows


def main() -> None:
    t0 = time.time()
    with open_dem(RAW / "swissaltiregio_50m.tif") as s:
        a = s.read(1)
        assert s.transform.c == 2454975 and s.transform.f == 1330025
    # the 50 m samples lie ON multiples of 50 m: the 1 km tile (r, c) holds 21 x 21 of them, its borders included
    nr, nc = (a.shape[0] - 1) // 20, (a.shape[1] - 1) // 20
    sub = a[: nr * 20 + 1, : nc * 20 + 1].astype(np.float64)
    sub[(sub < -100) | (sub > 9000)] = np.nan
    win = np.lib.stride_tricks.sliding_window_view(sub, (21, 21))[::20, ::20]  # (nr, nc, 21, 21), a view
    blk = np.nanmax(win, axis=(2, 3))
    rel = blk - np.nanmin(win, axis=(2, 3))
    # high Alps: the tile reaches MIN_ELEV, or holds at least MIN_RELIEF of relief within its 1 km (steep valleys such as
    # Lauterbrunnen or the Grindelwald walls, below 2000 m but where 2 m detail matters most)
    rr, cc = np.nonzero((blk >= MIN_ELEV) | (rel >= MIN_RELIEF))
    cant = gpd.read_file(BND, layer="tlm_kantonsgebiet")
    ch = shapely.prepared.prep(shapely.union_all(shapely.force_2d(cant.geometry.values))) if hasattr(shapely, "prepared") else None
    chg = shapely.union_all(shapely.force_2d(cant.geometry.values))
    shapely.prepare(chg)
    region = set()
    for r, c in zip(rr, cc):
        e, n = 2455 + c, 1330 - (r + 1)  # km, SW corner
        if chg.intersects(shapely.box(e * 1000, n * 1000, e * 1000 + 1000, n * 1000 + 1000)):
            region.add((e, n))
    print("region tiles", len(region))
    tr = Transformer.from_crs(2056, 4326, always_xy=True)
    wins = sorted({(e // WIN * WIN, n // WIN * WIN) for e, n in region})
    newest: dict[tuple[int, int], int] = {}
    pat = re.compile(r"swissalti3d_(\d{4})_(\d{4})-(\d{4})$")
    nreq = 0
    for we, wn in wins:
        lon0, lat0 = tr.transform(we * 1000 + 50, wn * 1000 + 50)
        lon1, lat1 = tr.transform((we + WIN) * 1000 - 50, (wn + WIN) * 1000 - 50)
        url, params = STAC, {"collections": "ch.swisstopo.swissalti3d", "bbox": f"{lon0},{lat0},{lon1},{lat1}", "limit": 100}
        while url:
            r = requests.get(url, params=params, timeout=120)
            nreq += 1
            r.raise_for_status()
            j = r.json()
            for f in j.get("features", []):
                m = pat.match(f["id"])
                if m:
                    y, e, n = int(m.group(1)), int(m.group(2)), int(m.group(3))
                    if (e, n) in region and y > newest.get((e, n), 0):
                        newest[(e, n)] = y
            nxt = next((l for l in j.get("links", []) if l.get("rel") == "next"), None)
            url, params = (nxt["href"], None) if nxt else (None, None)
        print(f"window {we}-{wn}: {len(newest)} tiles so far, {nreq} requests, {time.time() - t0:.0f}s", flush=True)
    by_year: dict[str, list[int]] = {}
    for (e, n), y in sorted(newest.items()):
        by_year.setdefault(str(y), []).append(e * 10000 + n)
    OUT.write_text(json.dumps({
        "source": "swisstopo swissALTI3D (2 m), STAC ch.swisstopo.swissalti3d, newest release per tile; region: 1 km tiles in Switzerland with swissALTIRegio max >= 2000 m or >= 600 m of relief within the tile",
        "url": "https://data.geo.admin.ch/ch.swisstopo.swissalti3d/swissalti3d_{y}_{e}-{n}/swissalti3d_{y}_{e}-{n}_2_2056_5728.tif",
        "tileKm": 1, "minElev": MIN_ELEV, "minRelief": MIN_RELIEF, "regionTiles": len(region), "found": len(newest), "years": by_year,
    }, separators=(",", ":")))
    missing = len(region) - len(newest)
    print("tiles with a release", len(newest), "of", len(region), "missing", missing, "requests", nreq, OUT.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
