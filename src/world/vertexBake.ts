import * as THREE from 'three';
import type { Kit } from './assets';

/**
 * World round 31: two things the kit does not ship and a shader cannot know, read off its meshes once at
 * load and carried as one float a vertex (no texture, no draw call):
 *  - `aBlock` on the masonry (stoneA, stoneB): which block a vertex belongs to, as a number in 0..1. The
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
    if ((key === 'stoneA' || key === 'stoneB') && !g.getAttribute('aBlock')) g.setAttribute('aBlock', new THREE.BufferAttribute(blocksOf(g), 1));
    if (key === 'leaf' && !g.getAttribute('aDeep')) g.setAttribute('aDeep', new THREE.BufferAttribute(deepOf(g), 1));
  }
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
