"""Pass 2 geography draped on the relief: lakes, rivers, roads, real rail track with GTFS trains/day.

Usage: uv run python pipeline/build_geo.py   (after build_hexes.py and fetch.py dem50)

Inputs: swissTLMRegio 2026 (lakes, flowing water, roads, railways), the 50 m swissALTIRegio grid for
heights, public/data/hexes.json + world.json for the hex-level rail routing.

Output: public/geo/geo.json
  lakes:  [[level_m, ring, ring, ...], ...]                 first ring = shore, others = islands
  rivers: [[class, line], ...]                              swissTLMRegio class 4 (largest) .. 7
  roads:  [[kind, line, tunnel], ...]                       1 motorway, 2 expressway, 3 main road; tunnel 1/0
  tunnels: [[kind, name, km, E, N, path], ...]  named rail/road tunnels >= 10 km (swissTLMRegio construct "Tunnel"),
           length from the geometry, (E, N) = middle of the line, path = [E, N, E, N, ...] every ~1 km (polish 9)
  rail runs carry a 6th value: the index of their named tunnel in `tunnels`, or -1
  rail:   [[gauge, trains_per_day, line, ref], ...]         gauge 1 standard, 2 narrow, 3 mixed, 4 funicular;
                                                            ref = index into world.json railEdges the count came from,
                                                            -2 - hex for track inside one hex (busiest touching edge), -1 abroad;
                                                            trains -1 = abroad (not counted)
  ring = [x0, y0, dx, dy, ...]          10 m units relative to E 2600000 / N 1200000 (y = north)
  line = [x0, y0, h0, dx, dy, dh, ...]  same, plus height in metres (DEM 50 m, bilinear)
All coordinates are delta coded. Lines are densified to <= 100 m so they follow the relief.
"""
from __future__ import annotations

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
from dem import open_dem  # the aligned relief grids (refuses a stale read)
from scipy import ndimage

warnings.filterwarnings("ignore", message=".*Measured.*")
ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
X = RAW / "x"
OUT = ROOT / "public" / "geo"
TLM = X / "swisstlmregio_2026.gpkg" / "swissTLMRegio_Product_LV95.gpkg"
BND = X / "swissboundaries3d_2026-01.gpkg" / "swissBOUNDARIES3D_1_5_LV95_LN02.gpkg"
DOMAIN_KM = 15  # lakes are kept up to this far outside Switzerland (the relief fades out beyond)
LINE_KM = 6  # rivers, roads and rail: up to here (lines are not faded, so stop them early)
Q = 10.0  # coordinate step (m)
RAIL_KINDS = {"NS_Bahn": 1, "NS_BahnAuto": 1, "SS_Bahn": 2, "SS_BahnAuto": 2, "MS_Bahn": 3, "Standseilbahn": 4}
ROAD_KINDS = {"Autobahn": 1, "Autob_Ri": 1, "Autostr": 2, "HauptStrAB6": 3, "HauptStrAB4": 3}
T0 = time.time()


def log(*a):
    print(f"[{time.time() - T0:6.1f}s]", *a, flush=True)


class Dem:
    def __init__(self):
        with open_dem(RAW / "swissaltiregio_50m.tif") as src:
            self.a = src.read(1).astype(np.float32)
            self.t = src.transform
        self.a[self.a > 1e30] = np.nan

    def at(self, e, n):
        c = (np.asarray(e) - self.t.c) / self.t.a - 0.5
        r = (np.asarray(n) - self.t.f) / self.t.e - 0.5
        return ndimage.map_coordinates(self.a, [r, c], order=1, mode="nearest")


def enc_ring(xy: np.ndarray) -> list[int]:
    q = np.round((xy - [2600000, 1200000]) / Q).astype(np.int64)
    d = np.diff(q, axis=0, prepend=[[0, 0]])
    return d.ravel().tolist()


def enc_line(xy: np.ndarray, h: np.ndarray) -> list[int]:
    q = np.column_stack([np.round((xy - [2600000, 1200000]) / Q), np.round(h)]).astype(np.int64)
    d = np.diff(q, axis=0, prepend=[[0, 0, 0]])
    return d.ravel().tolist()


def lines_of(geoms, step=100.0):
    """2D LineStrings (multi-parts split), densified to <= step."""
    g = shapely.segmentize(shapely.force_2d(np.asarray(geoms)), step)
    parts, idx = shapely.get_parts(g, return_index=True)
    return parts, idx


def named_tunnels(df: gpd.GeoDataFrame, kind: str, dom) -> list[list]:
    """Named tunnels of at least 10 km (swissTLMRegio construct "Tunnel"): [kind, name, km, E, N of the line middle]."""
    t = df[(df.construct.fillna("") == "Tunnel") & ~df.namn.fillna("N_A").isin(["N_A", "UNK", ""])]
    out = []
    for name, grp in t.groupby("namn"):
        geom = shapely.line_merge(shapely.union_all(shapely.force_2d(grp.geometry.values)))
        lines = list(shapely.get_parts(geom))
        km = sum(g.length for g in lines) / 1000
        if km < 10:
            continue
        main = max(lines, key=lambda g: g.length)
        mid = main.interpolate(0.5, normalized=True)
        if not dom.contains(mid):
            continue
        n = max(2, int(main.length // 1000) + 1)
        path = [round(v) for k in range(n) for v in main.interpolate(k / (n - 1), normalized=True).coords[0][:2]]
        out.append([kind, str(name), round(km, 1), round(mid.x), round(mid.y), path])
    return out


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    cant = gpd.read_file(BND, layer="tlm_kantonsgebiet")
    ch = shapely.union_all(shapely.force_2d(cant.geometry.values))
    dom = ch.buffer(DOMAIN_KM * 1000)
    ldom = ch.buffer(LINE_KM * 1000)
    dem = Dem()
    out: dict[str, list] = {}
    stats: dict[str, object] = {}

    # ---------------------------------------------------------------- lakes
    lakes = gpd.read_file(TLM, layer="tlmregio_hydrography_lake")
    lakes["geometry"] = shapely.force_2d(lakes.geometry.values)
    lakes = lakes[lakes.intersects(dom)].reset_index(drop=True)
    # lake level = median of the 50 m DEM cells inside the lake (the DEM is the water surface there)
    lab = rasterize([(g, i + 1) for i, g in enumerate(lakes.geometry)], out_shape=dem.a.shape, transform=dem.t, fill=0, dtype="int32")
    idx = np.arange(1, len(lakes) + 1)
    med = ndimage.median(dem.a, lab, idx)
    cnt = ndimage.sum_labels(np.ones_like(lab), lab, idx)
    rep = shapely.point_on_surface(lakes.geometry.values)
    small = dem.at(shapely.get_x(rep), shapely.get_y(rep))
    level = np.where(cnt >= 4, med, small)
    # polish item 2: a lake with a swissNAMES3D name point takes that point's height, its published water level (as
    # build_lakelevels.py does for the relief): the flat surface and the flattened shore sit at the same height
    nm = [x for x in json.loads((ROOT / "public" / "data" / "names.json").read_text())["lakes"] if x.get("h") is not None]
    if nm:
        npts = shapely.points([x["e"] for x in nm], [x["n"] for x in nm])
        li, pi = shapely.STRtree(lakes.geometry.values).query(npts, predicate="within")
        for k in np.argsort([-(nm[j].get("km2") or 0) for j in li], kind="stable")[::-1]:  # the largest name wins
            level[pi[k]] = nm[li[k]]["h"]
        log("lakes at a published level", len(set(pi.tolist())))
    out["lakes"] = []
    nv = 0
    for g, lv in zip(lakes.geometry, level):
        g = g.simplify(15)
        for poly in shapely.get_parts(g):
            if poly.is_empty or poly.area < 20000:
                continue
            rings = [np.asarray(poly.exterior.coords)[:-1]] + [np.asarray(r.coords)[:-1] for r in poly.interiors if shapely.Polygon(r).area > 20000]
            nv += sum(len(r) for r in rings)
            out["lakes"].append([int(round(float(lv)))] + [enc_ring(r) for r in rings])
    stats["lakes"] = len(out["lakes"])
    stats["lake_vertices"] = nv
    log("lakes", len(out["lakes"]), nv)

    def drape(parts):
        res = []
        for p in parts:
            xy = np.asarray(p.coords)
            if len(xy) < 2:
                continue
            res.append((xy, dem.at(xy[:, 0], xy[:, 1])))
        return res

    # ---------------------------------------------------------------- rivers
    fw = gpd.read_file(TLM, layer="tlmregio_hydrography_flowingwater", columns=["objval", "klasse", "namn"])
    fw = fw[(fw.objval == "Fluss") & (fw.klasse <= 7)]
    fw = fw[fw.intersects(ldom)].reset_index(drop=True)
    geoms = shapely.intersection(shapely.force_2d(fw.geometry.values), ldom)
    parts, ix = lines_of(geoms)
    out["rivers"] = []
    npts = 0
    for (xy, h), k in zip(drape(parts), fw.klasse.values[ix]):
        out["rivers"].append([int(k), enc_line(xy, h + 2)])
        npts += len(xy)
    stats["river_points"] = npts
    log("rivers", len(out["rivers"]), npts)

    # ---------------------------------------------------------------- roads
    rd = gpd.read_file(TLM, layer="tlmregio_transportation_road", columns=["objval", "construct", "namn"])
    rd = rd[rd.objval.isin(ROAD_KINDS)]
    rd = rd[rd.intersects(ldom)].reset_index(drop=True)
    tunnels = named_tunnels(rd, "road", ldom)
    parts, ix = lines_of(shapely.intersection(shapely.force_2d(rd.geometry.values), ldom))
    road_tun = (rd.construct.fillna("") == "Tunnel").values[ix]
    out["roads"] = []
    npts = 0
    for (xy, h), k, tn in zip(drape(parts), rd.objval.map(ROAD_KINDS).values[ix], road_tun):
        out["roads"].append([int(k), enc_line(xy, h + 3), int(tn)])
        npts += len(xy)
    stats["road_points"] = npts
    log("roads", len(out["roads"]), npts)

    # ---------------------------------------------------------------- rail with trains/day
    hexes = json.loads((ROOT / "public" / "data" / "hexes.json").read_text())
    world = json.loads((ROOT / "public" / "data" / "world.json").read_text())
    d = hexes["hexSize"]
    R = d / math.sqrt(3)
    x0, y0 = hexes["origin"]
    key = lambda q, r: (np.asarray(q, np.int64) + 10000) * 20000 + (np.asarray(r, np.int64) + 10000)  # noqa: E731
    hex_of = pd.Series(np.arange(hexes["count"]), index=key(hexes["cols"]["q"], hexes["cols"]["r"]))

    def locate(x, y):
        rf = (y - y0) / (1.5 * R)
        qf = (x - x0) / d - rf / 2
        sf = -qf - rf
        q, r, s = np.round(qf), np.round(rf), np.round(sf)
        dq, dr, ds = np.abs(q - qf), np.abs(r - rf), np.abs(s - sf)
        fq = (dq > dr) & (dq > ds)
        fr = ~fq & (dr > ds)
        q = np.where(fq, -r - s, q)
        r = np.where(fr, -q - s, r)
        return hex_of.reindex(key(q, r)).fillna(-1).astype(np.int64).values

    trips = {(a, b): t for a, b, _g, t, _l in world["railEdges"]}
    edge_ix = {(a, b): k for k, (a, b, _g, _t, _l) in enumerate(world["railEdges"])}
    incident: dict[int, int] = {}
    for (a, b), t in trips.items():
        incident[a] = max(incident.get(a, 0), t)
        incident[b] = max(incident.get(b, 0), t)
    rl = gpd.read_file(TLM, layer="tlmregio_transportation_railway", columns=["objval", "construct", "namn"])
    rl = rl[rl.objval.isin(RAIL_KINDS)]
    rl = rl[rl.intersects(ldom)].reset_index(drop=True)
    tunnels += named_tunnels(rl, "rail", ldom)
    out["tunnels"] = sorted(tunnels, key=lambda t: -t[2])
    log("tunnels >= 10 km", [(t[1], t[2]) for t in out["tunnels"]])
    parts, ix = lines_of(shapely.intersection(shapely.force_2d(rl.geometry.values), ldom))
    gauges = rl.objval.map(RAIL_KINDS).values[ix]
    rail_tun = (rl.construct.fillna("") == "Tunnel").values[ix]
    tun_ix = {t[1]: k for k, t in enumerate(out["tunnels"]) if t[0] == "rail"}
    rail_tid = np.array([tun_ix.get(nm, -1) if tn else -1 for nm, tn in zip(rl.namn.fillna("").values[ix], rail_tun)])
    out["rail"] = []
    npts = 0
    seg_known = seg_fill = seg_none = 0
    for (xy, h), gauge, tn, tid in zip(drape(parts), gauges, rail_tun, rail_tid):
        hx = locate(xy[:, 0], xy[:, 1])
        a, b = hx[:-1], hx[1:]
        # trains/day of every 100 m piece = the hex edge it crosses (pipeline/build_hexes.py routing)
        tv = np.full(len(a), np.nan)
        ev = np.full(len(a), -1, np.int64)  # which railEdges entry each piece takes its count from (step 2: other years)
        for k in range(len(a)):
            if a[k] >= 0 and b[k] >= 0 and a[k] != b[k]:
                ek = (min(a[k], b[k]), max(a[k], b[k]))
                t = trips.get(ek)
                if t is not None:
                    tv[k] = t
                    ev[k] = edge_ix[ek]
        known = np.isfinite(tv)
        seg_known += int(known.sum())
        if known.any():  # pieces inside one hex take the value of the nearest crossing on the same line
            iv = np.flatnonzero(known)
            near = iv[np.abs(np.arange(len(tv))[:, None] - iv[None, :]).argmin(axis=1)]
            seg_fill += int((~known).sum())
            tv = tv[near]
            ev = ev[near]
        else:  # whole piece inside one hex (sidings, stations): busiest rail edge touching that hex, if any
            hh = hx[hx >= 0]
            if len(hh) == 0:  # entirely abroad: no GTFS service counted there
                seg_none += len(tv)
                t = -1
                ev[:] = -1
            else:
                best = max((int(v) for v in hh), key=lambda v: incident.get(v, 0))
                t = incident.get(best, 0)
                ev[:] = -2 - best  # inside one hex: the busiest edge touching that hex (the same hex in every year)
            tv[:] = t
        # split into runs of equal trains/day
        start = 0
        for k in range(1, len(tv) + 1):
            if k == len(tv) or tv[k] != tv[start] or ev[k] != ev[start]:
                out["rail"].append([int(gauge), int(tv[start]), enc_line(xy[start:k + 1], h[start:k + 1] + 4), int(ev[start]), int(tn), int(tid)])
                start = k
        npts += len(xy)
    stats["rail_points"] = npts
    stats["rail_pieces_on_hex_edge"] = seg_known
    stats["rail_pieces_filled_along_line"] = seg_fill
    stats["rail_pieces_without_edge"] = seg_none
    log("rail", len(out["rail"]), npts, stats)

    out["stats"] = stats
    p = OUT / "geo.json"
    p.write_text(json.dumps(out, separators=(",", ":")))
    log("wrote", p, p.stat().st_size)


if __name__ == "__main__":
    main()
