"""The swissALTIRegio relief grids in data/raw, as written by pipeline/fetch.py (fetch_dem_exact).

  swissaltiregio_50m.tif   samples on multiples of 50 m (LV95): each the mean of the 50 m square centred on it. The
                           samples are the vertices of the terrain mesh; a 100 m land-cover cell [E, E+100] x [N-100, N]
                           has a sample at its centre (E+50, N-50), on the middles of its edges and on its corners.
  swissaltiregio_100m.tif  pixels on the 100 m hectare grid: each the mean of its 10 x 10 source pixels.

Every reader opens them with open_dem(): it refuses a grid without the tag of the full-resolution read. Older reads went
through the COG's overviews and sat 20 m (50 m grid) and ~35-40 m (100 m grid) east and south of the terrain.
"""
from __future__ import annotations

from pathlib import Path

TAG = ("SWISSCIV_DEM_READ", "full-resolution box average v1")


def tagged(path: Path) -> bool:
    """True if `path` exists and was written by the full-resolution read."""
    import rasterio

    if not Path(path).exists():
        return False
    with rasterio.open(path) as src:
        return src.tags().get(TAG[0]) == TAG[1]


def open_dem(path: Path):
    """rasterio dataset of a relief grid; AssertionError for a stale (untagged) grid."""
    import rasterio

    src = rasterio.open(path)
    if src.tags().get(TAG[0]) != TAG[1]:
        src.close()
        raise AssertionError(f"{Path(path).name}: not the aligned full-resolution read; rerun `uv run python pipeline/fetch.py dem`")
    return src
