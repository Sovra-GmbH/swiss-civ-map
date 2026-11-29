"""(c) step 2: figures for the canton and Gemeinde cards: real values only, per 2026 Gemeinde and canton.

Usage: uv run python pipeline/build_cards.py   -> public/data/cards.json

Per Gemeinde (swissBOUNDARIES3D 2026-01, #2, objektart "Gemeindegebiet" in Switzerland):
  name       official name (local language), canton number
  area       official area in km2 (`gem_flaeche`), lake area (`see_flaeche`)
  pop        residents 31 Dec 2025 (STATPOP 2025 per Gemeinde, #5; the same remapping to the 2026 Gemeinden as
             world.json, from pipeline/build_hexes.py)
  pop20      residents 31 Dec 2020 (STATPOP 2020 per Gemeinde, #34), summed onto the 2026 Gemeinden with the FSO
             correspondence table 31 Dec 2020 -> 1 Jan 2026, without territory exchanges (#35). A 2020 Gemeinde split between several 2026 Gemeinden
             cannot be divided without inventing: its successors get no 2020 value (null).
  jobs       jobs 2024 (STATENT, #8), as in world.json
  lang       language region (SPRGEB2020, #7)
  lu         land use of the hectares whose sample point lies inside the Gemeinde (Arealstatistik #6, latest survey per
             hectare: AS25 where surveyed, else AS18): hectares counted, settlement / agriculture / wooded / unproductive
             (NOAS04 4 main domains), alpine pastures (17-class 9), vineyards (base category 39) and water (17-class
             13-14), as shares. Land area = hectares that are not water (the official `see_flaeche` is 0 for many
             Gemeinden with lakes, so it is not used for densities).
Per canton: residents and jobs summed over its Gemeinden; official area (`kantonsflaeche`); land use over every hectare
inside the canton polygon (including lake parts and Kommunanzen that belong to no Gemeinde).
Swiss totals: sums over all Gemeinden. Ranks and averages are computed in the viewer from these values.
No GDP, income or "gold": there is no official open series for them in SOURCES.md.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pyogrio
import rasterio.features
import shapely
from affine import Affine

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
X = RAW / "x"
OUT = ROOT / "public" / "data" / "cards.json"
BND = X / "swissboundaries3d_2026-01.gpkg" / "swissBOUNDARIES3D_1_5_LV95_LN02.gpkg"
AREAL = next((X / "arealstatistik-zeitreihe.csv").glob("*.csv"))
POP20 = RAW / "hist" / "statpop_2020_gmde.parquet"
CORR = RAW / "hist" / "correspondances_2020_2026.csv"


def main() -> None:
    world = json.loads((ROOT / "public" / "data" / "world.json").read_text())
    by_bfs = {c["bfs"]: c for c in world["cities"]}  # pop 2025, jobs 2024, lang, canton (remapped to 2026)

    # ---- Gemeinde polygons and official areas
    g = pyogrio.read_dataframe(BND, layer="tlm_hoheitsgebiet", columns=["bfs_nummer", "name", "kantonsnummer", "gem_flaeche", "see_flaeche", "icc", "objektart"])
    g = g[(g.icc == "CH") & (g.objektart == "Gemeindegebiet")]
    parts = g.groupby("bfs_nummer")
    gem = {}
    for bfs, df in parts:
        gem[int(bfs)] = {"name": df.name.iloc[0], "canton": int(df.kantonsnummer.iloc[0]),
                         "area": round(float(df.gem_flaeche.max()) / 100, 2), "lake": round(float(df.see_flaeche.max()) / 100, 2)}
    geoms = {int(b): shapely.union_all(shapely.force_2d(df.geometry.values)) for b, df in parts}

    # ---- residents 2020 on the 2026 Gemeinden
    p20 = pd.read_parquet(POP20, columns=["GDENR", "BBTOT"])
    corr = pd.read_csv(CORR)
    to26: dict[int, list[int]] = {}
    for a, b in zip(corr.InitialCode, corr.TerminalCode):
        to26.setdefault(int(a), []).append(int(b))
    pop20: dict[int, float] = {}
    no20: set[int] = set()
    for code, n in zip(p20.GDENR, p20.BBTOT):
        tgt = sorted(set(to26.get(int(code), [int(code)])))
        if len(tgt) > 1:  # split: no way to divide the residents without inventing
            no20.update(tgt)
            continue
        pop20[tgt[0]] = pop20.get(tgt[0], 0) + int(n)

    # ---- land use per Gemeinde: the hectares (centre points) inside each polygon, by a 100 m raster of the polygons
    # raster cells centred on the hectare sample points (E, N): the point itself is tested, not the cell centre
    x0, y0, x1, y1 = 2480000, 1070000, 2840000, 1300000
    W, H = (x1 - x0) // 100 + 1, (y1 - y0) // 100 + 1
    tr = Affine(100, 0, x0 - 50, 0, -100, y1 + 50)
    lab = rasterio.features.rasterize(((geoms[b], b) for b in geoms), out_shape=(H, W), transform=tr, fill=0, dtype="int32")
    kg = pyogrio.read_dataframe(BND, layer="tlm_kantonsgebiet", columns=["kantonsnummer", "icc"])
    kg = kg[kg.icc == "CH"]
    klab = rasterio.features.rasterize(((shapely.force_2d(gm), int(kn)) for gm, kn in zip(kg.geometry.values, kg.kantonsnummer)),
                                       out_shape=(H, W), transform=tr, fill=0, dtype="int32")
    asd = pd.read_csv(AREAL, sep=";", usecols=["E_COORD", "N_COORD", "AS18_4", "AS25_4", "AS18_17", "AS25_17", "AS18_72", "AS25_72"])
    a4 = asd.AS25_4.fillna(asd.AS18_4).astype(int).values
    a17 = asd.AS25_17.fillna(asd.AS18_17).astype(int).values
    a72 = asd.AS25_72.fillna(asd.AS18_72).astype(int).values
    col = ((asd.E_COORD.values - (x0 - 50)) // 100).astype(int)
    row = (((y1 + 50) - asd.N_COORD.values) // 100).astype(int)
    ok = (col >= 0) & (col < W) & (row >= 0) & (row < H)
    owner = np.zeros(len(asd), np.int32)
    owner[ok] = lab[row[ok], col[ok]]
    kowner = np.zeros(len(asd), np.int32)
    kowner[ok] = klab[row[ok], col[ok]]
    full = pd.DataFrame({"g": owner, "k": kowner, "settle": a4 == 1, "agri": a4 == 2, "wood": a4 == 3, "unprod": a4 == 4, "alp": a17 == 9, "vine": a72 == 39,
                         "water": np.isin(a17, [13, 14])})
    KEYS = ("settle", "agri", "wood", "unprod", "alp", "vine", "water")
    df = full[full.g > 0]
    lu = df.groupby("g")[list(KEYS)].sum()
    cnt = df.groupby("g").size()
    kdf = full[full.k > 0]
    klu = kdf.groupby("k")[list(KEYS)].sum()
    kcnt = kdf.groupby("k").size()

    out_g = {}
    for bfs, v in sorted(gem.items()):
        c = by_bfs.get(bfs)
        n = int(cnt.get(bfs, 0))
        rec = {**v, "pop": c["pop"] if c else None, "jobs": c.get("jobs") if c else None, "lang": c.get("lang") if c else None,
               "pop20": None if bfs in no20 or bfs not in pop20 else int(pop20[bfs]), "ha": n}
        if n:
            r = lu.loc[bfs]
            rec["lu"] = {k: round(float(r[k]) / n, 4) for k in KEYS}
        out_g[bfs] = rec

    # ---- cantons: sums over their Gemeinden, official area
    k = pyogrio.read_dataframe(BND, layer="tlm_kantonsgebiet", columns=["kantonsnummer", "kantonsflaeche", "see_flaeche", "icc"], read_geometry=False)
    k = k[k.icc == "CH"].groupby("kantonsnummer").agg({"kantonsflaeche": "max", "see_flaeche": "max"})
    out_c = {}
    for cid in range(1, 27):
        members = [b for b, v in out_g.items() if v["canton"] == cid]
        civ = next(c for c in world["civs"] if c["id"] == cid)
        ha = int(kcnt.get(cid, 0))
        rec = {"name": civ["name"], "abbr": civ["abbr"], "area": round(float(k.loc[cid, "kantonsflaeche"]) / 100, 1),
               "lake": round(float(k.loc[cid, "see_flaeche"]) / 100, 1), "pop": civ["pop"], "jobs": civ["jobs"],
               "gemeinden": len(members), "ha": ha}
        # 2020 only when every member has its 2020 value (else the canton sum would silently be short)
        p20s = [out_g[b]["pop20"] for b in members]
        rec["pop20"] = None if any(v is None for v in p20s) else int(sum(p20s))
        rec["lu"] = {key: round(float(klu.loc[cid, key]) / ha, 4) for key in KEYS} if ha else None
        out_c[cid] = rec

    ch_ha = sum(v["ha"] for v in out_c.values())
    ch = {"pop": sum(c["pop"] for c in world["civs"]), "jobs": sum(c["jobs"] for c in world["civs"]),
          "area": round(sum(v["area"] for v in out_c.values()), 1),
          "pop20": int(sum(v["pop20"] for v in out_c.values() if v["pop20"] is not None)),
          "pop20_complete": all(v["pop20"] is not None for v in out_c.values()),
          "lu": {key: round(float(klu[key].sum()) / ch_ha, 4) for key in KEYS}}
    ch["land"] = round(ch_ha * (1 - ch["lu"]["water"]) / 100, 1)  # km2 of hectares that are not water
    checks = {
        "gemeinden": len(out_g),
        "gemeinden_without_pop2025": sorted(b for b, v in out_g.items() if v["pop"] is None),
        "gemeinden_without_pop2020": sorted(b for b, v in out_g.items() if v["pop20"] is None),
        "pop2020_statpop_total": int(p20.BBTOT.sum()),
        "pop2020_on_2026_gemeinden": int(sum(v["pop20"] for v in out_g.values() if v["pop20"] is not None)),
        "hectares_in_gemeinden": int(cnt.sum()), "hectares_in_cantons": int(ch_ha), "hectares_total": int(len(asd)),
    }
    OUT.write_text(json.dumps({"source": "swissBOUNDARIES3D 2026-01, STATPOP 2020/2025, STATENT 2024, Arealstatistik, SPRGEB2020",
                               "gemeinden": out_g, "cantons": out_c, "ch": ch, "checks": checks}, ensure_ascii=False, separators=(",", ":")))
    print(json.dumps(checks)[:600])
    print("CH", ch)
    print(OUT, OUT.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
