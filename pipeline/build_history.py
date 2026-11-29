"""Step 2 time slider: real historic data only (nothing interpolated, nothing modelled).

Usage: uv run python pipeline/build_history.py   (after `pipeline/fetch.py history`)

Population
  hectare years (summed per hex, like 2025):
    1990, 2000  federal census hectare files (residents at economic residence; LV03 corners + 2,000,000 / 1,000,000)
    2010, 2015, 2020, 2025  STATPOP hectare files (permanent residents, 31 Dec)
  Gemeinde years: 1850, 1900, 1950, 1970 federal census per Gemeinde (PxWeb px-x-4004000000_101, Gemeinde list of
    5 Dec 2000), mapped onto the 2026 Gemeinden with the BFS correspondence table. Where a 2000 Gemeinde split between
    2026 Gemeinden (or the other way round) they are kept as one combined unit; a unit with a missing census value
    ('...': the Gemeinde did not exist separately then) is left blank for that year, never split or estimated.
    The map shows each unit's density (residents per km2 of Gemeinde territory, swissBOUNDARIES3D) on its hexes.
Rail (trains per weekday, routed exactly like the 2026 layer on the same hex track graph):
    2020 (16 Sep) and 2022 (16 Mar) from archived GTFS timetables (opentransportdata.swiss), 2026 = world.json. Stations
    keep their 2026 position. Before the Ceneri base tunnel carried trains (timetable 2021, from 13 Dec 2020) its hex
    edges are removed from the routing graph and not drawn (-1); the old summit line over Monte Ceneri stays.
Glaciers: Swiss Glacier Inventories 1850, ~1931, 1973, ~2016, ~2023 (GLAMOS, CC BY 4.0) rasterised to the 100 m
    land-cover grid, one bit per inventory -> public/terrain/glacier-years.bin.

Output: public/data/history.json, public/terrain/glacier-years.bin
"""
from __future__ import annotations

import datetime as dt
import gzip
import io
import json
import math
import time
import warnings
import zipfile
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.csv as pacsv
import shapely
from pyproj import Transformer
from rasterio.features import rasterize
from rasterio.transform import from_origin
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra

warnings.filterwarnings("ignore")
ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
HIST = RAW / "hist"
X = RAW / "x"
OUT = ROOT / "public" / "data" / "history.json"
TLM = X / "swisstlmregio_2026.gpkg" / "swissTLMRegio_Product_LV95.gpkg"
BND = X / "swissboundaries3d_2026-01.gpkg" / "swissBOUNDARIES3D_1_5_LV95_LN02.gpkg"
T0 = time.time()

POP_HECTARE = {
    "1990": ("csv", HIST / "census_1990_ha.csv", "KX", "KY", "P9BTOT", True),
    "2000": ("csv", HIST / "census_2000_ha.csv", "X", "Y", "P00BTOT", True),
    "2010": ("parquet", HIST / "statpop_2010_ha.parquet", "E_KOORD", "N_KOORD", "BBTOT", False),
    "2015": ("parquet", HIST / "statpop_2015_ha.parquet", "E_KOORD", "N_KOORD", "BBTOT", False),
    "2020": ("parquet", HIST / "statpop_2020_ha.parquet", "E_KOORD", "N_KOORD", "BBTOT", False),
    "2025": ("parquet", RAW / "statpop_2025_ha.parquet", "E_KOORD", "N_KOORD", "BBTOT", False),
}
POP_GEMEINDE = ["1850", "1900", "1950", "1970"]
# archived feeds in the "GTFS 2020" format only (same route types and stop numbers as the 2026 feed). The older
# archive (2017-2019) files many regional railways as trams/buses and the 2019 snapshots lack most Zurich S-Bahn trips.
GTFS = {"2020": ("GTFS_FP2020_2020-09-02.zip", dt.date(2020, 9, 16)),
        "2022": ("GTFS_FP2022_2022-03-02_09-15.zip", dt.date(2022, 3, 16))}
CENERI_SERVICE_YEAR = 2021  # timetable year in which the Ceneri base tunnel carried trains (from 13 Dec 2020)
SGI = {"1850": ("inventory_sgi1850_r1992.zip", "SGI_1850.shp", "set"),
       "1931": ("inventory_sgi1931_r2022.zip", "SGI_1931.shp", "auto"),
       "1973": ("inventory_sgi1973_r1976.zip", "SGI_1973.shp", "set"),
       "2016": ("inventory_sgi2016_r2020.zip", "SGI_2016_glaciers.shp", "auto"),
       "2023": ("inventory_sgi2023_r2026.zip", "SGI_2023_glaciers.shp", "auto")}


def log(*a):
    print(f"[{time.time() - T0:6.1f}s]", *a, flush=True)


class Hexes:
    def __init__(self):
        h = json.loads((ROOT / "public" / "data" / "hexes.json").read_text())
        self.h = h
        self.n = h["count"]
        self.d = h["hexSize"]
        self.R = self.d / math.sqrt(3)
        self.x0, self.y0 = h["origin"]
        self.q = np.array(h["cols"]["q"])
        self.r = np.array(h["cols"]["r"])
        self.area = np.array([v if v else 3.46 for v in h["cols"]["area_km2"]], float)
        self.gem = np.array(h["cols"]["gem"])
        self.index = pd.Series(np.arange(self.n), index=self.key(self.q, self.r))
        self.cx = self.x0 + self.d * (self.q + self.r / 2)
        self.cy = self.y0 + 1.5 * self.R * self.r

    @staticmethod
    def key(q, r):
        return (np.asarray(q, np.int64) + 10000) * 20000 + (np.asarray(r, np.int64) + 10000)

    def locate(self, x, y):
        x = np.asarray(x, float); y = np.asarray(y, float)
        rf = (y - self.y0) / (1.5 * self.R)
        qf = (x - self.x0) / self.d - rf / 2
        sf = -qf - rf
        q, r, s = np.round(qf), np.round(rf), np.round(sf)
        dq, dr, ds = np.abs(q - qf), np.abs(r - rf), np.abs(s - sf)
        fq = (dq > dr) & (dq > ds)
        fr = ~fq & (dr > ds)
        q = np.where(fq, -r - s, q)
        r = np.where(fr, -q - s, r)
        return self.index.reindex(self.key(q, r)).fillna(-1).astype(np.int64).values


# ------------------------------------------------------------------------------------------------ population
CENSUS_DATE = {"1850": "1850-03-18", "1900": "1900-12-01", "1950": "1950-12-01", "1970": "1970-12-01"}


class Lineage:
    """BFS Gemeinde mutations 1848-2000 (historical codes = one per Gemeinde version): which Gemeinde a later
    split-off still belonged to at a census."""

    def __init__(self, path: Path, snapshot: Path):
        m = pd.read_csv(path, dtype=str)
        m["date"] = pd.to_datetime(m.MutationDate, format="%d.%m.%Y")
        self.size = m.groupby("MutationNumber").size().to_dict()
        recs = m.sort_values("date").to_dict("records")
        self.by_term: dict[str, list] = {}
        self.by_init: dict[str, list] = {}
        for r in recs:
            self.by_term.setdefault(r["TerminalHistoricalCode"], []).append(r)
            self.by_init.setdefault(r["InitialHistoricalCode"], []).append(r)
        snap = pd.read_csv(snapshot, dtype=str)
        snap = snap[snap.Level == "3"]
        self.hist_of = {int(b): h for b, h in zip(snap.BfsCode, snap.HistoricalCode)}  # Gemeinden of 5 Dec 2000
        self.bfs_of = {h: int(b) for b, h in self.hist_of.items()}

    def same(self, r) -> bool:
        """Does this record link two versions of the same Gemeinde? (7700 = 'no number' in early records)"""
        if self.size[r["MutationNumber"]] == 1:
            return True
        if r["InitialCode"] != "7700" and r["InitialCode"] == r["TerminalCode"]:
            return True
        return r["InitialName"] == r["TerminalName"]

    def forward(self, h: str, depth: int = 0) -> set[int]:
        """The Gemeinde(n) of 5 Dec 2000 that continue version h (its own continuation; if it ceased to exist,
        the Gemeinden it went into)."""
        if h in self.bfs_of:
            return {self.bfs_of[h]}
        recs = self.by_init.get(h, [])
        if not recs or depth > 40:
            return set()
        cont = [r for r in recs if self.same(r)] or recs
        out: set[int] = set()
        for r in cont:
            out |= self.forward(r["TerminalHistoricalCode"], depth + 1)
        return out

    def mother(self, c: int, census: pd.Timestamp) -> set[int] | None:
        """For a Gemeinde of 2000 that did not exist at the census ('...' in the table): the 2000 Gemeinden that
        continue the Gemeinde(n) it was created from. None if no creation after the census is in the register."""
        h = self.hist_of.get(c)
        for _ in range(60):
            if h is None:
                return None
            recs = self.by_term.get(h, [])
            if not recs:
                return None  # unchanged since the register starts (1848)
            cont = [r for r in recs if self.same(r)]
            if cont:
                h = cont[0]["InitialHistoricalCode"]
                continue
            if recs[0]["date"] <= census:
                return None
            out: set[int] = set()
            for r in recs:
                out |= self.forward(r["InitialHistoricalCode"])
            out.discard(c)
            return out or None
        return None


def population(hx: Hexes, checks: dict) -> dict:
    out: dict = {"hexDensity": {}, "gemDensity": {}, "kind": {}, "total": {}}
    land = gpd.read_file(BND, layer="tlm_landesgebiet")
    li = shapely.union_all(shapely.force_2d(land.loc[land.icc == "LI"].geometry.values))
    shapely.prepare(li)
    for year, (fmt, path, ec, nc, vc, lv03) in POP_HECTARE.items():
        if fmt == "parquet":
            df = pd.read_parquet(path, columns=[ec, nc, vc])
        else:
            df = pd.read_csv(path, sep=";", usecols=[ec, nc, vc])
        e = df[ec].values.astype(float) + (2_000_000 if lv03 else 0) + 50
        n = df[nc].values.astype(float) + (1_000_000 if lv03 else 0) + 50
        v = df[vc].values.astype(float)
        # the 1990 census file also covers Liechtenstein: drop cells whose centre lies there
        inside = ~shapely.contains_xy(li, e, n)
        checks[f"pop_{year}_liechtenstein_dropped"] = int(round(v[~inside & np.isfinite(v)].sum()))
        e, n, v = e[inside], n[inside], v[inside]
        h = hx.locate(e, n)
        ok = (h >= 0) & np.isfinite(v)
        pop = np.bincount(h[ok], weights=v[ok], minlength=hx.n)
        out["hexDensity"][year] = [round(float(p / a), 1) for p, a in zip(pop, hx.area)]
        out["kind"][year] = "hectare"
        out["total"][year] = int(round(v[np.isfinite(v)].sum()))
        checks[f"pop_{year}_hectare_sum"] = out["total"][year]
        checks[f"pop_{year}_on_hexes"] = int(round(pop.sum()))
        log("population", year, out["total"][year], "on hexes", int(round(pop.sum())), "Liechtenstein dropped", checks[f"pop_{year}_liechtenstein_dropped"])

    # census 1850-2000 per Gemeinde (Gemeinde list of 5 Dec 2000)
    js = json.loads((HIST / "census_1850_2000_gemeinden.json").read_text())
    reg_dim, year_dim = js["id"]
    regs = js["dimension"][reg_dim]["category"]
    years = js["dimension"][year_dim]["category"]
    reg_order = sorted(regs["index"], key=lambda k: regs["index"][k])
    yr_order = sorted(years["index"], key=lambda k: years["index"][k])
    yr_label = [years["label"][k] for k in yr_order]
    vals = np.array([np.nan if v is None else v for v in js["value"]], float).reshape(len(reg_order), len(yr_order))
    g2000: dict[int, np.ndarray] = {}
    for i, k in enumerate(reg_order):
        lab = regs["label"][k]
        if lab.startswith("......"):
            g2000[int(lab[6:10])] = vals[i]
    swiss = vals[0]
    lineage = Lineage(HIST / "mutations_1848_2000.csv", HIST / "snapshot_2000.csv")
    # 2000 -> 2026: mergers and splits only (territory exchanges between Gemeinden that both continue are ignored,
    # so neighbours that only swapped land keep their own census figure)
    corr = pd.read_csv(HIST / "correspondances_2000_2026_noexchange.csv")
    bnd = gpd.read_file(BND, layer="tlm_hoheitsgebiet")
    area26 = bnd.assign(a=bnd.geometry.area / 1e6).groupby("bfs_nummer").a.sum()
    codes26 = set(int(c) for c in area26.index)
    for year in POP_GEMEINDE:
        yi = yr_label.index(year)
        census = pd.Timestamp(CENSUS_DATE[year])
        parent: dict = {}

        def find(a):
            while parent.setdefault(a, a) != a:
                parent[a] = parent[parent[a]]
                a = parent[a]
            return a

        def union(a, b):
            parent[find(a)] = find(b)

        mapped = set()
        for a, b in zip(corr.InitialCode, corr.TerminalCode):
            union(("o", int(a)), ("n", int(b)))
            mapped.add(int(a))
        for a in g2000:
            if a not in mapped:
                if a in codes26:
                    union(("o", a), ("n", a))
                else:
                    parent.setdefault(("o", a), ("o", a))
        # a Gemeinde created after the census ('...') was then part of its mother Gemeinde, whose figure includes it:
        # both form one unit for this year (its residents are not counted twice: '...' adds nothing)
        explained: set[int] = set()
        for c, v in g2000.items():
            if not np.isfinite(v[yi]):
                mo = lineage.mother(c, census)
                if mo:
                    explained.add(c)
                    for p in mo:
                        union(("o", c), ("o", p))
        units: dict = {}
        for node in list(parent):
            units.setdefault(find(node), []).append(node)
        dens: dict[str, float | None] = {}
        blank = combined = 0
        for members in units.values():
            olds = [c for t, c in members if t == "o"]
            news = [c for t, c in members if t == "n"]
            if not news:
                continue
            area = float(sum(area26.get(c, 0.0) for c in news))
            vals_y = [g2000[c][yi] for c in olds if c in g2000]
            unknown = [c for c in olds if c in g2000 and not np.isfinite(g2000[c][yi]) and c not in explained]
            known = [v for v in vals_y if np.isfinite(v)]
            if unknown or not known or area <= 0:
                for c in news:
                    dens[str(c)] = None
                blank += len(news)
                continue
            if len(news) > 1:
                combined += len(news)
            dd = round(float(sum(known)) / area, 1)
            for c in news:
                dens[str(c)] = dd
        out["gemDensity"][year] = dens
        out["kind"][year] = "gemeinde"
        out["total"][year] = int(swiss[yi])
        checks[f"pop_{year}_gemeinde_total"] = int(swiss[yi])
        checks[f"pop_{year}_gemeinden_blank"] = blank
        checks[f"pop_{year}_gemeinden_in_combined_units"] = combined
        checks[f"pop_{year}_splitoffs_joined_to_mother"] = len(explained)
        log("population", year, int(swiss[yi]), "blank", blank, "combined", combined, "split-offs joined", len(explained))
    return out


# ------------------------------------------------------------------------------------------------ rail
def gtfs_pairs(zpath: Path, day: dt.date) -> tuple[pd.DataFrame, pd.DataFrame, int]:
    """Rail stop pairs (a, b, trips) and stations (node, x, y) for one weekday of an archived GTFS feed."""
    z = zipfile.ZipFile(zpath)

    def read(name, cols):
        with z.open(name) as f:
            t = pacsv.read_csv(f, convert_options=pacsv.ConvertOptions(include_columns=cols, column_types={c: pa.string() for c in cols}))
        return t.to_pandas()

    ymd, wd = day.strftime("%Y%m%d"), day.strftime("%A").lower()
    cal = read("calendar.txt", ["service_id", wd, "start_date", "end_date"])
    active = set(cal.loc[(cal[wd] == "1") & (cal.start_date <= ymd) & (cal.end_date >= ymd), "service_id"])
    cd = read("calendar_dates.txt", ["service_id", "date", "exception_type"])
    cd = cd[cd.date == ymd]
    active |= set(cd.loc[cd.exception_type == "1", "service_id"])
    active -= set(cd.loc[cd.exception_type == "2", "service_id"])
    routes = read("routes.txt", ["route_id", "route_type", "route_desc"])
    rt = routes.route_type.astype(int)
    # rail = GTFS 2 or extended 100-117, as for 2026; the 2022 feed files rack railways ('CC') as 1400 where 2026 has
    # 116, so 'CC' counts as rail in every year (funiculars, 'FUN' / 'Standseilbahn', stay out in every year)
    rail_routes = set(routes.loc[(rt == 2) | ((rt >= 100) & (rt <= 117)) | (routes.route_desc.fillna("") == "CC"), "route_id"])
    trips = read("trips.txt", ["route_id", "service_id", "trip_id"])
    trips = trips[trips.route_id.isin(rail_routes) & trips.service_id.isin(active)]
    trip_set = pa.array(sorted(set(trips.trip_id)))
    parts = []
    with z.open("stop_times.txt") as f:
        reader = pacsv.open_csv(f, read_options=pacsv.ReadOptions(block_size=1 << 26), convert_options=pacsv.ConvertOptions(
            include_columns=["trip_id", "stop_id", "stop_sequence"],
            column_types={"trip_id": pa.string(), "stop_id": pa.string(), "stop_sequence": pa.int32()}))
        for batch in reader:
            mask = pc.is_in(batch.column("trip_id"), value_set=trip_set)
            if pc.any(mask).as_py():
                parts.append(pa.Table.from_batches([batch]).filter(mask))
    st = pa.concat_tables(parts).to_pandas()
    stops = read("stops.txt", ["stop_id", "stop_lat", "stop_lon", "parent_station"])
    # a station is one node: the parent station, collapsed to its 7-digit UIC number where it has one
    # ('8503000:0:7', '8503000P', 'Parent8503000' -> 8503000); other ids stay as they are.
    # Nodes are matched to hexes by coordinates, so the id scheme only has to be consistent within one feed.
    parent = stops.parent_station.fillna("")
    raw = parent.where(parent != "", stops.stop_id)
    stops["node"] = raw.str.extract(r"^(?:Parent)?(\d{7})")[0].fillna(raw)
    node_of = dict(zip(stops.stop_id, stops.node))
    st["node"] = st.stop_id.map(node_of)
    st = st.dropna(subset=["node"]).sort_values(["trip_id", "stop_sequence"])
    nxt = st.groupby("trip_id").node.shift(-1)
    pairs = pd.DataFrame({"a": st.node, "b": nxt}).dropna()
    pairs = pairs[pairs.a != pairs.b].value_counts().rename("trips").reset_index()
    stops["lat"] = stops.stop_lat.astype(float)
    stops["lon"] = stops.stop_lon.astype(float)
    nodes = stops.groupby("node").agg(lat=("lat", "mean"), lon=("lon", "mean"))
    tr = Transformer.from_crs(4326, 2056, always_xy=True)
    x, y = tr.transform(nodes.lon.values, nodes.lat.values)
    nodes["x"], nodes["y"] = x, y
    # a station that is in the 2026 feed takes its 2026 position, so it lands in the same hex in every year
    # (feeds place big stations differently, e.g. Zurich HB, which would move trains between edges)
    pos26 = station_positions_2026()
    hit = nodes.index.isin(list(pos26))
    nodes.loc[hit, "x"] = [pos26[k][0] for k in nodes.index[hit]]
    nodes.loc[hit, "y"] = [pos26[k][1] for k in nodes.index[hit]]
    return pairs, nodes.reset_index(), len(trips)


_POS26: dict | None = None


def station_positions_2026() -> dict[str, tuple[float, float]]:
    """UIC number (7 digits) -> LV95 position of that station's node in the 2026 rail layer."""
    global _POS26
    if _POS26 is None:
        st26 = pd.read_parquet(RAW / "interim" / "rail_stops.parquet")
        xy = {sid: (x, y) for sid, x, y in zip(st26.stop_id, st26.x, st26.y)}
        with zipfile.ZipFile(RAW / "gtfs_fp2026_20261125.zip").open("stops.txt") as f:
            s26 = pd.read_csv(f, dtype=str, usecols=["stop_id", "parent_station", "didok"])
        node = s26.parent_station.fillna("").where(s26.parent_station.fillna("") != "", s26.stop_id)
        _POS26 = {}
        for d, nd in zip(s26.didok.fillna(""), node):
            if len(d) >= 7 and d[:7].isdigit() and nd in xy:
                _POS26.setdefault(d[:7], xy[nd])
    return _POS26


def route(hx: Hexes, edges: np.ndarray, pairs: pd.DataFrame, nodes: pd.DataFrame, drop: set[int]) -> tuple[np.ndarray, dict]:
    """Trips per rail edge: each stop pair is routed on the hex track graph (shortest path), as in build_hexes.py."""
    keep = np.array([k not in drop for k in range(len(edges))])
    rail_hex = np.zeros(hx.n, bool)
    rail_hex[edges[:, 0]] = True
    rail_hex[edges[:, 1]] = True
    gnodes = np.flatnonzero(rail_hex)
    node_idx = -np.ones(hx.n, np.int64)
    node_idx[gnodes] = np.arange(len(gnodes))
    nodes = nodes.assign(h=hx.locate(nodes.x.values, nodes.y.values))
    nodes = nodes[nodes.h >= 0]

    def snap(h):
        if node_idx[h] >= 0:
            return node_idx[h]
        d2 = (hx.cx[gnodes] - hx.cx[h]) ** 2 + (hx.cy[gnodes] - hx.cy[h]) ** 2
        j = int(np.argmin(d2))
        return j if d2[j] <= (2.2 * hx.d) ** 2 else -1

    snapped = {nd: snap(int(h)) for nd, h in zip(nodes.node, nodes.h)}
    p = pairs.assign(na=pairs.a.map(snapped), nb=pairs.b.map(snapped)).dropna(subset=["na", "nb"])
    p = p[(p.na >= 0) & (p.nb >= 0) & (p.na != p.nb)]
    ke = edges[keep]
    g = coo_matrix((np.ones(len(ke)), (node_idx[ke[:, 0]], node_idx[ke[:, 1]])), shape=(len(gnodes), len(gnodes))).tocsr()
    eid = {(int(node_idx[a]), int(node_idx[b])): k for k, (a, b) in enumerate(edges) if keep[k]}
    origins = np.unique(p.na.astype(int))
    dist, pred = dijkstra(g, directed=False, indices=origins, return_predecessors=True)
    orow = {o: i for i, o in enumerate(origins)}
    trips = np.zeros(len(edges))
    routed = unrouted = 0
    for a, b, t in zip(p.na.astype(int), p.nb.astype(int), p.trips):
        i = orow[a]
        if not np.isfinite(dist[i, b]) or dist[i, b] > 60:
            unrouted += t
            continue
        cur = b
        while cur != a:
            q = pred[i, cur]
            trips[eid[(min(q, cur), max(q, cur))]] += t
            cur = q
        routed += t
    return np.round(trips).astype(int), {"routed": int(routed), "unrouted": int(unrouted), "pairs_in_ch": int(len(p))}


def ceneri_edges(hx: Hexes, edges: np.ndarray) -> set[int]:
    """Hex edges crossed ONLY by the Ceneri base tunnel track (not by any other rail line) in swissTLMRegio."""
    rl = gpd.read_file(TLM, layer="tlmregio_transportation_railway", columns=["objval", "namn", "construct"])
    rl = rl[rl.objval.isin(["NS_Bahn", "SS_Bahn", "MS_Bahn", "NS_BahnAuto", "SS_BahnAuto", "Standseilbahn"])]
    # the base tunnel only: the 1882 Monte Ceneri summit tunnel on the mountain line stays in the graph
    is_c = rl.namn.fillna("").str.contains("Base del Ceneri|Ceneri-Basistunnel", case=False, regex=True) & rl.construct.fillna("").str.contains("Tunnel", case=False)

    def edge_set(geoms):
        g = shapely.segmentize(shapely.force_2d(np.asarray(geoms)), 100.0)
        parts, _ = shapely.get_parts(g, return_index=True)
        coords, pidx = shapely.get_coordinates(parts, return_index=True)
        h = hx.locate(coords[:, 0], coords[:, 1])
        s = set()
        for k in range(len(h) - 1):
            if pidx[k] == pidx[k + 1] and h[k] >= 0 and h[k + 1] >= 0 and h[k] != h[k + 1]:
                s.add((min(h[k], h[k + 1]), max(h[k], h[k + 1])))
        return s

    tunnel = edge_set(rl.geometry[is_c].values)
    other = edge_set(rl.geometry[~is_c].values)
    only = tunnel - other
    names = sorted(set(rl.namn[is_c]))
    lookup = {(int(a), int(b)): k for k, (a, b) in enumerate(edges)}
    summit = rl.namn.fillna("").str.contains("Monte Ceneri", case=False) & rl.construct.fillna("").str.contains("Tunnel", case=False)
    summit_edges = {lookup[e] for e in edge_set(rl.geometry[summit].values) if e in lookup}
    return {lookup[e] for e in only if e in lookup}, names, summit_edges


def rail(hx: Hexes, checks: dict) -> dict:
    world = json.loads((ROOT / "public" / "data" / "world.json").read_text())
    edges = np.array([[a, b] for a, b, *_ in world["railEdges"]], np.int64)
    out = {"trips": {}, "day": {}, "trips_total": {}}
    # self-check: the same routing on the 2026 pairs must reproduce world.json
    pairs26 = pd.read_parquet(RAW / "interim" / "rail_pairs.parquet")
    st26 = pd.read_parquet(RAW / "interim" / "rail_stops.parquet").rename(columns={"stop_id": "node"})
    t26, info26 = route(hx, edges, pairs26, st26, set())
    ref = np.array([t for _a, _b, _g, t, _l in world["railEdges"]])
    checks["rail_2026_reproduced_edges_equal"] = int((t26 == ref).sum())
    checks["rail_2026_edges"] = int(len(ref))
    log("rail 2026 self-check", int((t26 == ref).sum()), "/", len(ref), "edges equal", info26)
    out["trips"]["2026"] = ref.tolist()
    out["day"]["2026"] = (RAW / "interim" / "gtfs_day.txt").read_text().split()[0]
    cen, cen_names, summit = ceneri_edges(hx, edges)
    checks["rail_ceneri_tunnel_only_edges"] = len(cen)
    checks["rail_ceneri_tunnel_names"] = cen_names
    log("Ceneri base tunnel edges", len(cen), cen_names)
    out["notBuilt"] = {}
    for year, (zname, day) in GTFS.items():
        pairs, nodes, ntrips = gtfs_pairs(HIST / zname, day)
        drop = cen if int(year) < CENERI_SERVICE_YEAR else set()
        t, info = route(hx, edges, pairs, nodes, drop)
        t[list(drop)] = -1  # track not in service yet that year: not drawn
        out["notBuilt"][year] = len(drop)
        out["trips"][year] = t.tolist()
        out["day"][year] = day.isoformat()
        checks[f"rail_{year}_rail_trips"] = ntrips
        checks[f"rail_{year}_routing"] = info
        checks[f"rail_{year}_monte_ceneri_summit_trips"] = int(max((t[k] for k in summit), default=0))
        log("rail", year, day, ntrips, "trips", info, "max edge", int(t.max()))
    for y, t in out["trips"].items():
        out["trips_total"][y] = int(np.sum(np.maximum(t, 0)))
    # completeness: edges with real service in two of the three years but under 30 % of both in the third
    ys = sorted(out["trips"])
    T = {y: np.array(out["trips"][y], float) for y in ys}
    for y in ys:
        o = [T[z] for z in ys if z != y]
        low = (T[y] >= 0) & (o[0] >= 20) & (o[1] >= 20) & (T[y] < 0.3 * o[0]) & (T[y] < 0.3 * o[1])
        checks[f"rail_{y}_edges_below_30pct_of_other_years"] = int(low.sum())
    return out


# ------------------------------------------------------------------------------------------------ glaciers
def glaciers(checks: dict) -> dict:
    ix = json.loads((ROOT / "public" / "terrain" / "index.json").read_text())["landcover"]
    W, H = ix["w"], ix["h"]
    T = from_origin(ix["e0"], ix["n1"], ix["cell"], ix["cell"])
    bits = np.zeros((H, W), np.uint8)
    out = {"years": [], "bit": {}, "areaKm2": {}}
    for k, (year, (zname, shp, crs)) in enumerate(SGI.items()):
        g = gpd.read_file(f"/vsizip/{HIST / zname}/{shp}")
        g = g[g.geometry.notna()]
        x0 = g.total_bounds[0]
        if crs == "set" or g.crs is None:
            g = g.set_crs(2056 if x0 > 2_000_000 else 21781, allow_override=True)
        if x0 < 2_000_000:  # LV03 coordinates
            g = g.set_crs(21781, allow_override=True).to_crs(2056)
        elif g.crs.to_epsg() != 2056:
            g = g.to_crs(2056)
        geoms = shapely.force_2d(g.geometry.values)
        r = rasterize([(gg, 1) for gg in geoms], out_shape=(H, W), transform=T, fill=0, dtype="uint8")
        bits |= (r.astype(np.uint8) << k)
        area = float(shapely.area(shapely.union_all(shapely.make_valid(geoms), grid_size=0.01)) / 1e6)  # a few source polygons self-intersect
        out["years"].append(year)
        out["bit"][year] = k
        out["areaKm2"][year] = round(area, 1)
        checks[f"glacier_{year}_area_km2"] = round(area, 1)
        checks[f"glacier_{year}_cells"] = int(r.sum())
        log("glaciers", year, len(g), "features", round(area, 1), "km2", int(r.sum()), "cells")
    (ROOT / "public" / "terrain" / "glacier-years.bin").write_bytes(gzip.compress(bits.tobytes(), 9, mtime=0))
    return out


def main() -> None:
    hx = Hexes()
    checks: dict = {}
    pop = population(hx, checks)
    gl = glaciers(checks)
    rl = rail(hx, checks)
    out = {
        "built": dt.datetime.now(dt.UTC).isoformat(timespec="seconds"),
        "population": pop, "rail": rl, "glaciers": gl, "checks": checks,
    }
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
    log("wrote", OUT, OUT.stat().st_size)


if __name__ == "__main__":
    main()
