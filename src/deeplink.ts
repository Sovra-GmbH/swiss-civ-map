// Pass 3 step 6 (Europeciv (d)): the link is the view. The URL hash carries the camera, the lens, the selected hex, the
// time slider and the compare mode, e.g.
//   #v=81.00,-46.80,12.0,25,55&l=population&s=5631&t=population:1950&c=canton:1:25
// "#tour=<id>" (pass 3 step 1) keeps working and wins: a tour link starts the tour.
export interface ViewState {
  /** orbit target x/z (world km), distance (km), azimuth and polar angle (degrees) */
  cam?: { x: number; z: number; d: number; az: number; pol: number };
  lens?: string;
  /** pinned hex (index of the 2 km grid) */
  sel?: number;
  /** pinned 500 m tile (axial q, r of the fine grid) */
  fine?: [number, number];
  /** time slider: theme and year */
  time?: { theme: string; year: number };
  /** compare: "lens:<lensB>:<divider 0..1>" or "canton:<a>:<b>" */
  cmp?: string;
  tour?: string;
}

const num = (s: string | undefined) => (s !== undefined && s !== "" && Number.isFinite(Number(s)) ? Number(s) : null);

export function parseHash(hash: string): ViewState {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const v: ViewState = {};
  const tour = p.get("tour");
  if (tour) v.tour = tour;
  const cam = p.get("v")?.split(",").map(num);
  if (cam && cam.length === 5 && cam.every((x) => x !== null)) {
    const [x, z, d, az, pol] = cam as number[];
    if (Math.abs(x) < 1000 && Math.abs(z) < 1000 && d > 0.5 && d < 2000 && pol >= 0 && pol <= 90) v.cam = { x, z, d, az, pol };
  }
  const l = p.get("l");
  if (l && /^[a-z]+$/.test(l)) v.lens = l;
  const f = p.get("f")?.split(",").map(num);
  if (f && f.length === 2 && f.every((x) => x !== null && Number.isInteger(x))) v.fine = [f[0]!, f[1]!];
  const s = num(p.get("s") ?? undefined);
  if (s !== null && s >= 0 && Number.isInteger(s)) v.sel = s;
  const t = p.get("t")?.split(":");
  if (t && t.length === 2 && /^[a-z]+$/.test(t[0]) && num(t[1]) !== null) v.time = { theme: t[0], year: num(t[1])! };
  const c = p.get("c");
  if (c && /^(lens:[a-z]+:[0-9.]+|canton:\d{1,2}:\d{1,2})$/.test(c)) v.cmp = c;
  return v;
}

export function formatHash(v: ViewState): string {
  if (v.tour) return `#tour=${encodeURIComponent(v.tour)}`;
  const parts: string[] = [];
  if (v.cam) {
    const { x, z, d, az, pol } = v.cam;
    parts.push(`v=${x.toFixed(2)},${z.toFixed(2)},${d.toFixed(d < 10 ? 2 : 1)},${Math.round(az)},${Math.round(pol)}`);
  }
  if (v.lens) parts.push(`l=${v.lens}`);
  if (v.sel !== undefined && v.sel >= 0) parts.push(`s=${v.sel}`);
  if (v.fine) parts.push(`f=${v.fine[0]},${v.fine[1]}`);
  if (v.time) parts.push(`t=${v.time.theme}:${v.time.year}`);
  if (v.cmp) parts.push(`c=${v.cmp}`);
  return parts.length ? `#${parts.join("&")}` : "";
}
