"""Sanity checks on public/data/*.json. Exit code 1 if any check fails.

Usage: uv run python pipeline/check.py
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
D = ROOT / "public" / "data"


def main() -> int:
    hexes = json.loads((D / "hexes.json").read_text())
    world = json.loads((D / "world.json").read_text())
    meta = json.loads((D / "meta.json").read_text())
    C, ck = hexes["cols"], meta["checks"]
    n = hexes["count"]
    T = world["terrainClasses"]
    d, x0, y0 = hexes["hexSize"], *hexes["origin"]
    R = d / math.sqrt(3)

    def hex_near(x, y):
        best, bd = -1, 1e18
        for i in range(n):
            cx = x0 + d * (C["q"][i] + C["r"][i] / 2)
            cy = y0 + 1.5 * R * C["r"][i]
            dd = (cx - x) ** 2 + (cy - y) ** 2
            if dd < bd:
                best, bd = i, dd
        return best

    results = []

    def check(name, ok, detail):
        results.append((name, bool(ok), detail))

    pop = sum(C["pop"])
    check("hex count plausible (10k-15k at 2 km)", 10000 <= n <= 15000, f"{n} hexes")
    check("population on hexes = STATPOP hectare sum", pop == ck["statpop_hectare_sum"], f"{pop:,} vs {ck['statpop_hectare_sum']:,}")
    rel = pop / ck["statpop_gemeinde_sum"] - 1
    check("hectare population within 1.5% of official Gemeinde total (hectare cells 1-2 are published as 3)", abs(rel) < 0.015,
          f"{pop:,} vs {ck['statpop_gemeinde_sum']:,} ({rel:+.2%})")
    civ_pop = sum(c["pop"] for c in world["civs"])
    check("canton populations sum to STATPOP Gemeinde total", civ_pop == ck["statpop_gemeinde_sum"], f"{civ_pop:,}")
    check("26 cantons present as civs", len(world["civs"]) == 26 and len(set(C["canton"]) - {0}) == 26, f"{len(world['civs'])} civs, {len(set(C['canton']) - {0})} on hexes")
    check("every canton has a capital", all(c["capitals"] for c in world["civs"]), ", ".join(f"{c['abbr']}={'/'.join(c['capitals'])}" for c in world["civs"]))
    bern = next(c for c in world["cities"] if c["bfs"] == 351)
    check("Bern flagged federal city + cantonal capital", bern["federal"] == 1 and bern["capital"] == 1 and C["city"][bern["hex"]] == 351,
          f"hex {bern['hex']} pop {bern['pop']:,}")
    for k, v in ck["lake_probes"].items():
        check(f"lake present: {k}", v["ok"], f"lake hex {v['nearest_lake_hex']} at {v['km']} km, lake share {v['lake_frac']}")
    jobs = sum(x or 0 for x in C["jobs"])
    check("jobs on hexes = STATENT Gemeinde sum (±0.01%)", abs(jobs / ck["statent_jobs_sum_gemeinden"] - 1) < 1e-4, f"{jobs:,} vs {ck['statent_jobs_sum_gemeinden']:,.0f} (CH total {ck['statent_jobs_total_CH']:,.0f})")
    check("no STATENT Gemeinde left unmatched", not ck["statent_unmatched_gemeinden_2026"], str(ck["statent_unmatched_gemeinden_2026"]))
    # spot checks: well-known places should land in the expected terrain
    spots = {
        "Matterhorn summit (2617100,1091700)": ((2617100, 1091700), {"mountain", "glacier"}),
        "Aletsch glacier (2645000,1145000)": ((2645000, 1145000), {"glacier"}),
        "Zürich HB (2683100,1248000)": ((2683100, 1248000), {"urban"}),
        "Geneva Plainpalais (2499900,1117000)": ((2499900, 1117000), {"urban"}),
        "Lavaux, Chexbres (2549000,1148000)": ((2549000, 1148000), {"vineyard"}),
        "Seeland, Ins (2573000,1206000)": ((2573000, 1206000), {"plains", "marsh"}),
    }
    for name, ((x, y), want) in spots.items():
        h = hex_near(x, y)
        got = T[C["terrain"][h]]
        check(f"terrain spot check: {name}", got in want, f"hex {h}: {got} (elev {C['elev'][h]} m, place {C['place'][h] or '-'})")
    big = sorted(world["cities"], key=lambda c: -c["pop"])[:5]
    check("five largest cities are Zürich, Genève, Basel, Lausanne, Bern", [c["bfs"] for c in big] == [261, 6621, 2701, 5586, 351],
          ", ".join(f"{c['name']} {c['pop']:,}" for c in big))
    top = max(range(n), key=lambda i: C["trains"][i] or 0)
    check("busiest rail hex (GTFS departures/day) is Zürich HB", C["station"][top] == "Zürich HB", f"hex {top}: {C['station'][top]} {C['trains'][top]:,} departures/day summed over its stations ({meta['gtfsDay']})")
    sizes = {f: (D / f).stat().st_size for f in ("hexes.json", "world.json", "meta.json")}
    check("data payload < 10 MB (uncompressed)", sum(sizes.values()) < 10e6, ", ".join(f"{k} {v / 1e6:.2f} MB" for k, v in sizes.items()))

    # ---- step 2 time slider (public/data/history.json), when it has been built
    hp = D / "history.json"
    if hp.exists():
        hist = json.loads(hp.read_text())
        hc = hist["checks"]
        check("history: re-routing the 2026 GTFS reproduces every rail edge", hc["rail_2026_reproduced_edges_equal"] == hc["rail_2026_edges"],
              f"{hc['rail_2026_reproduced_edges_equal']}/{hc['rail_2026_edges']} edges equal")
        tot = hist["population"]["total"]
        check("history: hectare population years land on the hexes (>= 99.7 %)",
              all(hc[f"pop_{y}_on_hexes"] >= 0.997 * hc[f"pop_{y}_hectare_sum"] for y in ("1990", "2000", "2010", "2015", "2020", "2025")),
              ", ".join(f"{y} {hc[f'pop_{y}_on_hexes'] / hc[f'pop_{y}_hectare_sum']:.4f}" for y in ("1990", "2000", "2010", "2015", "2020", "2025")))
        check("history: census totals 1850-1970 match the published Swiss totals", [tot[y] for y in ("1850", "1900", "1950", "1970")] == [2392740, 3315443, 4714992, 6269783],
              ", ".join(f"{y} {tot[y]:,}" for y in ("1850", "1900", "1950", "1970")))
        ga = hist["glaciers"]["areaKm2"]
        ys = sorted(ga)
        check("history: glacier area shrinks from inventory to inventory", all(ga[a] > ga[b] for a, b in zip(ys, ys[1:])),
              ", ".join(f"{y} {ga[y]} km2" for y in ys))
        check("history: 2025 hectare population equals the 2025 hex layer", hc["pop_2025_on_hexes"] == sum(C["pop"]),
              f"{hc['pop_2025_on_hexes']:,} vs {sum(C['pop']):,}")
        rail_years = sorted(y for y in hist["rail"]["trips"] if y != "2026")
        check("history: the Monte Ceneri summit line carries trains before the base tunnel (>= 50/day)",
              all(hc.get(f"rail_{y}_monte_ceneri_summit_trips", 0) >= 50 for y in rail_years) and hc["rail_ceneri_tunnel_names"] == ["Galleria di Base del Ceneri"],
              ", ".join(f"{y} {hc.get(f'rail_{y}_monte_ceneri_summit_trips')}" for y in rail_years))
        low = {y: hc[f"rail_{y}_edges_below_30pct_of_other_years"] for y in sorted(hist["rail"]["trips"])}
        check("history: no rail year is missing whole networks (<= 80 edges far below both other years)", all(v <= 80 for v in low.values()),
              ", ".join(f"{y} {v}" for y, v in low.items()))
        check("history: 1990 hectare file without Liechtenstein; few census Gemeinden blank (<= 10)",
              20000 < hc["pop_1990_liechtenstein_dropped"] < 40000 and all(hc[f"pop_{y}_gemeinden_blank"] <= 10 for y in ("1850", "1900", "1950", "1970")),
              f"LI {hc['pop_1990_liechtenstein_dropped']:,} dropped; blank " + ", ".join(f"{y} {hc[f'pop_{y}_gemeinden_blank']}" for y in ("1850", "1900", "1950", "1970")))

    # (c) step 2: canton and Gemeinde cards (public/data/cards.json, pipeline/build_cards.py)
    cpath = Path(__file__).resolve().parents[1] / "public" / "data" / "cards.json"
    if cpath.exists():
        cd = json.loads(cpath.read_text())
        G, K = cd["gemeinden"], cd["cantons"]
        g25 = sum(v["pop"] for v in G.values())
        check("cards: Gemeinde residents 2025 sum to the STATPOP Gemeinde total", g25 == ck["statpop_gemeinde_sum"], f"{g25:,} vs {ck['statpop_gemeinde_sum']:,}")
        g20 = sum(v["pop20"] for v in G.values() if v["pop20"] is not None)
        check("cards: every 2020 resident (STATPOP 2020) lands on a 2026 Gemeinde", g20 == cd["checks"]["pop2020_statpop_total"] and not cd["checks"]["gemeinden_without_pop2020"],
              f"{g20:,} of {cd['checks']['pop2020_statpop_total']:,}; without 2020 value: {cd['checks']['gemeinden_without_pop2020']}")
        bad_c = [k for k, v in K.items() if v["pop"] != sum(g["pop"] for g in G.values() if str(g["canton"]) == k)]
        check("cards: canton residents = sum of their Gemeinden", not bad_c, f"{len(K)} cantons" + (f", mismatch {bad_c}" if bad_c else ""))
        ar = sum(v["area"] for v in K.values())
        check("cards: canton areas add up to Switzerland (41,285 km2 +- 0.1 %)", abs(ar / 41285 - 1) < 0.001, f"{ar:,.1f} km2")
        check("cards: every Arealstatistik hectare lies in a canton (canton land use includes lakes outside Gemeinden)",
              cd["checks"]["hectares_in_cantons"] == cd["checks"]["hectares_total"], f"{cd['checks']['hectares_in_cantons']:,} of {cd['checks']['hectares_total']:,}")
        lu = cd["ch"]["lu"]
        check("cards: land-use main domains sum to 100 % and wooded is 30-34 %", abs(sum(lu[k] for k in ("settle", "agri", "wood", "unprod")) - 1) < 0.002 and 0.30 < lu["wood"] < 0.34,
              ", ".join(f"{k} {v:.3f}" for k, v in lu.items()))

    # pass 3 step 6: the fine (~500 m) grid holds the same totals as the 2 km grid (re-aggregated, not stretched)
    fpath = Path(__file__).resolve().parents[1] / "public" / "fine" / "index.json"
    if fpath.exists():
        import gzip as _gz
        import numpy as _np
        fi = json.loads(fpath.read_text())
        fpop, farea, nhex = 0, 0.0, 0
        for k in fi["tiles"]:
            buf = _gz.decompress((fpath.parent / f"{k}.bin").read_bytes())
            n_ = int(_np.frombuffer(buf[:4], "<u4")[0]); o_ = 4
            for c_ in fi["cols"]:
                a_ = _np.frombuffer(buf[o_:o_ + n_ * _np.dtype(c_["type"]).itemsize], _np.dtype(c_["type"]).newbyteorder("<"))
                o_ += n_ * _np.dtype(c_["type"]).itemsize
                if c_["name"] == "pop": fpop += int(a_.sum())
                if c_["name"] == "area_km2": farea += float(a_.sum()) / c_["scale"]
            nhex += n_
        cpop, carea = sum(C["pop"]), sum(v for v in C["area_km2"] if v)
        check("fine grid: same residents and area as the 2 km grid (border hectares aside, < 0.01 % / 0.1 %)",
              abs(fpop / cpop - 1) < 1e-4 and abs(farea / carea - 1) < 1e-3 and nhex == fi["count"],
              f"{nhex:,} hexes, residents {fpop:,} vs {cpop:,}, area {farea:,.1f} vs {carea:,.1f} km2")

    w = max(len(r[0]) for r in results)
    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name.ljust(w)}  {detail}")
    bad = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(bad)}/{len(results)} checks passed")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
