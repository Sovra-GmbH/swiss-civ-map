"""Relief alignment check: the swissALTIRegio grids in data/raw against swisstopo references that do not use them.

Usage: uv run python pipeline/check_relief.py [--compare OLD_50M.tif]
       uv run python pipeline/check_relief.py --negative   (self-test: grids moved by 2.5 m / 5 m must fail)

  A  swisstopo height service (api3.geo.admin.ch/rest/services/height) at 320 points, half on slopes > 18 deg
  B  swissALTI3D 2 m tiles, box-averaged onto the same 50 m cells, 6 areas of 3 x 3 km
  C  swissNAMES3D summits: offset of the grid's local maximum from each named summit point
  D  the 100 m hex grid against swissALTI3D hectare means (the tiles of B)

For A, B and D the shift of the grid content that matches the reference best is searched in 2.5 m steps over +-40 m
(+-60 m for D), then refined in 0.5 m steps. A correctly placed grid fits best at (0, 0). Exit code 1 if a best fit is
further off than 1 m (B, D: exact references), 2.5 m (A: point heights of a finer model) or 5 m (C: summits on a 5 m
search lattice).
Network: about 320 small requests and 54 swissALTI3D tiles (~60 MB) on the first run, cached in
data/raw/interim/relief_check/ afterwards. Up to 28 Nov 2026 the grids were read through the COG overviews and fitted
best at +20 m E, -20 m N (50 m) and +35 m E, -35 m N (100 m); see SOURCES.md "Relief alignment".
"""
from __future__ import annotations

import csv
import json
import sys
import time
from pathlib import Path

import numpy as np
import rasterio
import requests
from scipy import ndimage

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
CACHE = RAW / "interim" / "relief_check"
UA = {"User-Agent": "swiss-civ-map-pipeline (relief alignment check)"}
SHIFTS = np.arange(-40, 40.1, 2.5)
AREAS = {"Matterhorn": (2617, 1091), "Zermatt slopes": (2624, 1096), "Eiger": (2642, 1158), "Lauterbrunnen": (2635, 1160),
         "Pilatus": (2661, 1203), "Saentis": (2744, 1234)}


class Grid:
    def __init__(self, path: Path):
        with rasterio.open(path) as s:
            self.a = s.read(1).astype(np.float64)
            self.t = s.transform
        self.a[(self.a > 1e30) | (self.a < -1000)] = np.nan
        self.step = self.t.a

    def at(self, e, n):
        c = (np.asarray(e, float) - self.t.c) / self.step - 0.5
        r = (self.t.f - np.asarray(n, float)) / self.step - 0.5
        return ndimage.map_coordinates(self.a, [r, c], order=1, mode="nearest")


def fit(g: Grid, e, n, ref, shifts=SHIFTS):
    """(mean |grid - ref| at zero shift, best mean, dx, dy): grid sampled at P + (dx, dy) against ref at P. Coarse search
    over `shifts`, then 0.5 m steps within one coarse step of the best."""
    ok = np.isfinite(ref)
    e, n, ref = e[ok], n[ok], ref[ok]

    def search(xs, ys, best):
        for dy in ys:
            for dx in xs:
                m = float(np.nanmean(np.abs(g.at(e + dx, n + dy) - ref)))
                if m < best[0]:
                    best = (m, float(dx), float(dy))
        return best

    best = search(shifts, shifts, (np.inf, 0.0, 0.0))
    st = float(shifts[1] - shifts[0])
    best = search(best[1] + np.arange(-st, st + 0.01, 0.5), best[2] + np.arange(-st, st + 0.01, 0.5), best)
    return float(np.nanmean(np.abs(g.at(e, n) - ref))), *best


def height_points(rng):
    hexes = json.loads((ROOT / "public/data/hexes.json").read_text())
    C, d = hexes["cols"], hexes["hexSize"]
    R = d / 3 ** 0.5
    idx = np.array([i for i in range(len(C["q"])) if not C["edge"][i] and C["elev"][i] is not None])
    steep = idx[np.array([(C["slope"][i] or 0) > 18 for i in idx])]
    pick = np.concatenate([rng.choice(idx, 160, replace=False), rng.choice(steep, 160, replace=False)])
    pe = hexes["origin"][0] + d * (np.array(C["q"])[pick] + np.array(C["r"])[pick] / 2) + rng.uniform(-600, 600, len(pick))
    pn = hexes["origin"][1] + 1.5 * R * np.array(C["r"])[pick] + rng.uniform(-600, 600, len(pick))
    pe, pn = np.round(pe), np.round(pn)
    cf = CACHE / "height_service.json"
    cache = json.loads(cf.read_text()) if cf.exists() else {}
    s = requests.Session()
    for e, n in zip(pe, pn):
        k = f"{int(e)},{int(n)}"
        if k in cache:
            continue
        for attempt in range(4):
            try:
                r = s.get("https://api3.geo.admin.ch/rest/services/height", params={"easting": int(e), "northing": int(n), "sr": 2056}, headers=UA, timeout=30)
                r.raise_for_status()
                cache[k] = float(r.json()["height"])
                break
            except Exception as ex:  # noqa: BLE001
                print("  height service", k, ex, file=sys.stderr)
                time.sleep(2 + 3 * attempt)
        time.sleep(0.12)
    cf.write_text(json.dumps(cache))
    return pe, pn, np.array([cache.get(f"{int(e)},{int(n)}", np.nan) for e, n in zip(pe, pn)])


def alti3d_mosaics():
    """{area: (E west, N north, 1500 x 1500 heights at 2 m)} for the nearest 3 x 3 block of listed swissALTI3D tiles."""
    man = json.loads((ROOT / "public/terrain/alti3d.json").read_text())
    tile_year = {k: int(y) for y, ks in man["years"].items() for k in ks}
    complete = lambda e0, n0: all((e0 + i) * 10000 + n0 + j in tile_year for j in (1, 0, -1) for i in (-1, 0, 1))  # noqa: E731
    out = {}
    for area, (ae, an) in AREAS.items():
        cand = sorted((de * de + dn * dn, ae + de, an + dn) for de in range(-6, 7) for dn in range(-6, 7) if complete(ae + de, an + dn))
        if not cand:
            continue
        _, e0, n0 = cand[0]
        mos = np.full((1500, 1500), np.nan)
        for k, (e, n) in enumerate((e0 + i, n0 + j) for j in (1, 0, -1) for i in (-1, 0, 1)):
            y = tile_year[e * 10000 + n]
            f = CACHE / f"alti3d_{y}_{e}-{n}.npy"
            if not f.exists():
                url = man["url"].replace("{y}", str(y)).replace("{e}", str(e)).replace("{n}", str(n))
                with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"), rasterio.open("/vsicurl/" + url) as src:
                    assert src.res == (2.0, 2.0) and src.transform.c == e * 1000 and src.transform.f == (n + 1) * 1000
                    np.save(f, src.read(1).astype(np.float32))  # full resolution: no out_shape, no overviews
            a = np.load(f).astype(np.float64)
            a[(a < -1000) | (a > 1e30)] = np.nan
            rr, cc = divmod(k, 3)
            mos[rr * 500:(rr + 1) * 500, cc * 500:(cc + 1) * 500] = a
        out[f"{area} ({e0}/{n0})"] = ((e0 - 1) * 1000, (n0 + 2) * 1000, mos)
    return out


def main() -> int:
    args = sys.argv[1:]
    from dem import tagged

    for f in ("swissaltiregio_50m.tif", "swissaltiregio_100m.tif"):
        if not tagged(RAW / f):
            print(f"{f}: not the aligned full-resolution read (rerun pipeline/fetch.py dem); checking it anyway")
    grids = {"50 m": Grid(RAW / "swissaltiregio_50m.tif")}
    if "--compare" in args:
        grids["compare"] = Grid(Path(args[args.index("--compare") + 1]))
    CACHE.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(20261128)
    bad = []

    def judge(test, name, dx, dy, tol):
        if name == "50 m" and (abs(dx) > tol or abs(dy) > tol):
            bad.append(f"{test}: best fit at dx {dx:+.1f}, dy {dy:+.1f}")

    pe, pn, ref = height_points(rng)
    print(f"A  swisstopo height service: {int(np.isfinite(ref).sum())} points (half on slopes > 18 deg)")
    for name, g in grids.items():
        m0, mb, dx, dy = fit(g, pe, pn, ref)
        judge("A", name, dx, dy, 2.5)
        print(f"   {name:8s} mean |d| {m0:6.2f} m at zero shift; best {mb:6.2f} m at dx {dx:+5.1f} E, dy {dy:+5.1f} N")

    mos = alti3d_mosaics()
    print(f"B  swissALTI3D 2 m box-averaged onto the 50 m cells ({len(mos)} areas of 3 x 3 km)")
    w = np.r_[0.5, np.ones(24), 0.5]  # a 50 m cell [c-25, c+25] in 2 m pixels (edges on even metres)
    ww = w[:, None] * w[None, :] / 625.0
    hect = []
    for area, (E_w, N_n, m) in mos.items():
        ce = np.arange(E_w + 100, E_w + 2950, 50)
        cn = np.arange(N_n - 100, N_n - 2950, -50)
        ref50 = np.array([[np.sum(ww * m[int((N_n - (nc + 25)) / 2):int((N_n - (nc + 25)) / 2) + 26, int((ec - 25 - E_w) / 2):int((ec - 25 - E_w) / 2) + 26])
                           for ec in ce] for nc in cn])
        E2, N2 = np.meshgrid(ce, cn)
        sub = np.indices(m.shape)[:, ::5, ::5]
        pe2, pn2, pz = E_w + 1 + 2 * sub[1].ravel(), N_n - 1 - 2 * sub[0].ravel(), m[::5, ::5].ravel()
        for name, g in grids.items():
            m0, mb, dx, dy = fit(g, E2.ravel(), N2.ravel(), ref50.ravel())
            judge("B " + area, name, dx, dy, 1.0)
            dp = np.abs(g.at(pe2, pn2) - pz)
            print(f"   {area:28s} {name:8s} mean |d| {m0:6.2f} m at zero shift; best {mb:5.2f} m at dx {dx:+5.1f}, dy {dy:+5.1f}"
                  f" | surface vs 2 m points: median {np.nanmedian(dp):5.1f} m, p95 {np.nanpercentile(dp, 95):5.1f} m, max {np.nanmax(dp):6.1f} m")
        hb = m.reshape(30, 50, 30, 50).mean(axis=(1, 3))  # the 30 x 30 hectares of the 3 km block (50 x 50 pixels each)
        for r in range(30):
            for c in range(30):
                hect.append((E_w + 100 * c + 50, N_n - 100 * r - 50, hb[r, c]))

    names = []
    with open(RAW / "x/swissnames3d_2026.csv/swissNAMES3D_PKT.csv", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f, delimiter=";"):
            if r["OBJEKTART"] in ("Gipfel", "Hauptgipfel", "Alpiner Gipfel"):
                names.append((float(r["E"]), float(r["N"])))
    off = np.arange(-120, 120.1, 5)
    OX, OY = np.meshgrid(off, off)
    ring = np.hypot(OX, OY) <= 120
    print(f"C  swissNAMES3D: {len(names)} named summits, offset of the grid maximum within 120 m")
    for name, g in grids.items():
        d = []
        for e, n in names:
            v = g.at(e + OX[ring], n + OY[ring])
            if np.all(np.isfinite(v)):
                k = int(np.argmax(v))
                if np.hypot(OX[ring][k], OY[ring][k]) <= 100:  # a maximum on the search rim is not a clear summit
                    d.append((OX[ring][k], OY[ring][k]))
        d = np.array(d)
        mx, my = d.mean(axis=0)
        judge("C", name, mx, my, 5)
        print(f"   {name:8s} {len(d)} summits: mean offset dx {mx:+5.1f} E, dy {my:+5.1f} N (median {np.median(d[:, 0]):+.1f}, {np.median(d[:, 1]):+.1f})")

    g100 = Grid(RAW / "swissaltiregio_100m.tif")
    h = np.array(hect)
    m0, mb, dx, dy = fit(g100, h[:, 0], h[:, 1], h[:, 2], np.arange(-60, 60.1, 5))
    print(f"D  100 m grid vs swissALTI3D hectare means ({len(h)} hectares): mean |d| {m0:5.2f} m at zero shift; best {mb:5.2f} m at dx {dx:+.1f}, dy {dy:+.1f}")
    if abs(dx) > 1 or abs(dy) > 1:
        bad.append(f"D: best fit at dx {dx:+.1f}, dy {dy:+.1f}")

    print("\nFAILED: " + "; ".join(bad) if bad else "\nrelief alignment OK: every best fit within its tolerance of (0, 0)")
    return 1 if bad else 0


def negative() -> int:
    """Self-test: grids moved by 2.5 m (50 m grid) and 5 m (100 m grid) must fail tests B and D."""
    from affine import Affine

    mos = alti3d_mosaics()
    area, (E_w, N_n, m) = next(iter(mos.items()))
    w = np.r_[0.5, np.ones(24), 0.5]
    ww = w[:, None] * w[None, :] / 625.0
    ce, cn = np.arange(E_w + 100, E_w + 2950, 50), np.arange(N_n - 100, N_n - 2950, -50)
    ref = np.array([[np.sum(ww * m[int((N_n - (nc + 25)) / 2):int((N_n - (nc + 25)) / 2) + 26, int((ec - 25 - E_w) / 2):int((ec - 25 - E_w) / 2) + 26])
                     for ec in ce] for nc in cn])
    E2, N2 = np.meshgrid(ce, cn)
    hb = m.reshape(30, 50, 30, 50).mean(axis=(1, 3))
    h = np.array([(E_w + 100 * c + 50, N_n - 100 * r - 50, hb[r, c]) for r in range(30) for c in range(30)])
    caught = []
    for name, path, step, shifts, (dx0, dy0), tol in (("50 m", "swissaltiregio_50m.tif", 50, SHIFTS, (2.5, 0.0), 1.0),
                                                      ("100 m", "swissaltiregio_100m.tif", 100, np.arange(-60, 60.1, 5), (5.0, -5.0), 1.0)):
        g = Grid(RAW / path)
        g.t = Affine(g.t.a, g.t.b, g.t.c + dx0, g.t.d, g.t.e, g.t.f + dy0)
        pts = (E2.ravel(), N2.ravel(), ref.ravel()) if step == 50 else (h[:, 0], h[:, 1], h[:, 2])
        _, _, dx, dy = fit(g, *pts, shifts)
        hit = abs(dx) > tol or abs(dy) > tol
        caught.append(hit)
        print(f"negative test: {name} grid moved ({dx0:+.1f}, {dy0:+.1f}) m -> best fit ({dx:+.1f}, {dy:+.1f}) -> {'FAILS as it must' if hit else 'PASSES (the check is blind)'}")
    return 0 if all(caught) else 1


if __name__ == "__main__":
    sys.exit(negative() if "--negative" in sys.argv else main())
