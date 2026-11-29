"""Step 1: camera tour paths, built from the data (no hand-typed coordinates).

Usage: uv run python pipeline/build_tours.py   -> public/data/tours.json

- gotthard:    towns along the Gotthard route + the Gotthard pass, positions from swissNAMES3D (Ort / Pass points)
- lakes:       the large lakes of the Swiss plateau, west to east, label points from swissNAMES3D (See, with lake
               level) that lie on the water of the swissTLMRegio lake polygons
- rostigraben: the German/French language border, traced from the hex edges where the language region changes
               (public/data/hexes.json, BFS language regions), north to south, smoothed; each stop is named after the
               largest Gemeinde within 10 km (world.json)
The viewer flies a smooth spline through the stops; camera distance and angle are display choices (src/tours.ts).
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
N3D = ROOT / "data" / "raw" / "x" / "swissnames3d_2026.csv"
OUT = ROOT / "public" / "data" / "tours.json"

GOTTHARD = [("Ort", "Zürich"), ("Ort", "Zug"), ("Ort", "Arth"), ("Ort", "Flüelen"), ("Ort", "Erstfeld"), ("Ort", "Göschenen"),
            ("Pass", "Gotthardpass"), ("Ort", "Airolo"), ("Ort", "Faido"), ("Ort", "Biasca"), ("Ort", "Bellinzona"), ("Ort", "Lugano")]
LAKES = ["Le Léman", "Lac de Neuchâtel", "Bielersee", "Thunersee", "Brienzersee", "Vierwaldstättersee", "Zugersee", "Zürichsee",
         "Walensee", "Bodensee"]


def read(name: str) -> pd.DataFrame:
    df = pd.read_csv(N3D / name, sep=";", dtype=str, encoding="utf-8-sig")
    for c in ("E", "N", "Z", "HOEHE"):
        if c in df:
            df[c] = pd.to_numeric(df[c], errors="coerce")
    return df


def pick(df: pd.DataFrame, kind: str, name: str) -> dict:
    m = df[(df.OBJEKTART == kind) & (df.NAME == name)]
    if m.empty:
        raise SystemExit(f"swissNAMES3D: no {kind} named {name}")
    if kind == "Ort" and "EINWOHNERKATEGORIE" in m:  # the main place of that name
        rank = m.EINWOHNERKATEGORIE.str.extract(r"(\d[\d']*)")[0].str.replace("'", "").astype(float).fillna(-1)
        m = m.assign(rank=rank).sort_values("rank", ascending=False)
    r = m.iloc[0]
    return {"e": round(float(r.E)), "n": round(float(r.N)), "h": round(float(r.Z)), "name": name}


def main() -> None:
    pkt = read("swissNAMES3D_PKT.csv")
    ply = read("swissNAMES3D_PLY.csv")
    tours = []
    tours.append({"id": "gotthard", "source": "swissNAMES3D 2026 (Ort, Pass)",
                  "stops": [pick(pkt, k, n) for k, n in GOTTHARD]})

    import geopandas as gpd
    import shapely
    tlm = ROOT / "data" / "raw" / "x" / "swisstlmregio_2026.gpkg" / "swissTLMRegio_Product_LV95.gpkg"
    water = shapely.union_all(shapely.force_2d(gpd.read_file(tlm, layer="tlmregio_hydrography_lake").geometry.values))
    lakes = []
    for name in LAKES:
        m = ply[(ply.OBJEKTART == "See") & (ply.NAME == name)]
        if m.empty:
            raise SystemExit(f"swissNAMES3D: no lake {name}")
        # long lakes have several label points; use those on the water (swissTLMRegio lake polygons), else the one
        # nearest to the water, and the lake level Z
        on = m[[water.contains(shapely.Point(e, n)) for e, n in zip(m.E, m.N)]]
        if on.empty:
            on = m.iloc[[int(np.argmin([water.distance(shapely.Point(e, n)) for e, n in zip(m.E, m.N)]))]]
        e, n = float(on.E.mean()), float(on.N.mean())
        if not water.contains(shapely.Point(e, n)):  # the mean of two points can fall on land: take one of them
            e, n = float(on.E.iloc[0]), float(on.N.iloc[0])
        lakes.append({"e": round(e), "n": round(n), "h": round(float(m.Z.median())), "name": name})
    tours.append({"id": "lakes", "source": "swissNAMES3D 2026 (See: label points + water level)", "stops": lakes})

    # Röstigraben: midpoints of hex edges between a German-region and a French-region hex
    hx = json.loads((ROOT / "public" / "data" / "hexes.json").read_text())
    world = json.loads((ROOT / "public" / "data" / "world.json").read_text())
    d = hx["hexSize"]
    R = d / math.sqrt(3)
    q = np.array(hx["cols"]["q"]); r = np.array(hx["cols"]["r"]); lang = np.array(hx["cols"]["lang"])
    elev = np.array([np.nan if v is None else v for v in hx["cols"]["elev"]], float)
    index = {(int(a), int(b)): i for i, (a, b) in enumerate(zip(q, r))}
    cx = hx["origin"][0] + d * (q + r / 2)
    cy = hx["origin"][1] + 1.5 * R * r
    mids = []
    for i in range(len(q)):
        if lang[i] != 1:
            continue
        for dq, dr in ((1, 0), (0, 1), (-1, 1), (-1, 0), (0, -1), (1, -1)):
            j = index.get((int(q[i] + dq), int(r[i] + dr)))
            if j is not None and lang[j] == 2:
                mids.append(((cx[i] + cx[j]) / 2, (cy[i] + cy[j]) / 2, np.nanmean([elev[i], elev[j]])))
    mids = np.array(mids)
    # order north -> south in 6 km bands, mean easting per band, then a 3-band moving average
    band = np.floor((mids[:, 1].max() - mids[:, 1]) / 6000).astype(int)
    pts = []
    for b in range(band.max() + 1):
        sel = mids[band == b]
        if len(sel):
            pts.append([sel[:, 0].mean(), sel[:, 1].mean(), np.nanmean(sel[:, 2])])
    pts = np.array(pts)
    sm = pts.copy()
    for k in range(1, len(pts) - 1):
        sm[k, :2] = pts[k - 1:k + 2, :2].mean(axis=0)
    cities = [c for c in world["cities"] if c["pop"] >= 3000]
    ccx = np.array([hx["origin"][0] + d * (q[c["hex"]] + r[c["hex"]] / 2) for c in cities])
    ccy = np.array([hx["origin"][1] + 1.5 * R * r[c["hex"]] for c in cities])
    stops = []
    for e, n, h in sm:
        dist = np.hypot(ccx - e, ccy - n)
        near = [(cities[k]["pop"], cities[k]["name"]) for k in np.flatnonzero(dist < 10000)]
        stops.append({"e": round(float(e)), "n": round(float(n)), "h": round(float(h)) if np.isfinite(h) else 500,
                      "name": max(near)[1] if near else ""})
    tours.append({"id": "rostigraben", "source": "hexes.json language regions (BFS SPRGEB2020) edges de|fr; names: largest Gemeinde within 10 km",
                  "edges": int(len(mids)), "stops": stops})
    OUT.write_text(json.dumps({"tours": tours}, ensure_ascii=False, separators=(",", ":")))
    for t in tours:
        print(t["id"], len(t["stops"]), [s["name"] for s in t["stops"]])


if __name__ == "__main__":
    main()
