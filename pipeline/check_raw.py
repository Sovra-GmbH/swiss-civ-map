"""Independent re-computation of a few hexes straight from the raw files, using shapely
polygons instead of the build's axial hex rounding. Run after build_hexes.py.

Usage: uv run python pipeline/check_raw.py [n_samples]
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import rasterio
import shapely
from rasterio.windows import from_bounds
from dem import open_dem  # the aligned relief grids (refuses a stale read)

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"


def main(k: int) -> int:
    hx = json.loads((ROOT / "public" / "data" / "hexes.json").read_text())
    C = hx["cols"]
    d, (x0, y0) = hx["hexSize"], hx["origin"]
    R = d / math.sqrt(3)
    rng = np.random.default_rng(42)
    interior = [i for i in range(hx["count"]) if not C["edge"][i] and C["terrain"][i] != 0]
    populated = [i for i in interior if C["pop"][i] > 500]
    sample = list(rng.choice(interior, k // 2, replace=False)) + list(rng.choice(populated, k - k // 2, replace=False))
    ha = pd.read_parquet(RAW / "statpop_2025_ha.parquet", columns=["E_KOORD", "N_KOORD", "BBTOT"])
    pts = shapely.points(ha.E_KOORD.values + 50, ha.N_KOORD.values + 50)
    tree = shapely.STRtree(pts)
    ok = True
    print(f"{'hex':>6} {'place':<22} {'pop json':>9} {'pop raw':>9} {'elev json':>9} {'elev raw':>9}")
    with open_dem(RAW / "swissaltiregio_100m.tif") as dem:
        for i in sample:
            cx, cy = x0 + d * (C["q"][i] + C["r"][i] / 2), y0 + 1.5 * R * C["r"][i]
            poly = shapely.Polygon([(cx + R * math.cos(math.radians(90 + 60 * j)), cy + R * math.sin(math.radians(90 + 60 * j))) for j in range(6)])
            idx = tree.query(poly, predicate="contains")
            pop = int(ha.BBTOT.values[idx].sum())
            minx, miny, maxx, maxy = poly.bounds
            win = from_bounds(minx - 200, miny - 200, maxx + 200, maxy + 200, dem.transform).round_offsets().round_lengths()  # pad: rounding may clip
            arr = dem.read(1, window=win).astype(float)
            t = dem.window_transform(win)
            rows, cols = np.indices(arr.shape)
            xs, ys = t.c + (cols + 0.5) * t.a, t.f + (rows + 0.5) * t.e
            inside = shapely.contains_xy(poly, xs.ravel(), ys.ravel())
            elev = float(arr.ravel()[inside].mean())
            good = pop == C["pop"][i] and abs(elev - (C["elev"][i] or 0)) <= 1.0
            ok &= good
            name = (C["place"][i] or C["peak"][i] or "-")[:22]
            print(f"{i:>6} {name:<22} {C['pop'][i]:>9} {pop:>9} {C['elev'][i]:>9} {elev:>9.0f}  {'OK' if good else 'MISMATCH'}")
    print("all match" if ok else "MISMATCHES FOUND")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(int(sys.argv[1]) if len(sys.argv) > 1 else 8))
