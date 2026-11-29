"""Summit heights in the relief tiles against their published heights: a regression guard for build_terrain.py.

Usage: uv run python pipeline/check_peaks.py [--tiles DIR] [--exact]   (DIR: a terrain folder with 0/ .. 4/, default
       public/terrain; --exact also prints the coarse levels' unrounded maxima)

Reference: swissNAMES3D summit points (Hauptgipfel, Gipfel, Alpiner Gipfel) with their published heights. The summits
measured are the 4,904 whose 50 m grid has a clear maximum within 120 m of the name point (the same selection as
check_relief.py test C). The relief's summit height is the highest tile vertex within 120 m (finest level, 50 m) or
within 0.75 x the vertex spacing (coarser levels), decoded from the tiles as the viewer gets them (0.5 m steps).
Checks:
  1. finest level: median |gap| <= 1 m and mean |gap| <= 2 m over the 4,904 summits; the named peaks below <= 2 m;
  2. overview levels 3 and 4 (400 m and 800 m): the named peaks <= 2 m;
  3. no spikes on ordinary terrain: every finest-level vertex that differs from the 50 m grid by more than the 0.5 m
     storage step lies within 180 m of a named summit point (build_terrain.py takes the highest vertex within 2
     vertices of the point's nearest vertex), at most one per summit, and is raised by at most 80 m. On the coarser
     levels (100-800 m) the raised vertices, at most one per summit and none lowered, stay inside the envelope measured
     on 28 Nov 2026 (COARSE_BOUNDS, rounded up): their raise over the plain box mean, their height above the highest of
     their 8 neighbours, and their distance from the summit's 50 m vertex (<= 0.71 x the spacing). The overview is
     partly an upper envelope by design: summits keep their published height on every level.
Exit code 1 on any failure.
"""
from __future__ import annotations

import csv
import gzip
import json
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage

sys.path.insert(0, str(Path(__file__).parent))
from dem import open_dem  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
NAMES = ROOT / "data" / "raw" / "x" / "swissnames3d_2026.csv" / "swissNAMES3D_PKT.csv"
# coarse-level envelope of the summit raise, measured 28 Nov 2026 and rounded up (review r1, P2-1): m over the plain box
# mean, and m above the highest of the 8 neighbouring vertices. Set from the first run of this table; see SOURCES.md.
COARSE_BOUNDS = {1: {"raise": 210, "spike": 140}, 2: {"raise": 380, "spike": 210}, 3: {"raise": 450, "spike": 410}, 4: {"raise": 710, "spike": 700}}
PEAKS = ["Matterhorn", "Dufourspitze", "Finsteraarhorn", "Jungfrau", "Eiger", "Piz Bernina", "Säntis"]  # Monte Rosa: its top is the Dufourspitze


class Tiles:
    def __init__(self, folder: Path):
        self.dir = folder
        self.ix = json.loads((ROOT / "public" / "terrain" / "index.json").read_text())
        self.have = {int(L): {(t[0], t[1]) for t in ts} for L, ts in self.ix["tiles"].items()}
        self.cache: dict = {}

    def tile(self, L, tx, ty):
        k = (L, tx, ty)
        if k not in self.cache:
            n = self.ix["cells"] + 3
            d = np.frombuffer(gzip.decompress((self.dir / str(L) / f"{tx}_{ty}.bin").read_bytes()), "<u2").reshape(n, n)
            v = d.copy()
            v[:, 0] = np.cumsum(d[:, 0], dtype=np.uint16)
            v = np.cumsum(v, axis=1, dtype=np.uint16)  # row deltas; the first column holds the row's start
            self.cache[k] = v.astype(np.float64) * self.ix["quant"]
        return self.cache[k]

    def height(self, L, row, col):
        """height of vertex (row, col) of level L, or nan where no tile has it"""
        C = self.ix["cells"]
        for tx in {col // C, (col - 1) // C}:
            for ty in {row // C, (row - 1) // C}:
                if (tx, ty) in self.have[L] and 0 <= col - tx * C <= C and 0 <= row - ty * C <= C:
                    return float(self.tile(L, tx, ty)[row - ty * C + 1, col - tx * C + 1])
        return np.nan

    def peak(self, L, e, n, radius):
        s = self.ix["s0"] * 2 ** L
        c, r = (e - self.ix["e0"]) / s, (self.ix["n0"] - n) / s
        k = int(np.ceil(radius / s))
        best = np.nan
        for rr in range(int(round(r)) - k, int(round(r)) + k + 1):
            for cc in range(int(round(c)) - k, int(round(c)) + k + 1):
                if np.hypot((cc - c) * s, (rr - r) * s) <= radius:
                    best = np.fmax(best, self.height(L, rr, cc))
        return best


def summits(g, t):
    """named summits with a clear 50 m maximum within 120 m (check_relief.py test C): [(name, e, n, z)]"""
    off = np.arange(-120, 120.1, 5)
    OX, OY = np.meshgrid(off, off)
    ring = np.hypot(OX, OY) <= 120
    out = []
    with open(NAMES, encoding="utf-8-sig") as f:
        for r in csv.DictReader(f, delimiter=";"):
            if r["OBJEKTART"] not in ("Gipfel", "Hauptgipfel", "Alpiner Gipfel") or not r["Z"]:
                continue
            e, n = float(r["E"]), float(r["N"])
            cc, rr = (e + OX[ring] - t.c) / 50 - 0.5, (t.f - (n + OY[ring])) / 50 - 0.5
            v = ndimage.map_coordinates(g, [rr, cc], order=1, mode="constant", cval=np.nan)
            if not np.all(np.isfinite(v)):
                continue
            k = int(np.argmax(v))
            if np.hypot(OX[ring][k], OY[ring][k]) <= 100:
                out.append((r["NAME"], e, n, float(r["Z"])))
    return out


def main() -> int:
    folder = Path(sys.argv[sys.argv.index("--tiles") + 1]) if "--tiles" in sys.argv else ROOT / "public" / "terrain"
    T = Tiles(folder)
    with open_dem(ROOT / "data" / "raw" / "swissaltiregio_50m.tif") as d:
        g = d.read(1).astype(np.float64)
        t = d.transform
    g[(g > 1e30) | (g < -1000)] = np.nan
    S = summits(g, t)
    gaps = np.array([z - T.peak(0, e, n, 120) for _, e, n, z in S])
    ok = np.isfinite(gaps)
    gaps = gaps[ok]
    bad = []
    med, mean = float(np.median(np.abs(gaps))), float(np.mean(np.abs(gaps)))
    print(f"{len(gaps)} named summits, finest level (50 m): gap published - relief: median {np.median(gaps):+.1f} m, mean {gaps.mean():+.1f} m; "
          f"|gap| median {med:.1f} m, mean {mean:.1f} m")
    if med > 1.0 or mean > 2.0:
        bad.append(f"1: |gap| median {med:.1f} m (limit 1), mean {mean:.1f} m (limit 2)")
    named = {nm: (e, n, z) for nm, e, n, z in S if nm in PEAKS}
    print(f"{'peak':16s} {'published':>9s} {'50 m':>8s} {'400 m':>8s} {'800 m':>8s}")
    for nm in PEAKS:
        if nm not in named:
            bad.append(f"{nm} not among the measured summits")
            continue
        e, n, z = named[nm]
        h = [T.peak(L, e, n, 120 if L == 0 else 0.75 * 50 * 2 ** L) for L in (0, 3, 4)]
        print(f"{nm:16s} {z:9.0f} {h[0]:8.1f} {h[1]:8.1f} {h[2]:8.1f}")
        for L, hh in zip((0, 3, 4), h):
            if not abs(z - hh) <= 2.0:
                bad.append(f"{'1' if L == 0 else '2'}: {nm} level {L}: {hh:.1f} m vs published {z:.0f} m")
    # 3: spikes. Every finest-level vertex that differs from the 50 m grid: at a named summit, <= 80 m up
    pts = []
    with open(NAMES, encoding="utf-8-sig") as f:
        for r in csv.DictReader(f, delimiter=";"):
            if r["OBJEKTART"] in ("Gipfel", "Hauptgipfel", "Alpiner Gipfel") and r["Z"]:
                pts.append((float(r["E"]), float(r["N"])))
    from scipy.spatial import cKDTree
    kd = cKDTree(np.array(pts))
    C, e0, n0 = T.ix["cells"], T.ix["e0"], T.ix["n0"]
    r0, c0 = int(round((t.f - 25 - n0) / 50)), int(round((e0 - (t.c + 25)) / 50))
    changed, far, high = 0, 0, 0
    l0_pts: list[tuple[float, float]] = []  # the raised 50 m vertices: where the tiles put the summits
    rise0: list[float] = []
    spike0: list[float] = []
    for tx, ty in T.have[0]:
        h = T.tile(0, tx, ty)[1:-1, 1:-1]
        rr, cc = ty * C + r0, tx * C + c0
        ref = g[rr:rr + C + 1, cc:cc + C + 1]
        if ref.shape != h.shape:
            h = h[:ref.shape[0], :ref.shape[1]]
        diff = h - np.round(np.clip(ref, 0, None) / T.ix["quant"]) * T.ix["quant"]
        idx = np.argwhere(np.abs(diff) > 0.01)
        for i, j in idx:
            if (i == 0 and ty > 0) or (j == 0 and tx > 0):
                continue  # a shared edge: counted in the neighbouring tile
            changed += 1
            e, n = e0 + (tx * C + j) * 50, n0 - (ty * C + i) * 50
            l0_pts.append((e, n))
            full = T.tile(0, tx, ty)  # with its 1-sample apron: all 8 neighbours of a core vertex
            nb8 = np.delete(full[i:i + 3, j:j + 3].ravel(), 4)
            rise0.append(float(diff[i, j]))
            spike0.append(float(full[i + 1, j + 1] - nb8.max()))
            dist, _ = kd.query((e, n))
            far += dist > 180
            high += diff[i, j] > 80 or diff[i, j] < 0
    print(f"finest-level vertices that differ from the 50 m grid: {changed} (named summit points: {len(pts)}); "
          f"more than 180 m from a summit point: {far}; lowered or raised more than 80 m: {high}")
    if far or high or changed > len(pts):
        bad.append(f"3: {far} changed vertices away from summits, {high} out of range, {changed} changed")
    # coarser levels (review r1, P2-1): against the plain box mean build_terrain.py starts from. Only raised vertices,
    # at most one per summit, none lowered; and the raise is bounded by the envelope measured on 28 Nov 2026 (rounded
    # up): how far above the box mean, how far from the summit (the raised 50 m vertex; by construction <= 0.71 x the
    # vertex spacing), and how far above the highest of its 8 neighbours. The overview is partly an upper envelope by
    # design: summits stay at their published height on every level.
    import warnings
    g32 = g.astype(np.float32)
    # the summits as build_terrain.py places them: per summit point, the highest 50 m vertex within 2 vertices of its
    # nearest vertex, where the published height lies 0-80 m above it (also abroad, where no 50 m tiles exist)
    sv = []
    with open(NAMES, encoding="utf-8-sig") as f:
        for r in csv.DictReader(f, delimiter=";"):
            if r["OBJEKTART"] not in ("Gipfel", "Hauptgipfel", "Alpiner Gipfel") or not r["Z"]:
                continue
            c_, r_ = int(round((float(r["E"]) - e0) / 50)), int(round((n0 - float(r["N"])) / 50))
            gr, gc = r_ + r0, c_ + c0  # in the raw grid
            if not (2 <= gr < g.shape[0] - 2 and 2 <= gc < g.shape[1] - 2):
                continue
            w = g[gr - 2:gr + 3, gc - 2:gc + 3]
            k = np.unravel_index(int(np.nanargmax(w)), w.shape)
            if 0 < float(r["Z"]) - w[k] <= 80:
                sv.append((e0 + (c_ - 2 + int(k[1])) * 50, n0 - (r_ - 2 + int(k[0])) * 50))
    kd0 = cKDTree(np.array(sv)) if sv else None
    q = T.ix["quant"]
    r0a, s0a = np.array(rise0), np.array(spike0)
    print(f"{'level':>14s} {'raised':>6s} {'raise over box mean: median / p99 / max':>40s} {'displacement max':>17s} {'above 8 neighbours: median / max':>33s}")
    if len(r0a):
        print(f" 0 ( 50 m) {len(r0a):>9d} {np.median(r0a):>18.0f} / {np.percentile(r0a, 99):>4.0f} / {r0a.max():>4.0f} m {'(<= 180 m from the point)':>15s} {np.median(s0a):>9.0f} / {s0a.max():>4.0f} m")
        if s0a.max() > 90:
            bad.append(f"3: level 0: a summit vertex {s0a.max():.0f} m above all its neighbours (bound 90 m)")
    for L in (1, 2, 3, 4):
        f, sp = 2 ** L, 50 * 2 ** L
        box = ndimage.uniform_filter(g32, size=f + 1, mode="nearest")[::f, ::f]
        G = np.full(box.shape, np.nan)
        for tx, ty in T.have[L]:
            h = T.tile(L, tx, ty)[1:-1, 1:-1]
            rs, cs = ty * C, tx * C
            hh = h[:G.shape[0] - rs, :G.shape[1] - cs]
            G[rs:rs + hh.shape[0], cs:cs + hh.shape[1]] = hh
        d = G - np.round(np.clip(box, 0, None) / q) * q
        upm = d > 0.6
        down = int((d < -0.6).sum())
        rr, cc = np.nonzero(upm)
        rise = d[upm]
        disp = kd0.query(np.c_[e0 + cc * sp, n0 - rr * sp])[0] if kd0 is not None and len(rr) else np.zeros(0)
        P = np.pad(G, 1, constant_values=np.nan)
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", RuntimeWarning)
            nb = np.nanmax(np.stack([P[1 + di:1 + di + G.shape[0], 1 + dj:1 + dj + G.shape[1]]
                                     for di in (-1, 0, 1) for dj in (-1, 0, 1) if di or dj]), axis=0)
        spike = G[upm] - nb[upm]
        r_med, r_p99, r_max = (float(np.median(rise)), float(np.percentile(rise, 99)), float(rise.max())) if len(rise) else (0.0, 0.0, 0.0)
        s_med, s_max = (float(np.nanmedian(spike)), float(np.nanmax(spike))) if len(spike) else (0.0, 0.0)
        dmax = float(disp.max()) if len(disp) else 0.0
        print(f"   exact max: raise {r_max:.2f} m, spike {s_max:.2f} m") if "--exact" in sys.argv else None
        print(f"{L:>2d} ({sp:>3d} m) {len(rise):>9d} {r_med:>18.0f} / {r_p99:>4.0f} / {r_max:>4.0f} m {dmax:>13.0f} m {s_med:>21.0f} / {s_max:>4.0f} m")
        lim = COARSE_BOUNDS[L]
        if len(rise) > len(pts) or down:
            bad.append(f"3: level {L}: {len(rise)} raised, {down} lowered")
        if r_max > lim["raise"]:
            bad.append(f"3: level {L}: a raise of {r_max:.0f} m over the box mean (bound {lim['raise']} m)")
        if dmax > 0.71 * sp:
            bad.append(f"3: level {L}: a raised vertex {dmax:.0f} m from its summit (bound {0.71 * sp:.0f} m)")
        if s_max > lim["spike"]:
            bad.append(f"3: level {L}: a vertex {s_max:.0f} m above all its neighbours (bound {lim['spike']} m)")
    print("\nFAILED:\n  " + "\n  ".join(bad) if bad else "\npeaks OK")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
