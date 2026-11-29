"""Polish 8: water level of every lake cell of the 100 m land-cover grid, so the viewer can lay lakes flat.

Usage: uv run python pipeline/build_lakelevels.py   -> public/terrain/lakelevels.bin (+ meta in index.json style below)

Lake cells are the land-cover classes 13 (Arealstatistik "lake", inside Switzerland) and 24 (swissTLMRegio lake,
abroad) of public/terrain/landcover.bin. Connected groups of lake cells (4-neighbourhood: lakes that only touch at a
corner stay apart) form one lake. Its level is the flat water surface of the swissALTIRegio 50 m heights inside its cells:
the most frequent height (0.5 m bins) when at least a fifth of the samples share it (the DEM is flat on water), else the
median (no invented values; a lake without DEM data is left out). The viewer clamps only samples within 20 m above the
level (higher ones are shore land that a 100 m cell happens to cover).

Output (gzip): uint32 nRuns, then per run (row-major order of the land-cover grid): uint32 start cell index,
uint16 length, uint16 level in decimetres. The viewer clamps relief heights inside these runs to the level.

Also public/terrain/lakesd.bin (gzip, uint8 per land-cover cell): the signed distance to the shore of the same lake cells,
in 1/16 cell (6.25 m) steps, 128 = the shore, above = inside the lake (exact Euclidean distance transform, the shore
halfway between a lake and a land cell centre), clamped to +-7.9 cells. The viewer draws the water edge where it is 0 (a
smooth contour instead of 100 m steps) and uses it for the shore-to-open-water tint.
"""
from __future__ import annotations

import gzip
import json
from pathlib import Path

import numpy as np
import rasterio
from dem import open_dem  # the aligned relief grids (refuses a stale read)
from scipy import ndimage

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "public" / "terrain"
DEM = ROOT / "data" / "raw" / "swissaltiregio_50m.tif"
RAISE_M = 2.0  # a lake cell whose own relief samples all lie this much above its lake's level keeps its own level
OTHER_M = 5.0  # a cell whose centre sample lies this much below a name's published level is another (lower) lake


def main() -> None:
    ix = json.loads((OUT / "index.json").read_text())["landcover"]
    W, H = ix["w"], ix["h"]
    lc = np.frombuffer(gzip.decompress((OUT / "landcover.bin").read_bytes()), np.uint8).reshape(H, W)
    lake = (lc == 13) | (lc == 24)
    lab, n = ndimage.label(lake)  # 4-connectivity
    with open_dem(DEM) as d:
        a = d.read(1).astype(np.float64)
        t = d.transform
    a[~np.isfinite(a) | (a < -100) | (a > 9000)] = np.nan
    # the 50 m samples lie on the corners, edge middles and centre of every 100 m cell: vertex (i, j) at E = e0 + 50 j,
    # N = n1 - 50 i; cell (r, c) has its centre at vertex (2 r + 1, 2 c + 1)
    c0 = int(round((ix["e0"] - (t.c + 25)) / 50)); r0 = int(round(((t.f - 25) - ix["n1"]) / 50))
    el = a[r0:r0 + 2 * H + 1, c0:c0 + 2 * W + 1]
    assert el.shape == (2 * H + 1, 2 * W + 1), el.shape
    # vertex (0, 0) must sit exactly on the land-cover grid's north-west corner (samples ON multiples of 50 m)
    assert t.c + 25 + 50 * c0 == ix["e0"] and t.f - 25 - 50 * r0 == ix["n1"], (t, c0, r0)
    # the samples INSIDE each lake: every cell centre, and the edge middles and corners whose touching cells (2 or 4)
    # all belong to that same lake (a sample on the shore line is left out on every side alike)
    pad = np.pad(lab, 1)  # pad[r + 1, c + 1] = lab[r, c]; 0 = not lake
    vl = np.zeros(el.shape, np.int64)
    vl[1::2, 1::2] = lab
    a_, b_ = pad[1:-1, :-1], pad[1:-1, 1:]  # vertices (2r+1, 2c): cells (r, c-1) and (r, c)
    vl[1::2, 0::2] = np.where(a_ == b_, a_, 0)
    a_, b_ = pad[:-1, 1:-1], pad[1:, 1:-1]  # vertices (2r, 2c+1): cells (r-1, c) and (r, c)
    vl[0::2, 1::2] = np.where(a_ == b_, a_, 0)
    q = [pad[:-1, :-1], pad[:-1, 1:], pad[1:, :-1], pad[1:, 1:]]  # vertices (2r, 2c): the 4 cells around the corner
    vl[0::2, 0::2] = np.where((q[0] == q[1]) & (q[0] == q[2]) & (q[0] == q[3]), q[0], 0)
    sel = np.flatnonzero(vl.ravel() > 0)
    lid = vl.ravel()[sel]
    hv = el.ravel()[sel][:, None]
    order = np.argsort(lid, kind="stable")
    lid_s, hv_s = lid[order], hv[order]
    bounds = np.flatnonzero(np.diff(lid_s)) + 1
    level = np.full(n + 1, np.nan)
    for grp_l, grp_h in zip(np.split(lid_s, bounds), np.split(hv_s, bounds)):
        v = grp_h.ravel()
        v = v[np.isfinite(v)]
        if v.size:
            b = np.round(v * 2) / 2
            vals, cnt = np.unique(b, return_counts=True)
            k = int(np.argmax(cnt))
            level[grp_l[0]] = vals[k] if cnt[k] >= max(2, 0.2 * v.size) else float(np.median(v))
    lev_cell = level[lab]  # NaN outside lakes / without DEM
    dem_cell = lev_cell.copy()  # the 50 m estimate, for the report
    cmin = np.min([el[i:i + 2 * H:2, j:j + 2 * W:2] for i in range(3) for j in range(3)], axis=0)  # each cell's lowest sample
    # polish item 2: a named lake's level is its published water level, the swissNAMES3D height at its name point
    # (public/data/names.json, build_names.py). The 50 m estimate above cannot resolve small lakes: a 50 m sample
    # averages a square that is mostly shore, so their median climbs the banks (55 named lakes were more than 2 m above
    # their published level). Each cell of a group takes the level of its nearest name in that group, unless its centre
    # sample lies more than OTHER_M below that level: then it belongs to another, lower lake in the same group (e.g.
    # Lai Sura, 2,627 m, and its neighbour at 2,613 m) and keeps the 50 m estimate. (The centre, not the cell's lowest
    # sample: a shore cell on a steep bank can have one corner far below the water.)
    names = json.loads((ROOT / "public" / "data" / "names.json").read_text())["lakes"]
    named: dict[int, list[tuple[int, int, float]]] = {}
    for lk in names:
        if lk.get("h") is None:
            continue
        c = int((lk["e"] - ix["e0"]) // 100); rr = int((ix["n1"] - lk["n"]) // 100)
        if 0 <= rr < H and 0 <= c < W and lab[rr, c] > 0:
            named.setdefault(int(lab[rr, c]), []).append((rr, c, float(lk["h"])))
    objs = ndimage.find_objects(lab)
    n_named = 0
    for L, pts in named.items():
        sl = objs[L - 1]
        cells = np.argwhere(lab[sl] == L) + [sl[0].start, sl[1].start]
        P = np.array([(p[0], p[1]) for p in pts], float)
        near = np.argmin(((cells[:, None, :] - P[None, :, :]) ** 2).sum(axis=2), axis=1)
        h = np.array([p[2] for p in pts])[near]
        ok = ~(el[2 * cells[:, 0] + 1, 2 * cells[:, 1] + 1] < h - OTHER_M)
        lev_cell[cells[ok, 0], cells[ok, 1]] = h[ok]
        n_named += int(ok.sum())
    # a lake cell's level never lies below the lowest of its own 3 x 3 relief samples: where two lakes at different
    # levels touch (4-connected through a narrow chain of lake cells, e.g. Lai Sura 2,627 m beside a lake at 2,613 m),
    # the higher one keeps its own surface instead of the shared mode, and the viewer's clamp cuts no pit into it. On a
    # flat lake the samples lie within centimetres of the level (it is a 0.5 m mode) and nothing changes: only a cell whose
    # lowest sample is more than RAISE_M above the level is raised, so lakes stay flat; it only ever raises a level (the
    # harmless side).
    up = np.isfinite(lev_cell) & np.isfinite(cmin) & (cmin > lev_cell + RAISE_M)
    lev_cell = np.where(up, cmin, lev_cell)
    raised = int(up.sum())
    runs = []
    for r in range(H):
        row = lev_cell[r]
        ok = np.isfinite(row)
        if not ok.any():
            continue
        dm = np.where(ok, np.round(row * 10), -1).astype(np.int64)
        # runs of equal level
        edges = np.flatnonzero(np.diff(np.concatenate([[-2], dm, [-2]])) != 0)
        for s0, s1 in zip(edges[:-1], edges[1:]):
            if dm[s0] < 0:
                continue
            while s1 - s0 > 65535:
                runs.append((r * W + s0, 65535, dm[s0])); s0 += 65535
            runs.append((r * W + s0, s1 - s0, dm[s0]))
    arr = np.zeros(len(runs), dtype=[("start", "<u4"), ("len", "<u2"), ("lev", "<u2")])
    if runs:
        arr["start"], arr["len"], arr["lev"] = zip(*runs)
    buf = np.array([len(runs)], "<u4").tobytes() + arr.tobytes()
    (OUT / "lakelevels.bin").write_bytes(gzip.compress(buf, 9, mtime=0))
    # signed distance to the shore (cells): inside = distance to the nearest land cell centre - 0.5, outside negative
    din = ndimage.distance_transform_edt(lake)
    dout = ndimage.distance_transform_edt(~lake)
    sd = np.where(lake, din - 0.5, -(dout - 0.5))
    q = np.clip(np.round(128 + sd * 16), 0, 255).astype(np.uint8)
    (OUT / "lakesd.bin").write_bytes(gzip.compress(q.tobytes(), 9, mtime=0))
    print("lake signed distance", (OUT / "lakesd.bin").stat().st_size, "bytes")
    # the same for the first view's 400 m land cover (build_terrain.py), in its own cell units: the viewer draws the
    # water edge from the grid it shows
    co = ix["coarse"]
    lcc = np.frombuffer(gzip.decompress((OUT / co["landcover"]).read_bytes()), np.uint8).reshape(co["h"], co["w"])
    lk = (lcc == 13) | (lcc == 24)
    sdc = np.where(lk, ndimage.distance_transform_edt(lk) - 0.5, -(ndimage.distance_transform_edt(~lk) - 0.5))
    (OUT / co["lakesd"]).write_bytes(gzip.compress(np.clip(np.round(128 + sdc * 16), 0, 255).astype(np.uint8).tobytes(), 9, mtime=0))
    print("lake signed distance, first view", (OUT / co["lakesd"]).stat().st_size, "bytes")
    lv = level[1:][np.isfinite(level[1:])]
    print("lakes", n, "with level", lv.size, "runs", len(runs), "cells", int(lake.sum()), (OUT / "lakelevels.bin").stat().st_size, "bytes",
          "| cells raised to their own lowest sample:", raised, "| cells at a published level:", n_named)
    # sanity: a few known lake levels (m a.s.l.)
    for name, e, nn in [("Léman", 2530674, 1144899), ("Zugersee", 2679000, 1220000), ("Lago di Lugano", 2718500, 1095000)]:
        c = int((e - ix["e0"]) // 100); rr = int((ix["n1"] - nn) // 100)
        print(name, round(float(lev_cell[rr, c]), 1) if np.isfinite(lev_cell[rr, c]) else None)
    # check against the swissNAMES3D heights of the named lakes (public/data/names.json): level at the label point
    names = json.loads((ROOT / "public" / "data" / "names.json").read_text())["lakes"]
    off = []
    for lk in names:
        if lk.get("h") is None:
            continue
        c = int((lk["e"] - ix["e0"]) // 100); rr = int((ix["n1"] - lk["n"]) // 100)
        if 0 <= rr < H and 0 <= c < W and np.isfinite(lev_cell[rr, c]):
            off.append((round(float(lev_cell[rr, c]) - lk["h"], 1), lk["name"]))
    d = np.array([o[0] for o in off])
    print("named lakes checked", len(off), "| off by > 5 m:", int((np.abs(d) > 5).sum()), "> 10 m:", int((np.abs(d) > 10).sum()),
          "| > 10 m above:", int((d > 10).sum()), "> 3 m below:", int((d < -3).sum()),
          "| worst:", sorted(off)[:4], sorted(off)[-3:])


if __name__ == "__main__":
    main()
