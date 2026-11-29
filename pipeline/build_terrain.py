"""Pass 2 terrain: relief tile pyramid, land-cover raster, border-distance raster, hex centre heights.

Usage: uv run python pipeline/build_terrain.py

Inputs (data/raw, see SOURCES.md):
  swissaltiregio_50m.tif   swisstopo swissALTIRegio read at 50 m (pipeline/fetch.py dem50)
  swisstlmregio_2026       swissTLMRegio land cover (forest, rock, glacier, lakes, ...) incl. the border zone
  arealstatistik-zeitreihe BFS Arealstatistik, 17 classes per hectare (inside Switzerland)
  swissboundaries3d        canton polygons (Swiss outline)

Outputs (public/terrain/):
  index.json               tile scheme + list of tiles with geometric error and height range
  {L}/{tx}_{ty}.bin        gzip(uint16 heights, 0.25 m steps, row-delta coded), 131 x 131 samples
                           (128 cells + 1 apron sample on each side for normals)
  landcover.bin            gzip(uint8 class per 100 m cell)
  border.bin               gzip(uint8 distance outside Switzerland in 0.1 km, 500 m cells)
  hexelev.json             DEM height (m) at every hex centre, same order as hexes.json

Level L has a sample spacing of 50 * 2^L m (L = 0..4: 50, 100, 200, 400, 800 m). Coarser levels are
box-filtered from the 50 m grid; nothing is interpolated beyond the source data.
"""
from __future__ import annotations

import gzip
import json
import math
import time
import warnings
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import rasterio
import shapely
from rasterio.features import rasterize
from rasterio.transform import from_origin
from dem import open_dem  # the aligned relief grids (refuses a stale read)
from scipy import ndimage

warnings.filterwarnings("ignore", message=".*Measured.*")
ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
X = RAW / "x"
OUT = ROOT / "public" / "terrain"
TLM = X / "swisstlmregio_2026.gpkg" / "swissTLMRegio_Product_LV95.gpkg"
BND = X / "swissboundaries3d_2026-01.gpkg" / "swissBOUNDARIES3D_1_5_LV95_LN02.gpkg"

E0, N0 = 2455000, 1330000  # top-left of the tile pyramid = centre of DEM pixel (0, 0)
S0 = 50  # finest spacing (m)
CELLS = 128  # cells per tile edge
LEVELS = 5  # 50, 100, 200, 400, 800 m
QUANT = 0.5  # height step (m) in the tile files
MARGIN_KM = 20  # coarse tiles reach this far beyond the Swiss border (faded out in the viewer)
FINE_MARGIN_KM = 4  # 50 m tiles only near Switzerland
NAMES = X / "swissnames3d_2026.csv" / "swissNAMES3D_PKT.csv"
PEAK_KINDS = ("Hauptgipfel", "Gipfel", "Alpiner Gipfel")
PEAK_R = 2  # vertices (100 m): a summit's own vertex is the highest 50 m sample this close to its name point
PEAK_CAP = 80.0  # m: a larger gap between the published height and the 50 m grid is not a smoothed summit

# land cover / border rasters (texture extent, <= 4096 px wide)
LC_E0, LC_E1, LC_N0, LC_N1, LC_CELL = 2462000, 2858000, 1052000, 1318000, 100
LC_COARSE = 4  # the first view's land cover: 4 x 4 cells (400 m), landcover-c4.bin / lakesd-c4.bin
BD_CELL = 500

# land-cover codes in landcover.bin: 1..17 = Arealstatistik NOAS04 17 classes (inside Switzerland),
# 20.. = swissTLMRegio land cover (outside Switzerland, where Arealstatistik has no data)
TLM_LC = {"Siedl": 20, "Stadtzentr": 21, "Wald": 22, "Fels": 23, "Geroell": 23, "See": 24, "Stausee": 24,
          "Gletscher": 25, "Sumpf": 26, "Obstanlage": 27, "Reben": 27}
OUTSIDE_OTHER = 30  # outside Switzerland, no swissTLMRegio land-cover polygon (open land, unclassified)


def log(*a):
    print(f"[{time.time() - T0:6.1f}s]", *a, flush=True)


def gz(arr: np.ndarray) -> bytes:
    return gzip.compress(np.ascontiguousarray(arr).tobytes(), 9, mtime=0)


def encode_tile(h: np.ndarray) -> bytes:
    """uint16 heights in QUANT steps, each row delta-coded (uint16 wrap-around, so decoding is exact)."""
    v = np.clip(np.round(h / QUANT), 0, 65535).astype(np.uint16)
    d = v.copy()
    d[:, 1:] = v[:, 1:] - v[:, :-1]  # uint16 arithmetic wraps
    d[1:, 0] = v[1:, 0] - v[:-1, 0]
    return gz(d.astype("<u2"))


def upsample_linear(g: np.ndarray, f: int, shape: tuple[int, int]) -> np.ndarray:
    """Bilinear interpolation of a level grid (sample k at fine index k*f) back onto the fine grid."""
    out = np.empty(shape, np.float32)
    rows = np.arange(shape[0]) / f
    cols = np.arange(shape[1]) / f
    r0 = np.clip(np.floor(rows).astype(int), 0, g.shape[0] - 1)
    r1 = np.clip(r0 + 1, 0, g.shape[0] - 1)
    fr = (rows - r0).astype(np.float32)[:, None]
    c0 = np.clip(np.floor(cols).astype(int), 0, g.shape[1] - 1)
    c1 = np.clip(c0 + 1, 0, g.shape[1] - 1)
    fc = (cols - c0).astype(np.float32)[None, :]
    for a in range(0, shape[0], 512):  # chunked to bound memory
        b = min(shape[0], a + 512)
        top = g[r0[a:b]][:, c0] * (1 - fc) + g[r0[a:b]][:, c1] * fc
        bot = g[r1[a:b]][:, c0] * (1 - fc) + g[r1[a:b]][:, c1] * fc
        out[a:b] = top * (1 - fr[a:b]) + bot * fr[a:b]
    return out


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    # ---------------------------------------------------------------- Swiss outline + domain
    cant = gpd.read_file(BND, layer="tlm_kantonsgebiet")
    ch = shapely.union_all(shapely.force_2d(cant.geometry.values))
    domain = ch.buffer(MARGIN_KM * 1000)
    log("outline", ch.bounds)

    # ---------------------------------------------------------------- DEM levels
    with open_dem(RAW / "swissaltiregio_50m.tif") as src:
        assert src.transform.c == E0 - S0 / 2 and src.transform.f == N0 + S0 / 2, src.transform
        dem = src.read(1).astype(np.float32)
    bad = (dem > 1e30) | (dem < -1000) | ~np.isfinite(dem)
    if bad.any():  # outside the DEM footprint: nearest valid value (only far outside Switzerland)
        idx = ndimage.distance_transform_edt(bad, return_distances=False, return_indices=True)
        dem = dem[tuple(idx)]
    log("dem", dem.shape, float(dem.min()), float(dem.max()))
    dem_box = dem  # the coarser levels average this (the summits are put back on top of them below)

    # ---------------------------------------------------------------- summits (polish item 3)
    # The 50 m grid holds the mean of the 50 m square around each vertex, which flattens summits (median 15 m below the
    # published height over the named summits; Matterhorn 4,453 m, true 4,478 m). Each named summit of swissNAMES3D
    # (a summit point with its published height) puts that height back on ONE vertex: the highest 50 m sample within
    # 100 m of its name point, i.e. the summit where the grid has it (the alignment is kept). Only upwards, at most
    # PEAK_CAP; ordinary terrain is untouched. The coarser levels below keep these summits on their nearest vertex.
    import csv
    peaks: dict[tuple[int, int], float] = {}
    with open(NAMES, encoding="utf-8-sig") as f:
        for r in csv.DictReader(f, delimiter=";"):
            if r["OBJEKTART"] not in PEAK_KINDS or not r["Z"]:
                continue
            e, n, z = float(r["E"]), float(r["N"]), float(r["Z"])
            c, rr = int(round((e - E0) / S0)), int(round((N0 - n) / S0))
            if not (PEAK_R <= rr < dem.shape[0] - PEAK_R and PEAK_R <= c < dem.shape[1] - PEAK_R):
                continue
            w = dem[rr - PEAK_R:rr + PEAK_R + 1, c - PEAK_R:c + PEAK_R + 1]
            k = np.unravel_index(int(np.argmax(w)), w.shape)
            v = (rr - PEAK_R + int(k[0]), c - PEAK_R + int(k[1]))
            if 0 < z - dem[v] <= PEAK_CAP:
                peaks[v] = max(peaks.get(v, 0.0), z)
    dem = dem.copy()
    for (rr, c), z in peaks.items():
        dem[rr, c] = z
    log("summits put back on the 50 m grid", len(peaks))

    index = {"e0": E0, "n0": N0, "s0": S0, "cells": CELLS, "levels": LEVELS, "quant": QUANT, "apron": 1,
             "tiles": {}, "bytes": 0}
    fine_domain = ch.buffer(FINE_MARGIN_KM * 1000)
    total = 0
    # Quadtree: top-level tiles near Switzerland; below that, a tile's 4 children are written together
    # (all or none), when the tile itself is near enough. The viewer can then always refine a tile fully.
    parents: list[tuple[int, int]] = []
    for L in range(LEVELS - 1, -1, -1):
        f = 2 ** L
        s = S0 * f
        span = CELLS * s  # tile edge (m)
        if L == LEVELS - 1:
            ntx = math.ceil((dem.shape[1] - 1) / (CELLS * f))
            nty = math.ceil((dem.shape[0] - 1) / (CELLS * f))
            cand = [(tx, ty) for ty in range(nty) for tx in range(ntx)]
            keep = lambda b: b.intersects(domain)  # noqa: E731
        else:
            cand = [(2 * px + i, 2 * py + j) for px, py in parents for j in (0, 1) for i in (0, 1)]
            keep = lambda b: True  # noqa: E731
        g = dem if L == 0 else ndimage.uniform_filter(dem_box, size=f + 1, mode="nearest")[::f, ::f]
        if L > 0:  # each summit on its nearest vertex of this level (the box mean would flatten it again)
            for (rr, c), z in peaks.items():
                gv = (min(round(rr / f), g.shape[0] - 1), min(round(c / f), g.shape[1] - 1))
                g[gv] = max(g[gv], z)
        err = np.zeros_like(dem) if L == 0 else np.abs(upsample_linear(g, f, dem.shape) - dem)
        tiles = []
        nxt: list[tuple[int, int]] = []
        (OUT / str(L)).mkdir(exist_ok=True)
        for tx, ty in cand:
            e_a, n_a = E0 + tx * span, N0 - ty * span
            box = shapely.box(e_a, n_a - span, e_a + span, n_a)
            if not keep(box):
                continue
            ii = np.clip(np.arange(-1, CELLS + 2) + tx * CELLS, 0, g.shape[1] - 1)
            jj = np.clip(np.arange(-1, CELLS + 2) + ty * CELLS, 0, g.shape[0] - 1)
            h = g[np.ix_(jj, ii)]
            fr0, fc0 = min(ty * CELLS * f, dem.shape[0] - 1), min(tx * CELLS * f, dem.shape[1] - 1)
            eb = err[fr0:fr0 + CELLS * f + 1, fc0:fc0 + CELLS * f + 1]
            e_max = float(eb.max()) if eb.size else 0.0
            core = h[1:-1, 1:-1]
            b = encode_tile(h)
            (OUT / str(L) / f"{tx}_{ty}.bin").write_bytes(b)
            total += len(b)
            # children exist iff this tile is near enough (all four, see above)
            has_kids = L > 0 and box.intersects(fine_domain if L == 1 else domain)
            if has_kids:
                nxt.append((tx, ty))
            tiles.append([tx, ty, round(e_max, 1), round(float(core.min()), 1), round(float(core.max()), 1), int(has_kids)])
        parents = nxt
        index["tiles"][str(L)] = tiles
        log(f"level {L}: {s} m, {len(tiles)} tiles")
    index["bytes"] = total
    log("tile bytes", total)

    # ---------------------------------------------------------------- hex centre heights
    hexes = json.loads((ROOT / "public" / "data" / "hexes.json").read_text())
    d = hexes["hexSize"]
    R = d / math.sqrt(3)
    q = np.array(hexes["cols"]["q"], float)
    r = np.array(hexes["cols"]["r"], float)
    he = hexes["origin"][0] + d * (q + r / 2)
    hn = hexes["origin"][1] + 1.5 * R * r
    ce = (he - E0) / S0
    cn = (N0 - hn) / S0
    # pure DEM statistics: the unmodified 50 m grid (not the summit-raised tile heights; review r1, P3-3)
    hz = ndimage.map_coordinates(dem_box, [cn, ce], order=1, mode="nearest")
    (OUT / "hexelev.json").write_text(json.dumps([int(round(v)) for v in hz]))
    log("hex centre heights", len(hz))

    # ---------------------------------------------------------------- land cover (100 m)
    W, H = (LC_E1 - LC_E0) // LC_CELL, (LC_N1 - LC_N0) // LC_CELL
    T = from_origin(LC_E0, LC_N1, LC_CELL, LC_CELL)
    lc_tlm = gpd.read_file(TLM, layer="tlmregio_landcover_landcover")
    lc_tlm = lc_tlm[lc_tlm.objval.isin(TLM_LC)]
    # paint in order so that water and glacier win over the rest
    order = ["Siedl", "Stadtzentr", "Obstanlage", "Reben", "Sumpf", "Wald", "Fels", "Geroell", "Gletscher", "See", "Stausee"]
    shapes = []
    for o in order:
        sub = lc_tlm[lc_tlm.objval == o]
        shapes += [(gg, TLM_LC[o]) for gg in shapely.force_2d(sub.geometry.values)]
    tlm_r = rasterize(shapes, out_shape=(H, W), transform=T, fill=0, dtype="uint8")
    lakes = gpd.read_file(TLM, layer="tlmregio_hydrography_lake")
    lake_r = rasterize([(gg, 1) for gg in shapely.force_2d(lakes.geometry.values)], out_shape=(H, W), transform=T, fill=0, dtype="uint8")
    glac = tlm_r == TLM_LC["Gletscher"]
    log("tlm landcover rasterized")

    asd = pd.read_csv(next((X / "arealstatistik-zeitreihe.csv").glob("*.csv")), sep=";", usecols=["E_COORD", "N_COORD", "AS18_17", "AS25_17"])
    cls = asd.AS25_17.fillna(asd.AS18_17).astype(np.uint8).values
    col = ((asd.E_COORD.values - LC_E0) // LC_CELL).astype(int)
    row = ((LC_N1 - asd.N_COORD.values) // LC_CELL - 1).astype(int)
    ok = (col >= 0) & (col < W) & (row >= 0) & (row < H)
    as_r = np.zeros((H, W), np.uint8)
    as_r[row[ok], col[ok]] = cls[ok]
    log("arealstatistik", int(ok.sum()), "hectares")

    lc = np.where(as_r > 0, as_r, np.where(tlm_r > 0, tlm_r, OUTSIDE_OTHER)).astype(np.uint8)
    inside = as_r > 0
    # glaciers: swissTLMRegio glacier polygons are the authority (Arealstatistik surveys date from 2013-2025)
    lc[inside & glac] = 17
    lc[inside & ~glac & (as_r == 17)] = 16  # surveyed as glacier, not in the 2026 glacier layer -> bare land
    # lakes: same polygons as the water surfaces drawn on top
    lc[(lake_r > 0) & inside] = 13
    lc[(lake_r > 0) & ~inside] = TLM_LC["See"]
    (OUT / "landcover.bin").write_bytes(gz(lc))
    # the first view: a 400 m version (most frequent class of each 4 x 4 block; ties to the lower code), 1/16 of the
    # cells. The whole of Switzerland on a screen is 250 m or more per pixel, so the viewer starts with this and swaps
    # in the 100 m raster once the map is interactive.
    F = LC_COARSE
    blk = lc.reshape(H // F, F, W // F, F).transpose(0, 2, 1, 3).reshape(H // F, W // F, F * F)
    cnt = np.stack([(blk == k).sum(axis=2) for k in range(int(lc.max()) + 1)], axis=0)
    lcc = np.argmax(cnt, axis=0).astype(np.uint8)
    (OUT / "landcover-c4.bin").write_bytes(gz(lcc))
    counts = {int(k): int(v) for k, v in zip(*np.unique(lc, return_counts=True))}
    log("landcover", lc.shape, counts)

    # ---------------------------------------------------------------- distance outside Switzerland (500 m)
    BW, BH = (LC_E1 - LC_E0) // BD_CELL, (LC_N1 - LC_N0) // BD_CELL
    chm = rasterize([(ch, 1)], out_shape=(BH, BW), transform=from_origin(LC_E0, LC_N1, BD_CELL, BD_CELL), fill=0, dtype="uint8")
    dist = ndimage.distance_transform_edt(chm == 0) * BD_CELL / 1000.0
    (OUT / "border.bin").write_bytes(gz(np.clip(np.round(dist * 10), 0, 255).astype(np.uint8)))

    index["landcover"] = {"e0": LC_E0, "n1": LC_N1, "cell": LC_CELL, "w": W, "h": H,
                          "classes": "1-17 Arealstatistik NOAS04; 20 settlement, 21 city centre, 22 forest, 23 rock/scree, 24 lake, 25 glacier, 26 marsh, 27 orchard/vineyard (swissTLMRegio, outside CH); 30 unclassified outside CH",
                          "counts": counts,
                          "coarse": {"f": LC_COARSE, "cell": LC_CELL * LC_COARSE, "w": W // LC_COARSE, "h": H // LC_COARSE,
                                     "landcover": "landcover-c4.bin", "lakesd": "lakesd-c4.bin"}}
    index["border"] = {"e0": LC_E0, "n1": LC_N1, "cell": BD_CELL, "w": BW, "h": BH, "unit_km": 0.1}
    # only the files written here (other builders put more .bin files in this folder; their sizes depend on build order)
    sizes = {n: (OUT / n).stat().st_size for n in ("border.bin", "landcover.bin", "landcover-c4.bin")}
    index["files"] = sizes
    (OUT / "index.json").write_text(json.dumps(index, separators=(",", ":")))
    log("done", sizes, "total tiles", sum(len(v) for v in index["tiles"].values()))


if __name__ == "__main__":
    T0 = time.time()
    main()
