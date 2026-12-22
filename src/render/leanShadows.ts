import * as THREE from 'three';
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import { propZone, type Track } from '../world/track';
import type { Kit } from '../world/assets';

/**
 * Cheap sun shadows for phones (perf round 9b).
 *
 * Drawing the world's own meshes into the sun's map cost Low 160–220k triangles and 40–65 draw calls
 * a frame (one per material per section, at full detail): more than the frame it shades. A shadow
 * needs only the silhouette, so on the lean tiers each section casts through a stand-in: its
 * near-path pieces (walls, piers, arches, rocks, trunks), each simplified once to within a few
 * centimetres, positions only, a few thousand triangles a section; and the sections round him are
 * laid into one buffer, rewritten only when a section comes or goes: one draw call in all.
 *
 * The stand-in is visible only while the shadow map is drawn (switched on by the light's
 * updateMatrices, which three calls inside the shadow pass, and off again once it is drawn), and hangs off a group of its own, so nothing that probes the world's geometry (the
 * camera's guards, the crash director) ever sees it. The runner, set pieces and debris cast as
 * themselves. Nothing here is baked into the world's build: a section's stand-in is made from its
 * layout the first time it comes near.
 */

/** A piece's shadow may stray this far from its own outline (m): under two texels of the lean map. */
const ERROR = 0.06;
/** Sections this far from him along the route have a stand-in ready (m). */
const AHEAD = 56;
const BEHIND = 18;
/** The paving's underside in a section's own frame (m). */
const FLOOR = -0.25;
/** Loose pieces smaller than this (radius, m) cast no shadow. */
const SPECK = 0.35;
/** The runner's shadow may stray this far from his outline (m). */
const RUNNER_ERROR = 0.012;

interface Outline {
  pos: Float32Array;
  idx: Uint32Array;
}

/** Positions welded and simplified (no normals, no uvs: seams no longer hold the simplifier back). */
export function outlineOf(g: THREE.BufferGeometry): Outline | null {
  const p = g.getAttribute('position');
  if (!p) return null;
  const n = p.count;
  const remap = new Uint32Array(n);
  const seen = new Map<string, number>();
  const pos: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const k = `${Math.round(x * 500)},${Math.round(y * 500)},${Math.round(z * 500)}`;
    let j = seen.get(k);
    if (j === undefined) {
      j = pos.length / 3;
      seen.set(k, j);
      pos.push(x, y, z);
    }
    remap[i] = j;
  }
  const src = g.index?.array;
  const m = src ? src.length : n;
  let idx: Uint32Array = new Uint32Array(m);
  let k = 0;
  for (let i = 0; i + 2 < m; i += 3) {
    const a = remap[src ? src[i]! : i]!, b = remap[src ? src[i + 1]! : i + 1]!, c = remap[src ? src[i + 2]! : i + 2]!;
    if (a === b || b === c || a === c) continue;
    idx[k++] = a;
    idx[k++] = b;
    idx[k++] = c;
  }
  idx = idx.slice(0, k);
  const verts = new Float32Array(pos);
  if (idx.length > 90) {
    try {
      [idx] = MeshoptSimplifier.simplify(idx, verts, 3, Math.max(30, Math.floor(idx.length * 0.02) * 3), ERROR, ['ErrorAbsolute', 'Prune']);
    } catch {
      /* the welded original serves */
    }
  }
  // Only the corners still used.
  const used = new Map<number, number>();
  const out: number[] = [];
  for (let i = 0; i < idx.length; i++) {
    const v = idx[i]!;
    let j = used.get(v);
    if (j === undefined) {
      j = used.size;
      used.set(v, j);
      out.push(verts[v * 3]!, verts[v * 3 + 1]!, verts[v * 3 + 2]!);
    }
    idx[i] = j;
  }
  return idx.length ? { pos: new Float32Array(out), idx } : null;
}

type Section = Track['sections'][number];
type Layout = Section['layout'];

export class LeanShadows {
  readonly root = new THREE.Group();
  /** On: sections cast through stand-ins; off: through their own meshes (High, Ultra). */
  private on = false;
  /** Do the leaves cast (alpha-tested, a call a section)? */
  private leaves = true;
  private outlines = new Map<string, Outline | null>();
  private solids = new Map<Layout, Outline | null>();
  private mesh: THREE.Mesh;
  private own = new WeakMap<object, THREE.Mesh[]>();
  private state = new WeakMap<object, number>();
  private epoch = 1;
  private ready = false;

  constructor(
    private kit: Kit,
    private track: Track,
    private at: () => number,
    light: THREE.DirectionalLight,
    private debris: THREE.Object3D,
  ) {
    this.root.name = 'leanShadows';
    this.root.visible = false;
    this.root.matrixAutoUpdate = false;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
    g.setIndex(new THREE.BufferAttribute(new Uint16Array(0), 1));
    g.setDrawRange(0, 0);
    this.mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial());
    this.mesh.name = 'shadowOutline';
    this.mesh.castShadow = true;
    this.mesh.frustumCulled = false;
    this.mesh.onAfterShadow = () => {
      this.root.visible = false;
    };
    this.root.add(this.mesh);
    void MeshoptSimplifier.ready.then(() => (this.ready = true)).catch(() => {});
    const shadow = light.shadow;
    const update = shadow.updateMatrices.bind(shadow);
    shadow.updateMatrices = (l: THREE.Light) => {
      update(l);
      this.root.visible = this.on;
    };
  }

  set(on: boolean, leaves: boolean): void {
    if (on === this.on && leaves === this.leaves) return;
    this.on = on;
    this.leaves = leaves;
    this.epoch++;
    // (The piers under the way stand in the floor's own shade.)
    for (const m of this.track['under']['meshes'].values()) m.castShadow = !on;
  }

  /**
   * The runner's shadow from a coarser set of triangles over his own (skinned) vertices: they follow
   * his index buffer, and only the shadow pass draws them.
   */
  addFigure(root: THREE.Object3D): void {
    if (!this.ready) return;
    root.traverse((o) => {
      const m = o as THREE.SkinnedMesh;
      const g = m.geometry;
      if (!m.isSkinnedMesh || !m.castShadow || !g.index || g.groups.length || g.index.count < 6000 || g.drawRange.start !== 0 || Number.isFinite(g.drawRange.count)) return;
      const p = g.getAttribute('position');
      const pos = new Float32Array(p.count * 3);
      for (let i = 0; i < p.count; i++) pos.set([p.getX(i), p.getY(i), p.getZ(i)], i * 3);
      const full = g.index.count;
      const src = new Uint32Array(g.index.array);
      if (!g.boundingBox) g.computeBoundingBox();
      // (The mesh's own units: the outline's tolerance is given in metres of a 1.8 m figure.)
      const size = this.tmp.copy(g.boundingBox!.max).sub(g.boundingBox!.min);
      const err = (RUNNER_ERROR * Math.max(size.x, size.y, size.z)) / 1.8;
      let low: Uint32Array;
      try {
        [low] = MeshoptSimplifier.simplify(src, pos, 3, Math.floor(full * 0.05) * 3, err, ['ErrorAbsolute', 'Prune']);
      } catch {
        return;
      }
      if (low.length > full * 0.7) return;
      const idx = p.count > 65535 ? new Uint32Array(full + low.length) : new Uint16Array(full + low.length);
      idx.set(src);
      idx.set(low, full);
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      g.setDrawRange(0, full);
      m.onBeforeShadow = () => {
        if (this.on) g.setDrawRange(full, low.length);
      };
      m.onAfterShadow = () => g.setDrawRange(0, full);
    });
  }

  /** Every simplified outline a section can need (at load, so none is made mid-run). */
  warm(): void {
    if (!this.ready) return;
    for (const vs of this.track['variants'].values()) for (const v of vs) for (const p of v.layout.props) if (this.casts(p.piece, p.m)) this.outline(p.piece);
  }

  private tmp = new THREE.Vector3();
  private casts(piece: string, m: THREE.Matrix4): boolean {
    const mat = this.kit.matOf.get(piece);
    if (!mat || mat === 'leaf' || mat === 'flora' || mat === 'foam') return false;
    return propZone(piece, this.tmp.setFromMatrixPosition(m)) === 'near';
  }

  private outline(piece: string): Outline | null {
    let o = this.outlines.get(piece);
    if (o === undefined) {
      const g = this.kit.geo.get(piece);
      o = g ? outlineOf(g) : null;
      this.outlines.set(piece, o);
    }
    return o;
  }

  private build(layout: Layout): Outline | null {
    const parts: [Outline, THREE.Matrix4][] = [];
    let nv = 0, ni = 0;
    for (const p of layout.props) {
      if (!this.casts(p.piece, p.m)) continue;
      const o = this.outline(p.piece);
      if (!o) continue;
      parts.push([o, p.m]);
      nv += o.pos.length;
      ni += o.idx.length;
    }
    if (!ni) return null;
    const pos = new Float32Array(nv);
    const idx = new Uint32Array(ni);
    let v = 0, i = 0;
    for (const [o, m] of parts) {
      const e = m.elements;
      const base = v / 3;
      for (let k = 0; k < o.pos.length; k += 3) {
        const x = o.pos[k]!, y = o.pos[k + 1]!, z = o.pos[k + 2]!;
        pos[v++] = e[0]! * x + e[4]! * y + e[8]! * z + e[12]!;
        pos[v++] = e[1]! * x + e[5]! * y + e[9]! * z + e[13]!;
        pos[v++] = e[2]! * x + e[6]! * y + e[10]! * z + e[14]!;
      }
      // (A mirrored placement turns its faces inside out: wind them back.)
      const flip = m.determinant() < 0;
      for (let k = 0; k < o.idx.length; k += 3) {
        const a = base + o.idx[k]!, b = base + o.idx[k + (flip ? 2 : 1)]!, c = base + o.idx[k + (flip ? 1 : 2)]!;
        // What stands wholly below the paving shades only footings and the (unshadowed) water.
        if (pos[a * 3 + 1]! < FLOOR && pos[b * 3 + 1]! < FLOOR && pos[c * 3 + 1]! < FLOOR) continue;
        idx[i++] = a;
        idx[i++] = b;
        idx[i++] = c;
      }
    }
    return i ? { pos, idx: idx.slice(0, i) } : null;
  }

  /** Before each frame is drawn: the stand-in of the sections round him; the sections' own meshes as the tier says. */
  update(): void {
    this.root.visible = false;
    if (this.on && !this.ready) return;
    if (this.on) {
      // Fragments no bigger than a fist-sized blur in this map cast nothing (a call each).
      for (const c of this.debris.children as THREE.Mesh[]) {
        if (c.castShadow && (c.geometry.boundingSphere?.radius ?? 1) * Math.max(c.scale.x, c.scale.y, c.scale.z) < SPECK) c.castShadow = false;
      }
    }
    const s = this.at();
    let n = 0, same = true;
    for (const sec of this.track.sections) {
      if (this.state.get(sec) !== this.epoch) this.own_(sec);
      if (!this.on || sec.s0 > s + AHEAD || sec.s0 + sec.len < s - BEHIND) continue;
      if (this.laid[n] !== sec) ((this.laid[n] = sec), (same = false));
      n++;
    }
    if (same && n === this.laid.length) return;
    this.laid.length = n;
    this.lay();
  }

  private laid: Section[] = [];

  private lay(): void {
    const { geometry: g } = this.mesh;
    let pos = g.getAttribute('position') as THREE.BufferAttribute, idx = g.index!;
    let v = 0, i = 0;
    for (const sec of this.laid) {
      const layout = sec.variant.layout;
      let o = this.solids.get(layout);
      if (o === undefined) {
        // (A layout made for one corner of one world does not come back: the oldest go.)
        if (this.solids.size >= 160) this.solids.delete(this.solids.keys().next().value!);
        this.solids.set(layout, (o = this.build(layout)));
      }
      if (!o) continue;
      const nv = o.pos.length / 3;
      if (v + nv > 65535) break;
      if (v + nv > pos.count || i + o.idx.length > idx.count) {
        // Room to grow: a new, larger pair of buffers, the old one freed.
        const p2 = new THREE.BufferAttribute(new Float32Array(Math.min(65535, Math.ceil((v + nv) * 1.5)) * 3), 3).setUsage(THREE.DynamicDrawUsage);
        const i2 = new THREE.BufferAttribute(new Uint16Array(Math.ceil((i + o.idx.length) * 1.5)), 1).setUsage(THREE.DynamicDrawUsage);
        (p2.array as Float32Array).set((pos.array as Float32Array).subarray(0, v * 3));
        (i2.array as Uint16Array).set((idx.array as Uint16Array).subarray(0, i));
        g.dispose();
        g.setAttribute('position', (pos = p2));
        g.setIndex((idx = i2));
      }
      const e = sec.root.matrixWorld.elements;
      const pa = pos.array as Float32Array, ia = idx.array as Uint16Array;
      for (let k = 0, w = v * 3; k < o.pos.length; k += 3) {
        const x = o.pos[k]!, y = o.pos[k + 1]!, z = o.pos[k + 2]!;
        pa[w++] = e[0]! * x + e[4]! * y + e[8]! * z + e[12]!;
        pa[w++] = e[1]! * x + e[5]! * y + e[9]! * z + e[13]!;
        pa[w++] = e[2]! * x + e[6]! * y + e[10]! * z + e[14]!;
      }
      // (A mirrored section turns its faces inside out too.)
      const f = sec.root.matrixWorld.determinant() < 0 ? 1 : 0;
      for (let k = 0; k < o.idx.length; k += 3) {
        ia[i++] = v + o.idx[k]!;
        ia[i++] = v + o.idx[k + 1 + f]!;
        ia[i++] = v + o.idx[k + 2 - f]!;
      }
      v += nv;
    }
    pos.clearUpdateRanges();
    pos.addUpdateRange(0, v * 3);
    pos.needsUpdate = true;
    idx.clearUpdateRanges();
    idx.addUpdateRange(0, i);
    idx.needsUpdate = true;
    g.setDrawRange(0, i);
  }

  /** The section's own near meshes cast, or (lean) only its leaves. */
  private own_(sec: Section): void {
    let list = this.own.get(sec);
    if (!list) this.own.set(sec, (list = (sec.root.children as THREE.Mesh[]).filter((m) => m.isMesh && m.castShadow)));
    for (const m of list) m.castShadow = !this.on || (this.leaves && m.name.startsWith('leaf|'));
    this.state.set(sec, this.epoch);
  }
}
