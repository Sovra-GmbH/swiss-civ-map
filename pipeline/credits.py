"""Credits and the in-app Almanac, parsed from SOURCES.md (the single source of truth for what the map uses).

Usage: uv run python pipeline/credits.py   refreshes `credits`, `almanac` and `sourceFiles` in public/data/meta.json
                                           (build_hexes.py writes `credits` and `sourceFiles` when it rebuilds everything)

almanac = {licences: [{key, text, url}], notes: [{title, md}]}: the licence keys at the top of SOURCES.md and its
method sections (dropped layers, pass 2, pass 3 steps, polish additions) as Markdown, shown as written.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def parse_credits(root: Path = ROOT) -> list[dict]:
    credits = []
    for line in (root / "SOURCES.md").read_text().splitlines():
        cells = [x.strip() for x in line.strip().strip("|").split("|")]
        if len(cells) == 8 and re.fullmatch(r"\d+[ab]?", cells[0]):
            clean = lambda v: re.sub(r"[`*]", "", v)  # noqa: E731
            credits.append({"n": cells[0], "layer": clean(cells[1]), "publisher": clean(cells[2]), "dataset": clean(cells[3]),
                            "download": clean(cells[4]), "licence": clean(cells[5]), "credit": clean(cells[6]), "status": clean(cells[7])})
    return credits


def parse_almanac(root: Path = ROOT) -> dict:
    text = (root / "SOURCES.md").read_text()
    licences = []
    for m in re.finditer(r"^- \*\*(.+?)\*\*\s*(?:\((.*?)\))?:\s*(.*)$", text.split("| # |")[0], re.M):
        # keep the licence's own conditions, e.g. ("Open use. Must provide the source.")
        body = " ".join(x for x in (m.group(2), m.group(3)) if x).strip()
        url = re.search(r"https?://[^\s)]+", m.group(3) or "")
        licences.append({"key": m.group(1), "text": body, "url": url.group(0).rstrip(".,;:") if url else ""})
    notes = []
    # the method sections after the source tables: "## Dropped / degraded layers" and everything below
    body = text[text.index("## Dropped / degraded layers"):] if "## Dropped / degraded layers" in text else ""
    for chunk in re.split(r"^(?=##+ )", body, flags=re.M):
        if not chunk.strip():
            continue
        title, _, md = chunk.partition("\n")
        notes.append({"title": title.lstrip("#").strip(), "level": len(title) - len(title.lstrip("#")), "md": md.strip()})
    return {"licences": licences, "notes": notes}


def source_files(root: Path = ROOT) -> dict:
    manifest = json.loads((root / "data" / "sources_manifest.json").read_text())
    return {k: [{"url": f["url"], "file": f["file"], "sha256": f["sha256"]} for f in v.get("files", [])] for k, v in manifest.items()}


if __name__ == "__main__":
    p = ROOT / "public" / "data" / "meta.json"
    meta = json.loads(p.read_text())
    meta["credits"] = parse_credits()
    meta["almanac"] = parse_almanac()
    meta["sourceFiles"] = source_files()
    p.write_text(json.dumps(meta, ensure_ascii=False, indent=1, default=str))
    print(len(meta["credits"]), "credits,", len(meta["almanac"]["notes"]), "notes,", len(meta["almanac"]["licences"]), "licences,",
          sum(len(v) for v in meta["sourceFiles"].values()), "source files")
