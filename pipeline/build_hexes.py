"""Build the Swiss Civ Map hex grid from the raw public sources in data/raw/.

Usage: uv run python pipeline/build_hexes.py [--hex 2000]

Writes public/data/hexes.json (columnar per-hex values), public/data/world.json
(civs, cities, rail edges, resources, wonders) and public/data/meta.json (sources,
thresholds, sanity checks). Every number is derived from a source listed in SOURCES.md.

Method: everything is first put on one 100 m LV95 grid (the hectare grid that STATPOP and
Arealstatistik already use), then aggregated to pointy-top hexes with bincount.
"""
from __future__ import annotations

import argparse
import datetime as dt
import gzip
import json
import math
import re
import warnings
import xml.etree.ElementTree as ET
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import pyogrio
import rasterio
import shapely
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.warp import Resampling, reproject
from dem import open_dem  # the aligned relief grids (refuses a stale read)
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra

warnings.filterwarnings("ignore", message=".*Measured.*")
ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
X = RAW / "x"
OUT = ROOT / "public" / "data"

# 100 m analysis grid covering all 26 cantons (snapped to the hectare grid)
XMIN, XMAX, YMIN, YMAX = 2485000, 2834000, 1075000, 1296000
CELL = 100
W, H = (XMAX - XMIN) // CELL, (YMAX - YMIN) // CELL
TRANSFORM = from_origin(XMIN, YMAX, CELL, CELL)
CELL_KM2 = (CELL / 1000) ** 2

TLM = X / "swisstlmregio_2026.gpkg" / "swissTLMRegio_Product_LV95.gpkg"
BND = X / "swissboundaries3d_2026-01.gpkg" / "swissBOUNDARIES3D_1_5_LV95_LN02.gpkg"

TERRAIN = ["lake", "glacier", "mountain", "hills", "forest", "grassland", "plains", "vineyard", "urban", "marsh"]
# Thresholds for terrain classification (applied in priority order, first match wins).
THRESHOLDS = {
    "lake": "lake_frac >= 0.5",
    "glacier": "glacier_frac >= 0.35",
    "urban": "settlement share (Arealstatistik classes 1-5) >= 0.40 or population density >= 2500/km²",
    "mountain": "mean elevation >= 1900 m, or rock+scree (TLMRegio) >= 0.40, or mean slope >= 27°",
    "marsh": "marsh (TLMRegio Sumpf) >= 0.20",
    "vineyard": "orchard/vineyard/horticulture share (Arealstatistik class 6) >= 0.15, or TLMRegio Reben+Obstanlage >= 0.20",
    "forest": "forest share (Arealstatistik classes 10-12) >= 0.50",
    "hills": "mean slope >= 12°",
    "plains": "arable share (Arealstatistik class 7) >= 0.30",
    "grassland": "otherwise (meadows, pastures, alpine pastures)",
}
AS_GROUPS = {  # NOAS04 17-class standard nomenclature -> grouped share columns
    "lu_settlement": [1, 2, 3, 4, 5],
    "lu_orchard_vine": [6],
    "lu_arable": [7],
    "lu_meadow": [8],
    "lu_alpine": [9],
    "lu_forest": [10, 11, 12],
    "lu_water": [13, 14],
    "lu_unprod_veg": [15],
    "lu_bare": [16],
    "lu_glacier": [17],
}
LANG = {1: "de", 2: "fr", 3: "it", 4: "rm"}


# ---------------------------------------------------------------- hex math
class HexGrid:
    """Pointy-top axial hex grid in LV95 metres. d = flat-to-flat width (m)."""

    def __init__(self, d: float, x0: float = 2600000.0, y0: float = 1200000.0):
        self.d, self.R, self.x0, self.y0 = d, d / math.sqrt(3), x0, y0

    def center(self, q, r):
        return self.x0 + self.d * (q + r / 2.0), self.y0 + 1.5 * self.R * r

    def locate(self, x, y):
        x, y = np.asarray(x, float), np.asarray(y, float)
        rf = (y - self.y0) / (1.5 * self.R)
        qf = (x - self.x0) / self.d - rf / 2.0
        sf = -qf - rf
        q, r, s = np.round(qf), np.round(rf), np.round(sf)
        dq, dr, ds = np.abs(q - qf), np.abs(r - rf), np.abs(s - sf)
        fix_q = (dq > dr) & (dq > ds)
        fix_r = ~fix_q & (dr > ds)
        q = np.where(fix_q, -r - s, q)
        r = np.where(fix_r, -q - s, r)
        return q.astype(np.int32), r.astype(np.int32)


def key(q, r):
    return (np.asarray(q, np.int64) + 10000) * 20000 + (np.asarray(r, np.int64) + 10000)


# ---------------------------------------------------------------- helpers
def rast(geoms, values, dtype="int32", all_touched=False, fill=0):
    shapes = [(g, int(v)) for g, v in zip(geoms, values) if g is not None and not g.is_empty]
    return rasterize(shapes, out_shape=(H, W), transform=TRANSFORM, fill=fill, dtype=dtype, all_touched=all_touched)


def warp_to_grid(path, resampling, band=1):
    with rasterio.open(path) as src:
        dst = np.full((H, W), np.nan, np.float32)
        src_arr = src.read(band).astype(np.float32)
        nod = src.nodata
        if nod is not None:
            src_arr[(src_arr == nod) | (np.abs(src_arr) > 1e30)] = np.nan
        reproject(src_arr, dst, src_transform=src.transform, src_crs=src.crs or "EPSG:2056", dst_transform=TRANSFORM,
                  dst_crs="EPSG:2056", resampling=resampling, src_nodata=np.nan, dst_nodata=np.nan)
    return dst


def cell_of(x, y):
    """Cell (row, col) of LV95 coordinates; returns flat index or -1 when outside the grid."""
    col = np.floor((np.asarray(x, float) - XMIN) / CELL).astype(np.int64)
    row = np.floor((YMAX - np.asarray(y, float)) / CELL).astype(np.int64)
    ok = (col >= 0) & (col < W) & (row >= 0) & (row < H)
    return np.where(ok, row * W + col, -1)


def ival(v):
    """int or None for NaN/None."""
    return None if v is None or (isinstance(v, float) and not np.isfinite(v)) or pd.isna(v) else int(round(float(v)))


def rnd(a, nd=1):
    a = np.asarray(a, float)
    out = np.round(a, nd)
    return [None if not np.isfinite(v) else (int(v) if nd == 0 else float(v)) for v in out]


def hex_mode(hex_of_cell, values, valid, n_hex):
    """Most frequent non-zero value per hex (ties -> smallest value). Returns (mode, count)."""
    m = valid & (values != 0) & (hex_of_cell >= 0)
    df = pd.DataFrame({"h": hex_of_cell[m], "v": values[m]})
    c = df.value_counts().reset_index(name="n").sort_values(["h", "n", "v"], ascending=[True, False, True])
    c = c.drop_duplicates("h")
    mode = np.zeros(n_hex, values.dtype)
    cnt = np.zeros(n_hex, np.int64)
    mode[c.h.values] = c.v.values
    cnt[c.h.values] = c.n.values
    return mode, cnt


def sample_lines(geoms, step=100.0):
    """Densify lines and return (coords Nx2, line index N)."""
    g = shapely.segmentize(shapely.force_2d(np.asarray(geoms)), step)
    parts, idx = shapely.get_parts(g, return_index=True)
    coords, pidx = shapely.get_coordinates(parts, return_index=True)
    return coords, idx[pidx], pidx  # coords, source line index, part index


# ---------------------------------------------------------------- fine grid (pass 3 step 6)
# The ~500 m hexes shown when zoomed in: the same per-hex aggregates as the 2 km grid, re-computed from the 100 m source
# rasters and hectare data (not the 2 km values stretched). Written as typed columns in 20 km tiles, gzip, loaded by the
# viewer only for the area in view. (name, numpy dtype, scale, null value)
FINE_COLS = [
    ("q", "<i2", 1, None), ("r", "<i2", 1, None), ("area_km2", "<u2", 1000, 65535), ("canton", "u1", 1, None),
    ("gem", "<u2", 1, None), ("gem_land", "<u2", 1, None), ("edge", "u1", 1, None),
    ("elev", "<i2", 1, -32768), ("elev_max", "<i2", 1, -32768), ("elev_min", "<i2", 1, -32768), ("slope", "<u2", 10, 65535),
    ("lake", "u1", 100, 255), ("glacier", "u1", 100, 255), ("rock", "u1", 100, 255), ("marsh", "u1", 100, 255), ("vine_tlm", "u1", 100, 255),
    ("lu_settlement", "u1", 100, 255), ("lu_orchard_vine", "u1", 100, 255), ("lu_arable", "u1", 100, 255), ("lu_meadow", "u1", 100, 255),
    ("lu_alpine", "u1", 100, 255), ("lu_forest", "u1", 100, 255), ("lu_water", "u1", 100, 255), ("lu_unprod_veg", "u1", 100, 255),
    ("lu_bare", "u1", 100, 255), ("lu_glacier", "u1", 100, 255), ("lu_vineyard", "u1", 100, 255), ("as25", "u1", 100, 255),
    ("pop", "<u4", 1, None), ("pop2020", "<u4", 1, None), ("lang", "u1", 1, None), ("mont", "u1", 1, None),
    ("jobs", "<u4", 1, 4294967295), ("jobs_s1", "<u4", 1, 4294967295), ("jobs_s2", "<u4", 1, 4294967295), ("jobs_s3", "<u4", 1, 4294967295),
    ("temp", "<i2", 10, -32768), ("precip", "<u2", 1, 65535), ("sun", "u1", 1, 255), ("foehn", "<u2", 10, 65535),
    ("agri", "u1", 1, None), ("terrain", "u1", 1, None),
]
FINE_TILE_KM = 20


def write_fine(H_: dict, grid, hex_d: float, out: Path, log) -> None:
    out.mkdir(parents=True, exist_ok=True)
    for f in out.glob("*.bin"):
        f.unlink()
    n = len(H_["q"])
    cx, cy = grid.center(np.array(H_["q"], float), np.array(H_["r"], float))
    tx = np.floor((cx - 2480000) / (FINE_TILE_KM * 1000)).astype(int)
    ty = np.floor((cy - 1070000) / (FINE_TILE_KM * 1000)).astype(int)
    cols = []
    arrays = {}
    for name, dtp, scale, null in FINE_COLS:
        v = np.array([np.nan if x is None else float(x) for x in H_[name]])
        a = np.round(v * scale)
        if null is not None:
            a = np.where(np.isfinite(a), a, null)
        else:
            assert np.isfinite(a).all(), name
        info = np.iinfo(np.dtype(dtp))
        assert a.min() >= info.min and a.max() <= info.max, (name, a.min(), a.max())
        arrays[name] = a.astype(dtp)
        cols.append({"name": name, "type": np.dtype(dtp).name, "scale": scale, "null": null})
    tiles = {}
    for key in sorted(set(zip(tx.tolist(), ty.tolist()))):
        sel = np.flatnonzero((tx == key[0]) & (ty == key[1]))
        buf = np.array([len(sel)], "<u4").tobytes() + b"".join(arrays[c["name"]][sel].tobytes() for c in cols)
        (out / f"{key[0]}_{key[1]}.bin").write_bytes(gzip.compress(buf, 9, mtime=0))
        tiles[f"{key[0]}_{key[1]}"] = int(len(sel))
    size = sum(f.stat().st_size for f in out.glob("*.bin"))
    (out / "index.json").write_text(json.dumps({
        "hexSize": hex_d, "origin": [grid.x0, grid.y0], "count": n, "tileKm": FINE_TILE_KM, "tileOrigin": [2480000, 1070000],
        "qr": [int(min(H_["q"])), int(max(H_["q"])), int(min(H_["r"])), int(max(H_["r"]))],
        "cols": cols, "tiles": tiles, "bytes": size,
        "source": "same aggregates as public/data/hexes.json, re-computed on a finer hex grid from the 100 m sources (pipeline/build_hexes.py --fine)",
    }, separators=(",", ":")))
    log("fine grid", n, "hexes", len(tiles), "tiles", round(size / 1e6, 2), "MB")


# ---------------------------------------------------------------- main build
def main(hex_d: float, fine: bool = False) -> None:
    t0 = dt.datetime.now()
    log = lambda *a: print(f"[{(dt.datetime.now() - t0).seconds:4d}s]", *a, flush=True)  # noqa: E731
    grid = HexGrid(hex_d)
    checks: dict[str, object] = {}

    # ---- boundaries (cantons + Gemeinden), defines the domain
    cant = gpd.read_file(BND, layer="tlm_kantonsgebiet")
    gem = gpd.read_file(BND, layer="tlm_hoheitsgebiet")
    canton_r = rast(cant.geometry, cant.kantonsnummer, "uint8")
    gem_r = rast(gem.geometry, gem.bfs_nummer, "int32")
    domain = canton_r > 0
    log("rasterized boundaries", int(domain.sum()), "domain cells")

    # cell centres -> hex
    cols, rows = np.meshgrid(np.arange(W), np.arange(H))
    cx = XMIN + (cols + 0.5) * CELL
    cy = YMAX - (rows + 0.5) * CELL
    hq, hr = grid.locate(cx.ravel(), cy.ravel())
    del cols, rows, cx, cy
    k_all = key(hq, hr)
    dom = domain.ravel()
    uk, inv = np.unique(k_all[dom], return_inverse=True)
    n = len(uk)
    hex_of_cell = np.full(H * W, -1, np.int64)
    hex_of_cell[np.flatnonzero(dom)] = inv
    hq_u = (uk // 20000 - 10000).astype(np.int32)
    hr_u = (uk % 20000 - 10000).astype(np.int32)
    key_to_hex = pd.Series(np.arange(n), index=uk)
    cells = np.bincount(inv, minlength=n)
    log("hexes", n)

    def hex_of_xy(x, y):
        q, r = grid.locate(x, y)
        return key_to_hex.reindex(key(q, r)).fillna(-1).astype(np.int64).values

    def hmean(arr, valid=None):
        a = arr.ravel()
        m = dom & np.isfinite(a) if valid is None else dom & valid.ravel() & np.isfinite(a)
        s = np.bincount(hex_of_cell[m], weights=a[m], minlength=n)
        c = np.bincount(hex_of_cell[m], minlength=n)
        with np.errstate(invalid="ignore", divide="ignore"):
            return np.where(c > 0, s / c, np.nan)

    def hfrac(mask):
        m = dom & mask.ravel()
        return np.bincount(hex_of_cell[m], minlength=n) / cells

    H_ = {}  # output columns
    H_["q"], H_["r"] = hq_u.tolist(), hr_u.tolist()
    H_["area_km2"] = rnd(cells * CELL_KM2, 2)

    canton_mode, _ = hex_mode(hex_of_cell, canton_r.ravel(), dom, n)
    gem_mode, _ = hex_mode(hex_of_cell, gem_r.ravel(), dom, n)
    H_["canton"] = canton_mode.astype(int).tolist()
    H_["gem"] = gem_mode.astype(int).tolist()
    # the main land Gemeinde: lake areas without a Gemeinde (codes 9000+, e.g. 9051 Zürichsee) left out, so a shore hex
    # belongs to its town (time slider census years per Gemeinde, step c3 review); hexes of open water keep their code
    gr = gem_r.ravel()
    land_mode, _ = hex_mode(hex_of_cell, np.where(gr >= 9000, 0, gr), dom, n)
    H_["gem_land"] = np.where(land_mode > 0, land_mode, gem_mode).astype(int).tolist()
    full_cells = 3 * math.sqrt(3) / 2 * grid.R ** 2 / CELL ** 2
    H_["edge"] = (cells < 0.9 * full_cells).astype(int).tolist()  # hex partly outside Switzerland

    # ---- elevation + slope (swissALTIRegio, 100 m)
    with open_dem(RAW / "swissaltiregio_100m.tif") as src:
        win = rasterio.windows.from_bounds(XMIN, YMIN, XMAX, YMAX, src.transform)
        dem = src.read(1, window=win).astype(np.float32)
        dem[(dem > 1e30) | (dem < -1000)] = np.nan
    assert dem.shape == (H, W), dem.shape
    gy, gx = np.gradient(dem, CELL)
    slope = np.degrees(np.arctan(np.hypot(gx, gy)))
    H_["elev"] = rnd(hmean(dem), 0)
    m = dom & np.isfinite(dem.ravel())
    emax = np.full(n, -np.inf)
    np.maximum.at(emax, hex_of_cell[m], dem.ravel()[m])
    emin = np.full(n, np.inf)
    np.minimum.at(emin, hex_of_cell[m], dem.ravel()[m])
    H_["elev_max"], H_["elev_min"] = rnd(emax, 0), rnd(emin, 0)
    slope_h = hmean(slope)
    H_["slope"] = rnd(slope_h, 1)
    log("elevation done")

    # ---- TLMRegio lakes + landcover
    lakes = gpd.read_file(TLM, layer="tlmregio_hydrography_lake")
    lake_r = rast(lakes.geometry, np.ones(len(lakes)), "uint8")
    lc = gpd.read_file(TLM, layer="tlmregio_landcover_landcover")
    lc_classes = ["Siedl", "Stadtzentr", "Wald", "Fels", "Geroell", "See", "Stausee", "Gletscher", "Sumpf", "Obstanlage", "Reben"]
    lc_code = lc.objval.map({c: i + 1 for i, c in enumerate(lc_classes)}).fillna(0)
    lc_r = rast(lc.geometry, lc_code, "uint8")
    lcf = {c: hfrac(lc_r == i + 1) for i, c in enumerate(lc_classes)}
    lake_frac = hfrac((lake_r > 0) | (lc_r == 6) | (lc_r == 7))
    glacier_frac = lcf["Gletscher"]
    H_["lake"] = rnd(lake_frac, 2)
    H_["glacier"] = rnd(glacier_frac, 2)
    H_["rock"] = rnd(lcf["Fels"] + lcf["Geroell"], 2)
    H_["marsh"] = rnd(lcf["Sumpf"], 2)
    H_["vine_tlm"] = rnd(lcf["Reben"] + lcf["Obstanlage"], 2)
    log("landcover done")

    # ---- Arealstatistik (latest survey per hectare)
    asd = pd.read_csv(next((X / "arealstatistik-zeitreihe.csv").glob("*.csv")), sep=";",
                      usecols=["E_COORD", "N_COORD", "AS18_17", "AS25_17", "AS18_72", "AS25_72"])
    as_latest = asd.AS25_17.fillna(asd.AS18_17).astype(int)
    # vineyards alone: NOAS04 base category 39 "Rebbauflächen / Vineyards" (code from the official layer
    # ch.bfs.arealstatistik on api3.geo.admin.ch); the 17-class group 6 also holds orchards and horticulture
    as72_latest = asd.AS25_72.fillna(asd.AS18_72).astype(int)
    is25 = asd.AS25_17.notna().values
    ah = hex_of_xy(asd.E_COORD.values + 50, asd.N_COORD.values + 50)
    ok = ah >= 0
    as_cnt = np.bincount(ah[ok], minlength=n).astype(float)
    with np.errstate(invalid="ignore", divide="ignore"):
        for name, cls in AS_GROUPS.items():
            mm = ok & np.isin(as_latest.values, cls)
            H_[name] = rnd(np.bincount(ah[mm], minlength=n) / as_cnt, 2)
        as25_share = np.bincount(ah[ok & is25], minlength=n) / as_cnt
        H_["lu_vineyard"] = rnd(np.bincount(ah[ok & (as72_latest.values == 39)], minlength=n) / as_cnt, 3)
    H_["as25"] = rnd(as25_share, 2)
    lu = {k: np.array([np.nan if v is None else v for v in H_[k]]) for k in AS_GROUPS}
    nat_shares = {k: round(float(np.isin(as_latest.values, v).mean()), 4) for k, v in AS_GROUPS.items()}
    checks["arealstatistik_national_shares"] = nat_shares
    checks["arealstatistik_points"] = int(len(asd))
    checks["arealstatistik_vineyard_hectares"] = int((as72_latest.values == 39).sum())
    checks["arealstatistik_points_outside_domain"] = int((~ok).sum())
    del asd
    log("arealstatistik done")

    # ---- population (STATPOP 2025 hectare)
    ha = pd.read_parquet(RAW / "statpop_2025_ha.parquet", columns=["E_KOORD", "N_KOORD", "BBTOT", "NOLOC"])
    gmde = pd.read_parquet(RAW / "statpop_2025_gmde.parquet", columns=["GDENR", "BBTOT"])
    ph = hex_of_xy(ha.E_KOORD.values + 50, ha.N_KOORD.values + 50)
    pop = np.bincount(ph[ph >= 0], weights=ha.BBTOT.values[ph >= 0], minlength=n)
    H_["pop"] = pop.astype(int).tolist()
    checks["statpop_hectare_sum"] = int(ha.BBTOT.sum())
    checks["statpop_hectare_rows"] = int(len(ha))
    checks["statpop_hectare_noloc_rows"] = int((ha.NOLOC != 0).sum())
    checks["statpop_gemeinde_sum"] = int(gmde.BBTOT.sum())
    checks["pop_on_hexes"] = int(pop.sum())
    checks["pop_hectares_outside_hexes"] = int((ph < 0).sum())
    # Gemeinde of each hectare (2026 boundaries), used to distribute STATENT jobs
    ha_cell = cell_of(ha.E_KOORD.values + 50, ha.N_KOORD.values + 50)
    ha_gem = np.where(ha_cell >= 0, gem_r.ravel()[np.clip(ha_cell, 0, None)], 0)
    log("population done", int(pop.sum()))

    # ---- communes register: language region etc.
    comm = pd.read_csv(RAW / "bfs_communes_levels_2026-01-01.csv")
    lang_of = dict(zip(comm.BfsCode, comm.SPRGEB2020))
    mont_of = dict(zip(comm.BfsCode, comm.MONT2019))
    H_["lang"] = [int(lang_of.get(g, 0)) for g in gem_mode]
    # language region of each populated hectare -> population-weighted mix per hex is overkill; we keep majority Gemeinde
    H_["mont"] = [int(mont_of.get(g, 0)) for g in gem_mode]

    # ---- jobs (STATENT, latest year) distributed within Gemeinde by resident share
    js = json.loads((RAW / "statent_gemeinde.json").read_text())
    dims = js["id"]
    sizes = js["size"]
    vals = np.array([np.nan if v is None else v for v in js["value"]], float).reshape(sizes)
    gem_codes = list(js["dimension"]["Gemeinde"]["category"]["index"].keys())
    gem_codes = sorted(gem_codes, key=lambda c: js["dimension"]["Gemeinde"]["category"]["index"][c])
    sect_idx = js["dimension"]["Wirtschaftssektor"]["category"]["index"]
    unit_idx = js["dimension"]["Beobachtungseinheit"]["category"]["index"]
    year = list(js["dimension"]["Jahr"]["category"]["index"].keys())[0]
    assert dims == ["Jahr", "Gemeinde", "Wirtschaftssektor", "Beobachtungseinheit"], dims
    jt = pd.DataFrame({
        "code": [int(c) for c in gem_codes],
        "jobs": vals[0, :, sect_idx["999"], unit_idx["2"]],
        "fte": vals[0, :, sect_idx["999"], unit_idx["5"]],
        "workplaces": vals[0, :, sect_idx["999"], unit_idx["1"]],
        "s1": vals[0, :, sect_idx["1"], unit_idx["2"]],
        "s2": vals[0, :, sect_idx["2"], unit_idx["2"]],
        "s3": vals[0, :, sect_idx["3"], unit_idx["2"]],
    })
    ch_total = jt[jt.code == 99999].iloc[0]
    jt = jt[jt.code != 99999].fillna(0)
    mut = pd.read_csv(RAW / "bfs_mutations_2024_2026.csv")
    remap = {int(a): int(b) for a, b in zip(mut.InitialCode, mut.TerminalCode) if a != b}
    jt["code26"] = jt.code.map(lambda c: remap.get(c, c))
    jt26 = jt.groupby("code26")[["jobs", "fte", "workplaces", "s1", "s2", "s3"]].sum()
    known = set(gem.bfs_nummer.astype(int))
    unmatched = sorted(set(jt26.index) - known)
    checks["statent_year"] = year
    checks["statent_jobs_total_CH"] = float(ch_total.jobs)
    checks["statent_jobs_sum_gemeinden"] = float(jt.jobs.sum())
    checks["statent_unmatched_gemeinden_2026"] = unmatched
    # weights: resident hectares per Gemeinde; fallback = domain cells of the Gemeinde
    ok = (ph >= 0) & (ha_gem > 0)
    wdf = pd.DataFrame({"h": ph[ok], "g": ha_gem[ok], "w": ha.BBTOT.values[ok]}).groupby(["g", "h"]).w.sum().reset_index()
    gsum = wdf.groupby("g").w.transform("sum")
    wdf["share"] = wdf.w / gsum
    nopop = sorted(set(jt26.index[jt26.jobs > 0]) - set(wdf.g))
    if nopop:
        m = dom & np.isin(gem_r.ravel(), nopop)
        a = pd.DataFrame({"g": gem_r.ravel()[m], "h": hex_of_cell[m]}).value_counts().rename("w").reset_index()
        a["share"] = a.w / a.groupby("g").w.transform("sum")
        wdf = pd.concat([wdf, a])
    wdf = wdf.merge(jt26, left_on="g", right_index=True, how="inner")
    jobs_cols = {}
    for c in ["jobs", "fte", "s1", "s2", "s3"]:
        jobs_cols[c] = np.bincount(wdf.h.values.astype(int), weights=(wdf[c] * wdf.share).values, minlength=n)
    H_["jobs"] = rnd(jobs_cols["jobs"], 0)
    H_["jobs_s1"], H_["jobs_s2"], H_["jobs_s3"] = (rnd(jobs_cols[s], 0) for s in ("s1", "s2", "s3"))
    checks["jobs_on_hexes"] = round(float(jobs_cols["jobs"].sum()))
    log("jobs done", checks["jobs_on_hexes"])

    # ---- climate normals 1991-2020 (MeteoSwiss, 1 km) and Föhn (FOEN, 25 m)
    for var, col, nd in [("tnormy9120", "temp", 1), ("rnormy9120", "precip", 0), ("snormy9120", "sun", 0)]:
        arr = warp_to_grid(RAW / f"climate_{var}.tif", Resampling.bilinear)
        H_[col] = rnd(hmean(arr), nd)
    foehn = warp_to_grid(RAW / "wald-foehnhaeufigkeit_jahr.tif", Resampling.average)
    H_["foehn"] = rnd(hmean(foehn), 1)
    log("climate done")

    # ---- agricultural climate suitability (FOAG)
    agri = gpd.read_file(next((X / "klimaeignung-kulturland.gdb").glob("*.gdb")))
    agri = agri[agri.KU_CODE.isin([1, 3, 9, 11])]
    agri_r = rast(agri.geometry, agri.KU_CODE, "uint8")
    agri_mode, _ = hex_mode(hex_of_cell, agri_r.ravel(), dom, n)
    agri_rank = {1: 4, 3: 3, 9: 2, 11: 1}  # sehr günstig .. ungeeignet
    H_["agri"] = [agri_rank.get(int(v), 0) for v in agri_mode]

    # ---- terrain classification
    pop_density = pop / np.maximum(cells * CELL_KM2, 1e-9)
    elev_h = hmean(dem)
    nz = lambda a: np.nan_to_num(a, nan=0.0)  # noqa: E731
    terrain = np.full(n, TERRAIN.index("grassland"), np.int8)
    rules = [
        ("plains", nz(lu["lu_arable"]) >= 0.30),
        ("hills", nz(slope_h) >= 12),
        ("forest", nz(lu["lu_forest"]) >= 0.50),
        ("vineyard", (nz(lu["lu_orchard_vine"]) >= 0.15) | ((lcf["Reben"] + lcf["Obstanlage"]) >= 0.20)),
        ("marsh", lcf["Sumpf"] >= 0.20),
        ("mountain", (nz(elev_h) >= 1900) | ((lcf["Fels"] + lcf["Geroell"]) >= 0.40) | (nz(slope_h) >= 27)),
        ("urban", (nz(lu["lu_settlement"]) >= 0.40) | (pop_density >= 2500)),
        ("glacier", glacier_frac >= 0.35),
        ("lake", lake_frac >= 0.5),
    ]  # applied lowest priority first, so later rules override
    for name, mask in rules:
        terrain[mask] = TERRAIN.index(name)
    H_["terrain"] = terrain.astype(int).tolist()
    checks["terrain_counts"] = {TERRAIN[i]: int((terrain == i).sum()) for i in range(len(TERRAIN))}
    log("terrain", checks["terrain_counts"])
    if fine:  # the fine grid needs only these per-hex aggregates (no names, cities, rail, energy, wonders)
        # residents 2020 on the same grid (STATPOP 2020 hectares, #28): the growth lens works on 500 m tiles too
        h20 = pd.read_parquet(RAW / "hist" / "statpop_2020_ha.parquet", columns=["E_KOORD", "N_KOORD", "BBTOT"])
        p20h = hex_of_xy(h20.E_KOORD.values + 50, h20.N_KOORD.values + 50)
        H_["pop2020"] = np.bincount(p20h[p20h >= 0], weights=h20.BBTOT.values[p20h >= 0], minlength=n).astype(int).tolist()
        write_fine(H_, grid, hex_d, ROOT / "public" / "fine", log)
        return

    # ---- place names (swissNAMES3D): largest populated place per hex, highest peak per hex
    names = pd.read_csv(X / "swissnames3d_2026.csv" / "swissNAMES3D_PKT.csv", sep=";",
                        usecols=["NAME", "STATUS", "SPRACHCODE", "NAMENGRUPPE_UUID", "OBJEKTART", "HOEHE", "EINWOHNERKATEGORIE", "E", "N"],
                        dtype=str)
    names = names[names.STATUS == "offiziell"]
    for c in ("E", "N", "HOEHE"):
        names[c] = pd.to_numeric(names[c], errors="coerce")

    def ew_rank(s):
        m = re.match(r"[<>]?\s*([\d']+)", str(s))
        return int(m.group(1).replace("'", "")) if m else -1

    orte = names[names.OBJEKTART == "Ort"].copy()
    orte["rank"] = orte.EINWOHNERKATEGORIE.map(ew_rank)
    # bilingual places: join names that share a NAMENGRUPPE (e.g. Biel/Bienne)
    grp = orte.dropna(subset=["NAMENGRUPPE_UUID"]).groupby("NAMENGRUPPE_UUID").NAME.agg(lambda s: " / ".join(dict.fromkeys(s)))
    orte["label"] = orte.NAMENGRUPPE_UUID.map(grp).fillna(orte.NAME)
    orte = orte.drop_duplicates(subset=["label", "E", "N"])
    orte["h"] = hex_of_xy(orte.E.values, orte.N.values)
    orte = orte[orte.h >= 0].sort_values(["h", "rank"], ascending=[True, False])
    best = orte.drop_duplicates("h")
    place = [""] * n
    for h, lab in zip(best.h.values, best.label.values):
        place[int(h)] = lab
    peaks = names[names.OBJEKTART.isin(["Hauptgipfel", "Gipfel", "Alpiner Gipfel"])].copy()
    peaks["h"] = hex_of_xy(peaks.E.values, peaks.N.values)
    peaks = peaks[peaks.h >= 0].sort_values(["h", "HOEHE"], ascending=[True, False]).drop_duplicates("h")
    peak = [""] * n
    peak_h = [None] * n
    for h, nm, z in zip(peaks.h.values, peaks.NAME.values, peaks.HOEHE.values):
        peak[int(h)], peak_h[int(h)] = nm, (int(round(z)) if np.isfinite(z) else None)
    H_["place"], H_["peak"], H_["peak_z"] = place, peak, peak_h
    log("names done")

    # ---- Gemeinde table + cities
    gem_attr = gem[gem.objektart == "Gemeindegebiet"][["bfs_nummer", "name", "kantonsnummer"]].drop_duplicates("bfs_nummer")
    gem_attr["bfs_nummer"] = gem_attr.bfs_nummer.astype(int)
    gm = gmde.assign(g26=gmde.GDENR.astype(int).map(lambda c: remap.get(c, c))).groupby("g26").BBTOT.sum()
    gpop = {int(g): int(v) for g, v in gm.items()}
    checks["statpop_gemeinden_remapped_2026"] = sorted(int(c) for c in gmde.GDENR if int(c) in remap)
    checks["statpop_gemeinden_not_in_boundaries"] = sorted(set(gpop) - set(gem_attr.bfs_nummer))
    hp = pd.DataFrame({"g": ha_gem[ok], "h": ph[ok], "p": ha.BBTOT.values[ok]}).groupby(["g", "h"]).p.sum().reset_index()
    city_hex = hp.sort_values(["g", "p"], ascending=[True, False]).drop_duplicates("g").set_index("g").h
    caps = pd.read_csv(RAW / "wikidata_canton_capitals.csv")
    canton_num = {"ZH": 1, "BE": 2, "LU": 3, "UR": 4, "SZ": 5, "OW": 6, "NW": 7, "GL": 8, "ZG": 9, "FR": 10, "SO": 11, "BS": 12, "BL": 13,
                  "SH": 14, "AR": 15, "AI": 16, "SG": 17, "GR": 18, "AG": 19, "TG": 20, "TI": 21, "VD": 22, "VS": 23, "NE": 24, "GE": 25, "JU": 26}
    capital_bfs = {}
    for _, row in caps.iterrows():
        kt = canton_num[row.code.split("-")[1]]
        bfs = row.bfs
        if pd.isna(bfs):  # Wikidata item without P771: match the capital's label to a Gemeinde name of that canton
            cand = gem_attr[(gem_attr.kantonsnummer == kt) & (gem_attr.name == row.capLabel)]
            bfs = int(cand.bfs_nummer.iloc[0]) if len(cand) else None
        if bfs is not None:
            capital_bfs[int(bfs)] = kt
    checks["capitals_found"] = len(capital_bfs)
    checks["capital_cantons_covered"] = len(set(capital_bfs.values()))
    cities = []
    for g, nm, kt in gem_attr[["bfs_nummer", "name", "kantonsnummer"]].itertuples(index=False):
        if g not in city_hex.index:
            continue
        cities.append({"bfs": int(g), "name": nm, "canton": int(kt), "pop": int(gpop.get(g, 0)), "hex": int(city_hex[g]),
                       "capital": int(g in capital_bfs), "federal": int(g == 351),
                       "jobs": int(jt26.jobs.get(g, 0)), "lang": int(lang_of.get(g, 0))})
    cities.sort(key=lambda c: -c["pop"])
    bern = next(c for c in cities if c["bfs"] == 351)
    checks["bern_hex"] = bern["hex"]
    checks["bern_federal_capital"] = bern["federal"] == 1 and bern["capital"] == 1
    H_["city"] = [0] * n
    for c in cities:
        if H_["city"][c["hex"]] == 0:
            H_["city"][c["hex"]] = c["bfs"]
    log("cities", len(cities))

    # ---- energy: all production plants (SFOE), aggregated per hex (no addresses exported)
    ep = pd.read_csv(X / "elektrizitaetsproduktionsanlagen.csv" / "ElectricityProductionPlant.csv",
                     usecols=["xtf_id", "Municipality", "Canton", "TotalPower", "SubCategory", "_x", "_y"])
    cat = {"subcat_1": "hydro", "subcat_2": "solar", "subcat_3": "wind", "subcat_4": "biomass", "subcat_6": "nuclear"}
    ep["kind"] = ep.SubCategory.map(cat).fillna("other")
    ep["h"] = -1
    loc = ep._x.notna() & ep._y.notna()
    ep.loc[loc, "h"] = hex_of_xy(ep.loc[loc, "_x"].values, ep.loc[loc, "_y"].values)
    # plants without coordinates: locate by their Municipality field (Gemeinde name, else swissNAMES3D place) in the same canton
    gem_hex = {}
    for g, nm, kt in gem_attr[["bfs_nummer", "name", "kantonsnummer"]].itertuples(index=False):
        if g in city_hex.index:
            gem_hex[(nm, kt)] = int(city_hex[g])
    ort_kt = orte.assign(kt=[int(canton_mode[h]) for h in orte.h]).drop_duplicates(["NAME", "kt"])
    ort_hex = {(nm, kt): int(h) for nm, kt, h in zip(ort_kt.NAME, ort_kt.kt, ort_kt.h)}
    ep["kt"] = ep.Canton.map(canton_num)
    fb = ~loc
    via = [gem_hex.get((m, k), ort_hex.get((m, k), -1)) for m, k in zip(ep.Municipality[fb], ep.kt[fb])]
    ep.loc[fb, "h"] = via
    checks["elec_plants_located_by_municipality"] = int((np.array(via) >= 0).sum())
    checks["elec_plants_unlocated_kw"] = float(ep.TotalPower[ep.h < 0].sum())
    checks["elec_plants"] = int(len(ep))
    checks["elec_plants_without_coords"] = int((~loc).sum())
    checks["elec_plants_without_coords_kw"] = float(ep.loc[~loc, "TotalPower"].sum())
    checks["elec_kw_total"] = float(ep.TotalPower.sum())
    checks["elec_kw_by_kind"] = ep.groupby("kind").TotalPower.sum().round().to_dict()
    for k in ["hydro", "solar", "wind", "biomass", "nuclear", "other"]:
        mm = (ep.h >= 0) & (ep.kind == k)
        H_[f"kw_{k}"] = rnd(np.bincount(ep.h[mm].astype(int), weights=ep.TotalPower[mm], minlength=n), 0)
    mm = (ep.h >= 0) & (ep.kind == "solar")
    H_["n_solar"] = np.bincount(ep.h[mm].astype(int), minlength=n).tolist()
    canton_kw = ep.assign(kt=ep.Canton.map(canton_num)).groupby(["kt", "kind"]).TotalPower.sum()

    hyd = gpd.read_file(RAW / "statistik-wasserkraftanlagen.gpkg", layer="HydropowerPlant")
    spec = pyogrio.read_dataframe(RAW / "statistik-wasserkraftanlagen.gpkg", layer="TechnicalSpecification", read_geometry=False)
    spec = spec.sort_values("Year").drop_duplicates("hydropowerPlantR", keep="last")
    hyd = hyd.merge(spec[["hydropowerPlantR", "PerformanceGeneratorMaximum", "ProductionExpected", "OperationalStatusCode"]],
                    left_on="WASTANumber", right_on="hydropowerPlantR", how="left")
    hyd["h"] = hex_of_xy(hyd.geometry.x.values, hyd.geometry.y.values)
    hydro = [{"name": r.Name, "hex": int(r.h), "mw": round(float(r.PerformanceGeneratorMaximum or 0), 1),
              "gwh": round(float(r.ProductionExpected or 0), 1), "type": r.TypeCode, "since": int(r.BeginningOfOperation) if pd.notna(r.BeginningOfOperation) else None}
             for r in hyd.itertuples() if r.h >= 0]
    checks["hydro_plants"] = len(hydro)
    checks["hydro_mw_total"] = round(sum(p["mw"] for p in hydro))
    checks["hydro_gwh_expected_total"] = round(sum(p["gwh"] for p in hydro))
    nuc = gpd.read_file(RAW / "kernkraftwerke.gpkg", layer="NuclearPowerPlant")
    reac = pyogrio.read_dataframe(RAW / "kernkraftwerke.gpkg", layer="NuclearPowerReactor", read_geometry=False)
    phase = pyogrio.read_dataframe(RAW / "kernkraftwerke.gpkg", layer="PhaseOfLifeCatalogue", read_geometry=False)
    phase_en = dict(zip(phase.PhaseOfLifeID, phase.EN))
    nuc["h"] = hex_of_xy(nuc.geometry.x.values, nuc.geometry.y.values)
    nuclear = []
    for r in nuc.itertuples():
        rs = reac[reac.nuclearPowerPlantR1 == r.PlantID]
        nuclear.append({"name": r.Name, "hex": int(r.h), "mw_net": int(rs.NetElectricalOutput.sum()),
                        "reactors": [{"name": x.Name, "mw_net": int(x.NetElectricalOutput), "phase": phase_en.get(x.PhaseOfLife, x.PhaseOfLife)} for x in rs.itertuples()]})
    log("energy done")

    # ---- cableways (FOT federal licence) + winter lifts (swisstopo)
    cw = gpd.read_file(RAW / "seilbahnen-bundeskonzession_de.gpkg", layer="Seilbahnstrecke")
    anl = pyogrio.read_dataframe(RAW / "seilbahnen-bundeskonzession_de.gpkg", layer="Anlage", read_geometry=False)
    cw = cw.merge(anl[["xtf_id", "AnlageName", "Bahntyp", "Fahrzeugtyp"]], left_on="rAnlage", right_on="xtf_id", how="left", suffixes=("", "_a"))
    mid = shapely.line_interpolate_point(shapely.force_2d(cw.geometry.values), 0.5, normalized=True)
    cw["h"] = hex_of_xy(shapely.get_x(mid), shapely.get_y(mid))
    H_["n_cableway"] = np.bincount(cw.h[cw.h >= 0].astype(int), minlength=n).tolist()
    cableways = [{"name": r.AnlageName, "type": r.Fahrzeugtyp, "len": ival(r.LaengeSchief), "dz": ival(r.Hoehendifferenz), "hex": int(r.h)}
                 for r in cw.itertuples() if r.h >= 0]
    win_ = gpd.read_file(RAW / "bahnen-winter.gpkg")
    mid = shapely.line_interpolate_point(shapely.force_2d(win_.geometry.values), 0.5, normalized=True)
    wh = hex_of_xy(shapely.get_x(mid), shapely.get_y(mid))
    H_["n_skilift"] = np.bincount(wh[(wh >= 0) & win_.type.isin(["skilift", "chairlift"]).values], minlength=n).tolist()
    checks["cableways_federal"] = len(cableways)
    checks["winter_lifts"] = int(len(win_))
    log("cableways done")

    # ---- protected areas / wonders (polygons) -> per-hex dominant feature index
    def poly_layer(gdf, name_col, label):
        gdf = gdf.to_crs(2056).reset_index(drop=True)
        r_ = rast(gdf.geometry, np.arange(1, len(gdf) + 1), "int32", all_touched=True)
        mode, cnt = hex_mode(hex_of_cell, r_.ravel(), dom, n)
        frac = hfrac(r_ > 0)
        names_ = [str(v) for v in gdf[name_col].fillna("")]
        checks[f"{label}_features"] = int(len(gdf))
        checks[f"{label}_hexes"] = int((mode > 0).sum())
        return mode.astype(int), frac, names_

    unesco_c = gpd.read_file(RAW / "unesco-weltkulturerbe.gpkg")
    checks["unesco_c_buffer_zones_excluded"] = int((~unesco_c.type_en.str.lower().str.contains("property")).sum())
    unesco_c = unesco_c[unesco_c.type_en.str.lower().str.contains("property")]
    unesco_c["label"] = unesco_c.name_en.fillna(unesco_c.bgdi_name)
    unesco_n = gpd.read_file(next((X / "unesco-weltnaturerbe.shp").glob("*.shp")))
    npark = gpd.read_file(next((X / "nationalpark.shp").glob("*.shp")))
    npark["label"] = "Swiss National Park"
    bln = gpd.read_file(next((X / "bln.shp").glob("*.shp")))
    ibex = gpd.read_file(next((X / "steinbockkolonien.shp").glob("N2026*.shp")))
    wonders_tables = {}
    for col, gdf, nc in [("unesco_c", unesco_c, "label"), ("unesco_n", unesco_n, "Name"), ("npark", npark, "label"),
                         ("bln", bln, "Name"), ("ibex", ibex, "Name")]:
        mode, frac, nm = poly_layer(gdf, nc, col)
        H_[col] = mode.tolist()
        wonders_tables[col] = nm
    log("protected areas done")

    # ---- cultural property of national importance (BABS KGS inventory, INTERLIS xtf)
    xtf = next((X / "kulturgueter.xtf").glob("ID65*.xtf"))
    ns = "{http://www.interlis.ch/INTERLIS2.3}"
    kgs = []
    for _, el in ET.iterparse(xtf):
        if el.tag == f"{ns}KGS_PBC_V2_2.KGS_Inventar.KGS_Objekt":
            c1, c2 = el.find(f".//{ns}C1"), el.find(f".//{ns}C2")
            if c1 is not None:
                kgs.append({"x": float(c1.text), "y": float(c2.text), "cat": (el.findtext(f"{ns}KGS_Kategorie") or ""),
                            "name": el.findtext(f"{ns}Beschreibung") or "", "gem": el.findtext(f"{ns}Gemeinde") or "",
                            "art": (el.find(f"{ns}Objektart//{ns}Reference").get("REF") if el.find(f"{ns}Objektart//{ns}Reference") is not None else "")})
            el.clear()
    kg = pd.DataFrame(kgs)
    checks["kgs_objects"] = int(len(kg))
    checks["kgs_categories"] = kg.cat.value_counts().to_dict()
    kg["h"] = hex_of_xy(kg.x.values, kg.y.values)
    kg = kg[kg.h >= 0]
    H_["n_kgs"] = np.bincount(kg.h.astype(int), minlength=n).tolist()
    kgs_by_hex = {int(h): g.name.tolist()[:6] for h, g in kg.groupby("h")}
    log("kgs done", len(kg))

    # ---- rail network: TLMRegio track geometry -> hex edges; GTFS trips/day routed on it; ARE load
    rail = gpd.read_file(TLM, layer="tlmregio_transportation_railway")
    rail = rail[rail.objval.isin(["NS_Bahn", "SS_Bahn", "MS_Bahn", "NS_BahnAuto", "SS_BahnAuto", "Standseilbahn"])].reset_index(drop=True)
    gauge = rail.objval.map({"NS_Bahn": 1, "NS_BahnAuto": 1, "SS_Bahn": 2, "SS_BahnAuto": 2, "MS_Bahn": 3, "Standseilbahn": 4}).values
    coords, li, pi = sample_lines(rail.geometry.values, 100.0)
    hh = hex_of_xy(coords[:, 0], coords[:, 1])
    same_part = pi[1:] == pi[:-1]
    a, b = hh[:-1], hh[1:]
    em = same_part & (a >= 0) & (b >= 0) & (a != b)
    e = pd.DataFrame({"a": np.minimum(a[em], b[em]), "b": np.maximum(a[em], b[em]), "gauge": gauge[li[1:][em]]})
    edges = e.groupby(["a", "b"]).gauge.min().reset_index()
    # only keep edges between neighbouring hexes (sampling is 100 m so jumps are rare)
    dq = hq_u[edges.a] - hq_u[edges.b]
    dr = hr_u[edges.a] - hr_u[edges.b]
    adj = (np.abs(dq) + np.abs(dr) + np.abs(dq + dr)) == 2
    edges = edges[adj].reset_index(drop=True)
    rail_hex = np.zeros(n, np.int8)
    rail_hex[np.unique(np.r_[edges.a, edges.b])] = 1
    H_["rail"] = rail_hex.tolist()
    log("rail edges", len(edges))

    stops = pd.read_parquet(RAW / "interim" / "rail_stops.parquet")
    pairs = pd.read_parquet(RAW / "interim" / "rail_pairs.parquet")
    stops["h"] = hex_of_xy(stops.x.values, stops.y.values)
    stops = stops[stops.h >= 0]
    dep = np.bincount(stops.h.astype(int), weights=stops.departures, minlength=n)
    H_["trains"] = rnd(dep, 0)
    st_best = stops.sort_values(["h", "departures"], ascending=[True, False]).drop_duplicates("h")
    H_["station"] = [""] * n
    for h, nm in zip(st_best.h.values, st_best.name.values):
        H_["station"][int(h)] = nm
    checks["rail_stations_in_ch"] = int(len(stops))
    checks["rail_departures_total"] = int(stops.departures.sum())
    # snap stop hexes onto the rail graph (nearest rail hex within 2 rings)
    nodes = np.flatnonzero(rail_hex)
    node_idx = -np.ones(n, np.int64)
    node_idx[nodes] = np.arange(len(nodes))
    cxh, cyh = grid.center(hq_u.astype(float), hr_u.astype(float))

    def snap(h):
        if node_idx[h] >= 0:
            return node_idx[h]
        d2 = (cxh[nodes] - cxh[h]) ** 2 + (cyh[nodes] - cyh[h]) ** 2
        j = int(np.argmin(d2))
        return j if d2[j] <= (2.2 * hex_d) ** 2 else -1

    stop_node = {sid: snap(int(h)) for sid, h in zip(stops.stop_id, stops.h)}
    pairs["na"] = pairs.a.map(stop_node)
    pairs["nb"] = pairs.b.map(stop_node)
    in_ch = pairs.na.notna() & pairs.nb.notna()
    checks["gtfs_pair_trips_total"] = int(pairs.trips.sum())
    checks["gtfs_pair_trips_crossborder_or_abroad"] = int(pairs.trips[~in_ch].sum())
    pairs = pairs[in_ch]
    checks["gtfs_pair_trips_stop_off_rail_graph"] = int(pairs.trips[(pairs.na < 0) | (pairs.nb < 0)].sum())
    checks["gtfs_pair_trips_same_hex"] = int(pairs.trips[(pairs.na >= 0) & (pairs.na == pairs.nb)].sum())
    routable = pairs[(pairs.na >= 0) & (pairs.nb >= 0) & (pairs.na != pairs.nb)]
    g = coo_matrix((np.ones(len(edges)), (node_idx[edges.a], node_idx[edges.b])), shape=(len(nodes), len(nodes))).tocsr()
    origins = np.unique(routable.na.astype(int))
    dist, pred = dijkstra(g, directed=False, indices=origins, return_predecessors=True)
    orow = {o: i for i, o in enumerate(origins)}
    edge_id = {(int(x), int(y)): i for i, (x, y) in enumerate(zip(node_idx[edges.a], node_idx[edges.b]))}
    trips_e = np.zeros(len(edges))
    routed, unrouted = 0, 0
    for na_, nb_, t in zip(routable.na.astype(int), routable.nb.astype(int), routable.trips):
        i = orow[na_]
        if not np.isfinite(dist[i, nb_]) or dist[i, nb_] > 60:  # unreachable or absurd detour (> 120 km)
            unrouted += t
            continue
        cur = nb_
        while cur != na_:
            p = pred[i, cur]
            trips_e[edge_id[(min(p, cur), max(p, cur))]] += t
            cur = p
        routed += t
    checks["gtfs_pair_trips_routed"] = int(routed)
    checks["gtfs_pair_trips_unreachable_on_graph"] = int(unrouted)
    # ARE passenger load (average weekday passengers) per edge = max over samples on that edge
    are = gpd.read_file(RAW / "belastung-personenverkehr-bahn.gpkg")
    coords, li, pi = sample_lines(are.geometry.values, 100.0)
    hh = hex_of_xy(coords[:, 0], coords[:, 1])
    a, b = hh[:-1], hh[1:]
    em = (pi[1:] == pi[:-1]) & (a >= 0) & (b >= 0) & (a != b)
    ld = pd.DataFrame({"a": np.minimum(a[em], b[em]), "b": np.maximum(a[em], b[em]), "dwv": are.DWV_OEV.values[li[1:][em]]})
    ld = ld.groupby(["a", "b"]).dwv.max()
    edges["trips"] = np.round(trips_e).astype(int)
    edges = edges.merge(ld.rename("load").reset_index(), on=["a", "b"], how="left")
    rail_edges = [[int(r.a), int(r.b), int(r.gauge), int(r.trips), None if pd.isna(r.load) else int(r.load)] for r in edges.itertuples()]
    checks["rail_edges"] = len(rail_edges)
    checks["rail_edges_with_trips"] = int((edges.trips > 0).sum())
    checks["rail_edges_with_are_load"] = int(edges.load.notna().sum())
    log("rail done")

    # ---- civs: canton totals
    comm_names = comm.drop_duplicates("CantonId").set_index("CantonId").Canton.to_dict()
    gem_kt = dict(zip(gem_attr.bfs_nummer, gem_attr.kantonsnummer))
    canton_pop = pd.Series(gpop).groupby(lambda g: gem_kt.get(g, 0)).sum()
    jt26k = jt26.assign(kt=[gem_kt.get(g, 0) for g in jt26.index]).groupby("kt").sum()
    pop_lang = pd.DataFrame({"g": list(gpop), "p": list(gpop.values())})
    pop_lang["kt"] = pop_lang.g.map(gem_kt)
    pop_lang["lang"] = pop_lang.g.map(lang_of)
    terr = np.array(H_["terrain"])
    civs = []
    for kt in range(1, 27):
        cr = cant[cant.kantonsnummer == kt].iloc[0]
        hexes_k = canton_mode == kt
        cap = [c for c in cities if c["capital"] and c["canton"] == kt]
        lm = pop_lang[pop_lang.kt == kt].groupby("lang").p.sum()
        civs.append({
            "id": kt, "abbr": [k for k, v in canton_num.items() if v == kt][0], "name": comm_names[kt],
            "pop": int(canton_pop.get(kt, 0)), "area_km2": round(float(cr.kantonsflaeche) / 100, 1) if pd.notna(cr.kantonsflaeche) else None,
            "jobs": int(jt26k.jobs.get(kt, 0)), "jobs_s1": int(jt26k.s1.get(kt, 0)), "jobs_s2": int(jt26k.s2.get(kt, 0)), "jobs_s3": int(jt26k.s3.get(kt, 0)),
            "hexes": int(hexes_k.sum()),
            "terrain": {TERRAIN[i]: int(((terr == i) & hexes_k).sum()) for i in range(len(TERRAIN))},
            "kw": {k: round(float(canton_kw.get((kt, k), 0))) for k in ["hydro", "solar", "wind", "biomass", "nuclear", "other"]},
            "lang_pop": {LANG.get(int(l), str(l)): int(p) for l, p in lm.items()},
            "capitals": [c["name"] for c in cap],
        })
    checks["cantons"] = len(civs)
    checks["canton_pop_sum"] = int(sum(c["pop"] for c in civs))

    # ---- sanity checks on lakes
    def hex_at(x, y):
        return int(hex_of_xy([x], [y])[0])
    lake_probe = {"Lac Léman": (2537000, 1147000), "Bodensee": (2738000, 1278000), "Lac de Neuchâtel": (2552000, 1193000),
                  "Zürichsee": (2690000, 1235000), "Lago Maggiore": (2706000, 1111000), "Vierwaldstättersee": (2675000, 1206000),
                  "Lago di Lugano": (2719000, 1094000)}
    lake_idx = np.flatnonzero(terr == TERRAIN.index("lake"))
    checks["lake_probes"] = {}
    for k, (px, py) in lake_probe.items():
        d = np.hypot(cxh[lake_idx] - px, cyh[lake_idx] - py)
        j = int(np.argmin(d))
        checks["lake_probes"][k] = {"nearest_lake_hex": int(lake_idx[j]), "km": round(float(d[j]) / 1000, 2),
                                   "lake_frac": H_["lake"][int(lake_idx[j])], "ok": bool(d[j] <= 3000)}
    for k, v in checks["lake_probes"].items():
        log("lake", k, v)

    # ---- write
    OUT.mkdir(parents=True, exist_ok=True)
    hexes = {"hexSize": hex_d, "origin": [grid.x0, grid.y0], "count": n, "cols": H_}
    (OUT / "hexes.json").write_text(json.dumps(hexes, ensure_ascii=False, separators=(",", ":")))
    world = {
        "terrainClasses": TERRAIN, "civs": civs, "cities": cities, "railEdges": rail_edges,
        "hydro": sorted(hydro, key=lambda p: -p["mw"]), "nuclear": nuclear, "cableways": cableways,
        "wonderNames": wonders_tables, "kgsByHex": kgs_by_hex,
        "gemeinden": {int(g): nm for g, nm in zip(gem.bfs_nummer, gem.name)},
    }
    (OUT / "world.json").write_text(json.dumps(world, ensure_ascii=False, separators=(",", ":")))
    from credits import parse_almanac, parse_credits, source_files  # same folder
    credits = parse_credits(ROOT)
    meta = {
        "built": dt.datetime.now(dt.UTC).isoformat(timespec="seconds"), "hexSizeM": hex_d, "hexAreaKm2": round(3 * math.sqrt(3) / 2 * grid.R ** 2 / 1e6, 3),
        "crs": "EPSG:2056 (LV95)", "gtfsDay": (RAW / "interim" / "gtfs_day.txt").read_text().strip(),
        "terrainThresholds": THRESHOLDS, "checks": checks, "credits": credits, "almanac": parse_almanac(ROOT),
        "sourceFiles": source_files(ROOT),
    }
    (OUT / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1, default=str))
    for f in ("hexes.json", "world.json", "meta.json"):
        log(f, round((OUT / f).stat().st_size / 1e6, 2), "MB")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--hex", type=float, default=2000.0, help="hex flat-to-flat width in metres")
    ap.add_argument("--fine", action="store_true", help="write the zoomed-in fine grid (public/fine/, use with --hex 500)")
    a = ap.parse_args()
    main(a.hex, a.fine)
