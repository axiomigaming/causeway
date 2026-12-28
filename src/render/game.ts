import * as THREE from 'three';
import { qaWorldSeed } from '../world/qa';
import { autoCeiling, isMobile, QUALITY, type QualityLevel } from '../config/quality';
import { multiplierAtSmooth } from '../engine/curve';
import { Rng, hashString } from '../engine/rng';
import { loadKit, pickAssetSet, wind, type Kit } from '../world/assets';
import { rehearse, SkyCube, tuneTextures, warmUp } from './perf';
import { FrameGovernor, GpuProbe } from './governor';
import { installShadowEdgeFade } from './shadows';
import { LeanShadows } from './leanShadows';
import { ContactShadow } from './contact';
import { installAtmosphere, patchFogUniforms, setAtmosphereMist, setAtmosphereSun, setSkyLook } from '../world/atmosphere';
import { causticUniforms, lensKeepDepth, patchWetStone, ensureDetailMap } from '../world/caustics';
import { Rain } from './rain';
import { resetMood, setWorldDrive, stepMood, worldMood, worldTierUp } from '../world/mood';
import { Debris } from '../world/debris';
import { forward } from '../world/path';
import { CRASH_CLIPS, crashStaging, escapeStaging, intensityOf, nextBeat, progression, type CrashKind, type CrashStaging, type EscapeStaging, type Progression } from '../world/choreo';
import { Runner, setRunnerLight, type RunnerAnim } from '../world/runner';
import { isLand, PATH_HALF } from '../world/sections';
import { Track, isUnderWay, type TileSlot } from '../world/track';
import { HEMI_REF, type Look } from '../world/look';
import { WATER_Y, Water } from '../world/water';
import { foliageUniforms } from '../world/foliage';
import { Ambient } from './ambient';
import { CameraRig } from './cameraRig';
import { Motes, Particles } from './particles';
import { Spray } from './fxSpray';
import { Fx } from './fx';
import { escapeScale, fallScale, nextDangerCue, revealHold, type DangerCue, type EscapeScale } from './fxScale';
import { Post } from './post';
import { ObstacleDirector } from './obstacles';

export type Stage = 'title' | 'setup' | 'lead' | 'run' | 'crash' | 'cashout';

/** What the audio layer hears from the world. Implemented by AudioEngine. */
export interface WorldSounds {
  footstep(strength: number, surface: 'stone' | 'wood'): void;
  impact(size: number, water: boolean): void;
  tremor(strength: number): void;
  run(intensity: number, running: boolean, speed: number): void;
  crash(kind: string): void;
  escape(): void;
  whoosh(): void;
  /** A heavy landing at its exact frame: the gate slab, the biggest rockfall block. Optional. */
  slam?(size: number): void;
  /** The section type underfoot, so footsteps and ambience can follow the ground (optional). */
  setSection?(type: string | null | undefined): void;
  /**
   * A named one-shot from the world, `strength` 0..1 (optional; the audio layer may ignore names it
   * does not know). Events: 'dust_burst' (a wall blows out dust beside the runner), 'stones_skitter'
   * (small stones across the path), 'tier_up' (a run tier arrives: 2, 5, 10, 25×). Stones dropping
   * into the water already sound through impact(size, true).
   */
  event?(name: string, strength: number): void;
  /** The world's style (world/style.ts: turquoise, jade, lagoon, dry, rainforest), once per new world. */
  setWorldStyle?(name: string): void;
  /**
   * Seconds until the score's next bar line (downbeat), or null when no score is running. The
   * progression director lands a tier-up's visual punch on it, together with the music's accent.
   */
  nextDownbeat?(): number | null;
  /**
   * The tier change the music is about to land, if any: `in` seconds until the new layer's downbeat
   * (its fill already rolling); null when none is pending or the theme is not playing.
   */
  tierLanding?(): { tier: number; in: number } | null;
}

const UP = new THREE.Vector3(0, 1, 0);
/** Round 11 crescendo targets: a low, red dusk sun and a bruised slate haze. */
const DUSK_SUN = new THREE.Color(0xff8a52);
const OMINOUS_FOG = new THREE.Color(0x4f5866);
// The runner's lift (camera round 2): the golden look's hemisphere colours scaled to the luminance of
// the lift's old fixed colours (sky 0.62/0.68/0.78, ground 0.46/0.36/0.28), so that look is unchanged.
const lumOf = (c: THREE.Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
const RUNNER_SKY_SCALE = 0.674 / lumOf(new THREE.Color(0x9fd0c8));
const RUNNER_GROUND_SCALE = 0.375 / lumOf(new THREE.Color(0x8a5a3a));
const SHADOW_U = new THREE.Vector3();
const SHADOW_V = new THREE.Vector3();

const nullSounds: WorldSounds = { footstep() {}, impact() {}, tremor() {}, run() {}, crash() {}, escape() {}, whoosh() {}, slam() {} };

/** Presentation intensity from the multiplier (see world/choreo: the progression model). */
export { intensityOf };

export function speedOf(intensity: number): number {
  // Round 13: 5 m/s at tier 0 read as a jog. He sprints for his life from the first second (6.5 m/s:
  // 1.8 stride cycles/s on round 31's run, a real runner's turnover at that pace, under the cap so the
  // feet never skate) and climbs to ~13 m/s.
  return Math.max(6.5, 5.0 + 7.6 * Math.pow(intensity, 0.85));
}

const DUST = new THREE.Color('#d9b48a');
const DUST_DARK = new THREE.Color('#8a7058');
const BUBBLE = new THREE.Color('#c4d2cf');
/** Round 20: dust turning in the ledge's shaft of sun. */
const MOTE = new THREE.Color('#fff0cf');
const DOWN = new THREE.Vector3(0, -1, 0);
/** Round 20: the ledge crash's drop onto the lower course (fall_drop's root drop) and its landing time. */
const LEDGE_DROP = 2.75;
const LEDGE_LAND = 0.93;
/** Half the ledge undercroft's width (inside the way's edge, in front of the world's foundations). */
const LEDGE_HALF = PATH_HALF - 0.6;
/** Round 20 (coordinator, ledge0 review): the cave-in is a beat of its own. He runs on this long
 *  while cracks race across the floor round him, then it gives (fall_drop starts). */
const LEDGE_RUN = 0.5;
/** How far behind him the floor goes with it (m): the close-in's lens comes down into the open
 *  trough there, not under floor that still stands. */
const LEDGE_BACK = 2.4;
/** Camera round 8: the ledge's hold is chosen once the trough has settled, from this long after he lands (world s)… */
const LEDGE_SETTLE_MIN = 0.15;
/** …and no later than this, whatever still moves (the hold must be reached before the card lands). */
const LEDGE_SETTLE_MAX = 0.4;
/** Camera round 8: the ledge's shaft is set down this long after he lands if the hold is not chosen by then. */
const LEDGE_SHAFT_LATE = 2;
/** Fill light in the undercroft: the stone's albedo added as emission (out of the sun down there,
 *  the masonry, the floor and his body ran together brown on brown). (World round 29: the bounce of
 *  the sun shaft off the floor and walls, stronger — the desktop end shot in a dark stone world was
 *  murky.) (FX round 9: 0.65 → 0.06. Laid on evenly, it washed every joint and edge out of the trough: a
 *  flat, hazy pink the figure sank into. The open sky lights the shade now, and the staging fill, which has a
 *  direction, does the rest: see Game.endFill.) */
const LEDGE_FILL = 0.06;
/**
 * FX round 9: the strength of the water's own splash (its rings and churned core, src/world/water.ts) where a
 * body goes in. At 1.2 its core — a white disc with a dark eye in its noise — was the bright "donut" / "8" on the
 * water a second after the entry (the bubbles and mist were not it: hidden, it stayed). The white water and
 * the foam over the hole are fxSplash's; the water keeps its rings.
 */
const BODY_RIPPLE = 0.5;
/**
 * FX round 9: the fall's end-shot staging fill per crash kind (see Game.endFill): the ledge (its trough's wall and
 * the fallen slabs a dark mass beside the card) and the pier (a dark scene, the pier half in shade) most.
 */
const END_FILL: Record<string, number> = { ledge: 1, pillar: 1, trip: 0.6, rockfall: 0.5, gate: 0.5, default: 0.4 };
/** How far the end-shot fill comes up at full strength (× the world's fill), and the figure's extra sky lift. */
const END_FILL_GAIN = 1.3;
const END_FIGURE_LIFT = 0.35;
/**
 * Crash round 6, the trip: the hooked drum rolls after him and comes to rest across his calves at
 * fall_trip's clip time TRIP_PIN_T (s), TRIP_PIN_AT m beyond where the clip starts (the calves'
 * middle as he lies, blender/runner_anim.py PIN_Y), its centre TRIP_PIN_LIFT m higher than on the
 * floor (it lies on his legs).
 */
/** Crash round 6, the second chasm: he runs on this long while the floor cracks, then it gives under him. */
const CHASM_RUN = 0.4;
const TRIP_PIN_T = 1.65;
const TRIP_PIN_AT = 2.62;
const TRIP_PIN_LIFT = 0.17;
/**
 * Crash round 6, the rockfall (fall_rock): the stone that drives him flat meets the top of his back at
 * clip time ROCK_HIT_T (s), ROCK_HIT_Y m on from where he stops and (its centre) ROCK_HIT_Z m up
 * (blender/runner_anim.py, fall_rock frame 17).
 */
const ROCK_HIT_T = 16 / 30;
const ROCK_HIT_Y = 0.4;
const ROCK_HIT_Z = 1.25;
/** fall_rock_b: the block lands across his shins at ROCK_PIN_T (s), its middle ROCK_PIN_Y m on from where he
 *  stops, its underside ROCK_PIN_TOP m up (on top of his shins as he lies; frames 28 on). */
const ROCK_PIN_T = 27 / 30;
const ROCK_PIN_Y = 0.02;
const ROCK_PIN_TOP = 0.17;
/**
 * Round 20 (character agent): the celebration clips' slowing steps (win_cheer, win_pump,
 * win_cheer_big, win_leap, win_salute) are keyed for the ground speed falling from run pace
 * (5.6 m/s) to a stand over the clip's first T s: 4.5 m/s at 0.17 s, 3.4 at 0.37, 2.3 at 0.6, 1.5
 * at 0.87, 0 at 1.0 (T = 1). The root follows that curve so the planted feet plant.
 */
const CLIP_PACE = 5.6;
/** The run-on's speed at fraction u of it: from v0 to the clip's pace on a smoothstep (peak 1.5·Δv/T). */
function runOnSpeed(v0: number, u: number): number {
  return v0 + (CLIP_PACE - v0) * u * u * (3 - 2 * u);
}
const BRAKE_KEYS: [number, number][] = [[0, 1], [0.17, 4.5 / 5.6], [0.37, 3.4 / 5.6], [0.6, 2.3 / 5.6], [0.87, 1.5 / 5.6], [1, 0]];
function brakeCurve(u: number): number {
  if (u <= 0) return 1;
  if (u >= 1) return 0;
  for (let i = 1; i < BRAKE_KEYS.length; i++) {
    const [u1, v1] = BRAKE_KEYS[i]!;
    const [u0, v0] = BRAKE_KEYS[i - 1]!;
    if (u <= u1) return v0 + ((v1 - v0) * (u - u0)) / (u1 - u0);
  }
  return 0;
}
/** A box whose faces carry one texture repeat per `tile` metres (BoxGeometry maps 0..1 per face). */
function boxAtDensity(w: number, h: number, d: number, tile: number): THREE.BoxGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  const uv = g.attributes.uv as THREE.BufferAttribute;
  // Faces in order +x, -x, +y, -y, +z, -z; four vertices each (one segment).
  const dims: [number, number][] = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  for (let f = 0; f < 6; f++) {
    const [a, b] = dims[f]!;
    for (let i = f * 4; i < f * 4 + 4; i++) uv.setXY(i, (uv.getX(i) * a) / tile, (uv.getY(i) * b) / tile);
  }
  uv.needsUpdate = true;
  return g;
}

/** ∫₀¹ brakeCurve: the braking distance is v0 · T · BRAKE_AREA. */
const BRAKE_AREA = BRAKE_KEYS.slice(1).reduce((a, [u1, v1], i) => a + ((u1 - BRAKE_KEYS[i]![0]) * (v1 + BRAKE_KEYS[i]![1])) / 2, 0);
/** Tints for the lit dust clouds (multiplied by their sun and shade colours). */
const DUST_T = new THREE.Color(0.92, 0.76, 0.6);
const DUST_BASE = DUST_T.clone();
/**
 * FX round 34: the dust is the world's own stone, ground up: pale, with a share of the warm earth in it. One tan for
 * every world, it stood orange between green and grey walls. (Set in place with the world: every puff takes DUST_T.)
 */
function setDust(colour: readonly [number, number, number], k: number): void {
  const m = Math.max(...colour, 1e-3);
  const y = Math.min(1, 0.72 + 0.4 * (0.2126 * colour[0] + 0.7152 * colour[1] + 0.0722 * colour[2]));
  const c = colour.map((v) => (0.88 * 0.55 + (v / m) * 0.45) * y) as [number, number, number];
  DUST_T.copy(DUST_BASE).lerp(new THREE.Color(...c), 0.62 * k);
}
/** Queue and cloud tag for run-time danger cues (cleared on an escape). */
const CUE = 1;

export class Game {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly rig: CameraRig;
  private kit!: Kit;
  private track!: Track;
  private runner!: Runner;
  private water!: Water;
  private debris!: Debris;
  /** Round 13: set pieces on the way (log jumps, slides, vaults, leaps, near misses). */
  private obstacles!: ObstacleDirector;
  private particles = new Particles(1100);
  /** Round 19: splash spray as streaks along their motion (fxSpray). */
  private spray = new Spray(320);
  /** Round 20: grit and chips falling with him, streaked by their speed (the drop reads as a drop). */
  private grit = new Spray(240, '#4a3b2b');
  private motes = new Motes(420);
  private rain = new Rain();
  private contact = new ContactShadow(); // grounds the runner on every tier
  private ambient = new Ambient(); // world art: birds, butterflies, leaves
  /** Cinematic effects: lit dust, water shockwaves, cracks, birds, sun shafts, escape rim. */
  private cine = new Fx();
  private lastJolt = -1;
  private dangerIn = 3;
  private fxMotion: 'full' | 'reduced' | null = null;
  private post!: Post;
  // Round 11: a stronger, warmer golden-hour key (the references: low sun, deep shade, high contrast).
  private sun = new THREE.DirectionalLight(0xffd29c, 15.5);
  private sunDir = new THREE.Vector3(0.4, 0.25, -0.8);
  /** The sun as rendered in the panorama; `sunDir` is this turned by `skyYaw`. */
  private sunBase = new THREE.Vector3(0.4, 0.25, -0.8);
  /** The sky, its light and the sun turn slowly with the route's heading, so the sun stays ahead. */
  private skyYaw = 0;
  private shadowExtent = 20;
  private fill = new THREE.DirectionalLight(0xffd8b0, 1.15);
  private hemi = new THREE.HemisphereLight(0x9fd0c8, 0x8a5a3a, 0.4);
  /** The world's time-of-day look last applied (round 11; see world/look.ts). */
  private lookApplied: Look | null = null;
  private styleApplied: unknown = null;
  private mistAmount = 1;
  private tmpHead = new THREE.Vector3(); // perf
  private tmpSize = new THREE.Vector2(); // perf
  // Frame clock on performance.now (THREE.Clock is deprecated in r186 and warned on every load).
  private clock = {
    last: 0,
    start() {
      this.last = performance.now();
    },
    getDelta() {
      const now = performance.now();
      const d = this.last ? (now - this.last) / 1000 : 0;
      this.last = now;
      return d;
    },
  };
  private raf = 0;
  private visible = true;
  sounds: WorldSounds = nullSounds;

  stage: Stage = 'title';
  private stageT = 0;
  /** Returns ms since the run started on the server clock, or null before it starts. */
  elapsed: () => number | null = () => null;
  private frozenMult: number | null = null;
  private s = 0;
  private speed = 0;
  private yawPrev = 0;
  private aheadFrame = { pos: new THREE.Vector3(), yaw: 0 };
  private stairCool = 0;
  private timeScale = 1;
  private worldT = 0;
  private fx = { danger: 0, cold: 0, gold: 0, flash: 0, fade: 0, bloom: 0 };
  private cosmetic = new Rng(1);
  private qualityLevel: QualityLevel;
  private fading: { dir: 1 | -1; done?: () => void } | null = null;
  /** The governor changed the tier (down: the one above is more than this device holds). */
  onAutoTier: (to: QualityLevel, down: boolean) => void = () => {};
  autoQuality = true;
  motion: 'full' | 'reduced' = 'full';

  /** Live readout for the HUD (read by rAF in the UI, never through React state). */
  readonly live = { mult: 1, intensity: 0, speed: 0, distance: 0, tier: 0, drive: 0, heat: 0 };
  /** The run's progression (choreo.progression of the multiplier on screen); updated every frame. */
  private prog: Progression = progression(1);

  private constructor(
    private canvas: HTMLCanvasElement,
    quality: QualityLevel,
  ) {
    this.qualityLevel = quality;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false, depth: true });
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.info.autoReset = false;
    this.rig = new CameraRig(canvas.clientWidth / Math.max(1, canvas.clientHeight));
    this.rig.constrain = (p) => this.corridor(p);
    // (Camera round 5: the ceiling and the duck act on the shot before it is framed — after it, the
    // duck's drop and lean put his head behind the phone's multiplier — the guard after the framing.)
    this.rig.preFrame = (dt) => this.ceiling(dt);
    this.rig.preOutput = (dt) => this.guardCamera(dt);
    this.rig.occlude = (a, b) => this.occluder(a, b);
    this.rig.holdSight = (a, b) => this.holdSight(a, b);
    this.rig.holdBlocked = (p) => this.holdBlocked(p);
    this.rig.holdLeaf = (a, b) => this.leafSight(a, b);
    // (Camera round 8: the ledge's hold is chosen against the corridor as it will be with the card
    // up, and against the trough as it lay when it settled: see CameraRig.pitSettled.)
    this.rig.holdConstrain = (p) => this.corridor(p, 1);
    this.rig.holdFreeze = (on) => this.freezeHold(on);
  }

  static async create(canvas: HTMLCanvasElement, quality: QualityLevel, onProgress: (p: number, label: string) => void): Promise<Game> {
    const g = new Game(canvas, quality);
    await g.init(onProgress);
    return g;
  }

  private async init(onProgress: (p: number, label: string) => void) {
    onProgress(0.02, 'Unearthing the ruins');
    const assetSet = pickAssetSet(this.qualityLevel);
    this.kit = await loadKit((a, b) => onProgress(0.05 + 0.65 * (a / b), 'Unearthing the ruins'), assetSet); // perf: asset set by tier/device
    const q = QUALITY[this.qualityLevel];
    const { scene, kit } = this;

    kit.backdrop.mapping = THREE.EquirectangularReflectionMapping;
    // perf (round 9): the sky as a 1024 cube without depth (three's own conversion: 2048 + depth, 224 MB).
    this.sky = new SkyCube(this.renderer, kit.backdrop, assetSet === 'mobile');
    scene.background = this.sky.texture;
    scene.backgroundIntensity = 0.92; // round 8: a deeper sky, less of a pale veil over the top of the frame
    this.lightFromSky();
    // The sky fills the shade; sunlit sandstone bounces warm light back into it, so shade reads
    // warm umber (as in the references), never grey.
    scene.environmentIntensity = 0.2; // round 11: deeper shade
    // Round 5: the sky fill leans teal-green (the jungle canopy and the water) against the warm key, so
    // shade reads cool and deep instead of the whole frame going one terracotta tone.
    scene.add(this.hemi); // round 11: deeper, cooler shade against the warm key (the look sets it per world)
    // Bounce from the sunlit causeway behind the lens: the sun is ahead, so without it every face
    // the camera sees (the runner's back, the wall faces) would sit in flat shade.
    this.fill.position.set(0, 0.35, 1);
    scene.add(this.fill, this.fill.target);
    // World art: height fog with sun in-scattering (replaces three's fog chunks before compile).
    installAtmosphere(scene, kit.sunDir);

    this.sunBase.copy(kit.sunDir);
    this.sunDir.copy(kit.sunDir);
    this.sun.castShadow = true;
    // A low sun: long, crisp shadows. The box is tight around the runner (it follows, snapped to
    // texels so edges do not crawl); depth bias small for the long range, normal bias kills acne.
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.06;
    // Filter radius in texels (PCF: 5 rotated taps): a touch wider than 1 so edges are not stair-stepped.
    this.sun.shadow.radius = 1.4;
    installShadowEdgeFade();
    const sc = this.sun.shadow.camera;
    sc.near = 1;
    sc.far = 130; // casters within ~55 m sunward only: far scenery must not blanket the causeway in a low sun
    scene.add(this.sun, this.sun.target);
    // The sun disc itself, hot enough to bloom.
    const sunDisc = new THREE.Mesh(
      new THREE.PlaneGeometry(160, 160),
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        fog: false,
        blending: THREE.AdditiveBlending,
        vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
        fragmentShader: `varying vec2 vUv; void main(){ float d = length(vUv - 0.5) * 2.0;
          float core = smoothstep(0.14, 0.1, d) * 14.0;
          float halo = exp(-d * 5.0) * 0.45 + exp(-d * 14.0) * 2.0;
          gl_FragColor = vec4(vec3(1.0, 0.88, 0.7) * (core + halo) * smoothstep(1.0, 0.8, d), 1.0); }`,
      }),
    );
    sunDisc.name = 'sunDisc';
    this.sunDisc = sunDisc;
    scene.add(sunDisc);

    this.water = new Water(this.sky.water, this.sunDir);
    scene.add(this.water.mesh);
    this.track = new Track(kit);
    scene.add(this.track.root);
    this.debris = new Debris(kit);
    this.debris.onImpact = (e) => this.onDebrisImpact(e);
    // Round 20: what sinks breathes bubbles for a while (the splash's own bubbles are separate).
    this.debris.onBubbles = (p, k) => {
      this.splashBubbles(p, 0.3 + 0.4 * k, 0.3 + 0.5 * k);
      if (k > 0.4 && this.worldT - this.lastBubbleSound > 0.5) {
        this.lastBubbleSound = this.worldT;
        this.sounds.event?.('water_bubbles', k);
      }
    };
    scene.add(this.debris.root);
    this.lean = new LeanShadows(kit, this.track, () => this.s, this.sun, this.debris.root); // perf: phones' sun shadows
    scene.add(this.lean.root);
    this.runner = new Runner(kit);
    this.runner.rootMotion = true;
    this.runner.onFootstep = (foot, k) => this.footstep(foot, k);
    this.obstacles = new ObstacleDirector({
      s: () => this.s,
      speed: () => this.speed,
      running: () => this.stage === 'run',
      rng: () => this.cosmetic,
      frameAt: (s) => {
        const f = this.track.path.sample(s);
        return { pos: f.pos.clone(), yaw: f.yaw, fwd: forward(f.yaw), right: new THREE.Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw)) };
      },
      clearRun: (s0, s1) => this.clearRun(s0, s1),
      tiles: (s0, s1) =>
        // The world's separable causeway slabs (Track.slabsIn; the stepping sections are built of them).
        this.track
          .slabsIn(s0 - 4, s1 + 4)
          .filter((t) => t.alive && t.sNear >= s0 && t.sNear <= s1)
          .map((t) => ({ piece: t.piece, world: t.world, near: t.sNear, far: t.sFar, slot: t }))
          .sort((a, b) => a.near - b.near),
      hideTile: (t) => this.track.hideTile((t as unknown as { slot: TileSlot }).slot),
      add: (o) => this.scene.add(o),
      remove: (o) => {
        this.scene.remove(o);
        o.traverse((m) => {
          // Only the director's own geometries (kit geometries are shared and stay).
          const g = (m as THREE.Mesh).geometry;
          if (g && ![...this.kit.geo.values()].includes(g)) g.dispose();
        });
      },
      material: (key) => this.kit.mat.get(key),
      geometry: (piece) => this.kit.geo.get(piece),
      gait: () => this.runner.gait(),
      obstacle: (name, distance) => this.runner.obstacle(name, { distance }),
      debris: (piece, m, vel, spin, opts) => void this.debris.spawn(piece, m, vel, spin, () => null, opts),
      dust: (at, k, vel) =>
        this.cine.billows.puff(at.clone().setY(at.y + 0.2), { count: 2 + Math.round(3 * k), spread: 0.8 + k, jitter: 0.5, vel: (vel ?? new THREE.Vector3()).clone().setY(0.5 + k), size: [0.4, 1.4 + 1.6 * k], life: 1.2 + k, alpha: 0.3, tint: DUST_T, rise: 0.2, drag: 1.2, floor: at.y, group: CUE }),
      shake: (k) => this.rig.addTrauma(k),
      sound: (name, k) => this.sounds.event?.(name, k),
      cue: (name, k) => this.dangerCue(name, k, this.prog.intensity),
      lensBack: () => this.lensAlong(),
      spawnWorld: (kind, at, seed) => this.track.spawnObstacle(kind, at, seed),
      removeWorld: (o) => this.track.obstacles.remove(o as Parameters<Track['obstacles']['remove']>[0]),
      corners: (s0, s1) =>
        this.track.sections
          .filter((sec) => (sec.type === 'turnL' || sec.type === 'turnR') && sec.s0 >= s0 && sec.s0 <= s1)
          .map((sec) => ({ s0: sec.s0, s1: sec.s0 + sec.len, dir: (sec.type === 'turnL' ? 1 : -1) as 1 | -1 })),
      stepping: (s0, s1) => {
        for (let x = s0; x <= s1; x += 2) if (this.track.sectionAt(x)?.type === 'stepping') return true;
        return false;
      },
    });
    scene.add(this.runner.root);
    this.contact.attach(this.runner.root);
    scene.add(this.contact.mesh);
    scene.add(this.particles.points, this.motes.points, this.ambient.root, this.rain.mesh, this.spray.mesh, this.grit.mesh);
    this.spray.floor = WATER_Y - 0.05;
    this.grit.floor = WATER_Y - 0.05;
    // Cinematic fx (before the fog patch and the program warm-up below).
    this.cine.attachRunner(this.runner.root);
    scene.add(this.cine.root);
    // Materials made before the atmosphere was installed get its live uniforms too.
    scene.traverse((o) => {
      const m = (o as THREE.Mesh).material;
      if (m) for (const x of Array.isArray(m) ? m : [m]) patchFogUniforms(x);
    });

    onProgress(0.72, 'Laying the causeway');
    await this.track.prepare({ foliage: q.foliageDensity, scenery: q.sceneryDensity }, (i, n) => onProgress(0.72 + 0.23 * (i / n), 'Laying the causeway'));
    this.post = new Post(this.renderer, scene, this.rig.camera, q);
    this.lean.warm();
    this.lean.addFigure(this.runner.root);
    this.applyQuality(this.qualityLevel, false);
    this.newWorld('title');
    this.resize();
    onProgress(0.97, 'Lighting the way');
    // Full anisotropy, trilinear mips and the right colour space on every world texture.
    this.textureReport = tuneTextures(this.renderer, [scene, ...this.track.variantGroups()], this.kit.mat.values());
    // perf: every program and every upload now, not at the first fall, splash or escape.
    await rehearse(this.renderer, scene, this.rig.camera, this.rehearsalCast(), this.sun);
    warmUp(this.renderer, [scene, ...this.track.variantGroups()], this.kit.mat.values());
    this.debris.clear();
    this.ledgeCracks.clear();
    if (this.ledgeBed) {
      this.scene.remove(this.ledgeBed);
      this.ledgeBed = null;
      this.water.setDry(null);
    }
    onProgress(1, 'Ready');
    document.addEventListener('visibilitychange', this.onVisibility);
    // (After three's own listeners, which rebuild its state.)
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    this.clock.start();
    this.loop();
  }

  /** The environment's prefiltered light, from the kit's HDR. */
  private lightFromSky(): void {
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromEquirectangular(this.kit.env).texture;
    pmrem.dispose();
  }

  /** The GPU took the context away (memory pressure, a driver reset, a long spell in the background) or gave it back. */
  onContext: (lost: boolean) => void = () => {};
  private lost = false;
  private onContextLost = () => {
    this.lost = true;
    // (Let go of now: a delete after the restore would name the old context's objects.)
    this.scene.environment?.dispose();
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null as unknown as THREE.WebGLRenderTarget;
    this.onContext(true);
  };
  /**
   * three uploads geometry, images and programs again by itself; what was drawn once and kept only on
   * the GPU is drawn again here: the sky's cube, the environment's light, the sun's map. The round never
   * stopped (it runs on the server's clock), so the picture picks it up where it now is.
   */
  private onContextRestored = () => {
    this.onContext(false);
    this.renderer.setRenderTarget(null);
    this.lightFromSky();
    this.sky.convert();
    void rehearse(this.renderer, this.scene, this.rig.camera, this.rehearsalCast(), this.sun).finally(() => {
      this.probe = null;
      this.governor.rest();
      this.clock.getDelta();
      this.lost = false;
    });
  };

  private sunDisc!: THREE.Mesh;
  private sky!: SkyCube;
  private lean!: LeanShadows;
  /** QA: what tuneTextures changed, and any colour-space mismatches it saw. */
  textureReport: { changed: number; mismatches: string[] } = { changed: 0, mismatches: [] };

  /** Round 11: light and air for the current world's time-of-day look (a few uniforms, once per world). */
  private applyLook(): void {
    const L = this.track.look;
    if (L === this.lookApplied && this.track.style === this.styleApplied) return;
    this.styleApplied = this.track.style;
    this.lookApplied = L;
    this.sun.color.setHex(L.sun);
    this.sun.intensity = L.sunI;
    this.fill.intensity = L.fillI;
    this.hemi.color.setHex(L.hemiSky);
    this.hemi.groundColor.setHex(L.hemiGround);
    this.hemi.intensity = L.hemiI;
    this.scene.environmentIntensity = L.envI;
    this.scene.backgroundIntensity = L.skyI;
    const fog = this.scene.fog as THREE.FogExp2 | null;
    if (fog) {
      fog.color.setHex(L.fog);
      fog.density = L.fogDensity;
    }
    for (const key of ['stoneA', 'stoneB', 'floor', 'statue', 'glyph', 'temple']) {
      const m = this.kit.mat.get(key) as THREE.MeshStandardMaterial | undefined;
      m?.color.setRGB(...L.stoneTint);
    }
    // World round 12: the world's style — water colours and the season of the leaves.
    const st = this.track.style;
    this.water.setTint(st.waterShallow, st.waterDeep);
    for (const key of ['leaf', 'leaf_jungle']) {
      const m = this.kit.mat.get(key) as THREE.MeshStandardMaterial | undefined;
      m?.color.setRGB(0.84 * st.foliage[0], 0.9 * st.foliage[1], 0.76 * st.foliage[2]);
    }
    // Round 11: what makes a storm a storm (overcast sky, no sun, soft shadows, rain-wet stone).
    setSkyLook(L.skyTint ?? [1, 1, 1], L.skyDesat ?? 0, L.sunDisc === 0 ? 1 : 0);
    this.sunDisc.visible = (L.sunDisc ?? 1) > 0;
    this.sun.shadow.intensity = L.shadow ?? 1;
    causticUniforms.uRainWet.value = L.wet ?? 0;
    this.post.lookExposure = L.exposure ?? 1;
    setDust(this.track.stone.colour, this.track.stone.k);
  }

  private moodSun = new THREE.Color();
  private moodFog = new THREE.Color();
  private moodLeaves = -1;
  private gustPrev = 0;
  /** World round 33: how far the eye has opened under the trees (0..1), where and when it was last stepped. */
  private eyeK = 0;
  private eyeS = -1e9;
  private eyeT = 0;
  private liftSky = new THREE.Color();
  private liftGround = new THREE.Color();
  private liftSun = new THREE.Color();
  private gustAt = -1e9;
  private gustK = 0;
  /**
   * Round 11 crescendo, every frame: the look's light and air pushed toward a gathering storm (storm
   * look) or a deepening, ominous dusk (the others) by the run's drive (0..1), punctuated by gusts.
   */
  /** Hero landmarks already announced to the audio (once each, as they come into clear view). */
  private revealed = new Set<object>();

  private applyMood(d: number, g: number): void {
    // World round 16: a hero landmark comes into clear view ~55 m before its corner (presentation only).
    if (this.stage === 'run') {
      for (const l of this.track.landmarks.list) {
        const ahead = l.s - this.s;
        if (!this.revealed.has(l) && ahead < 58 && ahead > 10) {
          this.revealed.add(l);
          this.sounds.event?.('landmark_reveal', 0.6);
        }
      }
    }
    const L = this.lookApplied;
    if (!L) return;
    const storm = (L.rain ?? 0) > 0;
    // Light: the sun sinks and reddens (or dims behind the cloud), the shade cools and deepens.
    this.moodSun.setHex(L.sun);
    if (!storm) this.moodSun.lerp(DUSK_SUN, 0.55 * d);
    this.sun.color.copy(this.moodSun);
    this.sun.intensity = L.sunI * (1 - (storm ? 0.62 : 0.38) * d);
    this.sun.shadow.intensity = (L.shadow ?? 1) * (storm ? 1 - 0.45 * d : 1);
    this.fill.intensity = this.fillBase = L.fillI * (1 - 0.3 * d);
    // Sky and haze: darker, bruised slate; thicker air.
    const t = L.skyTint ?? [1, 1, 1];
    setSkyLook(
      [t[0] * (1 - 0.3 * d), t[1] * (1 - 0.3 * d), t[2] * (1 - 0.16 * d)],
      Math.min(1, (L.skyDesat ?? 0) + 0.35 * d),
      L.sunDisc === 0 ? 1 : 0.6 * d,
    );
    const fog = this.scene.fog as THREE.FogExp2 | null;
    if (fog) {
      fog.color.copy(this.moodFog.setHex(L.fog).lerp(OMINOUS_FOG, 0.5 * d));
      fog.density = L.fogDensity * (1 + 0.7 * d) * this.track.style.fog;
    }
    // Weather is part of the drive: every run starts calm (no rain, light wind), so every look has
    // headroom. The storm look opens as a still, overcast sky and breaks into wind, rain and lightning
    // as the run climbs; the clear looks gather wind and, at the very top, a first rain.
    const ss = (a: number, b: number) => {
      const x = Math.min(1, Math.max(0, (d - a) / (b - a)));
      return x * x * (3 - 2 * x);
    };
    const windBase = storm ? 1 + ((L.wind ?? 1) - 1) * ss(0.15, 0.7) : L.wind ?? 1;
    wind.uStrength.value = windBase * (1 + 1.6 * d + 2.2 * g);
    const rain = storm ? (L.rain ?? 0) * ss(0.3, 0.85) : ss(0.75, 1) * 0.6;
    this.rain.update(this.worldT, rain);
    causticUniforms.uRainWet.value = Math.min(1, (L.wet ?? 0) * (storm ? 0.15 + 0.85 * ss(0.3, 0.9) : d) + rain * 0.5);
    const bolts = (L.lightning ?? 0) * ss(0.55, 1) + (d > 0.8 ? (3 * (d - 0.8)) / 0.2 : 0);
    // Camera round 2: a tier-up's "flicker in the sky" is a flicker (the bolt's own 0.45 s double
    // flash, from the moment the gust kicks), not the gust itself: the gust decays over ~2 s, and
    // driving the hemi light ×3 with it washed the whole frame grey (a 25-level luma step at 2×).
    if (g > this.gustPrev + 0.05) {
      this.gustAt = this.worldT;
      this.gustK = g;
    }
    this.gustPrev = g;
    if (this.worldT < this.gustAt) this.gustAt = -1e9; // the world clock restarted
    const gt = this.worldT - this.gustAt;
    const flick = gt >= 0 && gt < 0.45 ? Math.max(Math.exp(-gt * 18), gt > 0.16 ? Math.exp(-(gt - 0.16) * 14) * 0.8 : 0) : 0;
    const f = Math.max(this.lightning(this.worldT, bolts), storm ? flick * this.gustK * 0.8 * ss(0.3, 0.8) : 0);
    // World round 33: the eye opens in the woods. Where the crowns close over the way the frame stood at half the
    // light of the open causeway, its crowns black (worst on the high tier, whose canopies are whole): the exposure
    // and the sky's fill come up under the trees over a second or two, and go down again out of them.
    const eyeTo = this.track.canopyAt(this.s + 6);
    const jump = Math.abs(this.s - this.eyeS) > 12; // (a new world: no easing in from the last one's)
    this.eyeS = this.s;
    this.eyeK += (eyeTo - this.eyeK) * (jump ? 1 : 1 - Math.exp(-Math.min(0.1, Math.max(0, this.worldT - this.eyeT)) * 1.6));
    this.eyeT = this.worldT;
    this.post.lookExposure = (L.exposure ?? 1) * (1 + 0.3 * this.eyeK);
    this.hemi.intensity = L.hemiI * (1 + 0.5 * this.eyeK) * (1 - 0.25 * d) * (1 + f * 3.5);
    this.scene.backgroundIntensity = L.skyI * (1 - 0.35 * d) * (1 + f * 2.5 + 0.1 * g);
    // Camera round 2 (with the character agent): the runner's readability lift takes after the
    // world's own light, so he no longer keeps a fixed glow through the storm, the dusk of the climb
    // and a lightning flash. The fill follows the hemisphere (its colours, half desaturated and scaled
    // so the golden look reproduces the old lift; its strength relative to that look's 0.4); the warm
    // rim follows the sun (its hue, and its strength relative to 15.5, not the hemi's).
    const soft = (c: THREE.Color, out: THREE.Color, scale: number) => {
      const y = lumOf(c);
      return out.setRGB(y + (c.r - y) * 0.5, y + (c.g - y) * 0.5, y + (c.b - y) * 0.5).multiplyScalar(scale);
    };
    const kHemi = this.hemi.intensity / HEMI_REF;
    // (FX round 9: in a fall's end shot the figure takes a little more of the sky's lift: see endFill.)
    soft(this.hemi.color, this.liftSky, RUNNER_SKY_SCALE * (1 + END_FIGURE_LIFT * this.endFill));
    soft(this.hemi.groundColor, this.liftGround, RUNNER_GROUND_SCALE);
    const sc = this.sun.color;
    const m = Math.max(sc.r, sc.g, sc.b, 1e-3);
    const sunK = Math.min(1.2, this.sun.intensity / 15.5) / Math.max(0.05, kHemi);
    this.liftSun.setRGB(0.4 + (0.6 * sc.r) / m, 0.4 + (0.6 * sc.g) / m, 0.4 + (0.6 * sc.b) / m).multiplyScalar(sunK);
    setRunnerLight(this.liftSky, this.liftGround, this.liftSun, kHemi);
    // Life in the air: more falling leaves as the run builds and on every gust.
    const leaves = Math.min(1, d + g * 0.8);
    if (Math.abs(leaves - this.moodLeaves) > 0.02) {
      this.moodLeaves = leaves;
      this.ambient.setLeafDensity(leaves);
      this.ambient.setGlow(0.3 + 0.7 * Math.max(d, storm ? 0.4 : 0));
    }
  }

  /** Lightning: a brief double flash now and then (cosmetic; a function of world time only). */
  private lightning(t: number, perMinute: number): number {
    if (perMinute <= 0) return 0;
    const period = 60 / perMinute;
    const k = Math.floor(t / period);
    const h = Math.sin(k * 12.9898) * 43758.5453;
    const at = k * period + (h - Math.floor(h)) * period * 0.8;
    const d = t - at;
    if (d < 0 || d > 0.45) return 0;
    return Math.max(Math.exp(-d * 18), d > 0.16 ? Math.exp(-(d - 0.16) * 14) * 0.8 : 0);
  }

  private onVisibility = () => {
    this.visible = document.visibilityState === 'visible';
    if (this.visible) this.clock.getDelta();
    this.governor.rest();
  };

  // ------------------------------------------------------------------ quality
  applyQuality(level: QualityLevel, rebuildTrack = true): void {
    this.qualityLevel = level;
    const q = QUALITY[level];
    this.governor.reset(level, q.minRenderScale); // perf
    this.renderer.shadowMap.enabled = q.shadows;
    this.sun.castShadow = q.shadows;
    this.lean.set(q.shadows && q.casters !== 'full', q.casters === 'leaves');
    this.sun.shadow.mapSize.set(q.shadowMapSize, q.shadowMapSize);
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null as unknown as THREE.WebGLRenderTarget;
    this.track.viewDistance = q.viewDistance;
    this.particles.budget = q.dust;
    this.spray.budget = Math.max(0.5, q.dust);
    this.grit.budget = Math.max(0.5, q.dust);
    this.applyFxBudget();
    this.ambient.setBudget(q.ambientLife);
    this.water.setDetail(q.waterDetail);
    this.water.setReflections(q.waterReflections > 0);
    // No MSAA and the lowest resolution: leaf cut-outs take the dithered coverage edge (foliage.ts).
    foliageUniforms.uLeafSoft.value = level === 'low' ? 1 : 0;
    this.motes.setBudget(q.motes);
    this.mistAmount = q.mist;
    this.shadowExtent = q.shadowExtent;
    const sc = this.sun.shadow.camera;
    sc.left = sc.bottom = -q.shadowExtent;
    sc.right = sc.top = q.shadowExtent;
    sc.far = q.casters === 'full' ? 130 : 88; // perf: what stands far behind him throws its shadow away from him
    sc.updateProjectionMatrix();
    this.post.build(q);
    this.resize();
    if (rebuildTrack) {
      void this.track.prepare({ foliage: q.foliageDensity, scenery: q.sceneryDensity }).then(() => {
        if (this.stage === 'title' || this.stage === 'setup') this.newWorld(this.stage);
      });
    }
  }

  /** Effect and debris budgets from the tier and the motion setting. */
  private applyFxBudget(): void {
    this.fxMotion = this.motion;
    this.cine.setBudget(this.qualityLevel, this.motion);
    this.debris.budget = this.cine.budget.bodies;
    this.debris.shardBudget = this.cine.budget.shards;
  }

  get quality(): QualityLevel {
    return this.qualityLevel;
  }

  resize = (): void => {
    const w = Math.max(1, this.canvas.clientWidth);
    const h = Math.max(1, this.canvas.clientHeight);
    // perf: the tier caps the pixel ratio; dynamic resolution scales below that cap.
    const pr = Math.max(0.5, Math.min(window.devicePixelRatio || 1, QUALITY[this.qualityLevel].pixelRatioCap) * this.governor.scale);
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(w, h, false);
    this.post?.setSize(w, h);
    this.rig.setAspect(w / h);
    this.particles.setViewport(h * pr, this.rig.camera.fov);
  };

  // World round 22 (world hook): life in the forest. On land the air fills with falling leaves and
  // insects, and every so often a flock bursts out of the crowns ahead and to one side as he comes up
  // (a world-space flock in Ambient; presentation only, from the route and the clock).
  private forestK = 0;
  private nextFlushS = 40;
  private flushTmp = new THREE.Vector3();
  private flushDir = new THREE.Vector3();
  private flushFrame = { pos: new THREE.Vector3(), yaw: 0 };
  private forestLife(dt: number): void {
    const land = isLand(this.track.sectionAt(this.s)?.type) || isLand(this.track.sectionAt(this.s + 25)?.type);
    this.forestK += ((land ? 1 : 0) - this.forestK) * (1 - Math.exp(-dt * 0.8));
    this.ambient.setForest(this.forestK);
    if (this.s < this.nextFlushS - 400) this.nextFlushS = this.s + 40; // a new world
    if (this.stage !== 'run' || this.s < this.nextFlushS) return;
    const ahead = this.s + 26;
    if (!isLand(this.track.sectionAt(ahead)?.type)) {
      this.nextFlushS = this.s + 10;
      return;
    }
    const f = this.track.path.sample(ahead, this.flushFrame);
    const side = Math.sin(ahead * 1.7) > 0 ? 1 : -1;
    const rx = Math.cos(f.yaw), rz = -Math.sin(f.yaw);
    this.flushTmp.set(f.pos.x + rx * side * 9, f.pos.y + 9, f.pos.z + rz * side * 9);
    this.flushDir.set(rx * side - Math.sin(f.yaw) * 0.6, 0, rz * side - Math.cos(f.yaw) * 0.6);
    if (this.ambient.flushBirds(this.flushTmp, this.flushDir, this.worldT)) this.nextFlushS = this.s + 70 + 50 * ((Math.sin(this.s * 0.37) + 1) / 2);
  }

  // ------------------------------------------------------------------ stages
  /** A fresh stretch of causeway with the runner at its start. */
  private newWorld(stage: 'title' | 'setup'): void {
    // (World round 17: a world is a function of its seed; vary() picks one unlike the last world.)
    // (World round 19: `?qa&w=<n>` names the seed outright, in any build; see world/qa.)
    const seed = qaWorldSeed() ?? this.track.vary(`${Date.now()}-${Math.random()}`);
    this.worldSeed = seed;
    this.cosmetic = new Rng(seed);
    this.track.reset(seed);
    this.sounds.setWorldStyle?.(this.track.style.name);
    this.revealed.clear();
    this.obstacles.reset();
    this.runOn = false;
    this.escapeGateAt = 0;
    resetMood();
    this.debris.clear();
    this.ledgeCracks.clear();
    if (this.ledgeBed) {
      this.scene.remove(this.ledgeBed);
      this.ledgeBed = null;
      this.water.setDry(null);
    }
    this.particles.clear();
    this.spray.clear();
    this.grit.clear();
    this.cine.clear();
    this.releaseReveal();
    this.gapAt = null;
    this.chasmLip = null;
    this.splashAt = null;
    this.rippleAt = Infinity;
    this.clearEscapeGate();
    this.runner.root.visible = true;
    this.drumRoll = null;
    this.sink = null;
    this.pierTopple = null;
    if (this.pinBlock) this.scene.remove(this.pinBlock.mesh);
    this.pinBlock = null;
    this.rig.gap = 0;
    this.queue.length = 0;
    this.escape = null;
    this.dangerIn = 3;
    this.lastJolt = -1;
    this.s = 0;
    this.speed = 0;
    this.frozenMult = null;
    this.fx.cold = 0;
    this.fx.gold = 0;
    this.fx.danger = 0;
    this.runner.play('idle', 0);
    this.runner.resetSecondary();
    this.slowmo = null;
    this.slowFloor = this.slowFloorTarget = this.slowFloorV = 0;
    this.timeScale = 1;
    this.gateLand = null;
    this.stopAt = 0;
    this.stopDecel = 0;
    this.beatIn = 4;
    this.fx.flash = 0;
    this.fx.bloom = 0;
    this.epic = 0;
    this.setStage(stage);
    this.placeRunner(0);
    const f = this.track.path.sample(0);
    this.rig.snap(f.pos, f.yaw);
  }

  private setStage(s: Stage) {
    this.stage = s;
    this.stageT = 0;
    this.rig.setMode(s);
  }

  toTitle(): void {
    if (this.stage === 'crash' || this.stage === 'cashout') this.fadeThrough(() => this.newWorld('title'));
    else this.setStage('title');
  }

  /** Bet setup. After a finished run the world resets behind a short fade; returns when ready. */
  toSetup(): Promise<void> {
    return new Promise((resolve) => {
      if (this.stage === 'crash' || this.stage === 'cashout') {
        this.fadeThrough(() => {
          this.newWorld('setup');
          resolve();
        });
      } else {
        this.setStage('setup');
        this.runner.play('idle', 0.4);
        resolve();
      }
    });
  }

  private fadeThrough(mid: () => void): void {
    const prev = this.fading?.dir === 1 ? this.fading.done : undefined;
    this.fading = { dir: 1, done: prev ? () => (prev(), mid()) : mid };
  }

  /** The bet is accepted: coil, then go when the server clock says so. */
  lead(): void {
    if (this.stage === 'crash' || this.stage === 'cashout' || this.fading) {
      // A new round before the last one's cinematic (or its fade) finished: reset now, no fade.
      const pending = this.fading?.dir === 1 ? this.fading.done : undefined;
      this.fading = null;
      this.fx.fade = 0;
      if (pending) pending();
      else if (this.stage === 'crash' || this.stage === 'cashout') this.newWorld('setup');
    }
    this.releaseReveal();
    this.frozenMult = null;
    this.live.mult = 1;
    this.setStage('lead');
    this.runner.play('ready', 0.3);
    this.beatIn = 4;
    this.sounds.whoosh();
  }

  /**
   * The way falls. `mult` is the crash point (hundredths), public now that the round has settled.
   * Staging is chosen from the round id and that multiplier only (see world/choreo). Game logic never
   * waits on any of this: it returns at once and the presentation follows.
   */
  crash(mult: number, roundId: string, forceKind?: CrashKind, forceVariant?: number): void {
    if (this.stage === 'crash' || this.stage === 'cashout') {
      queueMicrotask(() => this.onReveal());
      return;
    }
    this.frozenMult = mult;
    this.live.mult = mult / 100;
    this.stopProf = null;
    this.ledgeDown = false;
    this.ledgeShaft = null;
    this.ledgeLandAt = null;
    const sec = this.track.sectionAt(this.s);
    // Round 20 (crash director): the section's own hazards, widened by what any floor can stage:
    // where the floor can cave in, it may drop him onto the stone course below instead of into
    // the water; a pier or a column can come down across any straight run of floor.
    // The world tags what a section can stage (layout.features, world 4df9560): a tall pillar at
    // the edge (topple), a fallen log or column beside the way (trip), rock faces close by
    // (rockfall), a lower terrace (lower). Untagged sections: a cave-in can drop him onto the
    // course below the floor instead of into the water, and any straight run can lose a pier.
    const base = sec?.layout.hazards ?? ['rockfall'];
    const feat = sec?.layout.features;
    const hazards: CrashKind[] = [...base];
    if (feat) {
      if (feat.topple) hazards.push('pillar');
      if (feat.trip) hazards.push('trip');
      if (feat.rockfall && !hazards.includes('rockfall')) hazards.push('rockfall');
      if (feat.lower || base.includes('chasm')) hazards.push('ledge');
    } else {
      if (base.includes('chasm')) hazards.push('ledge');
      if (sec && sec.type !== 'turnL' && sec.type !== 'turnR' && sec.type !== 'stairsDown' && sec.type !== 'stairsUp') hazards.push('pillar', 'trip');
    }
    const standing = this.stage === 'lead' || this.speed < 2;
    const st = crashStaging(roundId, mult / 100, hazards, standing, this.lastCrash);
    if (!standing) this.lastCrash = st.kind;
    if (forceKind && !standing) st.kind = forceKind;
    if (forceVariant !== undefined && !standing) st.variant = forceVariant % CRASH_CLIPS[st.kind].length;
    // A chasm needs collapsible floor ahead (not stairs or a plaza): otherwise the rocks come down.
    // The ledge needs its clip (fall_drop, the 2.75 m drop onto stone); until the runner has it,
    // the floor gives into the water instead.
    if (st.kind === 'ledge' && !(this.runner as unknown as { actions: Map<string, unknown> }).actions.has('fall_drop')) st.kind = 'chasm';
    if ((st.kind === 'chasm' || st.kind === 'ledge') && this.tileEdge(this.s + 1.4, this.s + (this.speed * 0.45) / 2 + 5) === null) st.kind = 'rockfall';
    // (The ledge caves in right under him: a wide slab or stairs there would stay up and he would
    // drop through solid floor.)
    // (Round 20, ledge0 review: he runs on for LEDGE_RUN s while the floor cracks round him, and the
    // cave-in reaches LEDGE_BACK m behind where it gives.)
    if (st.kind === 'ledge' && this.solidFloorIn(this.s + this.speed * LEDGE_RUN - LEDGE_BACK - 0.3, this.s + this.speed * LEDGE_RUN + 8)) st.kind = 'rockfall';
    // (Nor on land: a stretch of ground with a scatter of slabs over it has no course below to fall
    // onto, and the ground itself stays — he stood on bare earth where the floor had gone.)
    if (st.kind === 'ledge' && this.landIn(this.s - 0.5, this.s + this.speed * LEDGE_RUN + 8)) st.kind = 'rockfall';
    // Camera round 7 (critic, ledge0 in world 3): nor where the causeway's own masonry stands under the
    // floor (the foundation courses of some stretches): the trough opened into it, he lay walled in
    // by blocks no lens could see past, and every frame of the fall was a wall of cubes. The trough's
    // whole volume — from behind the cave-in to past where he comes to lie, across its width, down
    // to just over its floor — must be open.
    // (World round 29: but for the piers under the slabs, which go with the floor — Track.hideUnder —
    // and the foam and lily pads on the water, which the trough's dry footprint clips.)
    if (st.kind === 'ledge') {
      const sd = this.s + this.speed * LEDGE_RUN;
      if (this.solidUnder(sd - LEDGE_BACK - 0.3, sd + 7, LEDGE_DROP - 0.3, [0, -0.8, 0.8, -(LEDGE_HALF - 0.2), LEDGE_HALF - 0.2], true)) st.kind = 'rockfall';
    }
    // Crash round 6: a chasm takes him into the water, so it needs water under the floor: over land the
    // hole showed the earth a metre down and he knelt at its edge (critic, chasm1 on phone).
    if (st.kind === 'chasm' && this.solidUnder(this.s + 0.5, this.s + this.speed * 0.6 + 6)) st.kind = 'rockfall';
    // The second chasm: the floor gives under him as he runs (CHASM_RUN s on), so it must be floor that can
    // go, from a metre behind him to a few ahead; else he skids to the lip and goes over it (the first).
    if (st.kind === 'chasm') {
      const sAt = this.s + this.speed * CHASM_RUN;
      const canDrop = !!this.tileUnder(sAt + 0.2) && !this.solidFloorIn(sAt - 1.2, sAt + 4);
      // (The first goes over the lip with the slab he skids onto: as stageCrash finds them.)
      const want = this.s + (this.speed * 0.45) / 2 + 0.55;
      const edge = this.tileEdge(Math.max(this.s + 1.4, want - 2.2), want + 4) ?? want;
      const canTeeter = !!this.tileUnder(edge - 0.5);
      if (st.variant % 2 === 1 && !canDrop) st.variant = 0;
      if (st.variant % 2 === 0 && !canTeeter) {
        if (canDrop) st.variant = 1;
        else st.kind = 'rockfall';
      }
    }
    if (!standing) st.clip = CRASH_CLIPS[st.kind][st.variant % CRASH_CLIPS[st.kind].length]!;
    // A pier or a column coming down: he runs on toward it for most of a second, and the chase lens
    // stays with him (stageCrash switches to the crash shot as the clip starts). The settled crash
    // spring let him run 6 m out ahead of the lens before the trip.
    const runsOn = (st.kind === 'pillar' || st.kind === 'trip' || st.kind === 'ledge' || (st.kind === 'chasm' && st.variant % 2 === 1)) && !standing;
    if (runsOn) {
      this.stage = 'crash';
      this.stageT = 0;
    } else this.setStage('crash');
    this.slowFloor = this.slowFloorTarget = this.slowFloorV = 0;
    this.obstacles.settle();
    // (The pier and the trip start their clip later, on its contact: he runs on until then. Playing
    // it now and switching back to the run restarted the stride: a hip jump.)
    // (The ledge too: he runs on while the floor cracks round him, then it gives.)
    const deferred = runsOn;
    // (A 0.2 s blend: the runner eases cross-fades of 0.2 s or more, and the root's run-out matches.)
    if (!deferred) this.runner.play(st.clip as RunnerAnim, standing ? 0.08 : 0.2);
    this.crashKind = st.kind;
    this.crashClock = 0;
    this.staging = st;
    this.epic = st.epic;
    this.cine.bars.target = 0.06;
    // Nothing of an escape may linger into a fall (shafts, sunburst, glints, the light pool).
    this.cine.beams.clear();
    this.cine.glory.clear();
    this.cine.sparkles.clear();
    this.cine.pool.clear();
    this.crashSound = st.kind;
    this.chasmDrop = false;
    this.stageCrash(st, new Rng(`${roundId}/staging`), mult / 100);
    if (!this.rev) this.holdReveal(0.3);
    this.sounds.crash(this.crashSound);
  }

  private crashKind = 'gate';
  /** The fall last staged by crash() (read by the interface for the result card's words). */
  get stagedCrashKind(): CrashKind {
    return this.crashKind as CrashKind;
  }
  /** The crash's sound cue (the kind, but the start's collapse sounds as a chasm, not a door). */
  private crashSound: CrashKind = 'gate';
  /** The second chasm (the floor gives under him): framed on his body as it carries on, as on the ledge. */
  private chasmDrop = false;
  private slowFloor = 0;
  private slowFloorV = 0;
  private slowFloorTarget = 0;
  /** The last crash kind staged (the director never repeats it straight away). */
  private lastCrash: CrashKind | null = null;
  /** Presentation time at which the camera starts tilting down into a chasm after the runner. */
  private gapAt: number | null = null;

  // ------------------------------------------------------------------ result reveal (presentation)
  /**
   * Fires once the fall or the escape has played its beat, so the interface can hold the result card
   * until then. Money, balance and phase never wait on it: crash() and cashout() return at once, and
   * a new round, a reset, or a hidden tab (real-time fallback) always releases it.
   */
  onReveal: () => void = () => {};
  private rev: { impactAt: number; after: number; t: number; cap: number; timer: number } | null = null;

  /** Hold the reveal until `after` real seconds past the impact `impactIn` presentation-seconds away. */
  private holdReveal(impactIn: number, outcome: 'fall' | 'escape' = 'fall'): void {
    const H = revealHold(outcome, this.live.mult, this.motion);
    if (this.rev) clearTimeout(this.rev.timer);
    // (Round 20: the cap counts from this hold, not from the stage's start: a big escape's run-on and
    // braking took longer than the 2 s cap, and the card landed on him while he was still running.)
    const cap = Math.max(H.cap, this.stageT + impactIn + H.after + 0.3);
    this.rev = { impactAt: this.worldT + impactIn, after: H.after, t: 0, cap, timer: this.revealFallback(cap - this.stageT + 0.6) };
  }

  /**
   * Real-time fallback for the reveal, for a hidden or stalled tab only: while frames keep coming the
   * hold follows the presentation clock (a slow device must not show the card before the impact).
   */
  private revealFallback(sec: number): number {
    return window.setTimeout(() => {
      if (!this.rev) return;
      // Hidden, or no frame at all for a while: release. (Slow frames still step the beat on real
      // time, see loop(), so they never need the fallback.)
      // (Not while QA steps the clock by hand — a film's frames take seconds each to render, and the
      // card came up on wall time at 5x, as he landed.)
      if (!this.paused && (document.visibilityState !== 'visible' || performance.now() - this.lastFrameAt > 4000)) this.reveal();
      else this.rev.timer = this.revealFallback(0.5);
    }, sec * 1000);
  }
  private lastFrameAt = 0;

  private reveal(): void {
    if (this.rev) clearTimeout(this.rev.timer);
    this.rev = null;
    this.rig.revealed = this.stage === 'crash' || this.stage === 'cashout';
    this.cine.bars.target = 0;
    this.onReveal();
  }

  /** Release a pending reveal now (or tell the interface there is nothing to wait for). */
  private releaseReveal(): void {
    if (this.rev) this.reveal();
  }

  /**
   * Round 20 (coordinator): the falling pier fills the frame at 2-3 m, where the stone atlas's moss
   * patches (a soft, low-frequency green) read as blurry camouflage. Its own copy of the material
   * turns those texels to weathered stone (olive colour drawn toward its own luminance in the
   * stone's warm tint) and keeps the atlas's carved detail. Made once per piece.
   */
  private pierMats = new Map<string, THREE.Material>();
  private pierMaterial(piece: string, fill = false): THREE.Material | undefined {
    const key = fill ? `${piece}|fill` : piece;
    const have = this.pierMats.get(key);
    if (have) return have;
    const base = this.kit.mat.get(this.kit.matOf.get(piece) ?? '');
    if (!base) return undefined;
    const m = base.clone();
    // (Its baked occlusion is a dark speckle on the lower courses: kept faint.)
    const ms = m as THREE.MeshStandardMaterial;
    if (ms.aoMap) ms.aoMapIntensity = 0.3;
    const prev = base.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev?.call(base, shader, renderer);
      // (No standing water on these: the wet-stone patch's puddles and wet seams read as streaks
      // of water along the undercroft's wall feet.)
      shader.fragmentShader = shader.fragmentShader.replace('#define WET_PUDDLES\n', '').replace('#define WET_EDGES\n', '');
      shader.vertexShader = shader.vertexShader.replace('#define WET_EDGES\n', '');
      // (Before the roughness chunk: the wet-stone patch has already rewritten the map chunk.)
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `
        {
          float lum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          // (The atlas's moss is olive: green nearly level with red, where the stone's runs at about
          // 0.4 of it in linear light.)
          float moss = smoothstep(0.5, 0.66, diffuseColor.g / max(diffuseColor.r, 1e-3));
          // (The masonry's damp lower course is a dark green-black speckle: that goes to the
          // stone's mean colour, darkened a little, rather than to its own near-black.)
          // (FX round 9: the stone's hue as the worlds' own now is, a grey tan. At 1.45 : 0.92 : 0.62 the pier and
          // the undercroft stood out salmon pink against it. The undercroft a step darker, so he reads on it.)
          vec3 stoneMean = vec3(0.225, 0.175, 0.134);
          diffuseColor.rgb = mix(diffuseColor.rgb, mix(lum * vec3(1.24, 0.97, 0.74), stoneMean * 0.8, smoothstep(0.12, 0.03, lum)), moss * 0.9);
          // And the atlas's low-frequency mottling at half its contrast (grey blotches at 2-3 m):
          // brightness drawn halfway toward the stone's mean; the carving stays in the normals.
          float l2 = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          diffuseColor.rgb *= mix(1.0, ${fill ? '0.14' : '0.19'} / max(l2, 0.02), 0.5);
          // And the atlas's small painted leaves (red and green flecks: confetti at 2-3 m) go to
          // the stone's own hue.
          float l3 = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          diffuseColor.rgb = mix(diffuseColor.rgb, l3 * vec3(1.24, 0.97, 0.74), 0.55);
        }
        #include <roughnessmap_fragment>`,
      );
      // (The ledge's undercroft: a fill, the stone's own colour lifted; see LEDGE_FILL.)
      if (fill) shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n totalEmissiveRadiance += diffuseColor.rgb * ${LEDGE_FILL.toFixed(3)};`);
      // World round 26: the undercroft is dry stone, though it lies under the waterline the wet-stone
      // patch reads its wetness from: its slabs shone like glazed plastic.
      if (fill) shader.fragmentShader = shader.fragmentShader.replace('float wetK = max(wetAt(vWetPos),', 'float wetK = 0.0 * max(wetAt(vWetPos),');
    };
    m.customProgramCacheKey = () => `${base.customProgramCacheKey?.() ?? ''}|pier${fill ? '|fill' : ''}`;
    this.pierMats.set(key, m);
    return m;
  }

  /** The carved gate an escape runs toward (presentation only; removed with the round). */
  private escapeGate: THREE.Mesh | null = null;
  private placeEscapeGate(pos: THREE.Vector3, yaw: number): void {
    this.clearEscapeGate();
    const geo = this.kit.geo.get('lintel_gate_0');
    const mat = this.kit.mat.get(this.kit.matOf.get('lintel_gate_0') ?? '');
    if (!geo || !mat) return;
    const m = new THREE.Mesh(geo, mat);
    m.position.copy(pos);
    m.rotation.y = yaw;
    m.castShadow = true;
    m.receiveShadow = true;
    this.scene.add(m);
    this.escapeGate = m;
  }
  private clearEscapeGate(): void {
    if (this.escapeGate) this.scene.remove(this.escapeGate);
    this.escapeGate = null;
  }

  /** The collapsible floor tile under route distance `s`, if any. */
  private tileUnder(s: number): TileSlot | null {
    for (const sec of this.track.sections) {
      for (const t of sec.tiles) {
        if (!this.collapsible(t)) continue;
        const [a, b] = this.tileSpan(t);
        if (s >= a && s < b) return t;
      }
    }
    return null;
  }

  /**
   * Dress the falling slab as a massive carved door: a gold mask set in its medallion and a carved
   * relief band across its foot (kit pieces, children of the debris body so they fall with it).
   */
  private dressDoor(door: THREE.Mesh): void {
    const add = (piece: string, pos: [number, number, number], scale: [number, number, number], rotY = 0) => {
      const geo = this.kit.geo.get(piece);
      const mat = this.kit.mat.get(this.kit.matOf.get(piece) ?? '');
      if (!geo || !mat) return;
      const m = new THREE.Mesh(geo, mat);
      m.position.set(...pos);
      m.scale.set(...scale);
      m.rotation.y = rotY;
      m.castShadow = true;
      m.receiveShadow = true;
      door.add(m);
    };
    // Limestone, not the glyph atlas (which stretches across a slab this size like wood grain).
    const stone = this.kit.mat.get('statue') ?? this.kit.mat.get('stoneB');
    if (stone) door.material = stone;
    // The medallion faces the runner (+z, centre 3.3 m up, r 1.35 m): the gold mask fills it.
    add('face_gate_0_gold', [0, 3.3 - 12.33 * 0.36, 0.5], [0.36, 0.36, 0.2]);
    // A carved relief band across the lower door, both faces, in the same limestone.
    for (const side of [1, -1]) add(`relief_wall_${side > 0 ? 0 : 1}`, [side > 0 ? 2.65 : -2.73, 0.55, side * 0.5], [0.22, 0.5, 1.25], (side * Math.PI) / 2);
    for (const c of door.children) if (stone && (c as THREE.Mesh).material !== this.kit.mat.get('gold')) (c as THREE.Mesh).material = stone;
    // A raised, stepped border: a heavy lintel band, a plinth, two jambs, and step-fret blocks.
    if (!stone) return;
    const box = (w: number, hgt: number, d: number, x: number, y: number, z: number) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, hgt, d), stone);
      m.position.set(x, y, z);
      m.castShadow = true;
      m.receiveShadow = true;
      door.add(m);
    };
    box(6.5, 0.6, 1.3, 0, 5.75, 0);
    box(6.5, 0.45, 1.3, 0, 0.22, 0);
    for (const x of [-2.95, 2.95]) box(0.55, 5.2, 1.25, x, 3.0, 0);
    for (let k = -4; k <= 4; k++) box(0.42, k % 2 ? 0.3 : 0.5, 0.25, k * 0.66, 5.2 + (k % 2 ? 0.15 : 0.25), 0.62);
  }

  private staging: CrashStaging | EscapeStaging | null = null;
  private epic = 0;
  private worldSeed = '';
  private beatIn = 4;

  /**
   * The runner escapes. The variant comes from the round (or world) seed and the cash-out multiplier
   * only: it never knows where the round would have fallen, and the way ahead stays intact and calm.
   */
  cashout(roundId?: string): void {
    if (this.stage === 'crash' || this.stage === 'cashout') {
      queueMicrotask(() => this.onReveal());
      return;
    }
    this.stopProf = null;
    const v = this.speed;
    const st = escapeStaging(roundId ?? this.worldSeed, this.live.mult, v < 2.5);
    const E = escapeScale(this.live.mult, this.motion);
    this.staging = st;
    this.epic = st.epic;
    this.escape = E;
    // The stage changes now; the lens keeps its chase (no mode change, no reset) until he pulls up —
    // land() below switches it to the celebration.
    this.stage = 'cashout';
    this.stageT = 0;
    // Round 13 — "made it": no set piece or near miss from here on (honesty: nothing staged after a
    // cash-out); pieces still ahead crumble away, the way ahead is clear.
    this.obstacles.settle();
    // Round 18: the biggest escapes (50x+, from the settled multiplier and the round's own staging)
    // slide in on the knees instead of the leap (the runner's payoff clip for those rounds).
    const clip = st.variant === 'lookback' ? 'win_cheer' : st.variant === 'leap' && this.live.mult >= 50 ? 'win_slide' : st.clip;
    // Stop distance v·T/2 matches each clip's braking: cheer/lookback decelerate over four steps
    // (~1 s, runner round 16), so the root stops with the feet and they never slide.
    const T = { lookback: 1.0, cheer: 1.0, salute: 1.0, leap: 1.15 }[st.variant];
    // Round 20 (character agent): the celebration clips' slowing steps are keyed from run pace
    // (5.6 m/s) down to a stand over T on BRAKE_CURVE; faster, the root glided under planted feet.
    // So the run-on eases him to that pace first, and the clip's braking follows the curve.
    const curved = clip !== 'win_slide';
    // (The knee slide carries him metres across: the run-on's lens stays behind him for it.)
    this.rig.escapeWide = clip === 'win_slide' ? 0 : 1;
    // (The corner test below takes the braking at his present speed; the stop mark uses the speed
    // the run-on actually lands him at.)
    let brakeD = curved ? v * T * BRAKE_AREA : (v * T) / 2;
    this.brake = null;
    // He is still running: he carries on through the last strides to safe ground before the gate of
    // light (longer, more triumphant, for a bigger multiplier), then pulls up and celebrates. The
    // money is settled already; only the picture runs on.
    let runOn = v > 3 && this.motion === 'full' ? 0.75 + 0.55 * E.g : 0;
    // Safe ground is on the straight: with a corner coming up, he pulls up (and the gate stands)
    // before it — the celebration orbit inside a corner plaza ran the lens into its walls.
    const gateGap = 3.4 + 1.6 * E.g;
    const corner = this.track.sections.find((sec) => (sec.type === 'turnL' || sec.type === 'turnR') && sec.s0 + sec.len > this.s - 2 && sec.s0 < this.s + v * runOn + brakeD + gateGap + 4);
    if (corner) {
      const room = corner.s0 - 3 - gateGap - brakeD - this.s;
      runOn = room > v * 0.3 ? Math.min(runOn, room / v) : 0;
    }
    // The run-on's distance as the kinematics below will run it (easing toward the clip's pace).
    let runD = 0;
    {
      let sp = v;
      const h = 1 / 120;
      for (let t = 0; t < runOn - 1e-6; t += h) {
        if (curved && this.motion === 'full') sp = runOnSpeed(v, Math.min(1, (t + h) / runOn));
        runD += sp * h;
      }
      brakeD = curved ? sp * T * BRAKE_AREA : (sp * T) / 2;
    }
    const stop = this.s + runD + brakeD;
    this.runOnProf = curved && this.motion === 'full' && runOn > 0 ? { t: 0, dur: runOn, v0: v } : null;
    const gateAt = stop + gateGap;
    const fg = this.track.path.sample(gateAt);
    this.placeEscapeGate(fg.pos, fg.yaw);
    this.escapeGateAt = gateAt;
    this.sounds.escape();
    this.fx.flash = 0.08 + 0.06 * E.g;
    const land = () => {
      if (this.stage !== 'cashout' || this.escape !== E) return;
      this.runOn = false;
      this.runner.play(clip as RunnerAnim, 0.2, st.offset);
      // (The braking from the speed he actually has now, so the curve's distance and the mark agree.)
      this.setStop(curved ? this.s + this.speed * T * BRAKE_AREA : stop);
      this.brake = curved ? { t: 0, v0: this.speed, T, s0: this.s } : null;
      // (The clip's curve drives the root; the eased stop profile is for the slide only.)
      if (this.brake) this.stopProf = null;
      this.fx.flash = 0.16 + 0.12 * E.g;
      // (On his right, where the run-on's close-in left the lens: see the rig's run shot.)
      // (Camera round 6: from ~8x to 25x and over, a grander result shot: see the rig's `grand`.)
      this.rig.setMode('cashout', { side: 1, escape: st.variant, epic: st.epic, reveal: 1, grand: THREE.MathUtils.clamp(Math.log(this.live.mult / 8) / Math.log(25 / 8), 0, 1) });
      // A held breath on the moment of escape, longer and deeper for a big one (the leap holds at its apex).
      if (this.speed > 3) this.slowmo = { t: st.variant === 'leap' ? -0.3 : 0, dur: E.slowDur, min: E.slowMin };
      this.stageEscape(E);
      // Round 20 (coordinator, cash-out review): every celebration clip turns him round (about 166°,
      // between 1.6 and 3 s in) to face back the way he came. The clip is known: the lens aims at the
      // three-quarter view of the way he will face at its end — so the turn brings his face round
      // to it — and the card waits until he has turned.
      // (The clip asked for: play() may hold it for the next foot strike, and until then the runner's
      // current clip is still the run.)
      const cur = (this.runner as unknown as { current: string }).current;
      const turn = this.clipTurn(cur?.startsWith('win') ? cur : clip);
      this.rig.faceEnd = turn ? turn.yaw : null;
      const H = revealHold('escape', this.live.mult, this.motion);
      this.holdReveal(Math.max(0.33 + T * 0.7, turn ? turn.t - (st.offset ?? 0) + 0.4 - H.after : 0), 'escape');
    };
    if (runOn > 0) {
      this.runOn = true;
      // The chase lens stays on him (calming as the tier falls away) until he pulls up.
      this.sounds.event?.('made_it', E.g);
      // Relief: half a stride before he pulls up, a stumble of exhausted relief.
      this.later(Math.max(0, runOn - 0.45), () => this.stage === 'cashout' && this.runOn && this.runner.stumble());
      this.later(runOn, land);
    } else land();
  }

  /** The cash-out run-on is in progress (he keeps his speed to the gate). */
  private runOn = false;
  /** The celebration's braking on the clip's own speed curve (see BRAKE_CURVE), from land(). */
  private brake: { t: number; v0: number; T: number; s0: number } | null = null;
  private runOnProf: { t: number; dur: number; v0: number } | null = null;
  private escapeGateAt = 0;

  private escape: EscapeScale | null = null;

  /**
   * The reward: sun shafts brighten onto the way ahead, birds lift out of the trees, and a warm rim
   * of light catches the runner. Nothing here looks back: the route behind stays whole and quiet,
   * and run-time danger cues still in the air are faded out.
   */
  private stageEscape(E: EscapeScale): void {
    const c = this.cosmetic;
    this.queue = this.queue.filter((q) => q.tag !== CUE);
    this.cine.billows.fadeGroup(CUE, 0.45);
    const s0 = this.stopAt;
    for (let k = 0; k < E.beams; k++) {
      const f = this.track.path.sample(s0 + 2 + k * c.range(2.5, 4.5));
      const rv = new THREE.Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
      const g = f.pos.clone().addScaledVector(rv, c.range(-2.4, 2.4));
      this.cine.beams.add(g, this.sunDir, c.range(1.0, 2.4), c.range(0.55, 1));
    }
    // (Subtle god rays, not a curtain of light.)
    this.cine.beams.level = E.shafts * 0.5;
    this.cine.rimLevelTarget = E.rim;
    // The burst into light: a glory of sun on the way ahead, behind the runner's silhouette, at every
    // multiplier (bigger and longer for a big one).
    const g = E.g;
    const f0 = this.track.path.sample(s0);
    const fw = forward(f0.yaw);
    // A place to escape to: a carved gate stands on the way ahead with daylight pouring through it.
    // (Placed by cashout() as he starts his run-on, so he runs toward it.)
    const gateAt = this.escapeGateAt > s0 ? this.escapeGateAt : s0 + 10 + 3 * g;
    const fg = this.track.path.sample(gateAt);
    if (!this.escapeGate) this.placeEscapeGate(fg.pos, fg.yaw);
    this.rig.gateAhead = gateAt - s0;
    const glory = fg.pos.clone().addScaledVector(forward(fg.yaw), 0.9).setY(fg.pos.y + 3.0);
    // Capped so the scene keeps its contrast (no bloom whiteout), a touch more for a big escape.
    // Round 20: a brief bloom at the gate that settles to a faint warm glow (it held a huge
    // sunburst behind him for the whole celebration).
    this.cine.glory.flare(glory, 4 + 1.5 * g, 0.32 + 0.12 * g, 0.3 + 0.25 * g);
    // Gold and jade glints burst up from the runner's feet, then keep rising around them.
    const feet = () => this.runner.root.position;
    this.later(0.1, () => this.cine.sparkles.burst(feet(), Math.round(36 + 110 * g), 4 + 2.5 * g, 0.5));
    for (let k = 1; k <= 11; k++) this.later(0.1 + k * 0.3, () => this.cine.sparkles.burst(feet(), Math.round(5 + 12 * g), 2.4 + g, 0.9, 0.4, 0.06, 2.0));
    // Safe ground: a warm pool of light at their feet, and the frame closes in like a film.
    this.cine.pool.target = 0.32 + 0.2 * g;
    this.cine.bars.target = 0.045;
    this.holdReveal(0, 'escape');
    this.later(0.35, () => {
      const f = this.track.path.sample(s0 + c.range(14, 22));
      const rv = new THREE.Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
      const side = c.chance(0.5) ? 1 : -1;
      const from = f.pos.clone().addScaledVector(rv, side * c.range(5, 9)).setY(f.pos.y + c.range(4, 6.5));
      // They rise and wheel off toward the light ahead.
      const toward = forward(f.yaw).addScaledVector(this.sunDir, 0.6).addScaledVector(rv, side * 0.3);
      this.cine.flock.launch(from, toward, Math.ceil(E.birds * 0.6), 4, 0.8);
    });
    if (E.birds > 10)
      this.later(1.1, () => {
        const f = this.track.path.sample(s0 + c.range(24, 34));
        const rv = new THREE.Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
        const from = f.pos.clone().addScaledVector(rv, c.range(-10, 10)).setY(f.pos.y + c.range(5, 8));
        this.cine.flock.launch(from, forward(f.yaw).addScaledVector(this.sunDir, 0.5), Math.floor(E.birds * 0.4), 6, 1.2);
      });
  }

  /** Decelerate uniformly to stand at `sStop` (presentation only). */
  private setStop(sStop: number): void {
    this.stopAt = Math.max(this.s, sStop);
    const d = Math.max(0.01, this.stopAt - this.s);
    this.stopDecel = (this.speed * this.speed) / (2 * d);
    // The eased profile covers v0·T/2 in T, as the uniform stop did (same mark, same duration).
    this.stopProf = this.speed > 0.05 ? { t: 0, T: (2 * d) / this.speed, v0: this.speed, s0: this.s } : null;
  }
  private stopProf: { t: number; T: number; v0: number; s0: number } | null = null;
  private stopAt = 0;
  private stopDecel = 0;

  /** Keep a camera position inside the open corridor: between the walls (below their tops) and above the floor. */
  private cframe = { pos: new THREE.Vector3(), yaw: 0 };
  // ------------------------------------------------------------------ camera occlusion
  private occl = {
    rc: new THREE.Raycaster(),
    mesh: new THREE.Mesh(undefined, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })),
    hits: [] as THREE.Intersection[],
    ray: new THREE.Ray(),
    local: new THREE.Ray(),
    hit: new THREE.Vector3(),
    dir: new THREE.Vector3(),
    cache: new WeakMap<object, { geo: THREE.BufferGeometry; world: THREE.Matrix4; inv: THREE.Matrix4 }[]>(),
  };

  /** Solid near-path props of a section (walls, pillars, arches, stelae — not leaves, not far scenery). */
  private solids(sec: { type?: string; root: THREE.Object3D; layout: { props: { piece: string; m: THREE.Matrix4 }[]; turn: number; dy: number } }, all = false) {
    const cache = all ? this.occlAll : this.occl.cache;
    let list = cache.get(sec);
    if (list) return list;
    list = [];
    const p = new THREE.Vector3();
    // A corner's exit leg runs off along the section's local x: there "near the way" is not |x|
    // small (its walls and piers stood at |x| > 7.5 and the lens could sit inside them unseen).
    const corner = sec.type === 'turnL' || sec.type === 'turnR';
    const ub = this.solidsBox;
    for (const pl of sec.layout.props) {
      const geo = this.kit.geo.get(pl.piece);
      const mat = this.kit.matOf.get(pl.piece);
      if (!geo || !mat || mat === 'leaf') continue;
      if (!all && !corner && Math.abs(p.setFromMatrixPosition(pl.m).x) > 7.5) continue;
      if (!geo.boundingBox) geo.computeBoundingBox();
      // (Camera round 7, after world round 29: the piers under the way are the sections' under-slots,
      // which a ledge's cave-in takes with the floor — see underSolids — not fixed props.)
      if (isUnderWay(sec.layout, pl.piece, ub.copy(geo.boundingBox!).applyMatrix4(pl.m))) continue;
      const world = sec.root.matrix.clone().multiply(pl.m);
      list.push({ geo, world, inv: world.clone().invert() });
    }
    cache.set(sec, list);
    return list;
  }

  private solidsBox = new THREE.Box3();
  /**
   * Camera round 7 (world round 29 hides the piers under the way in a ledge's footprint with the
   * floor, Track.hideUnder): those still standing, as solids. Listed with the props, the hidden ones
   * still blocked every sight line into the opened trough — in world 9 the ledge's hold found no place
   * that saw him and stood at its default, him behind the desktop's card.
   */
  private underSolids(sec: { under: TileSlot[] }): { geo: THREE.BufferGeometry; world: THREE.Matrix4; inv: THREE.Matrix4 }[] {
    const out = this.underTmp;
    out.length = 0;
    for (const t of sec.under) {
      if (!t.alive) continue;
      let e = this.underCache.get(t);
      if (!e) {
        const geo = this.kit.geo.get(t.piece);
        if (!geo) continue;
        if (!geo.boundingBox) geo.computeBoundingBox();
        e = { geo, world: t.world, inv: t.world.clone().invert() };
        this.underCache.set(t, e);
      }
      out.push(e);
    }
    return out;
  }
  private underTmp: { geo: THREE.BufferGeometry; world: THREE.Matrix4; inv: THREE.Matrix4 }[] = [];
  private underCache = new WeakMap<TileSlot, { geo: THREE.BufferGeometry; world: THREE.Matrix4; inv: THREE.Matrix4 }>();

  /**
   * Distance from `from` to the first solid prop on the segment to `to`, or null when clear. Broad
   * phase: each prop's local bounding box; narrow phase: an exact raycast of that one piece.
   */
  private occluder(from: THREE.Vector3, to: THREE.Vector3): number | null {
    if (!this.track) return null;
    const o = this.occl;
    const len = o.dir.copy(to).sub(from).length();
    if (len < 1e-3) return null;
    o.dir.divideScalar(len);
    o.ray.set(from, o.dir);
    let best: number | null = null;
    for (const sec of this.track.sections) {
      if (sec.s0 > this.s + 25 || sec.s0 + sec.len < this.s - 25) continue;
      for (let k = 0; k < 2; k++) for (const e of k ? this.underSolids(sec) : this.solids(sec)) {
        o.local.copy(o.ray).applyMatrix4(e.inv);
        if (!o.local.intersectBox(e.geo.boundingBox!, o.hit)) continue;
        o.hit.applyMatrix4(e.world);
        if (o.hit.distanceTo(from) > len) continue;
        o.mesh.geometry = e.geo;
        o.mesh.matrixWorld.copy(e.world);
        o.rc.set(from, o.dir);
        o.rc.far = len;
        o.hits.length = 0;
        o.mesh.raycast(o.rc, o.hits);
        for (const h of o.hits) if (best === null || h.distance < best) best = h.distance;
      }
      // Round 20 (coordinator, cash-out review): a land section's ground too — its banks and
      // sandstone outcrops stand beside the way, and the escape's orbit round to his face ran into
      // one (the lens inside the rock for a second and a half).
      // (Settled shots only: the ground is thousands of triangles, and the chase never leaves the way.)
      if (sec.ground && (this.stage === 'cashout' || this.stage === 'crash')) {
        // (Camera round 5: its box first. The chasm's hold tries its places with a few hundred sight
        // lines, and every one walked the thousands of triangles of each land section in reach.)
        let gb = this.groundBoxes.get(sec.ground);
        if (!gb) {
          gb = new THREE.Box3().setFromObject(sec.ground);
          this.groundBoxes.set(sec.ground, gb);
        }
        if (!gb.containsPoint(from) && (!o.ray.intersectBox(gb, o.hit) || o.hit.distanceTo(from) > len)) continue;
        o.rc.set(from, o.dir);
        o.rc.far = len;
        o.hits.length = 0;
        sec.ground.raycast(o.rc, o.hits);
        for (const h of o.hits) if (best === null || h.distance < best) best = h.distance;
      }
    }
    return best;
  }

  private groundBoxes = new WeakMap<THREE.Object3D, THREE.Box3>();

  /** The nearest hit (distance) of the occluder's current ray on any of `meshes` (≥ ~0.7 m across). */
  private meshHit(meshes: THREE.Mesh[], from: THREE.Vector3, len: number): number | null {
    const o = this.occl;
    const sph = this.occlSphere;
    let best: number | null = null;
    {
      for (const m of meshes) {
        if (!m.isMesh || !m.visible || !m.geometry) continue;
        if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
        sph.copy(m.geometry.boundingSphere!).applyMatrix4(m.matrixWorld);
        if (sph.radius < 0.35 || !o.ray.intersectsSphere(sph)) continue;
        o.rc.set(from, o.dir);
        o.rc.far = len;
        o.hits.length = 0;
        m.raycast(o.rc, o.hits);
        for (const h of o.hits) if (best === null || h.distance < best) best = h.distance;
      }
    }
    return best;
  }
  private occlSphere = new THREE.Sphere();

  /**
   * Camera round 2 (coordinator: rockfall debris blocked the lens on desktop; QA: the lintel he had
   * just slid under filled the rockfall's held shot, only his legs under it): in a fall's settled
   * shot, while big broken pieces or a set piece still standing lie across the sight line from his
   * chest or hips to the lens, the lens cranes up over them (eased, up to 1.3 m), or under a lintel
   * (down 0.7 m). Never swings
   * round them or pulls in past them: given to the occlusion swing, the orbit swung back and forth
   * through him every three seconds (straight from side to side).
   */
  private craneK = 0;
  private debrisCrane(dt: number): void {
    let want = 0;
    // (Camera round 5: not for the chasm's held shot, which chooses where it stands against the set
    // pieces and debris itself: the lintel behind the broken edge craned that lens 0.7 m down.)
    // (Nor for the ledge's, chosen the same way over the broken edge: see CameraRig.pitHold.)
    const held = (this.crashKind === 'chasm' && this.rig.gapLip !== null && this.rig.revealK > 0.02) || (this.crashKind === 'ledge' && this.rig.pitK > 0.5);
    if (this.stage === 'crash' && !held) {
      // (Tested from where the lens would be without the crane, so it holds while it helps.)
      const cam = this.tmpCrane2.copy(this.rig.camera.position).setY(this.rig.camera.position.y - this.rig.craneUp);
      const rp = this.runner.root.position;
      const o = this.occl;
      // (From his chest and from his hips: debris low in front of him hid his legs, the chest clear.)
      for (const hy of [1.1, 0.5]) {
        if (want !== 0) break;
        const chest = this.tmpCrane.set(rp.x, rp.y + hy, rp.z);
        const len = o.dir.copy(cam).sub(chest).length();
        if (len <= 0.5) continue;
        o.dir.divideScalar(len);
        o.ray.set(chest, o.dir);
        // Debris and pieces on the ground: up over them. A lintel overhead: down, to look under it
        // (craned up, the lens looked over it at nothing — he lay just beyond).
        const pieces = this.cranePieces;
        pieces.length = 0;
        for (const m of this.debris.root.children as THREE.Mesh[]) pieces.push(m);
        for (const p of this.obstacles.groundPieces(this.s - 25, this.s + 25, this.groundTmp)) p.traverse((c) => (c as THREE.Mesh).isMesh && pieces.push(c as THREE.Mesh));
        if (this.meshHit(pieces, chest, len - 0.3) !== null) want = 1;
        else {
          pieces.length = 0;
          for (const p of this.obstacles.overheadPieces(this.s - 25, this.s + 25, this.groundTmp)) p.traverse((c) => (c as THREE.Mesh).isMesh && pieces.push(c as THREE.Mesh));
          if (this.meshHit(pieces, chest, len - 0.3) !== null) want = -0.7;
        }
      }
    }
    this.craneK += (want - this.craneK) * (1 - Math.exp(-dt * (Math.abs(want) > Math.abs(this.craneK) ? 2.5 : 0.8)));
    this.rig.craneUp = this.craneK * (this.craneK > 0 ? 1.3 : 1);
  }
  /**
   * Camera round 5: what a held shot's lens must keep clear of, besides the sections' props and
   * ground — the set pieces still standing (the lintel he slid under: the chasm's hold stood inside
   * one and the frame was a wall of stone) and the big fallen debris. Their meshes, world matrices
   * current (QA steps the game without drawing it, and only a draw updates them).
   */
  private holdPieces(): THREE.Mesh[] {
    if (this.holdFrozen) return this.holdFrozen;
    const out = this.holdMeshes;
    if (this.holdStamp === this.worldT && out.length) return out;
    this.holdStamp = this.worldT;
    out.length = 0;
    const roots: THREE.Object3D[] = [...this.obstacles.groundPieces(this.s - 30, this.s + 30, this.groundTmp, true), ...this.debris.root.children];
    // (Camera round 6: and the ledge's trough, its walls' courses and their ruined tops — the
    // ledge's hold looks down into it past them.)
    if (this.ledgeBed) roots.push(this.ledgeBed);
    for (const r of roots) {
      r.updateWorldMatrix(true, true);
      r.traverse((c) => {
        const m = c as THREE.Mesh;
        if (m.isMesh && m.visible && m.geometry) out.push(m);
      });
    }
    return out;
  }
  private holdMeshes: THREE.Mesh[] = [];
  private holdStamp = -1;
  /**
   * Camera round 8: the pieces as they lay when a held shot's search began (stand-ins sharing their
   * geometry, at the pose they had then), while it runs — see CameraRig.pitSettled; or null.
   */
  private holdFrozen: THREE.Mesh[] | null = null;
  private freezeHold(on: boolean): void {
    if (!on) {
      this.holdFrozen = null;
      return;
    }
    this.holdFrozen = null;
    this.holdStamp = -1;
    this.holdFrozen = this.holdPieces().map((m) => {
      if ((m as THREE.InstancedMesh).isInstancedMesh) return m;
      const c = new THREE.Mesh(m.geometry, m.material);
      c.name = m.name;
      c.matrixAutoUpdate = false;
      c.matrixWorldAutoUpdate = false;
      c.matrixWorld.copy(m.matrixWorld);
      return c;
    });
  }
  private holdBox = new THREE.Box3();
  private holdDir = new THREE.Vector3();
  private holdTo = new THREE.Vector3();

  /** The first solid (props, ground, set pieces, debris) on the way from `a` to `b`, or null. */
  private holdSight(a: THREE.Vector3, b: THREE.Vector3): number | null {
    let best = this.occluder(a, b);
    const o = this.occl;
    const len = o.dir.copy(b).sub(a).length();
    if (len < 1e-3) return best;
    o.dir.divideScalar(len);
    o.ray.set(a, o.dir);
    const h = this.meshHit(this.holdPieces(), a, len);
    if (h !== null && (best === null || h < best)) best = h;
    return best;
  }

  /**
   * Camera round 7 (critic, the ledge's end frame in world 7): the first leafy prop (a palm's crown, a
   * bush, ferns, vines: the props the solids leave out) on the way from `a` to `b`, or null. A held
   * shot's place is chosen with a cost for foliage across its frame (see CameraRig.pickPit).
   */
  private leafSight(a: THREE.Vector3, b: THREE.Vector3): number | null {
    if (!this.track) return null;
    const o = this.occl;
    const len = o.dir.copy(b).sub(a).length();
    if (len < 1e-3) return null;
    o.dir.divideScalar(len);
    o.ray.set(a, o.dir);
    let best: number | null = null;
    for (const sec of this.track.sections) {
      if (sec.s0 > this.s + 25 || sec.s0 + sec.len < this.s - 25) continue;
      let list = this.leafCache.get(sec);
      if (!list) {
        list = [];
        for (const pl of sec.layout.props) {
          const geo = this.kit.geo.get(pl.piece);
          const mat = this.kit.matOf.get(pl.piece);
          if (!geo || (mat !== 'leaf' && mat !== 'flora')) continue;
          if (!geo.boundingBox) geo.computeBoundingBox();
          const world = sec.root.matrix.clone().multiply(pl.m);
          list.push({ geo, world, inv: world.clone().invert() });
        }
        this.leafCache.set(sec, list);
      }
      for (const e of list) {
        o.local.copy(o.ray).applyMatrix4(e.inv);
        if (!o.local.intersectBox(e.geo.boundingBox!, o.hit)) continue;
        o.hit.applyMatrix4(e.world);
        if (o.hit.distanceTo(a) > len) continue;
        o.mesh.geometry = e.geo;
        o.mesh.matrixWorld.copy(e.world);
        o.rc.set(a, o.dir);
        o.rc.far = len;
        o.hits.length = 0;
        o.mesh.raycast(o.rc, o.hits);
        for (const h of o.hits) if (best === null || h.distance < best) best = h.distance;
      }
    }
    // Camera round 8 (QA: in world 7 this read 0 where foliage crossed the ledge's frame): and the
    // foliage of the set pieces — the ferns by a fallen trunk, the vines on a lintel, the bush on a
    // leaning tree. They stand on the way itself, nearest the lens, and are no section's props: the
    // test above never saw them.
    for (const m of this.setLeaves()) {
      if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
      this.occlSphere.copy(m.geometry.boundingSphere!).applyMatrix4(m.matrixWorld);
      if (!o.ray.intersectsSphere(this.occlSphere)) continue;
      o.rc.set(a, o.dir);
      o.rc.far = len;
      o.hits.length = 0;
      m.raycast(o.rc, o.hits);
      for (const h of o.hits) if (best === null || h.distance < best) best = h.distance;
    }
    return best;
  }
  /** Camera round 8: the leaf meshes of the set pieces within 25 m of him (world matrices current). */
  private setLeaves(): THREE.Mesh[] {
    const out = this.setLeafMeshes;
    if (this.setLeafStamp === this.worldT) return out;
    this.setLeafStamp = this.worldT;
    out.length = 0;
    for (const r of this.obstacles.groundPieces(this.s - 25, this.s + 25, this.setLeafTmp, true)) {
      r.updateWorldMatrix(true, true);
      r.traverse((c) => {
        const m = c as THREE.Mesh;
        if (!m.isMesh || !m.visible || !m.geometry || !m.name.startsWith('obstacle|')) return;
        const key = this.kit.matOf.get(m.name.slice(9));
        if (key === 'leaf' || key === 'flora') out.push(m);
      });
    }
    return out;
  }
  private setLeafMeshes: THREE.Mesh[] = [];
  private setLeafStamp = -1;
  private setLeafTmp: THREE.Object3D[] = [];
  private leafCache = new WeakMap<object, { geo: THREE.BufferGeometry; world: THREE.Matrix4; inv: THREE.Matrix4 }[]>();

  /** Would a held lens at `p` stand in or right against something solid (within ~0.5 m)? */
  private holdBlocked(p: THREE.Vector3): boolean {
    if (this.insideSolid(p)) return true;
    for (const m of this.holdPieces()) {
      if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
      this.holdBox.copy(m.geometry.boundingBox!).applyMatrix4(m.matrixWorld).expandByScalar(0.45);
      if (this.holdBox.containsPoint(p)) return true;
    }
    for (let i = 0; i < 5; i++) {
      if (i < 4) this.holdDir.set(Math.cos((i * Math.PI) / 2), 0, Math.sin((i * Math.PI) / 2));
      else this.holdDir.set(0, 1, 0);
      // (Up, as far as the ceiling probe looks for a soffit to duck under.)
      if (this.holdSight(p, this.holdTo.copy(p).addScaledVector(this.holdDir, i < 4 ? 0.5 : 0.85)) !== null) return true;
    }
    return false;
  }
  /**
   * Camera round 6: where the floor that still stands ends behind him in the ledge's cave-in — the
   * near end of the nearest tile that went down (the cave-in takes whole tiles back to LEDGE_BACK
   * behind where it gave, so that edge stands anywhere from there to a tile's length on) — on the
   * way's centre line at floor height, with the way's heading, the trough's floor and half width.
   * Until the slabs go (0.2 s after the floor gives), where the cave-in will reach.
   */
  private ledgeLip(bed: THREE.Object3D): { pos: THREE.Vector3; fwd: THREE.Vector3; bedY: number; half: number; shaft: THREE.Vector3 } {
    if (this.lipBed !== bed) {
      this.lipBed = bed;
      this.lipExact = false;
      this.lipS0 = this.s;
      this.lipV = null;
    }
    if (!this.lipExact || !this.lipV) {
      let lip: number | null = null;
      for (const sec of this.track.sections)
        for (const t of sec.tiles) {
          if (t.alive) continue;
          const n = this.tileSpan(t)[0];
          if (n >= this.lipS0 - LEDGE_BACK - 0.6 && n <= this.lipS0 + 3 && (lip === null || n < lip)) lip = n;
        }
      this.lipExact = lip !== null;
      const s = lip ?? this.lipS0 - LEDGE_BACK;
      if (!this.lipV || Math.abs(s - this.lipS) > 0.05) {
        const f = this.track.path.sample(s);
        // (Camera round 7: and the shaft of sun the staging sets down through the hole onto him — its
        // axis as the staging leans it, toward the sun along the way — for the hold's choice.)
        const fw = forward(f.yaw);
        const along = this.sunDir.x * fw.x + this.sunDir.z * fw.z;
        this.lipV = { pos: f.pos.clone(), fwd: fw, bedY: bed.position.y, half: LEDGE_HALF, shaft: fw.clone().multiplyScalar(0.55 * along).setY(1).normalize() };
        this.lipS = s;
      }
    }
    return this.lipV;
  }
  private lipBed: THREE.Object3D | null = null;
  private lipExact = false;
  private lipS0 = 0;
  private lipS = 0;
  private lipV: { pos: THREE.Vector3; fwd: THREE.Vector3; bedY: number; half: number; shaft: THREE.Vector3 } | null = null;
  private tmpCrane = new THREE.Vector3();
  private cranePieces: THREE.Mesh[] = [];
  private tmpCrane2 = new THREE.Vector3();

  /** FX round 21: the hips' running height over the ground (slow average), for the chase's lift. */
  private hipRest: number | null = null;
  private headBone: THREE.Object3D | null = null;
  private headPos = new THREE.Vector3();
  private cframeAhead = { pos: new THREE.Vector3(), yaw: 0 };
  private cframeFloor = { pos: new THREE.Vector3(), yaw: 0 };
  private groundTmp: THREE.Object3D[] = [];
  private groundBox = new THREE.Box3();
  private gapBodyPos = new THREE.Vector3();
  /** The chasm fall: the broken causeway's edge (and its heading), and where he went into the water. */
  private chasmLip: { pos: THREE.Vector3; fwd: THREE.Vector3 } | null = null;
  private splashAt: THREE.Vector3 | null = null;
  private rippleAt = Infinity;
  /** QA: pin the camera in the runner's frame (along, lat, up, look height, fov) after the rig. */
  debugPin: { along: number; lat: number; up: number; lookUp: number; fov: number; lookAlong?: number; lookLat?: number } | null = null;

  private corridor(p: THREE.Vector3, cardK = this.rig.revealK): void {
    if (!this.track || !this.runner) return;
    const rp = this.runner.root.position;
    const ry = this.runner.root.rotation.y;
    const along = (p.x - rp.x) * -Math.sin(ry) + (p.z - rp.z) * -Math.cos(ry);
    const s = this.s + THREE.MathUtils.clamp(along, -30, 30);
    const f = this.track.path.sample(s, this.cframe);
    const rx = Math.cos(f.yaw);
    const rz = -Math.sin(f.yaw);
    const lat = (p.x - f.pos.x) * rx + (p.z - f.pos.z) * rz;
    const h = p.y - f.pos.y;
    const walls = this.track.sectionAt(s)?.layout.walls ?? 'low';
    const top = walls === 'tall' || walls === 'cliff' ? 6.4 : walls === 'low' ? 2.2 : 0;
    let lim = h < top ? PATH_HALF - 0.3 : walls === 'none' ? PATH_HALF + 0.4 : Infinity;
    // Round 17: the result shot stays over the way (its orbit swung out over the parapet, into
    // whatever stands beyond it, and the band under the card filled with masonry).
    if ((this.stage === 'cashout' || this.stage === 'crash') && cardK > 0.05) {
      lim = Math.min(lim, PATH_HALF + 0.3 + 8 * (1 - cardK) ** 2); // eased in with the card
      // Camera round 2 (QA hunt, the rockfall's end shot): between walls the held result shot keeps
      // ≥ 1.1 m off the wall. At 0.3 m a blurred block of it filled 45 % of the frame for five
      // seconds beside the card, the runner small at the other edge. (Eased in with the card too.)
      if (h < top) lim = Math.min(lim, PATH_HALF - 0.3 - 0.8 * Math.min(1, cardK * 1.5));
    }
    if (Math.abs(lat) > lim) {
      const d = Math.sign(lat) * lim - lat;
      p.x += rx * d;
      p.z += rz * d;
      // Give back the lost distance along the route (away from the runner), so a wide orbit in a
      // narrow corridor still frames the whole figure instead of pressing against the wall.
      if (this.stage !== 'run' && this.stage !== 'lead') {
        const k = Math.sign(along || -1) * Math.min(3, Math.abs(d)) * 0.8;
        p.x += -Math.sin(ry) * k;
        p.z += -Math.cos(ry) * k;
      }
    }
    // Round 20: over the ledge's open trough the lens may go down into it (the close-in on him
    // lying on the stone below), keeping clear of its floor and walls.
    let floor = f.pos.y + 0.45;
    // Camera round 2 (stairs pass): the chase rides at least 0.8 m over the steps under it and the
    // ones 1.5 m ahead of it — climbing, the next steps rose into the lens's lower edge (0.84 m off);
    // at the head of a descent it sank to 0.54 m over the landing.
    if (this.stage === 'run' || this.stage === 'lead') {
      const fy = f.pos.y;
      const ay = this.track.path.sample(s + 1.5, this.cframeFloor).pos.y;
      floor = Math.max(fy, ay) + 0.8;
      // (And over a set piece on the way — the jump log, blocks, a fallen pillar: the lens passed
      // through the log in world 11. Its box, 1.2 m wider round, so the lens rises on the approach.)
      for (const o of this.obstacles.groundPieces(s - 2, s + 3, this.groundTmp)) {
        const b = this.groundBox.setFromObject(o);
        // (Low pieces only, the ones he goes over: a lens lifted over a standing pier would fly.)
        if (b.isEmpty() || b.max.y - fy > 1.8) continue;
        if (p.x < b.min.x - 1.2 || p.x > b.max.x + 1.2 || p.z < b.min.z - 1.2 || p.z > b.max.z + 1.2) continue;
        floor = Math.max(floor, b.max.y + 0.35);
      }
      // (World pieces — the jump log of world 11 — by their span and height: the lens rises over the
      // 4 m before the near face and settles over the metre past the far one.)
      // Camera round 6 (critic: the log he had just cleared swept across the bottom third of the frame
      // as a blurred band, on every log jump): the chase rides well over a piece he jumps, 1.3 m over
      // its top (its silhouette then passes under the frame's lower edge a metre sooner, and only a
      // sliver of it is ever in the frame), rising from ~7 m before it (over the last 4 m the lens, on
      // its springs, was still coming up as it passed over), and comes back down over the 3.5 m past
      // it (the piece's own ease-out is a metre: from that height, a drop).
      // Camera round 7 (desktop: the log still crossed the frame's foot as a band, 27 % of its height
      // at the peak): on a wide screen 2.3 m over the top, from further out — the height eases in over
      // the 16 m before it, and five times that, up to the full lift, has the lens there ~5 m before the
      // near face (over the last 2.4 m it was still rising as it reached the piece). (A piece passing
      // under the lens crosses the frame's foot at its full size where its top meets the frame's lower
      // edge; that is ~2·r/ρ of the view, ρ ≈ the lens's height over it / sin of that edge's depression,
      // and the edge is held down by his boots in the band: from 2.9 m up the log peaks at ~21-23 % of a
      // desktop frame's height, not much less from higher — see the round's notes.)
      const wide = THREE.MathUtils.clamp((this.rig.camera.aspect - 1) / 0.5, 0, 1);
      const over = 1.3 + 1.0 * wide;
      const pad = 12 + 4 * wide;
      const mul = 4 + 1 * wide;
      for (let k = 0; k <= 3; k += 0.5) {
        const top = this.obstacles.jumpTopAt(s - k, pad);
        // (The piece's height eases in over the 12 m before it; four times that, up to its full
        // height and the margin, lifts the lens over the last 7.)
        if (top !== null && top > 0) floor = Math.max(floor, fy + Math.min(mul * top, top + over) * THREE.MathUtils.smoothstep(3.5 - k, 0, 3.5));
      }
    }
    const L = this.ledgeBed;
    if (L && this.stage === 'crash' && this.crashKind === 'ledge' && this.rig.closeIn > 0) {
      // (The open part only: the trough runs 1.6 m further back under floor that still stands.
      // Local z runs back along the way: +len/2 is its near end.)
      const lp = L.worldToLocal(this.tmpLedge.copy(p));
      if (Math.abs(lp.x) < this.ledgeDims[0] / 2 - 0.35 && lp.z > -this.ledgeDims[1] / 2 + 0.35 && lp.z < this.ledgeDims[1] / 2 - 2.0) floor = L.position.y + 0.8;
    }
    p.y = Math.max(p.y, floor);
  }
  private tmpLedge = new THREE.Vector3();
  private ledgeDims: [number, number] = [0, 0];

  // ------------------------------------------------------------------ crash staging
  /** A tile's span along the route, measured from its world matrix (independent of Track's bookkeeping). */
  private tileSpan(t: { world: THREE.Matrix4; sNear: number; sFar: number }): [number, number] {
    const e = t.world.elements;
    const o = new THREE.Vector3(e[12], e[13], e[14]);
    const d = new THREE.Vector3(-e[8], -e[9], -e[10]).normalize();
    const c = o.addScaledVector(d, 2);
    const mid = (t.sNear + t.sFar) / 2;
    const f = this.track.path.sample(mid);
    const sc = mid + (c.x - f.pos.x) * -Math.sin(f.yaw) + (c.z - f.pos.z) * -Math.cos(f.yaw);
    return [sc - 2, sc + 2];
  }

  /**
   * A stretch a set piece can stand on: level, straight floor (no stairs, no bend), no crash
   * staging, no reveal gate, and inside the built route.
   */
  private clearRun(s0: number, s1: number): boolean {
    const a = this.track.path.sample(s0);
    const y0 = a.pos.y;
    const yaw0 = a.yaw;
    for (let s = s0; s <= s1 + 1e-3; s += 1) {
      const sec = this.track.sectionAt(s);
      if (!sec) return false;
      const f = this.track.path.sample(s);
      if (Math.abs(f.pos.y - y0) > 0.12) return false;
      const d = f.yaw - yaw0;
      if (Math.abs(Math.atan2(Math.sin(d), Math.cos(d))) > 0.2) return false;
      for (const t of sec.tiles) if (t.piece.startsWith('stairs') && Math.abs(this.tileSpan(t)[0] + 2 - s) < 2.5) return false;
    }
    return true;
  }

  /** Whether any floor that cannot cave in (a wide slab, stairs) lies within [s0, s1]. */
  /** Round 20: any land section (its own ground, no causeway course under it) overlaps [s0, s1]. */
  private landIn(s0: number, s1: number): boolean {
    return this.track.sections.some((sec) => (isLand(sec.type) || !!sec.ground) && sec.s0 + sec.len >= s0 && sec.s0 <= s1);
  }

  /**
   * Crash round 6: is there anything solid under the floor in [s0, s1] — a land section's ground, or the
   * causeway's own built courses (some stretches stand on stepped masonry, not piers over water)? Cast
   * down from just under the floor every metre, on the way's middle and a metre to each side, onto the
   * sections' geometry (the floor slabs are drawn apart from it). Where it finds anything above the
   * water, a hole in the floor shows earth or blocks, and he cannot go under there: he dropped through
   * the masonry (chasm1, world 7) or knelt on the earth a metre down (chasm1, world 3).
   */
  private solidUnder(s0: number, s1: number, depth: number | null = null, lats: readonly number[] = [0, -0.9, 0.9], skipUnderWay = false): boolean {
    const rc = (this.underRay ??= new THREE.Raycaster());
    const roots = this.track.sections.filter((sec) => sec.s0 + sec.len >= s0 - 2 && sec.s0 <= s1 + 2).map((sec) => sec.root);
    if (!roots.length) return false;
    for (const g of roots) g.updateWorldMatrix(true, true);
    for (let s = s0; s <= s1 + 1e-3; s += 1) {
      const f = this.track.path.sample(s);
      const right = this.underR.set(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
      for (const lat of lats) {
        rc.set(this.underO.copy(f.pos).addScaledVector(right, lat).setY(f.pos.y - 0.12), DOWN);
        rc.far = depth !== null ? depth - 0.12 : f.pos.y - 0.12 - (WATER_Y + 0.25);
        if (rc.far > 0 && rc.intersectObjects(roots, true).some((h) => !skipUnderWay || !(h.object.userData.underWay || h.object.userData.onWater))) return true;
      }
    }
    return false;
  }
  private underRay: THREE.Raycaster | null = null;
  private underO = new THREE.Vector3();
  private underR = new THREE.Vector3();

  private solidFloorIn(s0: number, s1: number): boolean {
    for (const sec of this.track.sections) {
      for (const t of sec.tiles) {
        if (!t.alive || this.collapsible(t)) continue;
        const [a, b] = this.tileSpan(t);
        if (b >= s0 && a <= s1) return true;
      }
    }
    return false;
  }

  private collapsible(t: { piece: string; alive: boolean }): boolean {
    return t.alive && t.piece !== 'floor_wide_0' && !t.piece.startsWith('stairs');
  }

  /** The start of the first collapsible tile starting within [sMin, sMax] (tile seams make clean edges). */
  private tileEdge(sMin: number, sMax: number): number | null {
    let best: number | null = null;
    for (const sec of this.track.sections) {
      for (const t of sec.tiles) {
        if (!this.collapsible(t)) continue;
        const n = this.tileSpan(t)[0];
        if (n >= sMin && n <= sMax && (best === null || n < best)) best = n;
      }
    }
    return best;
  }

  /** Drop every collapsible tile that starts at or beyond `edge` (up to `to`); returns them for debris. */
  private collapseFrom(edge: number, to: number): { piece: string; world: THREE.Matrix4 }[] {
    const out: { piece: string; world: THREE.Matrix4 }[] = [];
    for (const sec of this.track.sections) {
      for (const t of sec.tiles) {
        if (!this.collapsible(t)) continue;
        const n = this.tileSpan(t)[0];
        if (n < edge - 0.3 || n > to) continue;
        this.track.hideTile(t);
        out.push({ piece: t.piece, world: t.world });
      }
    }
    return out;
  }

  /**
   * Stage the fall. Everything here is presentation chosen after the outcome is
   * known (kind and details come from an RNG seeded by the round id): the runner
   * brakes to a mark, the hazard is timed to meet them there, and the camera,
   * slow motion, dust and debris are choreographed around that beat.
   */
  private stageCrash(st: CrashStaging, r: Rng, mult: number): void {
    const kind = st.kind;
    const F = fallScale(mult, this.motion);
    const e = F.g;
    // Small falls are quick and contained; big ones slow, wide and long. `t` is a real-time delay.
    const slow = (t: number, durK = 1, minK = 0) => {
      // (Round 20: `t` is a delay either way. A positive one used to start the slow motion part-way
      // through, so time stepped from 1 to ~0.7 in one frame: the clip's travel jumped with it, read
      // as a hip jump at the impact.)
      this.slowmo = { t: -Math.abs(t), dur: F.slowDur * durK, min: Math.min(1, F.slowMin + minK) };
    };
    const v = this.speed;
    const sec = this.track.sectionAt(this.s);
    const openSide = sec?.layout.walls === 'cliff' ? (sec.mirror ? 1 : -1) : r.chance(0.5) ? 1 : -1;
    this.timeScale = 1;
    // (Pillar and trip take the close over-the-shoulder chasm framing: the gate's and the rockfall's
    // pull wide and high, and he lies only a couple of metres from where the clip starts.)
    // (Crash round 6: the second chasm drops him with the floor, as the ledge does, into the water: the
    // ledge's lens at the lip tilting down after him.)
    const drops = kind === 'chasm' && st.variant % 2 === 1;
    // Crash round 6 (critic: the 1.00x start and the gate "look identical"): the fall at the push-off is
    // its own beat where the floor allows it — the way itself goes, from his toes out into the distance,
    // before he has taken a step; no door. (Where it cannot — land under it, no seam in reach, a wide
    // slab at his feet — the door still slams down in front of him.)
    // (The start's own platform is one wide slab: the first seam that can go is ~4 m on.)
    const startEdge = st.atStart ? this.tileEdge(this.s + 0.9, this.s + 4.6) : null;
    const startFall = startEdge !== null && !this.solidUnder(startEdge, startEdge + 14) && !this.solidFloorIn(startEdge, startEdge + 5);
    const shot = kind === 'ledge' || drops ? 'ledge' : kind === 'chasm' || kind === 'pillar' || kind === 'trip' || startFall ? 'chasm' : kind === 'rockfall' ? 'rockfall' : 'gate';
    // (Pillar and trip: he runs on while the column comes down, so the chase lens stays with him
    // until the clip starts; see there.)
    const crashCam = () => this.rig.setMode('crash', { side: st.variant ? -openSide : openSide, shot, variant: st.variant, epic: e });
    if (kind !== 'pillar' && kind !== 'trip' && kind !== 'ledge' && !drops) crashCam();
    const wallsOf = (s: number) => this.track.sectionAt(s)?.layout.walls ?? 'low';
    const frameAt = (s: number) => {
      const f = this.track.path.sample(s);
      return { pos: f.pos.clone(), yaw: f.yaw, fwd: forward(f.yaw), right: new THREE.Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw)) };
    };
    const onPath = (at: { pos: THREE.Vector3; right: THREE.Vector3 }) => (x: number, z: number) => {
      const lateral = Math.abs((x - at.pos.x) * at.right.x + (z - at.pos.z) * at.right.z);
      return lateral < PATH_HALF + 0.2 ? at.pos.y : null;
    };
    const n = (k: number) => Math.max(1, Math.round(k * F.debris));
    const B = this.cine.billows;
    // The main impact: camera kick (trauma, a jolt of the operator, a lens punch) and a flash.
    const kick = (k = 1) => {
      this.rig.addTrauma(F.shake * k);
      this.rig.jolt(0.6 * k + 0.6 * e * k, F.kick * k);
      this.lastJolt = this.worldT;
    };

    if (kind === 'ledge') {
      // Round 20: the floor caves in under him onto the causeway's lower course, 2.75 m down:
      // stone, not water. fall_drop (character agent): the floor goes at 0.13 s, free fall
      // flailing, feet on the bed at 0.93 s, crumple, roll onto his back.
      // Round 20 (coordinator, ledge0 review: "he simply ends up down in a pit"): the cave-in is a
      // beat of its own. He runs on for LEDGE_RUN s while cracks race across the floor round him and
      // grit jumps from them; then the slabs under and round him tip and drop, and he drops with
      // them in a held breath of slow motion, the lens at the lip tilting down after him (never
      // craning away over the walls); on the stone it comes down into the trough beside him.
      // (The root runs out over the clip's 0.2 s cross-fade while the clip's own travel, carried
      // by the root, fades in: their sum keeps his speed.)
      // (Where it will give, as he runs on; the cave-in, the trough and the slabs are placed from
      // where he actually is when it gives.)
      let sDrop = this.s + v * LEDGE_RUN;
      const halt = v * 0.1;
      // He runs on at his speed until the floor gives.
      this.setStop(sDrop + 60);
      let h = frameAt(sDrop + halt);
      let bedY = h.pos.y - LEDGE_DROP;
      const span = 4 + 2 * e;
      let pit = { origin: h.pos.clone(), right: h.right.clone(), half: LEDGE_HALF - 0.05, top: h.pos.y - 0.05 };
      const bed = (x: number, z: number) => {
        const lat = Math.abs((x - h.pos.x) * h.right.x + (z - h.pos.z) * h.right.z);
        return lat < LEDGE_HALF - 0.05 ? bedY : lat < PATH_HALF + 1.5 ? h.pos.y : null;
      };
      // The warning: cracks race across the floor under him and ahead (the way's width, spreading
      // over most of the run-on), grit jumps from them, the ground groans. (They hold until the
      // slabs go and fade as they drop: a decal left in the air over the hole read as a floating line.)
      // (Round 20: drawn as dark jagged strips on the slabs, segment by segment from one side to the
      // other: the crack decal did not show in the films at all.)
      const crackAt = (along: number, _len: number, t0: number) => {
        const f = frameAt(sDrop + along);
        const n = 9;
        const w = PATH_HALF * 2 - 0.2;
        const from = r.chance(0.5) ? -1 : 1;
        let x = from * (w / 2);
        let z = 0;
        for (let k = 0; k < n; k++) {
          const dx = (-from * w) / n;
          const dz = r.range(-0.18, 0.18);
          const seg = new THREE.Mesh(this.crackGeo, this.crackMat);
          const len = Math.hypot(dx, dz);
          const mid = f.pos.clone().addScaledVector(f.right, x + dx / 2).addScaledVector(f.fwd, z + dz / 2).setY(f.pos.y + 0.025);
          seg.position.copy(mid);
          seg.rotation.set(0, f.yaw + Math.atan2(dz, dx), 0);
          seg.scale.set(len + 0.04, 1, r.range(0.05, 0.09));
          seg.visible = false;
          this.ledgeCracks.add(seg);
          this.later(t0 + (k / n) * 0.3, () => (seg.visible = true));
          x += dx;
          z += dz;
        }
      };
      this.ledgeCracks.clear();
      if (!this.ledgeCracks.parent) this.scene.add(this.ledgeCracks);
      // (Gone as the slabs go.)
      this.later(LEDGE_RUN + 0.2, () => this.ledgeCracks.clear());
      crackAt(0.2, 1.6 + 0.4 * e, 0);
      crackAt(span * 0.55, 1.4 + 0.4 * e, 0.08);
      crackAt(-LEDGE_BACK * 0.6, 1.2, 0.16);
      this.sounds.tremor(0.6 + 0.4 * e);
      this.rig.addTrauma(0.1 + 0.08 * e);
      for (let k = 0; k < 7; k++) {
        this.later(0.05 + (k / 7) * (LEDGE_RUN - 0.1), () => {
          const f = frameAt(sDrop + r.range(-LEDGE_BACK, span));
          const p = f.pos.clone().addScaledVector(f.right, r.range(-PATH_HALF + 0.3, PATH_HALF - 0.3)).setY(f.pos.y + 0.05);
          this.particles.burst(p, 5, { spread: 0.3, up: 1.6, speed: 0.6, size: 0.045, life: 0.6, color: DUST_DARK, alpha: 0.7, gravity: 9, drag: 0.4, grow: 0 });
          if (k % 2 === 0) B.puff(p, { count: 1, spread: 0.4, jitter: 0.3, vel: new THREE.Vector3(0, 0.5, 0), size: [0.3, 0.9], life: 1.2, alpha: 0.26, tint: DUST_T, rise: 0.1, floor: f.pos.y });
        });
      }
      // It gives.
      this.later(LEDGE_RUN, () => {
        sDrop = this.s;
        h = frameAt(sDrop + halt);
        bedY = h.pos.y - LEDGE_DROP;
        // (Round 20: 2 m longer at the far end: the cave-in takes whole tiles, and past a short
        // trough's end wall the lagoon showed in the hole. It runs 1.6 m back under the floor that
        // still stands behind the cave-in. Under the floor until it gives.)
        // (The undercroft's walls stand just inside the way's edge, in front of the world's own
        // foundations, whose damp lower course read as camouflage: see placeLedgeBed.)
        this.placeLedgeBed(frameAt(sDrop - LEDGE_BACK - 0.4), bedY, span + LEDGE_BACK + 4.0);
        // (World round 29: the piers under the slabs in its footprint go with them: the trough open end to end.)
        this.track.hideUnder(sDrop - LEDGE_BACK - 0.4, sDrop + span + 4.0);
        pit = { origin: h.pos.clone(), right: h.right.clone(), half: LEDGE_HALF - 0.05, top: h.pos.y - 0.05 };
        this.setStop(this.s + halt);
        this.runner.play('fall_drop', 0.2);
        this.ledgeDown = true;
        crashCam();
        B.settleBelow = bedY + 0.3;
        this.sounds.event?.('fall_drop', 1);
        // A held breath while he drops: eased in over 0.45 s, out after he is down. (Shallow: a deep
        // one froze his flailing in the air while the lens moved on real time.)
        this.slowmo = { t: 0, dur: 2.0, min: 0.66 };
        this.slowFloorTarget = 0;
      });
      // The floor goes (fall_drop's floor goes at 0.13 s): from behind him to a few metres ahead.
      // The slabs under and round him tip outward about their outer edges as they drop, he drops
      // with them; they break up before they land.
      // (0.2 s: with the clip's cross-fade his feet leave the floor then; sooner, he stood in the air.)
      this.later(LEDGE_RUN + 0.2, () => {
        const tiles = this.collapseFrom(sDrop - LEDGE_BACK, sDrop + span);
        tiles.forEach((t, i) => {
          const tp = new THREE.Vector3().setFromMatrixPosition(t.world).sub(h.pos);
          const out = Math.sign(tp.dot(h.right) || (r.chance(0.5) ? 1 : -1));
          const along = tp.dot(h.fwd);
          // (His landing and roll, about 2-3 m on and within 0.8 m of the centre line, and the line
          // from the lens behind him, stay clear: the slabs there tip out to the trough's sides
          // and break before they land.)
          const onTrack = Math.abs(tp.dot(h.right)) < 1.3 && along > -LEDGE_BACK - 0.5 && along < 5.5;
          const tg = this.kit.geo.get(t.piece);
          if (tg && !tg.boundingBox) tg.computeBoundingBox();
          const ts = new THREE.Vector3().setFromMatrixScale(t.world);
          const tb = tg?.boundingBox;
          // A slab as wide as the way (some sections' floors) tipping out to one side swung over
          // him like a trapdoor and hid the landing: those drop near flat, pitch a little, and
          // break up early.
          const wide = !!tb && Math.max((tb.max.x - tb.min.x) * ts.x, (tb.max.z - tb.min.z) * ts.z) > 1.7;
          // (Round 20: every slab from just behind him to well past where he comes to lie, whatever
          // its size and side: one tipping out from the side bounced off the wall and lay on him.)
          const overHim = along > -1.2 && along < 7;
          if ((wide && onTrack) || overHim) {
            // (A wide one over his landing crumbles as it goes: a few small pieces thrown to the
            // trough's sides. Its halves came to rest on him.)
            const p0 = new THREE.Vector3().setFromMatrixPosition(t.world);
            for (let k = 0; k < 3; k++) {
              const o = k === 1 ? -out : out;
              const p = p0.clone().addScaledVector(h.right, o * r.range(0.2, 0.6)).addScaledVector(h.fwd, r.range(-0.5, 0.5));
              this.debris.spawn(`shard_${k + 1}`, new THREE.Matrix4().compose(p, new THREE.Quaternion().setFromEuler(new THREE.Euler(r.range(0, 6), r.range(0, 6), 0)), new THREE.Vector3(0.32, 0.32, 0.32).multiplyScalar(r.range(0.8, 1.2))), new THREE.Vector3(0, -r.range(0, 0.4), 0).addScaledVector(h.right, o * r.range(2.6, 3.4)), new THREE.Vector3(r.range(-4, 4), r.range(-2, 2), r.range(-4, 4)), bed, { walls: pit, restitution: 0.2 });
            }
            this.particles.burst(p0, 6, { spread: 0.5, up: 0.8, speed: 1.5, size: 0.05, life: 0.8, color: DUST_DARK, alpha: 0.6, gravity: 9, drag: 0.4, grow: 0 });
            return;
          }
          // Tipping outward: a spin about the way's axis, the inner edge going down first.
          const tip = h.fwd.clone().multiplyScalar(-out * (wide ? 0.5 : onTrack ? r.range(2.2, 3.0) : r.range(1.2, 2.0)));
          const vel = new THREE.Vector3(r.range(-0.15, 0.15), -r.range(0.2, 0.6), r.range(-0.15, 0.15)).addScaledVector(h.right, out * (onTrack ? r.range(2.0, 2.4) : r.range(0.5, 1.1)));
          this.debris.spawn(t.piece, t.world, vel, tip.add(new THREE.Vector3(r.range(-0.3, 0.3), r.range(-0.2, 0.2), r.range(-0.3, 0.3))), bed, {
            breakInto: onTrack || wide ? 3 : i % 3 === 0 ? 2 : 0,
            breakAfter: onTrack ? r.range(0.42, 0.52) : wide ? r.range(0.3, 0.38) : i % 3 === 0 ? r.range(0.5, 0.7) : Infinity,
            walls: pit,
            restitution: 0.1,
            // (The stone as on the pier: the floor atlas's moss read as green blobs lying on him.)
            material: this.pierMaterial(t.piece),
          });
          // Grit off its broken edges.
          const p = new THREE.Vector3().setFromMatrixPosition(t.world);
          this.particles.burst(p, 5, { spread: 0.6, up: 0.4, speed: 0.8, size: 0.04, life: 0.9, color: DUST_DARK, alpha: 0.6, gravity: 9, drag: 0.3, grow: 0 });
          if (i % 2 === 0) B.puff(p, { count: 1, spread: 1.0, jitter: 0.6, vel: new THREE.Vector3(0, 0.9, 0), size: [0.6, 1.8], life: 1.3, alpha: 0.18, tint: DUST_T, rise: 0.3 });
        });
        kick(0.6);
        this.sounds.impact(0.6 + 0.3 * e, false);
      });
      // Grit and chips fall with him, streaking past.
      const hips = this.runner.body.getObjectByName('hips');
      for (let k = 0; k < 16; k++) {
        this.later(LEDGE_RUN + 0.15 + k * 0.045, () => {
          const hp = new THREE.Vector3();
          if (hips) hips.getWorldPosition(hp);
          else hp.copy(this.runner.root.position);
          for (let j = 0; j < 2; j++) {
            const lip = h.pos.clone().addScaledVector(h.right, r.range(-PATH_HALF, PATH_HALF)).addScaledVector(h.fwd, r.range(-0.5, 2)).setY(h.pos.y - 0.05);
            this.grit.emit({ pos: lip, vel: new THREE.Vector3(r.range(-0.3, 0.3), -r.range(0.5, 2), r.range(-0.3, 0.3)), size: r.range(0.008, 0.02), life: 1.5, alpha: 0.9, drag: 0.05 });
          }
          const near = hp.clone().add(new THREE.Vector3(r.range(-0.8, 0.8), r.range(0.3, 1.2), r.range(-0.8, 0.8)));
          this.grit.emit({ pos: near, vel: new THREE.Vector3(r.range(-0.4, 0.4), -r.range(3, 6), r.range(-0.4, 0.4)), size: r.range(0.012, 0.03), life: 1.2, alpha: 0.9, drag: 0.05 });
        });
      }
      // Feet on the bed (0.93 s): dust thrown out along the pit floor, grit, a hard kick.
      this.later(LEDGE_RUN + LEDGE_LAND, () => {
        const hp = new THREE.Vector3();
        if (hips) hips.getWorldPosition(hp);
        else hp.copy(this.runner.root.position);
        const p = hp.clone().setY(bedY + 0.05);
        for (let k = 0; k < 6; k++) {
          const a = (k / 6) * Math.PI * 2;
          B.puff(p, { count: 1, spread: 0.4, jitter: 0.4, vel: new THREE.Vector3(Math.cos(a) * 2.2, 0.4, Math.sin(a) * 2.2), size: [0.5, 1.8], life: 1.6, alpha: 0.3, tint: DUST_T, rise: 0.05, floor: bedY });
        }
        this.particles.burst(p, 14, { spread: 0.8, up: 1.6, speed: 2.4, size: 0.06, life: 0.9, color: DUST_DARK, alpha: 0.7, gravity: 9.8, drag: 0.3, grow: 0 });
        kick(1);
        this.sounds.event?.('ledge_land', 0.6 + 0.4 * e);
        // The lens comes down into the trough beside him: a low three-quarter view ~2.1 m off,
        // 0.9 m over the stone (coordinator, ledge0 review 2: 0.5 m lower and closer).
        this.rig.closeIn = 1.25;
        this.rig.closeUp = -0.6;
        // (Off to his side by about 1 m only: further, the lens was outside the open trough's
        // footprint, and the guard held it over the floor above, looking down from 3 m.)
        this.rig.closeSide = 0.75;
        // A shaft of sun down through the hole, steep (through the hole, never through a wall), with
        // dust turning in it. Camera round 8 (critic, world 7's ledge on desktop: the shaft lay across
        // his torso): set down once the lens's hold is chosen, just beyond him as the lens sees him
        // (see placeLedgeShaft) — it stands up behind him, lighting the stone he lies on, never over
        // him. The light comes up meanwhile.
        const sd = this.sunDir;
        const along = sd.x * h.fwd.x + sd.z * h.fwd.z;
        const dir = h.fwd.clone().multiplyScalar(0.55 * along).setY(1).normalize();
        this.ledgeShaft = { at: this.worldT, body: p.clone().setY(bedY), fwd: h.fwd.clone(), dir, foot: null };
        this.ledgeLandAt = this.worldT;
        this.cine.beams.level = 1;
        for (let k = 0; k < 60; k++) {
          this.later(0.2 + k * 0.1, () => {
            const S = this.ledgeShaft;
            if (!S?.foot) return;
            const q = S.foot.clone().addScaledVector(S.dir, r.range(0.4, 2.6)).add(new THREE.Vector3(r.range(-0.35, 0.35), 0, r.range(-0.35, 0.35)));
            this.particles.burst(q, 2, { spread: 0.3, up: 0.05, speed: 0.08, size: 0.03, life: 2.6, color: MOTE, alpha: 0.9, gravity: 0.04, drag: 1.5, grow: 0 });
          });
        }
      });
      this.holdReveal(LEDGE_RUN + LEDGE_LAND + 0.25);
    } else if (drops) {
      // Crash round 6, the second chasm (critic: "on phone he ends standing at the edge"): the floor
      // gives under him as he runs. Cracks race across it round him for CHASM_RUN s, then the slabs
      // under and round him go, he drops with them flailing (fall_drop) and goes into the water feet
      // first: a white-water crown and a column after him, spray, the rings and the foam; the water
      // takes him under (the game carries him on down after the clip's own drop: `sink`) and he is gone.
      // The lens holds at the lip and tilts down after him (the ledge's shot), onto the water.
      let sDrop = this.s + v * CHASM_RUN;
      this.setStop(sDrop + 60);
      this.chasmDrop = true;
      const h0 = frameAt(sDrop);
      B.settleBelow = h0.pos.y - 0.4;
      this.cine.cracks.spawn(h0.pos.clone().setY(h0.pos.y + 0.05), h0.yaw, PATH_HALF * 2 + 0.2, 2.6 + 1.5 * e, CHASM_RUN * 0.8, 0.12);
      this.cine.cracks.spawn(h0.pos.clone().setY(h0.pos.y + 0.05).addScaledVector(h0.fwd, 2.2), h0.yaw, PATH_HALF * 2 + 0.2, 1.8 + e, CHASM_RUN * 0.8, 0.12);
      this.sounds.tremor(0.6 + 0.4 * e);
      this.rig.addTrauma(0.1 + 0.08 * e);
      for (let k = 0; k < 6; k++) {
        this.later(0.03 + (k / 6) * (CHASM_RUN - 0.05), () => {
          const f = frameAt(sDrop + r.range(-1, 3));
          const p = f.pos.clone().addScaledVector(f.right, r.range(-PATH_HALF + 0.3, PATH_HALF - 0.3)).setY(f.pos.y + 0.05);
          this.particles.burst(p, 5, { spread: 0.3, up: 1.6, speed: 0.6, size: 0.045, life: 0.6, color: DUST_DARK, alpha: 0.7, gravity: 9, drag: 0.4, grow: 0 });
          if (k % 2 === 0) B.puff(p, { count: 1, spread: 0.4, jitter: 0.3, vel: new THREE.Vector3(0, 0.5, 0), size: [0.3, 0.9], life: 1.2, alpha: 0.26, tint: DUST_T, rise: 0.1, floor: f.pos.y });
        });
      }
      // How long he falls to the water: fall_drop's free fall starts 0.13 s in, from the floor.
      const depth = Math.max(0.6, h0.pos.y - WATER_Y);
      const tIn = 4 / 30 + Math.sqrt((2 * depth) / 9.8);
      let h = h0;
      this.later(CHASM_RUN, () => {
        sDrop = this.s;
        h = frameAt(sDrop);
        this.setStop(this.s + v * 0.1);
        this.runner.play('fall_drop', 0.2);
        crashCam();
        this.sounds.event?.('fall_drop', 1);
        // A held breath while he drops (shallow: a deep one froze his flailing in the air).
        this.slowmo = { t: 0, dur: 2.0, min: 0.7 };
        this.slowFloorTarget = 0;
      });
      // The floor goes (fall_drop's floor goes at 0.13 s): from a metre behind him to well ahead.
      this.later(CHASM_RUN + 0.15, () => {
        const under = this.tileUnder(sDrop + 0.1);
        const from = (under ? this.tileSpan(under)[0] : sDrop - 0.5) - 1.0;
        const tiles = this.collapseFrom(from, sDrop + F.span * 0.5 + 3);
        const gorge = { origin: h.pos.clone(), right: h.right.clone(), half: PATH_HALF + 0.15, top: h.pos.y - 0.05 };
        tiles.forEach((t, i) => {
          const tp = new THREE.Vector3().setFromMatrixPosition(t.world).sub(h.pos);
          const along = tp.dot(h.fwd);
          const out = Math.sign(tp.dot(h.right) || (r.chance(0.5) ? 1 : -1));
          // (The slabs in his fall line drop fast and tip out to the sides: he never rides one down.)
          const inLine = along > -1.5 && along < 3;
          this.later(inLine ? 0 : 0.04 + i * 0.05, () => {
            this.debris.spawn(
              t.piece,
              t.world,
              inLine ? h.right.clone().multiplyScalar(out * r.range(2.2, 3.0)).setY(-r.range(3.2, 4.2)) : new THREE.Vector3(r.range(-0.5, 0.5), r.range(-1.2, 0), r.range(-0.5, 0.5)),
              new THREE.Vector3(r.range(-1.2, 1.2), r.range(-0.3, 0.3), r.range(-1.2, 1.2)),
              () => null,
              { breakInto: 2, breakAfter: r.range(0.3, 0.55), walls: gorge, material: this.pierMaterial(t.piece) },
            );
            const p = new THREE.Vector3().setFromMatrixPosition(t.world);
            this.particles.burst(p, 6, { spread: 0.6, up: 0.4, speed: 0.8, size: 0.04, life: 0.9, color: DUST_DARK, alpha: 0.6, gravity: 9, drag: 0.3, grow: 0 });
            if (i % 2 === 0) B.puff(p, { count: 1, spread: 1.2, jitter: 0.6, vel: new THREE.Vector3(0, 1.1, 0).addScaledVector(h.fwd, -0.3), size: [0.8, 2.2 + e], life: 1.4, alpha: 0.2, tint: DUST_T, rise: 0.3 });
          });
        });
        kick(0.6);
        this.fx.flash = 0.12;
        this.sounds.impact(0.6 + 0.3 * e, false);
      });
      // Grit and chips fall with him, streaking past.
      const hips = this.runner.body.getObjectByName('hips');
      for (let k = 0; k < 14; k++) {
        this.later(CHASM_RUN + 0.15 + k * 0.045, () => {
          for (let j = 0; j < 2; j++) {
            const lip = h.pos.clone().addScaledVector(h.right, r.range(-PATH_HALF, PATH_HALF)).addScaledVector(h.fwd, r.range(-1, 2)).setY(h.pos.y - 0.05);
            this.grit.emit({ pos: lip, vel: new THREE.Vector3(r.range(-0.3, 0.3), -r.range(0.5, 2), r.range(-0.3, 0.3)), size: r.range(0.008, 0.02), life: 1.5, alpha: 0.9, drag: 0.05 });
          }
        });
      }
      // Into the water, feet first.
      this.later(CHASM_RUN + tIn, () => {
        const p = new THREE.Vector3();
        if (hips) hips.getWorldPosition(p);
        else p.copy(this.runner.root.position);
        p.setY(WATER_Y);
        this.splashCrown(p, 1);
        this.splashAt = p.clone();
        this.water.splash(p.x, p.z, BODY_RIPPLE);
        this.later(0.16, () => this.splashColumn(p, 1));
        for (let k = 1; k <= 9; k++) this.later(0.35 + k * 0.24, () => this.splashBubbles(p, 1.0 + k * 0.12, 1 - k * 0.07));
        // Rings again where he went under, as the bubbles break (faint: see BODY_RIPPLE).
        this.later(1.2, () => this.water.splash(p.x, p.z, 0.22));
        this.later(2.6, () => this.water.splash(p.x, p.z, 0.18));
        this.sounds.impact(0.9, true);
        this.rig.addTrauma(0.15);
      });
      // Under: once the clip's own drop ends (its landing, 0.93 s, now in the water) the water carries him
      // on down, slowing; gone from sight once his head is well under.
      this.later(CHASM_RUN + LEDGE_LAND - 0.02, () => (this.sink = { t: 0, at: 0, depth: 0, hideAt: 0.55 }));
      this.holdReveal(CHASM_RUN + tIn + 0.1);
    } else if (kind === 'chasm') {
      const ledge = false;
      // Skid to the lip of a tile seam. Cracks race across the floor first; then the floor beyond
      // drops away from the edge outwards, breaking up as it goes.
      const want = this.s + (v * 0.45) / 2 + 0.55;
      const edge = this.tileEdge(Math.max(this.s + 1.4, want - 2.2), want + 4) ?? want;
      this.setStop(edge - 0.5);
      const h = frameAt(edge);
      // Round 19: dust that sinks below the lip settles out fast (it hung over the gorge's water
      // as a brown veil seen from above).
      const bedY = h.pos.y - LEDGE_DROP;
      B.settleBelow = ledge ? bedY + 0.3 : h.pos.y - 0.4;
      // Round 20: the gorge's walls, for the falling slabs and blocks to knock against.
      const gorge = { origin: h.pos.clone(), right: h.right.clone(), half: PATH_HALF + 0.15, top: h.pos.y - 0.05 };
      // The ledge's floor: the lower course under the gap (and what lands on it stays there).
      const bed = (x: number, z: number) => (Math.abs((x - h.pos.x) * h.right.x + (z - h.pos.z) * h.right.z) < PATH_HALF + 0.15 ? bedY : null);
      if (ledge) this.placeLedgeBed(h, bedY, F.span + 3);
      // Once he is going under, the gorge clears: what still hangs just over the lip thins too.
      this.later(1.6, () => {
        if (B.settleBelow !== null) B.settleBelow = h.pos.y + 1.0;
      });
      this.rig.focus.copy(h.pos).addScaledVector(h.fwd, 2).setY(h.pos.y + 0.2);
      // Pre-impact: the fissure spreads across the seam, grit jumps from it, the ground groans.
      this.cine.cracks.spawn(h.pos.clone().setY(h.pos.y + 0.05).addScaledVector(h.fwd, 0.3), h.yaw, PATH_HALF * 2 + 0.2, 2.2 + 2 * e, F.pre * 0.9, F.pre * 0.1 + 0.12);
      this.sounds.tremor(0.5 + 0.5 * e);
      this.rig.addTrauma(0.12 + 0.1 * e);
      for (let k = 0; k < 4 + Math.round(4 * e); k++) {
        this.later((k / (4 + 4 * e)) * F.pre, () => {
          const p = h.pos.clone().addScaledVector(h.right, r.range(-PATH_HALF, PATH_HALF)).setY(h.pos.y + 0.05);
          this.particles.burst(p, 5, { spread: 0.3, up: 1.8, speed: 0.6, size: 0.05, life: 0.6, color: DUST_DARK, alpha: 0.7, gravity: 9, drag: 0.4, grow: 0 });
          B.puff(p, { count: 1, spread: 0.4, jitter: 0.3, vel: new THREE.Vector3(0, 0.6, 0), size: [0.3, 1.1], life: 1.4, alpha: 0.35, tint: DUST_T, rise: 0.1, floor: h.pos.y });
        });
      }
      this.later(F.pre, () => {
        const tiles = this.collapseFrom(edge, edge + F.span);
        const dist = (m: THREE.Matrix4) => new THREE.Vector3().setFromMatrixPosition(m).distanceTo(h.pos);
        tiles.sort((a, b) => dist(a.world) - dist(b.world));
        const gap = 0.07 * (1 + 0.8 * e);
        tiles.forEach((t, i) => {
          this.later(0.02 + i * gap, () => {
            // A slab in his fall line (the first metres beyond the lip, where he goes over at ~1.1 s)
            // drops fast and tips out sideways, so he never lands on, rides or clips a falling slab.
            const tp = new THREE.Vector3().setFromMatrixPosition(t.world).sub(h.pos);
            const along = tp.dot(h.fwd);
            const inLine = along > -0.5 && along < 3.5;
            const out = Math.sign(tp.dot(h.right) || (r.chance(0.5) ? 1 : -1));
            this.debris.spawn(
              t.piece,
              t.world,
              inLine
                ? h.right.clone().multiplyScalar(out * r.range(2.2, 3.2)).setY(-r.range(3.5, 4.5))
                : new THREE.Vector3(r.range(-0.6, 0.6), r.range(-1.5, 0), r.range(-0.6, 0.6)),
              new THREE.Vector3(r.range(-1.2, 1.2), r.range(-0.3, 0.3), r.range(-1.2, 1.2)),
              ledge ? bed : () => null,
              // Slabs crack up as they drop: the nearer ones a moment after they go. (Round 19: into
              // fewer pieces; four apiece filled the gorge with a hail of look-alike chunks.)
              { breakInto: 2, breakAfter: r.range(0.3, 0.6), walls: gorge },
            );
            const p = new THREE.Vector3().setFromMatrixPosition(t.world);
            p.y += 0.1;
            this.particles.burst(p, 10, { spread: 3, up: 1.4, speed: 2.6, size: 0.6, life: 1.6, color: DUST, alpha: 0.25 });
            // A cloud boils up out of the gap and rolls back over the lip.
            B.puff(p, { count: 1 + Math.round(2 * F.dust), spread: 3, jitter: 1.2, vel: new THREE.Vector3(0, 1.6 + 1.2 * e, 0).addScaledVector(h.fwd, -0.4), size: [1.2, 3.2 + 2 * e], life: 1.6 + 1.0 * e, alpha: 0.2, tint: DUST_T, rise: 0.35, drag: 1.1 });
            if (i === 0) kick();
            else if (i < 3) this.rig.addTrauma(0.15);
          });
        });
        this.fx.flash = 0.18 + 0.1 * e;
        this.sounds.impact(0.7 + 0.3 * e, false);
      });
      // Grit pours off the broken lip for a while.
      for (let k = 0; k < 10 + 8 * e; k++) {
        this.later(F.pre + 0.2 + k * 0.18, () => {
          const p = h.pos.clone().addScaledVector(h.right, r.range(-PATH_HALF, PATH_HALF)).setY(h.pos.y - 0.05);
          this.particles.burst(p, 4, { spread: 0.4, up: 0.1, speed: 0.4, size: 0.18, life: 1.4, color: DUST_DARK, alpha: 0.45, gravity: 6 });
        });
      }
      // Loose blocks from the walls go with it.
      const walls = wallsOf(edge + 3);
      const blocks = (count: number, at0: number, spanK: number, t0: number, big: boolean) => {
        for (let k = 0; k < count; k++) {
          const side = walls === 'cliff' ? -openSide : k % 2 ? 1 : -1;
          const p = h.pos.clone().addScaledVector(h.fwd, at0 + r.range(0, spanK)).addScaledVector(h.right, side * r.range(1.8, 2.2)).setY(h.pos.y + r.range(0.8, big ? 3.2 : 1.6));
          this.later(t0 + k * 0.12, () => {
            // (Round 19: small ones are irregular rocks, not the kit's little brick cubes.)
            this.debris.spawn(big ? r.pick(['rubble_2', 'rubble_3', 'rock_mid_0']) : r.pick(['rock_mid_0', 'rock_mid_1', 'rock_mid_2']), new THREE.Matrix4().compose(p, new THREE.Quaternion().setFromEuler(new THREE.Euler(r.range(0, 6), r.range(0, 6), r.range(0, 6))), new THREE.Vector3(1, 1, 1)), h.fwd.clone().multiplyScalar(r.range(-1, 1)).addScaledVector(h.right, -side * r.range(0.5, 2.5)), new THREE.Vector3(r.range(-3, 3), r.range(-3, 3), r.range(-3, 3)), () => null, { scale: big ? r.range(0.7, 1.1) : r.range(0.3, 0.55), breakInto: big ? 3 : 0, breakAfter: big ? r.range(0.5, 0.9) : Infinity, walls: gorge });
            if (walls !== 'none') B.puff(p, { count: 2, spread: 0.8, jitter: 0.5, vel: h.right.clone().multiplyScalar(-side * 2.2), size: [0.8, 2.4], life: 2, alpha: 0.45, tint: DUST_T, rise: 0.05 });
          });
        }
      };
      // (From 2.5 m beyond the lip: blocks off the walls never cross his fall line.)
      if (walls !== 'none') blocks(n(2), 2.5, 8, F.pre + 0.3, false);
      // Big falls: the walls beside the gap come down too, in waves, the gap still widening.
      if (F.waves >= 1) {
        this.later(F.pre + 1.0, () => kick(0.5));
        if (walls !== 'none') blocks(n(3), 2, 10, F.pre + 0.9, true);
        const far = this.collapseFrom(edge + F.span, edge + F.span + 8);
        far.forEach((t, i) => this.later(F.pre + 1.2 + i * 0.09, () => this.debris.spawn(t.piece, t.world, new THREE.Vector3(0, -0.5, 0), new THREE.Vector3(r.range(-1, 1), 0, r.range(-1, 1)), () => null, { breakInto: 3, breakAfter: r.range(0.3, 0.5) })));
      }
      if (F.waves >= 2) {
        this.later(F.pre + 2.0, () => {
          kick(0.6);
          this.sounds.impact(1, false);
          const p = h.pos.clone().addScaledVector(h.fwd, 7).setY(h.pos.y - 1);
          B.puff(p, { count: 6, spread: 7, jitter: 1.5, vel: new THREE.Vector3(0, 3, 0), size: [2.5, 7], life: 4, alpha: 0.4, tint: DUST_T, rise: 0.5, drag: 0.9 });
        });
        if (walls !== 'none') blocks(n(3), 4, 10, F.pre + 1.9, true);
      }
      // He goes with it (fall_chasm): after the teeter the slab under him gives and the clip tips him
      // over the lip and down (its root leaves the floor at ~1.1 s), to the water below — a splash,
      // never anything worse. The camera stays at the lip and tilts down after him. Where there is
      // no slab to give, or for the other variant, he kneels at the edge instead (fall_chasm_b).
      // The slab under him goes just as fall_chasm's root leaves the floor (1.1 s; runner round 17).
      const dropT = 1.1;
      const under = st.variant % 2 === 0 ? this.tileUnder(this.stopAt) : null;
      if (st.variant % 2 === 0 && !under) this.runner.play('fall_chasm_b', 0.12);
      // Camera round 2: where the causeway now ends (the near edge of the slab that gives under him,
      // else the seam he stopped at) and its heading, for the held shot over the broken edge.
      if (under) {
        const lf = frameAt(this.tileSpan(under)[0]);
        this.chasmLip = { pos: lf.pos.clone(), fwd: lf.fwd.clone() };
      }
      if (under) {
        this.later(dropT - 0.06, () => {
          this.track.hideTile(under);
          // No debris for the slab under him: whatever it did (drop, tip, break) it fell with him at the
          // same speed and he rode it or clipped it. It crumbles into the dust instead (burst, puff).
          for (let k = 0; k < 4; k++) {
            const q = this.runner.root.position.clone().addScaledVector(h.right, r.range(-1.6, 1.6)).addScaledVector(h.fwd, r.range(-1.2, 0.4));
            this.particles.burst(q, 6, { spread: 0.4, up: 0.2, speed: 0.6, size: 0.2, life: 1.2, color: DUST_DARK, alpha: 0.6, gravity: 9, drag: 0.2, grow: 0 });
          }
          const p = this.runner.root.position.clone();
          this.particles.burst(p, 10, { spread: 2.2, up: 1.2, speed: 2, size: 0.5, life: 1.4, color: DUST, alpha: 0.3 });
          B.puff(p, { count: 2 + Math.round(2 * F.dust), spread: 2.4, jitter: 0.8, vel: new THREE.Vector3(0, 1.4, 0), size: [0.9, 2.8 + 1.5 * e], life: 2.4, alpha: 0.36, tint: DUST_T, rise: 0.3 });
          kick(0.7);
          this.sounds.impact(0.6 + 0.3 * e, false);
        });
        this.gapAt = this.worldT + dropT + 0.1;
        this.later(dropT - 0.25, () => (this.slowFloorTarget = 0.9));
        // Grit and chips come off the broken lip and the slab edges and fall with him, a little
        // faster: streaks past him and down the walls that show how fast he is going.
        const hips = this.runner.body.getObjectByName('hips');
        for (let k = 0; k < 16; k++) {
          this.later(dropT + k * 0.045, () => {
            const hp = new THREE.Vector3();
            if (hips) hips.getWorldPosition(hp);
            else hp.copy(this.runner.root.position);
            for (let j = 0; j < 3; j++) {
              const lip = h.pos.clone().addScaledVector(h.right, r.range(-PATH_HALF, PATH_HALF)).addScaledVector(h.fwd, r.range(-0.2, 1.2)).setY(h.pos.y - 0.05);
              this.grit.emit({ pos: lip, vel: new THREE.Vector3(r.range(-0.3, 0.3), -r.range(0.5, 2), r.range(-0.3, 0.3)), size: r.range(0.008, 0.02), life: 2, alpha: 0.9, drag: 0.05 });
            }
            const near = hp.clone().add(new THREE.Vector3(r.range(-0.8, 0.8), r.range(0.3, 1.2), r.range(-0.8, 0.8)));
            this.grit.emit({ pos: near, vel: new THREE.Vector3(r.range(-0.4, 0.4), -r.range(3, 6), r.range(-0.4, 0.4)), size: r.range(0.012, 0.03), life: 1.5, alpha: 0.9, drag: 0.05 });
          });
        }
        // The root leaves the lip (fall_chasm, ~1.1 s): the body dropping away (audio event).
        this.later(1.1, () => this.sounds.event?.('fall_drop', 1));
        if (ledge) {
          // He lands on the stone below: dust thrown out along the floor of the pit, grit, a kick.
          this.later(LEDGE_LAND, () => {
            const p = this.runner.root.position.clone().addScaledVector(h.fwd, 0.6).setY(bedY + 0.05);
            for (let k = 0; k < 6; k++) {
              const a = (k / 6) * Math.PI * 2;
              B.puff(p, { count: 1, spread: 0.4, jitter: 0.4, vel: new THREE.Vector3(Math.cos(a) * 2.2, 0.4, Math.sin(a) * 2.2), size: [0.5, 1.8], life: 1.6, alpha: 0.34, tint: DUST_T, rise: 0.05, floor: bedY });
            }
            this.particles.burst(p, 14, { spread: 0.8, up: 1.6, speed: 2.4, size: 0.06, life: 0.9, color: DUST_DARK, alpha: 0.7, gravity: 9.8, drag: 0.3, grow: 0 });
            kick(0.9);
            this.sounds.event?.('ledge_land', 0.6 + 0.4 * e);
          });
        } else this.later(1.75, () => {
          const p = this.runner.root.position.clone().addScaledVector(h.fwd, 0.4).setY(WATER_Y);
          // His splash (fxSplash: crown, plume, foam that breaks up over ~5 s), and the rings running out
          // through the water's own normals (Water.splash).
          this.splashCrown(p, 1);
          // Camera round 3: where he went in, for the held shot (and the ripples it keeps).
          this.splashAt = p.clone();
          this.rippleAt = this.worldT + 3;
          this.water.splash(p.x, p.z, BODY_RIPPLE);
          // The column as he goes under, then bubbles breaking on the surface where he went.
          this.later(0.18, () => this.splashColumn(p, 1));
          for (let k = 1; k <= 9; k++) this.later(0.35 + k * 0.24, () => this.splashBubbles(p, 1.1 + k * 0.12, 1 - k * 0.07));
          this.sounds.impact(0.9, true);
        });
        // Gone under: the clip ends deep below the floor.
        if (!ledge) this.later(2.6, () => (this.runner.root.visible = false));
        this.holdReveal(dropT + 0.2);
      } else this.holdReveal(F.pre);
      // Slow motion lands as the floor gives.
      slow(-Math.max(0, F.pre - 0.1));
    } else if (startFall) {
      // Crash round 6, the fall at the push-off: cracks shoot across the floor at his toes, and the way
      // goes — the slabs in front of him drop, and the collapse races away from him down the causeway,
      // slab after slab into the water, dust boiling up out of the gap. He is thrown back onto his
      // seat (fall_start) at the new edge, the way gone before he ever set foot on it.
      const edge = startEdge!;
      const h = frameAt(edge);
      const span = 14 + 6 * e;
      this.crashSound = 'chasm';
      this.rig.subjectAhead = 0;
      this.rig.focus.copy(h.pos).addScaledVector(h.fwd, 4).setY(h.pos.y - 0.3);
      B.settleBelow = h.pos.y - 0.4;
      const gorge = { origin: h.pos.clone(), right: h.right.clone(), half: PATH_HALF + 0.15, top: h.pos.y - 0.05 };
      this.cine.cracks.spawn(h.pos.clone().setY(h.pos.y + 0.05).addScaledVector(h.fwd, 0.15), h.yaw, PATH_HALF * 2 + 0.2, 2.8, 0.18, 0.06);
      this.sounds.tremor(0.9);
      this.rig.addTrauma(0.22);
      for (let k = 0; k < 5; k++) {
        this.later(k * 0.045, () => {
          const p = h.pos.clone().addScaledVector(h.right, r.range(-PATH_HALF, PATH_HALF)).addScaledVector(h.fwd, r.range(0, 2)).setY(h.pos.y + 0.05);
          this.particles.burst(p, 5, { spread: 0.3, up: 1.8, speed: 0.6, size: 0.05, life: 0.6, color: DUST_DARK, alpha: 0.7, gravity: 9, drag: 0.4, grow: 0 });
        });
      }
      this.later(0.22, () => {
        const tiles = this.collapseFrom(edge, edge + span);
        tiles.forEach((t, i) => {
          const tp = new THREE.Vector3().setFromMatrixPosition(t.world).sub(h.pos);
          const along = Math.max(0, tp.dot(h.fwd));
          this.later(0.02 + along * 0.05 + r.range(0, 0.04), () => {
            this.debris.spawn(t.piece, t.world, new THREE.Vector3(r.range(-0.5, 0.5), -r.range(0.3, 1.4), r.range(-0.5, 0.5)), new THREE.Vector3(r.range(-1.2, 1.2), r.range(-0.3, 0.3), r.range(-1.2, 1.2)), () => null, {
              breakInto: 2,
              breakAfter: r.range(0.3, 0.6),
              walls: gorge,
              material: this.pierMaterial(t.piece),
            });
            const p = new THREE.Vector3().setFromMatrixPosition(t.world);
            if (i % 2 === 0) B.puff(p, { count: 1 + Math.round(F.dust), spread: 2.5, jitter: 1, vel: new THREE.Vector3(0, 1.5 + e, 0).addScaledVector(h.fwd, -0.4), size: [1.0, 2.8 + 1.5 * e], life: 1.8 + e, alpha: 0.2, tint: DUST_T, rise: 0.35, drag: 1.1 });
            this.particles.burst(p, 6, { spread: 1.5, up: 1.0, speed: 1.6, size: 0.4, life: 1.2, color: DUST, alpha: 0.22 });
            if (along < 1.5 && i < 3) kick(0.7);
          });
        });
        this.fx.flash = 0.12;
        this.sounds.impact(0.85, false);
      });
      // Grit pours off the new edge at his feet.
      for (let k = 0; k < 10; k++) {
        this.later(0.45 + k * 0.2, () => {
          const p = h.pos.clone().addScaledVector(h.right, r.range(-PATH_HALF, PATH_HALF)).setY(h.pos.y - 0.05);
          this.particles.burst(p, 4, { spread: 0.4, up: 0.1, speed: 0.4, size: 0.16, life: 1.4, color: DUST_DARK, alpha: 0.45, gravity: 6 });
        });
      }
      // The dust it throws up rolls back over the lip at him.
      this.later(0.7, () => B.puff(h.pos.clone().addScaledVector(h.fwd, 1.2).setY(h.pos.y + 0.3), { count: 3, spread: 2.5, jitter: 0.6, vel: h.fwd.clone().multiplyScalar(-1.2).setY(0.4), size: [0.8, 2.6], life: 2.4, alpha: 0.26, tint: DUST_T, rise: 0.1, floor: h.pos.y }));
      this.holdReveal(0.55);
      slow(-0.1);
    } else if (kind === 'gate') {
      // Brake hard; the slab slams down a few metres ahead and the runner skids short of it, then
      // recoils back (the clip). At the push-off it drops right in front of the crouch.
      const T = 0.5;
      // He brakes to the very edge of his own slab: the door lands just beyond the next one, whose
      // fall then opens the gap at his feet (the way falls). With no seam in braking reach the door
      // lands close and cracks the floor.
      const seam = st.atStart ? null : this.tileEdge(this.s + v * 0.15 + 0.6, this.s + v * 0.45 + 1.4);
      const stop = seam !== null ? seam - 0.6 : this.s + (v * T) / 2;
      const gateS = st.atStart ? this.s + 3.2 : seam !== null ? seam + 4.4 : stop + 3.4;
      this.setStop(stop);
      this.rig.subjectAhead = gateS - stop;
      const h = frameAt(gateS);
      this.rig.focus.copy(h.pos).setY(h.pos.y + 1.6);
      // Long enough in the air to read as a door coming down, not a flicker across the lens.
      const land = st.atStart ? 0.42 : 0.38;
      const h0 = 7.5;
      const v0 = (h0 - 4.905 * land * land) / land;
      const m = new THREE.Matrix4().compose(h.pos.clone().setY(h.pos.y + h0), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), h.yaw), new THREE.Vector3(1, 1, 1));
      const door = this.debris.spawn('gate_0', m, new THREE.Vector3(0, -v0, 0), new THREE.Vector3(), (x, z) => onPath(h)(x, z) ?? h.pos.y, { settle: true, heavy: true });
      if (door) this.dressDoor(door);
      // Dust streams off the door's foot as it drops (a trail that reads at a glance).
      for (let k = 0; k < 4; k++) {
        this.later(k * (land / 4), () => {
          const y = h.pos.y + h0 - 4.905 * ((k * land) / 4) ** 2 - v0 * ((k * land) / 4) + 0.2;
          B.puff(h.pos.clone().setY(Math.max(h.pos.y + 0.5, y)).addScaledVector(h.fwd, 0.6), { count: 2, spread: 4.5, jitter: 0.3, vel: new THREE.Vector3(0, 1.5, 0), size: [0.5, 1.8], life: 1.4, alpha: 0.32, tint: DUST_T, rise: 0.1 });
        });
      }
      this.holdReveal(land);
      this.gateLand = { at: h.pos.clone(), done: false };
      this.fx.flash = 0.06;
      // Pre-impact: dust and grit shaken from the lintel as it starts to move.
      this.particles.burst(h.pos.clone().setY(h.pos.y + 5.5), 10, { spread: 3.5, up: 0.2, speed: 0.6, size: 0.5, life: 1.8, color: DUST, alpha: 0.35, gravity: 2 });
      B.puff(h.pos.clone().setY(h.pos.y + 5.8), { count: 3, spread: 3, jitter: 0.3, vel: new THREE.Vector3(0, -1.2, 0), size: [0.6, 2.2], life: 2.2, alpha: 0.4, tint: DUST_T, rise: -0.2 });
      this.later(land, () => {
        // The slam: a sheet of dust rolls out along the floor both ways, grit rains from above.
        for (let k = -3; k <= 3; k++) {
          const p = h.pos.clone().addScaledVector(h.right, k * 0.7).addScaledVector(h.fwd, -0.4).setY(h.pos.y + 0.05);
          this.particles.burst(p, 5, { spread: 0.8, up: 0.8, speed: 4.5, size: 0.6, life: 1.6, color: DUST, alpha: 0.3, drag: 1.4 });
          for (const dir of [-1, 1]) {
            B.puff(p, { count: Math.round(0.5 + F.dust), spread: 0.6, jitter: 0.8, vel: h.fwd.clone().multiplyScalar(dir * (4 + 3 * e)).addScaledVector(h.right, k * 0.5), size: [0.5, 2.2 + 1.6 * e], life: 2.4 + 1.2 * e, alpha: 0.45, tint: DUST_T, rise: 0.12, drag: 1.5, floor: h.pos.y });
          }
        }
        for (let k = 0; k < n(5); k++) {
          const p = h.pos.clone().addScaledVector(h.right, r.range(-1.8, 1.8)).addScaledVector(h.fwd, -0.6).setY(h.pos.y + r.range(3.5, 5));
          const sc = r.range(0.12, 0.22);
          this.debris.spawn(`shard_${k}`, new THREE.Matrix4().compose(p, new THREE.Quaternion(), new THREE.Vector3(sc, sc, sc)), h.fwd.clone().multiplyScalar(-r.range(0.3, 1.2)), new THREE.Vector3(3, 2, 1), onPath(h));
        }
        // Chips spat out from under the slab's edge, skittering toward the runner's side.
        for (let k = 0; k < n(3); k++) {
          const p = h.pos.clone().addScaledVector(h.right, r.range(-1.6, 1.6)).addScaledVector(h.fwd, -0.5).setY(h.pos.y + 0.2);
          const sc = r.range(0.08, 0.16);
          this.debris.spawn(`shard_${k + 2}`, new THREE.Matrix4().compose(p, new THREE.Quaternion(), new THREE.Vector3(sc, sc, sc)), h.fwd.clone().multiplyScalar(-r.range(1.5, 3)).addScaledVector(h.right, r.range(-1, 1)).setY(2), new THREE.Vector3(), onPath(h));
        }
        // The floor at its foot splits toward the runner.
        this.cine.cracks.spawn(h.pos.clone().setY(h.pos.y + 0.05).addScaledVector(h.fwd, -0.55), h.yaw + Math.PI, PATH_HALF * 2 + 0.2, 1.6 + 1.6 * e, 0.3, seam !== null ? 0.5 : 30);
        // The way falls: the door's weight snaps the slabs in front of it, and they sag and drop
        // into the water, leaving a gap between the runner and the door.
        if (seam !== null) {
          const broken = this.collapseFrom(seam, seam + 0.2);
          broken.forEach((t, i) =>
            this.later(0.12 + i * 0.08, () => {
              this.debris.spawn(t.piece, t.world, new THREE.Vector3(0, -0.4, 0), h.right.clone().multiplyScalar(r.range(-0.6, 0.6)).addScaledVector(h.fwd, 0).setY(0).add(new THREE.Vector3(r.range(-0.5, 0.5), 0, r.range(-0.5, 0.5))), () => null, { breakInto: 4, breakAfter: r.range(0.35, 0.6) });
              const p = new THREE.Vector3().setFromMatrixPosition(t.world);
              B.puff(p, { count: 1 + Math.round(F.dust), spread: 3, jitter: 1, vel: new THREE.Vector3(0, 1.5, 0).addScaledVector(h.fwd, 0.6), size: [0.8, 2.4 + 1.5 * e], life: 2, alpha: 0.28, tint: DUST_T, rise: 0.3 });
              this.particles.burst(p, 10, { spread: 3, up: 1.2, speed: 2.4, size: 0.5, life: 1.4, color: DUST, alpha: 0.3 });
            }),
          );
          this.later(0.2, () => kick(0.5));
          // The lip at his feet crumbles away and the gap widens; his own slab cracks.
          const lip = frameAt(seam);
          this.cine.cracks.spawn(lip.pos.clone().setY(lip.pos.y + 0.05).addScaledVector(lip.fwd, -0.05), lip.yaw + Math.PI, PATH_HALF * 2 + 0.2, 1.0 + 0.6 * e, 0.4, 30);
          for (let k = 0; k < n(6); k++) {
            this.later(0.35 + k * 0.09, () => {
              const p = lip.pos.clone().addScaledVector(lip.right, r.range(-PATH_HALF, PATH_HALF)).addScaledVector(lip.fwd, -0.1).setY(lip.pos.y - 0.05);
              const sc = r.range(0.18, 0.4);
              this.debris.spawn(`shard_${k % 6}`, new THREE.Matrix4().compose(p, new THREE.Quaternion().setFromEuler(new THREE.Euler(r.range(0, 6), r.range(0, 6), 0)), new THREE.Vector3(sc, sc, sc)), lip.fwd.clone().multiplyScalar(r.range(0.2, 0.8)), new THREE.Vector3(r.range(-4, 4), 0, r.range(-4, 4)), () => null, { mat: 'floor' });
              this.particles.burst(p, 4, { spread: 0.4, up: 0.3, speed: 0.5, size: 0.15, life: 1.2, color: DUST_DARK, alpha: 0.5, gravity: 6 });
            });
          }
          // A big fall: the edge drops out from under him and he goes down on his knees at the lip.
          if (e >= 0.55) this.later(0.3, () => this.runner.play('fall_chasm_b', 0.3, 0.45));
        }
        kick();
        this.fx.flash = 0.12 + 0.08 * e;
        this.sounds.slam?.(0.7 + 0.3 * e);
      });
      // Big falls: the frame around the gate gives too, blocks crumbling off its top and sides.
      if (F.waves >= 1) {
        for (let k = 0; k < n(3); k++) {
          const side = k % 2 ? 1 : -1;
          this.later(land + 0.45 + k * 0.22, () => {
            const p = h.pos.clone().addScaledVector(h.right, side * r.range(1.4, 2.6)).addScaledVector(h.fwd, r.range(-0.2, 0.6)).setY(h.pos.y + r.range(4.5, 6));
            this.debris.spawn(r.pick(['rubble_2', 'rubble_3', 'rock_mid_2']), new THREE.Matrix4().compose(p, new THREE.Quaternion().setFromEuler(new THREE.Euler(r.range(0, 6), r.range(0, 6), r.range(0, 6))), new THREE.Vector3(0.6, 0.6, 0.6)), new THREE.Vector3(0, -2, 0).addScaledVector(h.right, -side * 0.6), new THREE.Vector3(r.range(-2, 2), r.range(-2, 2), r.range(-2, 2)), onPath(h), { breakInto: 3 });
            B.puff(p, { count: 2, spread: 1, jitter: 0.4, vel: new THREE.Vector3(0, -0.6, 0), size: [0.8, 2.4], life: 2.2, alpha: 0.4, tint: DUST_T, rise: -0.1 });
          });
        }
      }
      if (F.waves >= 2) {
        this.later(land + 1.4, () => {
          kick(0.5);
          this.sounds.tremor(1);
          for (const side of [-1, 1]) {
            const p = h.pos.clone().addScaledVector(h.right, side * 2.8).addScaledVector(h.fwd, -2).setY(h.pos.y + 3);
            B.puff(p, { count: 4, spread: 3, jitter: 0.8, vel: h.right.clone().multiplyScalar(-side * 2), size: [1.2, 4], life: 3.2, alpha: 0.4, tint: DUST_T, rise: -0.05, floor: h.pos.y });
          }
        });
      }
      slow(-0.1);
    } else if (kind === 'pillar' || kind === 'trip') {
      // Round 20. A pier at the edge of the way cracks at its foot and topples across the path.
      // pillar: he can't stop in time and runs into it chest-first (fall_pillar), or skids into it
      //   palms-first and turns to look back (fall_pillar_b); its head comes to rest on the far
      //   wall's footing, so it lies across the way leaning, its face chest-high.
      // trip: a slim column comes down flat across the way; his trailing foot hooks it (fall_trip),
      //   he dives, hits the stone and rolls past it.
      // The column is a real body (debris): it pivots on its foot, falls under gravity, bounces and
      // settles. He keeps running while it comes down, and the clip starts so its contact lands on
      // the column where it lies (character agent's contact geometry, measured from the root as
      // the clip starts: the slam's near face at +1.85 m, impact 0.27 s; the palms' face +1.77 m,
      // 0.33 s; the trip's column, re-keyed: Ø 0.42 m, centre +1.3 m, R toe hooks the near face at 0.17 s,
      // the L foot crosses its top ~5 cm clear).
      const trip = kind === 'trip';
      const clip = st.clip as RunnerAnim;
      const palms = clip === 'fall_pillar_b';
      const contactT = trip ? 0.17 : palms ? 0.33 : 0.27;
      // (Round 20: with root motion and the eased cross-fade, measured by framing-check: his chest
      // stopped 1.1 m short of the pier's face at these distances. Put the face where his palms
      // meet it.)
      const PIER_PULL = 1.0;
      // (Crash round 6, measured in game at 3x and 6x: the palms' clip carries his hips to 1.1-1.4 m at
      // the contact, the hands ~0.47 m beyond them; with the chest's pull the face lay at 0.77 m and he
      // ran on into the pier, hands and shins inside it. Its face goes where his palms are.)
      // Crash round 6: where his front meets the pier as the clips play in game (measured at 3x and 6x:
      // the hips 1.1-1.4 m on at the contact; the chest ~0.25 m beyond them, the palms ~0.47 m). The
      // pier now comes down on its own staged path (see pierTopple), so its face lies exactly there.
      const contactY = trip ? 1.3 : palms ? 1.68 : 1.63;
      void PIER_PULL;
      // (Drawn before the pier's placement: its slant sets how far its face stands off its axis.)
      const slant = trip ? 0 : r.range(0.18, 0.42) * (r.chance(0.5) ? 1 : -1);
      const side = r.chance(0.5) ? 1 : -1;
      // (The trip: the toppling pier piece, uniformly scaled to about 0.42 m across: a stout carved
      // drum, not a pole, and low enough for fall_trip's hooked toe and the leg that steps over.)
      const piece = trip ? 'pillar_topple_0' : 'pillar_0';
      const geo = this.kit.geo.get(piece);
      if (geo && !geo.boundingBox) geo.computeBoundingBox();
      const bb = geo?.boundingBox;
      const tall = bb ? bb.max.y - bb.min.y : 3.5;
      const across = bb ? Math.max(bb.max.x - bb.min.x, bb.max.z - bb.min.z) : 0.95;
      // Long enough to span the way and rest on the far side.
      // Round 20 (coordinator): the pier lies flat on the floor across the way, both ends down where
      // they can be seen (it rested on an invisible far footing at chest height: a floating beam).
      const reach = trip ? 2 * PATH_HALF + 1.4 : 2 * PATH_HALF - 0.5;
      const sc = trip ? 0.3234 : Math.min(1.7, Math.max(0.7, reach / Math.max(1, tall)));
      // (The palms' pier stands a little taller lying down, ~1.5 m: his palms meet its face at 1.4 m, and
      // a pier 1.06 m tall left them over its top, in the air.)
      const girth = palms ? 1.35 : 1;
      const thick = (across * sc * girth) / 2;
      // It lands across the way about this long after it starts to go (measured on the step).
      const tFall = trip ? 0.62 : palms ? 1.1 : 1.0; // (the pier now lies flat between the edges: down at ~0.97 s, measured by framing-check)
      // He keeps his speed until the clip starts, then the root halts there (the clip carries the
      // body on). The clip starts so its contact comes just after the column is down.
      // (Down and settling about 0.12 s before the contact; measured on the step.)
      const tPlay = Math.max(0.05, tFall + 0.12 - contactT);
      // The root runs out over ~0.24 s (eased) as the clip starts (a dead stop in one frame read as a pop),
      // HALT m further on; the contact geometry is measured from there.
      // (The root runs out over the clip's 0.25 s cross-fade while the clip's own travel, carried by
      // the root, fades in: their sum keeps his speed, with no stall at the handover.)
      const HALT = v * 0.125;
      const sPlay = this.s + v * tPlay + HALT;
      const colS = sPlay + contactY + (trip ? 0 : thick / Math.cos(slant));
      // A point on the way, `ahead` m beyond where the clip starts, `up` m above the floor.
      const sPlayPoint = (ahead: number, up: number) => {
        const f = frameAt(sPlay + ahead);
        return f.pos.clone().setY(f.pos.y + up);
      };
      const at = frameAt(colS);
      this.setStop(this.s + v * tPlay + 60);
      this.later(tPlay, () => {
        this.setStop(this.s + HALT);
        this.runner.play(clip, 0.25);
        // (Camera round 8, critic, desktop pillar: seen from the side its head fell to, the pier's
        // broken end lay right by the lens, a dark block filling the frame's edge beside the card, and
        // reached past the frame. On a wide screen the close-in comes in on the side of its foot: the
        // pier runs away from the lens to its broken end beyond him, both in the free side.)
        if (!trip && this.rig.camera.aspect > 1.15) this.rig.setMode('crash', { side, shot, variant: st.variant, epic: e });
        else crashCam();
        // (Straight from the chase into the close-in: the crash shot's own framing first stood
        // back for ~0.3 s, a retreat before the move in.)
        this.rig.closeNow();
      });
      this.rig.subjectAhead = 0;
      this.rig.focus.copy(at.pos).setY(at.pos.y + (trip ? 0.4 : 1));
      // (The trip's short drum stands on the floor near the edge, so it comes down across his line.)
      // Round 20 (coordinator): the pier falls at a slant across the way (10-25° off square), not as
      // a neat low wall: its line through the way's centre still crosses where he meets it.
      const acrossDir = at.right.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), slant);
      const foot = at.pos.clone().addScaledVector(acrossDir, side * (trip ? 1.4 : PATH_HALF - 0.3) / Math.cos(slant) * (trip ? 1 : 0.92));
      // Floor under it: the way (the trip's drum also has the footing at its foot).
      const ground = (x: number, z: number) => {
        const lat = ((x - at.pos.x) * at.right.x + (z - at.pos.z) * at.right.z) * side;
        if (trip) return lat > PATH_HALF + 1.4 || lat < -(PATH_HALF + 0.1) ? null : at.pos.y;
        return Math.abs(lat) > PATH_HALF + 0.15 ? null : at.pos.y;
      };
      // Standing, leaning a few degrees in, already turning about the line along the way.
      const axis = new THREE.Vector3(0, 1, 0).cross(acrossDir).multiplyScalar(-side);
      const lean = new THREE.Quaternion().setFromAxisAngle(axis, 0.12);
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), at.yaw + slant + r.range(-0.04, 0.04)).premultiply(lean);
      const m = new THREE.Matrix4().compose(foot.clone().setY(at.pos.y + 0.02), q, new THREE.Vector3(sc * girth, sc, sc * girth));
      this.sounds.event?.('pillar_crack', trip ? 0.6 : 1);
      this.cine.cracks.spawn(foot.clone().setY(at.pos.y + 0.05), at.yaw + Math.PI / 2, 1.2, 1.2, 0.25, 0.05);
      this.particles.burst(foot.clone().setY(at.pos.y + 0.3), 10, { spread: 0.6, up: 1.2, speed: 1.6, size: 0.06, life: 0.9, color: DUST_DARK, alpha: 0.7, gravity: 9, drag: 0.4, grow: 0 });
      // Already turning about its foot (not about its middle: that drove the foot into the floor
      // and the contact ate the swing): the centre moves as ω × (centre − foot).
      const w0 = axis.clone().multiplyScalar(trip ? 2.3 : 1.9);
      const comOff = new THREE.Vector3(0, ((bb ? bb.max.y + bb.min.y : tall) / 2) * sc, 0).applyQuaternion(q);
      // (A little bounce as it lands, then it settles.)
      // (The pier is held between the way's edges, as by its parapets: it bounced off the far edge
      // into the water.)
      const edges = trip ? undefined : { origin: at.pos.clone(), right: at.right.clone(), half: PATH_HALF + 0.1, top: at.pos.y + 4 };
      const col = this.debris.spawn(piece, m, w0.clone().cross(comOff), w0, ground, { tag: 'column', restitution: trip ? 0.12 : 0.2, walls: edges, material: this.pierMaterial(piece) });
      // Crash round 6 (critic: "his shins disappear into the tilted slab"; seen frame by frame: he ran
      // on into the pier and through it, hands and shins inside): the simulated pier bounced and slid up
      // to a metre off where it was aimed, so the contact missed it. The pier now topples on a staged
      // path: about the bottom edge it falls toward, accelerating as a toppling column does, down flat
      // across the way at tFall with a small rebound — its face lies where his hands or chest meet it.
      if (col && !trip) {
        const fallDir = acrossDir.clone().multiplyScalar(-side);
        const base = foot.clone().setY(at.pos.y);
        this.pierTopple = {
          mesh: col,
          pivot: base.clone().addScaledVector(fallDir, thick),
          base,
          axis: axis.clone(),
          q0: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), at.yaw + slant),
          t: 0,
          T: tFall,
        };
      }
      this.later(0.05, () => this.sounds.event?.('pillar_topple', trip ? 0.6 : 1));
      // Grit streams off its head as it comes over.
      for (let k = 1; k <= 3; k++) {
        this.later(k * tFall * 0.25, () => {
          if (!col) return;
          col.updateMatrixWorld();
          const top = new THREE.Vector3(0, (bb?.max.y ?? 3) * 0.95, 0).applyMatrix4(col.matrixWorld);
          this.particles.burst(top, 4, { spread: 0.4, up: 0.2, speed: 0.6, size: 0.05, life: 0.9, color: DUST_DARK, alpha: 0.65, gravity: 9, grow: 0 });
        });
      }
      this.later(tFall, () => {
        // A drum cracks off its head as it lands, and grit and chips scatter round it.
        if (!trip && col) {
          col.updateMatrixWorld();
          const head = new THREE.Vector3(0, (bb?.max.y ?? 3) * 0.9, 0).applyMatrix4(col.matrixWorld).setY(at.pos.y + 0.4);
          for (let k = 0; k < 2; k++)
            this.debris.spawn(`shard_${k}`, new THREE.Matrix4().compose(head.clone().add(new THREE.Vector3(r.range(-0.3, 0.3), 0.1 * k, r.range(-0.3, 0.3))), new THREE.Quaternion().setFromEuler(new THREE.Euler(r.range(0, 6), r.range(0, 6), 0)), new THREE.Vector3(0.55, 0.55, 0.55)), acrossDir.clone().multiplyScalar(-side * r.range(0.8, 1.6)).add(at.fwd.clone().multiplyScalar(r.range(-0.6, 0.6))).setY(r.range(0.6, 1.4)), new THREE.Vector3(r.range(-4, 4), r.range(-2, 2), r.range(-4, 4)), ground, { walls: edges });
          for (let k = 0; k < 5; k++) {
            const t = r.range(0.15, 0.95);
            const p = foot.clone().lerp(head, t).addScaledVector(at.fwd, r.range(-0.7, 0.7)).setY(at.pos.y + 0.3);
            this.debris.spawn(`shard_${2 + (k % 4)}`, new THREE.Matrix4().compose(p, new THREE.Quaternion().setFromEuler(new THREE.Euler(r.range(0, 6), r.range(0, 6), 0)), new THREE.Vector3(0.18, 0.18, 0.18).multiplyScalar(r.range(0.7, 1.3))), at.fwd.clone().multiplyScalar(r.range(-1.5, 1.5)).setY(r.range(1, 2.2)), new THREE.Vector3(r.range(-6, 6), r.range(-3, 3), r.range(-6, 6)), ground, { walls: edges });
          }
        }
        kick(trip ? 0.6 : 0.9);
        this.sounds.event?.('pillar_hit', trip ? 0.7 : 1);
        for (let k = -2; k <= 2; k++) {
          const p = at.pos.clone().addScaledVector(at.right, k * 0.9).setY(at.pos.y + 0.1);
          // (Low, wide and soft, in two small puffs that spread along the floor: one tall card standing
          // by the pier's foot read as a pale ghostly figure.)
          for (const d of [-0.4, 0.4]) B.puff(p.clone().addScaledVector(at.fwd, d), { count: 1, spread: 0.9, jitter: 0.8, vel: at.fwd.clone().multiplyScalar((k % 2 ? 1.6 : -1.6) + d * 2).setY(0.15), size: [0.4, 1.1 + 0.4 * e], life: 1.4, alpha: 0.2, tint: DUST_T, rise: 0.02, floor: at.pos.y });
        }
      });
      // The contact, on the clip's own beat; for the trip, the hands and then the chest meet the
      // stone (0.53 s, 0.7 s) about 3.1 m beyond where the clip started.
      const tHit = tPlay + contactT;
      this.later(tHit, () => {
        const p = sPlayPoint(trip ? 0.95 : contactY - 0.1, trip ? 0.35 : 1.25);
        this.particles.burst(p, 8, { spread: 0.5, up: 1, speed: 2, size: 0.06, life: 0.8, color: DUST_DARK, alpha: 0.6, gravity: 9, grow: 0 });
        // (Grit off the stone where his hands meet it, kept small and low: a large pale puff at
        // hand height read as white cards at his wrists.)
        B.puff(p.clone().setY(p.y - 0.6), { count: 1, spread: 0.5, jitter: 0.4, size: [0.3, 0.8], life: 1.1, alpha: 0.18, tint: DUST_T, rise: 0.05 });
        kick(trip ? 0.35 : palms ? 0.4 : 0.8);
        // (Camera round 7: the pillar's a third nearer — seen from his head end, the figure lying
        // away down the way measured a sixth of a desktop frame; the trip's drum needs the room, and a
        // phone's close-in is near enough already — nearer, his flung hand left its frame.)
        // (Camera round 7: nearer again on a desktop — at 1.45 he measured 20 % of the frame against the
        // check's 19.5 % floor; with the pier's top beside him now part of the subject, see the framing.)
        this.rig.closeIn = trip || this.rig.camera.aspect < 1 ? 1 : 1.75;
        // (Camera round 8, critic, desktop pillar: from 1.2 m up the pier lying across the way stood
        // up in the frame as a dark wall beside the card. Half a metre higher on a wide screen it lies
        // on the floor in the frame: its top lit, its broken head end read as an end.)
        if (!trip && this.rig.camera.aspect > 1.15) this.rig.closeUp = 0.5;
        if (!trip) this.sounds.event?.('body_slam', palms ? 0.5 : 0.9);
      });
      if (trip) {
        this.later(tPlay + 0.71, () => {
          const p = sPlayPoint(3.2, 0.05);
          for (let k = 0; k < 4; k++) B.puff(p, { count: 1, spread: 0.5, jitter: 0.5, vel: at.fwd.clone().multiplyScalar(1.2).addScaledVector(at.right, (k - 1.5) * 0.8).setY(0.3), size: [0.4, 1.5], life: 1.4, alpha: 0.34, tint: DUST_T, rise: 0.05, floor: at.pos.y });
          this.particles.burst(p, 10, { spread: 0.6, up: 1, speed: 1.8, size: 0.05, life: 0.8, color: DUST_DARK, alpha: 0.65, gravity: 9, grow: 0 });
          kick(0.6);
          this.sounds.event?.('trip_fall', 0.9);
        });
        // Crash round 6 (critic: "he falls flat on intact paving"): the drum he hooked is knocked
        // rolling after him and comes to rest across the backs of his calves as he lies there: he is
        // pinned (fall_trip: the legs jolt under it at TRIP_PIN_T, the push up fails). Taken over from
        // the simulation as his foot hooks it and rolled kinematically along the way (about its own
        // axis, rolling without slipping), slow at first so it stays behind his legs while they are in
        // the air, then onto his ankles and up onto the calves, losing its speed as it climbs.
        if (col && bb) {
          this.later(tHit, () => {
            col.updateMatrixWorld(true);
            const f0 = frameAt(sPlay);
            const c0 = new THREE.Vector3();
            bb.getCenter(c0).applyMatrix4(col.matrixWorld);
            const along0 = c0.clone().sub(f0.pos).dot(f0.fwd);
            this.drumRoll = {
              mesh: col,
              t: 0,
              T: TRIP_PIN_T - contactT,
              c0,
              p0: col.position.clone(),
              q0: col.quaternion.clone(),
              fwd: f0.fwd.clone(),
              axis: f0.right.clone().negate(),
              along0,
              dist: Math.max(0.3, TRIP_PIN_AT - along0),
              r: thick,
              floorY: f0.pos.y,
              lift: TRIP_PIN_LIFT,
              done: false,
            };
          });
          this.later(tPlay + TRIP_PIN_T, () => {
            const p = sPlayPoint(TRIP_PIN_AT, 0.15);
            this.particles.burst(p, 8, { spread: 0.5, up: 0.6, speed: 1.2, size: 0.05, life: 0.8, color: DUST_DARK, alpha: 0.6, gravity: 9, grow: 0 });
            B.puff(p.clone().setY(p.y - 0.1), { count: 2, spread: 0.6, jitter: 0.4, vel: at.fwd.clone().multiplyScalar(0.4).setY(0.1), size: [0.3, 1.0], life: 1.3, alpha: 0.24, tint: DUST_T, rise: 0.03, floor: at.pos.y });
            kick(0.35);
            this.sounds.event?.('debris_hit', 0.7);
          });
        }
      }
      // (The trip: the card waits for the drum to pin him.)
      this.holdReveal(trip ? tPlay + TRIP_PIN_T : tHit + 0.2);
      slow(Math.max(0, tHit - 0.12), 0.8, 0.15);
    } else {
      // Rockfall. Pre-impact: grit and pebbles trickle from the wall tops; then the first block
      // drops square in the way as the runner flinches, and the rest follow.
      const T = 0.4;
      const stop = this.s + (v * T) / 2;
      this.setStop(stop);
      const h = frameAt(stop + 2.9);
      // Round 20, fall_side_hit (character agent): a stone off the wall on his right takes his
      // right shoulder 0.23 s into the clip (shoulder ~0.35 m right, 1.38 m ahead, 1.38 m up, from
      // where the clip starts); he spins and goes down on his left side. The root halts as the clip
      // starts (the clip carries him); the stone glances off him and tumbles on.
      if (st.clip === 'fall_side_hit') {
        this.rig.wide = 1;
        // (The root runs out over the clip's 0.2 s cross-fade while the clip's own travel, carried
      // by the root, fades in: their sum keeps his speed.)
      const halt = v * 0.1;
        this.setStop(this.s + halt);
        const h0 = frameAt(this.s + halt);
        const tt = 0.23;
        const target = h0.pos.clone().addScaledVector(h0.fwd, 1.38).addScaledVector(h0.right, 0.35).setY(h0.pos.y + 1.38);
        const from = target.clone().addScaledVector(h0.right, 3).addScaledVector(h0.fwd, 0.4).setY(target.y + 1.4);
        const vel = target.clone().sub(from).divideScalar(tt).add(new THREE.Vector3(0, 4.905 * tt, 0));
        const rock = this.debris.spawn('rock_mid_1', new THREE.Matrix4().compose(from, new THREE.Quaternion().setFromEuler(new THREE.Euler(r.range(0, 6), r.range(0, 6), 0)), new THREE.Vector3(0.42, 0.42, 0.42)), vel, new THREE.Vector3(r.range(-6, 6), r.range(-3, 3), r.range(-6, 6)), onPath(h0), { restitution: 0.3 });
        this.particles.burst(from, 6, { spread: 0.5, up: 0.2, speed: 0.8, size: 0.06, life: 0.9, color: DUST_DARK, alpha: 0.6, gravity: 9, grow: 0 });
        this.later(tt, () => {
          if (rock) this.debris.kick(rock, h0.right.clone().multiplyScalar(-2.2).addScaledVector(h0.fwd, 1.2).setY(1.5), new THREE.Vector3(r.range(-8, 8), r.range(-4, 4), r.range(-8, 8)));
          this.particles.burst(target, 10, { spread: 0.3, up: 1, speed: 2.2, size: 0.05, life: 0.8, color: DUST_DARK, alpha: 0.7, gravity: 9, grow: 0 });
          B.puff(target, { count: 2, spread: 0.4, jitter: 0.5, size: [0.4, 1.3], life: 1.2, alpha: 0.32, tint: DUST_T, rise: 0.1 });
          kick(0.8);
          this.sounds.event?.('rock_knock', 0.9);
        });
        // Down on his left side (0.6 s).
        // (The lens closes in once he has come to rest: closing in during the throw lost him off the
        // frame's edge.)
        this.later(1.3, () => (this.rig.closeIn = 1));
        this.later(0.6, () => {
          const f = frameAt(this.s + 1.75);
          const p = f.pos.clone().addScaledVector(f.right, -0.9).setY(f.pos.y + 0.05);
          B.puff(p, { count: 2, spread: 0.8, jitter: 0.6, vel: new THREE.Vector3(0, 0.4, 0), size: [0.5, 1.6], life: 1.4, alpha: 0.3, tint: DUST_T, rise: 0.05, floor: f.pos.y });
          kick(0.4);
        });
      }
      // Crash round 6 (critic: "the rock misses him and he ends crouching beside it, unhurt"): in
      // fall_rock a stone comes down off the wall top onto his back as he crouches under the cover of
      // his arms (ROCK_HIT_T, measured on the clip: the top of his back ROCK_HIT_Y on and ROCK_HIT_Z up
      // from where he stops) and drives him flat onto the stone; it glances off and rolls away beside
      // him, and the lens comes in on him lying there under the dust.
      if (st.clip === 'fall_rock') {
        const h0 = frameAt(stop);
        const side = wallsOf(stop) === 'cliff' ? -openSide : r.chance(0.5) ? 1 : -1;
        const target = h0.pos.clone().addScaledVector(h0.fwd, ROCK_HIT_Y).setY(h0.pos.y + ROCK_HIT_Z);
        const tt = 0.48;
        const from = target.clone().addScaledVector(h0.right, side * 1.0).addScaledVector(h0.fwd, 0.5).setY(target.y + 2.4);
        const vel = target.clone().sub(from).divideScalar(tt).add(new THREE.Vector3(0, 4.905 * tt, 0));
        this.later(ROCK_HIT_T - tt, () => {
          const rock = this.debris.spawn('rock_mid_1', new THREE.Matrix4().compose(from, new THREE.Quaternion().setFromEuler(new THREE.Euler(r.range(0, 6), r.range(0, 6), 0)), new THREE.Vector3(0.32, 0.32, 0.32)), vel, new THREE.Vector3(r.range(-5, 5), r.range(-3, 3), r.range(-5, 5)), onPath(h0), { restitution: 0.25 });
          this.particles.burst(from, 6, { spread: 0.5, up: 0.2, speed: 0.8, size: 0.06, life: 0.9, color: DUST_DARK, alpha: 0.6, gravity: 9, grow: 0 });
          B.puff(from, { count: 1, spread: 0.4, jitter: 0.3, vel: new THREE.Vector3(0, -1.5, 0), size: [0.4, 1.2], life: 1.0, alpha: 0.3, tint: DUST_T, rise: 0 });
          this.later(tt, () => {
            // It glances off his back and drops beside him, rolling on.
            if (rock) this.debris.kick(rock, h0.right.clone().multiplyScalar(side * 1.6).addScaledVector(h0.fwd, 0.9).setY(1.0), new THREE.Vector3(r.range(-8, 8), r.range(-4, 4), r.range(-8, 8)));
            this.particles.burst(target, 12, { spread: 0.35, up: 1.2, speed: 2.4, size: 0.05, life: 0.8, color: DUST_DARK, alpha: 0.7, gravity: 9, grow: 0 });
            B.puff(target, { count: 2, spread: 0.4, jitter: 0.5, size: [0.4, 1.3], life: 1.3, alpha: 0.34, tint: DUST_T, rise: 0.1 });
            kick(0.9);
            this.sounds.event?.('rock_knock', 1);
          });
        });
        // Chest on the stone (0.77 s): dust thrown out along the floor round him.
        this.later(0.8, () => {
          const p = h0.pos.clone().addScaledVector(h0.fwd, 0.8).setY(h0.pos.y + 0.05);
          for (const d of [-1, 1]) B.puff(p, { count: 1, spread: 0.6, jitter: 0.5, vel: h0.right.clone().multiplyScalar(d * 1.4).setY(0.2), size: [0.4, 1.4], life: 1.4, alpha: 0.3, tint: DUST_T, rise: 0.03, floor: h0.pos.y });
          kick(0.4);
        });
        // A few smaller stones come down round him as he lies there (kept out of his body: keepOut).
        for (let k = 0; k < 3; k++) {
          const sd = k % 2 ? side : -side;
          this.later(1.15 + k * 0.28, () => {
            const p = h0.pos.clone().addScaledVector(h0.fwd, r.range(0.2, 1.6)).addScaledVector(h0.right, sd * r.range(0.65, 0.95)).setY(h0.pos.y + r.range(3.5, 4.5));
            this.debris.spawn(r.pick(['rock_mid_0', 'rock_mid_2', 'shard_3']), new THREE.Matrix4().compose(p, new THREE.Quaternion().setFromEuler(new THREE.Euler(r.range(0, 6), r.range(0, 6), 0)), new THREE.Vector3(1, 1, 1).multiplyScalar(r.range(0.22, 0.32))), new THREE.Vector3(0, -2, 0).addScaledVector(h0.right, sd * 0.3), new THREE.Vector3(r.range(-4, 4), r.range(-2, 2), r.range(-4, 4)), onPath(h0), { restitution: 0.2 });
          });
        }
        this.later(1.25, () => (this.rig.closeIn = 1));
      }
      // Crash round 6: in fall_rock_b, thrown back onto his seat by the first block, a second comes down
      // square across his shins (ROCK_PIN_T) and pins him there (kinematic: the simulation knows the
      // floor, not his legs): it drops from the wall top, lands on them with a jolt of dust and settles.
      if (st.clip === 'fall_rock_b') {
        const geo = this.kit.geo.get('rubble_2') ?? this.kit.geo.get('rock_mid_0');
        const mat = this.kit.mat.get(this.kit.matOf.get('rubble_2') ?? this.kit.matOf.get('rock_mid_0') ?? '');
        if (geo && mat) {
          if (!geo.boundingBox) geo.computeBoundingBox();
          const gb = geo.boundingBox!;
          const h0 = frameAt(stop + ROCK_PIN_Y);
          const ext = Math.max(gb.max.x - gb.min.x, gb.max.z - gb.min.z, 0.1);
          const sc = 0.62 / ext;
          const m = new THREE.Mesh(geo, mat);
          m.castShadow = true;
          m.receiveShadow = true;
          m.scale.setScalar(sc);
          m.rotation.set(0, h0.yaw + Math.PI / 2 + r.range(-0.2, 0.2), r.range(-0.08, 0.08));
          const rest = h0.pos.clone().setY(h0.pos.y + ROCK_PIN_TOP - gb.min.y * sc);
          const fall = 3.6;
          const T = Math.sqrt((2 * fall) / 9.8);
          m.visible = false;
          this.scene.add(m);
          this.pinBlock = { mesh: m, rest, fall, t: -(ROCK_PIN_T - T), T };
          this.later(ROCK_PIN_T, () => {
            const p = rest.clone().setY(h0.pos.y + 0.15);
            this.particles.burst(p, 14, { spread: 0.5, up: 1.2, speed: 2.2, size: 0.05, life: 0.8, color: DUST_DARK, alpha: 0.7, gravity: 9, grow: 0 });
            for (const d of [-1, 1]) B.puff(p, { count: 1, spread: 0.5, jitter: 0.4, vel: h0.right.clone().multiplyScalar(d * 1.5).setY(0.2), size: [0.4, 1.4], life: 1.4, alpha: 0.32, tint: DUST_T, rise: 0.04, floor: h0.pos.y });
            kick(0.9);
            this.sounds.event?.('rock_knock', 1);
          });
          this.later(1.3, () => (this.rig.closeIn = 1));
        }
      }
      this.rig.focus.copy(h.pos).setY(h.pos.y + 0.8);
      const pieces = ['rock_mid_0', 'rock_mid_1', 'rock_mid_2', 'rubble_3', 'rubble_2', 'drum_0'];
      const drop = (delay: number, along: number, lat: number, piece: string, sc: number, hStart: number, land: number, breakInto = 0) => {
        const at = frameAt(stop + along);
        const p = at.pos.clone().addScaledVector(at.right, lat).setY(at.pos.y + hStart);
        const v0 = Math.max(2, (hStart - 4.905 * land * land) / land);
        const m = new THREE.Matrix4().compose(p, new THREE.Quaternion().setFromEuler(new THREE.Euler(r.range(0, 6), r.range(0, 6), r.range(0, 6))), new THREE.Vector3(sc, sc, sc));
        this.later(delay, () => {
          this.debris.spawn(piece, m, new THREE.Vector3(-at.right.x * lat * 0.25, -v0, -at.right.z * lat * 0.25).addScaledVector(at.fwd, r.range(-0.5, 0.5)), new THREE.Vector3(r.range(-2.5, 2.5), r.range(-2, 2), r.range(-2.5, 2.5)), onPath(at), { breakInto });
          this.particles.burst(p, 4, { spread: 1, up: 0.2, speed: 0.6, size: 0.45, life: 1.5, color: DUST, alpha: 0.3, gravity: 3 });
          B.puff(p, { count: 1, spread: 0.6, jitter: 0.3, vel: new THREE.Vector3(0, -2, 0), size: [0.5, 1.6], life: 1.2, alpha: 0.35, tint: DUST_T, rise: 0 });
        });
      };
      // Pebbles bounce down first.
      for (let k = 0; k < n(4); k++) {
        this.later(k * 0.05, () => {
          const at = frameAt(stop + r.range(0, 6));
          const side = r.chance(0.5) ? 1 : -1;
          const p = at.pos.clone().addScaledVector(at.right, side * r.range(1.2, 2.2)).setY(at.pos.y + r.range(3, 4.5));
          const sc = r.range(0.07, 0.14);
          this.debris.spawn(`shard_${k}`, new THREE.Matrix4().compose(p, new THREE.Quaternion(), new THREE.Vector3(sc, sc, sc)), at.right.clone().multiplyScalar(-side * r.range(0.5, 1.5)), new THREE.Vector3(4, 3, 2), onPath(at));
        });
      }
      drop(0, 2.9, r.range(-0.4, 0.4), 'rock_mid_1', 0.75, 8, 0.32);
      this.later(0.32, () => {
        this.sounds.slam?.(0.5 + 0.3 * e);
        kick();
      });
      this.holdReveal(st.clip === 'fall_rock' ? ROCK_HIT_T : st.clip === 'fall_rock_b' ? ROCK_PIN_T : 0.32);
      for (let k = 0; k < n(8); k++) {
        const along = r.range(-1.5, 9 + 6 * e);
        // Never on the runner: anything near their mark lands well to the side.
        const lat = Math.abs(along) < 1.6 ? (r.chance(0.5) ? 1 : -1) * r.range(1.4, 3.6) : r.range(-3.6, 3.6);
        const piece = r.pick(pieces);
        const sc = piece.startsWith('rock') ? r.range(0.4, 0.75) : r.range(0.8, 1.2);
        drop(0.12 + k * r.range(0.08, 0.16) * (1 + 0.5 * e), along, lat, piece, sc, r.range(9, 15), r.range(0.8, 1.2), r.chance(0.5) ? 3 : 0);
      }
      // Dust curtains pour off the wall tops.
      for (let k = 0; k < 8 + 6 * e; k++) {
        this.later(k * 0.12, () => {
          const at = frameAt(stop + r.range(-2, 8));
          const side = r.chance(0.5) ? 1 : -1;
          const p = at.pos.clone().addScaledVector(at.right, side * r.range(2.4, 3.2)).setY(at.pos.y + r.range(3, 5.5));
          this.particles.burst(p, 5, { spread: 0.8, up: 0.1, speed: 0.4, size: 0.4, life: 2.2, color: DUST, alpha: 0.38, gravity: 2.2 });
          B.puff(p, { count: 1, spread: 0.6, jitter: 0.25, vel: new THREE.Vector3(0, -1.4, 0).addScaledVector(at.right, -side * 0.6), size: [0.7, 2.6], life: 2.6, alpha: 0.42, tint: DUST_T, rise: -0.15, floor: at.pos.y });
        });
      }
      // Big falls: a boulder comes down beyond and rolls away down the causeway; then a whole wall
      // face lets go in a cascade.
      if (F.waves >= 1) {
        this.later(0.9, () => {
          const at = frameAt(stop + 7.5);
          const p = at.pos.clone().addScaledVector(at.right, r.range(-0.6, 0.6)).setY(at.pos.y + 12);
          this.debris.spawn('rock_mid_0', new THREE.Matrix4().compose(p, new THREE.Quaternion(), new THREE.Vector3(1.4, 1.4, 1.4)), new THREE.Vector3(0, -9, 0).addScaledVector(at.fwd, 3.5), new THREE.Vector3(r.range(-1, 1), 0, r.range(-1, 1)), onPath(at));
        });
      }
      if (F.waves >= 2) {
        const side = r.chance(0.5) ? 1 : -1;
        for (let k = 0; k < n(4); k++) drop(1.5 + k * 0.1, r.range(3, 10), side * r.range(1.8, 3.2), r.pick(['rubble_2', 'rubble_3']), r.range(0.9, 1.2), r.range(6, 9), r.range(0.7, 0.9), 3);
        this.later(1.5, () => {
          kick(0.6);
          this.sounds.tremor(1);
          const at = frameAt(stop + 6);
          const p = at.pos.clone().addScaledVector(at.right, side * 2.8).setY(at.pos.y + 3);
          B.puff(p, { count: 6, spread: 5, jitter: 1, vel: at.right.clone().multiplyScalar(-side * 2.5), size: [1.5, 5.5], life: 3.6, alpha: 0.42, tint: DUST_T, rise: 0, floor: at.pos.y });
        });
      }
      this.rig.addTrauma(0.15 + 0.1 * e);
      slow(-0.08);
    }
  }

  private gateLand: { at: THREE.Vector3; done: boolean } | null = null;

  /**
   * Crash round 6: the trip's drum rolling after him onto his calves (kinematic; see the trip). The
   * simulation keeps its body where it lay; the mesh is placed here after it each frame.
   */
  private drumRoll: {
    mesh: THREE.Mesh;
    t: number;
    T: number;
    c0: THREE.Vector3;
    p0: THREE.Vector3;
    q0: THREE.Quaternion;
    fwd: THREE.Vector3;
    axis: THREE.Vector3;
    along0: number;
    dist: number;
    r: number;
    floorY: number;
    lift: number;
    done: boolean;
  } | null = null;
  /** Crash round 6: the pier's staged topple (pillar crashes; see there). */
  private pierTopple: { mesh: THREE.Mesh; pivot: THREE.Vector3; base: THREE.Vector3; axis: THREE.Vector3; q0: THREE.Quaternion; t: number; T: number } | null = null;
  private toppleQ = new THREE.Quaternion();
  /** Crash round 6: the block that pins him in fall_rock_b (kinematic; see the rockfall). */
  private pinBlock: { mesh: THREE.Mesh; rest: THREE.Vector3; fall: number; t: number; T: number } | null = null;
  private pinBox = new THREE.Box3();
  private pinPts: THREE.Vector3[] = [];
  private pinEnd: THREE.Vector3 | null = null;
  private pinA = new THREE.Vector3();
  private pinB = new THREE.Vector3();
  private pinC = new THREE.Vector3();
  /** Crash round 6: a body going under (the chasm): metres pushed down below the clip's own drop (`at`: its speed). */
  private sink: { t: number; at: number; depth: number; hideAt: number } | null = null;
  private rollQ = new THREE.Quaternion();
  private rollV = new THREE.Vector3();
  private rollC = new THREE.Vector3();
  private rollDrum(dt: number): void {
    const R = this.drumRoll!;
    R.t = Math.min(R.T + 0.4, R.t + dt);
    const u = Math.min(1, R.t / R.T);
    // The pier's piece is square in section (side a): it tumbles, not rolls — over its leading bottom
    // edge a quarter turn at a time, the centre rising over the edge and coming down a side further on
    // (a clunk at each landing). A whole number of quarter turns takes it from where it lay to his
    // calves; slow away from the kick (it trails his legs while they are in the air), then losing its
    // speed as it goes up onto them (smoothstep in its turn: no step in its speed).
    const a = 2 * R.r;
    const n = Math.max(2, Math.round(R.dist / a));
    const ss = u * u * (3 - 2 * u);
    const turn = n * (Math.PI / 2) * (0.1 * u + 0.9 * ss);
    const k = Math.min(n - 1, Math.floor(turn / (Math.PI / 2)));
    const phi = turn - k * (Math.PI / 2);
    const h = a / 2;
    const x = k * a + h - h * Math.cos(phi) + h * Math.sin(phi);
    // Up onto his legs over the last quarter turn, and a settle of 1.5 cm.
    const climb = THREE.MathUtils.smoothstep(turn, (n - 1) * (Math.PI / 2), n * (Math.PI / 2));
    const after = Math.max(0, R.t - R.T);
    const settle = after > 0 ? -0.015 * Math.sin(Math.min(1, after / 0.25) * Math.PI) : 0;
    const c = this.rollC.copy(R.c0).addScaledVector(R.fwd, x);
    c.y = R.floorY + h * Math.sin(phi) + h * Math.cos(phi) + R.lift * climb + settle + (R.c0.y - R.floorY - h) * (1 - Math.min(1, u * 4));
    this.rollQ.setFromAxisAngle(R.axis, turn);
    R.mesh.quaternion.copy(R.q0).premultiply(this.rollQ);
    R.mesh.position.copy(this.rollV.copy(R.p0).sub(R.c0).applyQuaternion(this.rollQ).add(c));
  }
  private queue: { at: number; fn: () => void; tag?: number }[] = [];
  /** Run `fn` after `delay` seconds of presentation time (slow motion slows it too). */
  private later(delay: number, fn: () => void, tag?: number) {
    this.queue.push({ at: this.worldT + delay, fn, tag });
  }
  /** Presentation slow motion: `t` counts real seconds (negative = not started yet). */
  private slowmo: { t: number; dur: number; min: number } | null = null;

  private lastBubbleSound = -9;
  private debrisSounds: number[] = [];
  /** Round 20: debris_hit, at most ~8 a second (audio's request). */
  private debrisSound(name: string, k: number): void {
    const now = this.worldT;
    while (this.debrisSounds.length && now - this.debrisSounds[0]! > 1) this.debrisSounds.shift();
    if (this.debrisSounds.length >= 8) return;
    this.debrisSounds.push(now);
    this.sounds.event?.(name, Math.max(0, Math.min(1, k)));
  }

  private onDebrisImpact(e: { pos: THREE.Vector3; speed: number; water: boolean; mass: number; broke?: boolean; side?: boolean }) {
    const big = Math.min(1.5, e.mass * (e.speed / 12));
    const B = this.cine.billows;
    if (e.broke) {
      // A chunk breaking up: a puff of its own dust and a spit of grit.
      this.particles.burst(e.pos, 6 + 6 * e.mass, { spread: 0.6, up: 2.5, speed: 2.5, size: 0.05, life: 0.8, color: DUST_DARK, alpha: 0.7, gravity: 9, drag: 0.5, grow: 0 });
      B.puff(e.pos, { count: 1 + Math.round(e.mass), spread: 0.8, jitter: 1, size: [0.6, 1.8 + e.mass], life: 1.8, alpha: 0.4, tint: DUST_T, rise: 0.2 });
      if (e.speed > 0) this.sounds.impact(Math.min(1, 0.3 + e.mass * 0.4), false);
      return;
    }
    if (e.water) {
      // White water thrown up, and a shockwave spreading over the water.
      const heavy = Math.min(1.5, e.mass * Math.max(0.5, e.speed / 8));
      // Round 18: droplets in a crown (small, hard, falling back), not big soft sprites: those
      // piled up into a white cotton ball over the water seen from above.
      this.splashCrown(e.pos.clone().setY(WATER_Y), Math.max(0.2, Math.min(0.75, heavy * 0.55)));
      if (heavy > 0.25) {
        // Round 17: the shockwave is waves through the water's own normals and churned foam (a ring
        // decal read as a flat white circle up close).
        this.water.splash(e.pos.x, e.pos.z, 0.3 + 0.4 * Math.min(1, heavy));
      }
      this.sounds.impact(heavy * 0.6, true);
      this.debrisSound('debris_splash', heavy * 0.7);
    } else if (e.side) {
      // A knock against a wall or another piece: grit and a little dust, no camera kick.
      this.particles.burst(e.pos, 3 + big * 5, { spread: 0.4, up: 1, speed: 2, size: 0.06, life: 0.7, color: DUST_DARK, alpha: 0.6, gravity: 9, drag: 0.4, grow: 0 });
      if (big > 0.3) B.puff(e.pos, { count: 1, spread: 0.4, jitter: 0.5, size: [0.4, 1.2 + big], life: 1.2, alpha: 0.28, tint: DUST_T, rise: 0.1 });
      this.debrisSound('debris_hit', big * 0.8);
    } else {
      this.particles.burst(e.pos, 4 + big * 8, { spread: 1 + big, up: 1.4, speed: 3 + big * 3, size: 0.5 + big * 0.5, life: 1.6, color: DUST, alpha: 0.28 });
      if (big > 0.15) B.puff(e.pos, { count: 1 + Math.round(big * 3), spread: 0.8 + big, jitter: 1.2 + big * 2, size: [0.6, 1.6 + 2.2 * big], life: 2 + big, alpha: 0.42, tint: DUST_T, rise: 0.15, drag: 1.6, floor: e.pos.y });
      this.rig.addTrauma(Math.min(0.6, big * 0.4));
      // A camera kick on the heavy landings (not every pebble, and not twice in a breath).
      if (this.stage === 'crash' && big > 0.5 && this.worldT - this.lastJolt > 0.3) {
        this.rig.jolt(0.4 * big, 1.5 * big);
        this.lastJolt = this.worldT;
      }
      this.sounds.impact(big, false);
      this.debrisSound('debris_hit', big);
    }
  }

  // ------------------------------------------------------------------ run-time danger cues
  /**
   * A cosmetic danger cue during the run, from the current multiplier and the cosmetic RNG only
   * (see fxScale.nextDangerCue): it never knows where, or whether, the round will end.
   */
  private dangerCue(cue: DangerCue, k: number, I: number): void {
    const c = this.cosmetic;
    // From the sprint tiers the walls blow out right beside him as he passes (ref 18).
    const near = cue === 'burst' && k > 0.6 && c.chance(0.6);
    const ahead = this.s + (near ? c.range(3.5, 6) : c.range(7, 15));
    const f = this.track.path.sample(ahead);
    const pos = f.pos.clone();
    const rightV = new THREE.Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
    const fwd = forward(f.yaw);
    const sec = this.track.sectionAt(ahead);
    const walls = sec?.layout.walls ?? 'low';
    const wallSide = walls === 'cliff' ? (sec!.mirror ? -1 : 1) : c.chance(0.5) ? 1 : -1;
    const onPathHere = (x: number, z: number) => (Math.abs((x - pos.x) * rightV.x + (z - pos.z) * rightV.z) < PATH_HALF + 0.15 ? pos.y : null);
    const B = this.cine.billows;
    if (cue === 'burst' && walls === 'none') cue = 'stones';
    switch (cue) {
      case 'burst': {
        // Ref 9: a wall face blows out a jet of dust across the way as the runner nears it.
        const side = wallSide;
        const p = pos.clone().addScaledVector(rightV, side * (PATH_HALF + 0.35)).setY(pos.y + c.range(0.5, walls === 'low' ? 1.6 : 2.6));
        const jet = rightV.clone().multiplyScalar(-side * (3.5 + 3 * k)).setY(0.6);
        B.puff(p, { count: 3 + Math.round(5 * k), spread: 0.5, jitter: 0.9, vel: jet, size: [0.45, 1.6 + 1.2 * k], life: 1.1 + 0.5 * k, alpha: 0.6, tint: DUST_T, rise: 0.15, drag: 2.0, floor: pos.y, group: CUE });
        this.particles.burst(p, 6 + 8 * k, { spread: 0.3, up: 1.5, speed: 3.5, size: 0.05, life: 0.8, color: DUST_DARK, alpha: 0.8, gravity: 9, drag: 0.6, grow: 0 });
        for (let i = 0; i < 1 + Math.round(2 * k); i++) {
          const sc = c.range(0.08, 0.18);
          this.debris.spawn(`shard_${i}`, new THREE.Matrix4().compose(p, new THREE.Quaternion(), new THREE.Vector3(sc, sc, sc)), jet.clone().multiplyScalar(c.range(0.5, 0.9)).setY(c.range(1, 2.5)), new THREE.Vector3(5, 3, 2), onPathHere);
        }
        // At the top tier the opposite wall answers a beat later.
        if (k > 0.8 && walls !== 'cliff') {
          const q = p.clone().addScaledVector(rightV, -2 * side * (PATH_HALF + 0.35)).addScaledVector(fwd, c.range(1, 3));
          this.later(0.18, () => B.puff(q, { count: 3 + Math.round(3 * k), spread: 0.5, jitter: 0.9, vel: jet.clone().multiplyScalar(-1).setY(0.6), size: [0.45, 1.4 + k], life: 1 + 0.4 * k, alpha: 0.55, tint: DUST_T, rise: 0.15, drag: 2.0, floor: pos.y, group: CUE }), CUE);
        }
        this.sounds.impact(0.25 + 0.3 * k, false);
        this.rig.addTrauma(0.04 + 0.06 * k);
        this.sounds.event?.('dust_burst', k);
        // Debris landing beside him: now and then a stumble-and-recover, else a glance at the wall.
        if (near) this.later(0.35, () => (this.obstacles.busy ? false : c.chance(0.4) ? this.runner.stumble() : this.runner.glance(side)), CUE);
        break;
      }
      case 'stones': {
        // Small stones skitter across the path ahead and drop off the edge.
        const side = c.chance(0.5) ? 1 : -1;
        const count = 2 + Math.round(3 * k);
        for (let i = 0; i < count; i++) {
          const p = pos.clone().addScaledVector(fwd, c.range(-2, 3)).addScaledVector(rightV, side * (PATH_HALF - 0.1)).setY(pos.y + 0.6);
          const sc = c.range(0.08, 0.2);
          this.later(i * c.range(0.05, 0.18), () => {
            this.debris.spawn(`shard_${i % 6}`, new THREE.Matrix4().compose(p, new THREE.Quaternion(), new THREE.Vector3(sc, sc, sc)), rightV.clone().multiplyScalar(-side * c.range(2.5, 4.5)).addScaledVector(fwd, c.range(-0.8, 0.8)).setY(1), new THREE.Vector3(), onPathHere);
          }, CUE);
        }
        B.puff(pos.clone().addScaledVector(rightV, side * (PATH_HALF + 0.3)).setY(pos.y + 0.8), { count: 2, spread: 0.6, jitter: 0.4, vel: rightV.clone().multiplyScalar(-side * 1.2), size: [0.4, 1.4], life: 1.4, alpha: 0.4, tint: DUST_T, floor: pos.y, group: CUE });
        // A bigger stone or two tips off the far edge into the water: a splash and a ring.
        if (k > 0.45) {
          for (let i = 0; i < 1 + Math.round(k); i++) {
            const q = pos.clone().addScaledVector(fwd, c.range(0, 4)).addScaledVector(rightV, -side * (PATH_HALF + 0.2)).setY(pos.y + 0.4);
            const sc = c.range(0.35, 0.6);
            this.later(0.3 + i * 0.25, () => this.debris.spawn(`shard_${(i + 3) % 6}`, new THREE.Matrix4().compose(q, new THREE.Quaternion(), new THREE.Vector3(sc, sc, sc)), rightV.clone().multiplyScalar(-side * 1.5).setY(0.5), new THREE.Vector3(3, 1, 2), () => null), CUE);
          }
        }
        this.sounds.event?.('stones_skitter', k);
        // Some come to rest across the way (presentation-only rubble): he hops them, timed to leave
        // the floor ~0.2 s before he reaches them (the clip lands on both feet with footsteps).
        if (k > 0.45) {
          const rs = ahead + c.range(-0.5, 1.5);
          const rf = this.track.path.sample(rs);
          const rr = new THREE.Vector3(Math.cos(rf.yaw), 0, -Math.sin(rf.yaw));
          for (let i = 0; i < 2 + Math.round(2 * k); i++) {
            const q = rf.pos.clone().addScaledVector(rr, c.range(-0.8, 0.8)).addScaledVector(forward(rf.yaw), c.range(-0.3, 0.3));
            const sc = c.range(0.12, 0.24);
            const at = rf.pos.y;
            this.debris.spawn(`shard_${i % 6}`, new THREE.Matrix4().compose(q.setY(at + 0.5), new THREE.Quaternion().setFromEuler(new THREE.Euler(c.range(0, 6), c.range(0, 6), 0)), new THREE.Vector3(sc, sc, sc)), new THREE.Vector3(0, -1, 0), new THREE.Vector3(2, 1, 1), () => at, { mat: 'floor' });
          }
          this.hopAt(rs);
        }
        break;
      }
      case 'rumble':
        this.tremor(I, k);
        if (k > 0.55) this.runner.glance(c.chance(0.5) ? 1 : -1);
        break;
      case 'collapse': {
        // Far off, a stretch of parapet or a ruin gives way into the water: a column of dust, blocks
        // tumbling, a dull roar. The world itself is coming apart as the run goes on.
        const g = this.track.path.sample(this.s + c.range(28, 48));
        const gr = new THREE.Vector3(Math.cos(g.yaw), 0, -Math.sin(g.yaw));
        const side = c.chance(0.5) ? 1 : -1;
        const at = g.pos.clone().addScaledVector(gr, side * c.range(PATH_HALF + 1.5, PATH_HALF + 6)).setY(g.pos.y + c.range(2, 4));
        for (let i = 0; i < 2 + Math.round(3 * k); i++) {
          const p = at.clone().add(new THREE.Vector3(c.range(-1.5, 1.5), c.range(0, 2), c.range(-1.5, 1.5)));
          this.later(i * 0.12, () => this.debris.spawn(c.chance(0.5) ? 'rubble_2' : 'rubble_3', new THREE.Matrix4().compose(p, new THREE.Quaternion().setFromEuler(new THREE.Euler(c.range(0, 6), c.range(0, 6), 0)), new THREE.Vector3(0.7, 0.7, 0.7)), gr.clone().multiplyScalar(side * c.range(0.5, 2)), new THREE.Vector3(c.range(-2, 2), c.range(-2, 2), c.range(-2, 2)), () => null, { breakInto: 3, breakAfter: c.range(0.4, 0.8) }), CUE);
        }
        B.puff(at, { count: 4 + Math.round(4 * k), spread: 4, jitter: 0.8, vel: new THREE.Vector3(0, 2, 0), size: [2, 7 + 4 * k], life: 4, alpha: 0.38, tint: DUST_T, rise: 0.3, drag: 0.7, group: CUE });
        this.sounds.tremor(0.3 + 0.4 * k);
        this.rig.addTrauma(0.05 + 0.08 * k);
        break;
      }
      case 'birds': {
        // Birds burst out of the trees off to one side and wheel away from the noise.
        const side = c.chance(0.5) ? 1 : -1;
        const g = this.track.path.sample(this.s + c.range(16, 28));
        const gr = new THREE.Vector3(Math.cos(g.yaw), 0, -Math.sin(g.yaw));
        const from = g.pos.clone().addScaledVector(gr, side * c.range(6, 11)).setY(g.pos.y + c.range(4, 7));
        this.cine.flock.launch(from, gr.clone().multiplyScalar(side).addScaledVector(forward(g.yaw), 0.6), 4 + Math.round(8 * k), 3, 0.6);
        break;
      }
    }
  }

  /** Hop ~0.2 s before the runner reaches route distance `sAt` (re-aimed as his speed changes). */
  private hopAt(sAt: number): void {
    const v = Math.max(1, this.speed);
    const lead = (sAt - this.s) / v - 0.2;
    if (lead <= 0.05) return;
    this.later(lead * 0.6, () => {
      const t2 = (sAt - this.s) / Math.max(1, this.speed) - 0.2;
      if (t2 > 0) this.later(t2, () => this.stage === 'run' && !this.obstacles.busy && this.runner.hop(), CUE);
    }, CUE);
  }

  /**
   * The HUD's tier pulse: called ON the tier-up's downbeat (with the camera punch and the music's
   * accent), from the multiplier on screen only. The UI sets it; `game.live.tier` changes at once.
   */
  onTierPulse: (tier: number) => void = () => {};

  /** 0..1, decays over ~1.4 s after a tier-up: a warm lift in the grade and a gust in the leaves. */
  private tierGlow = 0;

  /**
   * A tier arrives (the multiplier on screen crossed 2, 5, 10 or 25×). At once (within the frame):
   * the grade steps warmer and harder (progression.heat steps, tierGlow lifts), game.live.tier
   * changes and the score is told (it lands an accent on its next bar line). ON that bar line (the
   * HUD pulse via onTierPulse / 'causeway:tier', and (sounds.nextDownbeat, if the score runs and it is within a
   * bar; else at once): the lens punch and jolt, a gust through the leaves, a burst of world events
   * (dust from both walls, birds, a rumble), and from the sprint tier a glance back. A cash-out or a
   * fall before the downbeat cancels the punch. Reduced motion keeps it, gentler.
   */
  private tierUp(tier: number): void {
    this.tierGlow = 1;
    this.sounds.event?.('tier_up', tier / 4);
    const round = this.worldSeed;
    const land = () => {
      if (this.stage !== 'run' || round !== this.worldSeed) return;
      const k = this.motion === 'full' ? 1 : 0.4;
      // The HUD's pulse lands with it: `game.onTierPulse` (for the UI) and a 'causeway:tier' window event.
      this.onTierPulse(tier);
      try {
        window.dispatchEvent(new CustomEvent('causeway:tier', { detail: { tier, mult: this.live.mult } }));
        // The UI's HUD pulse (src/ui/pulse.ts: TIER_PULSE_EVENT), as an event so the HUD can change freely.
        window.dispatchEvent(new CustomEvent('causeway:tier-pulse', { detail: { tier, strength: 0.6 + 0.1 * tier } }));
      } catch {
        /* no DOM (tests) */
      }
      // The world's own tier-up: a gust, leaves and dust, a flicker in the sky (world/mood.ts).
      worldTierUp(Math.min(1, 0.4 + 0.15 * tier));
      this.rig.kick((3 + 1.5 * tier) * k);
      this.rig.addTrauma((0.08 + 0.04 * tier) * k);
      this.rig.jolt(0.25 + 0.1 * tier, 0);
      // A burst of world events: the walls breathe out dust, birds lift, the ground answers.
      const strength = Math.min(1, 0.45 + 0.13 * tier);
      this.dangerCue('burst', strength, this.prog.intensity);
      if (tier >= 2) this.later(0.12, () => this.stage === 'run' && this.dangerCue('birds', strength, this.prog.intensity), CUE);
      if (tier >= 3) this.later(0.3, () => this.stage === 'run' && this.dangerCue('rumble', strength, this.prog.intensity), CUE);
      if (tier >= 2) this.runner.glance(this.cosmetic.chance(0.5) ? 1 : -1);
    };
    this.pendingPunch = { tier, land, waited: 0 };
    this.syncPunch(0);
  }

  /**
   * Land a pending tier-up punch on the music: the theme's pending tier landing (`tierLanding`, the
   * new layer's downbeat) once the score has heard the tier (it hears it from the HUD's climb, so it
   * may be a frame behind); else its next bar line; else (no theme: muted, still loading) at once.
   * Never later than ~2.4 s (≈1.35 bars) after the tier change.
   */
  private pendingPunch: { tier: number; land: () => void; waited: number } | null = null;
  private syncPunch(dt: number): void {
    const p = this.pendingPunch;
    if (!p) return;
    p.waited += dt;
    const go = (inSec: number) => {
      this.pendingPunch = null;
      const d = Math.min(Math.max(0, inSec), Math.max(0, 2.4 - p.waited));
      if (d < 0.03) p.land();
      else this.later(d, p.land, CUE);
    };
    const tl = this.sounds.tierLanding?.() ?? null;
    if (tl && tl.tier >= p.tier) return go(tl.in);
    // Give the score up to ~0.15 s to hear the new tier; then the next bar line, or now.
    if (p.waited < 0.15 && this.sounds.nextDownbeat?.() != null) return;
    const nd = this.sounds.nextDownbeat?.() ?? null;
    go(nd ?? 0);
  }

  private duckScanIn = 0;
  private duckCool = 0;
  private duckFrom = new THREE.Vector3();
  private duckTo = new THREE.Vector3();
  /**
   * Low beams, lintels and hanging vines: look a stride ahead for something solid at head height over
   * the path, and duck ~0.25 s before it passes overhead. From world geometry and the current tier
   * (the driven tiers and up) only.
   */
  private scanOverhead(dt: number, tier: number): void {
    this.duckCool -= dt;
    this.duckScanIn -= dt;
    if (this.stage !== 'run' || tier < 1 || this.duckScanIn > 0 || this.duckCool > 0) return;
    this.duckScanIn = 0.08;
    const v = Math.max(2, this.speed);
    const sAt = this.s + v * 0.25 + 0.4;
    const f = this.track.path.sample(sAt, this.cframe);
    // A ray across the path at head height: anything solid there passes over (or into) his head.
    const rv = this.tmpRush.set(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
    this.duckFrom.copy(f.pos).addScaledVector(rv, -0.6).setY(f.pos.y + 1.75);
    this.duckTo.copy(f.pos).addScaledVector(rv, 0.6).setY(f.pos.y + 1.75);
    const hit = this.occluder(this.duckFrom, this.duckTo) ?? this.occluder(this.duckTo, this.duckFrom);
    if (hit !== null && !this.obstacles.busy && this.runner.duck()) this.duckCool = 1.2;
  }

  /** A distant rumble: camera tremor, grit off the walls, and a plume of dust far off over the jungle. */
  /**
   * Last line of defence for the lens: if the camera went non-finite, or sits inside a solid prop or
   * a heavy falling body (the door), cut to a safe shot behind and above the runner.
   */
  /**
   * Low ceilings (round 13): under an arcade, a tunnel or a fallen lintel the low chase lens rose into
   * the soffit — the stone filled the top of the frame and cut the runner's head. An upward probe from
   * the lens (a few times a second): with less than 0.75 m above it, the lens comes down (never below
   * knee height) and leans a little toward the runner, eased in and out so it never pops.
   */
  private ceilT = 0;
  private ceilWant = 0;
  private ceilDrop = 0;
  private ceilP = new THREE.Vector3();
  private ceiling(dt: number): void {
    const cam = this.rig.camera;
    this.ceilT -= dt;
    if (this.ceilT <= 0) {
      this.ceilT = 0.12;
      const p = cam.position;
      // The rig places the lens afresh each frame (the drop below is applied after it), so this is
      // where the lens would be without any drop.
      this.ceilP.copy(p);
      const top = this.ceilP.clone().setY(this.ceilP.y + 1.6);
      // (Camera round 2, stairs pass: from just under the lens, not 0.4 m under it — climbing a
      // flight, the probe started inside the step below the lens, met that step's top as a
      // "ceiling" and dropped the lens onto the stairs, 0.5 m off the steps on a phone.)
      const d = this.occluder(this.ceilP.clone().setY(this.ceilP.y - 0.05), top);
      this.ceilWant = d === null ? 0 : Math.max(0, 0.75 - (d - 0.05));
    }
    // A set piece overhead (a lintel he slides under): looked for every frame, up to 0.6 s ahead,
    // since at speed it passes the lens in a blink. The duck is an S-curve ramp (no surge): down
    // under the lintel and in toward the path's centre line, clear of the bushes and vines at its
    // edges, then back out the same way.
    const sCam = this.s - this.lensAlong();
    let near = false;
    let depth = 0;
    // (Camera round 2: not for the chasm's held shot, high over the broken edge: it sat 2 m behind
    // a lintel he had slid under, and the duck dropped it onto the paving.)
    const hold = this.stage === 'crash' && this.crashKind === 'chasm' && this.rig.gapLip !== null;
    for (const ahead of hold ? [] : [0, 0.15, 0.3, 0.45, 0.6]) {
      const y = this.obstacles.ceilingAt(sCam + this.speed * ahead);
      if (y !== null) {
        near = true;
        // (Camera round 2: 0.45 m under the beam — 0.55 on a tall screen, whose lens is wider — and
        // the view leans down further while under it. At 0.4 its dark, untextured underside filled
        // the top 40 % of a phone frame for half a second; ducking to 0.6 put the lens among the
        // floor tiles instead.)
        // (Camera round 6, critic: on a tall screen 0.3 m under it — about his head's height as he
        // slides — with the close-in and the lean below. Lower, his head stood high in the frame and
        // keeping it under the multiplier tilted the view up into the beam, and the paving came
        // within a metre of the lens; at 0.2 the beam's own underside did.)
        depth = Math.max(depth, cam.position.y - (y - (cam.aspect < 1 ? 0.3 : 0.45)));
      }
    }
    if (near) this.duckDepth = depth;
    this.duckT = near ? Math.min(1, this.duckT + dt * 2.8) : Math.max(0, this.duckT - dt * 1.6);
    const k = this.duckT * this.duckT * (3 - 2 * this.duckT);
    // A tall screen's wide lens closes a little under the beam (the underside, a metre over the
    // floor, filled 40 % of its frame as it passed over). (A tenth: at a quarter the beam's share did
    // not fall further and the lens visibly zoomed.) (Camera round 5: the rig's, so the framing sees it.)
    this.rig.fovK = 1 - (cam.aspect < 1 ? 0.1 : 0.04) * k;
    this.ceilDrop += (this.ceilWant - this.ceilDrop) * (1 - Math.exp(-dt * (this.ceilWant > this.ceilDrop ? 10 : 2.5)));
    const total = Math.max(this.ceilDrop, k * this.duckDepth);
    this.rig.duckLean = 0;
    if (total < 1e-3 && k < 1e-3) return;
    const p = cam.position;
    const floor = this.track.path.sample(this.s).pos.y + 0.5;
    const drop = Math.min(total, Math.max(0, p.y - floor));
    p.y -= drop;
    if (k > 0) {
      const f = this.track.path.sample(sCam, this.cframe);
      const rx = Math.cos(f.yaw);
      const rz = -Math.sin(f.yaw);
      const lat = (p.x - f.pos.x) * rx + (p.z - f.pos.z) * rz;
      const d = (THREE.MathUtils.clamp(lat, -0.15, 0.15) - lat) * k;
      p.x += rx * d;
      p.z += rz * d;
      // Camera round 6 (critic: on a phone the beam's dark underside filled a third of the frame as
      // he slid under it — the lens, 2.3 m behind him, reached the beam as he stood up, and keeping
      // his head under the multiplier tilted the view up into it). On a tall screen the lens also
      // closes in on him under the beam, so it passes beneath it while he is still down in the slide:
      // by the time he stands it is through, the beam behind it. (15 cm, never nearer than 1.4 m:
      // further in, he stood too tall for the band and his head rose into the multiplier.)
      if (cam.aspect < 1) {
        const r = this.runner.root.position;
        const ry = this.runner.root.rotation.y;
        const fx = -Math.sin(ry);
        const fz = -Math.cos(ry);
        const behind = -((p.x - r.x) * fx + (p.z - r.z) * fz);
        const c = Math.min(0.15 * k, Math.max(0, behind - 1.4));
        p.x += fx * c;
        p.z += fz * c;
      }
    }
    // Lean the view down by the same amount so the runner keeps his place in frame. (Camera round 5:
    // before the framing now, which keeps his crown under the band: after it, as he got up from the
    // slide, this lean put his head behind the phone's multiplier for half a second.)
    cam.updateMatrixWorld();
    const look = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion).multiplyScalar(6).add(p);
    look.y -= drop * (0.35 + 1.0 * k);
    // (Camera round 6: and a tall screen's view, pitched up over the way in the run, leans down under
    // the beam as he slides, the beam's underside out over the top of the frame; he is low then. As
    // he stands, past it, the framing tilts back up for his head. Camera round 7: the framing leans,
    // as far as his crown allows: see CameraRig.duckLean.)
    this.rig.duckLean = cam.aspect < 1 ? Math.atan((2.2 * k) / 6) : 0;
    cam.lookAt(look);
    cam.updateMatrixWorld();
  }
  private duckT = 0;
  private duckDepth = 0;

  /** How far behind the runner, along his heading, the lens is (m; negative when it is ahead). */
  private lensAlong(): number {
    const p = this.rig.camera.position;
    const r = this.runner.root.position;
    const ry = this.runner.root.rotation.y;
    return -((p.x - r.x) * -Math.sin(ry) + (p.z - r.z) * -Math.cos(ry));
  }

  private guardCamera(dt = 1 / 60): void {
    const cam = this.rig.camera;
    const p = cam.position;
    const q = cam.quaternion;
    if (![p.x, p.y, p.z, q.x, q.y, q.z, q.w, cam.fov].every(Number.isFinite)) {
      this.rig.safeShot(this.runner.root.position, this.runner.root.rotation.y);
      this.guardK = this.guardV = 0;
      return;
    }
    // Round 16: a settled shot whose lens slips into a wall or a pillar no longer cuts to the safe
    // shot (an 8 m jump in one frame). The lens is drawn out, fast but continuously, toward a
    // chase position above and behind him, looking at his chest; it hands back as the rig clears.
    const inside = (this.stage === 'crash' || this.stage === 'cashout') && this.insideSolid(p);
    // Critically damped (from rest: the draw-out starts gently, no lurch on its first frame).
    const w = inside ? 9 : 4;
    this.guardV += (w * w * ((inside ? 1 : 0) - this.guardK) - 2 * w * this.guardV) * dt;
    this.guardK = THREE.MathUtils.clamp(this.guardK + this.guardV * dt, 0, 1);
    if (this.guardK === 0 || this.guardK === 1) this.guardV = 0;
    if (this.guardK < 0.002) return;
    const r = this.runner.root.position;
    const ry = this.runner.root.rotation.y;
    const safe = this.guardP.set(r.x + Math.sin(ry) * 3.6 + Math.cos(ry) * 0.8, r.y + 2.2, r.z + Math.cos(ry) * 3.6 - Math.sin(ry) * 0.8);
    const look = new THREE.Vector3(0, 0, -1).applyQuaternion(q).multiplyScalar(5).add(p);
    p.lerp(safe, this.guardK);
    look.lerp(new THREE.Vector3(r.x, r.y + 1.1, r.z), this.guardK);
    cam.lookAt(look);
    cam.updateMatrixWorld();
  }
  private guardK = 0;
  private guardV = 0;

  private guardBox = new THREE.Box3();
  private guardP = new THREE.Vector3();
  private insideSolid(p: THREE.Vector3): boolean {
    if (!this.track) return false;
    if (p.y < WATER_Y + 0.15) return true;
    for (const sec of this.track.sections) {
      if (sec.s0 > this.s + 25 || sec.s0 + sec.len < this.s - 45) continue; // a settled lens can stand well back
      // (Round 20: under a land section's ground — inside a bank or an outcrop: a ray down from
      // high above meets the ground over the lens.)
      let gb = sec.ground ? this.groundBoxes.get(sec.ground) : undefined;
      if (sec.ground && !gb) {
        gb = new THREE.Box3().setFromObject(sec.ground);
        this.groundBoxes.set(sec.ground, gb);
      }
      if (sec.ground && gb && p.x >= gb.min.x && p.x <= gb.max.x && p.z >= gb.min.z && p.z <= gb.max.z && p.y <= gb.max.y) {
        const o = this.occl;
        o.rc.set(this.guardP.set(p.x, p.y + 60, p.z), DOWN);
        o.rc.far = 60;
        o.hits.length = 0;
        sec.ground.raycast(o.rc, o.hits);
        if (o.hits.some((h) => h.point.y > p.y + 0.1)) return true;
      }
      // Every solid prop, the far scenery too: after a corner the way can pass a section's vista.
      for (let k = 0; k < 2; k++) for (const e of k ? this.underSolids(sec) : this.solids(sec, true)) {
        this.guardP.copy(p).applyMatrix4(e.inv);
        this.guardBox.copy(e.geo.boundingBox!).expandByScalar(-0.15);
        if (!this.guardBox.containsPoint(this.guardP)) continue;
        // In the box (an arch spans the path, so that alone means nothing): a ray straight up that
        // crosses the surface an odd number of times starts inside it.
        const o = this.occl;
        o.mesh.geometry = e.geo;
        o.mesh.matrixWorld.copy(e.world);
        o.rc.set(p, UP);
        o.rc.far = 60;
        o.hits.length = 0;
        o.mesh.raycast(o.rc, o.hits);
        if (o.hits.length % 2 === 1) return true;
      }
    }
    // World round 12's landmarks (a drowned pyramid, a colossus, a giant head) stand well clear of
    // the way, but a corner can swing a settled lens round into one.
    for (const lm of this.track.landmarks.list) {
      if (Math.abs(lm.s - this.s) > 60) continue;
      lm.root.updateMatrixWorld();
      for (const c of lm.root.children) {
        const mesh = c as THREE.Mesh;
        if (!mesh.isMesh) continue;
        const g = mesh.geometry;
        if (!g.boundingBox) g.computeBoundingBox();
        this.guardP.copy(p).applyMatrix4(this.tmpInvL.copy(mesh.matrixWorld).invert());
        if (!g.boundingBox!.containsPoint(this.guardP)) continue;
        const o = this.occl;
        o.mesh.geometry = g;
        o.mesh.matrixWorld.copy(mesh.matrixWorld);
        o.rc.set(p, UP);
        o.rc.far = 200;
        o.hits.length = 0;
        o.mesh.raycast(o.rc, o.hits);
        if (o.hits.length % 2 === 1) return true;
      }
    }
    return this.debris.containsHeavy(p);
  }
  private tmpInvL = new THREE.Matrix4();
  private occlAll = new WeakMap<object, { geo: THREE.BufferGeometry; world: THREE.Matrix4; inv: THREE.Matrix4 }[]>();

  private tremor(I: number, k = I) {
    this.rig.addTrauma(0.1 + I * 0.25);
    this.sounds.tremor(I);
    const c = this.cosmetic;
    const f = this.track.path.sample(this.s + c.range(6, 14));
    const rightV = new THREE.Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
    const onPathHere = (x: number, z: number) => (Math.abs((x - f.pos.x) * rightV.x + (z - f.pos.z) * rightV.z) < PATH_HALF + 0.15 ? f.pos.y : null);
    for (let i = 0; i < 2 + Math.round(k * 3); i++) {
      const side = c.chance(0.5) ? 1 : -1;
      const p = f.pos.clone().addScaledVector(rightV, side * c.range(2.3, 3.2)).setY(f.pos.y + c.range(2.5, 4.5));
      this.particles.burst(p, 5, { spread: 0.6, up: 0.2, speed: 0.5, size: 0.3, life: 1.6, color: DUST, alpha: 0.4, gravity: 3 });
      this.cine.billows.puff(p, { count: 1, spread: 0.4, jitter: 0.2, vel: new THREE.Vector3(0, -1.2, 0), size: [0.4, 1.5], life: 1.8, alpha: 0.4, tint: DUST_T, rise: -0.1, floor: f.pos.y, group: CUE });
      const sc = c.range(0.1, 0.22);
      this.debris.spawn(`shard_${i % 6}`, new THREE.Matrix4().compose(p, new THREE.Quaternion(), new THREE.Vector3(sc, sc, sc)), rightV.clone().multiplyScalar(-side * c.range(0.2, 1.2)), new THREE.Vector3(3, 2, 1), onPathHere);
    }
    // Far off, something big came down: a plume of dust rises over the trees.
    if (k > 0.45) {
      const g = this.track.path.sample(this.s + c.range(45, 75));
      const gr = new THREE.Vector3(Math.cos(g.yaw), 0, -Math.sin(g.yaw));
      const p = g.pos.clone().addScaledVector(gr, (c.chance(0.5) ? 1 : -1) * c.range(14, 28)).setY(g.pos.y + 1);
      this.cine.billows.puff(p, { count: 4 + Math.round(3 * k), spread: 6, jitter: 0.6, vel: new THREE.Vector3(0, 2.2, 0), size: [4, 12 + 6 * k], life: 6, alpha: 0.32, tint: DUST_T, rise: 0.15, drag: 0.5, group: CUE });
    }
  }

  // ------------------------------------------------------------------ frame
  private loop = (): void => {
    this.raf = requestAnimationFrame(this.loop);
    if (!this.visible || this.paused || this.lost) return;
    const real = (this.interval = Math.min(this.clock.getDelta(), 1));
    // A fall or an escape plays on real time even on a device (or a capture) drawing a frame or two
    // a second: the beat is stepped in ≤ 50 ms slices (physics stays stable) and drawn once. Elsewhere
    // a frame stays clamped to 50 ms, as before (the run is bound to the round clock anyway).
    if ((this.stage === 'crash' || this.stage === 'cashout') && real > 0.05) {
      const n = Math.min(20, Math.ceil(real / 0.05));
      for (let i = 0; i < n; i++) this.frame(real / n, i === n - 1);
    } else this.frame(Math.min(real, 0.05));
  };

  private footstep(foot: 'L' | 'R', k: number) {
    const f = this.track.path.sample(this.s);
    // The foot lands just inside its hip line and a stride-length ahead of the pelvis at speed.
    const side = new THREE.Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw)).multiplyScalar(foot === 'L' ? -0.08 : 0.08);
    const ahead = new THREE.Vector3(-Math.sin(f.yaw), 0, -Math.cos(f.yaw)).multiplyScalar(this.stage === 'run' ? 0.2 : 0.1);
    const p = this.runner.root.position.clone().add(side).add(ahead);
    const secType = this.track.sectionAt(this.s)?.type;
    const wood = secType === 'bridge' || secType === 'boardwalk';
    // The boards give under each footfall (runner overlays); stone stays stone.
    this.runner.surface = wood ? 'wood' : 'stone';
    this.sounds.setSection?.(secType);
    const skid = this.stage === 'crash';
    // Dust at each plant, a bigger, lower puff the harder they run; at the top tiers the push-off
    // kicks up grit too.
    const drive = this.stage === 'run' ? this.runner.drive / 4 : 0;
    const puff = (1 + k * 2 + drive * 3) * (skid ? 3 : 1);
    this.particles.burst(p, puff, { spread: skid ? 0.5 : 0.2 + 0.15 * drive, up: 0.3 + k * 0.35, speed: (0.6 + k * 0.6 + drive * 0.8) * (skid ? 2 : 1), size: (0.1 + k * 0.08 + drive * 0.1) * (skid ? 2 : 1), life: skid ? 1.2 : 0.7 + 0.4 * drive, color: wood ? DUST_DARK : DUST, alpha: skid ? 0.24 : 0.15 + 0.07 * drive, grow: 1.4 + drive });
    if (drive > 0.4 && !wood) this.particles.burst(p, 2 + 4 * drive, { spread: 0.15, up: 1.2 + drive, speed: 1.2, size: 0.035, life: 0.5, color: DUST_DARK, alpha: 0.6, gravity: 9, drag: 0.4, grow: 0 });
    this.sounds.footstep(k, wood ? 'wood' : 'stone');
    this.rig.footfall(k * (0.8 + 0.3 * drive), foot);
  }

  private shoulderL: THREE.Object3D | null = null;
  private shoulderR: THREE.Object3D | null = null;
  private tmpV1 = new THREE.Vector3();
  private tmpV2 = new THREE.Vector3();
  private tmpV3 = new THREE.Vector3();
  private groundY: number | null = null;
  /**
   * Round 20: the turn a clip's root makes (rad about the vertical, toward his right, as the rig
   * measures facing) and when it is 90 % done (s of clip time); null without one.
   */
  private clipTurn(name: string): { yaw: number; t: number } | null {
    const act = (this.runner as unknown as { actions: Map<string, THREE.AnimationAction> }).actions.get(name);
    const tr = act?.getClip().tracks.find((k) => /(^|\.)root\.quaternion$/.test(k.name) || k.name === 'root.quaternion');
    if (!tr || tr.values.length < 8) return null;
    const v = tr.values;
    // (The turn in the scene's frame: the root bone stands in a Z-up armature turned upright.)
    const q0 = new THREE.Quaternion(v[0], v[1], v[2], v[3]).invert();
    const yawAt = (i: number) => {
      const f = new THREE.Vector3(0, 0, -1).applyQuaternion(new THREE.Quaternion(v[i * 4], v[i * 4 + 1], v[i * 4 + 2], v[i * 4 + 3]).multiply(q0));
      return Math.atan2(f.x, -f.z);
    };
    const n = tr.times.length;
    const end = yawAt(n - 1);
    if (Math.abs(end) < 0.5) return null;
    let t = tr.times[n - 1]!;
    for (let i = 0; i < n; i++) {
      if (Math.abs(yawAt(i)) >= 0.9 * Math.abs(end)) {
        t = tr.times[i]!;
        break;
      }
    }
    return { yaw: end, t };
  }
  private groundV = 0;
  private placeRunner(dt: number) {
    const f = this.track.path.sample(this.s);
    this.runner.root.position.copy(f.pos);
    this.runner.root.rotation.y = f.yaw;
    // Round 20 (character agent): a clip that carries him metres off the root (the 50x+ slide, a
    // dive) stands him on the ground under his body, not under the root: on a grade the 1.8 m of
    // the slide left his feet 15 cm in (or over) the floor.
    // (The ledge: the root keeps the height it dropped from, so he lands on the level trough floor
    // wherever the way above slopes.)
    // (Once the floor has given: before, he runs on over the floor at its own height.)
    if (this.stage === 'crash' && this.crashKind === 'ledge' && this.ledgeBed && this.ledgeDown) this.runner.root.position.y = this.ledgeBed.position.y + LEDGE_DROP;
    else if ((this.stage === 'cashout' && !this.runOn) || (this.stage === 'crash' && this.crashKind !== 'chasm' && this.crashKind !== 'ledge' && this.crashKind !== 'gate')) {
      const carry = this.subjOff.x * -Math.sin(f.yaw) + this.subjOff.z * -Math.cos(f.yaw);
      const want = this.track.path.sample(this.s + carry, this.cframe).pos.y;
      // (Round 20: eased, critically damped: under a throw the hips' offset swings fast, and the
      // ground under it stepped 12 cm/frame² on a grade — the side hit.)
      if (this.groundY === null || dt <= 0) {
        this.groundY = want;
        this.groundV = 0;
      } else {
        const w = 18;
        this.groundV += (w * w * (want - this.groundY) - 2 * w * this.groundV) * dt;
        this.groundY += this.groundV * dt;
      }
      this.runner.root.position.y = this.groundY;
    } else this.groundY = null;
    // Crash round 6: going under (the second chasm): carried on down below the clip's own drop.
    if (this.sink) this.runner.root.position.y -= this.sink.depth;
    // The turn for the runner's own bank and lead (Runner.turn): the path's turn rate now, and how far it
    // turns over the next ~0.45 s, so he leans and looks into a bend before it starts.
    if (dt > 0) this.runner.yawRate = (f.yaw - this.yawPrev) / dt;
    this.runner.turnAhead = this.track.path.sample(this.s + Math.max(2, this.speed) * 0.45, this.aheadFrame).yaw - f.yaw;
    this.yawPrev = f.yaw;
  }

  private tmpChest = new THREE.Vector3(); // perf
  private tmpScreen = new THREE.Vector2(); // perf
  /**
   * FX round 9: the fall's end-shot staging light, 0..1 (two thirds of it from the moment it goes wrong — the
   * loss itself was the darkest, hardest frame to read — and all of it with the result card). The world's fill (a
   * shadowless directional light, weak beside the sun) swings round from opposite the sun to over the lens's
   * shoulder and comes up, so what the lens sees of the figure and the prop that brought him down — the ledge's
   * trough walls and slabs, the toppled pier — reads out of the shade without moving anything; the figure
   * takes a little more of its sky lift too. Per kind (END_FILL): strongest where the end shot sits in shade.
   */
  private endFill = 0;
  private fillBase = 1.15;
  private figA = new THREE.Vector3();
  private figB = new THREE.Vector3();
  /** FX round 9: where the figure is on screen, for the dust that thins over him (Billows.setFigure). */
  private figureForDust(cam: THREE.PerspectiveCamera, rp: THREE.Vector3): void {
    const P = this.figA;
    const pts = this.stage === 'crash' || this.stage === 'cashout' ? this.rig.bodyPts : null;
    const n = pts?.length ? pts.length : 2;
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    let depth = 0;
    let seen = 0;
    for (let i = 0; i < n; i++) {
      if (pts?.length) P.copy(pts[i]!);
      else P.copy(rp).setY(rp.y + 1.8 * i);
      P.project(cam);
      if (P.z > 1) continue;
      depth += pts?.length ? this.figB.copy(pts[i]!).applyMatrix4(cam.matrixWorldInverse).z : this.figB.copy(rp).applyMatrix4(cam.matrixWorldInverse).z;
      seen++;
      x0 = Math.min(x0, P.x);
      x1 = Math.max(x1, P.x);
      y0 = Math.min(y0, P.y);
      y1 = Math.max(y1, P.y);
    }
    if (!Number.isFinite(x0)) {
      this.cine.billows.setFigure(0, 0, 0.1, 0.1, 0, 0);
      return;
    }
    // (At least a body's width across: his feet and head alone stack in a line.)
    const hh = Math.max(0.03, (y1 - y0) / 2 + 0.03);
    const hw = Math.max((x1 - x0) / 2 + 0.03, (hh * 0.32) / Math.max(0.3, cam.aspect));
    this.cine.billows.setFigure((x0 + x1) / 2, (y0 + y1) / 2, hw, hh, -depth / Math.max(1, seen), 1);
  }
  private endFillPos = new THREE.Vector3();
  private stageFill(rawDt: number, cam: THREE.PerspectiveCamera): void {
    const want = this.stage === 'crash' ? (END_FILL[this.crashKind] ?? END_FILL.default!) * Math.max(0.65 * Math.min(1, this.stageT / 0.4), Math.min(1, this.rig.revealK * 1.4)) : 0;
    this.endFill += (want - this.endFill) * (1 - Math.exp(-rawDt * 2.2));
    this.fill.intensity = this.fillBase * (1 + END_FILL_GAIN * this.endFill);
    if (this.endFill < 1e-3) return;
    const k = this.endFill;
    const t = this.fill.target.position;
    // Over the lens's shoulder: from the lens toward him, lifted, a little to the side away from the sun.
    const P = this.endFillPos.copy(cam.position).sub(t).setY(0);
    const d = Math.max(1e-3, P.length());
    P.multiplyScalar(1 / d);
    const side = Math.sign(P.x * this.sunDir.z - P.z * this.sunDir.x) || 1;
    P.set(P.x - P.z * 0.45 * side, 0, P.z + P.x * 0.45 * side).normalize().multiplyScalar(10).add(t).setY(t.y + 6.5);
    this.fill.position.lerp(P, Math.min(1, k * 1.5));
  }
  private frame(rawDt: number, render = true): void {
    this.lastFrameAt = performance.now();
    const t0 = performance.now();
    // Presentation time can slow down; the round clock never does.
    if (this.slowmo) {
      this.slowmo.t += rawDt;
      const tt = Math.max(0, this.slowmo.t);
      // Reduced motion gets a short, shallow breath (set by fxScale), never a long hold.
      // Eased in and out (smoothstep), so neither time nor its rate of change steps; the ease-in
      // takes at least 0.45 s (14 frames): a quicker one halved a falling body's speed in a frame or
      // two, read as a hip jump (the time scale changes at most ~8 % a frame).
      const ss = (u: number) => u * u * (3 - 2 * u);
      const inT = Math.max(0.45, 0.15 * this.slowmo.dur);
      const outT = Math.max(0.3, this.slowmo.dur - inT);
      this.timeScale = tt < inT ? THREE.MathUtils.lerp(1, this.slowmo.min, ss(tt / inT)) : THREE.MathUtils.lerp(this.slowmo.min, 1, ss(Math.min(1, (tt - inT) / outT)));
      if (tt >= inT + outT) {
        this.slowmo = null;
        this.timeScale = 1;
      }
    }
    // Round 20: once he drops, the fall plays near full speed (the crash's slow motion slowed his
    // flailing to a crawl while the lens moved on real time: he looked frozen in the air).
    // (Critically damped: it starts gently, never a step in the clip's rate.)
    const wf = 6;
    this.slowFloorV += (wf * wf * (this.slowFloorTarget - this.slowFloor) - 2 * wf * this.slowFloorV) * rawDt;
    this.slowFloor += this.slowFloorV * rawDt;
    if (this.slowFloor > this.timeScale) this.timeScale = this.slowFloor;
    const dt = rawDt * this.timeScale;
    this.stageT += rawDt;
    this.worldT += dt;

    // Multiplier → intensity → speed.
    let mult = 1;
    const el = this.elapsed();
    if (this.frozenMult !== null) mult = this.frozenMult / 100;
    else if ((this.stage === 'run' || this.stage === 'lead') && el !== null && el >= 0) {
      mult = multiplierAtSmooth(el);
      if (this.stage === 'lead') {
        // Go: the runner bursts out of the crouch, the lens punches in.
        this.setStage('run');
        this.runner.play('run', 0.12);
        this.rig.kick(6);
        this.rig.addTrauma(0.08);
      }
    }
    if (this.stage === 'cashout' || this.stage === 'crash') mult = this.live.mult;
    // THE PROGRESSION: one model for every system (camera, grade, effects, runner, world, score).
    const P = (this.prog = progression(mult));
    const I = P.intensity;
    if (this.stage === 'run' || this.stage === 'lead') {
      this.live.mult = mult;
      this.live.intensity = I;
      this.live.tier = this.stage === 'run' ? P.tier : 0;
      this.live.drive = this.stage === 'run' ? P.drive : 0;
      this.live.heat = this.stage === 'run' ? P.heat : 0;
    }

    // Kinematics. Crash and cash-out brake uniformly to a staged mark.
    if (this.stage === 'cashout' && this.runOn) {
      // The "made it" run-on: full stride to safe ground (see cashout()), easing to the pace the
      // celebration clips' slowing steps start from.
      // (From either side, so he lands on the clip's pace exactly: from under it the steps slid too.)
      // (Round 20: over the whole run-on on a smoothstep, not an exponential: from 20x speed the
      // exponential's first 17 m/s² of slowing inside the plain run slid the planted foot 8 cm/frame.)
      const R = this.runOnProf;
      if (R) {
        R.t += dt;
        this.speed = runOnSpeed(R.v0, Math.min(1, R.t / R.dur));
      }
      this.s += this.speed * dt;
    } else if (this.stage === 'cashout' && this.brake) {
      // The clip's own braking: speed on its curve, so the planted feet stay planted.
      // Round 20 (character agent, e48ab73): on the clip's own clock (Runner.escapeClock), not a
      // timer from land(): the clip starts on the next foot strike, up to 0.34 s later, and part-way
      // in (4/30 s on a right strike), and the planted foot slid 3 cm/frame against a root on its
      // own clock. Until it starts he holds his pace. (Mid-frame: the clip advances dt this frame.)
      const B = this.brake;
      const clk = this.runner.escapeClock();
      if (clk !== null) B.t = Math.min(B.T, clk + dt / 2);
      this.speed = clk === null ? B.v0 : B.v0 * brakeCurve(B.t / B.T);
      // (The mark moves on with him while he waits for the strike: held to it, he halted dead.)
      if (clk === null) this.stopAt += this.speed * dt;
      this.s = Math.min(this.stopAt, this.s + this.speed * dt);
      if (clk !== null && clk + dt >= B.T) {
        // (He stops where the curve brings him: snapping on to the precomputed mark moved the root
        // 7 cm in a frame under a planted foot.)
        this.stopAt = this.s;
        this.speed = 0;
        this.brake = null;
      }
    } else if (this.stage === 'crash' || this.stage === 'cashout') {
      // Round 20 (character agent): an eased stop (smoothstep in time), not a uniform deceleration:
      // the uniform stop's sudden onset and end read as ground jumps of 12-14 cm/frame² in every fall.
      const P = this.stopProf;
      if (P) {
        P.t += dt;
        const u = Math.min(1, P.t / P.T);
        this.speed = P.v0 * (1 - u * u * (3 - 2 * u));
        this.s = Math.min(this.stopAt, P.s0 + P.v0 * P.T * (u - u * u * u + (u * u * u * u) / 2));
        if (u >= 1) {
          this.s = this.stopAt;
          this.speed = 0;
          this.stopProf = null;
        }
      } else {
        const rem = Math.max(0, this.stopAt - this.s);
        this.speed = Math.min(this.speed, Math.sqrt(2 * this.stopDecel * rem));
        this.s = Math.min(this.stopAt, this.s + this.speed * dt);
      }
    } else {
      const target = this.stage === 'run' ? speedOf(I) : 0;
      const dv = target - this.speed;
      this.speed += Math.sign(dv) * Math.min(Math.abs(dv), 6 * dt * (this.stage === 'run' && this.stageT < 1 ? 1.4 : 1));
      // sRate: the few percent the obstacle director borrows so a move's takeoff meets its set piece.
      // (On the run's flights only: a planted foot slid by the nudge. See Runner.groundNudgeGate.)
      this.s += (this.speed + (this.stage === 'run' ? this.obstacles.sRate * this.runner.groundNudgeGate() : 0)) * dt;
    }
    this.live.speed = this.speed;
    this.live.distance = this.s;
    this.track.update(this.s, I);
    if (this.stage === 'run') this.obstacles.update(dt, P.tier, this.stageT);
    this.placeRunner(dt);
    this.runner.lean = this.stage === 'run' ? 0.04 * I : 0;
    // Run tier from the current multiplier only: gait and camera escalate, with cosmetic beats.
    const drive = this.stage === 'run' ? P.drive : 0;
    // Tier-ups (2, 5, 10, 25×): every system changes together (see tierUp).
    const tierNow = this.stage === 'run' ? P.tier : 0;
    if (this.stage === 'run' && tierNow > this.lastRunTier) this.tierUp(tierNow);
    this.lastRunTier = tierNow;
    if (this.stage === 'run') this.syncPunch(rawDt);
    else this.pendingPunch = null;
    this.tierGlow = Math.max(0, this.tierGlow - rawDt / 1.4);
    this.scanOverhead(dt, tierNow);
    // Speed without blur: from the driven tier, grit and low dust lift off the floor and the wall
    // feet just ahead and either side of him; the lens rushes through them (parallax), denser with
    // the tier. Cosmetic, from the current multiplier only; trimmed by the particle budget.
    if (this.stage === 'run' && drive > 1 && this.motion === 'full') {
      this.rushAcc += dt * (drive - 1) * 9;
      while (this.rushAcc >= 1) {
        this.rushAcc -= 1;
        const c = this.cosmetic;
        const f = this.track.path.sample(this.s + c.range(1.5, 7), this.cframe);
        const side = c.chance(0.5) ? 1 : -1;
        const p = this.tmpRush.set(Math.cos(f.yaw), 0, -Math.sin(f.yaw)).multiplyScalar(side * c.range(0.9, PATH_HALF + 0.2)).add(f.pos);
        p.y = f.pos.y + c.range(0.02, 0.5);
        this.particles.burst(p, 1, { spread: 0.3, up: 0.6, speed: 1.2, size: c.chance(0.3) ? 0.35 : 0.05, life: 0.7, color: c.chance(0.3) ? DUST : DUST_DARK, alpha: 0.35, gravity: 3, drag: 1, grow: 1 });
      }
    }
    this.runner.drive = drive;
    this.rig.drive = drive;
    if (this.stage === 'run' && this.stageT > 1.5) {
      this.beatIn -= dt;
      if (this.beatIn <= 0 && !this.obstacles.busy) {
        const nb = nextBeat(this.cosmetic, P.tier);
        this.beatIn = nb ? nb.wait : 2;
        if (nb?.beat === 'glance') this.runner.glance(this.cosmetic.chance(0.5) ? 1 : -1);
        else if (nb?.beat === 'stumble' && this.runner.stumble()) {
          this.rig.addTrauma(0.12);
          this.speed *= 0.94;
          this.sounds.footstep(1, this.track.sectionAt(this.s)?.type === 'bridge' ? 'wood' : 'stone');
        }
      }
    }
    // Stairs: the path grade under the runner (they lean into a climb, sit back on a descent).
    if (this.stage === 'run') {
      const ya = this.track.path.sample(this.s + 0.7, this.cframe).pos.y;
      const yb = this.track.path.sample(this.s - 0.7, this.cframe).pos.y;
      this.runner.slope = (ya - yb) / 1.4;
      // Reaching a flight of steps: a quick check of the stride, eyes to the treads.
      const grade = (this.track.path.sample(this.s + 1.6, this.cframe).pos.y - ya) / 0.9;
      this.stairCool -= dt;
      if (Math.abs(grade) > 0.22 && Math.abs(this.runner.slope) < 0.12 && this.stairCool <= 0) {
        this.runner.catchStep(grade);
        this.stairCool = 2.5;
      }
    } else this.runner.slope = 0;
    // Where the head turns: to the hazard once the fall has landed; now and then to the lens at rest.
    if (this.stage === 'crash') this.runner.lookAt(this.stageT > 0.7 ? this.rig.focus : null, 0.55);
    else if (this.stage === 'setup' || this.stage === 'title') {
      const k = this.worldT % 13;
      this.runner.lookAt(k > 7 && k < 9.5 ? this.rig.camera.position : null, 0.6);
    } else this.runner.lookAt(null);
    this.runner.update(dt, this.speed, rawDt);
    // Round 20 (character agent): the falls' and escapes' forward travel is taken out of the clip
    // and carried by the root, so the root's speed is continuous through the handover at play() and
    // the body never runs ahead of it. The stop mark moves with it.
    const travel = this.runner.takeTravel();
    if (travel !== 0) {
      this.s += travel;
      this.stopAt += travel;
      if (this.stopProf) this.stopProf.s0 += travel;
      this.placeRunner(0);
    }
    // Contact shadow: on the floor under him (it fades by itself as a fall takes him off it).
    this.contact.update(this.runner.root);
    // Braking: the soles scour the floor.
    if (this.stage === 'crash' && this.speed > 1.5) {
      const rp0 = this.runner.root.position;
      this.particles.burst(rp0.clone().setY(rp0.y + 0.03), 1.5 * Math.min(1, this.speed / 8), { spread: 0.35, up: 0.5, speed: 1.2, size: 0.28, life: 0.9, color: DUST, alpha: 0.22, grow: 1.6 });
    }

    // Danger cues follow the multiplier only; they never know where the round ends.
    if (this.stage === 'run' && this.stageT > 1.2) {
      this.dangerIn -= dt;
      if (this.dangerIn <= 0) {
        const cue = nextDangerCue(this.cosmetic, mult);
        this.dangerIn = cue ? cue.wait : 1.5;
        if (cue) this.dangerCue(cue.cue, cue.strength, I);
      }
    }
    if (this.fxMotion !== this.motion) this.applyFxBudget();
    const dangerTarget = this.stage === 'run' ? Math.max(0, (P.heat - 0.35) / 0.65) * 0.55 : 0;
    this.fx.danger += (dangerTarget - this.fx.danger) * (1 - Math.exp(-dt * 2));
    // The fall's grade: cold, but capped so the runner and the hazard stay readable.
    // (FX round 9: at 0.55 the frames of the loss itself were a grey murk; it keeps the mood at two thirds of that.)
    const coldTarget = this.stage === 'crash' ? Math.min(0.36, this.stageT * 0.6) : 0;
    this.fx.cold += (coldTarget - this.fx.cold) * (1 - Math.exp(-rawDt * 3));
    if (this.rev) {
      if (this.worldT >= this.rev.impactAt) this.rev.t += rawDt;
      if (this.rev.t >= this.rev.after || this.stageT >= this.rev.cap) this.reveal();
    }
    const goldTarget = this.stage === 'cashout' ? (this.stageT < 1 + this.epic ? 0.5 + 0.2 * this.epic : 0.3) : 0;
    this.fx.gold += (goldTarget - this.fx.gold) * (1 - Math.exp(-rawDt * 3));
    this.fx.flash *= Math.exp(-rawDt * 6);
    // Cash-out: a sun-flare bloom, bigger and longer for a big escape.
    this.fx.bloom = this.stage === 'cashout' ? (0.2 + 0.3 * this.epic) * Math.exp(-this.stageT * (1.2 - 0.6 * this.epic)) + (this.escape?.bloom ?? 0) * 0.25 * Math.min(1, this.stageT / 0.8) : this.fx.danger * 0.25;

    if (this.gateLand && !this.gateLand.done && this.stageT > 0.9) this.gateLand.done = true;

    // Fade transitions.
    if (this.fading) {
      this.fx.fade += this.fading.dir * rawDt * 3.2;
      if (this.fading.dir === 1 && this.fx.fade >= 1) {
        this.fx.fade = 1;
        this.fading.done?.();
        this.fading = { dir: -1 };
      } else if (this.fading.dir === -1 && this.fx.fade <= 0) {
        this.fx.fade = 0;
        this.fading = null;
      }
    }

    // Camera.
    const rp = this.runner.root.position;
    this.rig.shakeEnabled = this.motion === 'full';
    this.rig.bars = this.cine.bars.height;
    this.rig.motionScale = this.motion === 'full' ? 1 : 0.25;
    // Settled camera moves follow real time on a slow device; QA time-stepping stays deterministic.
    this.rig.wallClock = !this.paused;
    if (this.gapAt !== null && this.worldT >= this.gapAt) {
      this.rig.gap = Math.min(1, this.rig.gap + rawDt * 1.4);
      this.rig.focus.copy(rp);
    }
    // Corners: the lens leads into the bend ahead (Temple Run style), half the turn over the next 6 m.
    if (this.stage === 'run' || this.stage === 'lead' || (this.stage === 'cashout' && this.runOn)) {
      const y0 = this.runner.root.rotation.y;
      const d = this.track.path.sample(this.s + 6).yaw - y0;
      const want = 0.45 * Math.atan2(Math.sin(d), Math.cos(d));
      this.rig.yawLead += (want - this.rig.yawLead) * (1 - Math.exp(-rawDt * 5));
      // FX round 21: where the way is about a second ahead, across his heading line (the look point
      // leans toward it), and how far his hips stand off their running height (a jump, a slide).
      const ahead = this.track.path.sample(this.s + Math.max(8, Math.min(16, this.speed * 1.1)), this.cframeAhead);
      const lat = (ahead.pos.x - rp.x) * Math.cos(y0) - (ahead.pos.z - rp.z) * Math.sin(y0);
      this.rig.aheadLat += (lat - this.rig.aheadLat) * (1 - Math.exp(-rawDt * 4));
      // Camera round 2: room for the shoulder offset. Between walls the lens out at his right
      // shoulder rode 0.8-1.0 m off the right-hand wall, which filled the frame's edge as a huge soft
      // slab (and every stele and pier on that side swept past the glass). Keep it ≥ 1.25 m off a
      // wall on that side: the offset gives way toward the middle of the way, eased (no step at a
      // section's joint).
      const here = this.track.path.sample(this.s, this.cframe);
      const rl = (rp.x - here.pos.x) * Math.cos(here.yaw) - (rp.z - here.pos.z) * Math.sin(here.yaw);
      const sec = this.track.sectionAt(this.s - 2.5);
      const w = sec?.layout.walls ?? 'low';
      const wallR = w === 'low' || w === 'tall' || (w === 'cliff' && !sec?.mirror);
      const room = wallR && this.stage !== 'cashout' ? Math.max(0, PATH_HALF - 1.25 - rl) : 3;
      this.rig.latRoom += (room - this.rig.latRoom) * (1 - Math.exp(-rawDt * 2.5));
      // Camera round 6: over a piece he jumps the chase also looks up a little (see the rig's
      // `overPiece`; the lift itself is the corridor's).
      const over = this.stage === 'run' ? Math.min(1, (this.obstacles.jumpTopAt(this.s - this.lensAlong(), 12) ?? 0) / 0.6) : 0;
      this.rig.overPiece += (over - this.rig.overPiece) * (1 - Math.exp(-rawDt * (over > this.rig.overPiece ? 6 : 2.5)));
      const hips = (this.hipsBone ??= this.runner.body.getObjectByName('hips') ?? null);
      if (hips && this.stage === 'run') {
        this.runner.body.updateWorldMatrix(true, true);
        const hy = this.tmpSubj.setFromMatrixPosition(hips.matrixWorld).y - rp.y;
        this.hipRest = this.hipRest === null ? hy : this.hipRest + (hy - this.hipRest) * (1 - Math.exp(-rawDt * 0.6));
        const d = hy - this.hipRest;
        this.rig.lift = Math.sign(d) * Math.max(0, Math.abs(d) - 0.08);
        // (Camera round 5: his head as posed, for his crown in the frame: see CameraRig.headAt.)
        const head = (this.headBone ??= this.runner.body.getObjectByName('head') ?? null);
        this.rig.headAt = head ? this.headPos.setFromMatrixPosition(head.matrixWorld) : null;
        // Camera round 7 (phone beam slide): how near he is to standing up out of a slide (0..1), from
        // the clip's own progress (read only): he gets up over its last quarter, his head a metre in a
        // third of a second — faster than the output turns after it. The framing makes room for his
        // standing crown before he rises (see CameraRig.standSoon).
        const rn = this.runner as unknown as { current: string; actions: Map<string, THREE.AnimationAction> };
        const sl = rn.current === 'slide' ? rn.actions.get('slide') : undefined;
        const dur = sl?.getClip().duration ?? 0;
        this.rig.standSoon = sl && dur > 0 ? THREE.MathUtils.smoothstep(sl.time / dur, 0.62, 0.79) : 0;
      } else {
        this.rig.lift = 0;
        this.rig.headAt = null;
      }
    } else {
      this.rig.yawLead = 0;
      this.rig.aheadLat = 0;
      this.rig.overPiece = 0;
      this.rig.lift = 0;
      this.rig.headAt = null;
      this.hipRest = null;
    }
    // Round 18 (character audit, win_slide): the celebration clips carry him off the root (the
    // 50x+ slide travels metres along the way, then turns), and a lens framing the root lost him
    // at the frame edge. Once he pulls up, the rig frames the hips (ground height of the root),
    // the offset eased so the sway of a stride never reaches the lens.
    let subject = rp;
    // (Round 20: the crash too, except the chasm, where he goes under: the clips carry him metres
    // off the root, a slam, a trip, a fall onto the stone below.)
    // (Crash round 6: the second chasm too — fall_drop carries him ~2 m on as he drops, as on the ledge,
    // and a lens held on the root lost his legs and hips off the bottom of the frame.)
    if ((this.stage === 'cashout' && !this.runOn) || (this.stage === 'crash' && ((this.crashKind !== 'chasm' && this.crashKind !== 'gate') || this.chasmDrop))) {
      const hips = (this.hipsBone ??= this.runner.body.getObjectByName('hips') ?? null);
      if (hips) {
        // This frame's pose (the bones' world matrices otherwise update only at render).
        this.runner.body.updateWorldMatrix(true, true);
        this.tmpSubj.setFromMatrixPosition(hips.matrixWorld).sub(rp).setY(0);
        // (Round 20: the fall onto the stone takes him 2.75 m below his root: the shot's ground is
        // the trough's floor, or the close-in hung 4 m over him.)
        // (Only once he is down: earlier, the lens sank through the floor still standing behind him.)
        if (this.stage === 'crash' && this.crashKind === 'ledge' && this.ledgeBed && this.rig.closeIn > 0) this.tmpSubj.y = this.ledgeBed.position.y - rp.y;
        if (this.tmpSubj.lengthSq() > 36) this.tmpSubj.setLength(6);
        // The composition follows slowly (the slide's turn swings the hips ~3.5 m in half a
        // second: chasing that flew the lens metres); keepInFrame measures the body at once.
        // (Round 20: a fall carries him metres on in a second — the dive over the drum, the slam —
        // and the slow follow read as the lens backing away from him: it follows those faster.)
        this.subjOff.lerp(this.tmpSubj, 1 - Math.exp(-rawDt * (this.stage === 'crash' ? 14 : 2.2)));
        this.rig.bodyAt = this.bodyPos.copy(rp).add(this.tmpSubj);
        // The limbs as posed, for the frame's margins (the slide's legs reach a metre out).
        if (!this.limbBones) {
          const b = this.runner.body;
          this.limbBones = ['head', 'footL', 'footR', 'forearmL', 'forearmR', 'handL', 'handR'].map((n) => b.getObjectByName(n)).filter((o): o is THREE.Object3D => !!o);
          this.limbPts = this.limbBones.map(() => new THREE.Vector3());
        }
        this.limbBones.forEach((o, i) => this.limbPts[i]!.setFromMatrixPosition(o.matrixWorld));
        this.rig.bodyPts = this.limbPts;
        // Camera round 7 (critic, desktop trip): what pins him — the trip's drum across his calves, the
        // rockfall's block across his shins — is part of the subject: its ends are framed with him,
        // clear of the card and the dock (the drum lay in behind the dock).
        const pin = this.stage === 'crash' ? (this.drumRoll?.mesh ?? this.pinBlock?.mesh ?? null) : null;
        // Camera round 7 (critic, desktop pillar): the fallen pier he ran into is part of the subject
        // too — not the whole of it (it spans the way, and framing all of it stood him back to a fifth
        // of the frame), its top where he met it: a metre and a half of it beside his chest, so it
        // reads beside him on his side of the card, not behind the card.
        const pier = this.stage === 'crash' && this.crashKind === 'pillar' && this.pierTopple && (this.rig.closeIn > 0 || this.rig.revealK > 0.3) ? this.pierTopple.mesh : null;
        this.rig.sideEnd = null;
        if (pier && !pin) {
          const geo = pier.geometry;
          if (!geo.boundingBox) geo.computeBoundingBox();
          const bb = geo.boundingBox!;
          pier.updateMatrixWorld();
          const a = this.pinA.set(0, bb.min.y, 0).applyMatrix4(pier.matrixWorld);
          const b = this.pinB.set(0, bb.max.y, 0).applyMatrix4(pier.matrixWorld);
          const ab = this.pinC.copy(b).sub(a);
          const len = ab.length();
          if (len > 0.5) {
            ab.divideScalar(len);
            const chest = this.tmpV1.setFromMatrixPosition(hips.matrixWorld);
            const t = THREE.MathUtils.clamp(this.tmpV2.copy(chest).sub(a).dot(ab), 0.75, len - 0.75);
            const rad = (Math.max(bb.max.x - bb.min.x, bb.max.z - bb.min.z) / 2) * this.tmpV2.setFromMatrixScale(pier.matrixWorld).x;
            const pts = this.pinPts;
            const n = this.limbPts.length;
            while (pts.length < n + 2) pts.push(new THREE.Vector3());
            pts.length = n + 2;
            this.limbPts.forEach((v, i) => pts[i]!.copy(v));
            for (const [i, dt] of [[0, -0.75], [1, 0.75]] as const) pts[n + i]!.copy(a).addScaledVector(ab, t + dt).y += rad;
            // Camera round 8 (critic, desktop pillar in world 7: with the card up the pier read as a dark
            // mass on the right, partly behind the card): its head — the end that struck the floor and
            // broke — is part of the subject too, and the result shot stands him on the side of the card
            // that has it outward of him (see CameraRig.sideEnd): him, and the pier running out past
            // him to its broken end, on the free side; its foot behind the card if anything.
            // (Landscape only: there the card stands beside him. A phone frames him under the card.)
            if (len - t > 1.0 && this.rig.camera.aspect > 1.15) {
              pts.push((this.pinEnd ??= new THREE.Vector3()).copy(a).addScaledVector(ab, len - 0.35));
              pts[n + 2]!.y += rad;
              this.rig.sideEnd = pts[n + 2]!;
            }
            this.rig.bodyPts = pts;
          }
        }
        if (pin) {
          const b = this.pinBox.setFromObject(pin);
          if (!b.isEmpty()) {
            const pts = this.pinPts;
            while (pts.length < this.limbPts.length + 4) pts.push(new THREE.Vector3());
            pts.length = this.limbPts.length + 4;
            this.limbPts.forEach((v, i) => pts[i]!.copy(v));
            const y = (b.min.y + b.max.y) / 2;
            const n = this.limbPts.length;
            pts[n]!.set(b.min.x, y, b.min.z);
            pts[n + 1]!.set(b.max.x, y, b.min.z);
            pts[n + 2]!.set(b.min.x, y, b.max.z);
            pts[n + 3]!.set(b.max.x, y, b.max.z);
            this.rig.bodyPts = pts;
          }
        }
        // World round 26: once he is down in a rockfall (a second in), the falling rocks keep out of his
        // body (one came to rest through his head and shoulders). Not before: the side hit's stone strikes him.
        if (this.stage === 'crash' && this.crashKind === 'rockfall' && this.crashClock > 1.0) {
          const head = this.limbBones.find((o) => o.name === 'head');
          if (this.debris.keepOut.length === 0) for (let k = 0; k < 7; k++) this.debris.keepOut.push({ c: new THREE.Vector3(), r: 0 });
          const ko = this.debris.keepOut;
          ko[0]!.c.setFromMatrixPosition(hips.matrixWorld);
          ko[0]!.r = 0.32;
          if (head) ko[1]!.c.setFromMatrixPosition(head.matrixWorld);
          else ko[1]!.c.copy(ko[0]!.c);
          ko[1]!.r = 0.28;
          ko[2]!.c.lerpVectors(ko[0]!.c, ko[1]!.c, 0.5);
          ko[2]!.r = 0.32;
          // FX round 9 (coordinator, a rockfall's end shot in world 3: pale planes over his legs): and out of the
          // way between the lens and him. A block off a wall came to rest beside him, a metre or two from the lens,
          // and stood across half the frame. A corridor as wide as the view is there (the figure's part of it, on
          // landscape), with room for a block's corners past the radius the stones are held to be. Grown over
          // most of a second, so what is in the way already rolls aside.
          const cam = this.rig.camera;
          const clear = THREE.MathUtils.smoothstep(this.crashClock, 1.0, 1.9);
          const across = Math.min(0.45, Math.tan((cam.fov * Math.PI) / 360) * cam.aspect);
          const far = cam.position.distanceTo(ko[0]!.c);
          for (let k = 0; k < 4; k++) {
            const u = k * 0.19;
            ko[3 + k]!.c.lerpVectors(cam.position, ko[0]!.c, u);
            ko[3 + k]!.r = (0.6 + u * far * across) * clear;
          }
        } else if (this.debris.keepOut.length) this.debris.keepOut.length = 0;
      }
      subject = this.subjPos.copy(rp).add(this.subjOff);
      if (this.sink) subject.y += this.sink.depth;
    } else {
      this.subjOff.set(0, 0, 0);
      this.rig.bodyAt = null;
      this.rig.bodyPts = null;
      this.rig.sideEnd = null;
      if (this.debris.keepOut.length) this.debris.keepOut.length = 0;
      // (Crash round 6: the lens stays at the lip while the water takes him on down.)
      if (this.sink) subject = this.subjPos.copy(rp).setY(rp.y + this.sink.depth);
    }
    // FX round 21: in the fall into the water the clip carries him off the root (which stays at the
    // lip): the rig frames his body there once the card is up.
    this.rig.gapBody = null;
    if (this.stage === 'crash' && this.crashKind === 'chasm') {
      const hips = (this.hipsBone ??= this.runner.body.getObjectByName('hips') ?? null);
      if (hips) {
        this.runner.body.updateWorldMatrix(true, true);
        this.rig.gapBody = this.gapBodyPos.setFromMatrixPosition(hips.matrixWorld);
        // Where he went in: his hips' ground position as they first reach the water (until the
        // splash itself sets it).
        if (!this.splashAt && this.gapBodyPos.y < WATER_Y + 0.4) this.splashAt = this.gapBodyPos.clone().setY(WATER_Y);
      }
    }
    this.rig.gapLip = this.stage === 'crash' && this.crashKind === 'chasm' ? this.chasmLip : null;
    // Camera round 3 (coordinator): the held shot's subject. Long after the splash the water where he
    // went under still stirs — a soft ring and a few bubbles every 1.4 s — so the eye has a place.
    if (this.rig.gapLip && this.splashAt && this.worldT >= this.rippleAt) {
      this.rippleAt = this.worldT + 1.4;
      this.water.splash(this.splashAt.x, this.splashAt.z, 0.2);
      this.rippleBubbles(this.splashAt);
    }
    this.rig.gapSplash = this.rig.gapLip ? this.splashAt : null;
    // Camera round 6: the ledge's broken edge, for the rig's hold over it (see CameraRig.pitHold).
    this.rig.pitLip = this.stage === 'crash' && this.crashKind === 'ledge' && this.ledgeDown && this.ledgeBed ? this.ledgeLip(this.ledgeBed) : null;
    this.rig.pitSettled = this.ledgeSettled();
    this.placeLedgeShaft();
    this.debrisCrane(rawDt);
    this.rig.realDt = rawDt;
    // Round 20 (coordinator): the escape's orbit ends in front of his face (the clip turns him).
    {
      // (Across his shoulders, left to right, turned a quarter about the vertical: the bones' own
      // axes are not the body's.)
      const sl = (this.shoulderL ??= this.runner.body.getObjectByName('shoulderL') ?? null);
      const sr = (this.shoulderR ??= this.runner.body.getObjectByName('shoulderR') ?? null);
      this.rig.bodyFwdOk = false;
      if (sl && sr && this.stage === 'cashout' && !this.runOn) {
        const ac = sr.getWorldPosition(this.tmpV1).sub(sl.getWorldPosition(this.tmpV2));
        // (The rig's shoulderL stands on his right as he faces: measured on the run, his back to the lens.)
        this.rig.bodyFwd.set(-ac.z, 0, ac.x);
        if (this.rig.bodyFwd.lengthSq() > 1e-4) {
          this.rig.bodyFwd.normalize();
          this.rig.bodyFwdOk = true;
        }
      }
    }
    // Round 20 (coordinator): the chase closes in through the escape's run-on and braking.
    if (this.stage === 'cashout') {
      // (Round 20, coordinator: from the cash-out itself, over its first 0.6 s — over the whole run-on
      // he stayed small and from behind for two seconds.)
      const want = Math.min(1, this.stageT / 0.6);
      this.rig.escapeIn += (want - this.rig.escapeIn) * (1 - Math.exp(-rawDt * 4));
    } else this.rig.escapeIn = 0;
    // (Either way the hold ends: its time after the impact, or its cap.)
    // (The escape only: on a crash the early pan swung the close-in off him, read as a retreat.)
    // (Camera round 8, critic, desktop ledge in world 3: as the card came up he lay where it lands,
    // his hand on its edge, until the pan beside it had settled. The ledge's hold is still — no
    // close-in to swing off him — so once it is chosen the pan starts 0.8 s ahead of the card, and he
    // is beside it as it lands.)
    const ledgeHeld = this.stage === 'crash' && this.crashKind === 'ledge' && this.rig.pitChosen;
    // (FX round 9: the pillar too. Its card came up square over him.)
    const pierHeld = this.stage === 'crash' && this.crashKind === 'pillar' && this.rig.closeIn > 0;
    const lead = ledgeHeld || pierHeld ? 0.8 : 0.5;
    this.rig.revealSoon = !!this.rev && (this.stage === 'cashout' || ledgeHeld || pierHeld) && ((this.worldT >= this.rev.impactAt && this.rev.t >= this.rev.after - lead) || this.stageT >= this.rev.cap - lead);
    this.rig.update(rawDt * (this.stage === 'crash' || this.stage === 'cashout' ? Math.max(this.timeScale, 0.55) : 1), subject, this.runner.root.rotation.y, this.stage === 'run' || (this.stage === 'cashout' && this.runOn) ? I : 0);
    const cam = this.rig.camera;
    // (The ceiling and the guard run inside rig.update, before its output spring: see preOutput.)
    if (this.debugPin) {
      const d = this.debugPin;
      const ry = this.runner.root.rotation.y;
      const fx = -Math.sin(ry);
      const fz = -Math.cos(ry);
      cam.position.set(rp.x + fx * d.along + Math.cos(ry) * d.lat, rp.y + d.up, rp.z + fz * d.along - Math.sin(ry) * d.lat);
      // (QA: lookAlong/lookLat aim the pinned lens away from him, e.g. over the water.)
      const la = d.lookAlong ?? 0;
      const ll = d.lookLat ?? 0;
      cam.lookAt(rp.x + fx * la + Math.cos(ry) * ll, rp.y + d.lookUp, rp.z + fz * la - Math.sin(ry) * ll);
      cam.fov = d.fov;
      cam.updateProjectionMatrix();
    }

    // The sky and its sun turn slowly with the route (a few degrees a second at most), so the sun
    // stays ahead in the chase frame through the bends; outside the run they snap.
    const ry = this.runner.root.rotation.y;
    // Hold the sun ~30° off the route's axis on a wide screen (walls on its side throw their
    // shadows diagonally across the causeway, as in the references), nearer the axis on a tall one.
    // (Camera round 5, coordinator, world 3: the phone title's high pass looks straight down the way,
    // and with the sun 6° off its axis the karst backlit beside the sun filled its sky band as one flat
    // grey shape. On a tall screen the title holds the sun ~33° off the axis, as a wide screen nearly
    // does: the range is low there, the sky open. Out of the title the sky eases back over the setup
    // while the lens comes down — a new world still snaps it.)
    const titleSky = this.stage === 'title' && cam.aspect < 1;
    let dy = ry + (titleSky ? -0.57 : cam.aspect < 1 ? -0.1 : -0.3) - this.skyYaw;
    dy -= Math.round(dy / (2 * Math.PI)) * 2 * Math.PI;
    const follow = this.stage === 'title' || (this.stage === 'setup' && Math.abs(dy) > 0.6) ? 1 : this.stage === 'setup' ? 1 - Math.exp(-rawDt * 1.5) : 1 - Math.exp(-rawDt * 0.14);
    this.skyYaw += dy * follow;
    this.sunDir.copy(this.sunBase).applyAxisAngle(UP, this.skyYaw);
    this.scene.backgroundRotation.y = this.skyYaw;
    this.scene.environmentRotation.y = this.skyYaw;
    this.water.setSun(this.sunDir, this.skyYaw);
    setAtmosphereSun(this.sunDir);
    this.applyLook();
    setAtmosphereMist(this.worldT, this.mistAmount * (this.lookApplied?.mist ?? 1), this.scene.fog as THREE.FogExp2 | undefined);
    // Sun follows the runner so its shadow box stays tight: centred ahead (where the long shadows
    // fall toward the lens), snapped to whole shadow texels across the light.
    const ext = this.shadowExtent;
    const sh = this.tmpHead.set(-Math.sin(ry), 0, -Math.cos(ry)).multiplyScalar(ext * 0.45).add(rp);
    const texel = (2 * ext) / this.sun.shadow.mapSize.x;
    const su = SHADOW_U.crossVectors(this.sunDir, UP).normalize();
    const sv = SHADOW_V.crossVectors(su, this.sunDir);
    const cu = su.dot(sh);
    const cv = sv.dot(sh);
    sh.addScaledVector(su, Math.round(cu / texel) * texel - cu).addScaledVector(sv, Math.round(cv / texel) * texel - cv);
    this.fill.target.position.copy(rp);
    this.fill.position.set(rp.x - this.sunDir.x * 10, rp.y + 7, rp.z - this.sunDir.z * 10);
    this.sun.target.position.copy(sh);
    this.sun.position.copy(sh).addScaledVector(this.sunDir, 55);
    // Overcast (storm): no disc, and post's shafts and flare (which follow the disc) see it behind the lens.
    this.sunDisc.position.copy(cam.position).addScaledVector(this.sunDir, this.sunDisc.visible ? 900 : -900);
    this.sunDisc.lookAt(cam.position);

    wind.uTime.value = this.worldT;
    // Round 11 crescendo: the world's mood follows the run (src/world/mood.ts; presentation only),
    // driven by the progression's heat (the same model as the grade, camera, cues and score).
    setWorldDrive(this.stage === 'run' || this.stage === 'crash' || this.stage === 'cashout' ? this.prog.heat : 0);
    const mood = stepMood(dt, I);
    this.applyMood(mood.drive, mood.gust);
    this.stageFill(rawDt, cam);
    // Round 13: in a low, warm sun the runner wears a faint gold rim (the escape's rim, at a sliver of
    // its strength), so his silhouette lifts off the stone; none in the flat light of morning or storm.
    // The escape sets its own, stronger rim.
    if (this.stage !== 'cashout') {
      const ln = this.lookApplied?.name;
      this.cine.rimLevelTarget = ln === 'golden' ? 0.16 : ln === 'afternoon' ? 0.1 : 0;
    }
    this.water.update(this.worldT, cam);
    // The causeway's line for the water's shallow shelf (submerged footings): 16 points around him.
    {
      const pts: { x: number; z: number }[] = [];
      const s0 = Math.max(this.track.path.length > 0 ? this.s - 30 : 0, -40);
      for (let i = 0; i < 16; i++) {
        const f = this.track.path.sample(Math.max(0, s0 + i * 6), this.cframe);
        pts.push({ x: f.pos.x, z: f.pos.z });
      }
      this.water.setPath(pts);
    }
    this.track.tick(this.worldT, this.s);
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]!.at <= this.worldT) {
        const q = this.queue.splice(i, 1)[0]!;
        q.fn();
      }
    }
    this.crashClock += dt;
    this.debris.update(dt);
    if (this.drumRoll) this.rollDrum(dt);
    if (this.pierTopple) {
      // Over its edge, accelerating (θ ∝ t²) from its 7° lean to flat at T, a 2.5° rebound, then still.
      const P = this.pierTopple;
      P.t += dt;
      const u = Math.min(1, P.t / P.T);
      const after = Math.max(0, P.t - P.T);
      const th = 0.12 + (Math.PI / 2 - 0.12) * u * u - (after > 0 ? 0.045 * Math.sin(Math.min(1, after / 0.22) * Math.PI) : 0);
      this.toppleQ.setFromAxisAngle(P.axis, th);
      P.mesh.quaternion.copy(P.q0).premultiply(this.toppleQ);
      P.mesh.position.copy(this.rollV.copy(P.base).sub(P.pivot).applyQuaternion(this.toppleQ).add(P.pivot));
    }
    if (this.pinBlock) {
      // Free fall onto his shins, a 2 cm settle, then still.
      const P = this.pinBlock;
      P.t += dt;
      if (P.t >= 0) {
        P.mesh.visible = true;
        const u = Math.min(P.t, P.T);
        const after = Math.max(0, P.t - P.T);
        P.mesh.position.copy(P.rest);
        P.mesh.position.y += P.fall - 4.9 * u * u - (after > 0 ? 0.02 * Math.sin(Math.min(1, after / 0.2) * Math.PI) : 0);
      }
    }
    if (this.sink) {
      // In the water: on down, the speed taken up over 0.2 s (no step in the root's motion) and the
      // water taking it off again (τ 0.35 s), ~1.6 m in all.
      const S = this.sink;
      S.t += dt;
      S.at = 6 * Math.min(1, S.t / 0.2) * Math.exp(-S.t / 0.35);
      S.depth += S.at * dt;
      if (S.t >= S.hideAt && this.runner.root.visible) this.runner.root.visible = false;
    }
    this.particles.update(dt);
    this.spray.update(dt, cam.aspect);
    this.grit.update(dt, cam.aspect);
    if (this.stage === 'cashout') this.cine.pool.place(rp, 1.5 + (this.escape?.g ?? 0));
    this.figureForDust(cam, rp);
    this.cine.update(dt, rawDt, cam, this.sunDir, this.worldT, this.renderer.domElement.height / (2 * Math.tan((cam.fov * Math.PI) / 360)));
    // Tension ramp (grade, vignette, dust in the air): from the live multiplier only, while running;
    // it eases back once the round settles (the fall's cold and the escape's gold take over).
    // The grade follows the progression's heat; a tier's step arrives within a frame or two.
    const tensionTarget = this.stage === 'run' ? this.prog.heat : 0;
    this.tension += (tensionTarget - this.tension) * (1 - Math.exp(-rawDt * (this.stage === 'run' ? (tensionTarget > this.tension ? 8 : 1.5) : 0.8)));
    this.motes.update(this.worldT, cam, this.renderer.domElement.height / (2 * Math.tan((cam.fov * Math.PI) / 360)), (1 + 1.3 * this.tension) * (1 + 1.2 * worldMood.drive + 1.5 * worldMood.gust), this.sunDir);
    this.ambient.update(this.worldT, cam);
    this.forestLife(rawDt);

    // Keep the runner sharp in the blur: the protected ellipse spans boots to crown. (It used to sit
    // on the chest, so the legs were blurred and their dark taps smeared across the bright floor
    // beside them: a hard-edged grey patch right of the legs.)
    const feet = this.tmpChest.copy(rp).project(cam); // perf: no per-frame alloc
    const head = this.tmpHead.copy(rp).setY(rp.y + 1.85).project(cam);
    const halfY = Math.min(0.9, Math.max(0.06, (Math.abs(head.y - feet.y) * 0.25 * 1.12) / 0.75));
    const speedBlur = this.motion === 'reduced' ? 0 : Math.min(1, Math.max(0, (this.speed - 4) / 10));
    this.post.apply({
      speed: speedBlur,
      runnerScreen: this.tmpScreen.set((feet.x + head.x) * 0.25 + 0.5, (feet.y + head.y) * 0.25 + 0.5),
      runnerSize: this.tmpSize.set((halfY * 0.45) / cam.aspect, halfY),
      motion: this.motion === 'reduced' ? 0 : 1,
      dt: rawDt,
      time: this.worldT,
      danger: this.fx.danger,
      cold: this.fx.cold,
      gold: this.fx.gold,
      flash: this.fx.flash,
      glow: this.tierGlow * this.tierGlow,
      fade: this.fx.fade,
      bloomBoost: this.fx.bloom,
      tension: this.tension,
    });
    this.sounds.run(I, this.stage === 'run', this.speed);
    if (!render) return;
    this.renderer.info.reset();
    this.lean.update();
    this.post.render(rawDt);
    this.govern(t0);
  }

  // perf: the render scale first, then the tier (see FrameGovernor); never in the fall's or the escape's shot.
  readonly governor = new FrameGovernor('low', autoCeiling(isMobile()));
  private probe: GpuProbe | null = null;
  /** The last frame's real interval (s), before the presentation clamps it. */
  private interval = 0;
  private tension = 0;
  private lastRunTier = 0;
  private rushAcc = 0;
  private tmpRush = new THREE.Vector3();
  private govern(t0: number) {
    if (!this.autoQuality || this.paused) return;
    this.probe ??= new GpuProbe(this.renderer.getContext() as WebGL2RenderingContext);
    this.probe.mark(t0);
    const moment = this.stage === 'crash' || this.stage === 'cashout' || this.fading ? 'shot' : this.stage === 'title' || this.stage === 'setup' ? 'quiet' : 'run';
    const act = this.governor.sample(this.interval * 1000, this.probe.take(), moment);
    if (act === 'scale') this.resize();
    else if (act) {
      this.applyQuality(this.governor.tier, false);
      this.onAutoTier(this.governor.tier, act === 'down');
    }
  }

  /**
   * The interface's room for the cinematic bars: `freePx` of the frame's top is clear above the top
   * bar's first line (`heightPx` tall). Each bar keeps 4 px off that line; under 8 px of room there
   * are no bars at all (a sliver reads as a glitch, not a frame).
   */
  setLetterboxRoom(freePx: number, heightPx: number): void {
    const px = freePx - 4;
    this.cine.bars.cap = heightPx > 0 && Number.isFinite(px) ? (px < 8 ? 0 : px / heightPx) : 1;
  }

  /**
   * For QA and screenshots on slow (software) GPUs: advance presentation time in
   * fixed steps without drawing, on a virtual round clock, then draw once.
   */
  debugStep(seconds: number, fps = 30): void {
    this.paused = true;
    const n = Math.round(seconds * fps);
    for (let i = 0; i < n; i++) {
      this.virtualNow += 1000 / fps;
      this.frame(1 / fps, i === n - 1);
    }
  }
  virtualNow = 0;
  paused = false;

  /** For QA: jump the runner along the route to exercise generation. */
  debugAdvance(metres: number): void {
    this.s += metres;
    this.track.update(this.s, 0.5);
  }

  /**
   * Camera round 7 (QA): the camera as built at the start of a check's case (call right after a new
   * world), whatever the cases before it left behind — the rig (see CameraRig.qaReset) and the game's
   * own camera wiring (the duck, the ceiling, the guard, the crane, the subject's offset, the world's
   * clock) — and the rig's hold searches stepped a fixed amount a frame (`steps`; 0 for play's time
   * slices).
   */
  debugCameraReset(steps = 40): void {
    this.duckT = this.duckDepth = 0;
    this.ceilT = this.ceilWant = this.ceilDrop = 0;
    this.guardK = this.guardV = 0;
    this.craneK = 0;
    this.hipRest = null;
    this.subjOff.set(0, 0, 0);
    this.holdStamp = -1;
    this.holdMeshes.length = 0;
    this.holdFrozen = null;
    this.rippleSeed = 1;
    // (And the world's clock from zero: events are timed against it, and a frame's rounding at a
    // larger value moved one by a frame depending on how long the page had run.)
    this.worldT = 0;
    this.rig.qaSteps = steps;
    const f = this.track.path.sample(this.s);
    this.rig.qaReset(f.pos, f.yaw);
  }

  /** QA: the nearest mesh under each screen point ([x, y] in 0..1 from the top left), with its material. */
  /** QA: place a set piece ahead now (log, beam, pillar, blocks, boulder, tile, rocks); and the counts so far. */
  debugObstacle(kind?: string): { placed: boolean; fired: Record<string, number> } {
    const placed = kind ? this.obstacles.force(kind as Parameters<ObstacleDirector['force']>[0]) : false;
    return { placed, fired: { ...this.obstacles.fired } };
  }

  debugPick(pts: [number, number][]): { name: string; mat: string; dist: number }[] {
    const rc = new THREE.Raycaster();
    const out: { name: string; mat: string; dist: number }[] = [];
    this.scene.updateMatrixWorld(true);
    for (const [x, y] of pts) {
      rc.setFromCamera(new THREE.Vector2(x * 2 - 1, 1 - y * 2), this.rig.camera);
      const hit = rc.intersectObject(this.scene, true).find((h) => (h.object as THREE.Mesh).isMesh && h.object.visible);
      const m = hit?.object as THREE.Mesh | undefined;
      const mat = m ? (Array.isArray(m.material) ? m.material[0] : m.material) : null;
      out.push({ name: m ? `${m.parent?.name ?? ''}/${m.name}` : '(sky)', mat: mat ? `${mat.type}:${mat.name}` : '', dist: hit ? +hit.distance.toFixed(1) : -1 });
    }
    return out;
  }

  /** Triangles by mesh name, split into what the camera sees and what it does not. */
  debugTriangles() {
    const cam = this.rig.camera;
    cam.updateMatrixWorld();
    const fr = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    const out: Record<string, { visible: number; hidden: number; shadow: number }> = {};
    this.scene.updateMatrixWorld(true);
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || !m.geometry.index) return;
      let tris = m.geometry.index.count / 3;
      if ((m as THREE.InstancedMesh).isInstancedMesh) tris *= (m as THREE.InstancedMesh).count;
      const key = m.name.split(':')[0]!.split('|').join('.') || 'anon';
      out[key] ??= { visible: 0, hidden: 0, shadow: 0 };
      if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
      const sph = m.geometry.boundingSphere!.clone().applyMatrix4(m.matrixWorld);
      const vis = !m.frustumCulled || fr.intersectsSphere(sph);
      out[key]![vis ? 'visible' : 'hidden'] += tris;
      if (m.castShadow) out[key]!.shadow += tris;
    });
    return out;
  }

  /**
   * QA (tools/framing-check.mjs): where the runner sits in the current frame and what stands between
   * the lens and him. Boots, knees, hips, chest and head are projected (view offset included) and
   * each sight line from the lens is raycast against the whole scene; leaf cards are counted apart
   * (their cut-out alpha lets most of the view through).
   */
  /**
   * Round 18: the crown of a splash: droplets thrown from a ring round the entry point, outward and
   * up, falling back under gravity (cosmetic RNG). `k` scales it (1 = a body going in).
   */
  /** World round 26: seconds since the fall began (game time). */
  private crashClock = 0;
  /** Plain dressed stone for the ledge's trough (floor or wall), made once each. */
  private troughMats = new Map<string, THREE.Material>();
  /** perf: what the scene does not hold at load but a round can bring on: a piece of each material, and the materials made for a fall. */
  private logShadow: THREE.Material | null = null;
  private rehearsalCast(): THREE.Mesh[] {
    const { kit } = this;
    const cast: THREE.Mesh[] = [];
    const add = (geo: THREE.BufferGeometry | undefined, m: THREE.Material | undefined) => {
      if (geo && m) cast.push(new THREE.Mesh(geo, m));
    };
    const seen = new Set<string>();
    for (const [piece, geo] of kit.geo) {
      const key = kit.matOf.get(piece) ?? '';
      if (seen.has(key)) continue;
      seen.add(key);
      add(geo, kit.mat.get(key));
    }
    for (const piece of ['floor_0', 'wall_mid_0', 'wall_tall_0', 'debris_0', 'rubble_0', 'pillar_0']) {
      add(kit.geo.get(piece), this.pierMaterial(piece, true));
      add(kit.geo.get(piece), this.pierMaterial(piece));
    }
    for (const m of [this.troughMat('floor'), this.troughMat('wall'), this.troughBack(), this.crackMat]) add(this.crackGeo, m);
    // (The jumped log's own shadow: each log lets go of its material, and the program with it, unless one is kept.)
    const log = kit.geo.get('log_fallen_0');
    if (log) {
      add(log, kit.mat.get(kit.matOf.get('log_fallen_0') ?? ''));
      this.logShadow ??= lensKeepDepth({ value: 1 }, new THREE.Vector2());
      cast[cast.length - 1]!.customDepthMaterial = this.logShadow;
    }
    cast.push(...this.track.landmarks.rehearsal());
    return cast;
  }

  private troughBack(): THREE.Material {
    let m = this.troughMats.get('back');
    if (!m) this.troughMats.set('back', (m = new THREE.MeshStandardMaterial({ color: 0x2a2019, roughness: 1, metalness: 0 })));
    return m;
  }

  private troughMat(kind: 'floor' | 'wall'): THREE.Material {
    let m = this.troughMats.get(kind);
    if (m) return m;
    m = new THREE.MeshStandardMaterial({ color: kind === 'floor' ? 0x6f6352 : 0x62574a, roughness: 0.92, metalness: 0 });
    // (The undercroft's fill: see LEDGE_FILL.)
    (m as THREE.MeshStandardMaterial).emissive.copy((m as THREE.MeshStandardMaterial).color).multiplyScalar(LEDGE_FILL);
    ensureDetailMap();
    patchWetStone(m, false, false, 1.0);
    this.troughMats.set(kind, m);
    return m;
  }
  /** Round 20: the causeway's lower course, revealed under a ledge cave-in (cleared with the world). */
  private ledgeBed: THREE.Object3D | null = null;
  /** Round 20: the ledge's warning cracks (dark strips on the slabs, cleared as they go). */
  private ledgeCracks = new THREE.Group();
  private crackGeo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
  private crackMat = new THREE.MeshBasicMaterial({ color: 0x0b0806, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, fog: true });
  /** The ledge's floor has given under him (he runs on over it until then). */
  private ledgeDown = false;
  /** Camera round 8: when he landed on the ledge's stone (world clock), or null. */
  private ledgeLandAt: number | null = null;
  /** Camera round 8: the ledge's shaft of sun, until and once it is set down (see placeLedgeShaft). */
  private ledgeShaft: { at: number; body: THREE.Vector3; fwd: THREE.Vector3; dir: THREE.Vector3; foot: THREE.Vector3 | null } | null = null;
  private settlePrev = new WeakMap<THREE.Object3D, { p: THREE.Vector3; q: THREE.Quaternion }>();
  private settlePrevT = 0;

  /**
   * Camera round 8: the ledge's trough has settled round him — the slabs and the big fragments that
   * fell with him at rest (their pose a frame ago, at under 0.3 m/s and 0.5 rad/s), or LEDGE_SETTLE_MAX
   * after he landed whatever still moves — for the lens's hold search (see CameraRig.pitSettled).
   * Only the pieces the hold's sight lines see (meshHit's, ≥ ~0.7 m across).
   */
  private ledgeSettled(): boolean {
    if (!this.rig.pitLip || this.ledgeLandAt === null || this.rig.closeIn <= 0) return false;
    const t = this.worldT - this.ledgeLandAt;
    if (t >= LEDGE_SETTLE_MAX) return true;
    const dt = this.worldT - this.settlePrevT;
    this.settlePrevT = this.worldT;
    let moving = false;
    for (const o of this.debris.root.children) {
      const m = o as THREE.Mesh;
      if (!m.isMesh || !m.geometry) continue;
      if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
      if (m.geometry.boundingSphere!.radius * Math.max(m.scale.x, m.scale.y, m.scale.z) < 0.35) continue;
      const prev = this.settlePrev.get(m);
      if (!prev) {
        this.settlePrev.set(m, { p: m.position.clone(), q: m.quaternion.clone() });
        moving = true;
        continue;
      }
      if (dt <= 1e-5 || prev.p.distanceTo(m.position) > 0.3 * dt || prev.q.angleTo(m.quaternion) > 0.5 * dt) moving = true;
      prev.p.copy(m.position);
      prev.q.copy(m.quaternion);
    }
    return t >= LEDGE_SETTLE_MIN && !moving;
  }

  /**
   * Camera round 8: the ledge's shaft of sun, set down once the hold is chosen (or, failing that,
   * LEDGE_SHAFT_LATE after he landed, from where the lens is): its foot on the trough's floor 0.75 m
   * beyond the farthest of him (head, hands, feet, hips) along the lens's level view, inside the open
   * part of the trough. Seen from the hold (behind and over him), a shaft standing there rises from
   * beyond him up the frame: it lights the stone round him, not across his torso.
   */
  private placeLedgeShaft(): void {
    const S = this.ledgeShaft;
    if (!S || S.foot || this.stage !== 'crash' || !this.ledgeBed) return;
    const chosen = this.rig.pitChosen;
    if (!chosen && this.worldT - S.at < LEDGE_SHAFT_LATE) return;
    const view = this.tmpV1;
    if (chosen) view.copy(this.rig.pitView);
    else this.rig.camera.getWorldDirection(view).setY(0);
    if (view.lengthSq() < 1e-6) view.copy(S.fwd);
    view.normalize();
    const hips = (this.hipsBone ??= this.runner.body.getObjectByName('hips') ?? null);
    const c = this.tmpV2.copy(S.body);
    if (hips) c.setFromMatrixPosition(hips.matrixWorld).setY(S.body.y);
    let reach = 0;
    for (const b of this.rig.bodyPts ?? []) reach = Math.max(reach, this.tmpV3.copy(b).sub(c).dot(view));
    const foot = c.clone().addScaledVector(view, reach + 0.75);
    // (Inside the open part of the trough: see corridor's ledge floor.)
    const L = this.ledgeBed;
    const lp = L.worldToLocal(this.tmpLedge.copy(foot));
    const [w, len] = this.ledgeDims;
    lp.x = THREE.MathUtils.clamp(lp.x, -w / 2 + 0.7, w / 2 - 0.7);
    lp.z = THREE.MathUtils.clamp(lp.z, -len / 2 + 0.7, len / 2 - 2.4);
    foot.copy(L.localToWorld(lp)).setY(S.body.y);
    S.foot = foot;
    this.cine.beams.add(foot, S.dir, 1.3, 1, 9);
    this.cine.beams.add(foot.clone().addScaledVector(view, 0.25), S.dir, 0.8, 0.8, 9);
  }
  private placeLedgeBed(h: { pos: THREE.Vector3; yaw: number; fwd: THREE.Vector3 }, y: number, len: number): void {
    if (this.ledgeBed) this.scene.remove(this.ledgeBed);
    // (Round 20: plain dressed stone with the world's photoscan detail normals, world-projected.
    // The kit's atlases are sheets of separate bakes: box faces mapped to them read as a mosaic.)
    const mat = this.troughMat('wall');
    // A dry stone trough under the causeway: the course he lands on (below the waterline, so the
    // water is kept out of its footprint) and its two side walls up to the floor.
    const g = new THREE.Group();
    g.name = 'ledgeBed';
    const W = 2 * LEDGE_HALF;
    const depth = h.pos.y - y;
    const floorMat = this.troughMat('floor');
    // (Wider than the floor: it runs under the walls, whose faces are set back from their
    // footprint, so no seam opens onto the sky below.)
    const bedM = new THREE.Mesh(boxAtDensity(W + 3.2, 0.6, len + 3.2, 4.2), floorMat);
    bedM.position.set(0, -0.36, 0);
    bedM.receiveShadow = true;
    g.add(bedM);
    // Round 20 (coordinator): a collapsed undercroft, not a box. Its walls are the world's own
    // masonry courses (wall_mid pieces, their moss turned to stone as on the pier), its floor the
    // causeway's dressed slabs; moss in the corners, ferns at the wall feet, roots and vines hanging
    // in from the top edge, rubble along the walls.
    const rng = this.cosmetic;
    const put = (piece: string, x: number, y0: number, z: number, rotY: number, sx: number, sy: number, sz: number, matKey?: 'stone') => {
      const geo = this.kit.geo.get(piece);
      if (!geo) return null;
      if (!geo.boundingBox) geo.computeBoundingBox();
      const m = matKey ? this.pierMaterial(piece, true) : this.kit.mat.get(this.kit.matOf.get(piece) ?? '');
      if (!m) return null;
      const o = new THREE.Mesh(geo, m);
      o.scale.set(sx, sy, sz);
      o.rotation.y = rotY;
      // (Centred on its footprint: the kit's pieces are not built about their middle.)
      const bb = geo.boundingBox!;
      const cx = ((bb.max.x + bb.min.x) / 2) * sx;
      const cz = ((bb.max.z + bb.min.z) / 2) * sz;
      const cs = Math.cos(rotY);
      const sn = Math.sin(rotY);
      o.position.set(x - (cx * cs + cz * sn), y0, z - (-cx * sn + cz * cs));
      o.castShadow = true;
      o.receiveShadow = true;
      g.add(o);
      return o;
    };
    // Floor: rows of dressed slabs, their tops at the bed.
    {
      const sd0 = 3.98;
      const n = Math.ceil(len / sd0);
      for (let k = 0; k < n; k++) put(rng.pick(['floor_0', 'floor_1', 'floor_2']), 0, 0, -len / 2 + ((k + 0.5) * len) / n, rng.chance(0.5) ? 0 : Math.PI, (W + 0.8) / 4.36, 1, len / (n * sd0), 'stone');
    }
    // Side walls: courses of masonry from the bed up to the way above.
    const wy = (depth + 0.4) / 3.0;
    // World round 26 (the owner: the pit's walls a grid of identical jutting blocks): each stretch a
    // different masonry piece — the mid walls, and the tall walls squeezed to the pit's depth (their
    // courses run thinner) — at its own height, a little off square, so no course lines up with the
    // next stretch's.
    const WALLS = ['wall_mid_0', 'wall_mid_1', 'wall_tall_0', 'wall_tall_1'];
    for (const sd of [-1, 1]) {
      const n = Math.ceil(len / 4.5);
      for (let k = 0; k < n; k++) {
        const piece = rng.pick(WALLS);
        const geo = this.kit.geo.get(piece);
        if (!geo) continue;
        if (!geo.boundingBox) geo.computeBoundingBox();
        const b = geo.boundingBox!;
        const th = b.max.x - b.min.x;
        const ky = ((depth + 0.4) / (b.max.y - b.min.y)) * rng.range(0.96, 1.12);
        put(piece, sd * (W / 2 + th / 2), -0.3 - b.min.y * ky, -len / 2 + ((k + 0.5) * len) / n, (sd > 0 ? 0 : Math.PI) + rng.range(-0.035, 0.035), 1, ky, len / (n * (b.max.z - b.min.z)), 'stone');
        // Round 20 (coordinator, ledge0 review): a second course just behind (into the first, inside
        // the dry footprint), staggered half a piece and turned about, so the first one's ruined
        // gaps and broken top show more masonry, not the flat backing.
        const p2 = rng.pick(WALLS.filter((w) => w !== piece));
        const g2 = this.kit.geo.get(p2);
        if (!g2) continue;
        if (!g2.boundingBox) g2.computeBoundingBox();
        const b2 = g2.boundingBox!;
        const ky2 = ((depth + 0.4) / (b2.max.y - b2.min.y)) * 1.08;
        const z2 = Math.min(len / 2 - 0.5, -len / 2 + ((k + 1) * len) / n);
        put(p2, sd * (W / 2 + th / 2 + 0.35), -0.3 - b2.min.y * ky2, z2, sd > 0 ? Math.PI : 0, 1, ky2, len / (n * (b2.max.z - b2.min.z)), 'stone');
      }
    }
    // The two ends, across.
    for (const sd of [-1, 1]) {
      const geo = this.kit.geo.get('wall_mid_0');
      if (!geo) break;
      if (!geo.boundingBox) geo.computeBoundingBox();
      const b = geo.boundingBox!;
      put('wall_mid_0', 0, -0.3 - b.min.y * wy, sd * (len / 2 + (b.max.x - b.min.x) / 2), Math.PI / 2 + (sd > 0 ? Math.PI : 0), 1, wy, (W + 3) / (b.max.z - b.min.z), 'stone');
      // (Its second course, as the sides'.)
      put('wall_mid_1', 0.4 * sd, -0.3 - b.min.y * wy * 1.08, sd * (len / 2 + (b.max.x - b.min.x) / 2 + 0.35), Math.PI / 2 + (sd > 0 ? 0 : Math.PI), 1, wy * 1.08, (W + 3.4) / (b.max.z - b.min.z), 'stone');
    }
    // Backing behind the masonry (the pieces are ruined courses with gaps: through them the
    // lagoon showed beyond the trough's far end).
    // (Behind the second course, and dark: what still shows through reads as shadowed depth, not
    // as a flat brown face.)
    const back = this.troughBack();
    for (const sd of [-1, 1]) {
      const side = new THREE.Mesh(boxAtDensity(0.3, depth + 0.6, len + 3, 3.2), back);
      side.position.set(sd * (W / 2 + 1.55), (depth + 0.6) / 2 - 0.6, 0);
      g.add(side);
      const end = new THREE.Mesh(boxAtDensity(W + 3.4, depth + 0.6, 0.3, 3.2), back);
      end.position.set(0, (depth + 0.6) / 2 - 0.6, sd * (len / 2 + 1.55));
      g.add(end);
    }
    // Rubble along the walls. (Round 20, ledge0 review: no moss — out of the sun, even flat it read
    // as bright green puddles on the stone.)
    for (let k = 0; k < 4; k++) {
      const sd = rng.chance(0.5) ? 1 : -1;
      const z = rng.range(-len / 2 + 0.8, len / 2 - 0.8);
      // (No ferns: down here, out of the sun, their fronds rendered as black spiky clumps.)
      put(rng.pick(['debris_0', 'debris_0', 'rubble_0']), sd * (W / 2 - 0.55), 0.05, z + rng.range(-1, 1), rng.range(0, 6.28), 0.5, 0.5, 0.5, 'stone');
    }
    // (World round 26: no roots hanging in from the top edge — thin and dark down here, out of the
    // sun, they read as black cables strung over the masonry.)
    const c = h.pos.clone().addScaledVector(h.fwd, len / 2 - 1.2);
    g.position.copy(c).setY(y);
    g.rotation.y = h.yaw;
    this.scene.add(g);
    this.ledgeBed = g;
    this.ledgeDims = [W, len];
    g.updateMatrixWorld(true);
    // (Over its walls too: water showed in the seam at their feet.)
    // (World round 29: `top` — the plants on its rim go with the floor, and the strands hanging over it up
    // to the lens's height as it looks down into it: water.ts patchDryClip.)
    this.water.setDry({ x: c.x, z: c.z, yaw: h.yaw, halfW: W / 2 + 1.7, halfL: len / 2 + 1.7, top: h.pos.y + 6 });
  }

  /**
   * Something goes into the water: the white water itself (crown, plume, churned foam: fxSplash), a scatter
   * of fine streaked droplets over it, and nothing soft (mist and cloud sprites read as cotton). `k` scales it
   * (1 a body, 0.2–0.75 stones). The rings after it are the water's own: Water.splash.
   */
  private splashCrown(p: THREE.Vector3, k: number): void {
    const sk = Math.sqrt(k);
    this.cine.splash.entry(p.x, WATER_Y, p.z, k);
    // Fine droplets over it: few, small and faint (the crown itself is the white water above).
    const b = this.spray.budget;
    const n = Math.round(34 * k * b);
    const e = this.splashDrop;
    e.gravity = 9.8;
    e.drag = 0.3;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const r0 = 0.35 + Math.random() * 0.3 * (0.5 + k);
      const el = (58 + Math.random() * 22) * (Math.PI / 180);
      const sp = (3.2 + Math.random() * 3) * sk;
      e.pos.set(p.x + Math.cos(a) * r0, WATER_Y + 0.1, p.z + Math.sin(a) * r0);
      e.vel.set(Math.cos(a) * Math.cos(el) * sp, Math.sin(el) * sp, Math.sin(a) * Math.cos(el) * sp);
      e.size = 0.006 + Math.random() * 0.008;
      e.life = 0.8 + Math.random() * 0.6;
      e.alpha = 0.55;
      this.spray.emit(e);
    }
  }
  private splashDrop = { pos: new THREE.Vector3(), vel: new THREE.Vector3(), size: 0.01, life: 1, alpha: 0.6, gravity: 9.8, drag: 0.3 };

  /** The column shot up as the water closes over a body: its trunk (fxSplash) and streaked droplets off its head. */
  private splashColumn(p: THREE.Vector3, k: number): void {
    const sk = Math.sqrt(k);
    this.cine.splash.column(p.x, WATER_Y, p.z);
    const e = this.splashDrop;
    e.gravity = 9.8;
    e.drag = 0.15;
    for (let i = 0; i < Math.round(14 * k * this.spray.budget); i++) {
      const a = Math.random() * Math.PI * 2;
      e.pos.set(p.x + Math.cos(a) * 0.12, WATER_Y + 0.1, p.z + Math.sin(a) * 0.12);
      e.vel.set(Math.cos(a) * (0.3 + Math.random() * 0.8), (5.5 + Math.random() * 2) * sk, Math.sin(a) * (0.3 + Math.random() * 0.8));
      e.size = 0.007 + Math.random() * 0.01;
      e.life = 1.1 + Math.random() * 0.4;
      e.alpha = 0.6;
      this.spray.emit(e);
    }
  }

  /** Round 18: bubbles breaking on the surface over the entry, spreading as the foam drifts. */
  private splashBubbles(p: THREE.Vector3, spread: number, k: number): void {
    const n = Math.round(7 * k * this.particles.budget);
    // (FX round 9: fainter and off pure white — at 0.7 and the spray's white they clipped to hot dots.)
    const e = { pos: new THREE.Vector3(), vel: new THREE.Vector3(), life: 1, size: 0.05, grow: 0.6, color: BUBBLE, alpha: 0.45, drag: 2, gravity: 0 };
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * spread;
      e.pos.set(p.x + Math.cos(a) * r, WATER_Y + 0.03, p.z + Math.sin(a) * r);
      e.vel.set(0, 0.15, 0);
      e.life = 0.35 + Math.random() * 0.5;
      e.size = 0.035 + Math.random() * 0.06;
      this.particles.emit(e);
    }
  }

  /**
   * The held chasm shot's bubbles where he went under, on their own seeded sequence: drawn from
   * Math.random they moved every later random draw of the session (QA's staged falls changed).
   */
  private rippleSeed = 1;
  private rippleBubbles(p: THREE.Vector3): void {
    const rnd = () => ((this.rippleSeed = (this.rippleSeed * 16807) % 2147483647) - 1) / 2147483646;
    const n = Math.round(7 * 0.35 * this.particles.budget);
    const e = { pos: new THREE.Vector3(), vel: new THREE.Vector3(0, 0.15, 0), life: 1, size: 0.05, grow: 0.6, color: BUBBLE, alpha: 0.45, drag: 2, gravity: 0 };
    for (let i = 0; i < n; i++) {
      const a = rnd() * Math.PI * 2;
      const r = Math.sqrt(rnd()) * 0.9;
      e.pos.set(p.x + Math.cos(a) * r, WATER_Y + 0.03, p.z + Math.sin(a) * r);
      e.life = 0.35 + rnd() * 0.5;
      e.size = 0.035 + rnd() * 0.06;
      this.particles.emit(e);
    }
  }

  private hipsBone: THREE.Object3D | null | undefined;
  private tmpSubj = new THREE.Vector3();
  private subjOff = new THREE.Vector3();
  private subjPos = new THREE.Vector3();
  private bodyPos = new THREE.Vector3();
  private limbBones: THREE.Object3D[] | null = null;
  private limbPts: THREE.Vector3[] = [];

  debugFraming() {
    const cam = this.rig.camera;
    cam.updateMatrixWorld();
    this.scene.updateMatrixWorld();
    const rp = this.runner.root.position;
    const skip = new Set<THREE.Object3D>([this.runner.root, this.cine.root, this.particles.points, this.motes.points, this.ambient.root, this.water.mesh, this.sunDisc, this.contact.mesh]);
    const targets: THREE.Object3D[] = [];
    const walk = (o: THREE.Object3D) => {
      if (skip.has(o) || !o.visible) return;
      if ((o as THREE.Mesh).isMesh) targets.push(o);
      for (const c of o.children) walk(c);
    };
    walk(this.scene);
    for (const o of targets) if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).computeBoundingSphere();
    const rc = new THREE.Raycaster();
    const ndc: number[][] = [];
    let solid = 0;
    let leaf = 0;
    const hits: string[] = [];
    for (const h of [0.05, 0.5, 1.0, 1.35, 1.75]) {
      const p = new THREE.Vector3(rp.x, rp.y + h, rp.z);
      const q = p.clone().project(cam);
      ndc.push([+q.x.toFixed(3), +q.y.toFixed(3)]);
      const dir = p.clone().sub(cam.position);
      const len = dir.length();
      rc.set(cam.position, dir.normalize());
      rc.near = cam.near;
      rc.far = len - 0.25;
      // (World round 23: a waterfall sheet thins away inside 6 m of the lens, see waterfall.ts — within
      // 4 m it is mostly gone, so it does not block the view there.)
      const hit = rc.intersectObjects(targets, false).find((h) => !(h.object.name === 'falls' && h.distance < 4));
      if (!hit) continue;
      const m = hit.object as THREE.Mesh;
      const name = (Array.isArray(m.material) ? m.material[0]?.name : m.material?.name) ?? '';
      if (/leaf|flora/.test(name) || /leaf|flora/.test(m.name)) leaf++;
      else {
        solid++;
        hits.push(`${m.name || m.parent?.name}@${hit.distance.toFixed(1)}`);
      }
    }
    // Round 18: the figure itself (head, hips, feet), not only the root's column: the celebration
    // clips carry him off the root.
    const body: number[][] = [];
    for (const n of ['head', 'hips', 'footL', 'footR']) {
      const b = this.runner.body.getObjectByName(n);
      if (!b) continue;
      const q = new THREE.Vector3().setFromMatrixPosition(b.matrixWorld).project(cam);
      body.push([+q.x.toFixed(3), +q.y.toFixed(3), +q.z.toFixed(3)]);
    }
    const r = this.rig as unknown as { insetTop: number; insetBottom: number; shift: number };
    return { mode: this.rig.mode, ndc, body, solid, leaf, hits, near: +cam.near.toFixed(2), band: [+(-1 + 2 * r.insetBottom).toFixed(3), +(1 - 2 * r.insetTop).toFixed(3)] };
  }

  /**
   * QA (tools/result-shot-check.mjs): what the lens sees between itself and the runner. A grid of
   * rays through the screen region below the runner's feet (down to the dock line, ±2.5 runner widths
   * across) is cast into the scene; returns the share whose first hit is the open water, and whether
   * the runner stands on the way (a path tile under him). A result shot that looks at the runner across
   * a cut edge of the causeway shows a large flat sheet of water there.
   */
  debugForeground() {
    const cam = this.rig.camera;
    cam.updateMatrixWorld();
    this.scene.updateMatrixWorld();
    const rp = this.runner.root.position;
    const skip = new Set<THREE.Object3D>([this.runner.root, this.cine.root, this.particles.points, this.motes.points, this.ambient.root, this.sunDisc, this.contact.mesh]);
    const targets: THREE.Object3D[] = [];
    const walk = (o: THREE.Object3D) => {
      if (skip.has(o) || !o.visible) return;
      if ((o as THREE.Mesh).isMesh) targets.push(o);
      for (const c of o.children) walk(c);
    };
    walk(this.scene);
    // Instanced tiles are re-placed as the route grows; their cached bounds would make rays miss them.
    for (const o of targets) if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).computeBoundingSphere();
    const rc = new THREE.Raycaster();
    // On the way: a track mesh right under the feet.
    rc.set(new THREE.Vector3(rp.x, rp.y + 1, rp.z), new THREE.Vector3(0, -1, 0));
    rc.far = 1.4;
    const under = rc.intersectObjects(targets, false)[0];
    const onPath = !!under && under.object !== this.water.mesh;
    const feet = rp.clone().project(cam);
    const head = rp.clone().setY(rp.y + 1.8).project(cam);
    const r = this.rig as unknown as { insetBottom: number };
    const bottom = -1 + 2 * r.insetBottom + 0.02;
    const halfW = Math.max(0.12, Math.abs(head.y - feet.y) * 0.35 / Math.max(0.3, cam.aspect)) * 2.5;
    let water = 0;
    let n = 0;
    rc.far = 400;
    if (feet.y - bottom > 0.04) {
      for (let iy = 0; iy < 8; iy++) {
        const y = bottom + ((feet.y - bottom) * (iy + 0.5)) / 8;
        for (let ix = 0; ix < 9; ix++) {
          const x = feet.x - halfW + (2 * halfW * (ix + 0.5)) / 9;
          if (x < -1 || x > 1) continue;
          rc.setFromCamera(new THREE.Vector2(x, y), cam);
          rc.near = cam.near;
          const hit = rc.intersectObjects(targets, false)[0];
          n++;
          if (hit && hit.object === this.water.mesh) water++;
        }
      }
    }
    return { stage: this.stage, onPath, samples: n, water: n ? water / n : 0, feetY: +feet.y.toFixed(3), dockY: +bottom.toFixed(3) };
  }

  get debugState() {
    return { s: this.s, sections: this.track.sections.length, debris: this.debris.count, calls: this.renderer.info.render.calls, tris: this.renderer.info.render.triangles, stage: this.stage, crashKind: this.crashKind };
  }

  dispose(): void {
    cancelAnimationFrame(this.raf);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.renderer.dispose();
  }
}
