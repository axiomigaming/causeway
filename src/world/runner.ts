import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { Kit } from './assets';
import { Rng } from '../engine/rng';
import { causticUniforms } from './caustics';
import { worldMood } from './mood';

/**
 * Animation states. `run` is locomotion: the `run`, `sprint` and `dash` clips
 * blended by the run tier and phase-locked to one stride cycle.
 */
export type RunnerAnim =
  | 'idle'
  | 'ready'
  | 'start'
  | 'run'
  | 'fall_start'
  | 'fall_chasm'
  | 'fall_chasm_b'
  | 'fall_gate'
  | 'fall_gate_b'
  | 'fall_rock'
  | 'fall_rock_b'
  | 'win'
  | 'win_cheer'
  | 'win_salute'
  | 'win_leap'
  /** Payoffs for the biggest settled rounds (50x+), picked by the FX director. */
  | 'win_slide'
  | 'fall_ledge'
  | 'fall_pillar'
  | 'fall_pillar_b'
  | 'fall_trip'
  | 'fall_side_hit'
  | 'fall_drop'
  /** Escapes by multiplier (play() picks from win_cheer / win_leap): low, and the big one at 10×+. */
  | 'win_pump'
  | 'win_cheer_big'
  | Obstacle;

/** Moves for the obstacle director (see obstacle()). */
export type Obstacle = 'jump_log' | 'leap_gap' | 'slide' | 'vault' | 'turn_cut_L' | 'turn_cut_R' | 'stumble_land';

/**
 * Authored timings (clip seconds, at the 5 m/s run): the gait phase each starts on (0 = left strike;
 * stumble_land starts at once, from a jump's landing) and hands back on, the length, and the takeoff and
 * landing (slide: drop and rise; turn cuts: the plant). Real time divides by obstacleRate(); leap_gap's
 * flight (takeoff → land, nominally 0.5 s) is stretched to the gap instead (obstacleTiming()).
 */
/** The turn cuts' run-in: 8 clip frames at the moves' cadence (1.945 strides/s) up to the plant's strike on 8/30. */
const CUT_IN = (8 * 1.945) / 30 - 0.5;
/** They hand back this far past the next strike (runner_anim.py CUT_TO): the stride keeps the floor's pace all through. */
const CUT_TO = (10 * 1.945) / 30 - 0.5;
export const OBSTACLES: Record<Obstacle, { from: number; to: number; duration: number; takeoff: number; land: number }> = {
  // (Anim round 7: its run-out 6 frames longer, the arms crossing back into the gait before the hand-back; the
  // takeoff and landing are where they were.)
  // (Anim round 8: it hands back on 0.148, the phase its last frame is keyed on (runner_anim.py JL_TO: the right
  // strike on 24/30 plus 10 frames at the moves' cadence; fitted on the exported clip, 0.148). Taken as 0.089, the
  // run joined 0.06 of a stride behind the clip, and through the hand-back fade the left foot, striking in it, slid
  // between the two: 8-9 cm a frame at 5x.)
  jump_log: { from: 0, to: 0.148, duration: 33 / 30, takeoff: 5 / 30, land: 23 / 30 },
  leap_gap: { from: 0, to: 0.9725, duration: 36 / 30, takeoff: 6 / 30, land: 21 / 30 },
  // (Anim round 9: the rise is the stride's own left stance from the heel's strike on 25/30, so the clip ends on the
  // gait's 10 frames later at the moves' cadence: runner_anim.py SL_TO. It handed back on 0.45 after a rise keyed as
  // poses, the lead heel hovering forward over the stone between two plants: beam5's heel slide.)
  slide: { from: 0, to: 0.6483, duration: 35 / 30, takeoff: 12 / 30, land: 26 / 30 },
  vault: { from: 0, to: 0.5, duration: 31 / 30, takeoff: 5 / 30, land: 23 / 30 },
  // (Anim round 9: the cuts start 0.0187 of a stride before the strike (runner_anim.py CUT_IN): their run-in now steps
  // on at the moves' cadence and still plants on 8/30. From 0 / 0.5 it ran 3.6% slower than the stride it is played
  // at, and the planted ball skidded 3.6-4.7 cm a frame as the cut began at 5x.)
  turn_cut_L: { from: 1 - CUT_IN, to: CUT_TO, duration: 18 / 30, takeoff: 8 / 30, land: 8 / 30 },
  turn_cut_R: { from: 0.5 - CUT_IN, to: 0.5 + CUT_TO, duration: 18 / 30, takeoff: 8 / 30, land: 8 / 30 },
  stumble_land: { from: -1, to: 0.6, duration: 19 / 30, takeoff: 0, land: 2 / 30 },
};
/** The stride cadence the moves were authored at (one stride cycle per ~0.51 s of clip time). */
const OBST_CADENCE = 1.945;
/** The cadence of the falls' run-in (strides/s of clip time): runner_anim.py CADENCE_F, 6 m/s on the run's stride. */
const FALL_CADENCE = 6 / 3.587;
/** The bank into a turn: at most BANK_MAX (rad), reached softly (BANK_SOFT, rad of physical lean). */
const BANK_MAX = (18 * Math.PI) / 180;
const BANK_SOFT = (15 * Math.PI) / 180;
/** The upper arm's twist about its length, at most (rad): the critic's range is 110°. */
const ARM_TWIST_MAX = (100 * Math.PI) / 180;
/** How fast the root's take of a clip's travel may change (m/s²): 4 cm/frame² at 30 fps. */
const TRAVEL_ACCEL = 36;

/** Clip seconds per real second for a move started at this cadence: it keeps step with the run. */
export function obstacleRate(cadence: number): number {
  return Math.min(1.45, Math.max(0.85, cadence / OBST_CADENCE));
}

/**
 * Real-time timings of a move for a run cadence and speed (and, for leap_gap, the gap in metres):
 * seconds from the clip's start (after obstacle()'s returned wait) to takeoff, landing and the end.
 */
export function obstacleTiming(name: Obstacle, cadence: number, speed: number, distance = 2.25): { takeoff: number; land: number; duration: number; flight: number } {
  const O = OBSTACLES[name];
  const r = obstacleRate(cadence);
  if (name === 'vault') {
    // The plant plays at the floor's pace (see VAULT_PLANT); the rest at the move's rate.
    const [p0, p1] = VAULT_PLANT;
    const plant = (p1 - p0) / vaultPlantRate(speed);
    const land = (O.land - (p1 - p0)) / r + plant;
    return { takeoff: O.takeoff / r, land, duration: land + (O.duration - O.land) / r, flight: land - O.takeoff / r };
  }
  if (name !== 'leap_gap') return { takeoff: O.takeoff / r, land: O.land / r, duration: O.duration / r, flight: (O.land - O.takeoff) / r };
  const flight = leapFlight(distance, speed);
  const takeoff = O.takeoff / r;
  return { takeoff, land: takeoff + flight, duration: takeoff + flight + (O.duration - O.land) / r, flight };
}

/**
 * The vault's palm is baked onto the pillar top with the floor going by at 5 m/s of clip time (clip
 * seconds 11/30–17/30, centred on the move's apex). Through that window the clip plays at speed / 5, so
 * at any speed the floor, and the pillar on it, passes under the hand at the rate it was baked for: the
 * palm stays put.
 */
export const VAULT_PLANT: readonly [number, number] = [11 / 30, 17 / 30];
export function vaultPlantRate(speed: number): number {
  return Math.min(2.6, Math.max(0.6, speed / 5));
}

/** leap_gap's time in the air for a gap at a speed (s), kept between a hop and a long bound. */
export function leapFlight(distance: number, speed: number): number {
  return Math.min(1.0, Math.max(0.3, distance / Math.max(1, speed)));
}

type Foot = 'L' | 'R';
const GAITS = ['run', 'sprint', 'dash'] as const;
/** How far an additive beat may fold a knee (rad, the shin's local bend). */
const KNEE_MAX = 2.5;
/** How fast a foot pin may straighten the leg under the running-on hips (m/s of hip-to-ankle reach, ≈ 20°/frame). */
const KNEE_REACH_RATE = 2.6;
/**
 * Ground covered per stride cycle (m) while a foot is planted, per gait clip. The clips are solved in
 * blender/runner_anim.py so the stance foot slides back exactly D per stance (S = D / ts); setting the
 * cadence to speed / S keeps the planted foot still on the floor. Keep in step with the clip builder
 * (it prints S for each gait).
 */
export const STRIDE: Record<(typeof GAITS)[number], number> = { run: 3.587, sprint: 4.145, dash: 4.848 };
/** Each gait's contact time, as a fraction of its stride cycle (blender/runner_anim.py: ts). */
export const CONTACT: Record<(typeof GAITS)[number], number> = { run: 0.223, sprint: 0.193, dash: 0.165 };

/**
 * Where in the stride the floor may run ahead of (or behind) the gait: 0 while a foot is on it, rising to 1
 * through each flight, scaled so it averages 1 over the cycle. `contact` is the blend's contact fraction.
 */
export function flightGate(phase: number, contact: number): number {
  const m = 0.02;
  const h = (((phase % 0.5) + 0.5) % 0.5) - contact - m;
  const len = 0.5 - contact - 2 * m;
  if (len <= 0.05) return 1;
  const u = h / len;
  if (u <= 0 || u >= 1) return 0;
  const g = smoothstep(0, 0.25, u) * (1 - smoothstep(0.75, 1, u));
  // Mean of the gate over the cycle: the flight's share, times its plateau and two half-ramps (0.75).
  return g / ((0.75 * len) / 0.5);
}

/** Blend weights of the gait clips for a (continuous) run tier. */
export function gaitMix(drive: number): Record<(typeof GAITS)[number], number> {
  const dash = smoothstep(2.2, 3.6, drive);
  const run = 1 - smoothstep(0.5, 2.0, drive);
  return { run, sprint: Math.max(0, 1 - run - dash), dash };
}

/** Turnover ceiling (stride cycles per second): an elite sprinter's ~5 steps/s, a touch more all-out. */
export function cadenceCap(drive: number): number {
  return 2.55 + 0.1 * drive;
}

/**
 * Stride cycles per second for a speed and run tier: speed over the blended stride length, so the planted
 * foot keeps pace with the floor. The strides are sized so this never reaches the cap at the speeds the
 * game runs at (tests/choreo.test.ts); the clamp only guards the extremes.
 */
export function gaitCadence(speed: number, drive: number): number {
  const m = gaitMix(drive);
  const stride = STRIDE.run * m.run + STRIDE.sprint * m.sprint + STRIDE.dash * m.dash;
  return Math.min(Math.max(speed / stride, 1.1), cadenceCap(drive));
}
/**
 * The lowest run tier (up to `max`) whose stride the floor's speed fits under the turnover ceiling. The tier
 * eases back to 0 once a run is banked, but the cash-out's run-on still goes at the round's pace: at 60x,
 * 12.6 m/s on the plain run's 3.6 m stride wanted 3.5 strides/s against the 2.55 ceiling, and the planted
 * foot slid 10 cm a frame. The stride lengthens to the speed instead (the gait the pace needs).
 */
export function gaitDriveFloor(speed: number, max: number): number {
  const fits = (d: number): boolean => {
    const m = gaitMix(d);
    return speed / (STRIDE.run * m.run + STRIDE.sprint * m.sprint + STRIDE.dash * m.dash) <= cadenceCap(d);
  };
  if (fits(0)) return 0;
  if (!fits(max)) return max;
  let lo = 0;
  let hi = max;
  for (let i = 0; i < 14; i++) {
    const mid = 0.5 * (lo + hi);
    if (fits(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}
const IDLES = ['idle', 'idle_b', 'idle_c'] as const;
const ONE_SHOT = new Set<string>(['start', 'fall_start', 'fall_chasm', 'fall_chasm_b', 'fall_gate', 'fall_gate_b', 'fall_rock', 'fall_rock_b', 'fall_pillar', 'fall_pillar_b', 'fall_trip', 'fall_side_hit', 'fall_drop', 'win', 'win_cheer', 'win_salute', 'win_leap', 'win_slide', 'fall_ledge', 'win_pump', 'win_cheer_big', 'jump_log', 'leap_gap', 'slide', 'vault', 'turn_cut_L', 'turn_cut_R', 'stumble_land']);
/** Foot plants inside one-shot clips (seconds, foot, strength 0..1). Skids read heavier. (Anim round 9: the escapes'
 * on their clips as they strike: the brake's right, left, right, the left set down beside it, the turn's steps.)
 * (Round 33: measured again on the shipped clips. The moves and the falls join the stride on a left strike: that step
 * is their first, on their first frame; it was called at the push-off, 0.15 s late, or not at all. A last strike that
 * falls inside the cross-fade back to the run is carried over it, see `tail`.) */
const EVENTS: Record<string, [number, Foot, number][]> = {
  start: [[0.24, 'L', 0.45], [0.37, 'R', 0.8], [0.6, 'L', 0.7], [0.9, 'R', 0.65]],
  win: [[0.12, 'R', 0.5], [0.33, 'L', 0.35], [0.75, 'L', 0.25], [0.77, 'R', 0.25]],
  fall_chasm: [[0.015, 'L', 1], [0.1, 'R', 0.9], [0.65, 'L', 0.5], [0.8, 'R', 0.5]],
  fall_gate: [[0.015, 'L', 0.9], [0.5, 'L', 0.55], [0.6, 'R', 0.5], [0.79, 'L', 0.45], [0.84, 'R', 0.4]],
  fall_rock: [[0.015, 'L', 0.8], [0.19, 'L', 0.4]],
  fall_start: [[0.015, 'L', 0.5], [0.25, 'L', 0.4], [0.33, 'R', 0.45], [0.53, 'L', 0.5], [0.72, 'R', 0.4]],
  fall_chasm_b: [[0.015, 'L', 1], [0.1, 'R', 0.9], [0.3, 'L', 0.6]],
  fall_gate_b: [[0.015, 'L', 0.9], [0.22, 'L', 0.5], [1.15, 'R', 0.45]],
  fall_rock_b: [[0.015, 'L', 0.8], [0.35, 'R', 0.6], [0.68, 'L', 0.6], [0.88, 'R', 0.4]],
  win_cheer: [[0.267, 'R', 0.6], [0.533, 'L', 0.5], [0.9, 'R', 0.55], [1.2, 'L', 0.3], [2.633, 'R', 0.2], [2.833, 'L', 0.2], [3.033, 'R', 0.2], [3.233, 'L', 0.2]],
  win_pump: [[0.267, 'R', 0.6], [0.533, 'L', 0.5], [0.9, 'R', 0.55], [1.2, 'L', 0.3], [2.267, 'R', 0.2], [2.467, 'L', 0.2], [2.667, 'R', 0.2], [2.867, 'L', 0.2]],
  win_cheer_big: [[0.267, 'R', 0.6], [0.533, 'L', 0.5], [0.9, 'R', 0.55], [1.2, 'L', 0.3], [2.633, 'R', 0.2], [2.833, 'L', 0.2], [3.033, 'R', 0.2], [3.233, 'L', 0.2], [4.200, 'L', 0.7], [4.210, 'R', 0.7], [4.770, 'L', 0.7], [4.780, 'R', 0.7]],
  jump_log: [[0.015, 'L', 0.65], [0.767, 'R', 1], [1.04, 'L', 0.6]],
  leap_gap: [[0.015, 'L', 0.7], [0.7, 'L', 1], [0.95, 'R', 0.9]],
  slide: [[0.015, 'L', 0.6], [0.4, 'L', 0.4], [0.84, 'L', 0.7], [1.09, 'R', 0.5]],
  vault: [[0.015, 'L', 0.6], [0.467, 'R', 0.3], [0.767, 'L', 0.9], [1.03, 'R', 0.6]],
  turn_cut_L: [[0.267, 'R', 0.85], [0.52, 'L', 0.6]],
  turn_cut_R: [[0.267, 'L', 0.85], [0.52, 'R', 0.6]],
  stumble_land: [[0.067, 'R', 1], [0.267, 'L', 0.8], [0.56, 'R', 0.5]],
  win_salute: [[0.267, 'R', 0.6], [0.533, 'L', 0.5], [0.9, 'R', 0.55], [1.2, 'L', 0.3], [2.100, 'R', 0.2], [2.300, 'L', 0.2], [2.500, 'R', 0.2], [2.700, 'L', 0.2]],
  win_leap: [[0.17, 'R', 0.6], [0.3, 'L', 0.8], [0.9, 'L', 1], [0.93, 'R', 0.8], [2.667, 'R', 0.2], [2.867, 'L', 0.2], [3.067, 'R', 0.2], [3.267, 'L', 0.2]],
  win_slide: [[0.1, 'R', 0.6], [0.16, 'L', 1], [0.94, 'L', 0.5], [1.12, 'R', 0.5], [2.067, 'R', 0.2], [2.267, 'L', 0.2], [2.467, 'R', 0.2], [2.667, 'L', 0.2]],
  fall_pillar: [[0.015, 'L', 0.8], [0.2, 'R', 0.6], [0.43, 'L', 0.5], [0.65, 'R', 0.45]],
  fall_pillar_b: [[0.015, 'L', 0.8], [0.83, 'L', 0.4]],
  fall_side_hit: [[0.015, 'L', 0.8], [0.85, 'L', 0.4]],
  fall_trip: [[0.015, 'L', 0.7], [0.37, 'L', 0.5]],
  fall_drop: [[0.015, 'L', 0.8], [0.13, 'R', 0.7], [0.18, 'L', 0.4]],
  fall_ledge: [[0.015, 'L', 0.9], [0.32, 'R', 0.45], [0.38, 'L', 0.4]],
};

/** Spring-driven cloth bones (three strips the dots from the Blender names). */
const CLOTH = ['hemF', 'hemL', 'hemB', 'hemR', 'sleeveL', 'sleeveR'];
/** The kit and the head's soft parts (blender/char_rig.py soft_bones): the pouches under the arms, the hair, the jaw. */
const SOFT = ['pouchL', 'pouchR', 'hair', 'jaw'];

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/**
 * The runner's material: full-detail sampling (trilinear + 8× anisotropy on the colour and normal maps,
 * which the chase camera sees at a grazing angle). He takes the world's light exactly as the stone around
 * him does (the sun, the bounce fill behind the lens, the sky and the environment); the one addition is a
 * faint cool sky edge along his contour, for his silhouette against busy ground, scaled with the scene's
 * light. (A runner-only sky/ground fill and a warm sun rim used to lift him: they flattened his back to a
 * pale even tone the stone beside him never had.)
 */
/** The sun's shadow biases on him (normal offset, m; depth, in the shadow map's depth units over its 129 m). */
const RUNNER_SHADOW_NORMAL = 0.02;
const RUNNER_SHADOW_BIAS = -0.00012;
/** The skin's warmth and wrap (0 off, 1 as tuned), on the skin mask the ORM map carries in R. */
export const RUNNER_SKIN = 1;
/** How far past the skin the wrap's shadow test looks for the world's casters (m): more than his body's depth. */
const SKIN_SHADOW_SLACK = 0.7;
/** The sun's shadow camera depth range (render/game.ts: near 1, far 130), to put the slack in its depth units. */
const SUN_SHADOW_DEPTH = 129;
/** A cool sky-light edge (not tinted by the albedo), so the figure separates from the terracotta. */
export const RUNNER_COOL_RIM = 0.1;
/** How much of the specular the joint caps (creases: their uv is one texel) lose. */
const RUNNER_CREASE_SPEC = 0.85;
/** How wet he is (0..1): eases toward the world's rain wetness, so hair and shirt darken and take a sheen. */
const runnerWet = { value: 0 };
/**
 * The world's light his sky edge takes after: the hemisphere's sky colour, and k, its strength relative to
 * the reference look (the world's hemi at 0.4), so the edge dims with the storm, the mood and the shade.
 * (The ground and sun colours are kept for the API; nothing reads them now.) Set every frame by the game
 * (setRunnerLight from applyMood); the defaults are the reference look.
 */
const runnerLight = {
  sky: { value: new THREE.Color(0.62, 0.68, 0.78) },
  ground: { value: new THREE.Color(0.46, 0.36, 0.28) },
  sun: { value: new THREE.Color(1.0, 0.86, 0.68) },
  k: { value: 1 },
};
export function setRunnerLight(sky: THREE.Color, ground: THREE.Color, sun: THREE.Color, k: number): void {
  runnerLight.sky.value.copy(sky);
  runnerLight.ground.value.copy(ground);
  runnerLight.sun.value.copy(sun);
  runnerLight.k.value = Math.max(0, k);
}
function liftRunner(m: THREE.MeshStandardMaterial): void {
  for (const t of [m.map, m.normalMap, m.roughnessMap]) {
    if (!t) continue;
    t.anisotropy = 8;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.needsUpdate = true;
  }
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uRunnerCool = { value: RUNNER_COOL_RIM };
    sh.uniforms.uRunnerWet = runnerWet;
    sh.uniforms.uRunnerSkin = { value: RUNNER_SKIN };
    sh.uniforms.uRunnerSky = runnerLight.sky;
    sh.uniforms.uRunnerGround = runnerLight.ground;
    sh.uniforms.uRunnerSun = runnerLight.sun;
    sh.uniforms.uRunnerK = runnerLight.k;
    // His own shadows (the arms across the trunk, the harness, the pack) as crisp as the world's: the sun's
    // biases are sized for the long causeway (a normal offset of 6 cm and a depth bias of ~5 cm), which on a
    // body lifted the shade off anything within a hand's width of what casts it. On him, 2 cm and 1.5 cm.
    sh.vertexShader = sh.vertexShader.replace(
      '#include <shadowmap_vertex>',
      THREE.ShaderChunk.shadowmap_vertex.replace(/directionalLightShadows\[ i \]\.shadowNormalBias/g, `min( directionalLightShadows[ i ].shadowNormalBias, ${RUNNER_SHADOW_NORMAL.toFixed(3)} )`),
    );
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uRunnerCool;\nuniform float uRunnerWet;\nuniform float uRunnerSkin;\nfloat runnerSkin = 0.0;\nuniform vec3 uRunnerSky;\nuniform vec3 uRunnerGround;\nuniform vec3 uRunnerSun;\nuniform float uRunnerK;')
      // Rain: wet cloth and hair darken a little and turn glossy (rougher stays rougher).
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = mix(roughnessFactor, roughnessFactor * 0.45 + 0.08, uRunnerWet);
        #ifdef USE_ROUGHNESSMAP
          runnerSkin = texture2D(roughnessMap, vRoughnessMapUv).r;
        #endif`,
      )
      .replace('#include <map_fragment>', '#include <map_fragment>\ndiffuseColor.rgb *= 1.0 - 0.2 * uRunnerWet;')
      // Skin: a little warmer and richer than the scan's de-lit albedo, which still read grey under the sun.
      .replace(
        '#include <lights_fragment_begin>',
        `{
          vec3 sk = diffuseColor.rgb;
          float l = dot(sk, vec3(0.2126, 0.7152, 0.0722));
          sk = mix(vec3(l), sk, 1.18) * vec3(1.06, 0.98, 0.9);
          diffuseColor.rgb = mix(diffuseColor.rgb, max(sk, 0.0), runnerSkin * uRunnerSkin);
        }
        ${THREE.ShaderChunk.lights_fragment_begin.replace('directionalLightShadow.shadowBias', `max( directionalLightShadow.shadowBias, ${RUNNER_SHADOW_BIAS.toFixed(5)} )`)}
        #if NUM_DIR_LIGHTS > 0
        {
          // Wrap: the sun reaches a little past the terminator through the skin, reddened (light that has
          // travelled under it). It fades into the lit side as the sun's own light takes over (cut off at the
          // terminator, the first lit facets stood paler and greyer than the shade beside them: torn
          // specks on the brow, the temple and the nose), and it comes only where
          // the world does not shade him: the shadow test is moved ${SKIN_SHADOW_SLACK} m sunward, past
          // his own body (which always shades the far side), so a wall or a crown still puts it out.
          DirectionalLight dl;
          #pragma unroll_loop_start
          for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
            // (Its own block: three unrolls the loop by repeating the body, so its locals would be redeclared.)
            {
            dl = directionalLights[i];
            float nl = dot(geometryNormal, dl.direction);
            float wrap = saturate((nl + 0.45) / 1.45) - saturate(nl);
            // (The sun only: three puts the shadow-casting light first; the bounce fill behind the lens gets none.)
            float vis = UNROLLED_LOOP_INDEX == 0 ? 1.0 : 0.0;
            #if defined( USE_SHADOWMAP ) && ( UNROLLED_LOOP_INDEX < NUM_DIR_LIGHT_SHADOWS )
              vec4 sc = vDirectionalShadowCoord[i];
              sc.z -= ${(SKIN_SHADOW_SLACK / SUN_SHADOW_DEPTH).toFixed(5)} * sc.w;
              if (receiveShadow && wrap > 0.0) vis = getShadow(directionalShadowMap[i], directionalLightShadows[i].shadowMapSize, directionalLightShadows[i].shadowIntensity, directionalLightShadows[i].shadowBias, directionalLightShadows[i].shadowRadius, sc);
            #endif
            reflectedLight.directDiffuse += runnerSkin * uRunnerSkin * wrap * vis * dl.color * diffuseColor.rgb * vec3(1.0, 0.42, 0.28) * 0.55 * RECIPROCAL_PI;
            }
          }
          #pragma unroll_loop_end
        }
        #endif`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        {
          vec3 nW = inverseTransformDirection(normal, viewMatrix);
          float rim = pow(1.0 - saturate(dot(normal, normalize(vViewPosition))), 3.0);
          reflectedLight.indirectSpecular += uRunnerK * uRunnerSky * 1.15 * pow(rim, 1.4) * uRunnerCool * (0.6 + 0.4 * saturate(nW.y + 0.5));
        }
        #ifdef USE_MAP
        {
          // The armpit and crotch caps (the mesh closes its joints with fans that carry one texel: their uv
          // does not vary) are creases: no sheen. Flat, with no wrinkle in the normals, a cap seen edge-on
          // against the low sun (the vault's reach) took the full grazing Fresnel and read as a white patch.
          // (Interpolating one uv leaves ~1e-7 of rounding; real cloth moves ~1e-3 a pixel even in close-up.)
          vec2 du = abs(dFdx(vMapUv)) + abs(dFdy(vMapUv));
          float crease = 1.0 - step(1e-5, du.x + du.y);
          reflectedLight.directSpecular *= 1.0 - ${RUNNER_CREASE_SPEC.toFixed(2)} * crease;
          reflectedLight.indirectSpecular *= 1.0 - ${RUNNER_CREASE_SPEC.toFixed(2)} * crease;
        }
        #endif`,
      );
  };
  m.customProgramCacheKey = () => 'runner-lift';
  m.needsUpdate = true;
}

/** A damped angular spring (one axis), driven by an external acceleration. */
/**
 * Airborne spans (clip seconds) that get the secondary-motion layer: the limbs keep reaching and
 * kicking, the trunk twists and the head reacts, so a body in the air never reads as a held pose,
 * even under the crash slow motion (the layer runs on real time). Gains per part: arms, legs, trunk.
 */
export const AIR_SPANS: Record<string, { spans: [number, number][]; arms: number; legs: number; trunk: number }> = {
  jump_log: { spans: [[5 / 30, 23 / 30]], arms: 0.35, legs: 0.2, trunk: 0.45 },
  leap_gap: { spans: [[6 / 30, 21 / 30]], arms: 0.4, legs: 0.25, trunk: 0.45 },
  // The vault's hand is on the pillar until 17/30: the layer starts as it leaves.
  vault: { spans: [[17 / 30, 23 / 30]], arms: 0.3, legs: 0.2, trunk: 0.35 },
  win_leap: { spans: [[10 / 30, 27 / 30]], arms: 0.35, legs: 0.35, trunk: 0.5 },
  // (The two jumping cheers come after the four-step turn to the lens.)
  win_cheer_big: { spans: [[96 / 30, 107 / 30], [113 / 30, 125 / 30]], arms: 0.2, legs: 0.3, trunk: 0.4 },
  fall_chasm: { spans: [[33 / 30, 99]], arms: 1, legs: 1, trunk: 1 },
  fall_ledge: { spans: [[5 / 30, 17 / 30], [56 / 30, 99]], arms: 0.8, legs: 1, trunk: 0.8 },
  fall_drop: { spans: [[5 / 30, 28 / 30]], arms: 1, legs: 1, trunk: 1 },
  fall_trip: { spans: [[13 / 30, 17 / 30]], arms: 0.4, legs: 0.6, trunk: 0.4 },
  fall_side_hit: { spans: [[9 / 30, 16 / 30]], arms: 0.5, legs: 0.5, trunk: 0.3 },
};

/**
 * The escapes open on the run's left strike (phase 0) and reach its right strike (phase 0.5) at these clip
 * times: a cash-out pressed mid-stride joins the clip at whichever strike comes first, so the feet carry on
 * in step instead of cross-fading out of a stride into another (a foot snap).
 */
// (Measured on the clips as rebuilt on the longer stride: the right foot lands at 8/30 in the cheers and
// the salute and at 4/30 in the plain win. Joined 4/30 early, the cheer's right foot was still coming down
// in the clip while it stood planted in the game, and it slid 4-7 cm a frame.)
export const WIN_HALF: Record<string, number> = { win: 4 / 30, win_pump: 8 / 30, win_cheer: 8 / 30, win_cheer_big: 8 / 30, win_leap: 4 / 30, win_salute: 8 / 30, win_slide: 3 / 30 };

/** Reactions the feet are never pinned in: the drop to the stone below (the feet leave the floor the root
 * stands on), the spin of the side hit (a pinned foot fights the spin and flips the leg), and the start (the
 * game's launch carries the body off a pinned foot faster than the clip sweeps it back: it ran out of reach
 * at the last push and let go with a 27° shin snap). */
// (And the chasm skid to its knees: a pin caught a foot as the skid slowed under 4.5 m/s and snapped the shin 26°.)
const UNPINNED = new Set(['fall_drop', 'fall_side_hit', 'start', 'fall_chasm_b']);
/** The falls that go down below the floor (a foot there is meant to be). */
const DROPS = new Set(['fall_ledge', 'fall_chasm', 'fall_chasm_b', 'fall_drop']);
/** The lowest an ankle may sweep while a fall on the floor blends in (m above it). */
const FOOT_FLOOR = 0.05;
/** The toe joint's lowest height over the floor while a pin holds the ankle (m): the floor (a good stance has it at 1-2 mm). */
const TOE_FLOOR = 0;
/**
 * A turn cut's outside-foot plant, clip time (s): from its touchdown (frame 7.6) to its push-off on the run's
 * stride. The cut's stride copies push off sooner, on the sprint's and the dash's shorter contact: see
 * cutPlantEnd().
 */
const CUT_PLANT: readonly [number, number] = [7.6 / 30, 12.17 / 30];
/** The cut's push-off (clip s) for a blended contact share: the plant spans contact / 0.0648 clip frames from frame 9. */
export function cutPlantEnd(contact: number): number {
  return CUT_PLANT[1] + (contact - CONTACT.run) / 0.0648 / 30;
}

/** How far into an airborne span clip time `t` is (0 outside, eased to 1 within 0.08 s of each edge). */
export function airWeight(clip: string, t: number): number {
  const A = AIR_SPANS[clip];
  if (!A) return 0;
  for (const [a, b] of A.spans) if (t > a && t < b) return Math.min(smoothstep(a, a + 0.08, t), 1 - smoothstep(b - 0.08, b, t));
  return 0;
}

/** The sideways acceleration the secondary springs feel saturates round this (m/s²). */
const LAT_A = 18;

/** x, eased into [lo, hi] (lo < 0 < hi): unchanged up to 70 % of either limit, then a tanh knee. */
export function softLimit(x: number, lo: number, hi: number): number {
  const K = 0.7;
  if (x > K * hi) {
    const r = (1 - K) * hi;
    return K * hi + r * Math.tanh((x - K * hi) / r);
  }
  if (x < K * lo) {
    const r = (1 - K) * -lo;
    return K * lo - r * Math.tanh((K * lo - x) / r);
  }
  return x;
}

class Spring {
  x = 0;
  v = 0;
  /** The angle last returned (the state through the soft limit). */
  out = 0;
  constructor(
    private k: number,
    private c: number,
  ) {}
  /**
   * Advance and return the angle, limited to [lo, hi] (lo < 0 < hi) by a soft knee: linear to 70 % of the
   * limit, then easing into it (tanh, matched in slope). A hard stop zeroed the velocity on contact, a
   * knock each stride where a sleeve overshot its 0.12 rad and in the turn cut where the pouches and the
   * satchel swing out to theirs. The state itself stops only at twice the limit (a guard).
   */
  step(target: number, force: number, dt: number, lo = -1, hi = 1): number {
    // Semi-implicit Euler in small substeps: stable at 1/30 s and at slow motion.
    const n = Math.max(1, Math.ceil(dt / (1 / 120)));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      const a = -this.k * (this.x - target) - this.c * this.v + force;
      this.v += a * h;
      this.x += this.v * h;
      if (this.x < 2 * lo) {
        this.x = 2 * lo;
        this.v = Math.max(0, this.v);
      } else if (this.x > 2 * hi) {
        this.x = 2 * hi;
        this.v = Math.min(0, this.v);
      }
    }
    this.out = softLimit(this.x, lo, hi);
    return this.out;
  }
  reset() {
    this.x = 0;
    this.v = 0;
    this.out = 0;
  }
}

/** A planted foot held in place by two-bone IK while the body moves over it. */
interface FootLock {
  thigh?: THREE.Bone;
  shin?: THREE.Bone;
  foot?: THREE.Bone;
  toe?: THREE.Bone;
  locked: boolean;
  pos: THREE.Vector3;
  w: number;
  /** Let go because the body ran on from it: no new pin until this foot has left the floor. */
  spent?: boolean;
  /** Last frame's hip-to-target distance while pinned (m), for the knee's rate of straightening. */
  reach?: number;
  /** How far the floor guard has the leg while a fall blends in (0-1). */
  bend?: number;
  /** How far a cut's planted foot has been turned level on the floor (0: as the clip has it, 1: flat). */
  flat?: number;
}

/**
 * The runner's body: clip blending, a speed-locked gait, footfalls, and a
 * procedural layer on top: satchel, shirt-tail, sleeve and neckerchief springs,
 * breathing that follows exertion, a look-at for the head, and planted feet
 * (two-bone IK) whenever a one-shot clip stops or turns the runner, so boots
 * don't skate as the world brakes under them. Where they are is the caller's business.
 */
export class Runner {
  readonly root = new THREE.Group();
  readonly body: THREE.Object3D;
  private mixer: THREE.AnimationMixer;
  private actions = new Map<string, THREE.AnimationAction>();
  private weights = new Map<string, number>();
  /**
   * The moves' copies keyed on the sprint's and the dash's stride (`slide_sprint`, `leap_gap_dash`...): only
   * their run-outs differ. They play in step with the move and share its weight by the tier's gait mix, so a
   * run-out's planted foot keeps pace with the floor at any tier. (On the run's stride alone the run-outs
   * fell 25% short at the top tier: a foot slid 18 cm a frame out of a leap at 60x.)
   */
  private strideCopies = new Map<string, Partial<Record<'sprint' | 'dash', THREE.AnimationAction>>>();
  private current: RunnerAnim = 'idle';
  private fade = 0.25;
  /** Gait cycle phase, 0..1 (0 = left strike, 0.5 = right strike). */
  private phase = 0;
  private cadence = 1.35;
  /** A one-shot waiting for the next left strike (so it starts on the foot its first key expects). */
  private pending: { name: RunnerAnim; fade: number; offset: number; until: number } | null = null;
  /** The obstacle move in play: its clip rate, and leap_gap's flight time (s). */
  private obst: { name: Obstacle; rate: number; flight: number } | null = null;
  private obstLift = 0;
  private obstLiftV = 0;
  /**
   * A stretched leap's extra lift when the move is cut short in the air (a crash or an escape mid-leap):
   * it keeps falling on its arc (m, m/s). Dropped with the move, the hips fell 17-19 cm in one frame.
   */
  private liftCarry = 0;
  private liftCarryV = 0;
  /** Which idle clip is playing (they alternate), and for how long. */
  private idleClip: string = 'idle';
  private idleT = 0;
  /** Continuous run tier (see choreo.runDrive); eased so tier changes never pop. */
  drive = 0;
  private driveS = 0;
  /**
   * The highest run tier reached this round (the multiplier only climbs, so it is the tier at the
   * cash-out). The escape celebration is picked from it: the game lets him run on for a beat after the
   * cash-out (drive already back to 0) before it plays the escape clip.
   */
  private peakDrive = 0;
  private glanceT = -1;
  private glanceSide = 1;
  private stumbleT = -1;
  private duckT = -1;
  private hopT = -1;
  private shieldT = -1;
  private shieldSide = 1;
  private weatherRng = new Rng(0x5e17);
  private gustPrev = 0;
  private qa = new THREE.Quaternion();
  private eu = new THREE.Euler(0, 0, 0, 'ZYX');
  /** Fading out an interrupted beat (see overlays). */
  private beatOut = false;
  private beatGain = 1;
  private eventT = 0;
  /** The strikes a move leaves to the cross-fade back into the run (seconds to go, foot, strength). */
  private tail: [number, Foot, number][] = [];
  private stepAt: Record<Foot, number> = { L: -1, R: -1 };
  onFootstep: (foot: Foot, strength: number) => void = () => {};
  /**
   * What is underfoot. On 'wood' (rope bridges, plank walks) each footfall flexes the boards: the body
   * sinks a touch more and springs back with a small overshoot. The world sets it (stone by default).
   */
  surface: 'stone' | 'wood' = 'stone';
  private plankY = 0;
  private hipsYaw = 0;
  private plankV = 0;
  /** Forward pitch (rad) and bank (rad), eased. `slope` is the path grade (rise/run) for stairs. */
  lean = 0;
  roll = 0;
  /** The path's turn rate under him (rad/s, + to his left) and how far it turns over the next ~0.45 s (rad). */
  yawRate = 0;
  turnAhead = 0;
  /** The turn layer: bank (rad) and the upper body's lead into the turn (rad), eased. */
  private bank = 0;
  /** Seconds since a fall clip reached its end (0 while one plays or none does). */
  private holdT = 0;
  private turnLead = 0;
  slope = 0;
  /** The blended gait's contact time, as a fraction of the stride cycle. */
  private contact = CONTACT.run;
  /** 0 fresh … 1 spent: builds while running, recovers at rest; drives breathing. */
  exertion = 0;
  private breathPh = 0;
  private look = { target: new THREE.Vector3(), want: 0, w: 0, has: false };
  private bones: Record<string, THREE.Bone | undefined> = {};
  private feet: Record<Foot, FootLock> = {
    L: { locked: false, pos: new THREE.Vector3(), w: 0 },
    R: { locked: false, pos: new THREE.Vector3(), w: 0 },
  };
  private headFwd = new THREE.Vector3(0, 0, 1);
  /** Bind rotations of the spring-driven bones: the clips carry no tracks for them (the exporter drops constant
   * channels), so each frame starts from rest instead of accumulating. */
  private rest = new Map<THREE.Bone, THREE.Quaternion>();
  /** The upper arms' bind rotations, for the twist limit. */
  private armBind = new Map<THREE.Bone, THREE.Quaternion>();
  /** Every bone's rotation as the clips alone left it last frame (see update()). */
  private clipPose = new Map<THREE.Bone, THREE.Quaternion>();
  /**
   * Root motion for the falls and the escapes (off until the game drives the root by it): the clip's
   * forward travel of the hips is taken out of the pose (the body is held over the root) and handed to
   * the game through takeTravel(), which moves the root by it. The root then carries the whole travel and
   * its speed stays continuous from the run into the clip.
   */
  rootMotion = false;
  private travelPrev: number | null = null;
  private travelAcc = 0;
  private travelOut = 0;
  /** Travel the clip has made that the root has yet to take (m), and the root's take per second (m/s). */
  private travelPool = 0;
  private travelV = 0;
  /** The root's speed last frame, the game's and the travel's (m/s). */
  private rootV = 0;
  private chestPrev = new THREE.Vector3();
  private chestVel = new THREE.Vector3();
  private hipPrev = new THREE.Vector3();
  private hipVel = new THREE.Vector3();
  private acc = new THREE.Vector3();
  private hipAcc = new THREE.Vector3();
  private hasPrev = false;
  private springs = {
    pack: new Spring(70, 6),
    packSide: new Spring(60, 5),
    scarf: [new Spring(60, 5), new Spring(45, 3.5), new Spring(35, 2.5)],
    scarfSide: [new Spring(50, 4), new Spring(40, 3), new Spring(30, 2)],
    /** Shirt tail: front, left, back, right (swing about the waist), and each one's sideways sway. */
    hem: [new Spring(120, 7), new Spring(110, 6), new Spring(95, 5), new Spring(110, 6)],
    hemSide: [new Spring(90, 6), new Spring(80, 5), new Spring(80, 5), new Spring(80, 5)],
    sleeve: [new Spring(160, 9), new Spring(160, 9)],
    sleeveOut: [new Spring(140, 8), new Spring(140, 8)],
    /** The pouches on the harness's side straps (fore-aft, sideways), and the hair (a short crop: stiff). */
    pouch: [new Spring(85, 6.5), new Spring(85, 6.5)],
    pouchSide: [new Spring(75, 6), new Spring(75, 6)],
    hair: new Spring(150, 10),
    hairSide: new Spring(150, 10),
  };
  /** How far the jaw hangs open this frame (rad): set by the breathing, the fall's winded hold. */
  private jawOpen = 0;
  /** Upper-arm swing angle last frame (for the sleeves' lag), per side. */
  private armPrev = [0, 0];
  private armVel = [0, 0];
  /** Per-stride variation: cosmetic, seeded, never tied to the round. */
  private vary = new Rng(0x5eed);
  private varyA = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  private varyB = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  private varyW = 0;
  private varyT = 1;
  /** A catch step (stairs): time since it began, and which way the grade goes. */
  private catchT = -1;
  private catchDir = 1;
  /** Stairs seen from the grade under him: the onset fires the catch step; `stairW` eases the stance in. */
  private slopePrev = 0;
  private stairCool = 0;
  private stairW = 0;
  private speedPrev = 0;
  private accel = 0;
  private t = 0;
  private speed = 0;
  private q = new THREE.Quaternion();
  private q2 = new THREE.Quaternion();
  private e = new THREE.Euler();
  private tmp = new THREE.Vector3();
  private v1 = new THREE.Vector3();
  private v2 = new THREE.Vector3();
  private v3 = new THREE.Vector3();
  private v4 = new THREE.Vector3();
  private v5 = new THREE.Vector3();
  private inv = new THREE.Quaternion();
  /** The airborne layer: its weight (eased in real time), its noise clock (real seconds), and the
   * trunk's follow-through springs (pitch and head lag the body's change of vertical speed). */
  private airW = 0;
  private airT = 0;
  private airVy = 0;
  private airPrevY = 0;
  private airSpr = { pitch: new Spring(55, 7), head: new Spring(70, 6) };

  constructor(kit: Kit) {
    this.body = cloneSkinned(kit.runner.scene);
    this.body.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        o.frustumCulled = false;
        // Hair cards are alpha-tested (sorting-free, depth-writing); the glTF comes through as blended.
        const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial;
        if (m.name === 'M_hair') {
          m.transparent = false;
          m.alphaTest = 0.45;
          m.depthWrite = true;
          m.side = THREE.DoubleSide;
        } else if (m.name === 'M_runner') {
          m.side = THREE.FrontSide;
          liftRunner(m);
        }
      }
    });
    this.root.add(this.body);
    this.root.name = 'runner';
    this.mixer = new THREE.AnimationMixer(this.body);
    for (const clip of kit.runner.clips) {
      const a = this.mixer.clipAction(clip);
      const copy = /^(.+)_(sprint|dash)$/.exec(clip.name);
      if (copy && copy[1]! in OBSTACLES) {
        a.setLoop(THREE.LoopOnce, 1);
        a.clampWhenFinished = true;
        const c = this.strideCopies.get(copy[1]!) ?? {};
        c[copy[2] as 'sprint' | 'dash'] = a;
        this.strideCopies.set(copy[1]!, c);
        continue;
      }
      if (ONE_SHOT.has(clip.name)) {
        a.setLoop(THREE.LoopOnce, 1);
        a.clampWhenFinished = true;
      }
      this.actions.set(clip.name, a);
      this.weights.set(clip.name, 0);
    }
    // Older exports had a single `fall` clip: use it for every reaction.
    const legacyFall = this.actions.get('fall');
    if (legacyFall) for (const k of ['fall_chasm', 'fall_gate', 'fall_rock']) if (!this.actions.has(k)) this.actions.set(k, legacyFall);
    // three sanitises node names ('upper_arm.L' → 'upper_armL').
    for (const n of ['hips', 'spine', 'chest', 'neck', 'head', 'upper_armL', 'upper_armR', 'forearmL', 'forearmR', 'handL', 'handR', 'shoulderL', 'shoulderR', 'pack', 'scarf0', 'scarf1', 'scarf2', ...CLOTH, ...SOFT])
      this.bones[n] = this.body.getObjectByName(n) as THREE.Bone | undefined;
    for (const s of ['L', 'R'] as const) {
      const f = this.feet[s];
      f.thigh = this.body.getObjectByName(`thigh${s}`) as THREE.Bone | undefined;
      f.shin = this.body.getObjectByName(`shin${s}`) as THREE.Bone | undefined;
      f.foot = this.body.getObjectByName(`foot${s}`) as THREE.Bone | undefined;
      f.toe = this.body.getObjectByName(`toe${s}`) as THREE.Bone | undefined;
    }
    this.body.traverse((o) => {
      if ((o as THREE.Bone).isBone) this.clipPose.set(o as THREE.Bone, o.quaternion.clone());
    });
    for (const n of ['upper_armL', 'upper_armR']) {
      const b = this.bones[n];
      if (b) this.armBind.set(b, b.quaternion.clone());
    }
    for (const n of ['pack', 'scarf0', 'scarf1', 'scarf2', ...CLOTH, ...SOFT]) {
      const b = this.bones[n];
      if (b) this.rest.set(b, b.quaternion.clone());
    }
    // The face's forward direction in the head bone's frame (bind pose faces the root's −Z).
    const head = this.bones.head;
    if (head) {
      this.body.updateMatrixWorld(true);
      head.getWorldQuaternion(this.q).invert();
      this.headFwd.set(0, 0, -1).applyQuaternion(this.q).normalize();
    }
    this.play('idle', 0);
  }

  get anim(): RunnerAnim {
    return this.current;
  }

  /**
   * Blend to a state over `fade` seconds, starting `offset` seconds into a one-shot clip. `run`
   * after `ready` bursts out of the crouch first. Unknown clips fall back to a sibling. A reaction
   * from a full run waits (briefly) for the left foot to strike, which is where its clip begins.
   */
  play(name: RunnerAnim, fade = 0.25, offset = 0): void {
    if (name === 'run' && this.current === 'ready' && this.actions.has('start')) name = 'start';
    // The celebration scales with the multiplier (the run tier the escape came at, a public value):
    // a fist pump below 2×, both fists up to 10×, the roar and jumping cheer above.
    if (name === 'win_cheer' || name === 'win_leap') {
      const lv = Math.max(this.drive, this.driveS, this.peakDrive);
      if (lv < 0.98 && this.actions.has('win_pump')) name = 'win_pump';
      else if (name === 'win_cheer' && lv >= 2.98 && this.actions.has('win_cheer_big')) name = 'win_cheer_big';
    }
    if (name !== 'run' && !this.actions.has(name)) {
      // The crash director's newer reactions fall back to the nearest older one in an older export.
      const NEW_FALLS: Record<string, string> = { fall_pillar: 'fall_gate_b', fall_pillar_b: 'fall_gate_b', fall_trip: 'fall_rock', fall_side_hit: 'fall_rock_b', fall_drop: 'fall_ledge' };
      const fallback = name.startsWith('win') ? 'win' : NEW_FALLS[name] ?? (name.startsWith('fall_') ? name.replace(/_b$/, '').replace('fall_start', 'fall_gate') : null);
      if (!fallback || !this.actions.has(fallback)) return;
      name = fallback as RunnerAnim;
    }
    this.pending = null;
    if (name === this.current) return;
    // Out of the slide, lying back on the stone with the lead leg out straight, a fall rises over a longer
    // blend: over 0.2 s the straight leg swung down through the floor in two frames as the hips came up.
    // (And while the slide is still fading out under the run it handed back to: over the run's short blend the
    // slide's last weight, lying back on the stone, went in a few frames — a rockfall staged just after a
    // slide jolted the hips 20 cm/frame² and snapped a foot 28°.)
    const lying = this.current === 'slide' || (this.weights.get('slide') ?? 0) > 0.02;
    if (lying && name.startsWith('fall_') && !DROPS.has(name)) fade = Math.max(fade, 0.45);
    // An escape called mid obstacle waits for the move to hand back to the run, then for the strike as
    // from the run. (Started at once, win_slide's own run-in played over the move's pose: a 49 cm foot
    // step and a snapped foot as a turn_cut handed straight into the slide.)
    if (name.startsWith('win') && this.obst !== null && this.current === this.obst.name && offset === 0 && fade > 0) {
      this.pending = { name, fade, offset, until: Infinity };
      return;
    }
    if (this.current === 'run' && ONE_SHOT.has(name) && name !== 'start' && offset === 0 && fade > 0) {
      let wait = ((1 - this.phase) % 1) / Math.max(0.5, this.cadence);
      const half = WIN_HALF[name];
      // (win_slide waits for the right strike where it can: its frames before it are only a quick run-in,
      // two strides' knee in three frames, and joined on the left strike the knee snapped 38° at 60x.)
      let slideR = false;
      if (half !== undefined) {
        const waitR = ((1.5 - this.phase) % 1) / Math.max(0.5, this.cadence);
        slideR = name === 'win_slide' && waitR < 0.45;
        if (waitR < wait || slideR) {
          wait = waitR;
          offset = half;
        }
      }
      // Escapes can afford a beat to land on the right foot; falls react almost at once.
      const budget = slideR ? 0.45 : name.startsWith('win') ? 0.34 : 0.12;
      if (wait > 0.001 && wait < budget) {
        this.pending = { name, fade, offset, until: this.t + wait };
        return;
      }
      if (wait >= budget) fade = Math.max(fade, 0.2);
    }
    this.start(name, fade, offset);
  }

  /**
   * Metres the clip has carried him forward (along the way he faces) since the last call, while root
   * motion is on and a fall or escape clip plays; 0 otherwise. Move the root by it each frame.
   */
  /**
   * Seconds into the escape's slowing steps: the playing win clip's own time (its first frames are keyed
   * on the braking curve, CLIP_PACE × brakeCurve(t)), or null while no win clip plays (a cash-out still
   * pending on its strike) and for win_slide, which keeps the game's own braking. Drive the braking root
   * from it and the planted feet stay planted whatever strike or offset the clip joined at.
   */
  escapeClock(): number | null {
    if (!this.current.startsWith('win') || this.current === 'win_slide') return null;
    const a = this.actions.get(this.current);
    return a ? a.time : null;
  }

  takeTravel(): number {
    const t = this.travelOut;
    this.travelOut = 0;
    return t;
  }

  private extractTravel(dt: number): void {
    const hips = this.bones.hips;
    // (Not win_slide: it turns as it travels, and its slide keeps the game's own braking with the pose's carry.)
    const on = this.rootMotion && hips !== undefined && this.current !== 'win_slide' && (this.current.startsWith('fall_') || this.current.startsWith('win'));
    if (!on || !hips) {
      this.rootV = this.speed;
      if (this.travelPrev !== null || this.travelAcc !== 0) {
        this.travelPrev = null;
        this.travelAcc = 0;
        this.travelOut += this.travelPool;
        this.travelPool = this.travelV = 0;
        this.body.position.z = 0;
      }
      return;
    }
    // The hips in the body's own frame (it faces -Z), as the clip alone places them.
    this.body.updateWorldMatrix(true, true);
    const fwd = -this.body.worldToLocal(this.v1.setFromMatrixPosition(hips.matrixWorld)).z;
    if (this.travelPrev === null) this.travelPrev = fwd;
    const d = fwd - this.travelPrev;
    this.travelPrev = fwd;
    this.travelAcc += d;
    // The root (the game's speed and this take together) changes speed by at most TRAVEL_ACCEL, and the
    // body stays held over it. The travel of a blended pose surges as the weights cross (a fall starting a
    // frame after a slide's hand-back, a body slammed to a stop on a pillar): taken as it came, the root and
    // the whole body with it jumped 11-16 cm/frame². What is left over drains in a few frames (the body
    // trails the clip's travel by that much; the pins keep a planted foot where it is).
    this.travelPool += d;
    if (dt > 0) {
      const want = d / dt + (this.travelPool - d) * 6;
      // (Not the escapes: their steps are keyed on the braking the game drives the root by, and the
      // planted feet hold only if the root takes the clip's travel frame for frame.)
      const lim = this.current.startsWith('fall_') ? TRAVEL_ACCEL * dt : Infinity;
      this.travelV = THREE.MathUtils.clamp(want, this.rootV - lim - this.speed, this.rootV + lim - this.speed);
      this.rootV = this.speed + this.travelV;
      const take = this.travelV * dt;
      this.travelPool -= take;
      this.travelOut += take;
    }
    this.body.position.z = this.travelAcc;
  }

  private start(name: RunnerAnim, fade: number, offset: number) {
    // (A new clip measures its travel from its own first frame.)
    this.travelPrev = null;
    // A move taken from the stride starts on the stride itself (its run-in is keyed on the tier's own gait at
    // the floor's pace, its copies sharing the gait mix): a foot planted at the hand-over stays with the clip,
    // as it would in the run, and is pinned only from its next touchdown. (Pinned at once, the pin's ease-in
    // and its let-go at the toe-off rocked the planted foot 24-28° a frame on the move's first frames.)
    if (this.current === 'run' && this.obst?.name === name && name !== 'stumble_land') {
      for (const s of ['L', 'R'] as const) {
        this.feet[s].locked = false;
        this.feet[s].spent = true;
      }
    }
    if (this.obst && this.obst.name !== name) this.obst = null;
    if (this.obstLift > 0.001) {
      this.liftCarry = this.obstLift;
      this.liftCarryV = this.obstLiftV;
    }
    this.obstLift = this.obstLiftV = 0;
    const rate = Math.max(0.2, this.actions.get(this.current)?.timeScale ?? 1);
    this.tail = name === 'run' ? (EVENTS[this.current] ?? []).filter(([at]) => at > this.eventT && at < this.eventT + 0.14).map(([at, foot, s]) => [(at - this.eventT) / rate, foot, s]) : [];
    this.current = name;
    this.fade = Math.max(0.001, fade);
    this.eventT = offset > 0 && offset < 0.04 ? 0 : offset;
    if (name !== 'run' && (this.busy() || this.catchT >= 0)) this.beatOut = true;
    if (name === 'run') {
      for (const k of GAITS) this.actions.get(k)?.play();
    } else {
      const clip = name === 'idle' ? this.idleClip : name;
      const a = this.actions.get(clip)!;
      a.reset();
      a.timeScale = this.obst?.name === name ? this.obst.rate : 1;
      a.time = Math.min(offset, a.getClip().duration);
      a.play();
    }
    if (name === 'idle') this.idleT = 0;
    if (name === 'idle' || name === 'ready') this.peakDrive = 0;
    if (fade <= 0) {
      for (const k of this.weights.keys()) this.weights.set(k, this.isActive(k) ? 1 : 0);
    }
  }

  private isActive(clip: string): boolean {
    if (this.current === 'run') return (GAITS as readonly string[]).includes(clip);
    if (this.current === 'idle') return clip === this.idleClip;
    return this.actions.get(this.current) === this.actions.get(clip);
  }

  /** A look back over the shoulder (cosmetic; `side` +1 = over the right shoulder). */
  glance(side: number): void {
    if (this.current !== 'run' || this.busy()) return;
    this.glanceT = 0;
    this.glanceSide = side >= 0 ? 1 : -1;
  }

  /** A stumble and recover (cosmetic). Returns false if the runner is busy. */
  stumble(): boolean {
    if (this.current !== 'run' || this.busy()) return false;
    this.stumbleT = 0;
    return true;
  }

  /**
   * A duck under a low beam or hanging vines (cosmetic, ~0.7 s): the trunk folds over the hips, the
   * knees give, the head stays up to see the way. Fire it ~0.25 s before the obstacle passes overhead.
   * Returns false if the runner is busy (not running, or another beat is playing).
   */
  duck(): boolean {
    if (this.current !== 'run' || this.busy()) return false;
    this.duckT = 0;
    return true;
  }

  /**
   * A hop over rubble (cosmetic, ~0.45 s): a quick tucked bound on the run, arms out for balance, both
   * feet landing together. Fire it ~0.2 s before the rubble reaches the runner. False if busy.
   */
  hop(): boolean {
    if (this.current !== 'run' || this.busy()) return false;
    this.hopT = 0;
    return true;
  }

  /**
   * A forearm up to shield the eyes from driving rain or a gust (cosmetic, ~1.1 s), the head ducked
   * a touch. The runner fires it himself now and then when the weather turns (see weather()); the
   * world may also call it on a gust. False if busy.
   */
  shield(side = 1): boolean {
    if (this.current !== 'run' || this.busy()) return false;
    this.shieldT = 0;
    this.shieldSide = side >= 0 ? 1 : -1;
    return true;
  }

  /** A reactive beat is playing (glance, stumble, duck, hop, shield): the next one waits. */
  busy(): boolean {
    return this.glanceT >= 0 || this.stumbleT >= 0 || this.duckT >= 0 || this.hopT >= 0 || this.shieldT >= 0;
  }

  get stumbling(): number {
    return this.stumbleT < 0 ? 0 : this.stumbleEnv(this.stumbleT);
  }

  /** Turn the head toward a world point (weight 0..1, eased); null lets the clip lead. */
  lookAt(p: THREE.Vector3 | null, weight = 1): void {
    if (!p) {
      this.look.want = 0;
      return;
    }
    this.look.target.copy(p);
    this.look.want = THREE.MathUtils.clamp(weight, 0, 1);
    this.look.has = true;
  }

  private stumbleEnv(t: number): number {
    return t < 0.12 ? smoothstep(0, 0.12, t) : 1 - smoothstep(0.12, 0.75, t);
  }

  /** `speed` in m/s drives the gait; emits footsteps; runs the procedural layer. */
  update(dt: number, speed: number, rawDt = dt): void {
    this.t += dt;
    this.speed = speed;
    if (this.pending && (this.t >= this.pending.until || (this.current !== 'run' && this.pending.until !== Infinity))) {
      const p = this.pending;
      this.pending = null;
      // Join the clip where the stride will be at the end of this frame: the strike it waited for fell
      // inside the frame, and the mixer is about to advance the clip by all of it. (Started on its first
      // key, a move ran up to a frame ahead of the stride, and the shin snapped ~25° back into step at
      // the start of a leap.) The offset is at most a frame before the key; the mixer's step brings it to
      // or past it before anything reads the clip's time.
      // (The obstacle moves only: their first frames are keyed on the stride itself. A reaction's or an
      // escape's frames before its joining key are its own run-in, not the stride: joined a fraction of a
      // frame early, win_slide played part of a 49 cm foot step.)
      const obst = this.obst !== null && this.obst.name === p.name;
      const ahead = obst && this.current === 'run' ? dt - Math.min(dt, Math.max(0, this.t - p.until)) : 0;
      this.start(p.name, p.fade, p.offset - ahead * (obst ? this.obst!.rate : 1));
    }
    // Obstacle moves: keep step with the run; leap_gap's flight stretches to the gap and its arc with
    // it; each hands back to the gait on the phase it ends on.
    const lift0 = this.obstLift;
    this.obstLift = this.obstLiftV = 0;
    if (this.liftCarry > 0) {
      this.liftCarryV -= 9.81 * dt;
      this.liftCarry = Math.max(0, this.liftCarry + this.liftCarryV * dt);
      if (this.liftCarry === 0) this.liftCarryV = 0;
    }
    if (this.obst && this.current === this.obst.name) {
      const O = OBSTACLES[this.obst.name];
      const a = this.actions.get(this.obst.name)!;
      a.timeScale = this.obst.rate;
      if (this.obst.name === 'vault' && a.time >= VAULT_PLANT[0] && a.time < VAULT_PLANT[1]) a.timeScale = vaultPlantRate(this.speed);
      // Landed, a move's run-out is keyed on the stride at the floor's pace: it keeps the stride's live cadence, not the one the move
      // started on (nothing after the landing is aligned to the set piece). At the start's rate the floor, still gathering speed, ran
      // ahead of the planted foot by what it had gained since (blocks5's second leap: 1.3% at its run-out's last strike).
      else if (O.land > O.takeoff + 0.1 && a.time >= O.land) a.timeScale = obstacleRate(this.cadence);
      if (this.obst.name === 'leap_gap' && a.time >= O.takeoff && a.time < O.land) {
        const nominal = O.land - O.takeoff;
        a.timeScale = nominal / this.obst.flight;
        const u = (a.time - O.takeoff) / nominal;
        // The clip carries a 0.5 s arc; add the rest of a ballistic one for the actual flight.
        // (A shorter flight than the clip's lowers the arc, but on a bell that is flat at the ends: on the
        // plain parabola the lowering went on to the last frame, and the landing foot, already down in
        // the clip, sank 3 cm through the floor at the top tier.)
        const bell = 4 * u * (1 - u);
        const extra = (9.81 / 8) * (this.obst.flight ** 2 - nominal ** 2);
        this.obstLift = (extra < 0 ? bell * bell : bell) * extra;
        this.obstLiftV = dt > 0 ? (this.obstLift - lift0) / dt : 0;
      }
      // Hand back a fade's length before the end, so the move is still playing (in step with the floor)
      // through the cross-fade, not held on its last frame while the floor runs on (at speed, the feet
      // skated 14-21 cm/frame out of a leap).
      // (leap_gap over two: its run-out is keyed on the run, and at the top tiers the gait it hands to
      // leans further; over 0.1 s the head swung 4 cm forward in a frame.)
      // (And the slide: its run-out too; at the top tier the hands swung 34 cm in a frame.)
      const handFade = this.obst.name === 'leap_gap' || this.obst.name === 'slide' ? 0.2 : 0.1;
      if (a.time >= O.duration - handFade * a.timeScale - 0.005) {
        this.obst = null;
        this.start('run', handFade, 0);
        // The run joins at the phase the clip has reached (its last frames step on at OBST_CADENCE to
        // O.to on the final frame), not at O.to a frame or so early: that jump snapped the shins.
        this.phase = (((O.to + (a.time - O.duration) * OBST_CADENCE) % 1) + 1) % 1;
        // An escape that waited for the move now waits for the stride's strike, as from the run.
        if (this.pending && this.pending.until === Infinity) {
          const p = this.pending;
          this.pending = null;
          this.play(p.name, p.fade, p.offset);
        }
      }
    }
    // Burst clip hands over to the gait on its final plant (it ends on a left strike).
    if (this.current === 'start') {
      const a = this.actions.get('start')!;
      const dur = a.getClip().duration;
      if (a.time >= dur - 0.06) {
        // (Its last key is the run's left strike exactly: a long cross-fade from the clip, which stops
        // there, into the moving run dragged the planted foot along at half the floor's speed. And the
        // run joins at the phase the clip has reached, not at 0 a couple of frames early: that jump
        // snapped the trailing shin ~27°.)
        this.start('run', 0.03, 0);
        this.phase = ((a.time - dur) * this.cadence + 1) % 1;
      }
    }
    // Idle variety: the idle clips take turns (settle, look around, shake out for the run).
    if (this.current === 'idle' && this.actions.has('idle_b')) {
      this.idleT += dt;
      const a = this.actions.get(this.idleClip)!;
      if (this.idleT > a.getClip().duration - 0.5) {
        const have = IDLES.filter((n) => this.actions.has(n));
        this.idleClip = have[(have.indexOf(this.idleClip as (typeof IDLES)[number]) + 1) % have.length]!;
        const b = this.actions.get(this.idleClip)!;
        b.reset();
        b.play();
        this.fade = 0.8;
        this.idleT = 0;
      }
    }

    // Gait: the run tier blends run → sprint → dash on one stride phase, and the cadence is set so the
    // planted foot keeps pace with the floor (speed / stride length of the blend). Turnover tops out
    // near an elite sprinter's (~5 steps/s), a touch higher in the desperate dash.
    // (Not eased down while he still runs on at the pace he had: the cash-out's run-on keeps the round's speed
    // for a beat with the tier back at 0, and easing the gait down from the dash to the slowest blend that
    // fits that pace (gaitDriveFloor) put him on a sprint/dash blend whose planted foot drifted 2.5-3 cm a
    // frame at 62x. It eases down once he slows, and at rest; and only where the run's own stride cannot carry
    // the pace: below that the floor is the plain run and the ease-down is as it was.)
    const dMax = this.actions.has('dash') ? 4 : 2.2;
    const floor = gaitDriveFloor(speed, dMax);
    const pacing = this.current === 'run' && floor > 0 && this.drive < this.driveS && speed >= this.speedPrev - 1e-3;
    if (!pacing) this.driveS += (this.drive - this.driveS) * (1 - Math.exp(-dt * 1.5));
    if (this.current === 'run' || this.current === 'start') this.peakDrive = Math.max(this.peakDrive, this.drive);
    const d = Math.max(Math.min(this.driveS, dMax), floor);
    const mix: Record<string, number> = gaitMix(d);
    this.contact = GAITS.reduce((a, g) => a + (mix[g] ?? 0) * CONTACT[g], 0);
    const cadence = gaitCadence(speed, d);
    this.cadence = cadence;
    const prevPhase = this.phase;
    // (And while the stride is still fading out under the next clip: frozen on its phase, the arms and legs
    // of a fast run stopped dead mid-swing at the hand-over — the hands "jumped" 13 cm at a 62× cash-out.)
    const gaitFading = GAITS.some((g) => (this.weights.get(g) ?? 0) > 0.001);
    // (Anim round 10: under a fall the stride steps on at the fall's own run-in cadence. His speed is braked away in
    // ~6 frames, and on the braked cadence the fading stride fell a fifth of a cycle behind the same stride in the
    // clip: the blend of the two stopped and jerked the knees 25° in a frame.)
    const step = this.current.startsWith('fall_') ? FALL_CADENCE : cadence;
    if (this.current === 'run' || this.obst || gaitFading) this.phase = (this.phase + dt * step) % 1;
    if (dt > 0) {
      const a = (speed - this.speedPrev) / dt;
      this.accel += (THREE.MathUtils.clamp(a, -12, 12) - this.accel) * (1 - Math.exp(-dt * 4));
    }
    this.speedPrev = speed;
    for (const k of GAITS) {
      const a = this.actions.get(k);
      if (!a) continue;
      a.timeScale = 0;
      a.time = this.phase * a.getClip().duration;
    }

    // Weights: fade toward the active state, normalise so the pose never sags toward bind.
    const rate = dt / this.fade;
    let sum = 0;
    for (const [k, w] of this.weights) {
      const target = this.isActive(k) ? 1 : 0;
      const nw = target > w ? Math.min(target, w + rate) : Math.max(target, w - rate);
      this.weights.set(k, nw);
    }
    const gaitW = Math.max(...GAITS.map((g) => this.weights.get(g) ?? 0));
    const split = new Map<string, number>();
    for (const [k, w] of this.weights) {
      // Cross-fades of 0.2 s and more are eased (smoothstep: the two sides still sum to 1): linear, the blended pose and the
      // clips' root travel changed rate at a fade's start and end (a hip jump where the run hands over
      // to a fall under root motion).
      // (Only into the falls, which hand the run's travel to the root; short fades stay linear: eased, their
      // middle runs 1.5x faster and a pose snaps, as the hands did into the 62x slide.)
      const x = (this.fade >= 0.2 && this.current.startsWith('fall_') ? smoothstep(0, 1, w) : w) * (mix[k] ?? 1);
      split.set(k, x);
      sum += x;
    }
    for (const [k, x] of split) {
      const a = this.actions.get(k)!;
      const w = sum > 0 ? x / sum : 0;
      const copies = this.strideCopies.get(k);
      if (w > 0.001) {
        if (!a.isRunning() && !(ONE_SHOT.has(k) && a.time > 0)) a.play();
        a.enabled = true;
        if (copies) this.strideShare(a, w, copies, mix);
        else a.setEffectiveWeight(w);
      } else if (a.isRunning() || a.enabled) {
        a.setEffectiveWeight(0);
        if (copies) for (const c of Object.values(copies)) c.stop();
        if (!this.isActive(k)) {
          a.stop();
          this.weights.set(k, 0);
        }
      }
    }
    // The layers below (breath, look, air, secondary, foot IK) rotate bones on top of the clip. three's
    // mixer only writes a bone whose clip value changed since its last write, so on a clip holding still
    // (a fall's lying tail, a standing hold) those rotations piled up frame on frame: the breath wound the
    // shoulders to 60° and the air layer folded knees and elbows past their stops. So every frame starts
    // from the clips' own pose of the last frame, and the pose the mixer leaves is kept for the next.
    for (const [b, q] of this.clipPose) b.quaternion.copy(q);
    this.mixer.update(dt);
    for (const [b, q] of this.clipPose) q.copy(b.quaternion);
    this.extractTravel(dt);
    this.overlays(dt);
    this.airLayer(dt, rawDt);
    this.limitArmTwist();

    // Footfalls.
    const k = Math.min(1, speed / 10);
    if (this.tail.length) {
      for (const e of this.tail) if ((e[0] -= dt) <= 0) this.step(e[1], e[2] * Math.max(0.35, k));
      this.tail = this.tail.filter((e) => e[0] > 0);
    }
    if (this.current === 'run' && gaitW > 0.5) {
      if (prevPhase > this.phase) this.step('L', k);
      else if (prevPhase < 0.5 && this.phase >= 0.5) this.step('R', k);
    } else {
      const ev = EVENTS[this.current];
      const a = this.actions.get(this.current);
      if (ev && a) {
        const t0 = this.eventT;
        const t1 = a.time;
        for (const [at, foot, s] of ev) if (at > t0 && at <= t1) this.step(foot, s * Math.max(0.35, k));
        this.eventT = t1;
      }
    }

    // Stairs: lean into a climb, sit back on a descent; bank into turns. Accelerating, the body tips
    // forward from the ankles (the drive phase of a sprint start); easing off, it straightens.
    const drivePhase = this.current === 'run' || this.current === 'start' ? THREE.MathUtils.clamp(this.accel * 0.022, -0.05, 0.16) : 0;
    // Reaching a flight (the grade under him crosses a few percent): a check of the stride, eyes to the
    // treads. The world's own lip test only fires on steep flights; this catches the gentle ones too.
    this.stairCool -= dt;
    const sl = THREE.MathUtils.clamp(this.slope, -0.5, 0.5);
    if (this.current === 'run' && Math.abs(sl) > 0.07 && Math.abs(this.slopePrev) <= 0.07 && this.stairCool <= 0) {
      this.catchStep(sl);
      this.stairCool = 2.5;
    }
    this.slopePrev = sl;
    this.stairW += ((this.current === 'run' ? sl : 0) - this.stairW) * (1 - Math.exp(-dt * 5));
    // Into a climb from the ankles, more than a descent sits back (which keeps the eyes on the treads).
    const lean = this.lean + drivePhase + sl * (sl > 0 ? 0.6 : 0.45);
    this.turn(dt, speed);
    // The body faces −Z: a forward pitch is a negative rotation about X (positive tipped him back).
    this.body.rotation.x = THREE.MathUtils.lerp(this.body.rotation.x, -lean, 1 - Math.exp(-dt * 4));

    // Exertion builds with running (faster in the high tiers) and recovers slowly at rest.
    if (this.current === 'run' || this.current === 'start') this.exertion = Math.min(1, this.exertion + dt * (0.03 + 0.012 * speed));
    else this.exertion = Math.max(0, this.exertion - dt * 0.035);
    this.weather(dt);
    this.breathe(dt);
    this.holdLife(dt);
    this.lookLayer(dt);
    this.secondary(dt);
    this.plantFeet(dt);
  }

  /**
   * An obstacle move (jump_log, leap_gap, slide, vault, turn_cut_L/R, stumble_land), blended out of the
   * gait and back into it. It waits for its start foot (at most one stride) and returns that wait in
   * seconds, or -1 if he is not running. `distance` (m) is leap_gap's gap: the flight and its arc scale
   * to it. stumble_land replaces a jump's or leap's landing: call it at the landing (it starts at once).
   * Timings: OBSTACLES / obstacleTiming(name, runner.cadence, speed, distance).
   */
  /**
   * How much of the obstacle director's nudge to the floor's speed this frame may carry (mean 1 over a
   * stride): in the plain run, mostly while both feet are off the floor. Carried evenly, the floor ran up to
   * 12-20% ahead of or behind the stride, and every planted foot slid by it (~3 cm/frame); in the air it is
   * a longer or a shorter bound. A fall or an escape takes it as it comes; a move, below.
   */
  groundNudgeGate(): number {
    const gaitW = Math.max(...GAITS.map((g) => this.weights.get(g) ?? 0));
    // A move takes it as the run does over its run-in (keyed on the stride), whole in its flight, and not at all
    // once it has landed: its run-out is keyed on the floor's pace, and the director's approach to the next
    // piece, nudging the floor through it, slid the planted foot 3-4 cm a frame (a leap's run-out at 5x).
    if (this.obst && this.current === this.obst.name) {
      const O = OBSTACLES[this.obst.name];
      const t = this.actions.get(this.obst.name)?.time ?? 0;
      if (t >= O.land) return 0;
      if (t >= O.takeoff) return 1;
      return 0.5 + 0.5 * flightGate(this.phase, this.contact);
    }
    if (this.current !== 'run' || gaitW < 0.99) return 1;
    // Half of it evenly, half in the flights: all of it in the air made the floor surge a third faster
    // mid-flight (8-14 cm/frame² at the hand-overs); half leaves a planted foot ≤ ~1.5 cm/frame.
    return 0.5 + 0.5 * flightGate(this.phase, this.contact);
  }

  /**
   * Hook for the obstacle director (cinematics, round 13): the gait phase and cadence, so a set piece
   * can be placed where his start foot will land (read-only).
   */
  gait(): { phase: number; cadence: number; running: boolean } {
    return { phase: this.phase, cadence: this.cadence, running: this.current === 'run' && !this.obst && !this.pending };
  }

  obstacle(name: Obstacle, opts: { distance?: number } = {}): number {
    if (!this.actions.has(name)) return -1;
    const fromAir = name === 'stumble_land' && this.obst !== null && this.current === this.obst.name && this.obst.name !== 'stumble_land';
    if (this.current !== 'run' && !fromAir) return -1;
    const rate = fromAir ? this.obst!.rate : obstacleRate(this.cadence);
    this.obst = { name, rate, flight: name === 'leap_gap' ? leapFlight(opts.distance ?? 2.25, this.speed) : 0 };
    const O = OBSTACLES[name];
    // (The cuts over 0.15 s: they plant on the stride keyed on the run, and at the top tier the gait's
    // foot differs by ~15°; over 0.08 s it turned into the cut 28° in a frame.)
    const fade = fromAir ? 0.06 : name.startsWith('turn_cut') ? 0.15 : 0.08;
    const wait = O.from < 0 ? 0 : ((O.from - this.phase + 1) % 1) / Math.max(0.5, this.cadence);
    if (wait < 0.01 || wait > 0.98 / Math.max(0.5, this.cadence)) {
      this.pending = null;
      this.start(name, fade, 0);
      return 0;
    }
    this.pending = { name, fade, offset: 0, until: this.t + wait };
    return wait;
  }

  /**
   * A move's weight `w` shared between it (the run's stride) and its stride copies by the gait mix; the
   * copies are held on the move's own time and rate (the mixer then steps all of them alike).
   */
  private strideShare(a: THREE.AnimationAction, w: number, copies: Partial<Record<'sprint' | 'dash', THREE.AnimationAction>>, mix: Record<string, number>): void {
    let own = mix.run ?? 1;
    for (const g of ['sprint', 'dash'] as const) {
      const c = copies[g];
      const m = mix[g] ?? 0;
      if (!c) {
        own += m;
        continue;
      }
      if (m * w > 0.001) {
        // (Restarted with the move, or caught up after it; a finished copy is clamped and paused.)
        if (!c.isRunning() || c.time > a.time + 1e-4) {
          c.reset();
          c.play();
        }
        c.timeScale = a.timeScale;
        c.time = a.time;
        c.setEffectiveWeight(m * w);
      } else if (c.isRunning()) c.stop();
    }
    a.setEffectiveWeight(own * w);
  }

  /** A footfall: on planks the boards give under it (see plank in overlays); then the world's cue. */
  private step(foot: Foot, k: number): void {
    if (this.t - this.stepAt[foot] < 0.15 && this.t >= this.stepAt[foot]) return; // (one strike, called by the move and by the stride both)
    this.stepAt[foot] = this.t;
    if (this.surface === 'wood') this.plankV -= 0.32 * Math.min(1, k + 0.3);
    this.onFootstep(foot, k);
  }

  /**
   * Into a bend: he banks from the ankles against the turn's pull (a share of the lean the speed and the
   * turn rate call for, atan(v·ω/g)), starting as the bend comes up rather than when it is already under
   * him, and the turn is led from the top: eyes and head first, then the shoulders, the hips following on
   * the path. (The body used to rotate rigidly with the path, upright until the turn had begun.)
   */
  private turn(dt: number, speed: number): void {
    const ahead = THREE.MathUtils.clamp(this.turnAhead, -1.2, 1.2);
    const omega = 0.5 * this.yawRate + 0.5 * (ahead / 0.45);
    const onFeet = this.current === 'run' || this.obst !== null || this.current === 'start';
    // (+ about the body's Z tips him to his left: into a left turn. The old roll had it the other way out.)
    // From the lateral acceleration v·ω (v²/r): the physical lean atan(a/g), compressed so a gentle bend
    // reads 8-12° and the sharpest cut at the top tier ~18°. (Half the physical lean, capped at 23°, tilted
    // him like a skier on every bend.)
    const phys = Math.atan(Math.abs(speed * omega) / 9.81);
    // (A turn cut leans into the turn in its own keys (~8°): the layer adds less there.)
    const cutK = this.current.startsWith('turn_cut') ? 0.5 : 1;
    const bankTo = onFeet ? Math.sign(omega) * BANK_MAX * cutK * (1 - Math.exp(-phys / BANK_SOFT)) : this.roll;
    this.bank += (bankTo - this.bank) * (1 - Math.exp(-dt * 5));
    this.body.rotation.z = this.bank;
    // (A turn cut keys its own lead.)
    const leadTo = onFeet && !this.current.startsWith('turn_cut') ? THREE.MathUtils.clamp(ahead, -1, 1) : 0;
    this.turnLead += (leadTo - this.turnLead) * (1 - Math.exp(-dt * 8));
    const l = this.turnLead;
    if (Math.abs(l) < 1e-3) return;
    const b = this.bones;
    this.rotate(b.spine, 0, 0.06 * l, 0);
    this.rotate(b.chest, 0, 0.12 * l, 0);
    this.rotate(b.neck, 0, 0.14 * l, 0);
    this.rotate(b.head, 0, 0.22 * l, 0);
  }

  /** A catch step at the lip of a flight of stairs: a check, eyes down to the steps, arms out a touch. */
  catchStep(dir: number): void {
    if (this.current !== 'run' || this.catchT >= 0 || this.stumbleT >= 0) return;
    this.catchT = 0;
    this.catchDir = dir >= 0 ? 1 : -1;
  }

  /**
   * The secondary-motion layer in the air: on top of the clip, the arms keep reaching and clawing, the legs
   * kick (knees only ever bend further: the hinge holds), the trunk twists and rolls, the head looks about,
   * and the trunk and head lag the body's change of vertical speed on springs (the take-off, the drop, the
   * landing). It runs on real time, so a crash's slow motion slows the fall, not the struggle.
   */
  private airLayer(dt: number, rawDt: number): void {
    const a = this.actions.get(this.current);
    const want = a ? airWeight(this.current, a.time) : 0;
    const rt = Math.max(rawDt, dt);
    this.airW += (want - this.airW) * (1 - Math.exp(-rt * 14));
    const s = this.airSpr;
    const hips = this.bones.hips;
    if (hips && dt > 0) {
      hips.updateWorldMatrix(true, false);
      const y = this.v1.setFromMatrixPosition(hips.matrixWorld).y;
      const vy = (y - this.airPrevY) / dt;
      this.airPrevY = y;
      // Teleports (a new round) must not kick the springs.
      const dv = Number.isFinite(vy) && Math.abs(vy) < 30 ? vy - this.airVy : 0;
      if (Math.abs(vy) < 30) this.airVy = vy;
      const kick = AIR_SPANS[this.current] ? THREE.MathUtils.clamp(dv / dt, -60, 60) : 0;
      // A sudden drop pitches the trunk back and lifts the head; a landing folds them forward.
      s.pitch.step(0, -kick * 0.05, rt, -0.22, 0.22);
      s.head.step(0, -kick * 0.07, rt, -0.28, 0.28);
    }
    this.rotate(this.bones.chest, s.pitch.x, 0, 0);
    this.rotate(this.bones.head, s.head.x, 0, 0);
    const w = this.airW;
    if (w < 0.01) return;
    this.airT += rt;
    const A = AIR_SPANS[this.current] ?? { arms: 0, legs: 0, trunk: 0 };
    const t = this.airT;
    const n = (f: number, ph: number) => Math.sin(2 * Math.PI * f * t + ph);
    const ga = A.arms * w;
    const gl = A.legs * w;
    const gt = A.trunk * w;
    // Arms: reach and claw (the shoulder swings and spreads, the elbow works), the sides out of step.
    for (const [side, sg, ph] of [['L', 1, 0], ['R', -1, 2.1]] as const) {
      this.rotate(this.bones[`upper_arm${side}`], ga * (0.32 * n(2.3, ph) + 0.12 * n(3.9, ph + 1)), 0, sg * ga * (0.22 * n(1.7, ph + 0.5) + 0.08 * n(4.3, ph)));
      this.rotate(this.bones[`forearm${side}`], -ga * (0.3 + 0.28 * n(2.9, ph + 0.7)), 0, 0);
    }
    // Legs: a kick at the hip and a knee that pumps (it only bends further), the feet flicking.
    for (const [side, ph] of [['L', 0.4], ['R', 3.3]] as const) {
      const f = this.feet[side];
      this.rotate(f.thigh, gl * (0.26 * n(2.1, ph) + 0.08 * n(3.7, ph + 1.3)), 0, 0);
      this.rotate(f.shin, gl * (0.22 + 0.22 * n(2.6, ph + 0.9)), 0, 0);
      this.rotate(f.foot, gl * 0.14 * n(3.1, ph + 2), 0, 0);
    }
    // Trunk: twist and roll; the head looks about.
    this.rotate(this.bones.spine, 0, gt * 0.07 * n(1.3, 0.2), gt * 0.05 * n(1.1, 1.4));
    this.rotate(this.bones.chest, gt * 0.05 * n(1.9, 2.2), gt * 0.1 * n(1.3, 0.9), gt * 0.06 * n(1.6, 0.3));
    this.rotate(this.bones.neck, gt * 0.06 * n(1.7, 1.1), gt * 0.1 * n(1.2, 2.6), 0);
    this.rotate(this.bones.head, gt * 0.1 * n(2.2, 0.4), gt * 0.16 * n(1.5, 1.8), gt * 0.06 * n(1.9, 0.6));
  }

  /** Additive beats on top of the gait: a glance back, a stumble and recover, a catch step. */
  private overlays(dt: number): void {
    const b = this.bones;
    let lift = 0;
    // A reaction or a new state cut a beat short: it fades out over 0.15 s instead of snapping off.
    if (this.beatOut) {
      this.beatGain = Math.max(0, this.beatGain - dt / 0.15);
      if (this.beatGain <= 0) {
        this.glanceT = this.stumbleT = this.duckT = this.hopT = this.catchT = this.shieldT = -1;
        this.beatOut = false;
        this.beatGain = 1;
      }
    }
    const G = this.beatGain;
    // No two strides alike: every stride eases toward fresh small offsets. (Anim round 9: about twice as much, and
    // through the whole upper body: how far the trunk leans and turns, each arm's swing, elbow and wrist on its own,
    // the shoulders; and eased in and out with the run, where it switched on and off with it. Only from the waist up:
    // the planted feet are the clip's own.)
    this.varyW += ((this.current === 'run' ? Math.min(1, this.speed / 6) : 0) - this.varyW) * (1 - Math.exp(-dt * 6));
    if (this.varyW > 0.01) {
      this.varyT += dt * this.cadence;
      if (this.varyT >= 1) {
        this.varyT = 0;
        this.varyA = this.varyB;
        this.varyB = this.varyB.map(() => this.vary.range(-1, 1));
      }
      const u = smoothstep(0, 1, this.varyT);
      const v = this.varyA.map((a, i) => (a + (this.varyB[i]! - a) * u) * this.varyW);
      this.rotate(b.spine, 0.022 * v[5]!, 0, 0.015 * v[2]!);
      this.rotate(b.chest, 0.012 * v[5]!, 0.04 * v[3]!, 0.022 * v[2]!);
      this.rotate(b.neck, -0.02 * v[5]!, 0.02 * v[1]!, 0);
      this.rotate(b.head, 0.03 * v[0]!, 0.04 * v[1]!, 0.028 * v[2]!);
      this.rotate(b.shoulderL, 0, 0, 0.025 * v[6]!);
      this.rotate(b.shoulderR, 0, 0, -0.025 * v[7]!);
      this.rotate(b.upper_armL, -0.09 * v[4]!, 0, 0.035 * v[3]!);
      this.rotate(b.upper_armR, 0.08 * v[8]!, 0, -0.035 * v[1]!);
      this.rotate(b.forearmL, 0.1 * v[7]!, 0, 0);
      this.rotate(b.forearmR, 0.1 * v[6]!, 0, 0);
      this.rotate(b.handL, 0.09 * v[0]!, 0, 0);
      this.rotate(b.handR, 0.09 * v[3]!, 0, 0);
    }
    if (Math.abs(this.stairW) > 0.005) {
      const up = Math.max(0, this.stairW) * 6;
      const dn = Math.max(0, -this.stairW) * 6;
      this.rotate(b.neck, -0.08 * (up + 1.6 * dn), 0, 0);
      this.rotate(b.head, -0.05 * (up + 1.6 * dn), 0, 0);
      this.rotate(b.upper_armL, 0, 0, 0.12 * dn);
      this.rotate(b.upper_armR, 0, 0, -0.12 * dn);
      lift += -0.02 * dn;
    }
    if (this.catchT >= 0) {
      this.catchT += dt;
      const t = this.catchT;
      const e = (t < 0.1 ? smoothstep(0, 0.1, t) : 1 - smoothstep(0.1, 0.55, t)) * G;
      const up = this.catchDir;
      // Climbing: the chest pitches in and the knees come up; descending: sit back, arms out.
      this.rotate(b.spine, -0.1 * e * up, 0, 0);
      this.rotate(b.neck, -0.14 * e, 0, 0);
      this.rotate(b.head, -0.1 * e, 0, 0);
      this.rotate(b.upper_armL, 0, 0, 0.25 * e * (up < 0 ? 1.6 : 1));
      this.rotate(b.upper_armR, 0, 0, -0.25 * e * (up < 0 ? 1.6 : 1));
      lift += -0.035 * e;
      if (t > 0.6) this.catchT = -1;
    }
    if (this.glanceT >= 0) {
      this.glanceT += dt;
      const t = this.glanceT;
      const g = smoothstep(0, 0.25, t) * (1 - smoothstep(0.6, 0.95, t)) * G;
      const s = -this.glanceSide;
      // Up-pointing bones yaw about local Y; the shoulder drops a touch as the chest turns.
      this.rotate(b.spine, 0, s * 0.13 * g, 0);
      this.rotate(b.chest, 0, s * 0.28 * g, 0);
      this.rotate(b.neck, 0.05 * g, s * 0.5 * g, 0);
      this.rotate(b.head, 0.05 * g, s * 0.45 * g, -s * 0.05 * g);
      if (t > 0.95) this.glanceT = -1;
    }
    if (this.stumbleT >= 0) {
      this.stumbleT += dt;
      const e = this.stumbleEnv(this.stumbleT) * G;
      // Pitch forward, head up to find the way, arms thrown wide for balance, a dip.
      this.rotate(b.spine, -0.22 * e, 0, 0.05 * e);
      this.rotate(b.chest, -0.15 * e, 0, 0);
      this.rotate(b.neck, 0.2 * e, 0, 0);
      this.rotate(b.head, 0.15 * e, 0, 0);
      this.rotate(b.upper_armL, -0.3 * e, 0, 0.7 * e);
      this.rotate(b.upper_armR, -0.3 * e, 0, -0.7 * e);
      // The dip comes from the knees (no feet through the floor).
      this.rotate(this.feet.L.thigh, -0.18 * e, 0, 0);
      this.rotate(this.feet.R.thigh, -0.18 * e, 0, 0);
      this.rotate(this.feet.L.shin, 0.36 * e, 0, 0);
      this.rotate(this.feet.R.shin, 0.36 * e, 0, 0);
      lift += -0.07 * e;
      if (this.stumbleT > 0.8) this.stumbleT = -1;
    }
    if (this.duckT >= 0) {
      this.duckT += dt;
      const t = this.duckT;
      const e = (t < 0.16 ? smoothstep(0, 0.16, t) : 1 - smoothstep(0.42, 0.72, t)) * G;
      // Fold at the hips and give at the knees; the head comes up so the eyes stay on the way.
      this.rotate(b.spine, -0.34 * e, 0, 0);
      this.rotate(b.chest, -0.22 * e, 0, 0);
      this.rotate(b.neck, 0.3 * e, 0, 0);
      this.rotate(b.head, 0.2 * e, 0, 0);
      this.rotate(b.upper_armL, -0.15 * e, 0, 0.12 * e);
      this.rotate(b.upper_armR, -0.15 * e, 0, -0.12 * e);
      this.rotate(this.feet.L.thigh, -0.28 * e, 0, 0);
      this.rotate(this.feet.R.thigh, -0.28 * e, 0, 0);
      this.rotate(this.feet.L.shin, 0.55 * e, 0, 0);
      this.rotate(this.feet.R.shin, 0.55 * e, 0, 0);
      lift += -0.11 * e;
      if (t > 0.72) this.duckT = -1;
    }
    if (this.hopT >= 0) {
      const t0 = this.hopT;
      this.hopT += dt;
      const T = 0.44;
      const u = Math.min(1, this.hopT / T);
      // A ballistic bound (~20 cm), knees tucked at the top, arms out; both feet land together.
      const e = Math.sin(Math.PI * u) * G;
      this.rotate(this.feet.L.thigh, -0.6 * e, 0, 0);
      this.rotate(this.feet.R.thigh, -0.45 * e, 0, 0);
      // (The tuck goes on top of the stride, whose swing leg may already be folded heel to seat: added in
      // full, the knee closed past 175° and flipped into a reverse bend. Capped at the knee's own range.)
      const tuck = (s: THREE.Bone | undefined, a: number) => {
        if (s) this.rotate(s, Math.max(0, Math.min(a, KNEE_MAX - 2 * Math.acos(Math.min(1, Math.abs(s.quaternion.w))))), 0, 0);
      };
      tuck(this.feet.L.shin, 1.0 * e);
      tuck(this.feet.R.shin, 0.85 * e);
      this.rotate(b.spine, -0.1 * e, 0, 0);
      this.rotate(b.upper_armL, -0.2 * e, 0, 0.45 * e);
      this.rotate(b.upper_armR, -0.2 * e, 0, -0.45 * e);
      // (The lift fades with the beat, eased, as its pose does: cut short by a crash mid-bound, it held its
      // 17-20 cm until the fade ended and dropped in a frame, the hips with it: 20 cm/frame² at the fall's
      // f4-5, fall_gate, fall_rock and fall_chasm alike.)
      lift += 0.8 * u * (1 - u) * (1 - smoothstep(0.85, 1, u) * 0.2) * smoothstep(0, 1, G);
      if (t0 < T && this.hopT >= T) {
        this.step('L', 0.85);
        this.step('R', 0.85);
      }
      if (this.hopT > T + 0.05) this.hopT = -1;
    }
    if (this.shieldT >= 0) {
      this.shieldT += dt;
      const t = this.shieldT;
      const e = (t < 0.2 ? smoothstep(0, 0.2, t) : 1 - smoothstep(0.8, 1.1, t)) * G;
      // The shielding arm leaves the pump: its pose blends to a forearm across the brow.
      const R = this.shieldSide > 0;
      const ua = R ? b.upper_armR : b.upper_armL;
      const fa = R ? b.forearmR : b.forearmL;
      const sg = R ? -1 : 1;
      if (ua && fa) {
        ua.quaternion.slerp(this.qa.setFromEuler(this.eu.set(-1.5, 0.35 * sg, 0.3 * sg)), e);
        fa.quaternion.slerp(this.qa.setFromEuler(this.eu.set(-2.05, 0, 0)), e);
      }
      this.rotate(b.neck, -0.1 * e, -0.15 * sg * e, 0);
      this.rotate(b.head, -0.08 * e, -0.1 * sg * e, 0);
      this.rotate(b.chest, -0.05 * e, 0.06 * sg * e, 0);
      if (t > 1.1) this.shieldT = -1;
    }
    // Plank flex: a stiff, lightly damped spring (~6 Hz) kicked down at each footfall on wood, so the
    // stride gets a soft give and a little rebound; on stone it settles to rest.
    if (this.surface !== 'wood') this.plankV *= Math.exp(-dt * 20);
    const w0 = 2 * Math.PI * 6;
    const n = Math.ceil(Math.min(dt, 0.1) / (1 / 240));
    for (let i = 0; i < n; i++) {
      this.plankV += (-w0 * w0 * this.plankY - 2 * 0.35 * w0 * this.plankV) * (Math.min(dt, 0.1) / n);
      this.plankY += this.plankV * (Math.min(dt, 0.1) / n);
    }
    this.plankY = THREE.MathUtils.clamp(this.plankY, -0.03, 0.015);
    lift += this.plankY + this.obstLift + this.liftCarry;
    this.rotate(b.chest, this.plankY * 2.5, 0, 0);
    this.body.position.y = lift;
  }

  /** Weather: wet through in the rain (slowly), and now and then a hand up against it or a gust. */
  private weather(dt: number): void {
    const wetTarget = Math.min(1, causticUniforms.uRainWet.value * 1.2);
    const k = 1 - Math.exp(-dt * (wetTarget > runnerWet.value ? 0.35 : 0.08));
    runnerWet.value += (wetTarget - runnerWet.value) * k;
    if (this.current !== 'run' || this.busy() || dt <= 0) {
      this.gustPrev = worldMood.gust;
      return;
    }
    const gustHit = worldMood.gust > 0.55 && this.gustPrev <= 0.55;
    this.gustPrev = worldMood.gust;
    const rainy = runnerWet.value > 0.35 && worldMood.drive > 0.6;
    if ((gustHit && this.weatherRng.chance(0.6)) || (rainy && this.weatherRng.chance(dt * 0.07))) this.shield(this.weatherRng.chance(0.5) ? 1 : -1);
  }

  /** Breathing: slow and shallow when fresh, quick and heaving when spent (visible at rest). */
  private breathe(dt: number): void {
    const x = this.exertion;
    // Running, the breath mostly hides in the stride, except at the top tiers where it heaves.
    const rest = this.current === 'run' ? 0.25 + 0.55 * smoothstep(2.5, 4, this.driveS) : 1;
    const rate = 0.28 + 0.75 * x + 0.25 * smoothstep(2.5, 4, this.driveS);
    this.breathPh += dt * rate * Math.PI * 2;
    const s = Math.sin(this.breathPh);
    // Inhale: chest lifts and opens, shoulders rise; a faster, sharper intake when winded.
    const inhale = (s > 0 ? s : s * 0.7) * (0.012 + 0.045 * x) * rest;
    // Winded, he breathes through the mouth: the jaw hangs open a little and drops on each intake.
    this.jawOpen = smoothstep(0.25, 0.9, x) * (0.06 + 0.09 * Math.max(0, s));
    this.rotate(this.bones.chest, inhale, 0, 0);
    this.rotate(this.bones.spine, inhale * 0.4, 0, 0);
    this.rotate(this.bones.neck, -inhale * 0.8, 0, 0);
    this.rotate(this.bones.shoulderL, 0, 0, inhale * 0.6);
    this.rotate(this.bones.shoulderR, 0, 0, -inhale * 0.6);
  }

  /**
   * After a fall's last key the clip holds its end pose for the whole result (5-6 s): he stood or lay
   * there as a statue. Once the clip has ended he stays alive: winded breathing that heaves the chest and
   * shoulders, the head drifting (a look round, down, back), and now and then a stir of an arm, slow and
   * small, eased in over a second so the clip's own end settles first.
   */
  private holdLife(dt: number): void {
    const a = this.current.startsWith('fall_') ? this.actions.get(this.current) : undefined;
    const ended = a !== undefined && a.time >= a.getClip().duration - 0.02;
    this.holdT = ended ? this.holdT + dt : 0;
    if (this.holdT <= 0) return;
    const k = smoothstep(0, 1.2, this.holdT);
    const T = this.holdT;
    const tw = Math.PI * 2;
    const b = this.bones;
    // Winded: ~0.45 breaths/s, the intake sharper than the release, slowly easing over ten seconds.
    const br = Math.sin(tw * 0.45 * T);
    const heave = (br > 0 ? br : 0.6 * br) * (0.05 - 0.02 * smoothstep(2, 10, T)) * k;
    this.rotate(b.chest, heave, 0, 0);
    this.rotate(b.spine, heave * 0.5, 0, 0);
    this.rotate(b.neck, -heave * 0.6, 0, 0);
    this.rotate(b.shoulderL, 0, 0, heave * 0.9);
    this.rotate(b.shoulderR, 0, 0, -heave * 0.9);
    this.jawOpen = Math.max(this.jawOpen, (0.09 + 0.1 * Math.max(0, br)) * k * (1 - 0.5 * smoothstep(3, 10, T)));
    // The head drifts: a slow look about, a drop and a lift.
    this.rotate(b.neck, 0.05 * Math.sin(tw * 0.11 * T + 0.7) * k, 0.12 * Math.sin(tw * 0.07 * T + 1.3) * k, 0);
    this.rotate(b.head, 0.06 * Math.sin(tw * 0.13 * T + 2.1) * k, 0.1 * Math.sin(tw * 0.09 * T) * k, 0.04 * Math.sin(tw * 0.05 * T) * k);
    // A stir every few seconds, alternating arms: the forearm draws in and the hand turns, then settles.
    const cyc = 3.6;
    const ph = (T + 1.4) / cyc;
    const u = ph - Math.floor(ph);
    const bump = u < 0.4 ? Math.sin((Math.PI * u) / 0.4) ** 2 : 0;
    const side = Math.floor(ph) % 2 === 0 ? 'L' : 'R';
    this.rotate(b[`forearm${side}`], -0.22 * bump * k, 0, 0);
    this.rotate(b[`upper_arm${side}`], -0.06 * bump * k, 0, 0.05 * bump * k * (side === 'L' ? 1 : -1));
  }

  /** Aim the neck and head at the look target, within a comfortable range, eased in and out. */
  private lookLayer(dt: number): void {
    const L = this.look;
    L.w += (L.want - L.w) * (1 - Math.exp(-dt * 3.5));
    const head = this.bones.head;
    const neck = this.bones.neck;
    if (!L.has || L.w < 0.01 || !head || !neck) return;
    head.updateWorldMatrix(true, false);
    const hp = head.getWorldPosition(this.v1);
    const want = this.v2.copy(L.target).sub(hp).normalize();
    const hq = head.getWorldQuaternion(this.q2);
    const fwd = this.v3.copy(this.headFwd).applyQuaternion(hq).normalize();
    // Limit the turn to ~50° off where the clip has the face pointing, so the look adds to the clip's head
    // and never wrenches the neck: the body may be pitched over, tumbling or lying (the falls), where a
    // limit measured from the root's heading let the head swing ~100° off the chest.
    const lim = 0.85;
    const ang = fwd.angleTo(want);
    if (ang > lim) {
      const axis = this.tmp.crossVectors(fwd, want);
      if (axis.lengthSq() < 1e-8) return;
      axis.normalize();
      want.copy(fwd).applyAxisAngle(axis, lim);
    }
    // And it fades while he is in the air (the struggle leads) or the trunk is far from upright.
    const chest = this.bones.chest;
    const upright = chest ? smoothstep(0.55, 0.85, this.v4.set(0, 1, 0).applyQuaternion(chest.getWorldQuaternion(this.q2)).y) : 1;
    const w = L.w * upright * (1 - this.airW);
    if (w < 0.01) return;
    const full = this.q.setFromUnitVectors(fwd, want);
    const id = new THREE.Quaternion();
    // Neck takes 40 %, the head the rest.
    this.applyWorld(neck, id.clone().slerp(full, 0.4 * w));
    this.applyWorld(head, id.slerp(full, 0.6 * w));
  }

  /** Premultiply a world-space rotation onto a bone. */
  private applyWorld(b: THREE.Bone, rw: THREE.Quaternion): void {
    const parent = b.parent!;
    parent.updateWorldMatrix(true, false);
    const pq = parent.getWorldQuaternion(new THREE.Quaternion());
    const wq = pq.clone().multiply(b.quaternion);
    wq.premultiply(rw);
    b.quaternion.copy(pq.invert().multiply(wq));
    b.updateMatrixWorld(true);
  }

  /** The satchel bounces, the shirt moves (see cloth), the neckerchief streams in the wind of the run. */
  private secondary(dt: number): void {
    const chest = this.bones.chest;
    for (const [b, q] of this.rest) b.quaternion.copy(q);
    if (!chest || dt <= 0) return;
    chest.updateWorldMatrix(true, false);
    const p = this.tmp.setFromMatrixPosition(chest.matrixWorld);
    const hips = this.bones.hips;
    const hp = hips ? this.v4.setFromMatrixPosition(hips.matrixWorld) : p;
    if (!this.hasPrev) {
      this.chestPrev.copy(p);
      this.chestVel.set(0, 0, 0);
      this.hipPrev.copy(hp);
      this.hipVel.set(0, 0, 0);
      this.hasPrev = true;
    }
    const vel = this.v1.copy(p).sub(this.chestPrev).divideScalar(dt);
    // Teleports (new round) must not kick the springs.
    if (vel.length() > 40) vel.copy(this.chestVel);
    this.acc.copy(vel).sub(this.chestVel).divideScalar(dt);
    this.acc.clampLength(0, 60);
    this.chestPrev.copy(p);
    this.chestVel.copy(vel);
    const hv = this.v2.copy(hp).sub(this.hipPrev).divideScalar(dt);
    if (hv.length() > 40) hv.copy(this.hipVel);
    this.hipAcc.copy(hv).sub(this.hipVel).divideScalar(dt).clampLength(0, 60);
    this.hipPrev.copy(hp);
    this.hipVel.copy(hv);
    // Into the runner's frame: x right, y up, z back.
    this.root.getWorldQuaternion(this.inv).invert();
    const a = this.acc.clone().applyQuaternion(this.inv);
    const ha = this.hipAcc.clone().applyQuaternion(this.inv);
    // Sideways, a turn holds 33-45 m/s² for half a second (12.6 m/s round a corner): taken linearly it pinned
    // the satchel, the pouches and the hem on their limits, and they flew back as it ended. Compressed
    // (footfall sway of a few m/s² passes nearly as it is), a turn swings them out to about half way.
    a.x = LAT_A * Math.tanh(a.x / LAT_A);
    ha.x = LAT_A * Math.tanh(ha.x / LAT_A);
    const s = this.springs;
    const run = Math.min(1, this.speed / 9);

    // The satchel rides the hip: it lags each landing and swings as the pelvis turns.
    const pack = s.pack.step(0, -ha.y * 0.5 + ha.z * 0.5, dt, -0.3, 0.35);
    const packSide = s.packSide.step(0, -ha.x * 0.45, dt, -0.25, 0.25);
    this.rotate(this.bones.pack, pack, 0, packSide);
    this.cloth(dt, a, ha, run);
    // The pouches on the harness's side straps ride the ribcage: a bounce and a lag on each footfall and
    // landing, a swing out in the turns; the hair, a short crop, barely a nod after the head.
    for (let k = 0; k < 2; k++) {
      const x = s.pouch[k]!.step(0, -a.y * 0.4 + a.z * 0.35, dt, -0.3, 0.3);
      const z = s.pouchSide[k]!.step(0, -a.x * 0.45, dt, -0.25, 0.25);
      this.rotate(this.bones[k === 0 ? 'pouchL' : 'pouchR'], x, 0, z);
    }
    const hx = s.hair.step(0, -a.y * 0.1 + a.z * 0.08, dt, -0.06, 0.06);
    const hz = s.hairSide.step(0, -a.x * 0.08, dt, -0.05, 0.05);
    this.rotate(this.bones.hair, hx, 0, hz);
    // The jaw: hanging a little open when winded, wider on each intake (breathe, holdLife).
    this.rotate(this.bones.jaw, -this.jawOpen, 0, 0);

    // Neckerchief: lifted by the airflow, fluttering faster and wider with speed, lagging the body.
    const w = this.t * (9 + this.speed * 1.6);
    for (let i = 0; i < 3; i++) {
      const lift = run * (i === 0 ? 0.22 : 0.1) + 0.02;
      const flutter = run * (0.12 + 0.1 * i) * Math.sin(w - i * 1.3) + run * 0.05 * Math.sin(w * 2.3 + i);
      const x = s.scarf[i]!.step(lift + flutter, a.y * (0.25 + 0.2 * i) + a.z * 0.15, dt, -0.15, 0.9);
      const z = s.scarfSide[i]!.step(run * 0.1 * Math.sin(w * 0.7 + i * 0.9), -a.x * 0.3, dt, -0.5, 0.5);
      this.rotate(this.bones[`scarf${i}`], x, 0, z);
    }
  }

  /**
   * The shirt in motion. The untucked tail is four hinged panels round the waist: the airflow lifts
   * the back one and sets it fluttering, harder with speed; each knee drive pushes the front and that
   * side's panel up and out; landings and the pelvis's swing make them all lag and bounce. The short
   * sleeves lag the arm swing and flare a little in the wind. Every panel is a damped spring.
   */
  private cloth(dt: number, a: THREE.Vector3, ha: THREE.Vector3, run: number): void {
    const s = this.springs;
    const t = this.t;
    const running = this.current === 'run' || this.current === 'start' ? 1 : 0.35;
    const air = run * running;
    const w = 11 + this.speed * 1.9;
    const flut = (i: number) => Math.sin(w * t + i * 1.7) * 0.6 + Math.sin(w * 1.93 * t + i * 0.6) * 0.4;
    // Knee drive per side from the stride phase (peaks at ~0.75 of each leg's own cycle).
    const ph = this.phase;
    const kneeL = this.current === 'run' ? Math.max(0, Math.cos(2 * Math.PI * (ph - 0.72))) ** 2 : 0;
    const kneeR = this.current === 'run' ? Math.max(0, Math.cos(2 * Math.PI * (ph + 0.5 - 0.72))) ** 2 : 0;
    const drive = 0.12 + 0.05 * this.driveS;
    // Down-pointing bones: −X swings the tail forward, +X back; ±Z (mirrored per side) swings it out.
    const hemTargets = [
      -drive * Math.max(kneeL, kneeR) * air + 0.02 * air * flut(0),
      -drive * 0.6 * kneeL * air + 0.03 * air + 0.04 * air * flut(1),
      0.05 * air + 0.05 * air * air + 0.07 * air * flut(2),
      -drive * 0.6 * kneeR * air + 0.03 * air + 0.04 * air * flut(3),
    ];
    const hemForce = [ha.z * 0.35 + ha.y * 0.25, ha.z * 0.3 - ha.y * 0.2, ha.z * 0.4 - ha.y * 0.4, ha.z * 0.3 - ha.y * 0.2];
    const names = ['hemF', 'hemL', 'hemB', 'hemR'];
    for (let i = 0; i < 4; i++) {
      const x = s.hem[i]!.step(hemTargets[i]!, hemForce[i]!, dt, -0.45, 0.4);
      const outSign = i === 1 ? 1 : i === 3 ? -1 : 0;
      const side = s.hemSide[i]!.step(outSign * (0.03 * air + 0.03 * air * flut(i + 4)), -ha.x * 0.35, dt, -0.25, 0.25);
      this.rotate(this.bones[names[i]!], x, 0, side);
    }
    // Sleeves: lag the swing of the upper arm (its pitch in the body's frame), flare in the wind.
    for (let k = 0; k < 2; k++) {
      const arm = k === 0 ? this.bones.upper_armL : this.bones.upper_armR;
      const sleeve = this.bones[k === 0 ? 'sleeveL' : 'sleeveR'];
      if (!arm || !sleeve || dt <= 0) continue;
      arm.updateWorldMatrix(true, false);
      const dir = this.v3.set(0, 1, 0).applyQuaternion(arm.getWorldQuaternion(this.q2)).applyQuaternion(this.inv);
      const pitch = Math.atan2(-dir.z, -dir.y);
      let vel = (pitch - this.armPrev[k]!) / dt;
      if (!Number.isFinite(vel) || Math.abs(vel) > 60) vel = 0;
      this.armVel[k]! += (vel - this.armVel[k]!) * Math.min(1, dt * 20);
      this.armPrev[k] = pitch;
      const lagX = s.sleeve[k]!.step(THREE.MathUtils.clamp(0.012 * this.armVel[k]!, -0.09, 0.09), 0, dt, -0.12, 0.12);
      const out = s.sleeveOut[k]!.step((k === 0 ? 1 : -1) * (0.02 * air + 0.015 * air * flut(k + 8)), 0, dt, -0.1, 0.1);
      this.rotate(sleeve, lagX, 0, out);
    }
  }

  /**
   * Planted feet. Outside the run cycle (whose cadence is locked to speed), a foot that touches down
   * is pinned where it landed and the leg is re-solved (two-bone IK) as the body moves on, until the
   * clip lifts it or the leg would have to stretch. Skids at speed are left to slide.
   */
  private plantFeet(dt: number): void {
    // No pinning in the drops (the chasm and ledge falls end below the floor, the feet are meant to go).
    const blendIn = this.current.startsWith('fall_') && !DROPS.has(this.current) && (this.weights.get(this.current) ?? 1) < 0.999;
    // On a bend the run's planted foot is pinned too: the root turns with the path about a point between
    // the feet, and the stance foot, ahead of or behind it, swept sideways 5-7 cm a frame (a skate).
    const bending = this.current === 'run' && Math.abs(this.yawRate) > 0.3;
    const active = bending || (this.current !== 'run' && this.current !== 'idle' && this.current !== 'ready' && this.current !== 'fall_ledge' && this.current !== 'fall_chasm' && !UNPINNED.has(this.current));
    const ground = this.root.position.y;
    // Turning on the spot (the escapes' turn to the lens): the feet pivot, they are not pinned (a
    // pinned foot would wind the leg up and unwind with a snap when it lifts).
    const hips = this.bones.hips;
    let turning = false;
    if (hips && dt > 0) {
      hips.getWorldQuaternion(this.qa);
      const fwd = this.v1.set(0, 0, 1).applyQuaternion(this.qa);
      const yaw = Math.atan2(fwd.x, fwd.z);
      let dy = yaw - this.hipsYaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      turning = Math.abs(dy) / dt > 1.2 && this.speed < 2;
      this.hipsYaw = yaw;
    }
    // Down on the ground (sat, kneeling back, lying): the legs lie where the clip lays them. A pin on a leg
    // lying out straight has no knee plane to bend in: it wrapped the thigh round (fall_pillar: 152° swing,
    // 62° twist, held to the end of the shot).
    let down = false;
    if (hips) {
      hips.updateWorldMatrix(true, false);
      down = this.v2.setFromMatrixPosition(hips.matrixWorld).y - ground < 0.6;
    }
    for (const s of ['L', 'R'] as const) {
      const f = this.feet[s];
      if (!f.thigh || !f.shin || !f.foot) continue;
      f.foot.updateWorldMatrix(true, false);
      const ankle = f.foot.getWorldPosition(this.v1);
      const h = ankle.y - ground;
      // Blending into a fall that stays on the floor from a pose far from its first frame (the slide's, lying
      // back on the stone, the lead leg straight out), the straight leg swung down through the floor (6-9 cm)
      // as the hips rose: the leg is solved to keep the ankle out of it, eased on and off (switched, the
      // re-solve snapped the shin ~40°). Not a foot standing on the floor (a pin has it).
      f.bend = (f.bend ?? 0) + ((blendIn && f.w < 0.01 && h < FOOT_FLOOR + 0.08 ? 1 : 0) - (f.bend ?? 0)) * (1 - Math.exp(-dt * 12));
      if (f.bend > 0.01 && f.w < 0.01) {
        const q0 = [f.thigh.quaternion.clone(), f.shin.quaternion.clone(), f.foot.quaternion.clone()];
        this.solveLeg(f, this.v2.copy(ankle).setY(ground + Math.max(h, FOOT_FLOOR)));
        [f.thigh, f.shin, f.foot].forEach((b, i) => b.quaternion.slerpQuaternions(q0[i]!, b.quaternion.clone(), f.bend!));
        f.thigh.updateMatrixWorld(true);
        continue;
      }
      // A planted foot is pinned at any speed (obstacle landings, the slowing steps of an escape),
      // except where the feet are meant to move on the ground or leave it: the falls' skids, the
      // slides, and any drop below the floor (the chasm, the ledge).
      const t = this.actions.get(this.current)?.time ?? 0;
      const sliding = this.current === 'slide' || (this.current === 'win_slide' && t < 1.6);
      // Kneeling settled at the lip (fall_chasm_b from 1.3 s): the feet lay out flat on their tops, so a
      // sole-levelling pin would flip them over; the clip already holds them still.
      const kneeling = this.current === 'fall_chasm_b' && t > 1.3;
      // (The escapes' slowing steps while the game still carries him on: a pin there held a foot behind
      // the moving body until the leg ran out of reach, then let go: the foot jumped 40-50 cm.)
      // Stopped, the escapes' feet are keyed where they stand (the slowing steps on the root's braking
      // curve, the turn steps pivoting on the ball): a pin only lagged them and let go with a snap (a
      // thighL snap of ~30° in every escape, a 4 cm foot jump in win_cheer).
      const carried = this.current.startsWith('win');
      // An obstacle move's flight (take-off to landing): the push-off foot goes with the clip from its
      // toe-off (held to the floor while the leg folds away, it ran out of reach and let go with a snap).
      // The log jump and the vault land straight onto the gait, keyed frame by frame on the floor's pace: no
      // pin after their landing either (one catching the foot mid-touchdown jolted the shin ~20°, and its
      // fade-out at the hand-back dragged the leg into the swing).
      const O = this.obst && this.current === this.obst.name ? OBSTACLES[this.obst.name] : null;
      const keyedOn = this.current === 'jump_log' || this.current === 'vault';
      // (leap_gap lands on the stride and holds its deep first stance on the pins, then runs out keyed on the gait from 26/30, at any
      // pace: its stride copies run out on the tier's own stride. Held to the run's pace only, a pin caught the run-out's next strike
      // while the foot was still coming down and dragged it 2-4 cm a frame at the 5x tier.)
      const runningOut = this.current === 'leap_gap' && t >= 26 / 30;
      const flying = O !== null && O.land > O.takeoff + 0.1 && t >= O.takeoff && (keyedOn || runningOut || t < O.land - 0.02);
      const free = !active || sliding || turning || kneeling || carried || flying || down || h < -0.05 || (this.speed > 4.5 && this.current.startsWith('fall_'));
      // On a bend and through a cut's plant the stance is known (the stride's phase, the cut's plant frames),
      // and the bank lifts or sinks a planted foot by several cm: the pin follows the stance itself, on the
      // floor, not the ankle's height (caught by height, the cut's foot was pinned two frames early, still
      // swinging in, and let go with a 36 cm jump once the leg ran out of reach).
      const stance = this.stanceLock(s, t);
      const cut = this.current === 'turn_cut_L' || this.current === 'turn_cut_R';
      if (free) f.locked = false;
      else if (stance !== null) {
        if (stance && !f.locked && !f.spent) {
          f.locked = true;
          f.pos.copy(ankle).setY(ground + 0.095);
          // A cut's plant takes the foot whole from its touchdown: at the top tier the body passes over it
          // in two frames, and eased in (63 % the first frame, out of reach the next) the clip's own foot,
          // keyed for a slower pace, slid 11 cm a frame through the plant (turn_cut_R at 12.6 m/s).
          if (cut) f.w = 1;
          f.flat = cut ? 0 : 1;
        } else if (!stance) {
          f.locked = false;
          f.spent = false;
        }
      } else if (!f.locked && h < 0.125 && !f.spent) {
        f.locked = true;
        f.pos.copy(ankle);
      } else if (f.locked && h > 0.16) f.locked = false;
      if (h > 0.16) f.spent = false;
      // Gone below the floor (the drop): let go at once.
      // (Sliding along it, quickly but not at once: a slide escape straight out of a turn cut at the top
      // tier let a pin go that held the foot ~0.5 m behind the clip's, and the foot jumped there in a frame.)
      if (h < -0.05 || kneeling) f.w = 0;
      f.w += ((f.locked ? 1 : 0) - f.w) * (1 - Math.exp(-dt * (f.locked ? (stance ? 30 : 18) : flying ? 30 : sliding ? 22 : stance === false ? 40 : 10)));
      // A cut's push-off, keyed for a slower pace, rolls the free toe 3-5 cm into the stone at the top tier:
      // the ankle is lifted by as much (wherever the pin lets go).
      const toeGuard = () => {
        if (!cut || !f.toe || free) return;
        const under = ground + TOE_FLOOR - f.toe.getWorldPosition(this.v4).y;
        if (under > 0.002) this.solveLeg(f, this.v2.copy(ankle).setY(ankle.y + under));
      };
      if (f.w < 0.01) {
        f.reach = undefined;
        toeGuard();
        continue;
      }
      if (f.locked) f.pos.y = Math.max(f.pos.y, ground + 0.08);
      // A pin the body has run on from (a push-off the floor outruns, a move slowed by the brake): the
      // hold gives way to the clip by as much as keeps the knee bent, and goes on letting go over the
      // next frames. (Held in full, the leg was hauled straight in a frame — the knee 48° to 15°,
      // stiff for 4 frames — and let go with a snap.)
      const H = f.thigh.getWorldPosition(this.v3);
      const reachMax = 0.94 * this.legLen(f);
      // A cut's planted foot the body outruns skids along the floor, as far as the leg reaches, until its
      // push-off: at the top tier the hips pass over it in about a frame (42 cm), and let go when out of
      // reach the foot jumped 21 cm to the clip's in a frame.
      if (cut && stance && f.locked && f.w > 0.99 && H.distanceTo(f.pos) > reachMax) {
        const from = this.v4.copy(f.pos);
        const to = this.v2.set(ankle.x, f.pos.y, ankle.z);
        if (H.distanceTo(to) <= reachMax) {
          let lo = 0, hi = 1;
          for (let i = 0; i < 10; i++) {
            const m = 0.5 * (lo + hi);
            if (H.distanceTo(this.v5.copy(from).lerp(to, m)) > reachMax) lo = m;
            else hi = m;
          }
          f.pos.copy(from).lerp(to, hi);
        }
      }
      if (H.distanceTo(this.v2.copy(ankle).lerp(f.pos, f.w)) > reachMax) {
        let lo = 0, hi = f.w;
        for (let i = 0; i < 8; i++) {
          const m = 0.5 * (lo + hi);
          if (H.distanceTo(this.v2.copy(ankle).lerp(f.pos, m)) > reachMax) hi = m;
          else lo = m;
        }
        f.w = lo;
        f.locked = false;
        f.spent = true;
        if (f.w < 0.01) {
          f.reach = undefined;
          toeGuard();
          continue;
        }
      }
      // Nor does a pin haul the knee straight faster than ~2.6 m/s of hip-to-ankle reach (≈ 20°/frame):
      // it gives toward the clip for this frame instead. (Landing out of a leap at 12 m/s, the hips ran
      // on from the pin and the knee went 78° to 44° in a frame, then stood at the limit.)
      let w = f.w;
      const dClip = H.distanceTo(ankle);
      const cap = Math.min(reachMax, Math.max(dClip, (f.reach ?? Infinity) + KNEE_REACH_RATE * dt));
      if (H.distanceTo(this.v2.copy(ankle).lerp(f.pos, w)) > cap) {
        let lo = 0, hi = w;
        for (let i = 0; i < 8; i++) {
          const m = 0.5 * (lo + hi);
          if (H.distanceTo(this.v2.copy(ankle).lerp(f.pos, m)) > cap) hi = m;
          else lo = m;
        }
        w = lo;
      }
      const target = this.v2.copy(ankle).lerp(f.pos, w);
      // The toe stays on the floor: held lower than the clip has it while the clip rolls onto the toe (the
      // push-off), the ankle took the toe 5 cm under the stone (the cut's plant as the pin gave way).
      if (f.toe) {
        const toeDrop = f.toe.getWorldPosition(this.v4).y - ankle.y;
        const under = ground + TOE_FLOOR - (target.y + toeDrop);
        if (under > 0) target.y += under;
      }
      f.reach = H.distanceTo(target);
      // (Anim round 10: held in place at once, a cut's foot comes flat over the next frames, as a foot does off its heel:
      // laid flat in the frame it struck, the outside foot of every left cut turned 27-29°.)
      const flat = (f.flat = cut ? (f.flat ?? 1) + (1 - (f.flat ?? 1)) * (1 - Math.exp(-dt * 20)) : 1);
      const asKeyed = flat < 0.99 ? f.foot.getWorldQuaternion(new THREE.Quaternion()) : null;
      if (!this.solveLeg(f, target)) f.locked = false;
      if (asKeyed) {
        const q = f.foot.parent!.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(asKeyed);
        f.foot.quaternion.slerpQuaternions(q, f.foot.quaternion.clone(), flat);
        f.foot.updateMatrixWorld(true);
      }
    }
  }

  /**
   * The upper arm's twist about its own length kept within ARM_TWIST_MAX of bind. The clips key it within
   * 70°, but the air layer's reach and claw on an arm already raised overhead wound it on (fall_chasm:
   * 111°, past the shoulder's range).
   */
  private limitArmTwist(): void {
    for (const [b, bind] of this.armBind) {
      const rel = this.qa.copy(bind).invert().multiply(b.quaternion);
      // Swing-twist about Y: the twist is rel's projection onto the Y axis.
      let tw = 2 * Math.atan2(rel.y, rel.w);
      tw = Math.atan2(Math.sin(tw), Math.cos(tw));
      if (Math.abs(tw) <= ARM_TWIST_MAX) continue;
      const fix = this.q.setFromAxisAngle(this.v1.set(0, 1, 0), Math.sign(tw) * ARM_TWIST_MAX - tw);
      // rel = swing · twist; the twist is applied last (about the bone's own Y), so trim it there.
      b.quaternion.multiply(fix);
    }
  }

  /**
   * Whether foot `s` is in its stance by the clip's own timing, where that is known and the pins go by it
   * (true / false), else null (the pins go by the ankle's height): the run on a bend (the stride's phase
   * against the blended contact time), and a turn cut's outside foot through its plant (CUT_PLANT).
   */
  private stanceLock(s: 'L' | 'R', t: number): boolean | null {
    if (this.current === 'run' && Math.abs(this.yawRate) > 0.3) {
      const u = (((this.phase + (s === 'L' ? 0 : 0.5)) % 1) + 1) % 1;
      return u > 0.01 && u < this.contact - 0.015;
    }
    if (this.current === 'turn_cut_L' || this.current === 'turn_cut_R') {
      const outside = this.current === 'turn_cut_L' ? 'R' : 'L';
      return s === outside && t >= CUT_PLANT[0] && t <= cutPlantEnd(this.contact);
    }
    return null;
  }

  /** Hip to ankle with the knee straight (m). */
  private legLen(f: FootLock): number {
    const H = f.thigh!.getWorldPosition(new THREE.Vector3());
    const K = f.shin!.getWorldPosition(new THREE.Vector3());
    const A = f.foot!.getWorldPosition(new THREE.Vector3());
    return H.distanceTo(K) + K.distanceTo(A);
  }

  /** Two-bone IK in world space, bending in the current knee plane. False if out of reach. */
  private solveLeg(f: FootLock, targetIn: THREE.Vector3): boolean {
    // A true hinge: the thigh and shin share one hinge axis, the knee bends only in the plane it spans,
    // and that plane faces where the foot points (the pole). The foot keeps the clip's pitch but turns
    // with the leg: no yaw or roll of the foot against the shin, so a planted sole stays flat.
    let target = targetIn;
    const thigh = f.thigh!;
    const shin = f.shin!;
    const foot = f.foot!;
    const H = thigh.getWorldPosition(new THREE.Vector3());
    const K = shin.getWorldPosition(new THREE.Vector3());
    const A = foot.getWorldPosition(new THREE.Vector3());
    const footQ = foot.getWorldQuaternion(new THREE.Quaternion());
    const thighQ = thigh.getWorldQuaternion(new THREE.Quaternion());
    const a = H.distanceTo(K);
    const b = K.distanceTo(A);
    const toT = target.clone().sub(H);
    let d = toT.length();
    let reach = true;
    // Nearly out of reach: let go early (the knee would snap straight, then bent, as the hip passes).
    if (d > (a + b) * 0.97) reach = false;
    if (d > (a + b) * 0.995) {
      // Out of reach (the clip pulled the hip away): aim as far as the leg goes and report it, so the
      // lock fades out over a few frames instead of snapping the foot back to the clip.
      toT.multiplyScalar(((a + b) * 0.995) / d);
      d = (a + b) * 0.995;
      target = H.clone().add(toT);
      reach = false;
    }
    if (d < Math.abs(a - b) + 0.02) return true;
    const u = toT.clone().divideScalar(d);
    // Pole: where the clip points the knee (it never flips through the leg), falling back on the foot's
    // forward when the leg is nearly straight.
    const footFwd = new THREE.Vector3(0, 1, 0).applyQuaternion(footQ);
    const n = K.clone().sub(H).addScaledVector(u, -K.clone().sub(H).dot(u));
    if (n.lengthSq() < 1e-4) n.copy(footFwd).addScaledVector(u, -footFwd.dot(u));
    if (n.lengthSq() < 1e-8) return true;
    n.normalize();
    const cosA = THREE.MathUtils.clamp((a * a + d * d - b * b) / (2 * a * d), -1, 1);
    const sinA = Math.sqrt(1 - cosA * cosA);
    const K2 = H.clone().addScaledVector(u, a * cosA).addScaledVector(n, a * sinA);
    // Hinge axis: normal to the leg plane, on the same side as the thigh's own X axis.
    const yT = K2.clone().sub(H).normalize();
    const yS = target.clone().sub(K2).normalize();
    const xNow = new THREE.Vector3(1, 0, 0).applyQuaternion(thighQ);
    let hinge = new THREE.Vector3().crossVectors(u, n);
    if (hinge.lengthSq() < 1e-8) hinge = xNow.clone();
    hinge.normalize();
    if (hinge.dot(xNow) < 0) hinge.negate();
    this.setWorldBasis(thigh, hinge, yT);
    this.setWorldBasis(shin, hinge, yS);
    // The foot: turned with the leg (no twist against the shin); planted, its sole is kept level (the
    // ankle takes the leg's tilt) so it never stands on an edge. Pitch stays the clip's.
    const xF = hinge.clone();
    const level = THREE.MathUtils.clamp(f.w, 0, 1);
    xF.y *= 1 - level;
    xF.normalize();
    const yF = footFwd.clone().addScaledVector(xF, -footFwd.dot(xF));
    if (yF.lengthSq() > 1e-6) this.setWorldBasis(foot, xF, yF.normalize());
    else {
      const sq = shin.getWorldQuaternion(new THREE.Quaternion()).invert();
      foot.quaternion.copy(sq.multiply(footQ));
      foot.updateMatrixWorld(true);
    }
    return reach;
  }

  /** Orient a bone in world space from its X (hinge) and Y (along the bone) axes. */
  private setWorldBasis(bone: THREE.Bone, x: THREE.Vector3, y: THREE.Vector3): void {
    const X = x.clone().addScaledVector(y, -x.dot(y)).normalize();
    // Keep the bone's own X side: a bone whose rest X points the other way must not flip 180°.
    const xNow = new THREE.Vector3(1, 0, 0).applyQuaternion(bone.getWorldQuaternion(new THREE.Quaternion()));
    if (X.dot(xNow) < 0) X.negate();
    const Z = new THREE.Vector3().crossVectors(X, y).normalize();
    const m = new THREE.Matrix4().makeBasis(X, y, Z);
    const wq = new THREE.Quaternion().setFromRotationMatrix(m);
    const parent = bone.parent!;
    parent.updateWorldMatrix(true, false);
    const pq = parent.getWorldQuaternion(new THREE.Quaternion()).invert();
    bone.quaternion.copy(pq.multiply(wq));
    bone.updateMatrixWorld(true);
  }

  private rotate(b: THREE.Bone | undefined, x: number, y: number, z: number) {
    if (!b) return;
    this.q.setFromEuler(this.e.set(x, y, z));
    b.quaternion.multiply(this.q);
  }

  /** Forget velocities (after a teleport to a new round). */
  resetSecondary(): void {
    this.hasPrev = false;
    // (The turn layer, the fall hold and the root's travel take no state from the last round.)
    this.bank = this.turnLead = this.holdT = 0;
    this.yawRate = this.turnAhead = 0;
    this.body.rotation.z = 0;
    this.travelPool = this.travelV = 0;
    this.rootV = this.speed;
    this.glanceT = -1;
    this.stumbleT = -1;
    this.duckT = -1;
    this.hopT = -1;
    this.shieldT = -1;
    this.plankY = this.plankV = 0;
    this.slopePrev = this.stairW = 0;
    this.stairCool = 0;
    runnerWet.value = 0;
    this.beatOut = false;
    this.beatGain = 1;
    this.pending = null;
    this.body.position.y = 0;
    this.obstLift = this.obstLiftV = this.liftCarry = this.liftCarryV = 0;
    this.driveS = this.drive = 0;
    this.exertion = 0;
    this.look.want = this.look.w = 0;
    for (const s of ['L', 'R'] as const) {
      this.feet[s].locked = false;
      this.feet[s].w = 0;
    }
    const s = this.springs;
    for (const sp of [s.pack, s.packSide, ...s.scarf, ...s.scarfSide, ...s.hem, ...s.hemSide, ...s.sleeve, ...s.sleeveOut, ...s.pouch, ...s.pouchSide, s.hair, s.hairSide]) sp.reset();
    this.catchT = -1;
    this.accel = 0;
    this.speedPrev = 0;
    this.armVel = [0, 0];
  }
}
