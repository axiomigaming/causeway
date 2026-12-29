import * as THREE from 'three';
import type { Kit } from './assets';

/**
 * World round 31: what the kit does not ship and a shader cannot know, read off its meshes once at
 * load and carried as one float a vertex each (no texture, no draw call):
 *  - `aBlock` on the masonry (stoneA, stoneB, the carved glyph stone): which block a vertex belongs to, as a number in 0..1. The
 *    walls are built of separate blocks, so a block is a connected part of the mesh (welded across the
 *    atlas's seams). The stone's shader gives each its own tone and its own place in the detail scan
 *    (caustics.ts STONE_BLOCK): every block wore the same mottle at the same scale.
 *  - `aDeep` on the leaves: how deep in its mass a leaf stands, 0 (its outside, open to the sky; also a mesh
 *    that carries none) .. 1 (its heart).
 *    The plants are a few hundred cards with normals pointing out of each clump, lit alike to their
 *    heart; the leaf shader shades the inside with it (foliage.ts).
 */
export function bakeVertices(kit: Kit): void {
  for (const [name, g] of kit.geo) {
    const key = kit.matOf.get(name);
    if ((key === 'stoneA' || key === 'stoneB' || key === 'glyph') && !g.getAttribute('aBlock')) {
      g.setAttribute('aBlock', new THREE.BufferAttribute(blocksOf(g), 1));
      if (name.startsWith('facade_')) sinkCores(g, 1.6);
      if (key !== 'glyph') feedCores(g, name.startsWith('facade_') ? 1.6 : 2.5);
    }
    if (key === 'leaf' && !g.getAttribute('aDeep')) g.setAttribute('aDeep', new THREE.BufferAttribute(deepOf(g), 1));
  }
}

/**
 * The solid cores inside the vaults and facades (a few boxes, tens of square metres) were never meant to be
 * seen: some are unwrapped at one or two texels a metre, the rest baked with a stain finer than a texel.
 * Where a facing has fallen they stand open, and drew a black and white speckle up a tower. They take the middle of one of the piece's own
 * dressed faces instead, drawn out over the core: its broad tone, with the scan's grain on top.
 * `big`: a triangle over this (m²) is a core's, not a block's.
 */
function feedCores(g: THREE.BufferGeometry, big: number): void {
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const uv = g.getAttribute('uv') as THREE.BufferAttribute | undefined;
  const idx = g.index;
  if (!uv || !idx) return;
  const P = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const U = [new THREE.Vector2(), new THREE.Vector2(), new THREE.Vector2()];
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const measure = (t: number): [number, number] => {
    for (let k = 0; k < 3; k++) {
      P[k]!.fromBufferAttribute(pos, idx.getX(t + k));
      U[k]!.fromBufferAttribute(uv, idx.getX(t + k));
    }
    const a = 0.5 * e1.subVectors(P[1]!, P[0]!).cross(e2.subVectors(P[2]!, P[0]!)).length();
    const ua = 0.5 * Math.abs((U[1]!.x - U[0]!.x) * (U[2]!.y - U[0]!.y) - (U[2]!.x - U[0]!.x) * (U[1]!.y - U[0]!.y));
    return [a, Math.sqrt(ua / Math.max(a, 1e-9)) * 2048];
  };
  const thin: number[] = [];
  let ref = -1;
  let best = 0;
  for (let t = 0; t + 2 < idx.count; t += 3) {
    const [a, d] = measure(t);
    if (a > big || (a > 0.4 && d < 6)) thin.push(t);
    else if (d > 12 && a > best && a < 1.3) {
      best = a;
      ref = t;
    }
  }
  if (!thin.length || ref < 0) return;
  measure(ref);
  const c = U[0]!.clone().add(U[1]!).add(U[2]!).divideScalar(3);
  const u1 = U[1]!.clone().sub(U[0]!);
  const u2 = U[2]!.clone().sub(U[0]!);
  if (!g.boundingBox) g.computeBoundingBox();
  const lo = g.boundingBox!.min.toArray();
  const size = g.boundingBox!.getSize(new THREE.Vector3()).toArray();
  for (const t of thin) {
    measure(t);
    const n = e1.subVectors(P[1]!, P[0]!).cross(e2.subVectors(P[2]!, P[0]!)).toArray().map(Math.abs) as number[];
    const ax = n[0]! >= n[1]! && n[0]! >= n[2]! ? 0 : n[1]! >= n[2]! ? 1 : 2;
    const [i, j] = ax === 0 ? [2, 1] : ax === 1 ? [0, 2] : [0, 1];
    for (let k = 0; k < 3; k++) {
      const p = P[k]!.toArray();
      const s = ((p[i]! - lo[i]!) / Math.max(size[i]!, 1e-3) - 0.5) * 0.3;
      const r = ((p[j]! - lo[j]!) / Math.max(size[j]!, 1e-3) - 0.5) * 0.3;
      uv.setXY(idx.getX(t + k), c.x + u1.x * s + u2.x * r, c.y + u1.y * s + u2.y * r);
    }
  }
  uv.needsUpdate = true;
}

/**
 * The ruined facades' upper cores were cut to the whole storey, 1 to 2.7 m over the courses still standing round
 * them: bare dark slabs against the sky behind the wall. A core stops below the blocks beside it.
 */
function sinkCores(g: THREE.BufferGeometry, big: number): void {
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const idx = g.index;
  if (!idx) return;
  const P = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const at = (i: number) => `${Math.round(pos.getX(i) * 500)},${Math.round(pos.getY(i) * 500)},${Math.round(pos.getZ(i) * 500)}`;
  const core = new Set<string>();
  for (let t = 0; t + 2 < idx.count; t += 3) {
    for (let k = 0; k < 3; k++) P[k]!.fromBufferAttribute(pos, idx.getX(t + k));
    if (0.5 * P[1]!.sub(P[0]!).cross(P[2]!.sub(P[0]!)).length() > big) for (let k = 0; k < 3; k++) core.add(at(idx.getX(t + k)));
  }
  const own: number[] = [];
  const rest: number[] = [];
  for (let i = 0; i < pos.count; i++) (core.has(at(i)) ? own : rest).push(i);
  const tops = own.map((i) => {
    let top = -Infinity;
    for (const j of rest) if (Math.abs(pos.getX(j) - pos.getX(i)) < 0.4 && pos.getY(j) > top) top = pos.getY(j);
    return top;
  });
  own.forEach((i, k) => {
    if (Number.isFinite(tops[k]) && pos.getY(i) > tops[k]! - 0.3) pos.setY(i, tops[k]! - 0.3);
  });
  pos.needsUpdate = true;
}

const frac = (x: number) => x - Math.floor(x);

/** A placement's own turn of its blocks: two copies of a wall do not weather alike. */
export function placeBlocks(g: THREE.BufferGeometry, m: THREE.Matrix4): void {
  const at = g.getAttribute('aBlock') as THREE.BufferAttribute | undefined;
  if (!at) return;
  const h = frac(Math.sin(m.elements[12]! * 12.9898 + m.elements[14]! * 78.233) * 43758.5453);
  for (let i = 0; i < at.count; i++) at.setX(i, frac(at.getX(i) + h));
}

function blocksOf(g: THREE.BufferGeometry): Float32Array {
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const n = pos.count;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (a: number) => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]!]!;
      a = parent[a]!;
    }
    return a;
  };
  const at = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    // (Millimetres, 17 bits an axis: ±65 m.)
    const k = (Math.round(pos.getX(i) * 1000) + 65536) * 17179869184 + (Math.round(pos.getY(i) * 1000) + 65536) * 131072 + Math.round(pos.getZ(i) * 1000) + 65536;
    const j = at.get(k);
    if (j === undefined) at.set(k, i);
    else parent[find(i)] = find(j);
  }
  const idx = g.index;
  const m = idx ? idx.count : n;
  for (let t = 0; t + 2 < m; t += 3) {
    const a = find(idx ? idx.getX(t) : t);
    parent[find(idx ? idx.getX(t + 1) : t + 1)] = a;
    parent[find(idx ? idx.getX(t + 2) : t + 2)] = a;
  }
  // (Numbered in order of first vertex, spread by the golden ratio: neighbours laid one after another
  // come out far apart.)
  const id = new Map<number, number>();
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = find(i);
    let k = id.get(r);
    if (k === undefined) id.set(r, (k = id.size));
    out[i] = frac((k + 1) * 0.61803399);
  }
  return out;
}

/** Voxel of the leaf density (m), and how much of a card its cut-out leaf covers. */
const VOX = 0.35;
const COVER = 0.5;

function deepOf(g: THREE.BufferGeometry): Float32Array {
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const nrm = g.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const n = pos.count;
  const out = new Float32Array(n);
  if (!nrm) return out;
  const cell = (x: number, y: number, z: number) => (Math.floor(x / VOX) + 1024) * 4194304 + (Math.floor(y / VOX) + 1024) * 2048 + Math.floor(z / VOX) + 1024;
  const area = new Map<number, number>();
  const idx = g.index;
  const m = idx ? idx.count : n;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const e = new THREE.Vector3();
  for (let t = 0; t + 2 < m; t += 3) {
    a.fromBufferAttribute(pos, idx ? idx.getX(t) : t);
    b.fromBufferAttribute(pos, idx ? idx.getX(t + 1) : t + 1);
    c.fromBufferAttribute(pos, idx ? idx.getX(t + 2) : t + 2);
    const s = 0.5 * e.subVectors(b, a).cross(c.clone().sub(a)).length();
    // (A large card reaches over several voxels: spread it over its corners' and middles' cells.)
    for (const [u, v] of [[1, 0], [0, 1], [0, 0], [0.5, 0.5], [0.5, 0], [0, 0.5], [0.33, 0.33]] as const) {
      const w = 1 - u - v;
      const k = cell(a.x * w + b.x * u + c.x * v, a.y * w + b.y * u + c.y * v, a.z * w + b.z * u + c.z * v);
      area.set(k, (area.get(k) ?? 0) + s / 7);
    }
  }
  // The light that reaches a leaf through the mass along three ways: out of its clump, straight up, and
  // between the two; each voxel on the way takes its share by the leaf area in it.
  const d = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let r = 0; r < 3; r++) {
      d.set(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
      if (r === 1) d.set(0, 1, 0);
      else if (r === 2) d.y += 1;
      if (d.lengthSq() < 1e-6) d.set(0, 1, 0);
      d.normalize();
      let depth = 0;
      for (let s = 1; s <= 5; s++) {
        const q = s * VOX;
        depth += area.get(cell(pos.getX(i) + d.x * q, pos.getY(i) + d.y * q, pos.getZ(i) + d.z * q)) ?? 0;
      }
      sum += Math.exp((-0.5 * COVER * depth) / (VOX * VOX));
    }
    out[i] = 1 - sum / 3;
  }
  return out;
}
