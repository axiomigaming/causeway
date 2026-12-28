import * as THREE from 'three';
import { causticUniforms } from './caustics';

/**
 * World round 21: land. The causeway leaves the lagoon and runs through jungle on solid ground: forest
 * floor, dense forest walls, hillside cuttings, an overgrown plaza, a ravine with a dry riverbed. The
 * ground is one mesh per section, built from a height field that is a pure function of the section's
 * local position (so the builder can seat what it places on it), shelving into the water at the ends
 * of a run of land (a shore, never a cut edge).
 */
export type GroundKind = 'land' | 'ravine';

const WL = -2.2;

function hash(x: number, z: number): number {
  const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

/** Smooth value noise, 0..1. */
export function vnoise(x: number, z: number): number {
  const ix = Math.floor(x), iz = Math.floor(z);
  const fx = x - ix, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
  const a = hash(ix, iz), b = hash(ix + 1, iz), c = hash(ix, iz + 1), d = hash(ix + 1, iz + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * Ground height (path-relative metres) at section-local (x, z), z running 0 .. −len. The noise fades
 * out over the last 5 m at each end, so every section of a run meets its neighbours on the same profile.
 */
export function groundY(kind: GroundKind, x: number, z: number, len: number, lower = 0): number {
  const y = groundY0(kind, x, z, len);
  if (!lower || kind !== 'land' || Math.sign(x) !== Math.sign(lower)) return y;
  // World round 24: a lower terrace beside the way on side `lower` (the overgrown plaza's court a flight
  // down, its slabs at -1.6). The forest floor lay at -0.3 over it: the terrace and its footing were
  // buried, and the frame showed a flat dark plane. Now the ground drops under the slabs, rises again
  // behind their retaining wall (sections.lowerTerrace), and comes back to grade over the section's last metres (no step where
  // the next section's ground meets it).
  const ax = Math.abs(x);
  const ends = smooth(0.5, 2.5, -z) * smooth(0.5, 2.5, z + len);
  // (Behind the court's retaining wall, 7.2-8.2 m out, the ground climbs back within a metre.)
  const pit = (1 - smooth(7.5, 8.6, ax)) * ends;
  return y + (TERRACE_BED - y) * pit;
}

/**
 * The ground under a lower terrace: under its slabs' undersides (tops at -1.6, ~0.3 m thick). At -1.7 the
 * ruined slabs (their stones sunk a few centimetres, some missing) lay level with the ground, which
 * z-fought through them; here they stand proud of a damp bed, 0.25 m over the water.
 */
export const TERRACE_BED = -1.95;

function groundY0(kind: GroundKind, x: number, z: number, len: number): number {
  const ax = Math.abs(x);
  const taper = smooth(0, 5, -z) * smooth(0, 5, z + len);
  const n = (vnoise(x * 0.18 + 3.1, z * 0.18) - 0.5) * taper;
  const n2 = (vnoise(x * 0.05 - 7.0, z * 0.05 + 1.3) - 0.5) * taper;
  if (kind === 'ravine') {
    // A dry riverbed 1.75 m down either side of the causeway's footing, rising steeply to banks ~6 m up.
    const bed = -1.75 + n * 0.25; // (round 22: above the water — at -2.6 the "dry" bed was flooded)
    const bank = 6.5 + n2 * 2.5;
    const t = smooth(7.5, 13, ax);
    // (World round 24: relief on the bank's face, strongest mid-slope — it read as one flat, pale plane
    // rising beside the way; lumps and hollows of ±0.8 m catch the light and the strata differently.)
    const lump = ((vnoise(x * 0.45 + 2.0, z * 0.45 - 4.0) - 0.5) * 1.3 + (vnoise(x * 1.1 - 6.0, z * 1.1 + 3.0) - 0.5) * 0.5) * 4 * t * (1 - t) * taper;
    const ravine = bed + (bank - bed) * t + lump;
    // World round 25: over its first and last 6 m the ravine comes back to the forest floor's profile.
    // Its 6.5 m banks rose from the section's first metre, and where it met any other land (at -0.3)
    // the bank ended in a hard-edged face: a flat, pale wedge standing beside the way. (Two ravines in a
    // row dip to a saddle at the joint: a side gully.)
    const ends = smooth(0, 6, -z) * smooth(0, 6, z + len);
    return forestFloor(ax, n, n2) + (ravine - forestFloor(ax, n, n2)) * ends;
  }
  return forestFloor(ax, n, n2);
}

/** Forest floor: just below the paving by the footing, rolling, and rising into wooded hills at the sides. */
function forestFloor(ax: number, n: number, n2: number): number {
  const near = -0.32 + n * 0.12 * smooth(3.2, 5, ax);
  const rise = (1.2 + n2 * 2.4) * smooth(9, 38, ax) + n * 0.6 * smooth(5, 12, ax);
  return near + rise;
}

/** The water's level (path-relative) for a section `toWater` m from it. */
export const groundWater = (toWater: number) => WL + toWater;

/**
 * The ground mesh for a section of `len` m. At an end with no land beyond it (`rampIn` at z = 0,
 * `rampOut` at z = −len) the ground shelves down into the water over ~7 m, its shoreline ragged.
 * World round 34: beside the way it shelves past the section's end, not before it: whatever is planted sits on
 * groundY, which knows nothing of the shore, and in the last metres before the water trunks and bushes hung in
 * the air over it. (Under the way itself it ends where it did: the next section has its own footing, or its pit.)
 */
const SHORE_OUT = 4.5;
export function makeGroundGeometry(kind: GroundKind, len: number, rampIn: boolean, rampOut: boolean, toWater = 0, seed = 0, lower = 0): THREE.BufferGeometry {
  const xs: number[] = [];
  for (let x = -60; x <= 60.001; x += x < -14 || x >= 14 ? 3 : 1) xs.push(x);
  const zs: number[] = [];
  const nz = Math.max(4, Math.round(len / 1.5));
  // A metre past each end, under the neighbour's first tiles (no seam at the joint).
  if (rampIn) for (let z = 1 + SHORE_OUT; z > 1.2; z -= SHORE_OUT / 3) zs.push(z);
  for (let k = 0; k <= nz; k++) zs.push(1 - ((len + 2) * k) / nz);
  if (rampOut) for (let k = 1; k <= 3; k++) zs.push(-len - 1 - (SHORE_OUT * k) / 3);
  const water = groundWater(toWater) - 0.9;
  const pos: number[] = [];
  for (const z of zs) {
    for (const x of xs) {
      let y = groundY(kind, x, z, len, lower);
      // Under the causeway itself the ground stays below the footing.
      if (Math.abs(x) < 2.9) y = Math.min(y, -0.45);
      const out = smooth(3.0, 4.2, Math.abs(x));
      const ragged = 2 + (4 - 1.5 * out) * vnoise(x * 0.21 + 9.0, seed * 0.37);
      const o = SHORE_OUT * out;
      // Distances in from each end (positive inside the section).
      if (rampIn) y = y + (water - y) * (1 - smooth(-1 - o, ragged + 3 - o, -z));
      if (rampOut) y = y + (water - y) * (1 - smooth(-1 - o, ragged + 3 - o, z + len));
      pos.push(x, y, z);
    }
  }
  const idx: number[] = [];
  const W = xs.length;
  for (let r = 0; r < zs.length - 1; r++) {
    for (let c = 0; c < W - 1; c++) {
      const a = r * W + c, b = a + 1, d = a + W, e = d + 1;
      idx.push(a, b, d, b, e, d); // (counter-clockwise from above: facing up)
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

/**
 * The forest floor: dark soil under leaf litter, moss in patches and on the flats, bare rock on the
 * steep banks, all procedural (world-space noise; no texture, nothing to download).
 */
export function makeGroundMaterial(): THREE.MeshLambertMaterial {
  // (Round 22: no specular at all — looking toward the low sun the rough floor caught a grazing
  // sheen and went pale grey-cream across the whole frame; leaf litter and soil are matte.)
  const m = new THREE.MeshLambertMaterial({ color: 0xffffff });
  m.name = 'ground';
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uDetailMap = causticUniforms.uDetailMap;
    sh.uniforms.uDetailReady = causticUniforms.uDetailReady;
    sh.uniforms.uCausticTime = causticUniforms.uCausticTime;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGW;\nvarying vec3 vGN;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvGW = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvGN = normalize(mat3(modelMatrix) * objectNormal);');
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vGW;
varying vec3 vGN;
uniform sampler2D uDetailMap;
uniform float uDetailReady;
uniform float uCausticTime;
float gH(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float gN(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(gH(i), gH(i + vec2(1, 0)), f.x), mix(gH(i + vec2(0, 1)), gH(i + vec2(1, 1)), f.x), f.y); }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
  {
    vec2 p = vGW.xz;
    float n1 = gN(p * 0.35), n2 = gN(p * 1.7 + 4.0), n3 = gN(p * 6.0 + 9.0), n4 = gN(p * 19.0);
    vec3 soil = vec3(0.075, 0.055, 0.04) * (0.8 + 0.4 * n2);
    // Leaf litter: warm browns and ochres, a speckle of single leaves.
    vec3 litter = mix(vec3(0.145, 0.095, 0.055), vec3(0.24, 0.175, 0.095), n3) * (0.75 + 0.5 * n4);
    vec3 c = mix(soil, litter, smoothstep(0.35, 0.65, n2 * 0.6 + n4 * 0.4));
    // Moss on the flats, in patches.
    float flat_ = smoothstep(0.75, 0.95, vGN.y);
    c = mix(c, vec3(0.07, 0.11, 0.03) * (0.8 + 0.5 * n3), smoothstep(0.5, 0.7, n1) * flat_ * 0.85);
    // Bare rock on the steep banks. (Round 23: they read as smooth dark-brown slides — now sandstone
    // like the cliffs above them: bedded in strata that wander along the bank, weathered paler on the
    // ledges, the scanned stone's pits and cracks worked in (projected on the bank's own plane).)
    float steep = 1.0 - smoothstep(0.55, 0.8, vGN.y);
    if (steep > 0.0) {
      vec2 rp = abs(vGN.x) > abs(vGN.z) ? vGW.zy : vGW.xy;
      // Beds of uneven thickness that pinch and wander, soft-edged and low in contrast. (World round 26:
      // their spacing itself uneven, thin and thick beds — evenly spaced, they read as layered clay.)
      float bed = vGW.y * 1.3 + gN(vec2(vGW.y * 0.33, 1.7)) * 2.6 + gN(rp * vec2(0.18, 0.5)) * 2.2 + gN(rp * 0.9) * 0.5;
      float strata = smoothstep(0.0, 0.5, abs(fract(bed) - 0.5)) * (0.5 + 0.5 * gN(rp * vec2(0.4, 1.5) + 3.0));
      float b1 = gN(rp * 0.7 + 7.0), b2 = gN(rp * 2.6 + 1.0);
      // (World round 26: real rock tones — a weathered buff-to-rust sandstone, not saturated orange.)
      // (World round 31: the cliffs' own grey-tan, and broken into blocks: wandering beds, runs and joints
      // drawn as lines over a rust-brown slope were the grain of a plank, a bank across the water a barn roof.)
      vec2 bp = rp * vec2(0.42, 0.7) + (vec2(gN(rp * 0.6 + 3.0), gN(rp * 0.6 + 17.0)) - 0.5) * 1.7;
      float blk = gH(floor(bp) + 0.5), blk2 = gH(floor(bp * 2.6 + 4.0) + 0.5);
      vec3 rock = mix(vec3(0.25, 0.215, 0.175), vec3(0.36, 0.32, 0.265), strata * 0.2 + b1 * 0.35 + b2 * 0.45) * (0.72 + 0.36 * blk + 0.18 * blk2) * (0.7 + 0.35 * b1 + 0.25 * b2);
      // (World round 25: the ledge where a bed ends in shadow, and the face a little darker: it read pale.)
      rock *= mix(1.0, 0.8, smoothstep(0.6, 0.9, fract(bed)) * (1.0 - smoothstep(0.9, 1.0, fract(bed))) * smoothstep(0.4, 0.7, b1));
      float cav = uDetailReady > 0.0 ? texture2D(uDetailMap, rp * 0.45).b : 0.6;
      rock *= 0.55 + 0.75 * cav;
      // World round 26: weathering — dark varnish streaks running down the face, vertical joints in
      // shadow, pale lichen crusts in patches.
      float streak = smoothstep(0.55, 0.72, gN(vec2(rp.x * 1.6, rp.y * 0.12) + 5.0));
      rock *= mix(1.0, 0.82, streak);
      float jn = abs(gN(vec2(rp.x * 0.55, rp.y * 0.05) + 13.0) - 0.5);
      rock *= mix(0.72, 1.0, smoothstep(0.0, 0.03, jn));
      float lich = smoothstep(0.62, 0.7, gN(rp * 2.4 + 21.0)) * smoothstep(0.45, 0.6, gN(rp * 0.4 + 2.0));
      rock = mix(rock, vec3(0.3, 0.3, 0.25) * (0.8 + 0.4 * b2), lich * 0.25);
      // Moss and soil caught on the ledges.
      rock = mix(rock, mix(vec3(0.05, 0.068, 0.022), vec3(0.11, 0.135, 0.045), b2), smoothstep(0.4, 0.58, gN(rp * 0.45 + 11.0) * 0.55 + gN(rp * 2.1) * 0.25 + gN(rp * 5.3) * 0.2) * 0.9);
      c = mix(c, rock, steep * 0.95);
    }
    // Wet and dark where it shelves into the water.
    c *= mix(1.0, 0.55, smoothstep(${(WL + 0.6).toFixed(2)}, ${(WL - 0.1).toFixed(2)}, vGW.y));
    // Under the canopy: broad soft dapples of shade (the sun here is ~13: on phones, with no shadow
    // maps, the open floor lit full went to pale cream), and a forest floor is dark anyway.
    float dap = gN(p * 0.09 + 2.0) * 0.6 + gN(p * 0.31 + 5.0) * 0.4;
    c *= 0.5 * mix(mix(0.45, 1.0, smoothstep(0.35, 0.7, dap)), 1.15, steep);
    diffuseColor.rgb = c;
    {
      // World round 27 (the owner: hard lines where the land meets the water): the shore. The water
      // laps up the bank in slow waves: soaked dark earth and a glossy band above it, a broken line of
      // foam at the swash's edge, and just under the surface the ground takes the water's own green, so
      // the opaque water's edge blends into it instead of cutting across.
      float hW = vGW.y - (${WL.toFixed(2)});
      if (hW > -0.25 && hW < 0.4) {
        float t = uCausticTime;
        float swash = 0.04 + 0.05 * sin(t * 0.9 + dot(vGW.xz, vec2(0.61, 0.43))) + 0.025 * sin(t * 2.1 + dot(vGW.xz, vec2(-1.3, 1.9)));
        float soak = smoothstep(swash + 0.22, swash, hW);
        diffuseColor.rgb *= mix(1.0, 0.6, soak);
        float lapN = gN(vGW.xz * 2.2 + vec2(t * 0.3, -t * 0.2)) * 0.6 + gN(vGW.xz * 7.5 - t * 0.45) * 0.4;
        float line = smoothstep(swash + 0.06, swash + 0.012, hW) * smoothstep(swash - 0.07, swash - 0.012, hW);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.42, 0.46, 0.43), line * smoothstep(0.4, 0.62, lapN) * 0.85);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.03, 0.07, 0.06), smoothstep(0.0, -0.15, hW) * 0.75);
      }
    }
  }`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
  {
    // A little relief from the litter (world-space finite differences; no screen derivatives).
    vec2 p = vGW.xz * 2.2;
    float h0 = gN(p), hx = gN(p + vec2(0.3, 0.0)), hz = gN(p + vec2(0.0, 0.3));
    vec3 g = mat3(viewMatrix) * vec3(hx - h0, 0.0, hz - h0);
    float k = 1.0 - smoothstep(6.0, 25.0, length(vViewPosition));
    normal = normalize(normal - g * 0.9 * k);
    // World round 25: relief on the steep banks. The litter bump above is in the ground's plane and
    // does next to nothing on a slope: the ravine's banks lit as one flat, pale sheet. Here the scanned
    // stone's normals, projected on the bank's own plane at two scales, and the strata's ledges (the
    // colour's bedding) tilting the face up where a bed ends.
    float stN = 1.0 - smoothstep(0.55, 0.8, vGN.y);
    if (stN > 0.0) {
      vec2 rp = abs(vGN.x) > abs(vGN.z) ? vGW.zy : vGW.xy;
      vec3 nW = normalize(vGN);
      vec3 tU = normalize(cross(vec3(0.0, 1.0, 0.0), nW));
      vec3 tV = cross(nW, tU);
      vec2 a = vec2(0.0);
      if (uDetailReady > 0.0) {
        vec3 t1 = texture2D(uDetailMap, rp * 0.45).rgb, t2 = texture2D(uDetailMap, rp * 1.6 + 0.37).rgb;
        a = (t1.rg * 2.0 - 1.0) + (t2.rg * 2.0 - 1.0) * 0.5;
      }
      float bed = vGW.y * 1.3 + gN(vec2(vGW.y * 0.33, 1.7)) * 2.6 + gN(rp * vec2(0.18, 0.5)) * 2.2 + gN(rp * 0.9) * 0.5;
      // (World round 34: broken along its length and rounded over: whole, and stepping at every bed's end, the ledges
      // ran across a sunlit bank as fine pale parallel lines, the contours of a map.)
      float fb = fract(bed);
      float ledge = smoothstep(0.5, 0.86, fb) * (1.0 - smoothstep(0.86, 1.0, fb)) * smoothstep(0.42, 0.72, gN(rp * vec2(0.55, 0.9) + 31.0));
      vec2 lp = rp * 0.9 + 3.0;
      float l0 = gN(lp) + 0.5 * gN(lp * 2.7), lx = gN(lp + vec2(0.25, 0.0)) + 0.5 * gN(lp * 2.7 + vec2(0.675, 0.0)), ly = gN(lp + vec2(0.0, 0.25)) + 0.5 * gN(lp * 2.7 + vec2(0.0, 0.675));
      vec3 dW = tU * (a.x * 1.1 - (lx - l0) * 1.1) + tV * (a.y * 1.1 + ledge * 0.9 - (ly - l0) * 1.1);
      float kb = stN * (1.0 - smoothstep(12.0, 70.0, length(vViewPosition)));
      normal = normalize(normal + (mat3(viewMatrix) * dW) * kb);
    }
  }`,
      );
  };
  m.customProgramCacheKey = () => 'ground34';
  return m;
}
