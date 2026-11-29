"""Pass 2 buildings: swissBUILDINGS3D 3.0 (CityGML) -> simplified extruded footprints for the largest cities.

Usage: uv run python pipeline/build_buildings.py   (after `pipeline/fetch.py buildings`)

Tiles come as CityGML (parsed here as XML) or, for older releases without CityGML (Geneva, Lausanne), as
FileGDB whose Floor/Roof layers are TINs; those are converted with GDAL's ogr2ogr (conda-forge build in
data/raw/gdal-env: `micromamba create -p data/raw/gdal-env -c conda-forge gdal`).

For every building (incl. its building parts) in the downloaded tiles:
  footprint  = union of its GroundSurface polygons (2D), simplified to 0.5 m
  height     = area-weighted mean height of its RoofSurface polygons above the lowest ground point
               (a flat-roof stand-in for the real roof shape; the max roof height is kept for the stats)
Buildings whose footprint centre lies within OUTER x the city circle are written per city (polish 7: the viewer draws
every building inside the circle and thins them out only in the ring beyond it, which the tiles cover with their 1 km
margin). Buildings whose centre lies more than WATER_M inside the water the viewer draws (the lake signed distance of
public/terrain/lakesd.bin, from the 100 m land cover) are left out and counted (`in_water`): they would stand in the
drawn lake.

  public/buildings/index.json      cities: name, bfs, centre (LV95), radius, counts, file size
  public/buildings/<bfs>.bin       gzip of:
      uint32 nBuildings, nRings, nPoints
      uint16 ringsPerBuilding[nBuildings], pointsPerRing[nRings]
      int16  xy[nPoints * 2]       0.5 m units relative to the city centre (first ring = outline)
      uint16 base[nBuildings]      ground height in 0.25 m (50 m DEM at the footprint centre, = the relief mesh)
      uint16 height[nBuildings]    0.1 m
      uint16 eave[nBuildings]      0.1 m  wall top (polish 4)
      uint16 ridge[nBuildings]     0.1 m  roof top (polish 4)
Eave and ridge are computed per footprint part, from the roof surfaces over that part. A part has a pitched roof when at
least 30 % of its roof area is sloped (polygon normal more than ~14 deg from vertical); then eave/ridge = lowest/highest
point of its sloped roof surfaces. Otherwise (flat roofs, also flat roofs at several heights: terraces, podiums, towers)
eave = ridge = the area-weighted mean roof height, drawn flat as before. Roof and wall colours are symbolic.
"""
from __future__ import annotations

import gzip
import json
import math
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
import zipfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
import pyogrio
import rasterio
from dem import open_dem  # the aligned relief grids (refuses a stale read)
import shapely
from scipy import ndimage

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
OUT = ROOT / "public" / "buildings"
sys.path.insert(0, str(Path(__file__).parent))
from fetch import building_cities  # noqa: E402

NS = {"bldg": "http://www.opengis.net/citygml/building/2.0", "gml": "http://www.opengis.net/gml"}
B = "{%s}" % NS["bldg"]
G = "{%s}" % NS["gml"]
T0 = time.time()


def log(*a):
    print(f"[{time.time() - T0:6.1f}s]", *a, flush=True)


def polys(el, surface: str):
    out = []
    for s in el.iter(B + surface):
        for pl in s.iter(G + "posList"):
            v = np.array(pl.text.split(), float).reshape(-1, 3)
            if len(v) >= 4:
                out.append(v)
    return out


def roof_stats(parts: list, roofs: list, gz: float) -> list:
    """Per footprint part: (mean, ridge, eave) heights above ground from the roof surfaces over it (see the docstring)."""
    info = []
    for v in roofs:
        a = shapely.Polygon(v[:, :2]).area if len(v) >= 3 else 0.0
        if a <= 0:
            continue
        x, y, z = v[:, 0], v[:, 1], v[:, 2]
        x1, y1, z1 = np.roll(x, -1), np.roll(y, -1), np.roll(z, -1)
        n = np.array([((y - y1) * (z + z1)).sum(), ((z - z1) * (x + x1)).sum(), ((x - x1) * (y + y1)).sum()])  # Newell
        sloped = abs(n[2]) / (np.linalg.norm(n) or 1.0) < 0.97
        info.append((shapely.Point(float(x.mean()), float(y.mean())), a, float(z.mean()), float(z.min()), float(z.max()), sloped))
    owner = [min(range(len(parts)), key=lambda k: parts[k].distance(r[0])) for r in info]
    out = []
    for k in range(len(parts)):
        own = [r for r, o in zip(info, owner) if o == k]
        if not own:
            out.append(None)
            continue
        A = sum(r[1] for r in own)
        mean = sum(r[1] * r[2] for r in own) / A
        sl = [r for r in own if r[5]]
        if sum(r[1] for r in sl) >= 0.3 * A:
            eave, ridge = min(min(r[3] for r in sl), mean), max(max(r[4] for r in sl), mean)
        else:
            eave = ridge = mean
        out.append((max(0.0, mean - gz), max(0.0, ridge - gz), max(0.0, eave - gz)))
    return out


def parse_tile(path: str) -> list[tuple]:
    """-> [(id, cx, cy, footprint_wkb, ground_z, [(mean_h, ridge_h, eave_h) or None per footprint part])]"""
    res = []
    with zipfile.ZipFile(path) as z:
        name = next(n for n in z.namelist() if n.endswith(".gml"))
        with z.open(name) as f:
            for ev, el in ET.iterparse(f, events=("end",)):
                if el.tag != B + "Building":
                    continue
                gid = el.get(G + "id")
                ground = polys(el, "GroundSurface")
                roofs = polys(el, "RoofSurface")
                el.clear()
                if not roofs:
                    continue
                if ground:
                    gz = min(float(v[:, 2].min()) for v in ground)
                    fp = shapely.union_all([shapely.make_valid(shapely.Polygon(v[:, :2])) for v in ground])
                else:  # no ground surface: roof outline
                    gz = None
                    fp = shapely.union_all([shapely.make_valid(shapely.Polygon(v[:, :2])) for v in roofs])
                fp = shapely.make_valid(fp)
                polys2 = [g for g in shapely.get_parts(fp) if isinstance(g, shapely.Polygon) and g.area > 1]
                if not polys2:
                    continue
                fp = shapely.MultiPolygon(polys2) if len(polys2) > 1 else polys2[0]
                if gz is None:
                    gz = float(min(v[:, 2].min() for v in roofs)) - 3.0  # unknown ground: never used for height alone
                stats = roof_stats(polys2, roofs, gz)
                if not any(stats):
                    continue
                c = fp.centroid
                res.append((gid, c.x, c.y, shapely.to_wkb(fp), gz, stats))
    return res


OGR2OGR = RAW / "gdal-env" / "bin" / "ogr2ogr"  # GDAL CLI (conda-forge, local); pyogrio cannot read TIN layers


def parse_gdb(path: str) -> list[tuple]:
    """Older tiles (FileGDB only): Floor (TIN) = footprint, Roof (TIN) = roof surfaces, joined on UUID."""
    import warnings
    warnings.filterwarnings("ignore")
    gpkg = RAW / "bld_gpkg" / (Path(path).name.replace(".gdb.zip", ".gpkg"))
    gpkg.parent.mkdir(exist_ok=True)
    if not gpkg.exists():
        with zipfile.ZipFile(path) as z:
            gdb = z.namelist()[0].split("/")[0]
        src = f"/vsizip/{path}/{gdb}"
        tmp = gpkg.with_suffix(".tmp.gpkg")
        tmp.unlink(missing_ok=True)
        for lay, opt in (("Floor", []), ("Roof", ["-update"])):
            subprocess.run([str(OGR2OGR), "-f", "GPKG", *opt, str(tmp), src, lay, "-nlt", "MULTIPOLYGON25D", "-nln", lay.lower()], check=True, capture_output=True)
        tmp.rename(gpkg)
    fl = pyogrio.read_dataframe(gpkg, layer="floor", columns=["UUID", "GELAENDEPUNKT", "GESAMTHOEHE"])
    rf = pyogrio.read_dataframe(gpkg, layer="roof", columns=["UUID"])
    acc: dict[str, list[float]] = {}  # roof UUID -> [sum(area*z), sum(area), max z, min z]
    rgeo: dict[str, list] = {}
    r3d: dict[str, list] = {}  # roof UUID -> its triangles (3D), for the per-part roof stats
    for uid, g in zip(rf.UUID, rf.geometry):
        if g is None:
            continue
        for tri in shapely.get_parts(g):
            c = shapely.get_coordinates(tri.exterior, include_z=True)
            if not np.isfinite(c[:, 2]).all():
                continue  # a few roof parts come without heights
            p2 = shapely.Polygon(c[:, :2])
            a = p2.area
            v = acc.setdefault(uid, [0.0, 0.0, -1e9, 1e9])
            v[0] += a * c[:-1, 2].mean(); v[1] += a; v[2] = max(v[2], c[:, 2].max()); v[3] = min(v[3], c[:, 2].min())
            rgeo.setdefault(uid, []).append(p2)
            r3d.setdefault(uid, []).append(c[:-1])
    floor_ids = set(fl.UUID)
    # roofs whose UUID matches no floor (older releases): matched to floors spatially below
    loose = [u for u in acc if u not in floor_ids]
    loose_pt = [shapely.union_all(rgeo[u]).representative_point() for u in loose]
    tree = shapely.STRtree(loose_pt) if loose_pt else None
    res = []
    for uid, gz, gh, g in zip(fl.UUID, fl.GELAENDEPUNKT, fl.GESAMTHOEHE, fl.geometry):
        if g is None:
            continue
        tris = [shapely.Polygon(shapely.get_coordinates(t.exterior)) for t in shapely.get_parts(g)]
        fp = shapely.make_valid(shapely.union_all([t.buffer(0.01) for t in tris if t.area > 0]).buffer(-0.01))
        polys2 = [q for q in shapely.get_parts(fp) if isinstance(q, shapely.Polygon) and q.area > 1]
        if not polys2:
            continue
        fp = shapely.MultiPolygon(polys2) if len(polys2) > 1 else polys2[0]
        if gz is None or not np.isfinite(gz):
            gz = float(np.nanmin(shapely.get_coordinates(g, include_z=True)[:, 2]))
        tri = r3d.get(uid, [])
        if not tri and tree is not None:
            hit = tree.query(fp.buffer(1.0), predicate="contains")
            tri = [t for k in hit for t in r3d.get(loose[k], [])]
        stats = roof_stats(polys2, tri, float(gz)) if tri else [None] * len(polys2)
        if not any(stats):
            if gh is None or not np.isfinite(gh):
                continue
            stats = [(float(gh), float(gh), float(gh))] * len(polys2)  # no roof surface: total height from the attribute (flat)
        c = fp.centroid
        res.append((uid, c.x, c.y, shapely.to_wkb(fp), float(gz), stats))
    return res


def parse_any(path: str) -> list[tuple]:
    return parse_gdb(path) if path.endswith(".gdb.zip") else parse_tile(path)


OUTER = 1.2
WATER_M = 50.0


def lake_inside_m():
    """-> f(e, n) = metres inside the drawn water (bilinear signed distance, > 0 = in the lake), from lakesd.bin."""
    T = ROOT / "public" / "terrain"
    g = json.loads((T / "index.json").read_text())["landcover"]
    sd = (np.frombuffer(gzip.decompress((T / "lakesd.bin").read_bytes()), np.uint8).reshape(g["h"], g["w"]).astype(np.float32) - 128) / 16 * 100
    def f(e: np.ndarray, n: np.ndarray) -> np.ndarray:
        col = (e - g["e0"]) / 100 - 0.5
        row = (g["n1"] - n) / 100 - 0.5
        return ndimage.map_coordinates(sd, [row, col], order=1, mode="nearest")
    return f


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    inside = lake_inside_m()
    cities = building_cities()
    tiles = sorted(str(p) for p in (RAW / "bld").glob("*.citygml.zip")) + sorted(str(p) for p in (RAW / "bld").glob("*.gdb.zip"))
    log(len(tiles), "tiles")
    with ProcessPoolExecutor(max_workers=10) as ex:
        parts = list(ex.map(parse_any, tiles))
    seen: dict[str, tuple] = {}
    for p in parts:
        for b in p:
            seen.setdefault(b[0], b)
    allb = list(seen.values())
    log("buildings parsed", len(allb))
    with open_dem(RAW / "swissaltiregio_50m.tif") as src:
        dem = src.read(1).astype(np.float32)
        tr = src.transform
    cx = np.array([b[1] for b in allb])
    cy = np.array([b[2] for b in allb])
    index = []
    for c in cities:
        r = c["radius_km"] * 1000 * OUTER
        sel = np.flatnonzero((cx - c["e"]) ** 2 + (cy - c["n"]) ** 2 <= r * r)
        wet = inside(cx[sel], cy[sel]) > WATER_M
        n_wet = int(wet.sum())
        sel = sel[~wet]
        rings_per, pts_per, xy, base, height, eave, ridge = [], [], [], [], [], [], []
        hmax_list = []
        for k in sel:
            gid, x, y, wkb, gz, stats = allb[k]
            known = [st for st in stats if st]
            fallback = (sum(st[0] for st in known) / len(known),) * 3  # a part without roof surfaces: flat at the mean
            n_r = 0
            for pi, poly0 in enumerate(shapely.get_parts(shapely.from_wkb(wkb))):
                poly = poly0.simplify(0.5, preserve_topology=True)
                if poly.is_empty or poly.area < 4:
                    continue
                hm, hx, hn = stats[pi] if pi < len(stats) and stats[pi] else fallback
                poly = shapely.geometry.polygon.orient(poly, 1.0)  # outline counter-clockwise
                rings = [np.asarray(poly.exterior.coords)[:-1]] + [np.asarray(i.coords)[:-1] for i in poly.interiors if shapely.Polygon(i).area > 6]
                for ring in rings:
                    if len(ring) < 3:
                        continue
                    q = np.round((ring - [c["e"], c["n"]]) * 2).astype(np.int64)
                    pts_per.append(len(q))
                    xy.append(q)
                    n_r += 1
                # one record per polygon part; extra parts become their own "building" with the same height
                rings_per.append(n_r)
                row = (np.array([y]) - tr.f) / tr.e - 0.5
                col = (np.array([x]) - tr.c) / tr.a - 0.5
                base.append(float(ndimage.map_coordinates(dem, [row, col], order=1)[0]))
                height.append(hm)
                eave.append(min(hn, hm))
                ridge.append(max(hx, hm))
                hmax_list.append(hx)
                n_r = 0
        keep = [i for i, n in enumerate(rings_per) if n > 0]
        rp = np.array(rings_per, np.uint16)
        nb = len(rp)
        xy_a = np.concatenate(xy) if xy else np.zeros((0, 2), np.int64)
        assert len(xy_a) and np.abs(xy_a).max() < 32767, c["name"]
        buf = b"".join([
            np.array([nb, len(pts_per), len(xy_a)], "<u4").tobytes(),
            rp.astype("<u2").tobytes(), np.array(pts_per, "<u2").tobytes(),
            xy_a.astype("<i2").tobytes(),
            np.clip(np.round(np.array(base) / 0.25), 0, 65535).astype("<u2").tobytes(),
            np.clip(np.round(np.array(height) * 10), 0, 65535).astype("<u2").tobytes(),
            np.clip(np.round(np.array(eave) * 10), 0, 65535).astype("<u2").tobytes(),
            np.clip(np.round(np.array(ridge) * 10), 0, 65535).astype("<u2").tobytes(),
        ])
        gzb = gzip.compress(buf, 9, mtime=0)
        (OUT / f"{c['bfs']}.bin").write_bytes(gzb)
        h = np.array(height)
        index.append({"bfs": c["bfs"], "name": c["name"], "e": c["e"], "n": c["n"], "radius_km": c["radius_km"], "outer_km": round(c["radius_km"] * OUTER, 3),
                      "in_water": n_wet,
                      "buildings": int(len(keep)), "points": int(len(xy_a)), "bytes": len(gzb),
                      "height_mean_m": round(float(h.mean()), 1) if len(h) else None,
                      "height_max_m": round(float(np.max(hmax_list)), 1) if hmax_list else None,
                      "pitched_share": round(float(np.mean((np.array(ridge) - np.array(eave)) > 1.2)), 3) if ridge else None})
        log(c["name"], index[-1])
    (OUT / "index.json").write_text(json.dumps({"source": "swissBUILDINGS3D 3.0 (swisstopo), CityGML tiles", "cities": index}, indent=1))


if __name__ == "__main__":
    main()
