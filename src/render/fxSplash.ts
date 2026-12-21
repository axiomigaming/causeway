import * as THREE from 'three';

/**
 * A splash that hits hard and stays water. FX round 9 (owner: "refined but weak"): the rounds before
 * drew it as dozens of small sprites, and the stones that fall ahead of him had filled the pool by the
 * time he went in — his own crown came out as a quarter of an arc, his column and foam not at all. Each part is
 * now one cohesive body, and most of the pool is kept for him (see `entry`):
 *
 *   crown  the wall of white water thrown up round the hole: one continuous ring, a few straight pieces
 *          that share their edges (nothing overlaps, so nothing beats or streaks). Full and white for its
 *          first few tenths, then it opens from the lip down into threads over a thin film, and falls.
 *   plume  the column punched up out of the hole: a ragged body of white water streaming up, one or two quads.
 *   foam   the churned water where it all lands: a disc with a thrown, uneven edge, solid white at first,
 *          opening into lace and then into islands as it ages and spreads.
 *   drop   droplets off the lip: small beads with a glint toward the sun.
 *
 * All the white water is one material: a cellular field (the walls between bubbles, baked as a smooth
 * distance so its edges stay clean at any size) cut at a threshold. Where the water is dense nearly
 * all of it is white; as it thins, the cut leaves webs, then threads, then specks. That is how foam breaks
 * up, and it leaves no straight or hard edge anywhere (earlier passes read as cotton, as panes of glass and as
 * brush strokes).
 *
 * One instanced draw, integrated and sorted on the CPU; nothing is allocated per frame.
 */

const CROWN = 0;
const FOAM = 1;
const PLUME = 2;
const DROP = 3;

const VERT = /* glsl */ `
  #include <fog_pars_vertex>
  attribute vec3 aPos;
  attribute vec4 aA;
  attribute vec4 aB;
  attribute vec4 aD; // age (s), alpha, seed, kind
  uniform float uAspect;
  uniform vec3 uSunView;
  varying vec2 vQ;    // the piece's own coordinates
  varying vec2 vP;    // where to read the foam field (tiles)
  varying vec4 vK;    // age, alpha, seed, kind
  varying vec4 vX;    // per kind
  varying float vLit; // how much it faces the sun
  // The crown's height and reach vary round the ring in broad, uneven waves (whole turns: no seam).
  float ringWave(float th, float s) {
    return 0.17 * sin(2.0 * th + s * 40.0) + 0.13 * sin(5.0 * th + s * 91.0) + 0.09 * sin(7.0 * th + s * 17.0);
  }
  void main() {
    vK = aD;
    vX = vec4(0.0);
    vP = vec2(0.0);
    vLit = 0.6;
    vec4 mvPosition;
    if (aD.w < 0.5) {
      // Crown. aA: angle, its span, lip radius, foot radius. aB: height, from, to (0 foot .. 1 lip), tiles round.
      float th = aA.x + aA.y * position.x;
      float v = mix(aB.y, aB.z, position.y);
      float wv = ringWave(th, aD.z);
      float r = mix(aA.w * (1.0 + 0.7 * wv), aA.z * (1.0 + 0.35 * wv), pow(v, 1.6));
      float h = aB.x * (1.0 + wv) * v;
      vec2 dir = vec2(cos(th), sin(th));
      mvPosition = viewMatrix * vec4(aPos + vec3(dir.x * r, h, dir.y * r), 1.0);
      vQ = vec2(position.x, v);
      // (The field is carried up with the water and drawn out along it: threads, not cells.)
      vP = vec2(th / 6.2831853 * aB.w, v * (0.3 + 0.4 * aB.x) - aD.x * 0.35 + aD.z * 7.0);
      vX = vec4(h, 0.0, 0.0, 0.0);
      vec3 n = normalize((viewMatrix * vec4(dir.x, 0.35, dir.y, 0.0)).xyz);
      vLit = 0.5 + 0.5 * dot(n, normalize(uSunView));
      // Seen edge-on the wall is a wire: from above, the side toward the lens drew a thin bright ring on the water.
      vec3 up = vec3(dir.x * (aA.z - aA.w) * 1.6 * pow(max(v, 0.05), 0.6), aB.x, dir.y * (aA.z - aA.w) * 1.6 * pow(max(v, 0.05), 0.6));
      vec3 nw = normalize((viewMatrix * vec4(cross(up, vec3(-dir.y, 0.0, dir.x)), 0.0)).xyz);
      vK.y *= smoothstep(0.08, 0.42, abs(dot(nw, normalize(mvPosition.xyz))));
      mvPosition.xyz += normalize(-mvPosition.xyz) * 0.05;
      gl_Position = projectionMatrix * mvPosition;
    } else if (aD.w < 1.5) {
      // Foam, flat on the water. aA: radius, density, how far its edge is thrown, how far it has spread.
      vec2 q = vec2(position.x, position.y - 0.5) * 2.0;
      vQ = q;
      vP = q * aA.x / aA.w * 0.8 + aD.z * vec2(7.7, 3.1);
      vX = vec4(aA.y, aA.z, aA.x, exp(-aD.x * 2.2));
      mvPosition = viewMatrix * vec4(aPos + vec3(q.x, 0.0, q.y) * aA.x, 1.0);
      gl_Position = projectionMatrix * mvPosition;
    } else if (aD.w < 2.5) {
      // Plume: from its base up to its head, always broadside to the lens, a half-width longer at each end
      // (seen from above it is short on screen but never a line). aA: head offset, half-width.
      vec4 b = viewMatrix * vec4(aPos, 1.0);
      vec4 t = viewMatrix * vec4(aPos + aA.xyz, 1.0);
      vec2 d = t.xy - b.xy;
      float l = length(d);
      d = l > 1e-3 ? d / l : vec2(0.0, 1.0);
      vec2 n = vec2(-d.y, d.x);
      float w = aA.w;
      float y = position.y;
      mvPosition = mix(b, t, y);
      mvPosition.xy += d * (y - 0.5) * 2.0 * w * 0.9 + n * position.x * 2.0 * w;
      mvPosition.xyz += normalize(-mvPosition.xyz) * min(w, -mvPosition.z * 0.4);
      gl_Position = projectionMatrix * mvPosition;
      float len = l + 1.8 * w;
      vQ = vec2(position.x * 2.0, y);
      vP = vec2(position.x * 2.0 * w * 1.0, y * len * 0.55 - aD.x * 1.1) + aD.z * vec2(5.3, 9.1);
      vLit = 0.5 + 0.5 * dot(vec2(position.x * 1.4, y - 0.3), normalize(uSunView.xy + vec2(1e-4, 0.0)));
    } else {
      // Drop: a bead, drawn out a little along its flight. aA: velocity, radius.
      vec4 m0 = viewMatrix * vec4(aPos, 1.0);
      vec4 m1 = viewMatrix * vec4(aPos - aA.xyz * 0.03, 1.0);
      vec4 c0 = projectionMatrix * m0;
      vec4 c1 = projectionMatrix * m1;
      if (c0.w < 0.05 || c1.w < 0.05) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
      vec2 a0 = vec2(c0.x / c0.w * uAspect, c0.y / c0.w);
      vec2 a1 = vec2(c1.x / c1.w * uAspect, c1.y / c1.w);
      float w = aA.w * projectionMatrix[1][1] / c0.w;
      vec2 d = a0 - a1;
      float len = length(d);
      vec2 dir = len > 1e-5 ? d / len : vec2(0.0, 1.0);
      len = min(len, w * 2.2);
      vec2 nrm = vec2(-dir.y, dir.x);
      vec2 p = mix(a0 + dir * w, a0 - dir * (len + w), position.y) + nrm * position.x * 2.0 * w;
      vX = vec4(len / max(w, 1e-5), dot(normalize(uSunView.xy + 1e-4), nrm), dot(normalize(uSunView.xy + 1e-4), dir), 0.0);
      vQ = vec2(position.x * 2.0, position.y * (vX.x + 2.0));
      mvPosition = m0;
      gl_Position = vec4(p.x / uAspect * c0.w, p.y * c0.w, c0.z, c0.w);
    }
    // Thinned out as it reaches the lens, so a close shot never sits inside a white wall.
    vK.y *= smoothstep(0.5, 2.0, -mvPosition.z);
    #include <fog_vertex>
  }`;

const FRAG = /* glsl */ `
  #include <fog_pars_fragment>
  uniform sampler2D uNoise;
  uniform vec3 uLit;
  uniform vec3 uShade;
  varying vec2 vQ;
  varying vec2 vP;
  varying vec4 vK;
  varying vec4 vX;
  varying float vLit;
  // The foam field at p: 1 on the walls between bubbles, falling to 0 in their middles; two sizes of bubble.
  float field(vec2 p) {
    vec2 w = (vec2(texture2D(uNoise, p * 0.5).r, texture2D(uNoise, p.yx * 0.5 + 0.37).r) - 0.5) * 0.3;
    // (The walls are broken by a broad noise: whole, the thinned foam was a net.)
    return texture2D(uNoise, p + w).g * 0.36 + texture2D(uNoise, p * 2.3 - w * 2.0).b * 0.2 + texture2D(uNoise, p * 0.85 + 0.21).r * 0.7 - 0.1;
  }
  // White water lit: 'l' how much it faces the light, 't' how thick it is here, 'g' its grain (the field's own
  // relief): thick froth is bright and a little rough, thin water takes the colour of the shade.
  vec3 water(float l, float t, float g) {
    return mix(uShade, uLit, clamp(0.02 + 0.48 * l + 0.3 * t * t + g, 0.0, 1.0));
  }
  void main() {
    float a = 0.0;
    float thick = 0.0;
    vec3 col;
    float age = vK.x;
    if (vK.w < 0.5) {
      float v = vQ.y;
      float solid = 1.0 - smoothstep(0.14, 0.6, age);
      float n = texture2D(uNoise, vP * 0.8 + 0.2).r;
      // Dense at the foot, opening toward the lip; the whole of it opens as it ages.
      // The lip stands in fingers from the start (a noise of the angle alone, stronger toward the lip).
      float finger = texture2D(uNoise, vec2(vP.x * 0.9, vK.z)).r + 0.6 * texture2D(uNoise, vec2(vP.x * 2.3, vK.z + 0.4)).r - 0.8;
      float dens = mix(0.62, 1.2, solid) - pow(v, 1.7) * mix(0.62, 0.8, solid) + (n - 0.5) * 0.5 + finger * v * 1.1;
      float F = field(vP);
      float cut = smoothstep(1.0 - dens, 1.38 - dens, F);
      thick = cut * clamp(dens, 0.0, 1.0);
      // The film between the threads: clear water, just seen, gone before the lip.
      float film = 0.1 * (1.0 - smoothstep(0.35, 0.95, v + (n - 0.5) * 0.5));
      a = max(cut * mix(0.7, 0.96, solid), film);
      // Its foot melts into the churned water it stands in.
      // (Unevenly: at one height it left a clean dark circle inside the crown, seen from above.)
      a *= smoothstep(-0.05, 0.12, vX.x + (n - 0.55) * 0.5 * solid);
      // (Broad streaks of shade run up it with the water: a wall of one white had no body.)
      float streak = texture2D(uNoise, vec2(vP.x * 1.3, vP.y * 0.35)).r - 0.5;
      col = mix(uShade * vec3(0.42, 0.72, 0.72), water(vLit, thick, (F - 0.55) * 0.55 + streak * 0.9), clamp(cut * 1.4, 0.0, 1.0));
    } else if (vK.w < 1.5) {
      float r = length(vQ);
      if (r > 1.0) discard;
      vec2 dir = vQ / max(r, 1e-3);
      // The edge is thrown out unevenly round the disc (read on a circle in the noise: no seam).
      float e = texture2D(uNoise, dir * 0.21 + vK.z * 3.7).r + 0.5 * texture2D(uNoise, dir * 0.55 + vK.z * 9.1).r - 0.75;
      float clump = texture2D(uNoise, vP * 0.33 + 0.11).r - 0.5;
      float dens = vX.x + clump * 0.85 - pow(r * (1.0 - e * vX.y), 2.6) * (0.4 + 0.6 * vX.x);
      dens = min(dens, 1.15) * (1.0 - smoothstep(0.82, 1.0, r));
      float F = field(vP);
      // (Older foam is softer and thinner: cut as sharply as the fresh, its last webs stood white on the dark
      // water like lightning.)
      float cut = smoothstep(1.0 - dens, mix(1.72, 1.36, vX.w) - dens, F);
      thick = cut * clamp(dens, 0.0, 1.0);
      // Relief: the raft stands a little proud of the water, brighter on the side toward the light.
      float rel = F - field(vP + vec2(0.03, 0.04));
      // Air in the water under it: a pale, milky green round and between the white.
      float milk = 0.22 * smoothstep(0.1, 0.9, dens);
      a = max(cut * mix(0.72, 0.92, vX.w), milk);
      col = mix(uShade * vec3(0.42, 0.72, 0.72), water(0.42 + 0.4 * vX.w, thick, rel * 1.3 + clump * 0.9), smoothstep(0.0, 0.8, cut));
    } else if (vK.w < 2.5) {
      float y = vQ.y;
      float solid = 1.0 - smoothstep(0.12, 0.7, age);
      float n = texture2D(uNoise, vP * 0.7).r - 0.5;
      float x = vQ.x * (1.0 + 0.5 * y) + n * 0.5;
      float dens = mix(0.55, 1.35, solid) - x * x * 1.15 - pow(y, 2.5) * 0.75 + n * 0.5;
      dens *= smoothstep(0.0, 0.16, y) * (1.0 - smoothstep(0.75, 1.0, abs(vQ.x))) * (1.0 - smoothstep(0.86, 1.0, y));
      float F = field(vP);
      float cut = smoothstep(1.0 - dens, 1.4 - dens, F);
      thick = cut * clamp(dens, 0.0, 1.0);
      a = cut * 0.94;
      col = water(vLit, thick, (F - 0.55) * 0.7 + n * 0.8);
    } else {
      float y = vQ.y - 1.0;
      float s = clamp(y, 0.0, vX.x);
      float along = vX.x > 0.01 ? s / vX.x : 0.0;
      float d = length(vec2(vQ.x, y - s)) / (1.0 - 0.6 * along);
      float shape = 1.0 - smoothstep(0.55, 1.0, d);
      vec2 hl = vec2(0.0, 1.0) + vec2(vX.y, -vX.z) * 0.35;
      float spec = 1.0 - smoothstep(0.0, 0.6, length(vQ - hl));
      float px = 2.0 / max(fwidth(vQ.x), 1e-4);
      a = shape * (0.5 + 0.5 * spec) * (1.0 - 0.6 * along) * clamp(px / 2.5, 0.25, 1.0);
      col = mix(uShade, uLit, 0.4 + 0.6 * spec);
    }
    a *= vK.y;
    if (a < 0.004) discard;
    gl_FragColor = vec4(col, a);
    #include <fog_fragment>
  }`;

/**
 * The field's texture, tiling. R: smooth value noise, three octaves. G, B: 1 on the walls between cells
 * and falling evenly to 0 inside them (7 and 13 cells a side): a distance, so a cut through it stays clean
 * however large it is drawn.
 */
function noiseTexture(size = 128): THREE.DataTexture {
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const octaves = [4, 8, 16].map((n) => ({ n, g: Array.from({ length: n * n }, rnd) }));
  const cells = [7, 13].map((n) => ({ n, p: Float32Array.from({ length: n * n * 2 }, () => 0.08 + 0.84 * rnd()) }));
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let v = 0;
      let amp = 0.5;
      for (const o of octaves) {
        const fx = (x / size) * o.n;
        const fy = (y / size) * o.n;
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const tx = smooth(fx - x0);
        const ty = smooth(fy - y0);
        const at = (i: number, j: number) => o.g[(j % o.n) * o.n + (i % o.n)]!;
        const a = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * tx;
        const b = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * tx;
        v += ((a + (b - a) * ty) * amp) / 0.875;
        amp *= 0.5;
      }
      const k = (y * size + x) * 4;
      data[k] = Math.round(v * 255);
      for (let c = 0; c < 2; c++) data[k + 1 + c] = Math.round(cellWall(x + 0.5, y + 0.5, cells[c]!.n, cells[c]!.p, size) * 255);
      data[k + 3] = 255;
    }
  }
  const t = new THREE.DataTexture(data, size, size);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

function cellWall(x: number, y: number, n: number, pts: Float32Array, size: number): number {
  const fx = (x / size) * n;
  const fy = (y / size) * n;
  const cx = Math.floor(fx);
  const cy = Math.floor(fy);
  let d1 = 9;
  let d2 = 9;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const k = ((((cy + j) % n) + n) % n) * n + ((((cx + i) % n) + n) % n);
      const d = Math.hypot(cx + i + pts[k * 2]! - fx, cy + j + pts[k * 2 + 1]! - fy);
      if (d < d1) {
        d2 = d1;
        d1 = d;
      } else if (d < d2) d2 = d;
    }
  }
  return 1 - Math.min(1, (d2 - d1) * 1.15);
}

/** Rings: x, floor, z, age, life, scale, seed, pieces round, rows, alpha. */
const RING = 10;
const RINGS = 14;
/** Items: kind, x y z, vx vy vz, age, life, r0, r1, alpha, seed, floor. */
const ITEM = 14;
/** The share of the budget falling stones may use; the rest is a body's, whenever it goes in. */
const MINOR = 0.45;

export class Splash {
  readonly mesh: THREE.Mesh;
  /** 0.5 (Low) … 1 (High): the share of the pool in use. */
  budget = 1;
  private rings = new Float32Array(RINGS * RING);
  private rn = 0;
  private items: Float32Array;
  private n = 0;
  private live = 0;
  private stage: Float32Array[];
  private attrs: THREE.InstancedBufferAttribute[] = [];
  private geo = new THREE.InstancedBufferGeometry();
  private depth: Float32Array;
  private order: Uint16Array;
  private uniforms: Record<string, THREE.IUniform>;
  private camPos = new THREE.Vector3();
  private camFwd = new THREE.Vector3();

  constructor(private cap = 200) {
    this.items = new Float32Array(cap * ITEM);
    this.depth = new Float32Array(cap);
    this.order = new Uint16Array(cap);
    const quad = new THREE.PlaneGeometry(1, 1).translate(0, 0.5, 0);
    const g = this.geo;
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    const add = (name: string, size: number) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * size), size).setUsage(THREE.DynamicDrawUsage);
      g.setAttribute(name, a);
      this.attrs.push(a);
      return new Float32Array(cap * size);
    };
    this.stage = [add('aPos', 3), add('aA', 4), add('aB', 4), add('aD', 4)];
    g.instanceCount = 0;
    this.uniforms = THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uNoise: { value: null },
        uAspect: { value: 16 / 9 },
        uSunView: { value: new THREE.Vector3(0, 0.3, -1) },
        // White water in the light, and its shaded side (bluish: the water seen through it).
        uLit: { value: new THREE.Color(0.78, 0.83, 0.83) },
        uShade: { value: new THREE.Color(0.3, 0.42, 0.45) },
      },
    ]);
    this.uniforms.uNoise!.value = noiseTexture();
    const mat = new THREE.ShaderMaterial({ uniforms: this.uniforms, vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: true, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
    this.mesh.name = 'fx.splash';
    this.mesh.visible = false;
  }

  /** Quads in use. */
  get count(): number {
    let c = this.n;
    for (let i = 0; i < this.rn; i++) c += this.rings[i * RING + 7]! * this.rings[i * RING + 8]!;
    return c;
  }

  /**
   * Something goes into the water at (x, z), `floor` its surface; `k` its size (1: a body, 0.2–0.75: stones).
   * Stones share a part of the pool and go without what does not fit; a body always gets a whole splash, the
   * stones' oldest making way.
   */
  entry(x: number, floor: number, z: number, k: number): void {
    const R = Math.random;
    const b = Math.min(1, this.budget);
    const body = k >= 0.9;
    const segs = body ? Math.round(12 + 8 * b) : Math.max(10, Math.round((8 + 8 * k) * (0.6 + 0.4 * b)));
    const rows = body ? 2 : 1;
    const drops = Math.round((body ? 30 : 9 * k) * b);
    const foam = body ? 4 : 1;
    if (body) this.makeRoom(segs * rows + drops + foam + 4);
    const max = body ? this.cap : this.cap * b * MINOR;
    // The churned water first: whatever else fits, something is left where it fell.
    if (this.n + foam > this.cap) return;
    this.item(FOAM, x, floor + 0.03, z, 0, 0, 0, body ? 5.5 : 1.6 + 1.6 * k, 0.3 + 0.4 * k, 0.5 + 1.4 * k, body ? 1 : 0.35 + 0.4 * k, floor);
    if (this.rn < RINGS && this.count + segs * rows <= max) {
      const r = this.rn++ * RING;
      this.rings.set([x, floor, z, 0, 0.62 + 0.4 * k, k, R(), segs, rows, body ? 1 : 0.8], r);
    }
    if (body) {
      // Where the crown comes down, a few smaller rafts round the first, so its outline is not one disc.
      const a0 = R() * 6.28;
      for (let i = 0; i < 3; i++) {
        const a = a0 + (i + 0.6 * R()) * 2.1;
        const rr = 1.0 + 0.5 * R();
        this.item(FOAM, x + Math.cos(a) * rr, floor + 0.035, z + Math.sin(a) * rr, Math.cos(a) * 0.25, 0, Math.sin(a) * 0.25, 4.8 + R(), 0.55, 1.15 + 0.4 * R(), 0.8, floor, -0.5 - 0.2 * R());
      }
      this.plume(x, floor, z, 3.6, 0.3, 2);
    }
    const sk = Math.sqrt(k);
    for (let i = 0; i < drops && this.count < max; i++) {
      const a = ((i + R()) / drops) * 6.2831853;
      const out = (0.7 + 1.5 * R()) * (0.4 + 0.8 * k);
      const up = (2.6 + 3.2 * R()) * (0.35 + 0.65 * sk);
      this.item(DROP, x + Math.cos(a) * 0.3 * sk, floor + 0.1, z + Math.sin(a) * 0.3 * sk, Math.cos(a) * out, up, Math.sin(a) * out, 1.6, 0.01 + 0.022 * R() * R(), 0, 0.95, floor);
    }
  }

  /** The column shot up as the hole closes over a body (a moment after `entry`). */
  column(x: number, floor: number, z: number): void {
    this.plume(x, floor, z, 5.6, 0.2, 2);
  }

  /** `n` plumes from one spot, each leaning its own way, thrown up at `v` m/s. */
  private plume(x: number, floor: number, z: number, v: number, w: number, n: number): void {
    const R = Math.random;
    const a0 = R() * 6.28;
    for (let i = 0; i < n && this.n < this.cap; i++) {
      const a = a0 + (i * 6.28) / n;
      const lean = (0.25 + 0.35 * R()) * (i > 0 ? 1.4 : 0.6);
      const up = v * (i > 0 ? 0.72 + 0.12 * R() : 1);
      this.item(PLUME, x + Math.cos(a) * w * 0.35, floor, z + Math.sin(a) * w * 0.35, Math.cos(a) * lean, up, Math.sin(a) * lean, (2 * up) / 9.8, w * (i > 0 ? 0.8 : 1), w * 1.7, 1, floor);
    }
  }

  private item(kind: number, x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, r0: number, r1: number, alpha: number, floor: number, age = 0): void {
    if (this.n >= this.cap) return;
    const I = this.items;
    const i = this.n++ * ITEM;
    I[i] = kind;
    I[i + 1] = x;
    I[i + 2] = y;
    I[i + 3] = z;
    I[i + 4] = vx;
    I[i + 5] = vy;
    I[i + 6] = vz;
    I[i + 7] = age;
    I[i + 8] = life;
    I[i + 9] = r0;
    I[i + 10] = r1;
    I[i + 11] = alpha;
    I[i + 12] = Math.random();
    I[i + 13] = floor;
  }

  /** Frees `need` quads: the stones' droplets first, then their oldest rings. */
  private makeRoom(need: number): void {
    for (let i = this.n - 1; i >= 0 && this.count + need > this.cap; i--) if (this.items[i * ITEM] === DROP) this.killItem(i);
    while (this.rn > 0 && this.count + need > this.cap) this.killRing(0);
  }

  update(dt: number, cam: THREE.Camera, sunDir: THREE.Vector3, aspect: number): void {
    const I = this.items;
    const G = this.rings;
    for (let i = 0; i < this.rn; ) {
      const r = i * RING;
      G[r + 3] = G[r + 3]! + dt;
      if (G[r + 3]! >= G[r + 4]!) this.killRing(i);
      else i++;
    }
    for (let k = 0; k < this.n; ) {
      const i = k * ITEM;
      I[i + 7] = I[i + 7]! + dt;
      const kind = I[i]!;
      if (I[i + 7]! >= I[i + 8]! || (kind === DROP && I[i + 5]! < 0 && I[i + 2]! < I[i + 13]!)) {
        this.killItem(k);
        continue;
      }
      if (kind === DROP) {
        I[i + 5] = I[i + 5]! - 9.8 * dt;
        I[i + 1] = I[i + 1]! + I[i + 4]! * dt;
        I[i + 2] = I[i + 2]! + I[i + 5]! * dt;
        I[i + 3] = I[i + 3]! + I[i + 6]! * dt;
      } else if (kind === FOAM && I[i + 7]! > 0) {
        const drag = Math.exp(-0.5 * dt);
        I[i + 1] = I[i + 1]! + I[i + 4]! * dt;
        I[i + 3] = I[i + 3]! + I[i + 6]! * dt;
        I[i + 4] = I[i + 4]! * drag;
        I[i + 6] = I[i + 6]! * drag;
      }
      k++;
    }
    cam.getWorldPosition(this.camPos);
    cam.getWorldDirection(this.camFwd);
    this.live = 0;
    for (let i = 0; i < this.n; i++) this.writeItem(i * ITEM);
    for (let i = 0; i < this.rn; i++) this.writeRing(i * RING);
    const n = this.live;
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0;
    if (n === 0) return;
    // Back to front (an insertion sort: a hundred or so quads, no allocation).
    const O = this.order;
    const D = this.depth;
    for (let i = 0; i < n; i++) {
      const d = D[i]!;
      let j = i - 1;
      while (j >= 0 && D[O[j]!]! < d) {
        O[j + 1] = O[j]!;
        j--;
      }
      O[j + 1] = i;
    }
    for (let a = 0; a < this.attrs.length; a++) {
      const at = this.attrs[a]!;
      const to = at.array as Float32Array;
      const from = this.stage[a]!;
      const z = at.itemSize;
      for (let i = 0; i < n; i++) {
        const s = O[i]! * z;
        for (let c = 0; c < z; c++) to[i * z + c] = from[s + c]!;
      }
      at.clearUpdateRanges();
      at.addUpdateRange(0, n * z);
      at.needsUpdate = true;
    }
    this.uniforms.uAspect!.value = aspect;
    (this.uniforms.uSunView!.value as THREE.Vector3).copy(sunDir).transformDirection(cam.matrixWorldInverse);
  }

  /** One quad into the staging arrays; `lift` puts it before (+) or after the rest in the draw order (m). */
  private put(x: number, y: number, z: number, a0: number, a1: number, a2: number, a3: number, b0: number, b1: number, b2: number, b3: number, age: number, alpha: number, seed: number, kind: number, lift: number, dx = 0, dy = 0, dz = 0): void {
    if (this.live >= this.cap) return;
    const i = this.live++;
    const [P, A, B, D] = this.stage as [Float32Array, Float32Array, Float32Array, Float32Array];
    P[i * 3] = x;
    P[i * 3 + 1] = y;
    P[i * 3 + 2] = z;
    const q = i * 4;
    A[q] = a0;
    A[q + 1] = a1;
    A[q + 2] = a2;
    A[q + 3] = a3;
    B[q] = b0;
    B[q + 1] = b1;
    B[q + 2] = b2;
    B[q + 3] = b3;
    D[q] = age;
    D[q + 1] = alpha;
    D[q + 2] = seed;
    D[q + 3] = kind;
    const C = this.camPos;
    const F = this.camFwd;
    this.depth[i] = (x + dx - C.x) * F.x + (y + dy - C.y) * F.y + (z + dz - C.z) * F.z + lift;
  }

  private writeRing(r: number): void {
    const G = this.rings;
    const t = G[r + 3]!;
    const k = G[r + 5]!;
    const life = G[r + 4]!;
    const sk = Math.sqrt(k);
    // Up and over: the lip on its ballistic arc, the hole opening quickly and slowing.
    const h = Math.max(0.05, 0.12 * k + 4.9 * life * t * (1 - t / life) * (0.75 + 0.25 * sk));
    const foot = (0.16 + 0.12 * k) + (0.3 + 0.75 * k) * (1 - Math.exp(-2.4 * t));
    const lip = foot + (0.06 + 0.75 * t) * (0.35 + 0.65 * k);
    const segs = G[r + 7]!;
    const rows = G[r + 8]!;
    const tiles = Math.max(2, Math.round(2 + 5 * k));
    const alpha = G[r + 9]! * Math.min(1, t / 0.04) * (1 - smooth(Math.max(0, (t / life - 0.6) / 0.4)));
    const da = (2 * Math.PI) / segs;
    for (let s = 0; s < segs; s++) {
      // (Its angle at the middle of the piece: position.x runs -0.5..0.5.)
      const a = (s + 0.5) * da;
      const c = Math.cos(a);
      const n = Math.sin(a);
      for (let v = 0; v < rows; v++)
        this.put(G[r]!, G[r + 1]!, G[r + 2]!, a, da, lip, foot, h, v / rows, (v + 1) / rows, tiles, t, alpha, G[r + 6]!, CROWN, 0, c * lip, (h * (v + 0.5)) / rows, n * lip);
    }
  }

  private writeItem(i: number): void {
    const I = this.items;
    const kind = I[i]!;
    const t = I[i + 7]!;
    if (t < 0) return;
    const life = I[i + 8]!;
    const u = t / life;
    const x = I[i + 1]!;
    const y = I[i + 2]!;
    const z = I[i + 3]!;
    let alpha = I[i + 11]!;
    if (kind === FOAM) {
      // Out fast, then creeping; a churned white heart for a moment, open lace within half a second, islands by three.
      // (Solid for longer it was a sheet of snow: the white of a splash is in what is thrown up, over dark water.
      // What the crown lays down as it falls, moving out, lands as lace.)
      const grow = 1 - Math.exp(-t * 2.6);
      const r = I[i + 9]! + (I[i + 10]! - I[i + 9]!) * (grow + 0.18 * u);
      const dens = (I[i + 4] || I[i + 6] ? 0.1 : 0.5 * alpha) * Math.exp(-t * 3) + (0.42 + 0.29 * alpha) * (1 - 0.35 * u);
      alpha *= Math.min(1, t / 0.05) * (1 - smooth(Math.max(0, (u - 0.55) / 0.45)));
      this.put(x, y, z, r, dens, 0.45 + 0.35 * Math.exp(-t * 2), 0.75 + 0.25 * grow + 0.12 * t, 0, 0, 0, 0, t, alpha, I[i + 12]!, FOAM, 50);
    } else if (kind === PLUME) {
      const h = Math.max(0.12, I[i + 5]! * t - 4.9 * t * t);
      const w = I[i + 9]! + (I[i + 10]! - I[i + 9]!) * u;
      alpha *= Math.min(1, t / 0.035) * (1 - smooth(Math.max(0, (u - 0.6) / 0.4)));
      this.put(x, y, z, I[i + 4]! * t, h, I[i + 6]! * t, w, 0, 0, 0, 0, t, alpha, I[i + 12]!, PLUME, 0, 0, h * 0.5, 0);
    } else {
      alpha *= Math.min(1, t / 0.05) * smooth(Math.min(1, Math.max(0, (y - I[i + 13]!) / 0.12)));
      this.put(x, y, z, I[i + 4]!, I[i + 5]!, I[i + 6]!, I[i + 9]!, 0, 0, 0, 0, t, alpha, I[i + 12]!, DROP, -0.1);
    }
  }

  private killRing(i: number): void {
    const last = --this.rn;
    if (i !== last) this.rings.copyWithin(i * RING, last * RING, last * RING + RING);
  }

  private killItem(i: number): void {
    const last = --this.n;
    if (i !== last) this.items.copyWithin(i * ITEM, last * ITEM, last * ITEM + ITEM);
  }

  clear(): void {
    this.n = this.rn = this.live = 0;
    this.geo.instanceCount = 0;
    this.mesh.visible = false;
  }
}

function smooth(x: number): number {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
}
