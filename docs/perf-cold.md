# Cold first load

Measured by `scripts/perf-cold.mjs`: production build (`dist/`) served by `vite preview` (it gzips JSON like a production
host; the .bin files are gzip streams already), headless Chromium with an empty cache. Desktop 1440×900; phone 390×844 (iPhone 14 profile). "fast 3G" = Lighthouse's mobile
link: 1.6 Mbit/s down, 750 kbit/s up, 150 ms RTT. Unthrottled values are the median of 3 runs; fast 3G is one run.

- **First render**: the first frame that draws relief tiles after the loading curtain lifts (mark `map:first-render`).
- **Interactive**: the first moment a mouse move over the map hovers a hex.
- **Bytes / requests**: as transferred (encoded), until interactive and for the whole cold load (until the network is idle for 3 s).
  Unthrottled, the deferred files (100 m land cover, geography) already arrive before the hover probe answers, so the
  bytes "until interactive" there include them; on fast 3G they do not.
- On fast 3G the first view (8.8 s after items 1-4) has no geography yet (lake surfaces, rivers, roads), and the search
  does not know lake and pass names yet: they follow, about 0.9 MB more. Each fast-3G figure is a single run.

| Run | Viewport / network | First render | Interactive | Until interactive | Whole cold load |
|---|---|---|---|---|---|
| before (7582a79) | desktop/unthrottled | 351 ms | 432 ms | 3.92 MB, 38 req | 5.36 MB, 62 req |
| before (7582a79) | desktop/fast3g | 19704 ms | 19780 ms | 3.62 MB, 38 req | 5.36 MB, 62 req |
| before (7582a79) | phone/unthrottled | 335 ms | 406 ms | 3.73 MB, 30 req | 4.60 MB, 30 req |
| before (7582a79) | phone/fast3g | 19695 ms | 19766 ms | 3.62 MB, 30 req | 4.60 MB, 30 req |
| after item 1 | desktop/unthrottled | 317 ms | 436 ms | 4.09 MB, 39 req | 5.53 MB, 63 req |
| after item 1 | desktop/fast3g | 8803 ms | 8878 ms | 1.56 MB, 39 req | 5.53 MB, 63 req |
| after item 1 | phone/unthrottled | 299 ms | 377 ms | 3.91 MB, 31 req | 4.77 MB, 31 req |
| after item 1 | phone/fast3g | 8753 ms | 8816 ms | 1.56 MB, 31 req | 4.77 MB, 31 req |
| after items 1-4 | desktop/unthrottled | 333 ms | 417 ms | 3.91 MB, 31 req | 4.78 MB, 31 req |
| after items 1-4 | desktop/fast3g | 8820 ms | 8898 ms | 1.56 MB, 31 req | 4.78 MB, 31 req |
| after items 1-4 | phone/unthrottled | 313 ms | 457 ms | 3.91 MB, 31 req | 4.78 MB, 31 req |
| after items 1-4 | phone/fast3g | 8798 ms | 8934 ms | 1.56 MB, 31 req | 4.78 MB, 31 req |

## before (7582a79): what the desktop cold load transfers (2026-11-28 15:50 UTC)

| File | Requests | MB |
|---|---|---|
| terrain/landcover.bin | 1 | 1.84 |
| relief tiles | 44 | 1.04 |
| geo/geo.json | 1 | 0.87 |
| data/hexes.json | 1 | 0.47 |
| terrain/lakesd.bin | 1 | 0.39 |
| assets (js/css) | 2 | 0.23 |
| data/world.json | 1 | 0.16 |
| terrain/snow/m11.bin | 1 | 0.10 |
| terrain/lakelevels.bin | 1 | 0.09 |
| terrain/border.bin | 1 | 0.04 |
| terrain/index.json | 2 | 0.04 |
| data/meta.json | 1 | 0.03 |
| terrain/hexelev.json | 1 | 0.03 |
| data/names.json | 1 | 0.02 |
| index.html | 1 | 0.00 |
| data/tours.json | 1 | 0.00 |
| buildings/* | 1 | 0.00 |

## after item 1: what the desktop cold load transfers (2026-11-28 15:55 UTC)

| File | Requests | MB |
|---|---|---|
| terrain/landcover.bin | 1 | 1.84 |
| relief tiles | 44 | 1.04 |
| geo/geo.json | 1 | 0.87 |
| data/hexes.json | 1 | 0.47 |
| terrain/lakesd.bin | 1 | 0.39 |
| assets (js/css) | 2 | 0.23 |
| data/world.json | 1 | 0.16 |
| terrain/landcover-c4.bin | 1 | 0.15 |
| terrain/snow/m11.bin | 1 | 0.10 |
| terrain/lakelevels.bin | 1 | 0.09 |
| terrain/lakesd-c4.bin | 1 | 0.05 |
| terrain/border.bin | 1 | 0.04 |
| data/meta.json | 1 | 0.03 |
| terrain/hexelev.json | 1 | 0.03 |
| terrain/index.json | 1 | 0.02 |
| data/names.json | 1 | 0.02 |
| index.html | 1 | 0.00 |
| data/tours.json | 1 | 0.00 |

## after items 1-4: what the desktop cold load transfers (2026-11-28 17:01 UTC)

| File | Requests | MB |
|---|---|---|
| terrain/landcover.bin | 1 | 1.84 |
| geo/geo.json | 1 | 0.87 |
| data/hexes.json | 1 | 0.47 |
| terrain/lakesd.bin | 1 | 0.39 |
| relief tiles | 12 | 0.29 |
| assets (js/css) | 2 | 0.23 |
| data/world.json | 1 | 0.16 |
| terrain/landcover-c4.bin | 1 | 0.15 |
| terrain/snow/m11.bin | 1 | 0.10 |
| terrain/lakelevels.bin | 1 | 0.09 |
| terrain/lakesd-c4.bin | 1 | 0.05 |
| terrain/border.bin | 1 | 0.04 |
| data/meta.json | 1 | 0.03 |
| terrain/hexelev.json | 1 | 0.03 |
| terrain/index.json | 1 | 0.02 |
| data/names.json | 1 | 0.02 |
| index.html | 1 | 0.00 |
| data/tours.json | 1 | 0.00 |
