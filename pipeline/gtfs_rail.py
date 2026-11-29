"""Rail service counts from the Swiss GTFS feed for one representative weekday.

Outputs (gitignored, in data/raw/interim/):
  rail_stops.parquet     stop_id, name, x, y (LV95), departures (rail trips departing/day)
  rail_pairs.parquet     consecutive stop pairs (a, b) with trips/day

Only route_type 2 and 100-117 (GTFS extended "Railway Service") are kept.
"""
from __future__ import annotations

import datetime as dt
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.csv as pacsv
from pyproj import Transformer

ROOT = Path(__file__).resolve().parents[1]
G = ROOT / "data" / "raw" / "x" / "gtfs"
OUT = ROOT / "data" / "raw" / "interim"
DAY = dt.date(2026, 12, 2)  # Wednesday, inside feed validity 2025-12-14..2026-12-12


def read(name: str, cols: list[str]) -> pd.DataFrame:
    t = pacsv.read_csv(G / name, convert_options=pacsv.ConvertOptions(
        include_columns=cols, column_types={c: pa.string() for c in cols}))
    return t.to_pandas()


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    ymd = DAY.strftime("%Y%m%d")
    wd = DAY.strftime("%A").lower()
    cal = read("calendar.txt", ["service_id", wd, "start_date", "end_date"])
    active = set(cal.loc[(cal[wd] == "1") & (cal.start_date <= ymd) & (cal.end_date >= ymd), "service_id"])
    cd = read("calendar_dates.txt", ["service_id", "date", "exception_type"])
    cd = cd[cd.date == ymd]
    active |= set(cd.loc[cd.exception_type == "1", "service_id"])
    active -= set(cd.loc[cd.exception_type == "2", "service_id"])
    print("active services", len(active))

    routes = read("routes.txt", ["route_id", "route_type", "route_desc"])
    rt = routes.route_type.astype(int)
    rail_routes = set(routes.loc[(rt == 2) | ((rt >= 100) & (rt <= 117)), "route_id"])
    trips = read("trips.txt", ["route_id", "service_id", "trip_id"])
    trips = trips[trips.route_id.isin(rail_routes) & trips.service_id.isin(active)]
    print("rail trips on", DAY, len(trips))
    trip_set = pa.array(sorted(set(trips.trip_id)))

    parts = []
    reader = pacsv.open_csv(G / "stop_times.txt", read_options=pacsv.ReadOptions(block_size=1 << 26),
                            convert_options=pacsv.ConvertOptions(
                                include_columns=["trip_id", "stop_id", "stop_sequence"],
                                column_types={"trip_id": pa.string(), "stop_id": pa.string(), "stop_sequence": pa.int32()}))
    for batch in reader:
        mask = pc.is_in(batch.column("trip_id"), value_set=trip_set)
        if pc.any(mask).as_py():
            parts.append(pa.Table.from_batches([batch]).filter(mask))
    st = pa.concat_tables(parts).to_pandas()
    print("rail stop_times", len(st))

    stops = read("stops.txt", ["stop_id", "stop_name", "stop_lat", "stop_lon", "parent_station"])
    # collapse platforms to parent station so a station is one node
    stops["node"] = np.where(stops.parent_station.fillna("") != "", stops.parent_station, stops.stop_id)
    node_of = dict(zip(stops.stop_id, stops.node))
    st["node"] = st.stop_id.map(node_of).fillna(st.stop_id)
    st = st.sort_values(["trip_id", "stop_sequence"])

    dep = st.groupby("node").trip_id.nunique().rename("departures")
    nxt = st.groupby("trip_id").node.shift(-1)
    pairs = pd.DataFrame({"a": st.node, "b": nxt}).dropna()
    pairs = pairs[pairs.a != pairs.b].value_counts().rename("trips").reset_index()

    # coordinates of nodes: parent rows if present, else mean of children
    stops["lat"] = stops.stop_lat.astype(float)
    stops["lon"] = stops.stop_lon.astype(float)
    nodes = stops.groupby("node").agg(lat=("lat", "mean"), lon=("lon", "mean"), name=("stop_name", "first"))
    tr = Transformer.from_crs(4326, 2056, always_xy=True)
    x, y = tr.transform(nodes.lon.values, nodes.lat.values)
    nodes["x"], nodes["y"] = x, y
    out = nodes.join(dep, how="inner").reset_index().rename(columns={"node": "stop_id"})
    out[["stop_id", "name", "x", "y", "departures"]].to_parquet(OUT / "rail_stops.parquet")
    pairs = pairs[pairs.a.isin(out.stop_id) & pairs.b.isin(out.stop_id)]
    pairs.to_parquet(OUT / "rail_pairs.parquet")
    (OUT / "gtfs_day.txt").write_text(f"{DAY.isoformat()} {len(trips)} rail trips\n")
    print("stations", len(out), "pairs", len(pairs), "top", out.nlargest(5, "departures")[["name", "departures"]].values.tolist())


if __name__ == "__main__":
    sys.exit(main())
