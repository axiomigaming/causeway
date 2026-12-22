import * as THREE from 'three';
import type { Kit } from './assets';
import { frameMatrix, type Path } from './path';
import { PATH_HALF } from './sections';
import { lensKeepClone, lensKeepDepth } from './caustics';

/**
 * Round 11: obstacle props for the obstacle director (FX). The world owns their geometry; the director
 * decides when (from the current multiplier, never the fall point), places them on the route with
 * Track.spawnObstacle and animates them (a trunk crashing down, a lintel dropping, a column rolling in).
 *
 * Each obstacle is a group at the route frame of its arc length `s` (local x across the path, +y up,
 * −z along the run), built from kit pieces. Its children are separate meshes, so they can be animated
 * one by one; `rest` holds each child's resting matrix.
 *
 *   log     a fallen jungle trunk across the way, resting on the slabs: jump it
 *   pillar  a toppled stone column across the way: jump it
 *   beam    a stone lintel fallen onto two broken posts at the parapets: slide under it
 *   bough   a whole tree trunk leaning across from one parapet to the other: slide under it
 */
export type ObstacleKind = 'log' | 'pillar' | 'beam' | 'bough';

export interface Obstacle {
  kind: ObstacleKind;
  /** Arc length of its centre line. */
  s: number;
  /** What the runner must do: clear its top (jump) or pass under its underside (slide). */
  action: 'jump' | 'slide';
  /** Height above the path of its top (jump) or of its underside over the path (slide), m. */
  clearance: number;
  /** Arc-length span it occupies along the route. */
  sNear: number;
  sFar: number;
  root: THREE.Group;
  /** The children's resting local matrices (for the director's animations to return to). */
  rest: THREE.Matrix4[];
}


const _v = new THREE.Vector3();
const _c = new THREE.Vector3();
const _e = new THREE.Vector3();

/**
 * World round 30 (the coordinator: on desktop the cleared log passed under the lens as a band 23 % of
 * the frame's height, 21 % on a phone; the chase already rides 2.3 m over its top). Two things:
 *  - the trunk is laid at 0.75 of its modelled girth (Ø 0.84 m -> 0.63 m, its top 0.58 m: still a trunk
 *    to vault, knee high on him), its length as modelled; the jump clip clears it by more. (Not thinner:
 *    the desktop chase rides min(5 x its top, its top + 2.3 m) over the way (game.ts): below a 0.575 m top
 *    the lens comes down with it and the log is no smaller in the frame.)
 *  - once he is past it, the log fades out as it nears the lens (blended, see caustics.ts
 *    patchLensKeep), its shadow with it: gone by the time it would fill the frame's foot. Its fern,
 *    which grows from the slabs, and every other piece stay.
 */
export const LOG_GIRTH = 0.75;
/** The trunk's underside in log_fallen_0 (y, m): it stays on the slabs when the girth is scaled. */
const LOG_FOOT = -0.05;
/**
 * The fade (opacity 1 - behind * near): `behind` eases in with the route's arc length past the log's
 * centre line (m: the runner's root rides it; his body, carried ahead by the leap, has his trailing foot
 * over the log 0.8 m short of it and is clear of it 0.6 m short, see review/world30 stills), `near` as
 * the log's centre comes within reach of the lens (m). (Measured: from the desktop chase the log is
 * 3.6-3.9 m from the lens as he clears it and peaked at the frame's foot 0.5-0.7 m past it at 2.9 m;
 * from a phone's, 2.6-3.1 and 2.0-2.3 m. It leaves the frame ~2 m past.)
 */
export const LOG_FADE = { behind: [-0.8, 0.2] as const, near: [5.0, 3.8] as const };
/**
 * World round 31 (the coordinator: on a phone the slide's lintel stood at 27-29 % of the frame's height
 * over his head and across the multiplier). The lens ducks under it with him, so only the piece itself can
 * give the room back: its depth 0.77 m -> 0.45 m (the carved face at 0.6, the broken cornice on top at
 * half: see slimLintel), its breadth along the route 0.93 -> 0.65 m (its underside, seen from below), its
 * jambs slimmer, nothing hanging from it over the way, and its underside 1.32 -> 1.52 m up: still
 * under a running man's chin (the slide clears 1.05 m). The height to pass under that the director and the
 * lens are given stays at LINTEL_PASS, as does its span along the route: the slide's window is as it was,
 * and the 20 cm go to the gap over the lens.
 */
export const LINTEL_Y = 1.52;
export const LINTEL_PASS = 1.32;
const LINTEL_FACE = 0.62;
const slimY = (y: number) => (y <= LINTEL_FACE ? y * 0.6 : LINTEL_FACE * 0.6 + (y - LINTEL_FACE) * 0.5);
export const LINTEL_DEPTH = slimY(0.77);
const smooth = (x: number, a: number, b: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export class Obstacles {
  readonly list: Obstacle[] = [];
  private readonly bounds = new Map<string, THREE.Box3>();
  /** The members laid by the current spawn (centre height, thickness, tilt). */
  private readonly laid: { y: number; thick: number; tilt: number }[] = [];

  constructor(
    private readonly kit: Kit,
    private readonly parent: THREE.Object3D,
    private readonly path: Path,
  ) {}

  private box(piece: string): THREE.Box3 | null {
    let b = this.bounds.get(piece);
    if (!b) {
      const g = this.kit.geo.get(piece);
      if (!g) return null;
      if (!g.boundingBox) g.computeBoundingBox();
      b = g.boundingBox!.clone();
      this.bounds.set(piece, b);
    }
    return b;
  }

  /** beam_lintel_0 at LINTEL_DEPTH: its carved face and its cornice each drawn in by their own share. */
  private slim: THREE.BufferGeometry | null = null;
  private slimLintel(): THREE.BufferGeometry {
    if (!this.slim) {
      const g = this.kit.geo.get('beam_lintel_0')!.clone();
      const pos = g.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) pos.setY(i, slimY(pos.getY(i)));
      this.slim = g;
    }
    return this.slim;
  }

  /** A kit piece as its own mesh, its long axis (`axis` of its geometry) laid along local x. */
  private lay(root: THREE.Group, piece: string, axis: 'x' | 'y' | 'z', length: number, thick: number, at: THREE.Vector3, tilt = 0, spin = 0, flip = false): THREE.Mesh | null {
    const g = this.kit.geo.get(piece);
    const b = this.box(piece);
    if (!g || !b) return null;
    const size = b.getSize(new THREE.Vector3());
    const centre = b.getCenter(new THREE.Vector3());
    const L = size[axis];
    const T = Math.max(axis === 'x' ? Math.max(size.y, size.z) : axis === 'y' ? Math.max(size.x, size.z) : Math.max(size.x, size.y), 1e-3);
    const sl = length / Math.max(L, 1e-3);
    const st = thick / T;
    const scale = new THREE.Vector3(st, st, st);
    scale[axis] = sl;
    // Rotate the long axis onto x, then tilt about z (one end up) and spin about it (vary the face).
    const q = new THREE.Quaternion();
    // (`flip`: the piece's +y end toward −x.)
    if (axis === 'y') q.setFromAxisAngle(new THREE.Vector3(0, 0, 1), flip ? Math.PI / 2 : -Math.PI / 2);
    else if (axis === 'z') q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const qa = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), spin);
    const qt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), tilt);
    const rot = qt.multiply(qa).multiply(q);
    const m = new THREE.Matrix4().compose(new THREE.Vector3(), rot, scale);
    // Centre the piece's bounds on `at`.
    const c = centre.clone().applyMatrix4(m);
    m.setPosition(at.x - c.x, at.y - c.y, at.z - c.z);
    const mesh = this.mesh(piece, g, m);
    mesh.receiveShadow = true;
    root.add(mesh);
    this.laid.push({ y: at.y, thick, tilt });
    return mesh;
  }

  private piece(root: THREE.Group, piece: string, x: number, y: number, z: number, rotY = 0, s: number | [number, number, number] = 1): THREE.Mesh | null {
    const g = this.kit.geo.get(piece);
    if (!g) return null;
    const sc = typeof s === 'number' ? new THREE.Vector3(s, s, s) : new THREE.Vector3(...s);
    const m = new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotY), sc);
    const mesh = this.mesh(piece, g, m);
    root.add(mesh);
    return mesh;
  }

  /**
   * World round 28: a jamb under an overhead member at `x` across the way — the kit's whole square pier
   * (pillar_0: dressed courses, a flat top), squared to the member (a quarter turn and a hair of
   * jitter), standing on the way's edge and rising until its top meets the member's underside over its
   * footprint. Its foot runs on down past the deck (into the water or the ground, where it is never
   * seen). Not part of the gameplay envelope (`laid`).
   */
  private bearer(root: THREE.Group, member: THREE.Mesh | null, x: number, rnd: number): void {
    const piece = ['pillar_0', 'pillar_1', 'pillar_2'].find((p) => this.kit.geo.has(p));
    const b = piece ? this.box(piece) : null;
    if (!member || !piece || !b) return;
    const sc = 0.66;
    const half = 0.5 * Math.max(b.max.x - b.min.x, b.max.z - b.min.z) * sc * 0.75;
    const pos = member.geometry.getAttribute('position') as THREE.BufferAttribute;
    // The member's underside over the pier's top (widened until it finds the member's vertices).
    let under = Infinity;
    for (let w = half; under === Infinity && w < 3; w += 0.4)
      for (let i = 0; i < pos.count; i++) {
        const vx = pos.getX(i);
        if (Math.abs(vx - x) <= w && Math.abs(pos.getZ(i)) <= half + 0.1) under = Math.min(under, pos.getY(i));
      }
    if (!Number.isFinite(under)) return;
    const turn = Math.floor(rnd * 4) * (Math.PI / 2) + (rnd * 4 - Math.floor(rnd * 4) - 0.5) * 0.08;
    // (1 cm into the member: contact, not a hairline of sky between them.)
    this.piece(root, piece, x, under + 0.01 - b.max.y, 0, turn, [sc, 1, sc]);
  }

  /**
   * The placement is baked into a copy of the geometry (as the sections' merged props are; the kit's
   * patched materials drew nothing under a rotated, non-uniformly scaled model matrix), so every
   * child rests at the identity. userData.centre is its centre in the obstacle's frame: the pivot to
   * rotate it about when animating.
   */
  private mesh(piece: string, g: THREE.BufferGeometry, m: THREE.Matrix4): THREE.Mesh {
    const gg = g.clone().applyMatrix4(m);
    gg.computeBoundingBox();
    gg.computeBoundingSphere();
    const mesh = new THREE.Mesh(gg, this.kit.mat.get(this.kit.matOf.get(piece) ?? '') ?? undefined);
    mesh.name = `obstacle|${piece}`;
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = true;
    mesh.userData.centre = gg.boundingBox!.getCenter(new THREE.Vector3());
    return mesh;
  }

  /** The runner's arc length (Track.update feeds it every frame): what the log's fade is measured from. */
  private runS = 0;
  follow(s: number): void {
    this.runS = s;
  }

  /**
   * The programs a fading piece needs (its blended material's), on a mesh that is never drawn: the game
   * compiles every material in the scene while it loads, so the first log does not hitch.
   */
  private warm: THREE.Mesh | null = null;
  private warmFade(): void {
    const base = this.kit.mat.get(this.kit.matOf.get('log_fallen_0') ?? '');
    const g = this.kit.geo.get('log_fallen_0');
    if (this.warm || !g || !base?.userData.lensKeepPatched) return;
    this.warm = new THREE.Mesh(g, lensKeepClone(base));
    this.warm.name = 'obstacle_warm';
    this.warm.visible = false;
    this.parent.add(this.warm);
  }

  /**
   * World rounds 30-31: the mesh draws with its own clone of its material, whose opacity is set from the
   * lens just before each draw (LOG_FADE), and throws a shadow that thins with it.
   */
  private lensFade(mesh: THREE.Mesh, sAt: number): void {
    const base = mesh.material as THREE.Material;
    if (!base?.userData.lensKeepPatched) return;
    const mat = lensKeepClone(base);
    const keep = mat.userData.lensKeep as { value: number };
    mesh.material = mat;
    mesh.userData.ownMaterial = true;
    const depth = lensKeepDepth(keep, new THREE.Vector2(LOG_FOOT, (mesh.userData.centre as THREE.Vector3).z));
    mesh.customDepthMaterial = depth;
    const set = (camera: THREE.Camera) => {
      const behind = smooth(this.runS - sAt, LOG_FADE.behind[0], LOG_FADE.behind[1]);
      if (behind <= 0) {
        keep.value = 1;
        return;
      }
      _c.copy(mesh.userData.centre as THREE.Vector3).applyMatrix4(mesh.matrixWorld);
      const d = _c.distanceTo(_e.setFromMatrixPosition(camera.matrixWorld));
      keep.value = 1 - behind * smooth(d, LOG_FADE.near[0], LOG_FADE.near[1]);
    };
    mesh.onBeforeRender = (_r, _s, camera) => set(camera);
    // (The shadow pass runs first; it is handed the frame's own camera.)
    mesh.onBeforeShadow = (_r, _o, camera) => set(camera);
  }

  /** Place an obstacle across the route at arc length `s`. `seed` varies its dressing (cosmetic). */
  spawn(kind: ObstacleKind, s: number, seed = 0): Obstacle {
    const root = new THREE.Group();
    root.name = `obstacle_${kind}`;
    const f = this.path.sample(s);
    root.matrixAutoUpdate = false;
    root.matrix.copy(frameMatrix(f));
    root.matrixWorldNeedsUpdate = true;
    const r = (k: number) => {
      const x = Math.sin((seed + 1) * 12.9898 + k * 78.233) * 43758.5453;
      return x - Math.floor(x);
    };
    const W = 2 * (PATH_HALF + 0.9);
    let action: Obstacle['action'] = 'jump';
    switch (kind) {
      case 'log': {
        // The fallen trunk (log_fallen_0: Ø 0.84 m as modelled, 7.6 m, lying across; laid at LOG_GIRTH of
        // its girth, its underside kept on the slabs), ferns sprouting by it.
        const k = LOG_GIRTH;
        const atGirth = (y: number) => LOG_FOOT + (y - LOG_FOOT) * k;
        if (this.kit.geo.has('log_fallen_0')) {
          const log = this.piece(root, 'log_fallen_0', 0, LOG_FOOT * (1 - k), 0, r(1) < 0.5 ? 0 : Math.PI, [1, k, k]);
          if (log) this.lensFade(log, s);
          this.laid.push({ y: atGirth(0.37), thick: 0.84 * k, tilt: 0 });
        } else this.lay(root, 'jungle_0_trunk', 'y', W + 1.4, 0.75, _v.set(0, 0.33, 0), (r(1) - 0.5) * 0.06, r(2) * 6.28);
        this.piece(root, `fern_${r(3) < 0.5 ? 0 : 1}`, -PATH_HALF + 0.3, 0, 0.5, r(4) * 6.28, 0.7);
        // (World round 31: no moss cushion laid on the log: the trunk's own bark is mossy on top, and the
        // cushion was left hanging in the air when the log faded.)
        break;
      }
      case 'pillar': {
        // A toppled column, drums askew, rubble where it broke.
        if (this.kit.geo.has('pillar_topple_0')) this.lay(root, 'pillar_topple_0', 'y', W - 0.6, 0.95, _v.set(0, 0.45, 0), (r(2) - 0.5) * 0.04, Math.PI / 2 + (r(3) - 0.5) * 0.3);
        else this.lay(root, r(1) < 0.5 ? 'column_fallen_0' : 'column_fallen_1', 'z', W + 0.6, 0.85, _v.set(0, 0.38, 0), (r(2) - 0.5) * 0.05, r(3) * 6.28);
        this.piece(root, `rubble_${Math.floor(r(4) * 4)}`, PATH_HALF * 0.6, 0, -1.1, r(5) * 6.28, 0.7);
        break;
      }
      case 'beam': {
        // A cracked lintel still lying on its two jambs at the parapets: 1.5 m under it.
        action = 'slide';
        let member: THREE.Mesh | null;
        if (this.kit.geo.has('beam_lintel_0')) {
          // The carved lintel (beam_lintel_0, 0.77 m deep with its cornice, underside at its origin) across
          // the posts, slimmed to LINTEL_DEPTH.
          const tilt = (r(4) - 0.5) * 0.06;
          const m = new THREE.Matrix4().compose(new THREE.Vector3(0, LINTEL_Y, 0), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), tilt), new THREE.Vector3(1, 1, 0.7));
          member = this.mesh('beam_lintel_0', this.slimLintel(), m);
          // (The director drops it, about this centre, until the centre is 0.4 m up: the centre a lintel of
          // the modelled depth would have, so the slim one also comes to rest on the slabs.)
          (member.userData.centre as THREE.Vector3).y += 0.4 - LINTEL_DEPTH / 2;
          root.add(member);
          // (The height to pass under, not the piece's own underside: see LINTEL_Y.)
          this.laid.push({ y: LINTEL_PASS + LINTEL_DEPTH / 2, thick: LINTEL_DEPTH, tilt });
        } else member = this.lay(root, 'column_fallen_1', 'z', W + 0.8, 0.5, _v.set(0, LINTEL_Y + 0.25, 0), (r(4) - 0.5) * 0.08, r(5) * 6.28);
        // (World round 28, the critic: a statue held one end, the other hung well above a squat stump
        // under it. The jambs are whole piers standing on the way's edge up to the lintel's underside,
        // squared to it, so each end visibly bears on one.)
        for (const sd of [-1, 1]) this.bearer(root, member, sd * (PATH_HALF + 0.45), r(1 + sd));
        break;
      }
      case 'bough': {
        // A whole trunk fallen across the way and caught on two ruined piers at the parapets, leaning:
        // 1.3 m under its low side, its crown spilling over the far parapet.
        action = 'slide';
        const side = r(1) < 0.5 ? -1 : 1;
        const tilt = side * 0.16;
        // (Its crown end on the crown's side: on the left its root flare lay under the leaves.)
        const trunk = this.lay(root, 'jungle_1_trunk', 'y', W + 3, 0.56, _v.set(0, 1.93, 0), tilt, r(2) * 6.28, side < 0);
        // (World round 28: it lay on nothing — both ends in the air past the parapets.)
        for (const sd of [-1, 1]) this.bearer(root, trunk, sd * (PATH_HALF + 0.45), r(6 + sd));
        this.piece(root, `bush_${Math.floor(r(3) * 4)}`, side * (PATH_HALF + 2.2), 2.4, 0, r(4) * 6.28, 1.1);
        break;
      }
    }
    // Clearance over the walkable width (|x| < PATH_HALF), from the laid pieces' centre lines: a
    // tilted member is highest/lowest at the path's edge.
    let top = 0;
    let under = Infinity;
    let half = 0.4;
    for (const l of this.laid) {
      const rise = Math.abs(Math.sin(l.tilt)) * PATH_HALF;
      const r = l.thick / 2 / Math.max(Math.cos(l.tilt), 0.5);
      top = Math.max(top, l.y + rise + r);
      under = Math.min(under, l.y - rise - r);
      half = Math.max(half, l.thick / 2);
    }
    this.laid.length = 0;
    const zMin = -half - 0.1;
    const zMax = half + 0.1;
    const o: Obstacle = {
      kind,
      s,
      action,
      clearance: action === 'jump' ? top : Number.isFinite(under) ? under : 1.2,
      sNear: s - zMax,
      sFar: s - zMin,
      root,
      rest: (root.children as THREE.Mesh[]).map((c) => c.matrix.clone()),
    };
    this.parent.add(root);
    this.list.push(o);
    return o;
  }

  remove(o: Obstacle): void {
    const i = this.list.indexOf(o);
    if (i >= 0) this.list.splice(i, 1);
    this.parent.remove(o.root);
    for (const c of o.root.children as THREE.Mesh[]) {
      c.geometry.dispose();
      if (c.userData.ownMaterial) (c.material as THREE.Material).dispose();
      c.customDepthMaterial?.dispose();
    }
  }

  /** Drop the ones the run has left behind. */
  trim(s: number): void {
    for (const o of [...this.list]) if (o.sFar < s - 30) this.remove(o);
  }

  clear(): void {
    for (const o of [...this.list]) this.remove(o);
    this.warmFade();
  }

  /** Obstacles overlapping [sFrom, sTo]. */
  within(sFrom: number, sTo: number): Obstacle[] {
    return this.list.filter((o) => o.sFar > sFrom && o.sNear < sTo);
  }
}

