"""Step 3: monthly snow depth climatology for the seasonal snow cover on the relief.

Usage: uv run python pipeline/build_snow.py   (after `pipeline/fetch.py snow`)

Source: SLF, Richter & Marty (2026), Gridded projections of snow depth for Switzerland, EnviDat, doi:10.16904/envidat.759,
CC BY 4.0: data_reference/hs_reference_1991_2020.nc, variable HS_EKFD_climatology = median (and 5th / 95th percentile)
snow depth in metres for every day of the hydrological year (day 0 = 1 September, 366 days), 1 km LV95 grid, 1991-2020.
It is a modelled climatology (SPASS, Marty et al. 2025), not observed snow cover; it has no values on lakes or abroad.

Method:
1. For every calendar month, the mean of the daily MEDIAN depths of that month's days per 1 km cell (an average of the
   source values, nothing interpolated in time).
2. Snowline per month (what the viewer draws): the 1 km cells are grouped in overlapping 12 x 12 km windows on a 4 km
   step. In each window, every cell with data is "snow" if its monthly depth is >= 5 cm. The cell's elevation is the mean
   of the swissALTIRegio 50 m DEM inside it. The snowline is the elevation that best separates snow cells (above) from
   snow-free cells (below), i.e. it misclassifies the fewest cells; among equally good splits the middle one is taken.
   A window whose best split is "no cell is snow" has no snowline (255); a window that is all snow gets a line 100 m
   below its lowest cell. The 5 cm cover threshold is our choice (a method rule, not part of the data).
   The viewer whitens ground above the line (from the real relief), and less on slopes steeper than 40 deg (none from
   60 deg: display rule, snow does not stay on rock faces).
3. Snow per 100 m cell and month, decided here on the 50 m relief so that it is the same at every zoom level of the
   viewer's relief (coarse distant tiles average the relief, which would put whole valleys above the line): each 50 m
   swissALTIRegio sample gets cover = smoothstep(line - 60 m, line + 60 m, elevation) * (1 - smoothstep(40, 60, slope deg)),
   where the line is the month's snowline grid interpolated bilinearly (no snowline = 5,100 m). The samples lie on the
   corners, edge middles and centre of each 100 m cell of the land-cover grid (public/terrain/index.json); the cell is
   snow when the mean of its 3 x 3 samples, weighted 1 2 1 per axis (centred on the cell), is >= 0.5.
Output: public/terrain/snow/mMM.bin = gzip of a bit per 100 m land-cover cell (row-major, numpy packbits little-endian),
loaded by the viewer for the month it shows; stats in public/terrain/snow-months.json. The 4 km snowline grid (uint8,
20 m steps, 255 = none) is kept in data/raw/interim/snowline-months.bin.
"""
from __future__ import annotations

import gzip
import json
from pathlib import Path

import numpy as np
import rasterio
from dem import open_dem  # the aligned relief grids (refuses a stale read)

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "data" / "raw" / "hist" / "hs_reference_1991_2020.nc"
DEM = ROOT / "data" / "raw" / "swissaltiregio_50m.tif"
COVER_CM = 5.0  # a cell counts as snow-covered from this monthly depth
STEP, WIN = 4, 12  # snowline windows: centres every 4 km, 12 x 12 km each
OUT = ROOT / "public" / "terrain"
# day-index ranges of the hydrological year (366 days incl. 29 Feb) per calendar month
MONTH_DAYS = {9: (0, 29), 10: (30, 60), 11: (61, 90), 12: (91, 121), 1: (122, 152), 2: (153, 181), 3: (182, 212),
              4: (213, 242), 5: (243, 273), 6: (274, 303), 7: (304, 334), 8: (335, 365)}


def cell_elevation(T, W: int, H: int) -> np.ndarray:
    """Mean swissALTIRegio elevation (m) of every 1 km cell of the snow grid."""
    with open_dem(DEM) as d:
        a = d.read(1).astype(np.float64)
        t = d.transform
        nod = d.nodata
    if nod is not None:
        a[a == nod] = np.nan
    a[a < -100] = np.nan
    out = np.full((H, W), np.nan)
    # 50 m samples lie ON multiples of 50 m (index i at E = t.c + 25 + 50 i). The 1 km cell (r, c), E [e0 + 1000 c,
    # +1000], N [n1 - 1000 (r + 1), n1 - 1000 r], holds 21 x 21 of them including its borders: the mean with half weight
    # on the border samples (shared with the neighbours) is centred on the cell.
    c0 = int(round((T.c - (t.c + 25)) / 50)); r0 = int(round(((t.f - 25) - T.f) / 50))
    w = np.r_[0.5, np.ones(19), 0.5]
    ww = w[:, None] * w[None, :]
    for r in range(H):
        rr = r0 + 20 * r
        if rr < 0 or rr + 21 > a.shape[0]:
            continue
        band = a[rr:rr + 21]
        for c in range(W):
            cc = c0 + 20 * c
            if cc < 0 or cc + 21 > a.shape[1]:
                continue
            blk = band[:, cc:cc + 21]
            ok = np.isfinite(blk)
            if ok.any():
                out[r, c] = float(np.sum(np.where(ok, blk, 0) * ww) / np.sum(ww * ok))
    return out


def snow_bits(lines_m: np.ndarray, grid: dict) -> list[tuple[bytes, dict]]:
    """Per month: the 100 m snow bitmask on the land-cover grid (see the module docstring, point 3)."""
    from scipy.ndimage import map_coordinates
    ix = json.loads((OUT / "index.json").read_text())["landcover"]
    with open_dem(DEM) as d:
        a = d.read(1).astype(np.float64)
        t = d.transform
    a[~np.isfinite(a) | (a < -100) | (a > 9000)] = np.nan
    W, H = ix["w"], ix["h"]
    # the 50 m samples lie on the corners, edge middles and centre of every 100 m cell (vertex (i, j) at E = e0 + 50 j,
    # N = n1 - 50 i; cell (r, c) has its centre at vertex (2 r + 1, 2 c + 1))
    c0 = int(round((ix["e0"] - (t.c + 25)) / 50)); r0 = int(round(((t.f - 25) - ix["n1"]) / 50))
    el = a[r0:r0 + 2 * H + 1, c0:c0 + 2 * W + 1]
    assert el.shape == (2 * H + 1, 2 * W + 1), el.shape
    # vertex (0, 0) must sit exactly on the land-cover grid's north-west corner (samples ON multiples of 50 m)
    assert t.c + 25 + 50 * c0 == ix["e0"] and t.f - 25 - 50 * r0 == ix["n1"], (t, c0, r0)
    gy, gx = np.gradient(el, 50.0)
    x = np.clip((np.degrees(np.arctan(np.hypot(gx, gy))) - 40.0) / 20.0, 0, 1)
    hold = 1 - x * x * (3 - 2 * x)
    hold[~np.isfinite(hold)] = 1.0
    E = ix["e0"] + 50 * np.arange(2 * W + 1); N = ix["n1"] - 50 * np.arange(2 * H + 1)
    GX, GY = np.meshgrid((E - grid["e0"]) / grid["cell"] - 0.5, (grid["n1"] - N) / grid["cell"] - 0.5)
    out = []
    for m in range(12):
        ln = map_coordinates(lines_m[m], [GY.ravel(), GX.ravel()], order=1, mode="nearest").reshape(GX.shape)
        z = np.clip((el - (ln - 60.0)) / 120.0, 0, 1)
        cov = z * z * (3 - 2 * z) * hold
        cov[~np.isfinite(cov)] = 0
        # the cell's mean cover, centred: its 3 x 3 vertices weighted 1 2 1 per axis (the border vertices are shared)
        k = np.array([1.0, 2.0, 1.0])
        cc = sum(k[i] * k[j] * cov[i:i + 2 * H:2, j:j + 2 * W:2] for i in range(3) for j in range(3)) / 16.0
        snow = cc >= 0.5
        out.append((np.packbits(snow, axis=None, bitorder="little").tobytes(), {"snow_km2": round(float(snow.sum()) * 0.01, 1)}))
    return out


def snowline(depth: np.ndarray, elev: np.ndarray) -> tuple[np.ndarray, dict]:
    """Snowline (m) on the window grid for one month's depth field (cm, NaN = no data)."""
    H, W = depth.shape
    gh, gw = (H + STEP - 1) // STEP, (W + STEP - 1) // STEP
    out = np.full((gh, gw), np.nan)
    n_all = n_none = 0
    for gy in range(gh):
        for gx in range(gw):
            cy, cx = gy * STEP + STEP / 2, gx * STEP + STEP / 2
            y0, y1 = max(0, int(cy - WIN / 2)), min(H, int(cy + WIN / 2))
            x0, x1 = max(0, int(cx - WIN / 2)), min(W, int(cx + WIN / 2))
            dd = depth[y0:y1, x0:x1].ravel(); ee = elev[y0:y1, x0:x1].ravel()
            ok = np.isfinite(dd) & np.isfinite(ee)
            if ok.sum() < 8:
                continue
            dd, ee = dd[ok], ee[ok]
            snow = dd >= COVER_CM
            if not snow.any():
                n_none += 1
                continue  # no snowline in this window
            o = np.argsort(ee)
            es, ss = ee[o], snow[o]
            if ss.all():
                out[gy, gx] = es[0] - 100.0
                n_all += 1
                continue
            # split k: cells [0, k) below the line, [k, n) above; errors = snow below + bare above
            snow_below = np.concatenate([[0], np.cumsum(ss)])
            bare_above = np.concatenate([np.cumsum((~ss)[::-1])[::-1], [0]])
            err = snow_below + bare_above
            best = np.flatnonzero(err == err.min())
            k = int(best[len(best) // 2])  # several equally good splits: take the middle one (no bias up or down)
            if k == len(es):
                n_none += 1
                continue  # best split: no cell is snow -> no snowline (a line above the top cell's mean would whiten its peaks)
            lo = es[k - 1] if k > 0 else es[0] - 100.0
            hi = es[k]
            out[gy, gx] = (lo + hi) / 2
    return out, {"windows_all_snow": n_all, "windows_no_snow": n_none}


def main() -> None:
    with rasterio.open(f"netcdf:{SRC}:HS_EKFD_climatology") as src:
        T = src.transform
        H, W = src.height, src.width
        assert src.count == 366 * 3, src.count
        out = np.full((12, H, W), 255, np.uint8)
        depth_f = np.full((12, H, W), np.nan)
        stats = {}
        for m, (d0, d1) in MONTH_DAYS.items():
            acc = np.zeros((H, W)); n = np.zeros((H, W))
            for d in range(d0, d1 + 1):
                a = src.read(3 * d + 1).astype(np.float64)  # band = 3 * day + quantile + 1, quantile 0 = median
                ok = np.isfinite(a) & (a > -1)
                acc[ok] += a[ok]; n[ok] += 1
            mean_cm = np.where(n > 0, acc / np.maximum(n, 1) * 100, np.nan)
            depth_f[m - 1] = mean_cm  # unrounded, for the snowline (>= 5.0 cm exactly)
            out[m - 1] = np.where(np.isfinite(mean_cm), np.clip(np.round(mean_cm), 0, 254), 255).astype(np.uint8)
            v = mean_cm[np.isfinite(mean_cm)]
            stats[m] = {"cells": int(v.size), "covered_ge5cm": int((v >= 5).sum()), "max_cm": round(float(v.max()), 1)}
            print(m, stats[m])
    # top-down rows (GDAL already flips the ascending northing)
    assert T.e < 0
    elev = cell_elevation(T, W, H)
    depth = depth_f
    lines = []
    for m in range(12):
        sl, st = snowline(depth[m], elev)
        enc = np.where(np.isfinite(sl), np.clip(np.round(sl / 20), 0, 254), 255).astype(np.uint8)
        lines.append(enc)
        v = sl[np.isfinite(sl)]
        stats[m + 1].update(st, snowline_windows=int(v.size), snowline_median_m=round(float(np.median(v))) if v.size else None,
                            snowline_p10_m=round(float(np.percentile(v, 10))) if v.size else None)
        print(m + 1, stats[m + 1])
    gh, gw = lines[0].shape
    grid = {"e0": T.c, "n1": T.f, "cell": T.a * STEP, "w": gw, "h": gh}
    interim = ROOT / "data" / "raw" / "interim"
    interim.mkdir(parents=True, exist_ok=True)
    (interim / "snowline-months.bin").write_bytes(gzip.compress(np.stack(lines).tobytes(), 9, mtime=0))
    lines_m = np.stack(lines).astype(np.float64) * 20.0  # 255 (none) -> 5,100 m, out of reach, blends like the old shader did
    (OUT / "snow").mkdir(exist_ok=True)
    sizes = []
    for m, (bits, st) in enumerate(snow_bits(lines_m, grid)):
        f = OUT / "snow" / f"m{m + 1:02d}.bin"
        f.write_bytes(gzip.compress(bits, 9, mtime=0))
        stats[m + 1].update(st, file_bytes=f.stat().st_size)
        sizes.append(f.stat().st_size)
        print(m + 1, st, f.stat().st_size, "bytes")
    (OUT / "snow-months.json").write_text(json.dumps({
        "grid": "landcover (public/terrain/index.json), 1 bit per cell, row-major, little-endian bit order", "months": 12,
        "files": "snow/m01.bin ... snow/m12.bin", "snowline_grid": {**grid, "window_km": WIN, "step_km": STEP}, "cover_cm": COVER_CM,
        "rule": "50 m cell cover = smoothstep(line-60, line+60, elev) * (1 - smoothstep(40, 60, slope)); 100 m cell = snow if mean >= 0.5",
        "source": "SLF, Richter & Marty (2026), doi:10.16904/envidat.759, CC BY 4.0 (SPASS-based 1991-2020 climatology); elevation swissALTIRegio",
        "stats": stats,
    }, indent=1))
    print("snow files", sum(sizes), "bytes in total")


if __name__ == "__main__":
    main()
