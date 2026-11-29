"""Search index additions from swissNAMES3D (polish 1b): named lakes and road passes.

Usage: uv run python pipeline/build_names.py   -> public/data/names.json

- lakes:  swissNAMES3D 2026 PLY label points of OBJEKTART "See" that lie on a swissTLMRegio lake polygon (the same test
          as the lakes tour), ranked by that polygon's area; one entry per name (the largest lake of that name), with its
          language (de/fr/it/rm) and whether it is the local name (endonym or simple name) or a translation (exonym).
          If the label point lies outside Switzerland (Lago Maggiore), the point used is one on the Swiss part.
- passes: swissNAMES3D 2026 PKT points of OBJEKTART "Strassenpass" (road passes), with their height.
Gemeinden, places and peaks are already in the app (world.json / hexes.json); cantons come from the hex grid.
Coordinates are LV95 metres; the viewer converts them. Nothing is added that the sources do not name.
"""
from __future__ import annotations

import json
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import shapely

ROOT = Path(__file__).resolve().parents[1]
N3D = ROOT / "data" / "raw" / "x" / "swissnames3d_2026.csv"
TLM = ROOT / "data" / "raw" / "x" / "swisstlmregio_2026.gpkg" / "swissTLMRegio_Product_LV95.gpkg"
OUT = ROOT / "public" / "data" / "names.json"
BND = ROOT / "data" / "raw" / "x" / "swissboundaries3d_2026-01.gpkg" / "swissBOUNDARIES3D_1_5_LV95_LN02.gpkg"
LANG = {"Hochdeutsch": "de", "Franzoesisch": "fr", "Italienisch": "it", "Rumantsch": "rm"}


def read(name: str) -> pd.DataFrame:
    df = pd.read_csv(N3D / name, sep=";", dtype=str, encoding="utf-8-sig")
    for c in ("E", "N", "Z"):
        df[c] = pd.to_numeric(df[c], errors="coerce")
    return df


def main() -> None:
    ply = read("swissNAMES3D_PLY.csv")
    pkt = read("swissNAMES3D_PKT.csv")
    lakes = gpd.read_file(TLM, layer="tlmregio_hydrography_lake")
    geoms = shapely.force_2d(lakes.geometry.values)
    tree = shapely.STRtree(geoms)
    see = ply[(ply.OBJEKTART == "See") & ply.NAME.notna() & ply.E.notna()]
    pts = shapely.points(see.E.values, see.N.values)
    pi, li = tree.query(pts, predicate="intersects")
    area = np.zeros(len(see))
    area[pi] = shapely.area(geoms[li]) / 1e6
    lake_of = np.full(len(see), -1)
    lake_of[pi] = li
    see = see.assign(area=area, lk=lake_of)
    see = see[see.area > 0].sort_values("area", ascending=False, kind="stable").drop_duplicates("NAME")
    land = gpd.read_file(BND, layer="tlm_landesgebiet")
    ch = shapely.union_all(shapely.force_2d(land.loc[land.icc == "CH"].geometry.values))
    out_lakes = []
    for r in see.itertuples():
        e, n = float(r.E), float(r.N)
        if not ch.contains(shapely.Point(e, n)):  # label point abroad: use a point on the Swiss part of the lake
            part = shapely.intersection(geoms[r.lk], ch)
            if not part.is_empty:
                q = part.representative_point()
                e, n = q.x, q.y
        lang = next((v for k, v in LANG.items() if str(r.SPRACHCODE).startswith(k)), "")
        out_lakes.append({"name": r.NAME, "e": round(e), "n": round(n), "h": round(r.Z) if np.isfinite(r.Z) else None, "km2": round(float(r.area), 2),
                          "lang": lang, "local": 0 if r.NAMEN_TYP == "Exonym" else 1})
    sp = pkt[(pkt.OBJEKTART == "Strassenpass") & pkt.NAME.notna() & pkt.E.notna()].drop_duplicates(["NAME", "E", "N"])
    out_passes = [{"name": r.NAME, "e": round(r.E), "n": round(r.N), "h": round(r.Z)} for r in sp.itertuples()]
    OUT.write_text(json.dumps({"source": "swissNAMES3D 2026 (See label points on swissTLMRegio lakes; Strassenpass)",
                               "lakes": out_lakes, "passes": out_passes}, ensure_ascii=False, separators=(",", ":")))
    print("lakes", len(out_lakes), "passes", len(out_passes), OUT.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
