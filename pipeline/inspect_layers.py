"""Print layers / columns / counts for vector files given as args (dev helper)."""
import sys, pyogrio
for p in sys.argv[1:]:
    try:
        layers = pyogrio.list_layers(p)
    except Exception as e:
        print(p, "ERR", e); continue
    print("##", p)
    for name, gt in layers:
        info = pyogrio.read_info(p, layer=name)
        print(f"  {name} [{gt}] n={info['features']} crs={info['crs']} cols={list(info['fields'])[:25]}")
