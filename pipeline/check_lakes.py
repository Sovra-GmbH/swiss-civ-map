"""Lake levels against their published heights: a regression guard for pipeline/build_lakelevels.py and build_geo.py.

Usage: uv run python pipeline/check_lakes.py

The reference is the swissNAMES3D height at each lake's name point (public/data/names.json, build_names.py): the
published water level, the same one the builds use for named lakes. Checks:
  1. every named lake whose name point lies on a lake cell: |level - published| <= 2 m, except the EXCEPTIONS below
     (cells the rule "a lake cell never lies below its own lowest 50 m sample" keeps higher), each at most its
     measured offset + 0.3 m;
  2. no named lake lies more than 1 m below its published level (a level too low cuts a pit into the relief);
  3. the 50 m relief agrees with the published levels where it can resolve the water surface: for named lakes of at
     least 1 km2 the flat surface of the 50 m samples at their cell centres (the most frequent 0.5 m height when at
     least a fifth of the cells share it, else the median; the build's own estimator) lies within 1.5 m of the
     published level;
  4. the flat lake surfaces (public/geo/geo.json) lie at the same height as the relief's lake level under each name
     point (within 3.5 m: the polygons take the published level, a raised shore cell can sit up to ~3 m higher).
Exit code 1 on any failure.
"""
from __future__ import annotations

import gzip
import json
import sys
from pathlib import Path

import numpy as np
import shapely

sys.path.insert(0, str(Path(__file__).parent))
from dem import open_dem  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
TERR = ROOT / "public" / "terrain"
# name -> (max |offset| allowed, why it is more than 2 m from the published level)
EXCEPTIONS = {
    "Mittlers Seewji": (3.6, "0.01 km2: every 50 m sample of the name point's 100 m cell lies >= 3.3 m above the published level (the cell is mostly shore); the cell keeps its lowest sample"),
    "Lai la Scotga": (3.1, "0.01 km2: the name point's cell has no 50 m sample below 2,519.8 m (published 2,517 m); the cell keeps its lowest sample"),
    "Lac des Faverges": (2.8, "the name point sits in a shore cell whose lowest 50 m sample is 2,698.5 m (published 2,696 m); the cell keeps its lowest sample"),
}


def levels(ix) -> np.ndarray:
    W, H = ix["w"], ix["h"]
    buf = gzip.decompress((TERR / "lakelevels.bin").read_bytes())
    nr = int(np.frombuffer(buf[:4], "<u4")[0])
    runs = np.frombuffer(buf[4:4 + nr * 8], dtype=[("start", "<u4"), ("len", "<u2"), ("lev", "<u2")])
    lev = np.full(H * W, np.nan)
    for s0, ln, lv in runs:
        lev[s0:s0 + ln] = lv / 10
    return lev.reshape(H, W)


def main() -> int:
    ix = json.loads((TERR / "index.json").read_text())["landcover"]
    W, H = ix["w"], ix["h"]
    lev = levels(ix)
    lc = np.frombuffer(gzip.decompress((TERR / "landcover.bin").read_bytes()), np.uint8).reshape(H, W)
    with open_dem(ROOT / "data" / "raw" / "swissaltiregio_50m.tif") as d:
        a = d.read(1).astype(np.float64)
        t = d.transform
    c0, r0 = int(round((ix["e0"] - (t.c + 25)) / 50)), int(round(((t.f - 25) - ix["n1"]) / 50))
    el = a[r0:r0 + 2 * H + 1, c0:c0 + 2 * W + 1]
    names = [x for x in json.loads((ROOT / "public" / "data" / "names.json").read_text())["lakes"] if x.get("h") is not None]
    bad, rows = [], []
    for lk in names:
        c, r = int((lk["e"] - ix["e0"]) // 100), int((ix["n1"] - lk["n"]) // 100)
        if not (0 <= r < H and 0 <= c < W) or not np.isfinite(lev[r, c]):
            continue
        d = float(lev[r, c] - lk["h"])
        rows.append((lk, r, c, d))
        lim = EXCEPTIONS.get(lk["name"], (2.0, ""))[0]
        if abs(d) > lim:
            bad.append(f"1: {lk['name']} {d:+.1f} m from its published {lk['h']} m (limit {lim} m)")
        if d < -1.0:
            bad.append(f"2: {lk['name']} lies {-d:.1f} m below its published level")
    d = np.array([x[3] for x in rows])
    print(f"named lakes on a lake cell: {len(rows)}; |offset| > 1 m: {int((abs(d) > 1).sum())}, > 2 m: {int((abs(d) > 2).sum())}, > 5 m: {int((abs(d) > 5).sum())}")
    for lk, r, c, dd in rows:
        if abs(dd) > 2:
            print(f"   {lk['name']:22s} {dd:+.1f} m  ({EXCEPTIONS.get(lk['name'], (0, 'NOT EXPLAINED'))[1]})")
    # 3: the relief's own water surface on the big lakes
    lake = (lc == 13) | (lc == 24)
    from scipy import ndimage
    lab, _ = ndimage.label(lake)
    big = 0
    for lk, r, c, _d in rows:
        if (lk.get("km2") or 0) < 1:
            continue
        cells = np.argwhere(lab == lab[r, c])
        cen = el[2 * cells[:, 0] + 1, 2 * cells[:, 1] + 1]
        vals, cnt = np.unique(np.round(cen * 2) / 2, return_counts=True)
        k = int(np.argmax(cnt))
        surf = float(vals[k]) if cnt[k] >= max(2, 0.2 * cen.size) else float(np.median(cen))
        big += 1
        if abs(surf - lk["h"]) > 1.5:
            bad.append(f"3: {lk['name']}: the 50 m relief's water surface {surf:.1f} m vs published {lk['h']} m")
    print(f"lakes >= 1 km2 whose 50 m water surface matches the published level within 1.5 m: {big - sum(b.startswith('3:') for b in bad)} of {big}")
    # 4: flat surfaces (geo.json) vs the relief's lake level under the name point
    geo = json.loads((ROOT / "public" / "geo" / "geo.json").read_text())

    def ring(dlt):
        q = np.cumsum(np.array(dlt, np.int64).reshape(-1, 2), axis=0)
        return q * 10.0 + [2600000, 1200000]  # build_geo.py: Q = 10 m steps, delta-coded

    polys = [(lv[0], shapely.Polygon(ring(lv[1]), [ring(h) for h in lv[2:]])) for lv in geo["lakes"]]
    tree = shapely.STRtree([p for _, p in polys])
    n4 = 0
    for lk, r, c, _d in rows:
        hit = tree.query(shapely.Point(lk["e"], lk["n"]), predicate="within")
        for k in hit:
            n4 += 1
            if abs(polys[k][0] - lev[r, c]) > 3.5:
                bad.append(f"4: {lk['name']}: flat surface at {polys[k][0]} m, relief lake level {lev[r, c]:.1f} m")
    print(f"named lakes drawn as a flat surface: {n4}, all within 3.5 m of the relief's lake level: {not any(b.startswith('4:') for b in bad)}")
    print("\nFAILED:\n  " + "\n  ".join(bad) if bad else "\nlakes OK")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
