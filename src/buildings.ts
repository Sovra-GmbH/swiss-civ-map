// 3D buildings for the largest cities (pipeline/build_buildings.py, swissBUILDINGS3D 3.0). Heights are true metres (not
// exaggerated with the relief), the base sits on the relief. City files are loaded only when the camera is close.
// Polish 4: walls rise to the building's real eave (lowest roof point); a pitched roof (ridge > 1.2 m above the eave)
// is drawn as a hip-style roof up to the real ridge height, a flat roof stays flat. Wall and roof colours are symbolic
// (stucco walls, tile or slate pitched roofs, grey flat roofs, concrete for tall buildings), walls are darker at the
// foot (simple ambient occlusion).
import * as THREE from "three";
import { fetchBin } from "./terrain";
import { LOW_POWER, type HexMap } from "./map";

interface BCity { bfs: number; name: string; e: number; n: number; radius_km: number; outer_km?: number; buildings: number; points: number; bytes: number }

const SHOW_KM = LOW_POWER ? 22 : 40; // camera distance below which buildings are drawn
const LOAD_KM = 14; // ... and the orbit target must be this close to the city circle

export class Buildings {
  readonly group = new THREE.Group();
  private cities: BCity[] = [];
  private meshes = new Map<number, THREE.Mesh | "loading">();
  private invExag = { value: 1 };
  // roof normals: in true proportions under the fixed map light; under the real sun (whose height the map stretches by
  // the exaggeration) they follow the terrain's convention, so a face is lit exactly when it is lit by the real sun
  private nrmY = { value: 1 };
  private lastCheck = 0;
  /** polish 2: buildings fade in and out (screen-door dither) instead of popping */
  private groupFade = 0;
  private lastT = 0;
  /** the Buildings overlay switch */
  enabled = true;
  stats = { cities: 0, buildings: 0, triangles: 0, bytes: 0 };

  constructor(private map: HexMap) {
    this.invExag.value = 1 / map.exag;
    map.onExag.push((e) => { this.invExag.value = 1 / e; });
    map.onFrame.push(() => this.update());
  }

  /** Load the city list (deferred until the first view is interactive: buildings only show close up). */
  start() {
    if (this.started) return;
    this.started = true;
    fetch("buildings/index.json").then((r) => (r.ok ? r.json() : { cities: [] })).then((j: { cities: BCity[] }) => { this.cities = j.cities; }).catch(() => {});
  }
  private started = false;

  /** One material per city (its own fade value); same shader program for all. */
  private makeMaterial(): THREE.MeshStandardMaterial {
    const fade = { value: 0 };
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
    m.onBeforeCompile = (sh) => {
      sh.uniforms.uInvExag = this.invExag;
      sh.uniforms.uNrmY = this.nrmY;
      sh.uniforms.uFade = fade;
      sh.vertexShader = "attribute float aH;\nuniform float uInvExag;\nuniform float uNrmY;\n" + sh.vertexShader
        // heights are true metres inside the exaggerated relief group; uNrmY = exag undoes the group's y scale for the
        // normals (map light), 1 keeps the terrain's convention (real sun)
        .replace("#include <beginnormal_vertex>", "#include <beginnormal_vertex>\n  objectNormal.y *= uNrmY;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\n  transformed.y += aH * uInvExag;");
      sh.fragmentShader = "uniform float uFade;\n" + sh.fragmentShader.replace("#include <clipping_planes_fragment>", `#include <clipping_planes_fragment>
  if (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) >= uFade) discard;`);
    };
    m.customProgramCacheKey = () => "swiss-buildings-4";
    m.userData.fade = fade;
    // shadows: the same extrusion and the same fade (the default depth material would cast flat, unfaded shadows)
    const dm = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    dm.onBeforeCompile = (sh) => {
      sh.uniforms.uInvExag = this.invExag;
      sh.uniforms.uFade = fade;
      sh.vertexShader = "attribute float aH;\nuniform float uInvExag;\n" + sh.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n  transformed.y += aH * uInvExag;");
      sh.fragmentShader = "uniform float uFade;\n" + sh.fragmentShader.replace("#include <clipping_planes_fragment>", `#include <clipping_planes_fragment>
  if (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) >= uFade) discard;`);
    };
    dm.customProgramCacheKey = () => "swiss-buildings-depth-1";
    m.userData.depth = dm;
    return m;
  }

  private update() {
    this.nrmY.value = this.map.realSunOn ? 1 : 1 / this.invExag.value;
    const d = this.map.distance();
    const now = performance.now();
    const dt = Math.min(100, now - this.lastT);
    this.lastT = now;
    this.groupFade = Math.min(1, Math.max(0, this.groupFade + ((this.enabled && d < SHOW_KM ? 1 : -1) * dt) / 450));
    this.group.visible = this.groupFade > 0;
    for (const m of this.meshes.values()) {
      if (m === "loading") continue;
      const own = Math.min(1, (now - m.userData.t0) / 500);
      (m.material as THREE.MeshStandardMaterial).userData.fade.value = Math.min(own, this.groupFade);
    }
    if (now - this.lastCheck < 400) return;
    this.lastCheck = now;
    const tg = this.map.controls.target;
    for (const c of this.cities) {
      const cx = (c.e - 2600000) / 1000, cz = -(c.n - 1200000) / 1000;
      const near = Math.hypot(tg.x - cx, tg.z - cz) - (c.outer_km ?? c.radius_km);
      const want = d < SHOW_KM && near < LOAD_KM;
      const have = this.meshes.get(c.bfs);
      if (want && !have) this.load(c);
      // drop far-away cities (phones keep at most what is near the view)
      if (have && have !== "loading" && near > LOAD_KM * 3) {
        this.group.remove(have);
        have.geometry.dispose();
        (have.material as THREE.Material).dispose();
        have.customDepthMaterial?.dispose();
        this.meshes.delete(c.bfs);
        this.stats.cities--; this.stats.buildings -= have.userData.n; this.stats.triangles -= have.userData.tris;
      }
    }
  }

  private async load(c: BCity) {
    this.meshes.set(c.bfs, "loading");
    try {
      const raw = await fetchBin(`buildings/${c.bfs}.bin`);
      this.stats.bytes += raw.byteLength;
      const mesh = this.build(c, raw);
      this.meshes.set(c.bfs, mesh);
      this.group.add(mesh);
    } catch (e) {
      console.warn("buildings", c.name, e);
    }
  }

  private build(c: BCity, raw: Uint8Array): THREE.Mesh {
    const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const [nb, nr, np] = new Uint32Array(buf, 0, 3);
    let o = 12;
    const ringsPer = new Uint16Array(buf, o, nb); o += nb * 2;
    const ptsPer = new Uint16Array(buf, o, nr); o += nr * 2;
    const xy = new Int16Array(buf, o, np * 2); o += np * 4;
    const base = new Uint16Array(buf, o, nb); o += nb * 2;
    const height = new Uint16Array(buf, o, nb); o += nb * 2;
    // eave and ridge (newer files); older files: flat roofs at the mean height
    const hasRoof = buf.byteLength >= o + nb * 4;
    const eave = hasRoof ? new Uint16Array(buf, o, nb) : height;
    const ridge = hasRoof ? new Uint16Array(buf, o + nb * 2, nb) : height;
    const cx = (c.e - 2600000) / 1000, cz = -(c.n - 1200000) / 1000;
    const pos: number[] = [], nrm: number[] = [], hgt: number[] = [], col: number[] = [], idx: number[] = [];
    const wall = new THREE.Color(), roof = new THREE.Color();
    const WALLS = ["#e9dfcc", "#efe8dc", "#e3cfa9", "#ddd2c2", "#e7d6c4", "#e8dcd0"].map((h) => new THREE.Color(h));
    const TALL = ["#c9cdd0", "#bec4c8", "#d4d1c9"].map((h) => new THREE.Color(h));
    const TILES = ["#a35a3a", "#9a5136", "#b06a46", "#8c4a33", "#62666b", "#585c61"].map((h) => new THREE.Color(h));
    const FLAT = ["#8d8c86", "#7f817f", "#9a978e"].map((h) => new THREE.Color(h));
    let ring = 0, pt = 0, tris = 0, pitched = 0, skipped = 0, thinnedInside = 0;
    const below = -0.015; // walls reach 15 m below the base, hiding small mismatches with the 50 m relief
    for (let b = 0; b < nb; b++) {
      const rings: THREE.Vector2[][] = [];
      for (let k = 0; k < ringsPer[b]; k++) {
        const r: THREE.Vector2[] = [];
        for (let p = 0; p < ptsPer[ring]; p++, pt++) r.push(new THREE.Vector2(cx + xy[2 * pt] / 2000, cz - xy[2 * pt + 1] / 2000));
        rings.push(r);
        ring++;
      }
      if (!rings.length) continue;
      // polish 7: no hard disc where the city circle ends: every building inside the circle is drawn; in the ring the
      // file adds beyond it (out to outer_km) they thin out (a stable per-building choice, so the same buildings stay),
      // blending into the settlement ground around
      const r0 = rings[0][0], dist = Math.hypot(r0.x - cx, r0.y - cz), outer = c.outer_km ?? c.radius_km;
      const keep = outer > c.radius_km ? Math.min(1, Math.max(0, (outer - dist) / (outer - c.radius_km))) : 1;
      if (((b * 2246822519 + 3266489917) >>> 0) / 4294967296 > keep) { skipped++; if (dist <= c.radius_km) thinnedInside++; continue; }
      const y0 = (base[b] * 0.25) / 1000, hMean = height[b] / 10000; // km
      if (hMean < 0.002) continue;
      let hEave = Math.max(0.002, Math.min(hMean, eave[b] / 10000)), hRidge = Math.max(hMean, ridge[b] / 10000);
      const v = ((b * 2654435761) >>> 0) / 4294967296, v2 = ((b * 40503 + 977) % 1009) / 1009;
      const tall = hRidge > 0.02;
      wall.copy((tall ? TALL : WALLS)[Math.floor(v * (tall ? TALL.length : WALLS.length))]);
      // pitched roof: hip-style fan from the outline to the apex, only if every roof face is valid from the centroid,
      // no face is steeper than 60 deg (an edge line passing close to the centroid would give a blade or a thorn), and
      // the roof keeps the building's volume (a low block with a spire would not)
      const outline = rings[0];
      let apex: THREE.Vector2 | null = null;
      const rise = hRidge - hEave;
      if (rise > 0.0012 && rings.length === 1 && outline.length <= 64 && hEave + rise / 3 > 0.7 * hMean) {
        let ax = 0, az = 0, a2 = 0;
        for (let k = 0; k < outline.length; k++) {
          const p = outline[k], q = outline[(k + 1) % outline.length], cr = p.x * q.y - q.x * p.y;
          a2 += cr; ax += (p.x + q.x) * cr; az += (p.y + q.y) * cr;
        }
        if (Math.abs(a2) > 1e-12) {
          const cpt = new THREE.Vector2(ax / (3 * a2), az / (3 * a2));
          const sgn = Math.sign(a2);
          let star = true;
          const minD = rise / Math.tan((60 * Math.PI) / 180);
          for (let k = 0; k < outline.length && star; k++) {
            const p = outline[k], q = outline[(k + 1) % outline.length];
            const cr = (q.x - p.x) * (cpt.y - p.y) - (q.y - p.y) * (cpt.x - p.x);
            // signed distance of the apex from the edge line: on the inner side and far enough for a 60 deg face
            if (Math.sign(cr) !== sgn || Math.abs(cr) / (Math.hypot(q.x - p.x, q.y - p.y) || 1) < minD) star = false;
          }
          if (star) apex = cpt;
        }
      }
      const isPitched = hRidge - hEave > 0.0012;
      if (!apex) hEave = hMean; // drawn flat: walls to the mean roof height, as before
      else pitched++;
      // a pitched roof (by the data) whose footprint is too complex for the simple roof shape stays flat but keeps the
      // roof colour of a pitched roof
      roof.copy(isPitched ? TILES[Math.floor(v2 * TILES.length)] : FLAT[Math.floor(v2 * FLAT.length)]);
      // walls: darker at the foot (simple ambient occlusion)
      for (const r of rings) {
        for (let k = 0; k < r.length; k++) {
          const a = r[k], bb = r[(k + 1) % r.length];
          const dx = bb.x - a.x, dz = bb.y - a.y;
          const len = Math.hypot(dx, dz) || 1;
          // outward normal: outline is counter-clockwise in LV95 (north up) = clockwise in x/z (z south)
          const nx = -dz / len, nz = dx / len;
          const i0 = pos.length / 3;
          pos.push(a.x, y0, a.y, bb.x, y0, bb.y, bb.x, y0, bb.y, a.x, y0, a.y);
          hgt.push(below, below, hEave, hEave);
          for (let q = 0; q < 4; q++) {
            const f = q < 2 ? 0.58 : 0.97;
            nrm.push(nx, 0, nz); col.push(wall.r * f, wall.g * f, wall.b * f);
          }
          idx.push(i0, i0 + 1, i0 + 2, i0, i0 + 2, i0 + 3);
          tris += 2;
        }
      }
      if (apex) {
        // hip-style roof faces (flat shaded), eave -> ridge; normals in real proportions (see uNrmY)
        for (let k = 0; k < outline.length; k++) {
          const a = outline[k], bb = outline[(k + 1) % outline.length];
          const A = new THREE.Vector3(a.x, hEave, a.y), Bv = new THREE.Vector3(bb.x, hEave, bb.y), C = new THREE.Vector3(apex.x, hRidge, apex.y);
          const n = new THREE.Vector3().crossVectors(Bv.clone().sub(A), C.clone().sub(A));
          let order = [A, Bv, C];
          if (n.y < 0) { n.negate(); order = [A, C, Bv]; }
          n.normalize();
          const i0 = pos.length / 3;
          const shade = 0.9 + 0.1 * Math.abs(n.x); // a little variation between roof faces
          for (const P of order) { pos.push(P.x, y0, P.z); hgt.push(P.y); nrm.push(n.x, n.y, n.z); col.push(roof.r * shade, roof.g * shade, roof.b * shade); }
          idx.push(i0, i0 + 1, i0 + 2);
          tris++;
        }
      } else {
        // flat roof
        const holes = rings.slice(1);
        const t = THREE.ShapeUtils.triangulateShape(outline, holes);
        const all = rings.flat();
        const i0 = pos.length / 3;
        for (const p of all) { pos.push(p.x, y0, p.y); hgt.push(hEave); nrm.push(0, 1, 0); col.push(roof.r, roof.g, roof.b); }
        for (const f of t) {
          const A = all[f[0]], Bv = all[f[1]], C = all[f[2]];
          const up = (Bv.y - A.y) * (C.x - A.x) - (Bv.x - A.x) * (C.y - A.y) > 0;
          if (up) idx.push(i0 + f[0], i0 + f[1], i0 + f[2]); else idx.push(i0 + f[0], i0 + f[2], i0 + f[1]);
          tris++;
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute("normal", new THREE.Float32BufferAttribute(nrm, 3));
    g.setAttribute("aH", new THREE.Float32BufferAttribute(hgt, 1));
    g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    g.setIndex(pos.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    if (g.boundingSphere) g.boundingSphere.radius += 0.5;
    const mat = this.makeMaterial();
    const m = new THREE.Mesh(g, mat);
    m.customDepthMaterial = mat.userData.depth;
    m.castShadow = !LOW_POWER;
    m.receiveShadow = !LOW_POWER;
    m.userData = { n: nb - skipped, tris, city: c.name, t0: performance.now(), pitched, edgeThinned: skipped, thinnedInside };
    this.stats.cities++; this.stats.buildings += nb - skipped; this.stats.triangles += tris;
    return m;
  }
}
