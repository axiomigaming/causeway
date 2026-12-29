import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Rng } from '../engine/rng';
import type { Kit } from './assets';
import { Path, frameMatrix, type Frame, type Segment } from './path';
import { Obstacles, type Obstacle, type ObstacleKind } from './obstacles';
import { Landmarks } from './landmarks';
import { STONES, STYLES, type LandmarkKind, type StoneFamily, type WorldStyle } from './style';
import { PATH_HALF, TURN_R } from './sections';
import { kitPointsOf, settleHangers } from './hangers';
import { buildLayout, isLand, isWaterPiece, LAND_TYPES, nextType, THEMES, type Layout, type SectionType } from './sections';
import { makeGroundGeometry, makeGroundMaterial } from './land';
import { LOOKS, type Look } from './look';
import { foamTime, makeFoamMaterial, makeFoamRing, makeFoamStrip, patchDryClip } from './water';
import { fallFeet, makeFallsGeometry, makeWaterfallMaterial } from './waterfall';
import { compactVertices } from './compact';
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import { causticUniforms, ensureDetailMap, patchBark, patchCliff, patchLensKeep, patchNearFade, patchRock, patchWetStone, updateCaustics } from './caustics';
import { upgradeLeafMaterial } from './foliage';
import { bakeGrain, placeGrain } from './grain';
import { bakeVertices, placeBlocks } from './vertexBake';
import { makeLilyMaterial, makeMossMaterial } from './moss';
import { atmosphereUniforms, setSkyDeep, setSkyStyle } from './atmosphere';
import { qaHas, qaParam, qaWorldSeed } from './qa';
import { intensityOf } from './choreo';
import { GROWTH_PER_MS } from '../engine/config';

// QA (dev builds only): ?ruin=1 spawns the most ruined variants regardless of the multiplier.
// QA (?w=<seed>): the same world every time, whatever world came before it.
const QA_SEEDED = qaWorldSeed() !== null;
const QA_RUIN = Number(qaParam('ruin') ?? NaN);
// QA (dev builds only): ?style=<name> pins the world style.
const QA_STYLE = STYLES.findIndex((st) => st.name === qaParam('style'));
// QA: ?stone=<name> pins the stone family.
const QA_STONE = STONES.findIndex((st) => st.name === qaParam('stone'));

// QA: the world's shared uniforms, for the capture tools (to try values on a live frame).
if (qaHas('qa')) (globalThis as Record<string, unknown>).__worldU = { causticUniforms, atmosphereUniforms };

/**
 * A prop's merge zone (see mergeProps): 'near' stays with the path when stairs lower a section; every
 * other zone but 'grit' follows the water. Exported for the world checks (a section a flight down).
 *
 * World round 28 (the critic: a piece hanging in mid-air over the water): 'wnear' — near the way but
 * off it, out in the water and laid relative to the water (an islet's rock, the palm, pier or stele on
 * it, a guardian standing in the river). It casts shadows like the near props and follows the water
 * like the far ones. Before, a flight down, the islet rocks sank with the path while the shrub masses
 * and bananas on them (far: they throw no shadow) rose to the water: 0.5–1 m of air under each.
 */
export function propZone(piece: string, p: THREE.Vector3): 'lily' | 'water' | 'grit' | 'far' | 'near' | 'wnear' {
  return piece.startsWith('lily_')
    ? 'lily'
    : isWaterPiece(piece)
      ? 'water'
      : piece.startsWith('scatter_')
        ? 'grit'
        : piece.startsWith('jungle_bank') || (/^(shrub_mass|banana)/.test(piece) && p.y < -1.5)
          ? 'far'
          : Math.abs(p.x) > 7.5
            ? 'far'
            : Math.abs(p.x) > PATH_HALF + 2 && p.y < WATER_REL + 0.8
              ? 'wnear'
              : 'near';
}

/** World round 28: the world's stone family and sky into the shared uniforms (no recompile). */
function applyWorldStone(stone: StoneFamily, style: WorldStyle): void {
  causticUniforms.uStoneFamily.value.set(stone.colour[0], stone.colour[1], stone.colour[2], stone.k);
  const r = stone.rich;
  causticUniforms.uStoneRich.value.set(r?.contrast ?? 0, r?.lichen ?? 0, r?.moss ?? 0, r?.wet ?? 0);
  setSkyStyle(style.sky);
}
/** World round 13: sections that make an open approach to a landmark (water in view, low or no walls). */
const OPEN_APPROACH: SectionType[] = ['bridge', 'stepping', 'boardwalk', 'plaza', 'corridor', 'ruins', 'sunken'];
const QA_OBS = (qaParam('obs') ?? '').split(',').filter(Boolean);

/**
 * World round 17: world generation is a pure function of the seed. Nothing the route builder reads may
 * depend on the clock, the frame rate, the quality tier or the live multiplier:
 * - a section's crescendo (biome, ruin) comes from where it stands on the route — the multiplier a
 *   nominal run has when it gets there — not from the live multiplier when it happened to be built;
 * - corner clearance looks only at scenery that is still standing however the runner got there (not at
 *   what the despawn behind him, which follows frame timing, happens to have kept), measured on the
 *   full-density layouts (a tier, or the quality governor stepping down, must not change the route),
 *   over a fixed probe length (not the tier's view distance);
 * - variants are spread by how often this world has used them, not by how many happen to be standing.
 */
/** Nominal speed used by genIntensity (exported for the test that keeps it equal to speedOf). */
export const GEN_SPEED = (i: number): number => Math.max(6.5, 5.0 + 7.6 * Math.pow(i, 0.85));
/** The nominal run's intensity when it reaches route distance `d` (m from the start line). */
export const genIntensity = (() => {
  // Speed as render/game.ts speedOf (a test keeps them equal), reached at 6 m/s² as the game does.
  const speed = GEN_SPEED;
  const table: number[] = []; // intensity at every 5 m
  let t = 0, s = 0, v = 0;
  const dt = 0.02;
  while (table.length < 1200 && t < 600) {
    const i = intensityOf(Math.exp(GROWTH_PER_MS * t * 1000));
    while (table.length * 5 <= s) table.push(i);
    const target = speed(i);
    v += Math.sign(target - v) * Math.min(Math.abs(target - v), 6 * dt);
    s += v * dt;
    t += dt;
  }
  return (d: number) => table[Math.max(0, Math.min(table.length - 1, Math.floor(d / 5)))]!;
})();
/**
 * World round 23: land cadence, in nominal run seconds. Land is due LAND_DUE s after the last land
 * section; the first comes LAND_FIRST s into the run. (A landmark's open run-up is staged only straight
 * after land: see maybeLandmark.)
 */
const LAND_DUE = 7.5;
/** Sections whose sides are closed by rock or walls (they neither count toward LAND_DUE nor reset it). */
export const WALLED: SectionType[] = ['gorge', 'tunnel', 'tall', 'cliff', 'ledge'];
const LAND_FIRST = 3;
/**
 * World round 23: masonry, rock and statue meshes of a section that starts more than LOD_AT m ahead
 * are drawn simplified (meshoptimizer, error bound LOD_ERROR of the section's extent: ~5 cm on a 25 m
 * section, a fraction of a pixel at 60 m). Late in a run the desktop frame stood at 1.2M triangles,
 * most of it masonry far down the way.
 */
const LOD_AT = 60;
const LOD_ERROR = 0.002;
const LOD_MATS = new Set(['stoneA', 'stoneB', 'rock', 'cliff', 'temple', 'statue', 'glyph']);
let lodReady = false;
void MeshoptSimplifier.ready.then(() => (lodReady = true)).catch(() => {});
function farLod(g: THREE.BufferGeometry): THREE.BufferGeometry | null {
  if (!lodReady || !g.index) return null;
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  if (!(pos.array instanceof Float32Array) || pos.itemSize !== 3) return null;
  const src = g.index.array;
  if (src.length < 3000) return null;
  const idx = src instanceof Uint32Array ? src : new Uint32Array(src);
  let out: Uint32Array;
  try {
    [out] = MeshoptSimplifier.simplify(idx, pos.array, 3, Math.floor(idx.length * 0.1) * 3, LOD_ERROR);
  } catch {
    return null; // (a far version is an optimisation: never a reason to fail the build)
  }
  if (out.length > idx.length * 0.85) return null;
  const lod = new THREE.BufferGeometry();
  for (const [n, a] of Object.entries(g.attributes)) lod.setAttribute(n, a);
  lod.setIndex(new THREE.BufferAttribute(out, 1));
  lod.boundingSphere = g.boundingSphere;
  lod.boundingBox = g.boundingBox;
  return lod;
}

/** How far ahead of the runner a section's pebble scatter is drawn (m; presentation only). */
const GRIT_AHEAD = 45;
/** How far behind the runner a section's paving is still drawn (m; crash and look-back shots stay well inside). */
const TILES_BEHIND = 50;
/** The same for lily pads (flat on the water: past ~70 m a pad is a pixel or two). */
const LILY_AHEAD = 70;
/** Corner clearance probe after the bend (m): fixed, whatever the tier's view distance. */
const CLEAR_PROBE = 210;
/**
 * The despawn behind the runner follows the route's built end, not the runner (whose position at any
 * build depends on frame timing): a section goes when it ends more than KEEP_BEHIND + DESPAWN_LEAD m
 * short of the built end. DESPAWN_LEAD is the longest view distance (ultra builds 200 m ahead), so
 * every tier still keeps at least KEEP_BEHIND m behind the runner.
 */
const DESPAWN_LEAD = 200;

/** The water's height in a section's own frame (sections at the water's level; see spawn's toWater). */
const WATER_REL = -2.2;

/** Remove the triangles of an indexed geometry whose three vertices all lie below `y`. */
function stripBelow(g: THREE.BufferGeometry, y: number): void {
  const idx = g.getIndex();
  const pos = g.getAttribute('position');
  if (!idx || !pos) return;
  const a = idx.array;
  const keep: number[] = [];
  for (let i = 0; i < a.length; i += 3) {
    const i0 = a[i]!, i1 = a[i + 1]!, i2 = a[i + 2]!;
    if (pos.getY(i0) < y && pos.getY(i1) < y && pos.getY(i2) < y) continue;
    keep.push(i0, i1, i2);
  }
  if (keep.length !== a.length) g.setIndex(keep);
}

/** World round 24: how far a variant's ruin may be from the run's target and still count as a match (see spawn). */
const RUIN_TOL = 0.4;
const VARIANTS: Record<SectionType, number> = {
  start: 1,
  corridor: 6,
  bridge: 4,
  arcade: 3,
  gate: 2,
  tall: 3,
  plaza: 4,
  stairsDown: 2,
  stairsUp: 2,
  cliff: 3,
  ruins: 3,
  avenue: 3,
  gorge: 4,
  boardwalk: 3,
  tunnel: 3,
  statues: 3,
  sunken: 2,
  roots: 2,
  colossi: 2,
  ledge: 2,
  turnL: 2,
  turnR: 2,
  stepping: 2,
  approach: 2,
  forest: 4,
  forestWall: 3,
  cutting: 3,
  overgrown: 3,
  ravine: 3,
};

interface Variant {
  layout: Layout;
  group: THREE.Group; // merged props, shared by every instance
  inUse: number;
  /** Its layout at full density: what corner clearance measures (the same on every tier). */
  solidLayout: Layout;
  /** `${type}#${i}`: its key in the world's use count. */
  key: string;
  /** World round 25: on the lightest tier, its props merged without the near/far split (see spawn). */
  flat?: THREE.Group;
  /** World round 26: the same for an instance a flight down (keyed by its rise to the water, m). */
  flatAt?: Map<string, THREE.Group>;
}

export interface TileSlot {
  piece: string;
  index: number;
  world: THREE.Matrix4;
  /** Arc length along the route at the tile's near and far edges. */
  sNear: number;
  sFar: number;
  alive: boolean;
}

export interface SectionInstance {
  type: SectionType;
  layout: Layout;
  s0: number;
  len: number;
  seg: Segment;
  root: THREE.Object3D;
  mirror: boolean;
  tiles: TileSlot[];
  /** World round 29: its piers under the way (see UNDER_CAPACITY), each with its own span along the route. */
  under: TileSlot[];
  /** World round 29: its piers are drawn (from UNDER_AHEAD m out). */
  underOn?: boolean;
  falls: THREE.Mesh[];
  /** World-space feet of this section's waterfalls (xyz) and the reach of their spray (w). */
  feet: THREE.Vector4[];
  variant: Variant;
  /** Its far scenery (|x| ≥ 7.5) as world-space footprints: x, z, horizontal radius. */
  solid: [number, number, number][];
  /** World round 21: its ground (land sections). */
  ground?: THREE.Mesh;
  /** World round 23: its masonry meshes that have a far version (see LOD_AT). */
  lods?: THREE.Mesh[];
  /** World round 23: its slabs released, far behind the runner (see TILES_BEHIND). */
  tilesGone?: boolean;
  /** World round 23: its pebble scatter and lily pads (drawn only near the runner: see GRIT_AHEAD). */
  grit?: THREE.Mesh[];
}

/** How close a later stretch of route may come to a piece of earlier scenery (m, edge to centreline). */
export const ROUTE_CLEARANCE = 8;

const MIRROR_X = new THREE.Matrix4().makeScale(-1, 1, 1);
const TURN_LEN_M = (TURN_R * Math.PI) / 2;
/**
 * Sections stay built this far behind the runner (m): the result shots turn the camera round to face
 * the runner, and the way behind must run on, not end in a cut slab and parapets in mid-air.
 */
export const KEEP_BEHIND = 90;

/** Length along the path of each walkable piece (metres). */
const TILE_LENGTH: Record<string, number> = { floor_wide_0: 8 };

// World round 23: room for every tile standing at once (up to ~330 m of route: the longest view, the
// despawn lead and what is kept behind; 4 m a tile). A full mesh silently dropped the tile: late in a run,
// where the broken slab (floor_2) is common, a cap of 40 left whole stretches of the way unpaved — the
// runner ran on the bare ground or over the water.
const TILE_CAPACITY: Record<string, number> = {
  floor_0: 128,
  floor_1: 128,
  floor_2: 128,
  floor_wide_0: 32,
  floor_narrow_0: 48,
  floor_medallion_0: 64,
  planks_0: 96,
  planks_1: 96,
  stairs_0: 24,
};

/**
 * World round 29 (the ledge: the floor caves in onto a stone trough under the way): masonry standing
 * under the walkable way — the piers across the way under the slabs of the stepping stretches and the
 * landmarks' run-ups — is not merged into its section's masonry but drawn like the paving, one instanced
 * mesh per piece, so a cave-in takes the piers in its footprint with the slabs (Track.hideUnder). Merged,
 * they could not go: the trough opened into a wall of pier blocks, and the ledge was given up wherever
 * one stood (in most worlds). Room for every pier standing at once (two per 4 m slab over ~260 m).
 */
const UNDER_CAPACITY: Record<string, number> = {
  foundation_0: 128,
  foundation_1: 128,
};
/** How far ahead (m) a section's piers under the way start to be drawn. */
const UNDER_AHEAD = 80;
/** Half the width (m) of the way's middle a piece under the floor must reach into to count as under it. */
export const UNDER_HALF = 1.5;

/**
 * Whether a placed piece (its kit bounds `bb` placed in its section's frame) stands under the walkable way:
 * wholly below the floor, reaching into the way's middle, on a straight level section. (The parapets'
 * footings stand outside the way, 2.1 m and more from its middle, and stay merged.)
 */
export function isUnderWay(layout: Pick<Layout, 'turn' | 'dy'>, piece: string, bb: THREE.Box3): boolean {
  if (!(piece in UNDER_CAPACITY) || layout.turn !== 0 || layout.dy !== 0) return false;
  return bb.max.y < 0.02 && bb.min.y < -0.5 && bb.min.x < UNDER_HALF && bb.max.x > -UNDER_HALF;
}

/**
 * Walkable tiles, drawn as one InstancedMesh per piece so any tile can be removed on its own.
 * Instances stay densely packed (swap-remove), so the GPU draws exactly the live tiles.
 */
/**
 * perf (round 9b): the same material, seen by the renderer as another. three keeps one current program a
 * material; drawn instanced (the paving) and not (the sections) in the same frame, it rebuilt the
 * program's key, a string of the whole shader patch, at every switch: ~7 times and ~115 KB a frame.
 * The view reads everything through to the original, so a world's tint reaches both.
 */
const views = new WeakMap<THREE.Material, THREE.Material>();
let viewId = 1e6;
function instancedView(m: THREE.Material): THREE.Material {
  let v = views.get(m);
  if (!v) views.set(m, (v = Object.create(m, { id: { value: viewId++ } }) as THREE.Material));
  return v;
}

class TileSystem {
  readonly meshes = new Map<string, THREE.InstancedMesh>();
  private owners = new Map<string, TileSlot[]>();
  private static ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

  constructor(kit: Kit, parent: THREE.Object3D, caps: Record<string, number> = TILE_CAPACITY, label = 'tiles') {
    for (const [piece, cap] of Object.entries(caps)) {
      const geo = kit.geo.get(piece);
      if (!geo) continue;
      // World round 12: paving slabs carry their half-width, so the floor shader can grime, moss and
      // litter the strip along the parapets (caustics.ts WET_EDGES); 0 elsewhere (off).
      if (piece.startsWith('floor_') && !geo.getAttribute('aHalf')) {
        if (!geo.boundingBox) geo.computeBoundingBox();
        const half = Math.max(Math.abs(geo.boundingBox!.min.x), Math.abs(geo.boundingBox!.max.x));
        geo.setAttribute('aHalf', new THREE.Float32BufferAttribute(new Float32Array(geo.getAttribute('position').count).fill(half), 1));
      }
      const m = new THREE.InstancedMesh(geo, instancedView(kit.mat.get(kit.matOf.get(piece)!)!), cap);
      m.name = `${label}:${piece}`;
      m.receiveShadow = true;
      // Paving lies flat on the causeway: its shadow falls only on itself. Planks neither: in the low
      // sun their warped boards shadowed each other edge to edge, and the boardwalk read grey-green
      // (sky light only) instead of sun-bleached wood. Stairs stand over water and keep theirs.
      // (The piers under the way cast, as the near masonry they were merged with did.)
      m.castShadow = !piece.startsWith('floor_') && !piece.startsWith('planks_');
      m.frustumCulled = false;
      m.count = 0;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      parent.add(m);
      this.meshes.set(piece, m);
      this.owners.set(piece, []);
    }
  }

  alloc(slot: TileSlot): void {
    const mesh = this.meshes.get(slot.piece);
    const owners = this.owners.get(slot.piece);
    if (!mesh || !owners || mesh.count >= mesh.instanceMatrix.count) {
      slot.index = -1;
      return;
    }
    slot.index = mesh.count++;
    owners[slot.index] = slot;
    mesh.setMatrixAt(slot.index, slot.world);
    mesh.instanceMatrix.needsUpdate = true;
  }

  hide(slot: TileSlot): void {
    const mesh = this.meshes.get(slot.piece);
    if (!mesh || slot.index < 0) return;
    mesh.setMatrixAt(slot.index, TileSystem.ZERO);
    mesh.instanceMatrix.needsUpdate = true;
  }

  release(slot: TileSlot): void {
    const mesh = this.meshes.get(slot.piece);
    const owners = this.owners.get(slot.piece);
    if (!mesh || !owners || slot.index < 0) return;
    const last = mesh.count - 1;
    const moved = owners[last]!;
    if (moved !== slot) {
      // Move the last live instance into the hole, keeping its visibility.
      const tmp = new THREE.Matrix4();
      mesh.getMatrixAt(last, tmp);
      mesh.setMatrixAt(slot.index, tmp);
      moved.index = slot.index;
      owners[slot.index] = moved;
    }
    owners.length = last;
    mesh.count = last;
    slot.index = -1;
    mesh.instanceMatrix.needsUpdate = true;
  }
}

/** The sections the crowns close over, and how much (see canopyAt). */
const CANOPY: Partial<Record<string, number>> = { forest: 1, forestWall: 0.9, roots: 1, overgrown: 0.8, avenue: 0.7, cutting: 0.5, ravine: 0.5, cliff: 0.3 };

/** World round 27: how far into a world (m) its two hero features stand (in its opening sections). */
const OPENING_HERO_S = [44, 64];

export class Track {
  readonly root = new THREE.Group();
  readonly path = new Path();
  readonly sections: SectionInstance[] = [];
  private variants = new Map<SectionType, Variant[]>();
  private tiles: TileSystem;
  /** World round 29: the masonry under the way (see UNDER_CAPACITY). */
  private under: TileSystem;
  private rng = new Rng(1);
  private elevation = 0;
  private lastType: SectionType = 'start';
  /** Quarter turns from the start heading (−1, 0, +1) and sections since the last corner. */
  private heading = 0;
  private sinceTurn = 0;
  /** World round 23: nominal run seconds since the last land section ended (see LAND_DUE). */
  private sinceLand = 0;
  /** Whether this world has turned a corner yet (land keeps its distance from a bend, not from the start). */
  private cornered = false;
  /** World round 12: a corner toward `side` is held back for `n` more sections (a landmark stands there). */
  private turnBlock = { side: 0, n: 0 };
  private styleIndex = -1;
  readonly landmarks: Landmarks;
  private landmarkQueue: LandmarkKind[] = [];
  private pendingLandmark: LandmarkKind | null = null;
  private nextLandmarkS = 1e9;
  private lmRng = new Rng('landmark/0');
  private fallMat = makeWaterfallMaterial();
  private density = { foliage: 1, scenery: 1 };
  viewDistance = 190;
  private themeIndex = -1;
  private lookIndex = -1;
  /** The current world's theme (favoured scenarios) and time-of-day look. */
  get theme(): string {
    return THEMES[Math.max(0, this.themeIndex)]!.name;
  }
  get look(): Look {
    return LOOKS[Math.max(0, this.lookIndex)]!;
  }
  get style(): WorldStyle {
    return STYLES[Math.max(0, this.styleIndex)]!;
  }
  private stoneIndex = -1;
  /** World round 28: the stone the current world's ruins are built of (style.ts STONES). */
  get stone(): StoneFamily {
    return STONES[Math.max(0, this.stoneIndex)]!;
  }
  /** QA: force the next world's look (by name). */
  forceLook(name: string): void {
    const i = LOOKS.findIndex((l) => l.name === name);
    if (i >= 0) this.lookIndex = i;
  }
  /** QA: draw every section's masonry at full detail (to measure the far version's pop). */
  farLodOff = false;
  /** QA: section types to spawn next, in order, before the pacing rules resume. */
  forceNext: SectionType[] = [];
  /** World round 21: the rest of the current run of land (cleared with the world). */
  private landRun: SectionType[] = [];
  /** A landmark's staging (run-up, corner, exit), cleared with the world (forceNext is QA's). */
  private staged: SectionType[] = [];
  /** Round 11: obstacle props for the obstacle director (see obstacles.ts). */
  readonly obstacles: Obstacles;

  /** Place an obstacle across the route at arc length `s` (the director animates it). */
  spawnObstacle(kind: ObstacleKind, s: number, seed = 0): Obstacle {
    return this.obstacles.spawn(kind, s, seed);
  }

  constructor(private kit: Kit) {
    this.root.name = 'track';
    this.tiles = new TileSystem(kit, this.root);
    this.under = new TileSystem(kit, this.root, UNDER_CAPACITY, 'under');
    this.obstacles = new Obstacles(kit, this.root, this.path);
    this.landmarks = new Landmarks(kit, this.root);
    // Foam is generated here rather than in Blender: it is a shader, not a texture.
    kit.geo.set('foam_strip', makeFoamStrip());
    kit.geo.set('foam_ring', makeFoamRing());
    kit.matOf.set('foam_strip', 'foam');
    kit.matOf.set('foam_ring', 'foam');
    if (!kit.mat.has('foam')) kit.mat.set('foam', makeFoamMaterial());
    stageKit(kit);
  }

  /** Build every section variant. Yields between variants so a loading screen can animate. */
  async prepare(density: { foliage: number; scenery: number }, onStep?: (i: number, n: number) => void): Promise<void> {
    this.density = density;
    // (The far masonry versions need the simplifier's wasm; without it sections simply keep one version.)
    if (!lodReady) await MeshoptSimplifier.ready.then(() => (lodReady = true)).catch(() => {});
    // The lightest tier (phones) skips the detail normals: a few dozen ALU per stone pixel.
    causticUniforms.uDetail.value = density.scenery >= 0.5 ? 1 : 0;
    // (It keeps one planar fetch on the near paving: one texture read on the pixels nearest the lens.)
    causticUniforms.uDetailLite.value = density.scenery >= 0.5 ? 0 : 1;
    // (World round 28: and its deeper sky; see atmosphere.ts.)
    setSkyDeep(density.scenery >= 0.5 ? 0 : 1);
    // (Phones fetch the scan after the first load, ~90 KB off the critical path; until it arrives the
    // term is off.)
    if (causticUniforms.uDetail.value > 0) ensureDetailMap();
    else if (typeof window !== 'undefined') window.setTimeout(ensureDetailMap, 6000);
    // Build into a fresh map and swap at the end: the route keeps spawning from the old
    // variants meanwhile, and their geometry is retired only when the world next resets.
    const next = new Map<SectionType, Variant[]>();
    const total = Object.values(VARIANTS).reduce((a, b) => a + b, 0);
    let done = 0;
    for (const [type, n] of Object.entries(VARIANTS) as [SectionType, number][]) {
      const list: Variant[] = [];
      for (let i = 0; i < n; i++) {
        // Round 11 crescendo: variants run from intact (0) to ruined (1); see spawn().
        const ruin = n > 1 ? i / (n - 1) : 0;
        const layout = buildLayout(type, `${type}#${i}`, density, undefined, ruin);
        settleHangers(layout, this.points);
        const full = density.foliage >= 1 && density.scenery >= 1;
        const solidLayout = full ? layout : buildLayout(type, `${type}#${i}`, { foliage: 1, scenery: 1 }, undefined, ruin);
        list.push({ layout, solidLayout, key: `${type}#${i}`, ...this.mergeVariant(layout), inUse: 0 });
        onStep?.(++done, total);
        await new Promise((r) => setTimeout(r, 0));
      }
      next.set(type, list);
    }
    for (const vs of this.variants.values()) for (const v of vs) this.retired.push(v.group, ...(v.flat && v.flat !== v.group ? [v.flat] : []), ...(v.flatAt?.values() ?? []));
    this.variants = next;
  }

  private retired: THREE.Group[] = [];
  private points = kitPointsOf(() => this.kit.geo);
  /** World round 21: the forest floor (one material for every land section). */
  private groundMat = makeGroundMaterial();
  /** The variants of this world's last ten sections (spreads the repeats; never follows the despawn). */
  private recent: string[] = [];

  /** World round 29: a layout's placements standing under the walkable way (see isUnderWay), in order. */
  private underOf(layout: Layout): Layout['props'] {
    let list = this.underCache.get(layout);
    if (list) return list;
    list = [];
    const bb = new THREE.Box3();
    for (const pl of layout.props) {
      const g = this.kit.geo.get(pl.piece);
      if (!g || !(pl.piece in UNDER_CAPACITY)) continue;
      if (!g.boundingBox) g.computeBoundingBox();
      if (isUnderWay(layout, pl.piece, bb.copy(g.boundingBox!).applyMatrix4(pl.m))) list.push(pl);
    }
    this.underCache.set(layout, list);
    return list;
  }
  private underCache = new WeakMap<Layout, Layout['props']>();

  /**
   * perf (round 9b): on the lightest tier a water section is only ever drawn without the near/far split
   * (see spawn): that merge is the variant's group from the start. The split one was built, uploaded
   * (~100 MB over all variants) and never drawn, and the one that was drawn was merged mid-run.
   */
  private mergeVariant(layout: Layout): Pick<Variant, 'group' | 'flat'> {
    if (this.density.scenery >= 0.5 || layout.ground) return { group: this.mergeProps(layout) };
    const group = this.mergeProps(layout, true);
    return { group, flat: group };
  }

  private mergeProps(layout: Layout, flat = false, farDy = 0): THREE.Group {
    // Near the path (walls, pillars, arches) casts shadows; scenery out over the water does not,
    // and is merged separately so both halves cull on their own tighter bounds. Things that float
    // on the water (lilies, foam) are a third zone: like the far scenery they are placed relative
    // to the water, so a section lowered by stairs moves them back up to the surface.
    const byKey = new Map<string, THREE.BufferGeometry[]>();
    const p = new THREE.Vector3();
    const under = new Set(this.underOf(layout));
    for (const pl of layout.props) {
      const g = this.kit.geo.get(pl.piece);
      if (!g) {
        if (import.meta.env.DEV) console.warn('missing piece', pl.piece);
        continue;
      }
      // World round 29: the piers under the way are drawn instanced (see UNDER_CAPACITY); here they make
      // an undrawn copy, so what probes the sections' geometry (a chasm's water under the floor, the
      // lens's guards) still finds them.
      if (under.has(pl)) {
        const key = `${this.kit.matOf.get(pl.piece)!}|under`;
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key)!.push(g.clone().applyMatrix4(pl.m));
        continue;
      }
      p.setFromMatrixPosition(pl.m);
      // Scattered pebbles are a zone of their own: near the path, but too small to be worth a shadow.
      // Jungle banks, shrub masses and banana clumps stand by the path but throw no shadow (in a low sun
      // ahead their masses would blanket the causeway in sky-lit grey): they join the far scenery's
      // draw call. Like it they follow the water when stairs lower a section, which they rise out of. The limbs over the way do cast, through holes (see leafDepth).
      // (Round 23: lily pads a zone of their own, drawn only near the runner like the pebbles.)
      const zone = propZone(pl.piece, p);
      // World round 25: on the lightest tier (no shadows) a land section's near and far props share a
      // draw call per material. The split is for shadows (only the near ones cast) and for the far ones to
      // follow the water when stairs lower a section; land is never lowered (it stands only at the
      // water's level), and on phones the split cost a call per material in every land section in view.
      // (`flat`: the same for any section, built for instances at the water's level — see spawn.)
      const merged = (zone === 'far' || zone === 'wnear') && (flat || (layout.ground !== undefined && this.density.scenery < 0.5)) ? 'near' : zone;
      const key = `${this.kit.matOf.get(pl.piece)!}|${merged}`;
      const c = g.clone().applyMatrix4(pl.m);
      placeGrain(c, pl.m);
      placeBlocks(c, pl.m);
      // World round 24: the paving tiles' `aHalf` (TileSystem sets it on the kit's shared geometry) is
      // meaningful only in a tile's own frame. On a slab placed as a prop (the overgrown plaza's court,
      // the lower terrace) the position is the section's, |x| ≥ 4 m, so the parapet strip's grime, moss
      // and litter covered the whole slab: green and ochre camouflage. And a floor piece without it
      // merged with one that has it fails the merge (the whole floor mesh dropped). Props carry none.
      if (c.getAttribute('aHalf')) c.deleteAttribute('aHalf');
      // World round 22: the water is opaque, so what lies under it is never seen: drop the triangles
      // wholly below the surface (rocks, islands, towers and footings sunk into it — a fifth to a third
      // of their triangles). Far scenery is placed relative to the water; near pieces relative to the
      // path, which is at the water's level or a flight (1.6 m) below it, never above: in the section's
      // own frame the water is never lower than WATER_REL, so 0.3 m under that is under water everywhere.
      stripBelow(c, WATER_REL - 0.3);
      // (World round 26: far props merged for an instance a flight down are raised as spawn raises the
      // far meshes, so they keep to the water.)
      if (merged !== zone && farDy) c.translate(0, farDy, 0);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key)!.push(c);
    }
    const group = new THREE.Group();
    for (const [key, geos] of byKey) {
      const merged = mergeGeometries(geos, false);
      for (const g of geos) g.dispose();
      if (!merged) continue;
      merged.computeBoundingSphere();
      if (this.density.scenery < 1) compactVertices(merged); // perf: phones' vertex memory
      const [mat, zone] = key.split('|') as [string, string];
      const mesh = new THREE.Mesh(merged, this.kit.mat.get(mat)!);
      mesh.name = key;
      if (zone === 'under') {
        mesh.visible = false;
        mesh.userData.underWay = true;
        group.add(mesh);
        continue;
      }
      mesh.castShadow = (zone === 'near' || zone === 'wnear') && mat !== 'flora';
      if (mesh.castShadow && mat === 'leaf') mesh.customDepthMaterial = leafDepth(this.kit);
      if (zone === 'water' || zone === 'lily') mesh.renderOrder = 1;
      mesh.receiveShadow = true;
      // World round 23: a far version of the masonry (see LOD_AT).
      if (LOD_MATS.has(mat)) {
        const lod = farLod(merged);
        if (lod) mesh.userData.lod = lod;
      }
      group.add(mesh);
    }
    return group;
  }

  /** A world's plan, a pure function of its seed. */
  static planOf(seed: string): { theme: number; look: number; style: number; stone: number } {
    const plan = new Rng(`plan/${seed}`);
    const theme = plan.int(0, THEMES.length - 1), look = plan.int(0, LOOKS.length - 1), style = plan.int(0, STYLES.length - 1);
    // (World round 28: the stone family, drawn after the others so they stay as they were.)
    return { theme, look, style, stone: plan.int(0, STONES.length - 1) };
  }

  /**
   * `base`, or the first of `base~`, `base~~`, … whose plan shares no theme, look or style with the
   * world now built (so no two rounds in a row look alike, while each world stays a function of its seed).
   */
  vary(base: string): string {
    if (QA_SEEDED || this.styleIndex < 0) return base;
    let seed = base;
    for (let k = 0; k < 64; k++, seed += '~') {
      const p = Track.planOf(seed);
      if (p.theme !== this.themeIndex && p.look !== this.lookIndex && p.style !== this.styleIndex && p.stone !== this.stoneIndex) return seed;
    }
    return seed;
  }

  /** World round 25: the world's own opening section (see spawn); retired with the world. */
  private openingVariant(type: SectionType, nth = 0): Variant {
    const r = new Rng(`open/${this.worldSeed}${nth ? `/${nth}` : ''}`);
    const k = r.int(0, 7);
    const ruin = r.range(0, 0.4);
    const seed = `${type}#${k}/open/${this.worldSeed}${nth ? `/${nth}` : ''}`;
    // (World round 27: its hero feature aimed ~44 m into the world for the first, ~64 m for the second,
    // or as near as the section reaches: the far end of each, mostly.)
    const opts = { heroAt: [OPENING_HERO_S[Math.min(nth, OPENING_HERO_S.length - 1)]! - this.path.length] };
    const layout = buildLayout(type, seed, this.density, undefined, ruin, opts);
    settleHangers(layout, this.points);
    const full = this.density.foliage >= 1 && this.density.scenery >= 1;
    const solidLayout = full ? layout : buildLayout(type, seed, { foliage: 1, scenery: 1 }, undefined, ruin, opts);
    const merged = this.mergeVariant(layout);
    this.retired.push(merged.group);
    return { layout, solidLayout, key: `${type}#open${nth ? nth + 1 : ''}`, ...merged, inUse: 0 };
  }
  private worldSeed = '';
  private openingDone = false;
  /** World round 27: how many of the world's own opening sections have been laid (see spawn). */
  private openings = 0;

  reset(seed: string): void {
    for (const s of this.sections) this.despawn(s);
    this.worldSeed = seed;
    this.openingDone = false;
    this.openings = 0;
    this.sections.length = 0;
    for (const g of this.retired) disposeGroup(g);
    this.retired.length = 0;
    this.rng = new Rng(`world/${seed}`);
    this.landRun.length = 0;
    this.staged.length = 0;
    this.recent.length = 0;
    // Round 11: the run plan — a theme of favoured scenarios, a time-of-day look and (round 12) a style
    // (water, season, air, which landmarks). Round 17: from the seed alone (see planOf); no two worlds in
    // a row alike is the caller's choice of seed (vary()).
    const plan = Track.planOf(seed);
    this.themeIndex = plan.theme;
    this.lookIndex = plan.look;
    this.styleIndex = QA_STYLE >= 0 ? QA_STYLE : plan.style;
    this.stoneIndex = QA_STONE >= 0 ? QA_STONE : plan.stone;
    applyWorldStone(this.stone, this.style);
    this.lmRng = new Rng(`landmark/${seed}`);
    this.landmarks.clear();
    this.landmarkQueue = [...STYLES[this.styleIndex]!.landmarks];
    this.nextLandmarkS = QA_STYLE >= 0 ? 30 : this.lmRng.range(70, 120);
    this.turnBlock = { side: 0, n: 0 };
    this.pendingLandmark = null;
    this.elevation = 0;
    this.obstacles.clear();
    this.path.reset({ pos: new THREE.Vector3(0, 0, 0), yaw: 0 });
    this.spawn('start');
    this.lastType = 'start';
    this.heading = 0;
    this.sinceTurn = 0;
    this.cornered = false;
    // The start line stands on water; the first land comes within a few seconds of it.
    this.sinceLand = LAND_DUE - LAND_FIRST;
    this.update(0, 0);
    // QA (dev builds only): ?obs=log@24,beam@34 lays obstacles to look at.
    for (const spec of QA_OBS) {
      const [k, at] = spec.split('@');
      this.spawnObstacle(k as ObstacleKind, Number(at), 1);
    }
  }

  private radii = new Map<string, number>();
  /** A kit piece's horizontal radius about its origin (0 when the kit has no geometry for it). */
  private radius(piece: string): number {
    let r = this.radii.get(piece);
    if (r === undefined) {
      const g = this.kit.geo.get(piece);
      r = 0;
      if (g) {
        if (!g.boundingBox) g.computeBoundingBox();
        const b = g.boundingBox!;
        r = Math.max(Math.hypot(b.min.x, b.min.z), Math.hypot(b.max.x, b.max.z), Math.hypot(b.min.x, b.max.z), Math.hypot(b.max.x, b.min.z));
      }
      this.radii.set(piece, r);
    }
    return r;
  }

  /** World footprints of a section's far scenery (anything solid out beside the way). */
  private footprints(layout: Layout, world: THREE.Matrix4): [number, number, number][] {
    const out: [number, number, number][] = [];
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const sc = new THREE.Vector3();
    for (const pl of layout.props) {
      if (isWaterPiece(pl.piece)) continue;
      pl.m.decompose(p, q, sc);
      if (Math.abs(p.x) < 7.5) continue;
      const r = this.radius(pl.piece) * Math.max(Math.abs(sc.x), Math.abs(sc.z));
      p.applyMatrix4(world);
      out.push([p.x, p.z, r]);
    }
    return out;
  }

  /**
   * Would a corner (`turn` rad) at the end of the route, and the straight 150 m after it, pass within
   * ROUTE_CLEARANCE of scenery already built (a vista temple at the end of the last section, a bank,
   * a landmark)? Then the corner is not taken: the scenery is shared, merged geometry and cannot be
   * culled piece by piece, so the route keeps clear of it instead.
   */
  private cornerBlocked(turn: number, len: number): boolean {
    const probe = new Path();
    probe.reset(this.path.tail);
    probe.push(len, turn, 0);
    probe.push(CLEAR_PROBE, 0, 0);
    const f = { pos: new THREE.Vector3(), yaw: 0 };
    const pts: THREE.Vector3[] = [];
    for (let q = 1; q <= probe.length; q += 3) pts.push(probe.sample(q, f).pos.clone());
    const near = (x: number, z: number, r: number) => pts.some((c) => Math.hypot(c.x - x, c.z - z) < r + ROUTE_CLEARANCE);
    for (const sec of this.sections) for (const [x, z, r] of sec.solid) if (near(x, z, r)) return true;
    const lp = new THREE.Vector3();
    for (const l of this.landmarks.list) {
      lp.setFromMatrixPosition(l.root.matrix);
      if (near(lp.x, lp.z, 20)) return true;
    }
    return false;
  }

  /** Keep the route built ahead of `s` and cleared behind it. */
  /** (`_live`, the live intensity, is no longer read: see genIntensity.) */
  update(s: number, _live = 0): void {
    while (this.path.length < s + this.viewDistance) {
      // Corners alternate (the route never doubles back on itself) and stand at least three
      // sections apart (the legs between them keep the lanes' scenery from meeting).
      // A landmark just set out on one side also holds back a corner toward it for a few sections.
      // Sections with cliffs or tall walls along their sides reach past their ends: a corner never
      // follows one (the exit leg ran through the gorge's cliff), and none follows a corner.
      // (World round 21: land too: its forest runs far out to the sides, into the legs either side of a bend.
      // Round 23: a corner may follow land when the clearance probe finds the bend's leg clear of it.)
      const BIG = ['gorge', 'cliff', 'ledge', 'tall', 'tunnel', 'colossi', 'gate', ...LAND_TYPES];
      const afterCorner = this.lastType === 'turnL' || this.lastType === 'turnR';
      const blocked = new Map<SectionType, boolean>();
      const clear = (t: SectionType) => {
        if (!blocked.has(t)) blocked.set(t, this.cornerBlocked(t === 'turnL' ? Math.PI / 2 : -Math.PI / 2, TURN_LEN_M));
        return !blocked.get(t);
      };
      const allow = (t: SectionType) =>
        isLand(t) && (Math.abs(this.elevation) > 0.01 || (this.cornered && this.sinceTurn < 2))
          ? false
          : (t === 'turnL' || t === 'turnR') && !clear(t)
          ? false
          : afterCorner && BIG.includes(t)
          ? false
          : (t === 'turnL' || t === 'turnR') && BIG.includes(this.lastType) && !isLand(this.lastType)
            ? false
            : t === 'turnL'
          ? this.heading < 1 && this.sinceTurn >= 3 && !(this.turnBlock.n > 0 && this.turnBlock.side < 0)
          : t === 'turnR'
            ? this.heading > -1 && this.sinceTurn >= 3 && !(this.turnBlock.n > 0 && this.turnBlock.side > 0)
            : true;
      let forced = this.landRun.shift() ?? this.forceNext.shift() ?? this.staged.shift();
      // A forced corner (a landmark's, or QA's) that would run into scenery already built turns the
      // other way if it may, or becomes an open straight (the landmark then waits for its next chance).
      if ((forced === 'turnL' || forced === 'turnR') && !clear(forced)) {
        const other: SectionType = forced === 'turnL' ? 'turnR' : 'turnL';
        const otherOk = (other === 'turnL' ? this.heading < 1 : this.heading > -1) && clear(other);
        if (otherOk) forced = other;
        else {
          forced = 'approach';
          if (this.pendingLandmark) {
            this.landmarkQueue.unshift(this.pendingLandmark);
            this.pendingLandmark = null;
            this.staged = this.staged.filter((x) => x !== 'approach');
            // World round 23: and it waits a while. Re-staged at once (the next open section), a
            // blocked landmark ran up four more open approaches, and again: with the real kit's
            // bounds 40 % of the route was open-water run-up — the "empty sides" the owner saw.
            this.nextLandmarkS = this.path.length + this.lmRng.range(110, 170);
          }
        }
      }
      this.clearBehind(this.path.length);
      const intensity = genIntensity(this.path.length);
      let t = forced ?? nextType(this.rng, this.lastType, this.elevation, intensity, THEMES[this.themeIndex]?.types, allow);
      // World round 23: the sides must not stay open water for long. Once LAND_DUE seconds of run have
      // passed since the last land, the next section that may be land is (corners keep their place; back up the stairs first if
      // the way has stepped down), unless a landmark's staging or QA holds the route.
      if (!forced && !isLand(t) && t !== 'turnL' && t !== 'turnR' && this.sinceLand >= LAND_DUE) {
        const land = LAND_TYPES.filter((x) => x !== this.lastType && allow(x));
        // (A corner that may come now sometimes goes first: land runs take the slots corners need.)
        const turn = (['turnL', 'turnR'] as const).filter((x) => allow(x));
        if (turn.length && this.rng.chance(0.3)) t = this.rng.pick(turn);
        else if (land.length) t = this.rng.pick(land);
        else if (this.elevation < -0.01 && allow('stairsUp') && this.lastType !== 'stairsUp') t = 'stairsUp';
      }
      // World round 21: land comes in runs (two or three sections of forest, cutting, plaza or ravine,
      // no corner among them), so the causeway leaves the water, crosses a stretch of jungle and returns.
      if (!forced && isLand(t) && !isLand(this.lastType)) {
        const more = this.rng.int(1, 2);
        let prev: SectionType = t;
        const run: SectionType[] = [];
        for (let k = 0; k < more; k++) {
          const opts = LAND_TYPES.filter((x) => x !== prev);
          prev = this.rng.pick(opts);
          run.push(prev);
        }
        this.landRun.push(...run);
      }
      const afterLand = isLand(this.lastType);
      this.spawn(t, intensity);
      const built = this.sections[this.sections.length - 1];
      // (Walled sections, a gorge or a cliff face along the way, close the sides too: they pause the count.)
      if (isLand(t)) this.sinceLand = 0;
      else if (!WALLED.includes(t)) this.sinceLand += (built ? built.len : 0) / GEN_SPEED(intensity);
      this.lastType = t;
      if (t === 'turnL' || t === 'turnR') {
        this.heading += t === 'turnL' ? 1 : -1;
        this.sinceTurn = 0;
        this.cornered = true;
      } else this.sinceTurn++;
      if (this.turnBlock.n > 0) this.turnBlock.n--;
      this.maybeLandmark(t, afterLand);
    }
    this.clearBehind(this.path.length);
    this.obstacles.trim(s);
    this.obstacles.follow(s);
    // World round 23: pebbles 50 m out are under a pixel each, yet were a tenth of a desktop frame's
    // triangles (130k on a corridor): each section's scatter is drawn only while it is near the runner.
    for (const sec of this.sections) {
      // The paving is one instanced mesh per slab (never culled): sections are kept 90 m and more
      // behind the runner, and their slabs were drawn all the same — a third of a phone frame's paving.
      // A section's slabs go once it lies TILES_BEHIND m back (presentation only; the section stays).
      if (!sec.tilesGone && sec.s0 + sec.len < s - TILES_BEHIND) {
        sec.tilesGone = true;
        for (const t of sec.tiles) this.tiles.release(t);
        if (sec.underOn) for (const t of sec.under) this.under.release(t);
      }
      // World round 29: the piers under the way are drawn (instanced, never culled) once their section
      // comes within UNDER_AHEAD m: further out they are a pixel or two under the slabs.
      if (!sec.underOn && !sec.tilesGone && sec.s0 < s + UNDER_AHEAD) {
        sec.underOn = true;
        for (const t of sec.under) {
          this.under.alloc(t);
          if (!t.alive) this.under.hide(t);
        }
      }
      if (sec.lods) {
        // Far masonry: the simplified version once the section starts LOD_AT m ahead (or lies as far
        // behind); the full one nearer. The bound is a few centimetres: under a pixel at that range.
        // (perf round 9b: nearer on the lightest tier, whose frame is smaller: ~5 cm there is about a pixel.)
        const at = this.density.scenery < 0.5 ? 46 : LOD_AT;
        const far = !this.farLodOff && (sec.s0 > s + at || sec.s0 + sec.len < s - at);
        for (const m of sec.lods) m.geometry = far ? m.userData.lod : m.userData.full;
      }
      if (!sec.grit) continue;
      const near = sec.s0 < s + Math.min(GRIT_AHEAD, this.viewDistance * 0.3) && sec.s0 + sec.len > s - 15;
      const lily = sec.s0 < s + LILY_AHEAD && sec.s0 + sec.len > s - 25;
      for (const g of sec.grit) g.visible = g.name.endsWith('|lily') ? lily : near;
    }
  }

  /** Despawn by the built end (see DESPAWN_LEAD): what stands at each build is a function of the route alone. */
  private clearBehind(end: number): void {
    const cut = end - DESPAWN_LEAD - KEEP_BEHIND;
    while (this.sections.length > 1 && this.sections[0]!.s0 + this.sections[0]!.len < cut) {
      this.despawn(this.sections.shift()!);
    }
    this.landmarks.trim(cut + KEEP_BEHIND);
    this.path.trim(cut - 20);
  }

  /**
   * World round 13: hero landmarks are staged where the camera looks. Once the route is far enough on
   * and a corner is allowed, four open sections (bridge or stepping slabs: water in view) are followed by a
   * forced corner and an open exit section; the landmark stands straight ahead of that approach, 30 m
   * past the corner's start and 10 m to the outside of the bend: it fills the end of the view for the
   * run-up, then the route turns away from it and it slides past on the outside.
   */
  private maybeLandmark(t: SectionType, afterLand = false): void {
    const sec = this.sections[this.sections.length - 1];
    if (!sec) return;
    if (this.pendingLandmark && (t === 'turnL' || t === 'turnR')) {
      // turnL bends left: the outside of the bend is to the right (+1), and vice versa.
      this.landmarks.place(this.pendingLandmark, sec.s0, sec.seg.p0, sec.seg.yaw0, 30, t === 'turnL' ? 10 : -10);
      this.pendingLandmark = null;
      this.nextLandmarkS = sec.s0 + this.lmRng.range(170, 260);
      return;
    }
    if (this.pendingLandmark || !this.landmarkQueue.length || sec.s0 + sec.len < this.nextLandmarkS) return;
    if (!OPEN_APPROACH.includes(t) || this.turnBlock.n > 0) return;
    // World round 23: its open run-up (water and sky, about ten seconds) starts as a land run ends, so the
    // open stretch around it stays short: straight after land, or after a short run of land staged first
    // (where land may stand: level, clear of the last corner).
    const lead: SectionType[] = [];
    if (!afterLand) {
      if (Math.abs(this.elevation) > 0.01 || (this.cornered && this.sinceTurn < 2)) return;
      const a = this.lmRng.pick(LAND_TYPES);
      lead.push(a, this.lmRng.pick(LAND_TYPES.filter((x) => x !== a)));
    }
    const turn: SectionType = this.heading > 0 ? 'turnR' : this.heading < 0 ? 'turnL' : this.lmRng.chance(0.5) ? 'turnL' : 'turnR';
    // Four open sections of run-up (bridge or stepping slabs: water and sky in view), the corner, an open exit.
    const open = (): SectionType => 'approach';
    this.staged.push(...lead, open(), open(), open(), open(), turn, open());
    this.pendingLandmark = this.landmarkQueue.shift()!;
  }

  private spawn(type: SectionType, intensity = 0): void {
    const list = this.variants.get(type)!;
    // Round 11 crescendo: prefer the variants whose ruin matches the current multiplier's intensity
    // (intact and lush early, broken and dramatic late; presentation only), then the least-used one,
    // with a random tiebreak, so repeats are spread out.
    const ruinTarget = Number.isFinite(QA_RUIN) ? QA_RUIN : Math.min(1, intensity * 1.25);
    // (World round 24: within RUIN_TOL of the target every variant matches. Variants are built once, the
    // same for every world, and at the start of a run the target is 0: every world opened on the very
    // same variant #0 of each type — the same dressing, the same arch at the end of the first corridor.)
    const score = (v: Variant) => Math.max(0, Math.abs(v.layout.ruin - ruinTarget) - RUIN_TOL) * 3 + this.recent.filter((k) => k === v.key).length;
    const min = Math.min(...list.map(score));
    const candidates = list.filter((v) => score(v) <= min + 0.35);
    let variant = this.rng.pick(candidates);
    // World round 25: a world's first section after the start is its own — a layout built from the
    // world's seed (dressing, gate, length, how ruined), not one of the shared variants: of 16 worlds,
    // three pairs opened on the very same section (the same variant, the same way round).
    // World round 27: and the one after it too (each with a hero feature on its near side: in a
    // portrait frame the first ten seconds of every world looked alike).
    if (!this.openingDone && type !== 'start') {
      variant = this.openingVariant(type, this.openings);
      if (++this.openings >= 2) this.openingDone = true;
    }
    variant.inUse++;
    this.recent.push(variant.key);
    if (this.recent.length > 10) this.recent.shift();
    const layout = variant.layout;
    // Corners: turnL is built as a left turn and turnR is its mirror image.
    const mirror = type === 'turnR' ? true : type === 'turnL' || type === 'start' ? false : this.rng.chance(0.5);
    const turn = mirror ? -layout.turn : layout.turn;
    const seg = this.path.push(layout.len, turn, layout.dy, layout.ramp);
    this.elevation += layout.dy;

    const frame: Frame = { pos: seg.p0.clone(), yaw: seg.yaw0 };
    const root = new THREE.Object3D();
    const base = frameMatrix(frame);
    const local = new THREE.Matrix4().makeScale(mirror ? -1 : 1, 1, 1);
    const world = base.clone().multiply(local);
    root.matrixAutoUpdate = false;
    root.matrix.copy(world);
    root.matrixWorldNeedsUpdate = true;
    // Scenery and floating things keep to the water, whatever the path's elevation.
    const toWater = -seg.p0.y;
    let grit: THREE.Mesh[] | undefined;
    let lods: THREE.Mesh[] | undefined;
    // World round 25: on the lightest tier (no shadows), a water section at the water's level — far props
    // exactly where they were laid out — draws near and far props in one call per material (phones
    // peaked at 99-103 draw calls, a fifth of them the far halves of materials split for shadows and for
    // lowered sections). Built on first use; a section a flight down keeps the split.
    let group = variant.group;
    if (this.density.scenery < 0.5 && !layout.ground && Math.abs(toWater) < 1e-3) {
      if (!variant.flat) {
        variant.flat = this.mergeProps(variant.layout, true);
        if (/#open\d?$/.test(variant.key)) this.retired.push(variant.flat);
      }
      group = variant.flat;
    } else if (this.density.scenery < 0.5 && !layout.ground) {
      // World round 26: and a flight down too, its far props raised to the water in the merge (after a
      // stairsDown every section in view kept the split: phones peaked at 87-88 calls).
      const k = toWater.toFixed(2);
      variant.flatAt ??= new Map();
      let fg = variant.flatAt.get(k);
      if (!fg) {
        fg = this.mergeProps(variant.layout, true, toWater);
        variant.flatAt.set(k, fg);
        if (/#open\d?$/.test(variant.key)) this.retired.push(fg);
      }
      group = fg;
    }
    for (const child of group.children) {
      const m = child as THREE.Mesh;
      const inst = new THREE.Mesh(m.geometry, m.material);
      inst.castShadow = m.castShadow;
      inst.receiveShadow = m.receiveShadow;
      inst.renderOrder = m.renderOrder;
      inst.customDepthMaterial = m.customDepthMaterial;
      inst.name = m.name;
      if (m.userData.underWay) {
        inst.visible = false;
        inst.userData.underWay = true;
      }
      // (World round 29: what lies on the water — foam, lily pads — is clipped out of a ledge trough's
      // dry footprint by its shaders: the trough's probe passes through it.)
      if (m.name.endsWith('|water') || m.name.endsWith('|lily')) inst.userData.onWater = true;
      if (m.userData.lod) {
        inst.userData.full = m.geometry;
        inst.userData.lod = m.userData.lod;
        (lods ??= []).push(inst);
      }
      if (!m.name.endsWith('|near') && !m.name.endsWith('|grit')) inst.position.y = toWater;
      if (m.name.endsWith('|grit') || m.name.endsWith('|lily')) (grit ??= []).push(inst);
      root.add(inst);
    }
    // Every fall in the section is one mesh: sheets and spray in a single draw call.
    const falls: THREE.Mesh[] = [];
    const fg = makeFallsGeometry(layout.falls, toWater, seg.s0 * 0.013);
    if (fg) {
      const mesh = new THREE.Mesh(fg, this.fallMat);
      mesh.name = 'falls';
      mesh.renderOrder = 2;
      root.add(mesh);
      falls.push(mesh);
    }
    const feet: THREE.Vector4[] = [];
    fallFeet(layout.falls, world, toWater, feet);
    // World round 21: land sections stand on their own ground, shelving into the water where the run
    // of land begins and ends.
    let ground: THREE.Mesh | undefined;
    if (layout.ground) {
      const rampIn = !isLand(this.lastType);
      const rampOut = !isLand(this.landRun[0] ?? this.forceNext[0] ?? this.staged[0]);
      const gg = makeGroundGeometry(layout.ground, layout.len, rampIn, rampOut, toWater, Math.floor(seg.s0), layout.features?.lower ?? 0);
      ground = new THREE.Mesh(gg, this.groundMat);
      ground.name = 'ground';
      ground.receiveShadow = true;
      root.add(ground);
    }
    this.root.add(root);

    const inst: SectionInstance = { type, layout, s0: seg.s0, len: layout.len, seg, root, mirror, tiles: [], under: [], falls, feet, variant, solid: this.footprints(variant.solidLayout, world), ground, grit, lods };
    const tmp = new THREE.Matrix4();
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    for (const t of layout.tiles) {
      tmp.copy(world).multiply(t.m);
      // A mirrored section must not mirror its tiles: an instance matrix with a negative determinant
      // flips the winding (three only corrects that per object, not per instance), so the slabs drew
      // inside out — their dark undersides seen through culled tops, half the causeway near black.
      // Mirror each tile back about its own axis instead (they are symmetric enough).
      if (mirror) tmp.multiply(MIRROR_X);
      // A tile runs `len` metres along its own −Z from its origin. Push both ends through the
      // placement and read the extent along the section's −Z: robust to however the rotation is
      // factored (a half turn about Y can decompose as Euler (π, 0, π)).
      const len = TILE_LENGTH[t.piece] ?? 4;
      a.set(0, 0, 0).applyMatrix4(t.m);
      b.set(0, 0, -len).applyMatrix4(t.m);
      const near = Math.min(-a.z, -b.z);
      const far = Math.max(-a.z, -b.z);
      // A corner's plaza slab spans the whole bend (its extent along −Z is not arc length).
      const span = layout.turn !== 0 ? [0, layout.len] : [near, far];
      const slot: TileSlot = { piece: t.piece, index: -1, world: tmp.clone(), sNear: seg.s0 + span[0]!, sFar: seg.s0 + span[1]!, alive: true };
      this.tiles.alloc(slot);
      inst.tiles.push(slot);
    }
    // World round 29: the piers under the way, each spanning what its footprint covers along the route.
    const ub = new THREE.Box3();
    for (const pl of this.underOf(layout)) {
      tmp.copy(world).multiply(pl.m);
      // (Mirrored back about its own axis, as the tiles: see above.)
      if (mirror) tmp.multiply(MIRROR_X);
      ub.copy(this.kit.geo.get(pl.piece)!.boundingBox!).applyMatrix4(pl.m);
      // (Drawn from UNDER_AHEAD m out: see update.)
      inst.under.push({ piece: pl.piece, index: -1, world: tmp.clone(), sNear: seg.s0 - ub.max.z, sFar: seg.s0 - ub.min.z, alive: true });
    }
    this.sections.push(inst);
  }

  private despawn(s: SectionInstance): void {
    this.root.remove(s.root);
    s.ground?.geometry.dispose();
    for (const f of s.falls) f.geometry.dispose();
    for (const t of s.tiles) this.tiles.release(t);
    if (!s.tilesGone && s.underOn) for (const t of s.under) this.under.release(t);
    s.variant.inUse--;
  }

  /** World round 33: how closed the crowns stand over the way at s (0 open sky .. 1), by section, on the tiers that plant them whole. */
  canopyAt(s: number): number {
    if (causticUniforms.uDetail.value === 0) return 0;
    const at = (x: number): number => CANOPY[this.sectionAt(x)?.type as string] ?? 0;
    return 0.5 * at(s) + 0.25 * (at(s - 8) + at(s + 10));
  }

  sectionAt(s: number): SectionInstance | undefined {
    for (const sec of this.sections) if (s >= sec.s0 && s < sec.s0 + sec.len) return sec;
    // (Round 23: outside every section — before the first one kept, or past the built end — the
    // nearest one, not the last built: a point behind the route read as the section 165 m ahead.)
    let best: SectionInstance | undefined;
    let d = Infinity;
    for (const sec of this.sections) {
      const e = s < sec.s0 ? sec.s0 - s : s - (sec.s0 + sec.len);
      if (e < d) ((d = e), (best = sec));
    }
    return best;
  }

  /**
   * Remove the walkable tiles overlapping [sFrom, sTo]; returns their world matrices for debris.
   * By default a tile only has to touch the range; `whole` keeps tiles that extend outside it
   * (so the slab under the runner can be spared precisely), `includeFixed` also takes wide
   * plaza slabs and stairs.
   */
  collapse(sFrom: number, sTo: number, opts: { whole?: boolean; includeFixed?: boolean } = {}): { piece: string; world: THREE.Matrix4 }[] {
    const out: { piece: string; world: THREE.Matrix4 }[] = [];
    for (const t of this.tilesIn(sFrom, sTo, opts.whole)) {
      if (!opts.includeFixed && (t.piece === 'floor_wide_0' || t.piece.startsWith('stairs'))) continue;
      this.hideTile(t);
      out.push({ piece: t.piece, world: t.world });
    }
    return out;
  }

  /** Live walkable tiles overlapping [sFrom, sTo] (or lying wholly inside it with `whole`). */
  tilesIn(sFrom: number, sTo: number, whole = false): TileSlot[] {
    const out: TileSlot[] = [];
    for (const sec of this.sections) {
      for (const t of sec.tiles) {
        if (!t.alive) continue;
        if (whole ? t.sNear >= sFrom && t.sFar <= sTo : t.sFar > sFrom && t.sNear < sTo) out.push(t);
      }
    }
    return out;
  }

  /**
   * Round 11, for the obstacle director: the separable causeway slabs in [sFrom, sTo] (live 4 m floor
   * tiles; not the plaza slabs or stairs). Each has its world matrix and s-span: hide it with
   * hideTile() and animate a debris copy of `piece` from `world` (drifting apart, tilting, sinking).
   * The 'stepping' sections are built for this: every slab on its own pier over open water.
   */
  slabsIn(sFrom: number, sTo: number): TileSlot[] {
    return this.tilesIn(sFrom, sTo).filter((t) => t.piece !== 'floor_wide_0' && !t.piece.startsWith('stairs'));
  }

  /** The live tile under arc length `s`, if any. */
  tileAt(s: number): TileSlot | undefined {
    for (const sec of this.sections) for (const t of sec.tiles) if (t.alive && s >= t.sNear && s < t.sFar) return t;
    return undefined;
  }

  /**
   * World round 29: hide the masonry under the way (the slabs' piers) overlapping [sFrom, sTo] — a
   * cave-in's footprint, so its trough is open from end to end. Returns how many went.
   */
  hideUnder(sFrom: number, sTo: number): number {
    let n = 0;
    for (const sec of this.sections) {
      for (const t of sec.under) {
        if (!t.alive || t.sFar <= sFrom || t.sNear >= sTo) continue;
        t.alive = false;
        this.under.hide(t);
        n++;
      }
    }
    return n;
  }

  /** Hide one walkable tile (it stays allocated until its section despawns). */
  hideTile(t: TileSlot): void {
    if (!t.alive) return;
    t.alive = false;
    this.tiles.hide(t);
  }

  tick(time: number, s = 0): void {
    this.fallMat.uniforms.uTime!.value = time;
    const sd = atmosphereUniforms.fogSunDir.value;
    (this.fallMat.uniforms.uSun!.value as THREE.Vector3).set(sd.x, sd.y, sd.z);
    foamTime.value = time;
    // The spray around the nearest falls ahead of the runner (then the ones just behind) wets the stone.
    this.feet.length = 0;
    for (const sec of this.sections) if (sec.s0 + sec.len >= s - 4) for (const f of sec.feet) this.feet.push(f);
    for (const sec of this.sections) if (sec.s0 + sec.len < s - 4) for (const f of sec.feet) this.feet.push(f);
    updateCaustics(time, this.feet);
  }
  private feet: THREE.Vector4[] = [];

  /** Every prepared section variant's merged props (for shader and upload warm-up). */
  variantGroups(): THREE.Object3D[] {
    return [...this.variants.values()].flat().map((v) => v.group);
  }

  get tileMeshes(): THREE.InstancedMesh[] {
    return [...this.tiles['meshes'].values(), ...this.under['meshes'].values()];
  }
}

/**
 * Runtime finishing for the round-3 stage pieces (once per kit): the golden faces are metal, and
 * the plants clinging to a cliff shade as a mass leaning out toward the path and the sky, not as one
 * dome the size of the cliff (the loader's radial foliage normals).
 */
function stageKit(kit: Kit): void {
  // Round 5: the jungle clumps come in on a material of their own so the loader keeps their authored
  // normals; they draw with (and merge into) the one leaf material.
  // The optimizer quantizes UVs per material (KHR_texture_transform on each material's map), so
  // the clumps' UVs are brought into the leaf material's frame before they share its draw call.
  const lj = (kit.mat.get('leaf_jungle') as THREE.MeshStandardMaterial | undefined)?.map;
  const lf = (kit.mat.get('leaf') as THREE.MeshStandardMaterial | undefined)?.map;
  let uvFix: THREE.Matrix3 | null = null;
  if (lj && lf) {
    lj.updateMatrix();
    lf.updateMatrix();
    uvFix = new THREE.Matrix3().copy(lf.matrix).invert().multiply(lj.matrix);
  }
  for (const [name, key] of kit.matOf) {
    if (key !== 'leaf_jungle') continue;
    kit.matOf.set(name, 'leaf');
    const g = kit.geo.get(name);
    if (g) g.userData.authoredNormals = true;
    const uv = g?.getAttribute('uv') as THREE.BufferAttribute | undefined;
    if (uv && uvFix && !g!.userData.uvFixed) {
      g!.userData.uvFixed = true;
      uv.applyMatrix3(uvFix);
      uv.needsUpdate = true;
    }
  }
  const leaf = kit.mat.get('leaf');
  if (leaf) upgradeLeafMaterial(leaf);
  // World round 23: leaves and plants dissolve at the lens (crash and fall cameras swing close past them).
  if (leaf) patchNearFade(leaf);
  if (kit.mat.get('flora')) patchNearFade(kit.mat.get('flora')!);
  // (World round 29: and the plants over a ledge's cave-in go with the floor: see water.ts patchDryClip.)
  if (leaf) patchDryClip(leaf);
  // World round 17: the moss cushions get their own material (fibre normal, colour breakup, fuzz).
  const flora = kit.mat.get('flora');
  if (flora && !kit.mat.has('moss')) {
    kit.mat.set('moss', makeMossMaterial(flora));
    patchDryClip(kit.mat.get('moss')!);
    for (const n of ['moss_0', 'moss_1', 'moss_2']) if (kit.matOf.has(n)) kit.matOf.set(n, 'moss');
  }
  // World round 20: lily pads get their own material (deep waxy green, sheen, bob).
  if (flora && !kit.mat.has('lily')) {
    kit.mat.set('lily', makeLilyMaterial(flora, foamTime));
    for (const n of ['lily_0', 'lily_1', 'lily_2']) if (kit.matOf.has(n)) kit.matOf.set(n, 'lily');
  }
  for (const key of ['stoneA', 'stoneB', 'floor', 'rock', 'cliff', 'statue', 'glyph', 'wood', 'temple']) {
    const m = kit.mat.get(key);
    // Detail normals strongest underfoot, where the camera is closest.
    // (Round 23: the gate jambs and dressed blocks the route passes within 2-3 m of — temple, statue,
    // glyph stone — read as plain flat cards at 0.6: they get the masonry's 0.9.)
    // (World round 26: the boulders too — the rolling boulder and the rockfall's rocks pass within a
    // metre or two of the lens and read as a low-detail sponge at 0.6.)
    const detail = key === 'floor' ? 1 : key === 'stoneA' || key === 'stoneB' || key === 'temple' || key === 'statue' || key === 'glyph' || key === 'rock' ? 0.9 : key === 'wood' ? 0.4 : 0.6;
    // (World round 28: the world's stone family on the masonry — half of it on the natural rock — and
    // weathering on both; see caustics.ts FRAG_FAMILY.)
    const natural = key === 'rock' || key === 'cliff';
    const family = key === 'wood' ? 0 : natural ? 0.45 : 1;
    const vary = key === 'wood' ? 0 : natural ? 0.6 : 1;
    if (m) patchWetStone(m, key !== 'floor', natural, detail, key === 'floor', key === 'floor', false, family, vary, key === 'stoneA' || key === 'stoneB' || key === 'glyph', key === 'glyph');
    // (World round 29: the cliff faces re-textured near the lens: see caustics.ts FRAG_CLIFF.)
    if (m && key === 'cliff') patchCliff(m);
    if (m && key === 'rock') patchRock(m);
  }
  // World round 31: the re-baked cliff (blender/cliff_surface.py: a true 0.13 at the median, grey-tan) beside
  // the masonry's pale stones: a shade darker and warmer, weathered rock behind dressed blocks.
  const cliff = kit.mat.get('cliff') as THREE.MeshStandardMaterial | undefined;
  if (cliff && !cliff.userData.toned) {
    cliff.userData.toned = true;
    cliff.color.multiply(new THREE.Color(0.74, 0.68, 0.59));
  }
  // World round 16: the bark scan bakes very dark (mean albedo ≈ 0.016 linear, a quarter of real bark):
  // in the shade of a canopy the giant roots and trunks went flat black. Lift it to ~0.065 (dark bark).
  const bark = kit.mat.get('bark') as THREE.MeshStandardMaterial | undefined;
  if (bark && !bark.userData.lifted) {
    bark.userData.lifted = true;
    bark.color.multiplyScalar(4);
  }
  // World round 23: real furrows on the near bark (the giant roots arch right beside the camera).
  // (World round 29: along each root, log and limb: see grain.ts.)
  bakeGrain(kit);
  // World round 31: which block each vertex of the masonry is of, and how deep in its mass each leaf.
  bakeVertices(kit);
  if (bark) patchBark(bark);
  // (World round 30: and a piece of it may dissolve at the lens — the jump log once cleared: obstacles.ts.)
  if (bark) patchLensKeep(bark);
  const gold = kit.mat.get('gold') as THREE.MeshStandardMaterial | undefined;
  if (gold && !gold.userData.staged) {
    gold.userData.staged = true;
    gold.metalness = 1;
    gold.metalnessMap = null;
    gold.envMapIntensity = 1.35;
    // A little self-light in the leaf: the face must read as gold even in shade, at the end of a valley.
    gold.emissive = new THREE.Color(0xffc56a);
    gold.emissiveMap = gold.map;
    gold.emissiveIntensity = 0.32;
    gold.needsUpdate = true;
  }
  const lean = new THREE.Vector3(-0.55, 0.85, 0.05).normalize();
  const n = new THREE.Vector3();
  for (const [name, g] of kit.geo) {
    // (Round 9: the cliff plants are clumps with authored normals; only card-built ones lean.)
    if (!name.endsWith('_veg') || g.userData.staged || g.userData.authoredNormals) continue;
    g.userData.staged = true;
    const nrm = g.getAttribute('normal') as THREE.BufferAttribute | undefined;
    if (!nrm) continue;
    for (let i = 0; i < nrm.count; i++) {
      n.fromBufferAttribute(nrm, i).multiplyScalar(0.35).add(lean).normalize();
      nrm.setXYZ(i, n.x, n.y, n.z);
    }
    nrm.needsUpdate = true;
  }
}

let leafDepthMat: THREE.MeshDepthMaterial | null = null;
/**
 * The leaves' shadow: their alpha-tested cards, opened up by world-space holes so a canopy throws
 * dappled light (pools of sun between the shade) rather than one solid shadow.
 */
function leafDepth(kit: Kit): THREE.MeshDepthMaterial {
  if (leafDepthMat) return leafDepthMat;
  const leaf = kit.mat.get('leaf') as THREE.MeshStandardMaterial | undefined;
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: leaf?.map ?? null, alphaTest: 0.5, side: THREE.DoubleSide });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vDapW;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvDapW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vDapW;
        float dapH(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
        float dapN(vec3 p) { vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(mix(dapH(i), dapH(i + vec3(1,0,0)), f.x), mix(dapH(i + vec3(0,1,0)), dapH(i + vec3(1,1,0)), f.x), f.y),
                     mix(mix(dapH(i + vec3(0,0,1)), dapH(i + vec3(1,0,1)), f.x), mix(dapH(i + vec3(0,1,1)), dapH(i + vec3(1,1,1)), f.x), f.y), f.z); }`)
      .replace('#include <alphatest_fragment>', `#include <alphatest_fragment>
        if (dapN(vDapW * 1.3) * 0.65 + dapN(vDapW * 3.1) * 0.35 < 0.47) discard;`);
  };
  m.customProgramCacheKey = () => 'leaf-dapple';
  leafDepthMat = m;
  return m;
}

function disposeGroup(g: THREE.Group) {
  g.traverse((o) => {
    (o as THREE.Mesh).geometry?.dispose();
    (o.userData.lod as THREE.BufferGeometry | undefined)?.dispose();
  });
}
