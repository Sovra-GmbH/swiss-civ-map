"""The full-resolution swissALTIRegio read fetches every COG tile once (pipeline/fetch.py read_dem_grids).

Usage: uv run python pipeline/check_fetch.py [--full]

GDAL reads the COG through a local HTTP proxy that forwards each request to data.geo.admin.ch and counts the bytes of
every response. On a subset strip (E 2600-2620 km, N 1150-1250 km: 20 stripes) it runs
  before: the reader up to 2026-11-28 (every stripe opens the file and reads its own window: the tile row two stripes
          share is fetched twice), kept here as the reference;
  after:  read_dem_grids (bands along the COG's tile rows, each fetched once, stripes cut from memory);
and checks that both give bit-identical grids, equal to the same cells of the committed data/raw grids. From the
COG's tile byte counts it models the bytes of both readers for that strip and for the full extent. --full also runs
read_dem_grids over the full extent through the proxy (4.8 GB) and compares it with the committed grids cell by cell.
The proxy also logs every requested byte range, so bytes asked for more than once are counted directly. Exit code 1 if
the new reader asks for more than 1 % of its bytes twice on the subset (2 % on the full extent, where GDAL's read-ahead
at the end of a band can race the worker fetching the next band), fetches more than the unique tiles (+3 %) on the
subset, or if any output differs.

Measured 28 Nov 2026: subset before 140.2 MB (46.7 MB asked twice), after 94.1 MB (0 MB twice; the unique tiles are
93.4 MB). Full extent after: 5.13 GB in 81 s (60 MB twice; 0.23 GB of read-ahead past the window's tiles), before
modelled at 7.29 GB; the grids are bit-identical to the committed ones.
"""
from __future__ import annotations

import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import rasterio
import requests
from rasterio.windows import Window

sys.path.insert(0, str(Path(__file__).parent))
from dem import open_dem  # noqa: E402
from fetch import DEM_E0, DEM_E1, DEM_ENV, DEM_N0, DEM_N1, DEM_STRIPE, DEM_URL, _reduce_stripe, dem_layout, read_dem_grids  # noqa: E402

RAW = Path(__file__).resolve().parents[1] / "data" / "raw"
UPSTREAM = "https://data.geo.admin.ch"
SUBSET = (2600000, 2620000, 1150000, 1250000)
UA = "swiss-civ-map-pipeline (fetch byte check)"


class Counter:
    """Response bytes and requests, and the byte ranges asked for (to find bytes fetched more than once)."""

    def __init__(self):
        self.lock = threading.Lock()
        self.reset()

    def add(self, n, ranges=()):
        with self.lock:
            self.bytes += n
            self.requests += 1
            self.ranges.extend(ranges)

    def reset(self):
        self.bytes = self.requests = 0
        self.ranges = []

    def duplicate_bytes(self) -> int:
        """bytes asked for more than once (sum of all range lengths minus the length of their union)"""
        rs = sorted(self.ranges)
        total = sum(b - a + 1 for a, b in rs)
        union, cur_a, cur_b = 0, None, None
        for a, b in rs:
            if cur_b is None or a > cur_b + 1:
                if cur_b is not None:
                    union += cur_b - cur_a + 1
                cur_a, cur_b = a, b
            else:
                cur_b = max(cur_b, b)
        if cur_b is not None:
            union += cur_b - cur_a + 1
        return total - union


def start_proxy(counter: Counter):
    local = threading.local()

    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _fwd(self, method):
            s = getattr(local, "s", None) or requests.Session()
            local.s = s
            hdr = {"User-Agent": UA}
            if "Range" in self.headers:
                hdr["Range"] = self.headers["Range"]
            r = s.request(method, UPSTREAM + self.path, headers=hdr, timeout=120)
            body = r.content if method == "GET" else b""
            ranges = []
            if method == "GET" and self.headers.get("Range", "").startswith("bytes="):
                for part in self.headers["Range"][6:].split(","):
                    a, _, b = part.strip().partition("-")
                    if a and b:
                        ranges.append((int(a), int(b)))
            counter.add(len(body), ranges)
            self.send_response(r.status_code)
            for k in ("Content-Type", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag"):
                if k in r.headers:
                    self.send_header(k, r.headers[k])
            self.send_header("Content-Length", str(len(body)) if method == "GET" else r.headers.get("Content-Length", "0"))
            self.end_headers()
            if body:
                self.wfile.write(body)

        def do_GET(self):
            self._fwd("GET")

        def do_HEAD(self):
            self._fwd("HEAD")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def read_stripes_before(url: str, e0, e1, n0, n1, threads=4):
    """The reader up to 2026-11-28: one window per stripe, each through a newly opened dataset."""
    with rasterio.Env(**DEM_ENV), rasterio.open("/vsicurl/" + url) as src:
        L = dem_layout(src.transform, e0, e1, n0, n1)
    g50 = np.full((L["n50r"], L["n50c"]), np.nan, np.float32)
    g100 = np.full((L["n100r"], L["n100c"]), np.nan, np.float32)

    def one(s):
        k0, nrows, rows50 = L["spans"][s]
        with rasterio.Env(**DEM_ENV), rasterio.open("/vsicurl/" + url) as src:
            a = src.read(1, window=Window(L["c0"], k0, L["width"], nrows))
        return s, rows50, *_reduce_stripe(a, rows50, L["n50c"], L["n100c"])

    with ThreadPoolExecutor(threads) as ex:
        for s, rows50, a50, a100 in ex.map(one, range(len(L["spans"]))):
            g50[s * DEM_STRIPE:s * DEM_STRIPE + rows50] = a50
            r100 = s * DEM_STRIPE // 2
            n = min(a100.shape[0], g100.shape[0] - r100)
            g100[r100:r100 + n] = a100[:n]
    return g50, g100


def tile_model(e0, e1, n0, n1):
    """Bytes of the COG tiles each reader needs (from the file's tile byte counts): (before, after = unique tiles)."""
    with rasterio.Env(**DEM_ENV), rasterio.open("/vsicurl/" + DEM_URL) as src:
        L = dem_layout(src.transform, e0, e1, n0, n1)
        bh, bw = src.block_shapes[0]
        cols = range(L["c0"] // bw, (L["c0"] + L["width"] - 1) // bw + 1)
        row_bytes = {}

        def rb(i):
            if i not in row_bytes:
                row_bytes[i] = sum(src.block_size(1, i, j) for j in cols)
            return row_bytes[i]

        before = sum(rb(i) for k0, nr, _ in L["spans"] for i in range(k0 // bh, (k0 + nr - 1) // bh + 1))
        K0, K1 = L["spans"][0][0], max(k + nr for k, nr, _ in L["spans"])
        after = sum(rb(i) for i in range(K0 // bh, (K1 - 1) // bh + 1))
    return before, after


def committed(e0, e1, n0, n1):
    """The same cells of the committed data/raw grids."""
    with open_dem(RAW / "swissaltiregio_50m.tif") as s:
        c, r = round((e0 - (s.transform.c + 25)) / 50), round(((s.transform.f - 25) - n1) / 50)
        a50 = s.read(1, window=Window(c, r, (e1 - e0) // 50 + 1, (n1 - n0) // 50 + 1))
    with open_dem(RAW / "swissaltiregio_100m.tif") as s:
        c, r = round((e0 - s.transform.c) / 100), round((s.transform.f - n1) / 100)
        a100 = s.read(1, window=Window(c, r, (e1 - e0) // 100, (n1 - n0) // 100))
    return a50, a100


def same(a, b, nodata=3.3999999521443642e38) -> bool:
    """bit-identical, with NaN in memory standing for the files' nodata value"""
    a = np.where(np.isfinite(a), a, nodata).astype(np.float32)
    b = np.where(np.isfinite(b), b, nodata).astype(np.float32)
    return a.shape == b.shape and a.tobytes() == b.tobytes()


def main() -> int:
    counter = Counter()
    srv, base = start_proxy(counter)
    url = base + DEM_URL[len(UPSTREAM):]
    bad = []
    e0, e1, n0, n1 = SUBSET
    print(f"subset E {e0 // 1000}-{e1 // 1000} km, N {n0 // 1000}-{n1 // 1000} km ({-(-((n1 - n0) // 50 + 1) // DEM_STRIPE)} stripes)")
    m_before, m_after = tile_model(*SUBSET)
    res = {}
    for name, fn in (("before", read_stripes_before), ("after", lambda *a: read_dem_grids(*a)[:2])):
        counter.reset()
        t0 = time.time()
        g50, g100 = fn(url, *SUBSET)
        res[name] = (g50, g100, counter.bytes, counter.requests, time.time() - t0, counter.duplicate_bytes())
        print(f"  {name:6s}: {counter.bytes / 1e6:8.1f} MB in {counter.requests:4d} requests, {time.time() - t0:5.1f} s; "
              f"asked for more than once: {res[name][5] / 1e6:.1f} MB")
    print(f"  model (COG tile byte counts): before {m_before / 1e6:.1f} MB, after {m_after / 1e6:.1f} MB (the unique tiles)")
    c50, c100 = committed(*SUBSET)
    ok_same = same(res["before"][0], res["after"][0]) and same(res["before"][1], res["after"][1])
    ok_comm = same(res["after"][0], c50) and same(res["after"][1], c100)
    print(f"  before == after, bit for bit: {ok_same}; after == committed data/raw grids: {ok_comm}")
    if not (ok_same and ok_comm):
        bad.append("outputs differ")
    # the new reader asks for no byte twice, beyond each open re-reading the file header (5 opens, < 1 % here)
    if res["after"][5] > 0.01 * res["after"][2]:
        bad.append(f"after asked for {res['after'][5] / 1e6:.1f} MB more than once")
    if res["after"][2] > m_after * 1.03:
        bad.append(f"after fetched {res['after'][2] / 1e6:.1f} MB > unique tiles {m_after / 1e6:.1f} MB + 3 %")
    if not res["after"][2] < res["before"][2]:
        bad.append("after did not fetch less than before")
    f_before, f_after = tile_model(DEM_E0, DEM_E1, DEM_N0, DEM_N1)
    print(f"full extent, modelled: before {f_before / 1e9:.2f} GB, after {f_after / 1e9:.2f} GB "
          f"(measured / modelled on the subset: before {res['before'][2] / m_before:.3f}, after {res['after'][2] / m_after:.3f})")
    if "--full" in sys.argv:
        counter.reset()
        t0 = time.time()
        g50, g100, _ = read_dem_grids(url, DEM_E0, DEM_E1, DEM_N0, DEM_N1)
        f50, f100 = committed(DEM_E0, DEM_E1, DEM_N0, DEM_N1)
        ok = same(g50, f50) and same(g100, f100)
        dup = counter.duplicate_bytes()
        print(f"full extent, measured: after {counter.bytes / 1e9:.2f} GB in {counter.requests} requests, {time.time() - t0:.0f} s; "
              f"asked for more than once: {dup / 1e6:.1f} MB; beyond the needed tiles: {(counter.bytes - dup - f_after) / 1e6:.0f} MB "
              f"(GDAL's read-ahead past the window's tiles and the file header); == committed grids bit for bit: {ok}")
        if not ok:
            bad.append("full read differs from the committed grids")
        # over the full extent, GDAL's read-ahead at the end of one band can race the worker that fetches the next band
        # (measured 2026-11-28: 60 MB of 5.13 GB, 1.2 %; with one worker 1.1 MB, but 150 s instead of 81 s)
        if dup > 0.02 * counter.bytes:
            bad.append(f"full read asked for {dup / 1e6:.0f} MB more than once")
    srv.shutdown()
    print("FAILED: " + "; ".join(bad) if bad else "fetch OK: every COG tile fetched once, output bit-identical")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
