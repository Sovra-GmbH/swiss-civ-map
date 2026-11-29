"""List STAC items/assets for candidate collections (writes data/raw/stac_probe.json)."""
import json, sys, requests
ROOT = "https://data.geo.admin.ch/api/stac/v0.9/collections"
IDS = sys.argv[1:]
out = {}
for cid in IDS:
    try:
        r = requests.get(f"{ROOT}/{cid}/items", params={"limit": 100}, timeout=60)
        r.raise_for_status()
        feats = r.json().get("features", [])
        out[cid] = [{"id": f["id"], "assets": {k: {"href": a["href"], "type": a.get("type")} for k, a in f["assets"].items()}} for f in feats]
    except Exception as e:
        out[cid] = {"error": str(e)}
json.dump(out, open("data/raw/stac_probe.json", "w"), indent=1)
for cid, items in out.items():
    if isinstance(items, dict):
        print(cid, "ERROR", items["error"]); continue
    print(f"== {cid}: {len(items)} items")
    for it in items[-3:]:
        print("  ", it["id"], "|", " ".join(sorted(it["assets"].keys()))[:400])
