import * as THREE from 'three';
import { isWaterPiece, type Layout } from './sections';

/**
 * What hangs, hangs from something. The curtains of vine, the spills of leaves and the hanging roots are placed at a height rolled for
 * the wall they dress, but the walls are ragged: a third of them began 0.7 to 1.8 m up in the air over a
 * broken stretch, strands standing against the sky like weed in water. Each is measured against the pieces
 * round it, on the kit's own geometry, and let down onto the crest that carries it; one with nothing to
 * hang from is dropped. (No draw is made from the layout's stream: everything else stays where it was.)
 */
const HANGER = /^(vines_|spill_|roots_)/;
/** (Roots laid down lie on the ground: only the upright ones hang.) */
export const hangs = (piece: string, m: THREE.Matrix4) => HANGER.test(piece) && (!piece.startsWith('roots_') || m.elements[5]! > 0.5);
/** Pieces that carry no hanging plant: the plants themselves, loose stones, what lies on the water. */
const FRAIL = /^(grass_|fern_|moss_|bush_|banana_|shrub_mass_|lily_|foam|scatter_|rubble_|vines_|spill_|roots_|.*_ivy$|.*_veg$)/;
/** Cell size, how far a strand's root may be from the stone under it, the slack in height (m). */
const CELL = 0.25;
const REACH = 0.5;
const SLACK = 0.12;
/** The furthest one is let down (m), and the share of its strands that may stay without a hold. */
const DROP_MAX = 2.2;
const LOOSE = 0.12;

/** For each strand of a hanger (a 0.25 m cell reaching its top two fifths): how far its root stands over its hold. */
export function strandGaps(layout: Layout, k: number, points: (piece: string) => Float32Array | undefined): number[] {
  const pl = layout.props[k]!;
  const pts = points(pl.piece);
  if (!pts || pts.length < 200) return []; // (A stand-in kit of boxes, in the tests: nothing to measure.)
  const p = place(pts, pl.m);
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = 1; i < p.length; i += 3) {
    hi = Math.max(hi, p[i]!);
    lo = Math.min(lo, p[i]!);
  }
  const roots = new Map<string, [number, number, number]>();
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    const y = p[i + 1]!;
    if (y < hi - 0.4 * (hi - lo)) continue;
    const x = p[i]!, z = p[i + 2]!;
    const key = `${Math.round(x / CELL)},${Math.round(z / CELL)}`;
    const c = roots.get(key);
    if (!c || y > c[1]) roots.set(key, [x, y, z]);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    z0 = Math.min(z0, z);
    z1 = Math.max(z1, z);
  }
  // The highest stone near each root.
  const list = [...roots.values()];
  const hold = list.map(() => -Infinity);
  const see = (piece: string, m: THREE.Matrix4) => {
    const g = points(piece);
    if (!g) return;
    const r = reachOf(g) * m.getMaxScaleOnAxis() + REACH;
    const e = m.elements;
    if (e[12]! < x0 - r || e[12]! > x1 + r || e[14]! < z0 - r || e[14]! > z1 + r) return;
    const q = place(g, m);
    for (let i = 0; i < q.length; i += 3) {
      const x = q[i]!, z = q[i + 2]!;
      if (x < x0 - REACH || x > x1 + REACH || z < z0 - REACH || z > z1 + REACH) continue;
      const y = q[i + 1]!;
      for (let j = 0; j < list.length; j++) {
        const c = list[j]!;
        if (y > hold[j]! && (c[0] - x) ** 2 + (c[2] - z) ** 2 < REACH * REACH) hold[j] = y;
      }
    }
  };
  for (const t of layout.tiles) see(t.piece, t.m);
  for (const o of layout.props) if (!FRAIL.test(o.piece) && !isWaterPiece(o.piece)) see(o.piece, o.m);
  return list.map((c, j) => Math.max(0, c[1] - hold[j]!));
}

export function settleHangers(layout: Layout, points: (piece: string) => Float32Array | undefined): void {
  const gone = new Set<number>();
  layout.props.forEach((pl, k) => {
    if (!hangs(pl.piece, pl.m)) return;
    const gaps = strandGaps(layout, k, points).sort((a, b) => a - b);
    if (!gaps.length) return;
    const drop = gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * (1 - LOOSE)))]!;
    if (drop > DROP_MAX) gone.add(k);
    else if (drop > SLACK) pl.m.elements[13]! -= drop;
  });
  if (gone.size) layout.props = layout.props.filter((_, k) => !gone.has(k));
}

function place(p: Float32Array, m: THREE.Matrix4): Float32Array {
  const e = m.elements;
  const out = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i]!, y = p[i + 1]!, z = p[i + 2]!;
    out[i] = e[0]! * x + e[4]! * y + e[8]! * z + e[12]!;
    out[i + 1] = e[1]! * x + e[5]! * y + e[9]! * z + e[13]!;
    out[i + 2] = e[2]! * x + e[6]! * y + e[10]! * z + e[14]!;
  }
  return out;
}

const reaches = new WeakMap<Float32Array, number>();
/** A piece's horizontal reach from its origin (m). */
function reachOf(p: Float32Array): number {
  let r = reaches.get(p);
  if (r === undefined) {
    r = 0;
    for (let i = 0; i < p.length; i += 3) r = Math.max(r, Math.hypot(p[i]!, p[i + 2]!));
    reaches.set(p, r);
  }
  return r;
}

/** The kit's vertices by piece, as plain positions (cached). */
export function kitPointsOf(geo: () => Map<string, THREE.BufferGeometry>): (piece: string) => Float32Array | undefined {
  const cache = new Map<string, Float32Array>();
  return (piece) => {
    let p = cache.get(piece);
    if (!p) {
      const a = geo().get(piece)?.getAttribute('position');
      if (!a) return undefined;
      p = new Float32Array(a.count * 3);
      for (let i = 0; i < a.count; i++) {
        p[i * 3] = a.getX(i);
        p[i * 3 + 1] = a.getY(i);
        p[i * 3 + 2] = a.getZ(i);
      }
      cache.set(piece, p);
    }
    return p;
  };
}
