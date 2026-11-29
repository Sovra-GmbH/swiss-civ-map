// Terrain surface material: MeshStandardMaterial (lighting, shadows, fog) whose base colour is computed per
// fragment from (1) the 100 m land-cover raster and (2) the hex layer, draped over the relief. Hex edges,
// canton/national borders, the Röstigraben and the hover/pin outlines are drawn in the same shader, so they
// follow the terrain exactly at every zoom level.
import * as THREE from "three";
import type { Hexes } from "./data";
import type { LCGrid, TerrainIndex } from "./terrain";

/** Land-cover palette (index = code in landcover.bin, see pipeline/build_terrain.py). */
export const LANDCOVER: Record<number, [string, string]> = {
  1: ["#b4a7a0", "industry"], 2: ["#c4b6a6", "buildings"], 3: ["#b1aba3", "transport"], 4: ["#b6ab9b", "special urban"],
  5: ["#a3bd84", "recreation"], 6: ["#a8b25e", "orchard/vineyard"], 7: ["#d3cb8b", "arable"], 8: ["#9cc16d", "meadow"],
  9: ["#a8b97c", "alpine pasture"], 10: ["#3e6b37", "forest"], 11: ["#5b7d46", "brush forest"], 12: ["#628a4b", "woods"],
  13: ["#3d76b3", "lake"], 14: ["#4a82b8", "river"], 15: ["#9da783", "unproductive vegetation"], 16: ["#a6a199", "bare land"],
  17: ["#f1f5f9", "glacier"],
  20: ["#c0b3a3", "settlement"], 21: ["#b7a796", "city centre"], 22: ["#3e6b37", "forest"], 23: ["#a6a199", "rock"],
  24: ["#3d76b3", "lake"], 25: ["#f1f5f9", "glacier"], 26: ["#80997b", "marsh"], 27: ["#a8b25e", "orchard/vineyard"],
  30: ["#a9b08a", "open land"], 0: ["#8a8f88", "no data"],
};

export interface SurfaceUniforms {
  uHexCol: { value: THREE.DataTexture };
  /** step 4 compare: the second lens's hex colours, shown right of the divider */
  uHexColB: { value: THREE.DataTexture };
  /** x: divider position in drawing-buffer pixels, y: 1 = split on, z: hex colour strength right, w: water strength right */
  uSplit: { value: THREE.Vector4 };
  /** step 5: world rects (x0, z0, x1, z1 km) of the swissALTI3D 2 m tiles drawn; the coarse relief is hidden inside */
  uDetail: { value: THREE.Vector4[] };
  /** step 6: the fine (~500 m) hexes: colour (rgb) and 128 + terrain class (a; 0 = not loaded) */
  uFineCol: { value: THREE.DataTexture };
  uFineInfo: { value: THREE.Vector4 }; // q0, r0, width, height
  uFineGeo: { value: THREE.Vector4 }; // d (m), R (m), origin x (km world), origin z (km world)
  /** x: share of the fine grid (0..1, by zoom), y: tile bevel, z: fine grid lines, w: terrain patterns */
  uFineCtl: { value: THREE.Vector4 };
  uFinePin: { value: THREE.Vector2 };
  uFineHover: { value: THREE.Vector2 };
  uHexAttr: { value: THREE.DataTexture };
  uHexInfo: { value: THREE.Vector4 }; // q0, r0, width, height
  uHexGeo: { value: THREE.Vector4 }; // d (m), R (m), origin x (km world), origin z (km world)
  uLC: { value: THREE.DataTexture };
  uLCInfo: { value: THREE.Vector4 }; // x0 (km world), z0 (km world), cell (km), 0
  uBorder: { value: THREE.DataTexture };
  uBDInfo: { value: THREE.Vector4 };
  uPalette: { value: THREE.Color[] };
  uHover: { value: THREE.Vector2 };
  uPin: { value: THREE.Vector2 };
  uFlags: { value: THREE.Vector4 }; // borders, röstigraben, grid strength, fog of war
  uOverlay: { value: number };
  uWaterOverlay: { value: number };
  /** step 2: glacier inventory raster (one bit per year) and the bit shown; -1 = today's glaciers, -2 = no inventory */
  uGlacier: { value: THREE.DataTexture };
  uGlacierBit: { value: number };
  uSnow: { value: THREE.Texture };
  /** w: month 0-11 (-1 = off); the mask in uSnow is on the land-cover grid (uLCInfo) */
  uSnowInfo: { value: THREE.Vector4 };
  uLakeSD: { value: THREE.Texture };
  uBg: { value: THREE.Color };
  /** step 3 sky (shared with the sky dome): what the dome shows at the horizon and below it */
  uSkyHorizon: { value: THREE.Color };
  uSkyGround: { value: THREE.Color };
  uSkyZenith: { value: THREE.Color };
  uSkyGlow: { value: THREE.Color };
  uSkySunDir: { value: THREE.Vector3 };
}

function emptyR8(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(1), 1, 1, THREE.RedFormat, THREE.UnsignedByteType);
  t.needsUpdate = true;
  return t;
}

/** Install the glacier inventory raster (same grid as the land cover). */
/** Step 3 / polish 2: snow mask of one month on the land-cover grid (0 or 255 per 100 m cell, see build_snow.py). */
export function setSnowMask(u: SurfaceUniforms, mask: Uint8Array, w: number, h: number) {
  const prev = u.uSnow.value as THREE.DataTexture;
  if (prev.image.width === w && prev.image.height === h) {
    (prev.image.data as Uint8Array).set(mask); // the texture owns its buffer: the caller's array is only read
    prev.needsUpdate = true;
    return;
  }
  const t = new THREE.DataTexture(new Uint8Array(mask), w, h, THREE.RedFormat, THREE.UnsignedByteType);
  // mipmaps: from far away the 100 m mask averages into soft cover instead of speckle
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  prev.dispose();
  u.uSnow.value = t;
}

export function setGlacierRaster(u: SurfaceUniforms, bits: Uint8Array, w: number, h: number) {
  const t = new THREE.DataTexture(bits, w, h, THREE.RedFormat, THREE.UnsignedByteType);
  t.needsUpdate = true;
  u.uGlacier.value = t;
}

/** Sky colour for a view direction (shared by the sky dome and the fade of terrain abroad, so they match). */
export const SKY_GLSL = `
vec3 skyColour(vec3 d, vec3 hor, vec3 zen, vec3 gnd, vec3 glow, vec3 sunDir) {
  vec3 c = d.y >= 0.0 ? mix(hor, zen, pow(smoothstep(0.0, 0.55, d.y), 0.75)) : mix(hor, gnd, smoothstep(0.0, 0.4, -d.y));
  float s = max(dot(d, sunDir), 0.0);
  return c + glow * (pow(s, 900.0) * 2.0 + pow(s, 16.0) * 0.22) * smoothstep(-0.04, 0.02, d.y);
}`;

/** Polish 5: water reflects the sky a little from above, more at grazing angles (Fresnel). */
const WATER_REFLECT = `if (gWater > 0.001) {
    vec3 vd = normalize(vWorld - cameraPosition);
    float fres = pow(1.0 - clamp(-vd.y, 0.0, 1.0), 4.0);
    vec3 refl = skyColour(reflect(vd, vec3(0.0, 1.0, 0.0)), uSkyHorizon, uSkyZenith, uSkyGround, uSkyGlow, uSkySunDir);
    outgoingLight = mix(outgoingLight, refl, gWater * (0.1 + 0.5 * fres));
  }
`;

/** After the fog: terrain abroad fades (gFade) into the sky dome colour behind it, in output colour space. */
const FOG_FADE = `#include <fog_fragment>
  {
    vec3 vd = normalize(vWorld - cameraPosition);
    vec3 behind = skyColour(vd, uSkyHorizon, uSkyZenith, uSkyGround, uSkyGlow, uSkySunDir);
    gl_FragColor.rgb = mix(gl_FragColor.rgb, sRGBTransferOETF(vec4(behind, 1.0)).rgb, gFade);
  }`;

function lcTextures(grid: LCGrid, landcover: Uint8Array, lakeSD: Uint8Array | null) {
  const lcTex = new THREE.DataTexture(landcover, grid.w, grid.h, THREE.RedFormat, THREE.UnsignedByteType);
  lcTex.needsUpdate = true;
  // polish 5: signed distance to the lake shores (pipeline/build_lakelevels.py), filtered: a smooth water edge
  const ok = !!lakeSD && lakeSD.length === grid.w * grid.h;
  const sdTex = new THREE.DataTexture(ok ? lakeSD! : new Uint8Array(1), ok ? grid.w : 1, ok ? grid.h : 1, THREE.RedFormat, THREE.UnsignedByteType);
  sdTex.generateMipmaps = ok;
  sdTex.minFilter = ok ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter; sdTex.magFilter = THREE.LinearFilter;
  sdTex.needsUpdate = true;
  return { lcTex, sdTex, info: new THREE.Vector4((grid.e0 - 2600000) / 1000, -(grid.n1 - 1200000) / 1000, grid.cell / 1000, 0) };
}

/** First-load speed: swap the first view's 400 m land cover (and its lake-shore distance) for the 100 m one. */
export function setLandcover(u: SurfaceUniforms, grid: LCGrid, landcover: Uint8Array, lakeSD: Uint8Array | null) {
  const t = lcTextures(grid, landcover, lakeSD);
  (u.uLC.value as THREE.Texture).dispose();
  (u.uLakeSD.value as THREE.Texture).dispose();
  u.uLC.value = t.lcTex;
  u.uLakeSD.value = t.sdTex;
  u.uLCInfo.value.copy(t.info);
}

export function makeSurface(h: Hexes, ix: TerrainIndex, lcGrid: LCGrid, landcover: Uint8Array, border: Uint8Array, lakeSD: Uint8Array | null): { material: THREE.MeshStandardMaterial; uniforms: SurfaceUniforms; hexCol: Uint8Array; hexColB: Uint8Array; hexAttr: Uint8Array; hexTexel: (i: number) => number } {
  const c = h.cols;
  let q0 = Infinity, q1 = -Infinity, r0 = Infinity, r1 = -Infinity;
  for (let i = 0; i < h.count; i++) {
    q0 = Math.min(q0, c.q[i]); q1 = Math.max(q1, c.q[i]); r0 = Math.min(r0, c.r[i]); r1 = Math.max(r1, c.r[i]);
  }
  const W = q1 - q0 + 1, H = r1 - r0 + 1;
  const hexCol = new Uint8Array(W * H * 4);
  const hexAttr = new Uint8Array(W * H * 4);
  const hexTexel = (i: number) => (c.r[i] - r0) * W + (c.q[i] - q0);
  for (let i = 0; i < h.count; i++) {
    const k = hexTexel(i) * 4;
    hexCol[k + 3] = 255;
    hexAttr[k] = c.canton[i];
    hexAttr[k + 1] = c.lang[i];
    hexAttr[k + 3] = 255;
  }
  const colTex = new THREE.DataTexture(hexCol, W, H, THREE.RGBAFormat, THREE.UnsignedByteType);
  colTex.colorSpace = THREE.SRGBColorSpace;
  colTex.needsUpdate = true;
  const hexColB = new Uint8Array(hexCol.length);
  const colTexB = new THREE.DataTexture(hexColB, W, H, THREE.RGBAFormat, THREE.UnsignedByteType);
  colTexB.colorSpace = THREE.SRGBColorSpace;
  colTexB.needsUpdate = true;
  const attrTex = new THREE.DataTexture(hexAttr, W, H, THREE.RGBAFormat, THREE.UnsignedByteType);
  attrTex.needsUpdate = true;
  const { lcTex, sdTex, info: lcInfo } = lcTextures(lcGrid, landcover, lakeSD);
  const bd = ix.border;
  const bdTex = new THREE.DataTexture(border, bd.w, bd.h, THREE.RedFormat, THREE.UnsignedByteType);
  bdTex.magFilter = THREE.LinearFilter;
  bdTex.minFilter = THREE.LinearFilter;
  bdTex.needsUpdate = true;
  const palette: THREE.Color[] = [];
  for (let k = 0; k < 32; k++) palette.push(new THREE.Color(LANDCOVER[k]?.[0] ?? LANDCOVER[0][0]));

  const d = h.hexSize, R = d / Math.sqrt(3);
  const uniforms: SurfaceUniforms = {
    uHexCol: { value: colTex },
    uHexColB: { value: colTexB },
    uSplit: { value: new THREE.Vector4(0, 0, 0, 0) },
    uDetail: { value: Array.from({ length: 9 }, () => new THREE.Vector4(1e6, 1e6, -1e6, -1e6)) },
    uFineCol: { value: new THREE.DataTexture(new Uint8Array(4), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType) },
    uFineInfo: { value: new THREE.Vector4(0, 0, 1, 1) },
    uFineGeo: { value: new THREE.Vector4(500, 500 / Math.sqrt(3), 0, 0) },
    uFineCtl: { value: new THREE.Vector4(0, 0, 0, 0) },
    uFinePin: { value: new THREE.Vector2(99999, 99999) },
    uFineHover: { value: new THREE.Vector2(99999, 99999) },
    uHexAttr: { value: attrTex },
    uHexInfo: { value: new THREE.Vector4(q0, r0, W, H) },
    uHexGeo: { value: new THREE.Vector4(d, R, (h.origin[0] - 2600000) / 1000, -(h.origin[1] - 1200000) / 1000) },
    uLC: { value: lcTex },
    uLCInfo: { value: lcInfo },
    uBorder: { value: bdTex },
    uBDInfo: { value: new THREE.Vector4((bd.e0 - 2600000) / 1000, -(bd.n1 - 1200000) / 1000, bd.cell / 1000, bd.unit_km) },
    uPalette: { value: palette },
    uHover: { value: new THREE.Vector2(99999, 99999) },
    uPin: { value: new THREE.Vector2(99999, 99999) },
    uFlags: { value: new THREE.Vector4(1, 0, 0.22, 0) },
    uOverlay: { value: 0.3 },
    uWaterOverlay: { value: 0 },
    uGlacier: { value: emptyR8() },
    uGlacierBit: { value: -1 },
    uSnow: { value: emptyR8() },
    uSnowInfo: { value: new THREE.Vector4(0, 0, 1, -1) },
    uLakeSD: { value: sdTex },

    uBg: { value: new THREE.Color("#0f1a24") },
    uSkyHorizon: { value: new THREE.Color("#0f1a24") },
    uSkyGround: { value: new THREE.Color("#0f1a24") },
    uSkyZenith: { value: new THREE.Color("#3e6b97") },
    uSkyGlow: { value: new THREE.Color(0, 0, 0) },
    uSkySunDir: { value: new THREE.Vector3(0, 1, 0) },
  };

  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, metalness: 0 });
  material.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    // aDry (polish 8 review): relief samples of a lake cell that stay above the water (steep shore land) carry 1; the
    // water fades out toward them, so no water is painted on a slope
    // aDetail (step 5): 1 on the swissALTI3D 2 m tiles; the coarse relief under them is discarded
    sh.vertexShader = "varying vec3 vW;\nvarying vec3 vWorld;\nattribute float aDry;\nvarying float vDry;\nattribute float aDetail;\nvarying float vDetail;\n" + sh.vertexShader.replace(
      "#include <begin_vertex>",
      "#include <begin_vertex>\n  vWorld = (modelMatrix * vec4(transformed, 1.0)).xyz; vW = vWorld; vW.y = transformed.y; vDry = aDry; vDetail = aDetail;",
    );
    sh.fragmentShader = "varying float vDry;\nvarying float vDetail;\n" + FRAG_HEAD + sh.fragmentShader
      .replace("#include <color_fragment>", "#include <color_fragment>\n  vec4 lineC = vec4(0.0);\n  diffuseColor.rgb = surfaceColor(lineC);")
      .replace("#include <metalnessmap_fragment>", "#include <metalnessmap_fragment>\n  roughnessFactor = mix(roughnessFactor, 0.32, gWater);\n  metalnessFactor = mix(metalnessFactor, 0.05, gWater);")
      .replace("#include <normal_fragment_maps>", "#include <normal_fragment_maps>\n  if (gWater > 0.5) normal = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);")
      .replace("#include <opaque_fragment>", WATER_REFLECT + "outgoingLight = mix(outgoingLight, lineC.rgb, lineC.a);\n#include <opaque_fragment>")
      .replace("#include <fog_fragment>", FOG_FADE);
  };
  material.customProgramCacheKey = () => "swiss-surface-8";
  return { material, uniforms, hexCol, hexColB, hexAttr, hexTexel };
}

/** Lake surfaces: same shader (hex layer, borders, outlines) on a water base colour, a bit glossier. */
export function makeWaterMaterial(uniforms: SurfaceUniforms): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.32, metalness: 0.05, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -6 });
  m.defines = { WATER: "" };
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = "varying vec3 vW;\nvarying vec3 vWorld;\n" + sh.vertexShader.replace(
      "#include <begin_vertex>",
      "#include <begin_vertex>\n  vWorld = (modelMatrix * vec4(transformed, 1.0)).xyz; vW = vWorld; vW.y = transformed.y;",
    );
    sh.fragmentShader = FRAG_HEAD + sh.fragmentShader
      .replace("#include <color_fragment>", "#include <color_fragment>\n  vec4 lineC = vec4(0.0);\n  diffuseColor.rgb = surfaceColor(lineC);")
      .replace("#include <normal_fragment_maps>", "#include <normal_fragment_maps>\n  if (gWater > 0.5) normal = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);")
      .replace("#include <opaque_fragment>", WATER_REFLECT + "outgoingLight = mix(outgoingLight, lineC.rgb, lineC.a);\n#include <opaque_fragment>")
      .replace("#include <fog_fragment>", FOG_FADE);
  };
  m.customProgramCacheKey = () => "swiss-water-4";
  return m;
}

const FRAG_HEAD = /* glsl */ `
varying vec3 vW;
uniform sampler2D uHexCol;
uniform sampler2D uHexColB;
uniform vec4 uSplit;
uniform vec4 uDetail[9];
uniform sampler2D uFineCol;
uniform vec4 uFineInfo;
uniform vec4 uFineGeo;
uniform vec4 uFineCtl;
uniform vec2 uFinePin;
uniform vec2 uFineHover;
// step 6, the board look: a soft bevel toward the tile's rim, and on the terrain lens a faint pattern per terrain class
// (0 lake 1 glacier 2 mountain 3 hills 4 forest 5 grassland 6 plains 7 vineyard 8 urban 9 marsh); o = metres from the
// tile centre, emin = metres to the nearest edge
vec3 tileLook(vec3 c, float cls, vec2 o, float emin, float d, float px, float land) {
  float rim = 1.0 - smoothstep(0.0, d * 0.14, emin);
  c *= mix(1.0, 0.8, rim * uFineCtl.y * land);
  c = mix(c, min(c * 1.07 + 0.012, vec3(1.0)), smoothstep(d * 0.2, d * 0.5, emin) * 0.4 * uFineCtl.y * land);
  float vis = uFineCtl.w * land * (1.0 - smoothstep(9.0, 22.0, px)); // only where the pattern is big enough to read
  if (vis < 0.01) return c;
  float m = 0.0;
  if (cls == 4.0) { vec2 g = fract(o / 46.0) - 0.5; m = 1.0 - smoothstep(0.16, 0.24, length(g)); }
  else if (cls == 2.0) { m = smoothstep(0.40, 0.48, abs(fract((o.x + abs(fract(o.y / 52.0) - 0.5) * 52.0) / 52.0) - 0.5)); }
  else if (cls == 3.0) { m = smoothstep(0.42, 0.49, abs(fract(length(o) / 60.0) - 0.5)); }
  else if (cls == 6.0) { m = smoothstep(0.36, 0.48, abs(fract(o.y / 32.0) - 0.5)); }
  else if (cls == 7.0) { m = smoothstep(0.30, 0.46, abs(fract(o.x / 20.0) - 0.5)); }
  else if (cls == 5.0) { vec2 g = fract(o / 70.0) - 0.5; m = 1.0 - smoothstep(0.05, 0.1, length(g)); }
  else if (cls == 8.0) { m = max(smoothstep(0.40, 0.48, abs(fract(o.x / 40.0) - 0.5)), smoothstep(0.40, 0.48, abs(fract(o.y / 40.0) - 0.5))); }
  else if (cls == 9.0) { m = smoothstep(0.38, 0.48, abs(fract(o.y / 26.0) - 0.5)) * step(0.4, fract(o.x / 60.0)); }
  else if (cls == 1.0) { m = 0.6 * smoothstep(0.44, 0.49, abs(fract((o.x - o.y * 0.6) / 70.0) - 0.5)); }
  else if (cls == 0.0) { m = 0.7 * smoothstep(0.40, 0.48, abs(fract((o.y + 8.0 * sin(o.x / 30.0)) / 34.0) - 0.5)); }
  return mix(c, c * 0.72, m * 0.55 * vis);
}
// step 4 compare: right of the divider the second lens is shown
bool rightSide() { return uSplit.y > 0.5 && gl_FragCoord.x > uSplit.x; }
uniform sampler2D uHexAttr;
uniform vec4 uHexInfo;
uniform vec4 uHexGeo;
uniform sampler2D uLC;
uniform vec4 uLCInfo;
uniform sampler2D uBorder;
uniform vec4 uBDInfo;
uniform vec3 uPalette[32];
uniform vec2 uHover;
uniform vec2 uPin;
uniform vec4 uFlags;
uniform float uOverlay;
uniform float uWaterOverlay;
uniform sampler2D uGlacier;
uniform float uGlacierBit;
uniform sampler2D uSnow;
uniform vec4 uSnowInfo;
uniform sampler2D uLakeSD;
uniform vec3 uBg;
uniform vec3 uSkyHorizon;
uniform vec3 uSkyGround;
uniform vec3 uSkyZenith;
uniform vec3 uSkyGlow;
uniform vec3 uSkySunDir;
varying vec3 vWorld;

${SKY_GLSL}
float gFade = 0.0;
const vec2 DIRS[6] = vec2[6](vec2(1.,0.), vec2(0.,1.), vec2(-1.,1.), vec2(-1.,0.), vec2(0.,-1.), vec2(1.,-1.));

bool hexAt(vec2 qr, out vec4 col, out vec4 attr) {
  ivec2 t = ivec2(qr - uHexInfo.xy);
  if (t.x < 0 || t.y < 0 || t.x >= int(uHexInfo.z) || t.y >= int(uHexInfo.w)) { col = vec4(0.); attr = vec4(0.); return false; }
  col = rightSide() ? texelFetch(uHexColB, t, 0) : texelFetch(uHexCol, t, 0);
  attr = texelFetch(uHexAttr, t, 0);
  return col.a > 0.5;
}

// time slider: is cell p ice in the glacier inventory shown (or a cell of some inventory in a year without one)?
bool glacierThen(ivec2 p) {
  if (uGlacierBit == -1.0) return false;
  ivec2 sz = textureSize(uGlacier, 0);
  if (sz.x < 2) return false;
  int b = int(texelFetch(uGlacier, clamp(p, ivec2(0), sz - 1), 0).r * 255.0 + 0.5);
  if (uGlacierBit < -1.5) return b != 0;
  return ((b >> int(uGlacierBit)) & 1) == 1;
}

vec3 lcColor(ivec2 p) {
  ivec2 sz = textureSize(uLC, 0);
  p = clamp(p, ivec2(0), sz - 1);
  int k = int(texelFetch(uLC, p, 0).r * 255.0 + 0.5);
  // time slider: glaciers of an inventory year (Swiss Glacier Inventory, inside Switzerland = classes 1-17 only)
  if (uGlacierBit > -1.5 && uGlacierBit < 7.5 && uGlacierBit != -1.0 && k <= 17) {
    int b = int(texelFetch(uGlacier, p, 0).r * 255.0 + 0.5);
    if (((b >> int(uGlacierBit)) & 1) == 1) k = 17;
    else if (k == 17) k = 16;
  } else if (uGlacierBit < -1.5 && k <= 17) {
    // a year without an inventory: every cell that was glacier in any inventory is shown as "no data"
    int b = int(texelFetch(uGlacier, p, 0).r * 255.0 + 0.5);
    if (b != 0 || k == 17) k = 0;
  }
  return uPalette[k];
}

// natural ground colour: bilinear blend of the four nearest 100 m land-cover cells
vec3 naturalColor(vec2 xz) {
  vec2 p = (xz - uLCInfo.xy) / uLCInfo.z - 0.5;
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p);
  vec3 a = mix(lcColor(i), lcColor(i + ivec2(1, 0)), f.x);
  vec3 b = mix(lcColor(i + ivec2(0, 1)), lcColor(i + ivec2(1, 1)), f.x);
  return mix(a, b, f.y);
}

// ---- polish 5: lakes. The water outline is the land cover's lake cells (100 m, Arealstatistik / swissTLMRegio), drawn
// as a smooth contour; the generalized lake polygons only add the flat surface. Land next to the shore ignores the lake
// cells when blending (no pale band where blue and beige mix).
float gWater = 0.0; // water share of this fragment
// land-cover lake cell (classes 13 / 24), unless the time slider shows a glacier inventory that has ice there
bool lakeCell(ivec2 p) {
  ivec2 sz = textureSize(uLC, 0);
  if (p.x < 0 || p.y < 0 || p.x >= sz.x || p.y >= sz.y) return false;
  int k = int(texelFetch(uLC, p, 0).r * 255.0 + 0.5);
  if (k != 13 && k != 24) return false;
  return !glacierThen(p);
}
bool inLC(vec2 xz) { vec2 p = (xz - uLCInfo.xy) / uLCInfo.z; vec2 sz = vec2(textureSize(uLC, 0)); return p.x > 1.0 && p.y > 1.0 && p.x < sz.x - 1.0 && p.y < sz.y - 1.0; }
float lakeShare(vec2 xz) {
  vec2 p = (xz - uLCInfo.xy) / uLCInfo.z - 0.5;
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p);
  float a = mix(float(lakeCell(i)), float(lakeCell(i + ivec2(1, 0))), f.x);
  float b = mix(float(lakeCell(i + ivec2(0, 1))), float(lakeCell(i + ivec2(1, 1))), f.x);
  return mix(a, b, f.y);
}
// signed distance to the shore in 100 m cells (positive in the lake), bilinear: its zero line is a smooth shore
float shoreDist(vec2 xz) {
  vec2 uv = (xz - uLCInfo.xy) / uLCInfo.z / vec2(textureSize(uLC, 0));
  if (textureSize(uLakeSD, 0).x < 2) return lakeShare(xz) * 2.0 - 1.0; // no distance file: fall back to the cells
  return (texture(uLakeSD, uv).r * 255.0 - 128.0) / 16.0;
}
// water share at xz: an anti-aliased step at the shore line, never on glacier of the inventory year shown
float waterAt(vec2 xz, out float sd) {
  sd = shoreDist(xz);
  vec2 p = (xz - uLCInfo.xy) / uLCInfo.z;
  if (glacierThen(ivec2(floor(p)))) return 0.0;
  float w = max(0.18, 0.75 * fwidth(sd));
  return smoothstep(-w, w, sd);
}
// bilinear land colour without the lake cells (their weight goes to the land neighbours)
vec3 landColor(vec2 xz, vec3 fallback) {
  vec2 p = (xz - uLCInfo.xy) / uLCInfo.z - 0.5;
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p);
  vec4 w = vec4((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
  ivec2 o[4] = ivec2[4](ivec2(0, 0), ivec2(1, 0), ivec2(0, 1), ivec2(1, 1));
  vec3 c = vec3(0.0); float ws = 0.0;
  for (int k = 0; k < 4; k++) { if (!lakeCell(i + o[k])) { c += w[k] * lcColor(i + o[k]); ws += w[k]; } }
  return ws > 1e-4 ? c / ws : fallback;
}
// display only: slightly lighter water near the shore, deeper colour further out (distance to the shore, not bathymetry)
vec3 waterColor(float sd) {
  return mix(vec3(0.06, 0.22, 0.40), vec3(0.035, 0.145, 0.34), smoothstep(0.5, 5.0, sd));
}

float lineMask(float e, float w, float px) { return 1.0 - smoothstep(w - px, w + px, e); }

vec3 surfaceColor(inout vec4 lineC) {
  vec2 xz = vW.xz;
#ifdef WATER
  // the lake polygon draws only where the relief is already fully water (its generalized edge is never seen)
  float sdw;
  if (inLC(xz) && waterAt(xz, sdw) < 0.999) discard;
  vec3 col = waterColor(inLC(xz) ? sdw : 6.0);
  gWater = 1.0;
  // zoomed in, the lake surfaces drop the 2 km hex colours (the fine grid covers the land; water keeps its own colour)
  float overlayK = (rightSide() ? uSplit.w : uWaterOverlay) * (1.0 - uFineCtl.x);
#else
  if (vDetail < 0.5) for (int k = 0; k < 9; k++) { vec4 r = uDetail[k]; if (xz.x > r.x && xz.x < r.z && xz.y > r.y && xz.y < r.w) discard; }
  float sd;
  gWater = waterAt(xz, sd) * (1.0 - smoothstep(0.0, 0.3, vDry));
  // near any lake cell the land colour leaves the lake cells out (no blue-beige blend band, no seam)
  float ws = lakeShare(xz);
  vec3 col = ws < 0.001 && gWater < 0.001 ? naturalColor(xz) : mix(landColor(xz, vec3(0.08, 0.2, 0.36)), waterColor(sd), gWater);
  float overlayK = mix(1.0, rightSide() ? uSplit.w : uWaterOverlay, gWater); // water on the relief takes the hex colour like the lake surfaces do
  {
  vec2 bp0 = (xz - uBDInfo.xy) / uBDInfo.z / vec2(textureSize(uBorder, 0));
  float out0 = texture(uBorder, bp0).r * 255.0 * uBDInfo.w;
  if (any(lessThan(bp0, vec2(0.002))) || any(greaterThan(bp0, vec2(0.998)))) out0 = 99.0;
  // step 3: snow of the month, decided on the 50 m relief at build time (above the SLF-based snowline, not on rock
  // faces; see build_snow.py), one bit per 100 m land-cover cell, bilinear here: the same at every zoom of the relief
  if (uSnowInfo.w > -0.5) {
    // bilinear 0/1 mask, sharpened: the edge follows a smooth contour through the cells instead of 100 m steps
    float cover = smoothstep(0.15, 0.85, texture(uSnow, (xz - uLCInfo.xy) / uLCInfo.z / vec2(textureSize(uSnow, 0))).r);
    cover *= 1.0 - smoothstep(0.0, 0.6, out0); // Switzerland only: the climatology has no values abroad
    cover *= 1.0 - gWater; // no snow on lakes
    // slope of the surface as drawn (true heights: vW.y is unexaggerated): less snow from 40 deg, none from 60 deg; the
    // 100 m snow cells were filtered by slope on the 50 m relief, the 2 m tiles show faces much steeper than that
    vec3 sn = normalize(cross(dFdx(vW), dFdy(vW)));
    cover *= smoothstep(0.5, 0.766, abs(sn.y));
    col = mix(col, vec3(0.93, 0.95, 0.98), 0.95 * cover);
  }
  }
#endif
  // distance outside Switzerland (km), 500 m raster
  vec2 bp = (xz - uBDInfo.xy) / uBDInfo.z / vec2(textureSize(uBorder, 0));
  float outside = texture(uBorder, bp).r * 255.0 * uBDInfo.w;
  if (any(lessThan(bp, vec2(0.002))) || any(greaterThan(bp, vec2(0.998)))) outside = 99.0; // beyond the rasters

  // hex of this fragment (pointy-top axial, metres relative to the grid origin; y = north)
  float d = uHexGeo.x, R = uHexGeo.y;
  vec2 p = vec2((xz.x - uHexGeo.z) * 1000.0, -(xz.y - uHexGeo.w) * 1000.0);
  float rf = p.y / (1.5 * R);
  float qf = p.x / d - rf * 0.5;
  float sf = -qf - rf;
  float q = floor(qf + 0.5), r = floor(rf + 0.5), s = floor(sf + 0.5);
  float dq = abs(q - qf), dr = abs(r - rf), ds = abs(s - sf);
  if (dq > dr && dq > ds) q = -r - s; else if (dr > ds) r = -q - s;
  vec2 qr = vec2(q, r);
  vec2 off = p - vec2(d * (q + r * 0.5), 1.5 * R * r);
  vec4 hc, ha;
  bool inHex = hexAt(qr, hc, ha);
  vec3 col0 = col; // before the hex colour (the fine grid draws over it)
  float fineK = 0.0;
#ifdef WATER
  fineK = uFineCtl.x; // the 2 km grid lines fade on the lakes too
#endif

  if (inHex) {
    col = mix(col, hc.rgb, (rightSide() ? uSplit.z : uOverlay) * overlayK);
    if (uFlags.w > 0.5 && ha.b < 0.5) col = mix(col, vec3(0.012, 0.016, 0.022), 0.82);
  } else {
    // outside the hex grid (abroad): muted and fading into the background
    float g = dot(col, vec3(0.3, 0.55, 0.15));
    col = mix(col, vec3(g), 0.55) * 0.8;
    gFade = smoothstep(2.0, 18.0, outside);
  }

  // step 6: zoomed in, the fine (~500 m) hexes replace the 2 km ones where their tiles are loaded (the colour on land,
  // the pin and hover outlines also on the lakes)
  if (uFineCtl.x > 0.001 && inHex && !rightSide()) {
    float fd = uFineGeo.x, fR = uFineGeo.y;
    vec2 fp = vec2((xz.x - uFineGeo.z) * 1000.0, -(xz.y - uFineGeo.w) * 1000.0);
    float frf = fp.y / (1.5 * fR), fqf = fp.x / fd - frf * 0.5, fsf = -fqf - frf;
    float fq = floor(fqf + 0.5), fr = floor(frf + 0.5), fs = floor(fsf + 0.5);
    float fdq = abs(fq - fqf), fdr = abs(fr - frf), fds = abs(fs - fsf);
    if (fdq > fdr && fdq > fds) fq = -fr - fs; else if (fdr > fds) fr = -fq - fs;
    ivec2 ft = ivec2(vec2(fq, fr) - uFineInfo.xy);
    if (ft.x >= 0 && ft.y >= 0 && ft.x < int(uFineInfo.z) && ft.y < int(uFineInfo.w)) {
      vec4 fc = texelFetch(uFineCol, ft, 0);
      if (fc.a > 0.49) {
        vec2 foff = fp - vec2(fd * (fq + fr * 0.5), 1.5 * fR * fr);
        float femin = 1e9;
        for (int k = 0; k < 6; k++) { float a = float(k) * 1.0471976; femin = min(femin, fd * 0.5 - dot(foff, vec2(cos(a), sin(a)))); }
        float fpx = max(fwidth(fp.x), fwidth(fp.y));
#ifndef WATER
        // water on the relief keeps the plain water look, like the lake surfaces (no tile colour or pattern on it)
        float land = 1.0 - gWater;
        vec3 fcol = mix(col0, fc.rgb, uOverlay * land);
        if (uFlags.w > 0.5 && ha.b < 0.5) fcol = mix(fcol, vec3(0.012, 0.016, 0.022), 0.82); // fog of war, as on 2 km
        fcol = tileLook(fcol, floor(fc.a * 255.0 + 0.5) - 128.0, foff, femin, fd, fpx, land);
        fcol = mix(fcol, vec3(0.03), uFineCtl.z * land * lineMask(femin, fpx * 0.55, fpx));
        col = mix(col, fcol, uFineCtl.x);
        fineK = uFineCtl.x;
#endif
        if (vec2(fq, fr) == uFinePin) lineC = mix(lineC, vec4(1.0, 0.78, 0.12, 1.0), uFineCtl.x * lineMask(femin, max(3.0, fpx * 1.6), fpx));
        else if (vec2(fq, fr) == uFineHover) lineC = mix(lineC, vec4(1.0), uFineCtl.x * lineMask(femin, max(2.0, fpx * 1.2), fpx));
      }
    }
  }
  // edges: the two nearest edges of this hex
  float ang = atan(off.y, off.x);
  float sec = ang / 1.0471976;
  int k1 = int(mod(floor(sec + 0.5), 6.0));
  int k2 = int(mod(float(k1) + (sec - floor(sec + 0.5) > 0.0 ? 1.0 : -1.0), 6.0));
  float px = max(fwidth(p.x), fwidth(p.y)); // metres per pixel
  for (int n = 0; n < 2; n++) {
    int k = n == 0 ? k1 : k2;
    float a = float(k) * 1.0471976;
    float e = d * 0.5 - dot(off, vec2(cos(a), sin(a))); // distance to that edge (m)
    vec4 nc, na;
    bool nIn = hexAt(qr + DIRS[k], nc, na);
    if (!inHex && !nIn) continue;
    // hex grid (subtle)
    if (inHex && nIn) lineC = max(lineC, vec4(vec3(0.02), uFlags.z * (1.0 - fineK) * lineMask(e, px * 0.5, px)));
    if (uFlags.x > 0.5) {
      if (inHex != nIn) lineC = mix(lineC, vec4(0.72, 0.03, 0.04, 1.0), lineMask(e, max(8.0, px * 1.3), px));
      else if (abs(ha.r - na.r) > 0.001) lineC = mix(lineC, vec4(0.93, 0.9, 0.84, 1.0), 0.95 * lineMask(e, max(5.0, px * 0.95), px));
    }
    if (uFlags.y > 0.5 && inHex && nIn) {
      float la = floor(ha.g * 255.0 + 0.5), lb = floor(na.g * 255.0 + 0.5);
      if (la > 0.5 && lb > 0.5 && la != lb) {
        float pair = min(la, lb) * 10.0 + max(la, lb);
        vec3 rc = pair == 12.0 ? vec3(1.0, 0.05, 0.7) : pair == 13.0 ? vec3(0.02, 0.9, 0.9) : vec3(1.0);
        lineC = mix(lineC, vec4(rc, 1.0), lineMask(e, max(10.0, px * 2.0), px));
      }
    }
  }
  // hover / pin outline (inner side of all six edges)
  if (inHex && (qr == uHover || qr == uPin)) {
    float emin = 1e9;
    for (int k = 0; k < 6; k++) { float a = float(k) * 1.0471976; emin = min(emin, d * 0.5 - dot(off, vec2(cos(a), sin(a)))); }
    vec3 oc = qr == uPin ? vec3(1.0, 0.78, 0.12) : vec3(1.0);
    lineC = mix(lineC, vec4(oc, 1.0), lineMask(emin, max(6.0, px * 2.0), px));
    if (qr == uHover && qr != uPin) col = mix(col, vec3(1.0), 0.12);
  }
  return col;
}
`;
