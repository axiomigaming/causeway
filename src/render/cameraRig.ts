import * as THREE from 'three';

export type CamMode = 'title' | 'setup' | 'lead' | 'run' | 'crash' | 'cashout';
export type CrashShot = 'chasm' | 'gate' | 'rockfall' | 'ledge';
export type EscapeShot = 'lookback' | 'cheer' | 'salute' | 'leap';

/** Down a flight, how far ahead (s) of his fall his boots are framed. */
const SINK_LEAD = 0.3;
/** Round 20: an impact knock is a push over ~1/JOLT_K s (80 ms), not an instant change of velocity. */
const JOLT_K = 12;
/** FX round 21: seconds over which the output spring's feed-forward is trusted again after a jump. */
const FF_T = 1;
/** …and how fast (1/s) a jump's velocity stops being fed (the lens coasts out of a stop, it is not braked). */
const FF_DROP = 3;
const WORLD_UP = new THREE.Vector3(0, 1, 0);
const damp = (a: number, b: number, k: number, dt: number) => a + (b - a) * (1 - Math.exp(-k * dt));
const dampV = (a: THREE.Vector3, b: THREE.Vector3, k: number, dt: number) => a.lerp(b, 1 - Math.exp(-k * dt));
/** Camera round 2: how far ahead (s) the framing reads a moving limb (about the output spring's lag). */
const LIMB_LEAD = 0.16;
/**
 * Camera round 5: in the run, how much taller than the band his boots-to-crown may measure before the
 * chase stands back (fitInBand composes 1.8 m; the frame measures his crown at ~1.85 m, ~3 % more).
 */
const RUN_FIT = 1.04;
/**
 * Camera round 6 (critic, desktop cash-out): where a result shot sets him in the free side beside the
 * card's column, as a share of that side's width out from the column. (The outer edge the critic saw
 * was the place latched on the card's estimate, see keepInFrame; camera round 7: 0.4, toward the free
 * side's middle — at 0.3 the 30x cheer stood against the card.)
 */
const HERO_FRAC = 0.4;
/** Camera round 7: a fallen figure (wide, lying, with what pins him) in the middle of the free side. */
const FALLEN_FRAC = 0.5;
/** Camera round 7: how far under the band's top (NDC) the duck's lean leaves his crown (see duckLean). */
const DUCK_MARGIN = 0.05;
/** Camera round 7: the stake/return line's height on a tall screen (px; hud.css .hud-sub, 20 px tall, 8-12 px under the figure). */
const STAKE_LINE_PX = 24;
/** Camera round 7: the ledge hold's cost for looking straight down the shaft of sun onto him (see pickPit). */
const SHAFT_COST = 1.5;
/** Camera round 7: the ledge hold's cost for foliage filling its whole frame (see pickPit). */
const LEAF_COST = 2.5;
/** The result card's column on landscape as estimated before it is up (shares of the width). */
const CARD_COL_EST: [number, number] = [0.27, 0.72];
const ease = (x: number) => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};
const lerp = THREE.MathUtils.lerp;

function angleDelta(a: number, b: number) {
  let d = b - a;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

/** A camera placement in the runner's frame: metres along the route, to the right, and up. */
interface Frame {
  along: number;
  lat: number;
  up: number;
  /** Look target: along/lat/up from the runner, then pulled toward the focus point by `focus`. */
  lAlong: number;
  lLat: number;
  lUp: number;
  focus: number;
  fov: number;
}

function mixFrame(a: Frame, b: Frame, t: number): Frame {
  const k = ease(t);
  return {
    along: lerp(a.along, b.along, k),
    lat: lerp(a.lat, b.lat, k),
    up: lerp(a.up, b.up, k),
    lAlong: lerp(a.lAlong, b.lAlong, k),
    lLat: lerp(a.lLat, b.lLat, k),
    lUp: lerp(a.lUp, b.lUp, k),
    focus: lerp(a.focus, b.focus, k),
    fov: lerp(a.fov, b.fov, k),
  };
}

/** Piecewise-eased keyframes over time: [(t, frame)…]. */
function track(keys: [number, Frame][], t: number): Frame {
  if (t <= keys[0]![0]) return keys[0]![1];
  for (let i = 0; i < keys.length - 1; i++) {
    const [t0, a] = keys[i]!;
    const [t1, b] = keys[i + 1]!;
    if (t < t1) return mixFrame(a, b, (t - t0) / (t1 - t0));
  }
  return keys[keys.length - 1]![1];
}

/** Closest a cinematic (crash or escape) lens may come to the runner's head, in metres. */
const MIN_SHOT = 2.35;

const F = (along: number, lat: number, up: number, lAlong: number, lLat: number, lUp: number, fov: number, focus = 0): Frame => ({ along, lat, up, lAlong, lLat, lUp, fov, focus });

/**
 * A chase camera with weight, and authored moves for the moments that matter.
 * The position lags on a spring, the heading lags the route, the lens widens
 * with speed, footfalls bob the operator, and shake comes from "trauma" that
 * decays. Title, start, crash and cash-out are choreographed as keyframed shots
 * in the runner's frame; every mode is a target the same springs move toward,
 * so switching is always a camera move, never a cut. A corridor constraint
 * (supplied by the game) keeps the lens out of the walls.
 */
export class CameraRig {
  readonly camera: THREE.PerspectiveCamera;
  mode: CamMode = 'title';
  private pos = new THREE.Vector3(0, 3, 8);
  private look = new THREE.Vector3();
  private yaw = 0;
  private fov = 55;
  private trauma = 0;
  private t = 0;
  private modeT = 0;
  private side = 1;
  private crashShot: CrashShot = 'gate';
  private escapeShot: EscapeShot = 'lookback';
  /** Round 20: 0 → 1 through the escape's run-on and braking (the game sets it): the chase closes in. */
  escapeIn = 0;
  /** Round 20: 1 = the run-on's lens goes out to his right shoulder (0 for the knee slide). */
  escapeWide = 1;
  /** Round 20: the way his chest faces (horizontal, world), set by the game in a cash-out. */
  readonly bodyFwd = new THREE.Vector3();
  bodyFwdOk = false;
  /** Round 20: where the celebration clip will leave him facing (rad off the way, toward its right), or null. */
  faceEnd: number | null = null;
  /** His facing off the rig's forward (rad, toward its right), eased. */
  private faceD = 0;
  private variant = 0;
  /** 0..1: how grand the settled moment is (slower, wider, higher). */
  private epic = 0;
  /** 0..1, set by the game: the runner has dropped into a chasm and the lens tilts down after them. */
  gap = 0;
  private rollKick = 0;
  /**
   * Metres from the runner to a second subject the settled shot keeps in view (the fallen door, its
   * mask 3.3 m up); 0 for none. Set by the game per staging.
   */
  subjectAhead = 0;
  /** Metres from the runner to the escape's gate of light (set by the game), for the push. */
  gateAhead = 12;
  /** Run mode: how far (rad) the lens leads the runner's heading into a bend ahead (the game sets it). */
  yawLead = 0;
  /**
   * FX round 21, run mode: where the way is ~1 s ahead, metres to the right of his heading line (the
   * game sets it, eased). The look point pans toward it, so a bend is seen opening before he turns.
   */
  aheadLat = 0;
  /** The letterbox bars' height (each, a share of the frame; set by the game): kept clear like the UI. */
  bars = 0;
  /** Run: the most the lens may sit out to his right (a wall on that side; set by the game, eased). */
  latRoom = 3;
  /**
   * FX round 21, run mode: metres his hips stand above (+, a jump or a vault) or below (-, a slide)
   * their running height (the game sets it). The chase rises and dips with a share of it.
   */
  lift = 0;
  private liftK = 0;
  /**
   * Camera round 6, run mode: 0..1 while the lens passes over a piece he jumps (the game sets it,
   * eased): the look point rises, so the piece's top passes low through the frame, not across its
   * lower third (the lens rising over it is the corridor's). The framing keeps his boots in.
   */
  overPiece = 0;
  /**
   * Set by the game when the result card appears: the settled shot then keeps the whole runner in
   * the band between the card (reported as the top inset) and the dock.
   */
  revealed = false;
  /** 0..1 as the result card is up (read by the game to keep the result shot over the way). */
  revealK = 0;
  /** 0..1: how far a settled escape ends on a vista over the runner's shoulder. */
  private reveal = 0;
  /** Continuous run tier (see world/choreo): camera energy rises with it. */
  drive = 0;
  private fovKick = 0;
  private bob = 0;
  private joltX = 0;
  private joltY = 0;
  private bobV = 0;
  private sway = 0;
  private swayV = 0;
  private dutch = 0;
  private lastYaw = 0;
  shakeEnabled = true;
  motionScale = 1;
  /** Called on the raw shot each frame just before the output spring (set by the game). */
  preOutput: ((dt: number) => void) | null = null;
  /**
   * Camera round 5: called on the placed and aimed lens each frame BEFORE it is framed (set by the
   * game: the low ceilings and the duck under a beam). Applied after the framing, as before, the
   * duck's drop and lean put his head behind the phone's multiplier for half a second as he got up
   * from the slide (on a climb most): keepInFrame never saw them.
   */
  preFrame: ((dt: number) => void) | null = null;
  /** The lens's narrowing under a beam (its vertical angle times this; set by the game in preFrame). */
  fovK = 1;
  /**
   * Camera round 7 (phone beam slide): how far (rad) a tall screen's view leans down under a beam as
   * he slides (set by the game in preFrame). Leant in the game, after the aim and before the framing,
   * the lean pitched the view down until his crown met the band's top and the framing then pitched it
   * back up, every frame: the composed aim swung down and up again within half a second, the output
   * spring (which treats a turn that reverses that fast as a swap, and does not lead it) lagged it by
   * 6-8° and his head rose to NDC 0.55, over the stake line. The framing now leans as far as his crown
   * allows (see keepInFrame), eased, so the aim never reverses.
   */
  duckLean = 0;
  /**
   * Camera round 7 (phone beam slide): 0..1, how far the small stake/return line under the multiplier
   * is faded out while the lens ducks under a beam on a tall screen (the HUD reads it; see Hud.tsx).
   * Kept under that line through the slide, his crown left the beam's underside a third of the frame
   * (beam share 25-33 %, over the 20 % allowed); with the line faded, the framing's top runs up to the
   * multiplier's foot (STAKE_LINE_PX higher) and the lean is free to put the beam over the frame.
   */
  stakeFade = 0;
  /**
   * Camera round 7 (phone beam slide): 0..1 as he nears standing up out of a slide (the game sets it
   * from the clip). He rises a metre in a third of a second; framed after his head, the aim pitched up
   * 10° in two frames, the output spring (rightly) would not whip after it and his head rose 0.13 over
   * the band's top into the multiplier. The framing takes in his standing crown as it nears instead,
   * so the aim is already up when he rises.
   */
  standSoon = 0;
  /** Run: his head as posed (world; set by the game while he runs), for his crown in the frame; or null. */
  headAt: THREE.Vector3 | null = null;
  /** Run: metres the chase stands back so his whole figure fits the band (eased; see keepInFrame). */
  private runBack = 0;
  private runBackV = 0;
  private runBackWant = 0;
  /** Crash: > 0 once he is down (set by the game at the impact): the lens closes in on him. */
  closeIn = 0;
  /** Crash close-in: metres higher (the ledge: over the fragments lying round him in the trough). */
  closeUp = 0;
  /** Crash close-in: its sideways offset times this (the ledge: the trough is 3.2 m wide). */
  closeSide = 1;
  private closeK = 0;
  /** Crash: close in from this frame on, without first easing through the crash shot's own framing. */
  closeNow(): void {
    this.closeIn = 1;
    this.closeK = 1;
  }
  /** Crash: > 0 while he is thrown across the frame (the side hit): the shot opens wider. */
  wide = 0;
  private wideK = 0;
  /** Extra focus point for crash framing (the hazard). */
  focus = new THREE.Vector3();
  /** Keeps a camera position inside the open corridor (walls, floor). Set by the game. */
  constrain: (p: THREE.Vector3) => void = () => {};
  /** Distance from `a` to the first solid obstacle toward `b`, or null. Set by the game. */
  occlude: (a: THREE.Vector3, b: THREE.Vector3) => number | null = () => null;
  // Occlusion response: swing the orbit toward the clear side, else pull in along the sight line.
  private swing = 0;
  private swingTarget = 0;
  private pull = 1;
  private pullTarget = 1;
  private occT = 0;
  private blockedT = 0;
  private clearT = 0;
  private rawTarget = new THREE.Vector3();
  private runnerAt = new THREE.Vector3();
  private cand = new THREE.Vector3();
  private eye = new THREE.Vector3();

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(55, aspect, 0.1, 2400);
    this.qaSnap = this.qaState();
  }

  // ------------------------------------------------------------------ QA determinism
  /**
   * Camera round 7 (QA, framing-check --motion): the check's numbers flipped between runs. Its cases
   * share one page, and the rig carried each case's state into the next (its clock — the phase of the
   * shake and the operator's sway — the settled springs, the side chosen beside the card), and the
   * hold searches ran 2.5 ms of wall time a frame, so the frame their pick landed on followed the
   * machine's load. A check calls qaReset() at the start of a case (the rig as built, but for what the
   * interface reports and the mode) and sets qaSteps (that many search steps a frame instead). Never
   * used in play.
   */
  qaSteps = 0;
  private qaSnap: Map<string, unknown>;
  private static readonly QA_KEEP = new Set(['mode', 'titleBand', 'heightPx', 'free', 'insetTop', 'insetBottom', 'shiftTarget', 'uiCol', 'uiTopBar', 'motionScale', 'shakeEnabled', 'wallClock', 'qaSteps', 'bars', 'realDt', 'lastWall', 'camera']);
  private qaState(): Map<string, unknown> {
    const out = new Map<string, unknown>();
    for (const [k, v] of Object.entries(this)) {
      if (CameraRig.QA_KEEP.has(k) || typeof v === 'function') continue;
      if (v === null || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') out.set(k, v);
      else if (v instanceof THREE.Vector3 || v instanceof THREE.Quaternion) out.set(k, v.clone());
      else if (Array.isArray(v) && v.length === 0) out.set(k, []);
    }
    return out;
  }
  qaReset(runnerPos: THREE.Vector3, runnerYaw: number): void {
    const self = this as unknown as Record<string, unknown>;
    for (const [k, v] of this.qaSnap) {
      if (v instanceof THREE.Vector3 || v instanceof THREE.Quaternion) (self[k] as THREE.Vector3).copy(v as THREE.Vector3);
      else if (Array.isArray(v)) (self[k] as unknown[]).length = 0;
      else self[k] = v;
    }
    this.snap(runnerPos, runnerYaw);
  }
  /** Runs a time-sliced search for its slice of this frame (`ms`; qaSteps steps under QA). True once it is done. */
  private stepJob(job: Generator<void>, ms = 2.5): boolean {
    if (this.qaSteps > 0) {
      for (let i = 0; i < this.qaSteps; i++) if (job.next().done) return true;
      return false;
    }
    const t0 = performance.now();
    do {
      if (job.next().done) return true;
    } while (performance.now() - t0 < ms);
    return false;
  }

  /**
   * Camera round 6 (critic, desktop cash-out): 0..1, how far past the grand escapes (epic saturates at
   * 10x) this one is — from ~8x to 25x and over. The result shot is then a hero's: lower, looking up
   * at him on a wider lens, the way he ran opening behind him.
   */
  private grand = 0;

  setMode(m: CamMode, opts: { side?: number; shot?: CrashShot; escape?: EscapeShot; variant?: number; epic?: number; reveal?: number; grand?: number } = {}): void {
    if (opts.side) this.side = opts.side;
    if (opts.grand !== undefined) this.grand = opts.grand;
    else if (m !== this.mode) this.grand = 0;
    if (opts.reveal !== undefined) this.reveal = opts.reveal;
    else if (m !== this.mode) this.reveal = 0;
    if (opts.shot) this.crashShot = opts.shot;
    if (opts.escape) this.escapeShot = opts.escape;
    if (opts.variant !== undefined) this.variant = opts.variant;
    if (opts.epic !== undefined) this.epic = opts.epic;
    if (m === this.mode) return;
    this.gap = 0;
    this.revealed = false;
    this.subjectAhead = 0;
    this.mode = m;
    this.modeT = 0;
    this.closeIn = 0;
    this.closeUp = 0;
    this.closeSide = 1;
    if (m !== 'cashout') this.faceEnd = null;
    this.closeK = 0;
    this.wide = 0;
    this.wideK = 0;
    this.swingTarget = 0;
    this.pullTarget = 1;
  }

  // ------------------------------------------------------------------ output smoothing
  /**
   * Round 20: every move the lens makes is jerk-limited. Whatever the shot logic asks for (a mode
   * change, a new target, a correction), the camera follows it through a critically damped
   * second-order spring on position and on orientation, with its acceleration capped and the change
   * of acceleration per step capped: velocity and acceleration stay continuous, so no target swap
   * reads as a whip, a snap or a hard stop. The target's own smooth motion is fed forward (a steady
   * chase or pan has no lag); a jump in it (a swap) is not, so only the spring carries the lens
   * across. Hard cuts (snap, the safe shot) reset it. Shake and footfall bob go on after it.
   */
  private sm = {
    on: false,
    p: new THREE.Vector3(),
    v: new THREE.Vector3(),
    a: new THREE.Vector3(),
    q: new THREE.Quaternion(),
    w: new THREE.Vector3(),
    aw: new THREE.Vector3(),
    tp: new THREE.Vector3(),
    tv: new THREE.Vector3(),
    tq: new THREE.Quaternion(),
    tw: new THREE.Vector3(),
    /** The target's raw velocities last frame (a jump is judged against these, not the fed-forward ones). */
    rv: new THREE.Vector3(),
    rw: new THREE.Vector3(),
    /** How far the target's velocities are trusted again since the last jump (0..1). */
    kv: 0,
    kw: 0,
  };
  private smT = new THREE.Vector3();
  private smT2 = new THREE.Vector3();
  private smW = new THREE.Vector3();
  private smQ = new THREE.Quaternion();
  private tmpQi = new THREE.Quaternion();
  /** The roll of an orientation about its own view axis (radians; 0 = horizon level). */
  private rollOf(q: THREE.Quaternion): number {
    const r = this.smR.set(1, 0, 0).applyQuaternion(q);
    const u = this.smU.set(0, 1, 0).applyQuaternion(q);
    return Math.atan2(r.y, u.y);
  }
  private smR = new THREE.Vector3();
  private smU = new THREE.Vector3();
  /** Rotation vector (axis × angle, shortest way) taking `from` to `to`, written into `out`. */
  private rotVec(to: THREE.Quaternion, from: THREE.Quaternion, out: THREE.Vector3): THREE.Vector3 {
    const qe = this.smQ.copy(to).multiply(this.tmpQi.copy(from).invert());
    if (qe.w < 0) qe.set(-qe.x, -qe.y, -qe.z, -qe.w);
    const sn = Math.sqrt(qe.x * qe.x + qe.y * qe.y + qe.z * qe.z);
    out.set(qe.x, qe.y, qe.z);
    return sn > 1e-8 ? out.multiplyScalar((2 * Math.atan2(sn, qe.w)) / sn) : out.set(0, 0, 0);
  }
  /**
   * The velocity fed forward (`fed`, updated in place) from the target's own (`raw`, overwritten with
   * what is fed). A jump is not fed (it decays); a velocity that agrees with what is fed is fed as it
   * is; one that does not — after a jump in motion, the target running on at speed while the fed
   * velocity had decayed — is taken up over FF_T in the chase (FX round 21: it never was, and the
   * lens trailed the run by v·2/W).
   */
  private feed(fed: THREE.Vector3, raw: THREE.Vector3, jump: boolean, thr: number, dt: number, k: 'kv' | 'kw'): void {
    const S = this.sm;
    if (jump) {
      S[k] = 0;
      fed.multiplyScalar(Math.exp(-dt * FF_DROP));
    } else if (raw.distanceTo(fed) <= thr) {
      S[k] = 1;
      fed.copy(raw);
    } else if (this.mode === 'run' || this.mode === 'lead') {
      S[k] = Math.min(1, S[k] + dt / FF_T);
      fed.multiplyScalar(Math.exp(-dt * FF_DROP)).lerp(raw, ease(S[k]));
    } else {
      // (The settled shots keep waiting for the target to agree, as they were composed: the
      // recovery is the chase's.)
      fed.multiplyScalar(Math.exp(-dt * FF_DROP));
    }
    raw.copy(fed);
  }
  private smoothOut(dt: number): void {
    const c = this.camera;
    const S = this.sm;
    if (!S.on || dt <= 0 || dt > 0.3) {
      S.on = true;
      S.p.copy(c.position);
      S.q.copy(c.quaternion);
      S.tp.copy(c.position);
      S.tq.copy(c.quaternion);
      S.v.set(0, 0, 0);
      S.a.set(0, 0, 0);
      S.w.set(0, 0, 0);
      S.aw.set(0, 0, 0);
      S.tv.set(0, 0, 0);
      S.tw.set(0, 0, 0);
      S.rv.set(0, 0, 0);
      S.rw.set(0, 0, 0);
      S.kv = S.kw = 0;
      return;
    }
    const W = 14;
    const WR = 16;
    const A_MAX = 90; // m/s²
    const J_MAX = 2400; // m/s³
    const AW_MAX = 35; // rad/s²
    const W_MAX = 3.5; // rad/s: a swap of aim pans, never whips
    const JW_MAX = 1600; // rad/s³
    // The target's velocity, fed forward unless it jumped (a swap: more than ~3 g of change).
    const tv = this.smT2.copy(c.position).sub(S.tp).divideScalar(dt);
    // (FX round 21: a jump is a one-frame outlier against the target's own velocity the frame before.
    // Judged against the fed-forward velocity, one swap in motion decayed that to rest and every
    // later frame of a steady chase then read as a jump: the feed-forward never came back, and the
    // lens trailed the composed shot by v·2/W — 1.2 m at 9 m/s — for the rest of the run.)
    const thrV = 30 * dt + 0.5;
    const jumpV = tv.distanceTo(S.rv) > thrV || tv.length() > 40;
    S.rv.copy(tv);
    this.feed(S.tv, tv, jumpV, thrV, dt, 'kv');
    S.tp.copy(c.position);
    const tw = this.rotVec(c.quaternion, S.tq, this.smT).divideScalar(dt);
    const thrW = 20 * dt + 0.15;
    const jumpW = tw.distanceTo(S.rw) > thrW || tw.length() > 5;
    S.rw.copy(tw);
    this.feed(S.tw, tw, jumpW, thrW, dt, 'kw');
    S.tq.copy(c.quaternion);
    const n = Math.max(1, Math.ceil(dt / (1 / 240)));
    const h = dt / n;
    const want = this.smW;
    for (let i = 0; i < n; i++) {
      // Position: toward the target where it will be at the end of this frame.
      want.copy(c.position).addScaledVector(S.tv, -(dt - (i + 1) * h)).sub(S.p).multiplyScalar(W * W);
      want.addScaledVector(this.smT2.copy(S.tv).sub(S.v), 2 * W);
      if (want.length() > A_MAX) want.setLength(A_MAX);
      const da = want.sub(S.a);
      if (da.length() > J_MAX * h) da.setLength(J_MAX * h);
      S.a.add(da);
      S.v.addScaledVector(S.a, h);
      S.p.addScaledVector(S.v, h);
      // Orientation: the error as a rotation vector (target · current⁻¹).
      const e = this.rotVec(c.quaternion, S.q, want);
      e.addScaledVector(S.tw, -(dt - (i + 1) * h)).multiplyScalar(WR * WR);
      e.addScaledVector(this.smT2.copy(S.tw).sub(S.w), 2 * WR);
      if (e.length() > AW_MAX) e.setLength(AW_MAX);
      const daw = e.sub(S.aw);
      if (daw.length() > JW_MAX * h) daw.setLength(JW_MAX * h);
      S.aw.add(daw);
      S.w.addScaledVector(S.aw, h);
      if (S.w.length() > W_MAX) S.w.setLength(W_MAX);
      const wl = S.w.length();
      if (wl > 1e-8) {
        this.smQ.setFromAxisAngle(this.smT2.copy(S.w).divideScalar(wl), wl * h);
        S.q.premultiply(this.smQ).normalize();
      }
    }
    c.position.copy(S.p);
    // The spring turns the shortest way between two aims, and between two aims that differ in
    // yaw and pitch that way passes through roll (5-6° in a fast move). The output is levelled
    // and keeps only the shot's own roll (the bank into a bend, an impact's kick).
    const rollWant = this.rollOf(c.quaternion);
    c.quaternion.copy(S.q);
    const have = this.rollOf(c.quaternion);
    c.rotateZ(rollWant - have);
  }

  /**
   * A safe shot (the lens went non-finite or into solid geometry): behind and above the runner,
   * looking at the chest, with every spring, kick and offset reset.
   */
  safeShot(runnerPos: THREE.Vector3, runnerYaw: number): void {
    this.sm.on = false;
    if (![runnerPos.x, runnerPos.y, runnerPos.z, runnerYaw].every(Number.isFinite)) return;
    this.yaw = this.lastYaw = runnerYaw;
    this.fwd.set(-Math.sin(runnerYaw), 0, -Math.cos(runnerYaw));
    this.right.set(Math.cos(runnerYaw), 0, -Math.sin(runnerYaw));
    this.pos.copy(runnerPos).addScaledVector(this.fwd, -4.2).addScaledVector(this.right, 0.8).setY(runnerPos.y + 2.4);
    this.look.copy(runnerPos).setY(runnerPos.y + 1.1);
    this.trauma = this.fovKick = this.rollKick = this.dutch = 0;
    this.bob = this.bobV = this.sway = this.swayV = 0;
    this.swing = this.swingTarget = 0;
    this.pull = this.pullTarget = 1;
    this.standBack = this.standBackV = 0;
    this.runBack = this.runBackV = this.runBackWant = 0;
    this.zoom = this.endWide = 1;
    this.zoomV = 0;
    this.sideK = this.sideV = 0;
    this.fov = 58;
    const c = this.camera;
    c.position.copy(this.pos);
    c.quaternion.identity();
    c.lookAt(this.look);
    c.fov = this.fov;
    c.near = 0.1;
    c.updateProjectionMatrix();
    c.updateMatrixWorld();
  }

  /** Snap to the current target (after a teleport such as a new round). */
  snap(runnerPos: THREE.Vector3, runnerYaw: number): void {
    this.sm.on = false;
    this.yaw = runnerYaw;
    this.lastYaw = runnerYaw;
    this.swing = this.swingTarget = 0;
    this.pull = this.pullTarget = 1;
    // A new round starts clean: no leftover shake, lens punch or jolt from the last cinematic.
    this.trauma = 0;
    this.joltX = this.joltY = 0;
    this.standBack = this.standBackV = 0;
    this.runBack = this.runBackV = this.runBackWant = 0;
    this.zoom = this.endWide = 1;
    this.zoomV = 0;
    this.fovKick = 0;
    this.bob = this.bobV = this.sway = this.swayV = 0;
    const fov = this.computeTarget(runnerPos, runnerYaw, 0, 1 / 60, true);
    this.pos.copy(this.targetPos);
    this.look.copy(this.targetLook);
    this.fov = fov;
  }

  addTrauma(x: number): void {
    this.trauma = Math.min(1, this.trauma + x);
  }

  /** A footfall: the operator is running too. */
  footfall(strength: number, foot: 'L' | 'R'): void {
    if (this.mode !== 'run' && this.mode !== 'lead') return;
    // From the sprint tier up the operator's own footfalls jar the frame a little.
    if (this.mode === 'run' && this.drive > 2) this.trauma = Math.min(1, this.trauma + 0.035 * (this.drive - 2) * strength * this.motionScale);
    this.bobV -= (0.22 + 0.34 * strength) * (1 + 0.15 * Math.max(0, this.drive - 2)) * this.motionScale;
    this.swayV += (foot === 'L' ? -1 : 1) * 0.06 * strength * this.motionScale;
    // Each plant flares the lens open a hair, more as he drives: the cadence is felt, not only seen.
    if (this.mode === 'run') this.fovKick += (0.35 + 0.25 * Math.min(4, this.drive) * 0.25) * strength * this.motionScale;
  }

  /**
   * An impact in a cinematic: the operator is jolted (a downward knock on the bob spring) and the
   * lens punches in by `deg`. Scaled by the motion setting.
   */
  jolt(strength: number, deg: number): void {
    // (Round 20: a shaped push over ~50 ms, not an instant change of velocity: the same knock,
    // without a one-frame jerk.)
    this.joltY -= strength * 1.4 * this.motionScale * JOLT_K;
    this.joltX += (Math.random() - 0.5) * strength * 0.8 * this.motionScale * JOLT_K;
    this.fovKick -= deg * this.motionScale;
    // The frame tips on the blow, then rights itself.
    this.rollKick += (Math.random() < 0.5 ? -1 : 1) * Math.min(0.025, 0.012 * strength) * this.motionScale;
  }

  /** A lens punch (the start burst). */
  kick(deg: number): void {
    this.fovKick += deg * this.motionScale;
  }

  private targetPos = new THREE.Vector3();
  private tmp = new THREE.Vector3();
  private targetLook = new THREE.Vector3();
  private fwd = new THREE.Vector3();
  private right = new THREE.Vector3();

  private place(out: THREE.Vector3, base: THREE.Vector3, along: number, lat: number, up: number) {
    return out.copy(base).addScaledVector(this.fwd, along).addScaledVector(this.right, lat).setY(base.y + up);
  }

  /**
   * How much to compose for a tall screen with the interface over its lower part: 0 on a landscape
   * screen with no dock, 1 on a phone in portrait. Settled shots pull back and aim lower by this, so
   * the runner's feet sit above the dock line.
   */
  private get compact(): number {
    const pf = Math.min(1, Math.max(0, (1 - this.camera.aspect) / 0.5));
    return Math.min(1, Math.max(pf, this.shiftTarget / 0.2));
  }

  /**
   * After the result card appears: stand back far enough that the whole runner fits ~75 % of the
   * band between the card and the dock, and aim at the hips, so the view offset (applyShift) sets
   * him in the middle of that band, under the card. Not while the lens looks down into a chasm.
   */
  private resultFrame(f: Frame): Frame {
    const k = this.revealK;
    if (k <= 0.001 || this.gap > 0.5) return f;
    const band = Math.max(0.25, 1 - this.insetTop - this.insetBottom);
    const a = this.camera.aspect;
    const lens = Math.min(96, f.fov * (a < 1 ? Math.min(1.55, 1 + (1 - a) * 0.95) : 1));
    const tanH = Math.tan((lens * Math.PI) / 360);
    // The fallen door: keep its mask in the band too — stand back and low enough that runner
    // (feet) and mask (crown, ~4.7 m up, `subjectAhead` beyond him) share it, aiming between them.
    if (this.crashShot === 'gate' && this.subjectAhead > 0 && this.mode === 'crash') {
      const A = this.subjectAhead;
      const D = Math.min(10, Math.max(4, 4.4 / (0.9 * band * 2 * tanH) - A * 0.5));
      const g: Frame = { along: -D, lat: 0.45 * D * Math.sign(f.lat || 1), up: 1.4, lAlong: A * 0.5, lLat: 0, lUp: 1.9, fov: f.fov, focus: 0 };
      return mixFrame(f, g, k);
    }
    // Round 17: beside the interface column (landscape, sideK) he is no longer squeezed into the
    // band between card and dock: frame him at ~36 % of the frame height, at that distance exactly
    // (closer or further), and let keepInFrame stand him on the third beside the column.
    const needBand = 1.95 / (0.75 * band * 2 * tanH);
    const g = this.mode === 'cashout' ? this.grand : 0;
    const needSide = 1.95 / ((0.36 - 0.02 * g) * 2 * tanH);
    const dy = f.up - 1.0;
    const d0 = Math.max(0.3, Math.hypot(f.along, f.lat, dy));
    // Round 20: and never so far that he is a dot: pull in until he fills ~38 % of the band.
    const needFar = 1.95 / (0.38 * band * 2 * tanH);
    // (A man lying on the stone is not 1.95 m tall in the frame: once the crash lens has closed in
    // on him, keepInFrame alone keeps him whole; the standing stand-back would undo the close-in.)
    const lying = this.mode === 'crash' && this.closeK > 0.5;
    const mBand = d0 < needBand ? (lying ? 1 : needBand / d0) : d0 > needFar ? needFar / d0 : 1;
    // (With the card itself, not the early pan ahead of it: that stood the crash close-in back.)
    // (Camera round 7: beside the column, a fallen man from nearer than a standing one — at
    // the standing distance the fallen pillar and trip were a sixth of the frame; from the close-in
    // itself the rockfall's legs reached in behind the dock.)
    // (Camera round 7: a close-in asked nearer than the standing one — the desktop pillar's — nearer
    // beside the card too: from 0.72 he was a fifth of the frame.)
    const m = lerp(mBand, ((this.mode === 'crash' ? 0.72 / Math.sqrt(Math.max(1, this.closeIn)) : 1) * needSide) / d0, Math.min(this.sideK, k * 1.5));
    const out: Frame = { ...f, along: f.along * m, lat: f.lat * m, up: 1.0 + dy * m, lAlong: lerp(f.lAlong, 0.3, 0.85), lLat: lerp(f.lLat, 0, 0.85), lUp: lerp(f.lUp, 0.95, 0.85), focus: f.focus * 0.15 };
    // Camera round 6: a grand escape's lens comes down to his waist and looks up at him, a little
    // wider. (Camera round 7: at about the same size in the frame — stood further back as well, he
    // was a fifth of its height at the far edge; the lens is what is grander, not the distance.)
    if (g > 0) {
      out.up = lerp(out.up, 0.85, 0.85 * g);
      out.lUp = lerp(out.lUp, 1.3, g);
      out.fov += 4 * g;
    }
    return mixFrame(f, out, k);
  }

  private settled(f: Frame): Frame {
    const k = this.compact;
    if (k <= 0) return f;
    return { ...f, along: f.along * (1 + 0.3 * k), lat: f.lat * (1 + 0.2 * k), up: f.up + 0.3 * k, lUp: f.lUp - 0.3 * k };
  }

  private shot(runnerPos: THREE.Vector3, f: Frame) {
    this.place(this.targetPos, runnerPos, f.along, f.lat, f.up);
    this.place(this.targetLook, runnerPos, f.lAlong, f.lLat, f.lUp);
    if (f.focus > 0) {
      const y = this.targetLook.y;
      this.targetLook.lerp(this.focus, f.focus).setY(y);
    }
    return f.fov;
  }

  private computeTarget(runnerPos: THREE.Vector3, runnerYaw: number, intensity: number, dt: number, snap = false) {
    const k = snap ? 1e6 : 1;
    const follow = this.mode === 'run' || this.mode === 'lead' ? 2.6 : this.mode === 'crash' || this.mode === 'cashout' ? 0.6 : 1.6;
    // Round 14 corners: in the run the lens leads into a bend (yawLead, from the route ahead) and
    // follows faster through it, so it swings round the corner with him instead of lagging into
    // the outside wall.
    const run = this.mode === 'run' || this.mode === 'lead';
    const lead = run ? this.yawLead : 0;
    const quick = run ? 1 + 1.2 * Math.min(1, Math.abs(this.yawLead) / 0.5) : 1;
    this.yaw += angleDelta(this.yaw, runnerYaw + lead) * (1 - Math.exp(-follow * quick * dt * k));
    const yaw = this.yaw;
    this.fwd.set(-Math.sin(yaw), 0, -Math.cos(yaw));
    this.right.set(Math.cos(yaw), 0, -Math.sin(yaw));
    // (Once the card is up the orbit holds where it is: still following his turns in the cheer
    // while the composition panned him beside the card, the lens whipped round and lost him.)
    if (this.bodyFwdOk && !this.revealed) {
      const d = Math.atan2(this.bodyFwd.dot(this.right), this.bodyFwd.dot(this.fwd));
      // (Eased: a spin in the clip turns the orbit, never whips it.)
      this.faceD += angleDelta(this.faceD, d) * (1 - Math.exp(-5 * dt * k));
    } else if (!this.bodyFwdOk) this.faceD = 0;
    const I = intensity;
    const s = this.side;
    const T = this.modeT;
    let fov = 55;
    switch (this.mode) {
      case 'title': {
        // An establishing move: high over the causeway looking down the way ahead, drifting down
        // to a low three-quarter view behind the runner (who sits right of frame, clear of the
        // title copy), and back up. Reduced motion slows it to a crawl.
        const period = this.motionScale < 1 ? 90 : 46;
        const c = ease(0.5 - 0.5 * Math.cos((2 * Math.PI * this.t) / period));
        const drift = Math.sin(this.t * 0.11) * 0.25;
        // At 5.4 m the high pass looked straight into the crowns of the arches over the road (7–8 m):
        // big soft blocks across the top of the frame. It rides above them instead.
        const tall = Math.min(1, Math.max(0, (1 - this.camera.aspect) / 0.5));
        const pass: Frame = {
          // (Camera round 3: and 1.4 m nearer him on a tall screen. The title keeps his boots in the
          // band over its copy, which tilts the lens up as far as his depression angle asks; from
          // nearer and as high, that angle is steeper, the horizon rides higher, the karst is small.)
          along: lerp(-8.5 + 1.4 * tall, -2.3, c),
          lat: lerp(-0.5, -1.45, c) + drift,
          // (Round 9: on a wide screen too; at 5.4 m the desktop title looked through the stacked
          // stones of the arch beside the lens, a quarter of the frame each side.)
          up: lerp(9.0 + 0.8 * tall, 1.05, Math.pow(c, 1.5)),
          lAlong: lerp(22, 6, c),
          lLat: lerp(0.2, 0.95, c),
          // (Camera round 3, coordinator: on a tall screen the high pass looks lower — level with the
          // karst's face, its tall frame showed the cliff as one flat grey shape over two thirds of
          // the sky. The horizon now sits nearer the top, the karst smaller on it, as on a desktop.
          // Not at the low end of the move, which looks up past him at open sky.)
          lUp: lerp(0.4, 1.55, c) - 2.4 * tall * (1 - c),
          focus: 0,
          fov: lerp(50, 44, c),
        };
        // A phone held upright: the copy covers the lower half (Title.tsx reports it), and from the high
        // pass he stood behind its buttons. There the move is a lower, closer one in the half left free:
        // he stands whole over the headline, the way and the ruins open above his shoulders.
        const half: Frame = {
          along: lerp(-7.0, -3.5, c),
          lat: lerp(-0.35, -0.95, c) + drift * 0.6,
          up: lerp(3.5, 1.55, c),
          lAlong: lerp(22, 6, c),
          lLat: lerp(0.1, 0.5, c),
          lUp: lerp(-2.0, 0.6, c),
          focus: 0,
          fov: lerp(50, 46, c),
        };
        fov = this.shot(runnerPos, mixFrame(pass, half, tall * Math.min(1, this.insetBottom / 0.4)));
        break;
      }
      case 'setup': {
        // The whole runner stands in the band the interface leaves free (the view offset centres
        // that band, see setInsets): stand back far enough that head to feet fill ~60 % of it,
        // and aim at the hips.
        // On a wide screen a narrower lens from further back: the corridor walls beside the lens
        // filled a quarter of the frame on each side as huge soft slabs.
        const a = this.camera.aspect;
        const sfov = a > 1 ? 44 : 52;
        // The lens as update() will open it on a portrait screen (see `portrait` there).
        const lens = Math.min(96, sfov * (a < 1 ? Math.min(1.55, 1 + (1 - a) * 0.95) : 1));
        const span = 0.6 * this.free * 2 * Math.tan((lens * Math.PI) / 360);
        const back = Math.min(9, Math.max(2.75, 1.95 / span));
        // Camera round 2 (QA hunt, the first thing after ENTER): out of the title's high pass the aim
        // stays down the way while the lens is still high, and comes onto him as it descends. Aimed
        // at his hips from 9.8 m up, the first quarter second looked down onto the crown of the arch
        // under the lens (loose blocks filling the frame).
        const hk = ease(THREE.MathUtils.clamp((this.pos.y - runnerPos.y - 3.4) / 4.4, 0, 1));
        this.setupHigh = hk;
        fov = this.shot(runnerPos, F(-back, 0.25 + 0.06 * back, 1.15 + 0.12 * back, lerp(0.6, 18, hk), lerp(0.1, 0.3, hk), lerp(0.92, 0.5, hk), sfov));
        break;
      }
      case 'lead': {
        // Low beside the coiled runner, easing in: the held breath before the go.
        const p = ease(T / 1.2);
        fov = this.shot(runnerPos, this.fitInBand(F(lerp(-2.45, -1.95, p), lerp(0.62, 0.78, p), lerp(1.2, 1.02, p), 7, 0.1, 1.05, lerp(52, 47, p))));
        break;
      }
      case 'run': {
        // Low and close on a wide lens (the references): shoulder height, the runner big and left
        // of centre, the way ahead open to the right. Energy rises with the run tier: closer and
        // lower at the top tiers, a wider lens, a drift. fitInBand keeps him whole, boots
        // included, above the cash-out plate.
        const d = this.drive;
        const hi = Math.max(0, d - 2.5);
        // Round 11: the chase closes in and drops as the multiplier climbs (the lens widens with it,
        // so he keeps his size while the world rushes past faster at the edges).
        const dist = 2.25 - 0.25 * I - 0.12 * hi;
        const drift = 0.22 * I * Math.sin(this.t * 0.37) * this.motionScale;
        // Round 8: a three-quarter view over his right shoulder, a hand lower than before. Straight
        // from behind the forward lean of the run (9°) and the sprint (17°) vanished into his own
        // silhouette and read as an upright jog; from the side and below it reads as drive.
        // Round 9: on a narrow (portrait) frame the shoulder offset pushed his far arm off the left
        // edge; there it comes in toward the axis (keepInFrame below enforces the margin).
        const narrow = Math.min(1, Math.max(0, (1 - this.camera.aspect) / 0.5));
        // (Camera round 7: on a wide screen the lens also opens 6° while it passes over a piece he jumps:
        // the piece crossing the frame's foot is that much less of it.)
        const wide = Math.min(1, Math.max(0, (this.camera.aspect - 1) / 0.5));
        const lat = lerp(0.72, 0.24, narrow);
        // Round 13: tier 0 already a run for his life — a hand lower (the floor streams past the lens)
        // and 4° wider from the go; the top of the climb is where it was.
        // World round 23 (coordinator): phone portrait run framing — on a portrait screen the look point
        // rises 1.4 m (pitch up) and the lens is 8° narrower before the portrait widening: the bottom
        // 40 % of a phone frame was paving tiles, the world a thin band above him. Landscape is
        // unchanged (narrow = 0).
        // Round 20 (coordinator, cash-out review): through the escape's run-on and braking the chase
        // comes in closer and lower on a longer lens (escapeIn, set by the game, 0 → 1), so he
        // grows from a small figure under the multiplier to a fifth of the frame and more.
        const k = this.escapeIn;
        // FX round 21 (camera life): an operator, not a rail. The aim wanders slowly over the way
        // (two incommensurate sines each, periods ~7-15 s: never a visible loop) — a couple of degrees
        // of pan, under one of tilt. (The aim only: a drifting position added to every swap out of
        // the run, the escape's above all, and the swap's jerk limit has no room for it.) With it the
        // look point leans toward where the way goes a second ahead (aheadLat, from the route), so a
        // bend opens in the frame before he takes it, and the chase rises and dips with a share of a
        // jump or a slide (lift) instead of watching him leave the frame's level. Faded out through
        // the escape's run-on (k), scaled by the motion setting.
        const life = this.motionScale * (1 - k);
        const t = this.t;
        const wx = Math.sin(t * 0.43 + 0.3) * 0.6 + Math.sin(t * 0.69 + 2.1) * 0.4;
        const wy = Math.sin(t * 0.51 + 1.7) * 0.6 + Math.sin(t * 0.83 + 0.4) * 0.4;
        this.liftK = damp(this.liftK, THREE.MathUtils.clamp(this.lift, -0.6, 1.2), 10, dt);
        const lift = this.liftK * (1 - k);
        // (Camera round 2: not on top of the corner's own lead. At a right-angle corner the orbit's
        // yawLead already swings the lens ~40° into the turn; the look point leaning a further 1.5 m
        // pushed him out to a third of the frame from its left edge before he had turned.)
        const bend = THREE.MathUtils.clamp(this.aheadLat * 0.3, -1.5, 1.5) * (1 - k) * (1 - 0.7 * Math.min(1, Math.abs(this.yawLead) / 0.4));
        const fr = this.fitInBand(
            F(
              // (Round 20, coordinator: out to his right shoulder, 45° off his back — the swing round
              // to his face at the celebration then has half as far to go: a 180° orbit at 5 m in
              // half a second whipped the frame and lost him.)
              // (Not for the knee slide: it carries him metres across to his right, out of that frame;
              // there the lens stays behind him, closer and lower: escapeWide = 0.)
              lerp(-dist, lerp(-2.0, -1.6, this.escapeWide) * (1 + 0.3 * narrow), k),
              lerp(lat + drift, lerp(0.62, lerp(1.6, 1.25, narrow), this.escapeWide), k),
              lerp(1.24 - 0.08 * I - 0.06 * hi, 1.1, k) + 0.25 * lift,
              lerp(9, lerp(3, 1.4, this.escapeWide), k),
              lerp(lerp(0.6, 0.18, narrow) + drift * 0.4, lerp(0.2, -0.35, narrow * this.escapeWide), k) + 0.4 * wx * life + bend,
              lerp(1.0 + 0.08 * I + 1.4 * narrow, 1.05 + 1.4 * narrow, k) + 0.12 * wy * life + 0.5 * lift + 0.9 * this.overPiece * (1 - k),
              lerp(64 + 14 * I + 3 * hi - 8 * narrow, 55 - 8 * narrow, k) + 6 * this.overPiece * (1 - k) * wide,
            ),
          );
        // Camera round 2: between walls the lens gives way toward the middle of the way (latRoom, from
        // the game: ≥ 1.25 m off a wall on his right). On the fitted frame: the fit scales the whole
        // offset (×1.6-1.9 on a wide screen), so the shoulder's 0.72 m put the lens 1.3 m out.
        // (Landscape only: a portrait chase sits 0.24 m out, already in the middle of the way — and
        // easing that in moved the phone's hand-over into a fall: the pillar's recoil left the frame.)
        // Camera round 5: the stand-back that fits his whole figure in the band when the shot as
        // composed cannot (a climb: see keepInFrame).
        if (this.runBack > 1e-3) {
          const d0 = Math.max(0.5, -fr.along);
          const d1 = d0 + this.runBack * (1 - k);
          fr.lat *= d1 / d0;
          fr.along = -d1;
        }
        const room = Math.max(0.12, this.latRoom);
        if (fr.lat > room) fr.lat = lerp(room, fr.lat, Math.max(k, narrow));
        fov = this.shot(runnerPos, fr);
        break;
      }
      case 'crash': {
        // Round 20: after the impact of a slam, a trip, a fall onto the stone or a side hit, the
        // lens closes in on him where he lies (game sets closeIn): a low three-quarter view ~2.8 m
        // from his body, so the figure fills a third of the frame instead of a dot behind the dust.
        this.closeK += ((this.closeIn > 0 ? 1 : 0) - this.closeK) * (1 - Math.exp(-dt * 1.6));
        this.wideK += ((this.wide > 0 && this.closeIn <= 0 ? 1 : 0) - this.wideK) * (1 - Math.exp(-dt * 6));
        let cf = this.crashFrame(T / (1 + 0.5 * this.epic), s);
        // (closeIn > 1 comes closer still; a portrait screen opens its lens, so it comes closer too.)
        const ck = (this.camera.aspect < 1 ? 0.72 : 1) / Math.max(1, this.closeIn);
        if (this.closeK > 0.001) cf = mixFrame(cf, { along: -2.2 * ck, lat: 1.35 * ck * this.closeSide * (s || 1), up: 0.35 + 1.4 * ck + this.closeUp, lAlong: 0.1, lLat: 0, lUp: 0.35, fov: cf.fov, focus: 0 }, this.closeK);
        fov = this.shot(runnerPos, this.resultFrame(this.settled(cf)));
        this.chasmHold(s);
        this.pitHold(s, runnerPos, T);
        // (Camera round 6: once he is down, the ledge's hold — 4.5 m and more over him — narrows to
        // a fifth less: a lying figure seen from there was a sixth of a phone frame. Camera round 7:
        // on a phone, whose lens is opened for the tall frame, by three tenths.)
        if (this.pitK > 0) fov *= 1 - (this.camera.aspect < 1 ? 0.3 : 0.2) * Math.min(this.pitK, this.closeK);
        // (Camera round 2: up over the fall's debris lying across the sight line; set by the game.)
        this.targetPos.y += this.craneUp;
        break;
      }
      case 'cashout': {
        fov = this.shot(runnerPos, this.resultFrame(this.settled(this.escapeFrame(T, s))));
        // Round 20: the orbit is about the composition's eased subject; the clips walk him a metre
        // or two off it (the salute turns and steps back toward the lens), and the lens came within
        // half a metre of him. Never nearer his body than 1.9 m across the ground.
        if (this.bodyAt) {
          const dx = this.targetPos.x - this.bodyAt.x;
          const dz = this.targetPos.z - this.bodyAt.z;
          const d = Math.hypot(dx, dz);
          const dMin = this.camera.aspect < 1 ? 1.6 : 1.9;
          if (d < dMin) {
            const k = d > 1e-3 ? dMin / d : 1;
            this.targetPos.x = this.bodyAt.x + (d > 1e-3 ? dx * k : -this.fwd.x * dMin);
            this.targetPos.z = this.bodyAt.z + (d > 1e-3 ? dz * k : -this.fwd.z * dMin);
          }
        }
        break;
      }
    }
    this.rawTarget.copy(this.targetPos);
    this.runnerAt.copy(runnerPos);
    this.constrain(this.rawTarget);
    this.applyClearance(this.targetPos, this.swing, this.pull);
    return fov;
  }

  /** Rotate the target about the runner by `swing`, pull it toward the chest by `pull`, keep it in the corridor. */
  private applyClearance(out: THREE.Vector3, swing: number, pull: number): THREE.Vector3 {
    const r = this.runnerAt;
    const dx = out.x - r.x;
    const dz = out.z - r.z;
    const c = Math.cos(swing);
    const sn = Math.sin(swing);
    out.x = r.x + dx * c + dz * sn;
    out.z = r.z - dx * sn + dz * c;
    if (pull < 1) {
      this.eye.set(r.x, r.y + 1.3, r.z);
      out.sub(this.eye).multiplyScalar(pull).add(this.eye);
    }
    this.constrain(out);
    return out;
  }

  /**
   * Round 20: the share of a 5 x 3 grid of sight lines from a lens at `p` (looking at his chest)
   * that meet a solid nearer than 60 % of the way to him.
   */
  private foreCover(p: THREE.Vector3): number {
    const r = this.runnerAt;
    const chest = this.fcC.set(r.x, r.y + 1.1, r.z);
    const d = p.distanceTo(chest);
    if (d < 0.5) return 0;
    const fwd = this.fcF.copy(chest).sub(p).normalize();
    const right = this.fcR.crossVectors(fwd, this.fcU.set(0, 1, 0)).normalize();
    const up = this.fcU.crossVectors(right, fwd).normalize();
    const tv = Math.tan((this.fov * Math.PI) / 360);
    const th = tv * this.camera.aspect;
    let hits = 0;
    for (const v of [-0.6, 0, 0.6])
      for (const h of [-0.8, -0.4, 0, 0.4, 0.8]) {
        const dir = this.fcD.copy(fwd).addScaledVector(right, h * th).addScaledVector(up, v * tv).normalize();
        const to = this.fcT.copy(p).addScaledVector(dir, 0.6 * d);
        if (this.occlude(p, to) !== null) hits++;
      }
    return hits / 15;
  }
  private fcC = new THREE.Vector3();
  private fcF = new THREE.Vector3();
  private fcR = new THREE.Vector3();
  private fcU = new THREE.Vector3();
  private fcD = new THREE.Vector3();
  private fcT = new THREE.Vector3();

  /** The nearest obstacle between the runner's chest/head and `p`, as a fraction of the way (or null). */
  private blockedAt(p: THREE.Vector3): number | null {
    const r = this.runnerAt;
    let best: number | null = null;
    for (const h of [1.25, 1.62]) {
      this.eye.set(r.x, r.y + h, r.z);
      const len = this.eye.distanceTo(p);
      const d = this.occlude(this.eye, p);
      if (d !== null && d < len - 0.15) best = Math.min(best ?? 1, d / len);
    }
    return best;
  }

  /**
   * Keep the runner in sight: every few frames test the sight lines from chest and head to the
   * camera target. Blocked for a moment → swing the orbit to the nearest clear angle (settled shots)
   * or pull in in front of the obstacle; clear for a while → ease back. Hysteresis stops jitter.
   */
  private clearance(dt: number): void {
    this.occT -= dt;
    const run = this.mode === 'run' || this.mode === 'lead';
    // (Camera round 6: not the ledge's hold, whose place is chosen against the geometry with its sight
    // lines to him lying on the trough's floor: tested from a standing man's chest there, the broken
    // edge "blocked" it and the pull drew the lens down into the trough after him.)
    if (this.pitK > 0.01) {
      this.swingTarget = 0;
      this.pullTarget = 1;
      this.blockedT = 0;
    } else if (this.occT <= 0 && this.mode !== 'title') {
      const step = run ? 0.25 : 0.1;
      this.occT = step;
      const cur = this.applyClearance(this.cand.copy(this.rawTarget), this.swingTarget, 1);
      // Round 20 (coordinator, cash-out review): in the settled result shot, a near solid filling
      // the foreground (a stone block beside the lens, a tree trunk) counts as blocking too, though
      // it hides none of him: more than 15 % of the frame nearer than 60 % of the way to him.
      // (The escape only: on a crash it swung the close-in back off him — a retreat.)
      const fore = (p: THREE.Vector3) => (this.mode === 'cashout' && this.revealK > 0.3 && this.foreCover(p) > 0.15 ? 1 : null);
      const hit = this.blockedAt(cur) ?? fore(cur);
      if (hit === null) {
        this.blockedT = 0;
        this.clearT += step;
        if (this.clearT > 0.5) this.pullTarget = 1;
        if (this.swingTarget !== 0 && this.clearT > 1.0 && this.blockedAt(this.applyClearance(this.cand.copy(this.rawTarget), 0, 1)) === null) this.swingTarget = 0;
      } else {
        this.clearT = 0;
        this.blockedT += step;
        if (this.blockedT >= 0.1) {
          let found = false;
          if (!run) {
            for (const d of [0.35, -0.35, 0.7, -0.7, 1.05, -1.05, 1.4, -1.4]) {
              const a = this.swingTarget + d;
              if (Math.abs(a) > 1.6) continue;
              const cand = this.applyClearance(this.cand.copy(this.rawTarget), a, 1);
              if (this.blockedAt(cand) === null && fore(cand) === null) {
                this.swingTarget = a;
                this.pullTarget = 1;
                found = true;
                break;
              }
            }
          }
          // Pull in front of the obstacle — but a cinematic never closes to a face-filling close-up.
          const len = this.cand.distanceTo(this.eye.set(this.runnerAt.x, this.runnerAt.y + 1.3, this.runnerAt.z));
          const floor = run ? 0.3 : Math.min(1, MIN_SHOT / Math.max(0.01, len));
          if (!found) this.pullTarget = Math.max(floor, Math.min(this.pullTarget, hit - 0.12));
        }
      }
    }
    this.swing = damp(this.swing, this.swingTarget, 2.2, dt);
    this.pull = damp(this.pull, this.pullTarget, this.pullTarget < this.pull ? 6 : 1.2, dt);
  }

  /**
   * Escape choreography per variant, as an orbit around the runner (angle 0 = behind, π = in
   * front). Bigger escapes orbit wider and crane higher, slower.
   */
  private escapeFrame(T0: number, s: number): Frame {
    const e = this.epic;
    // (Round 20: the celebration's beats come 0.33 s later now: four real steps to turn.)
    // (Round 20, coordinator cash-out review: the swing to the front no longer slows with the size
    // of the win — at 60x it took 3 s and the celebration played to his back.)
    // (Round 20: and it starts with the clip — the 0.33 s wait is gone too.)
    const T = Math.max(0, T0 - 0.05);
    let a: number;
    let r: number;
    let up: number;
    let lAlong: number;
    let lUp: number;
    let fov: number;
    const low = ease((T - 2.3) / 1.1);
    switch (this.escapeShot) {
      case 'salute':
        // Stay behind: the runner turns back to face the lens for the salute.
        a = lerp(0.15, 0.6, ease(T / 1.1));
        r = lerp(3.6, 4.3, ease(T / 2));
        up = lerp(1.7, 1.45, ease((T - 1) / 1.5));
        lAlong = lerp(2.5, 0, ease(T / 1.4));
        lUp = lerp(1.25, 1.05, ease((T - 1) / 2));
        fov = lerp(52, 48, ease((T - 1) / 2));
        break;
      case 'leap':
        // Swing out to profile to watch the leap, then on round to a low three-quarter front.
        a = lerp(0.2, 1.45, ease(T / 0.9)) + lerp(0, 0.75, ease((T - 0.9) / 1.0));
        r = lerp(3.8, 4.4, ease(T / 0.8)) - 0.2 * low;
        up = lerp(1.5, 1.25, ease(T / 0.8)) - 0.15 * low;
        lAlong = lerp(2.5, 0, ease(T / 1.2));
        lUp = lerp(1.2, 1.1, low);
        fov = lerp(54, 49, low);
        break;
      case 'cheer':
        // Round to the front, low, looking up at the raised fists.
        a = lerp(0.15, 2.45, ease(T / 1.0));
        r = lerp(3.6, 4.1, low);
        up = lerp(1.6, 0.95, low);
        lAlong = T < 0.35 ? 3 : lerp(1.5, 0, ease((T - 0.35) / 1.5));
        lUp = lerp(1.2, 1.2, low);
        fov = lerp(52, 50, low);
        break;
      default:
        // Look-back: orbit round to a three-quarter front as they stop, then low for the fist.
        a = lerp(0.15, 2.25, ease((T - 0.1) / 1.0)) + Math.max(0, T - 3.4) * 0.03;
        r = lerp(3.6, 4.0, low);
        up = lerp(T < 0.45 ? 1.65 : 1.5, 1.1, low);
        lAlong = T < 0.45 ? 3 : lerp(1.5, 0, ease((T - 0.45) / 1.5));
        lUp = lerp(1.2, 1.15, low);
        fov = lerp(52, 48, low);
    }
    // Round 20 (coordinator, cash-out review): the orbit ends where he is FACING, not on a fixed
    // angle off the way: the clips turn him (the look-back turns him round to the lens behind, the
    // slide turns him across), and a fixed front-of-the-way angle filmed his back. The swing runs
    // from behind (0.15) to a three-quarter view 0.65 rad off his face, on the variant's own beat.
    if (this.bodyFwdOk) {
      // (From where the run-on left the lens, 45° off his back on his right, over 1.15 s.)
      const a0 = lerp(0.27, 0.79, this.escapeWide);
      const w = ease(T / 1.15);
      // (With the clip's end facing known, the three-quarter view of that — on whichever side is
      // nearer — and held: he turns round into it.)
      const fd = this.faceEnd !== null ? this.faceEnd : this.faceD;
      const f1 = Math.PI - ((s || 1) * fd + 0.65);
      const f2 = Math.PI - ((s || 1) * fd - 0.65);
      const aFront = Math.abs(angleDelta(a0, f1)) <= Math.abs(angleDelta(a0, f2)) ? f1 : f2;
      const aU = a0 + angleDelta(a0, aFront);
      a = lerp(a0, aU, w);
      // (The look comes onto him as the lens swings: a look point metres up the way, from a lens
      // in front of him, put him at the frame's edge.)
      lAlong *= 1 - ease(T / 0.5);
    }
    // Grand escapes: a wider orbit that cranes up as it settles. (Round 20: closer all round: he
    // was a fifth of the frame in the turn.)
    // (Round 20, coordinator: closer and lower than before — he was a tenth of the frame, the crane
    // looked down on him from over his head.)
    const crane = e * ease((T - 1.2) / 2.5);
    r *= 0.72 * (1 + 0.1 * e);
    up += 0.35 * crane;
    fov += 3 * e;
    lUp += 0.2 * crane;
    // (Round 20, coordinator cash-out review: the threshold shot is gone — after the first beat the
    // lens swung back behind him toward the gate of light, and the celebration played to his back,
    // small against the light. The card lands once its peak has been seen from the front.)
    // Portrait: the lens is already opened up for width; come in so the figure keeps its size.
    if (this.camera.aspect < 1) r *= 0.66;
    // Round 20 (coordinator, cash-out review): the orbit stays over the way. Facing out over the
    // edge he drew the lens out sideways into the rocks and the water beside the causeway (it sat
    // inside a boulder for a second and a half): sideways, it comes in closer instead.
    const latMax = 1.75;
    if (Math.abs(Math.sin(a)) * r > latMax) r = Math.max(1.6, latMax / Math.abs(Math.sin(a)));
    return { along: -Math.cos(a) * r, lat: s * Math.sin(a) * r, up, lAlong, lLat: 0, lUp, focus: 0, fov };
  }

  /** Crash choreography per staging, in the runner's frame (s = the open side). */
  private crashFrame(T: number, s: number): Frame {
    const f = this.crashBase(T, s);
    // A big fall pulls wider and cranes higher, slowly, to take in the whole collapse.
    const grow = ease(T / 2.6) * this.epic;
    // A tall screen already opens the lens (and settles further back): stay closer on the gate.
    const tall = this.camera.aspect < 1 ? 0.8 : 1;
    // (The ledge: no crane or pull-back with the size of the fall. The beat is him dropping with
    // the floor, held at the lip; see crashBase.)
    if (this.crashShot === 'ledge') return f;
    if (this.crashShot === 'gate') return { ...f, along: f.along * (1 + 0.18 * grow) * tall, up: f.up + 0.7 * grow, lUp: f.lUp + 0.4 * grow, fov: f.fov + 2 * grow };
    const v = this.variant ? -0.35 : 0;
    // (Round 20: a throw across the frame — the side hit — opens the shot while he flies.)
    const w = this.wideK;
    const out = { ...f, along: f.along * (1 + 0.5 * grow) * (1 + 0.8 * w), lat: f.lat * (1 + 0.25 * grow) * (1 + 0.5 * w), up: f.up + 1.6 * grow + v * ease(T / 2), fov: f.fov + 4 * grow + 10 * w };
    // The runner went down with the floor: lean out over the lip and tilt down into the gap.
    if (this.crashShot === 'chasm' && this.gap > 0) return mixFrame(out, F(-1.3, 1.1 * s, 3.1, 1.2, 0, -2.8, 56, 0), this.gap);
    return out;
  }

  private crashBase(T: number, s: number): Frame {
    switch (this.crashShot) {
      case 'gate':
        // Pull back and rise at once, eyes up on the door coming down, then settle off-axis and
        // high: the runner, the broken slabs and the carved door together, never the door alone.
        return track(
          [
            [0, F(-3.2, 0.3 * s, 1.9, 4, 0, 2.8, 60, 0)],
            [0.4, F(-5.6, 1.1 * s, 2.6, 3, 0, 3.4, 62, 0.25)],
            [1.2, F(-6.8, 1.8 * s, 3.4, 2.4, 0, 1.6, 58, 0)],
            // Settle high and aside, looking down the broken way: the runner, the gap, the door.
            [3.0, F(-5.6, 1.9 * s, 3.7, 1.8, 0, 0.9, 57, 0)],
            [7, F(-5.3, 1.9 * s, 3.5, 1.8, 0.2 * s, 0.9, 56, 0)],
          ],
          T,
        );
      case 'chasm':
        // Look down as the slabs go, then crane up and aside over the runner's shoulder: the runner
        // teetering at the lip in the foreground, the gap and the falling slabs beyond. A slow push.
        return track(
          [
            [0, F(-2.8, 0.2 * s, 1.85, 5, 0, 0.3, 58, 0)],
            [0.55, F(-3.0, 0.8 * s, 2.3, 4, 0, 0.1, 57, 0.3)],
            [2.0, F(-3.3, 1.55 * s, 3.3, 3, 0, -0.4, 55, 0.5)],
            [6.5, F(-2.6, 1.7 * s, 2.7, 3, 0, -0.2, 52, 0.45)],
          ],
          T,
        );
      case 'ledge':
        // Round 20 (coordinator, ledge0 review): the floor gives under him. The lens goes on from
        // the chase, behind his shoulder at the lip, and tilts down after him as he drops with
        // the slabs (the look point sinks with him to the trough's floor, 2.75 m below the root
        // this frame is measured from); it never cranes up over the walls. Once he is down the
        // close-in brings it down into the trough beside him (game sets closeIn).
        return track(
          [
            // (FX round 21: from a little further back through the drop. The chase now arrives where
            // it is composed, no longer trailing a metre behind, and from 2.3 m his boots went out
            // of the bottom of the frame as he dropped.)
            [0, F(-3.0, 0.7 * s, 1.4, 2.2, 0, 0.1, 60, 0)],
            [0.3, F(-2.95, 0.8 * s, 1.45, 1.1, 0, -1.45, 58, 0)],
            [0.75, F(-2.5, 0.95 * s, 1.35, 0.5, 0, -2.2, 56, 0)],
            [1.2, F(-2.1, 1.0 * s, 1.25, 0.3, 0, -2.35, 55, 0)],
            [6.5, F(-1.9, 1.0 * s, 1.2, 0.3, 0, -2.2, 54, 0)],
          ],
          T,
        );
      default:
        // Rockfall: pull back and look up into what is coming, then settle low and aside on the
        // crouched runner with the blocks beyond.
        return track(
          [
            [0, F(-3.0, 0.2 * s, 1.55, 3, 0, 3.4, 60, 0)],
            [0.45, F(-3.6, 0.6 * s, 1.35, 2, 0, 2.6, 58, 0.2)],
            [1.5, F(-3.7, 1.25 * s, 1.05, 0, 0, 1.0, 53, 0.5)],
            [6.5, F(-3.1, 1.5 * s, 1.25, 0, 0, 0.9, 50, 0.45)],
          ],
          T,
        );
    }
  }

  /** Medium-shot floor for the cinematics: the lens stays ≥ MIN_SHOT from the runner's head. */
  private keepMedium(runnerPos: THREE.Vector3): void {
    const head = this.tmp.set(runnerPos.x, runnerPos.y + 1.62, runnerPos.z);
    const d = this.pos.distanceTo(head);
    if (d >= MIN_SHOT) return;
    const dir = this.pos.clone().sub(head);
    if (dir.lengthSq() < 1e-6) dir.set(0, 0.3, 1);
    this.pos.copy(head).addScaledVector(dir.normalize(), MIN_SHOT);
    this.constrain(this.pos);
  }

  update(dt: number, runnerPos: THREE.Vector3, runnerYaw: number, intensity: number): void {
    if (this.titleBand && this.mode !== 'title') this.setInsets(0, 0, this.heightPx);
    this.t += dt;
    this.modeT += dt;
    // The game clamps a frame to 50 ms of presentation time. On a device (or a capture) running at a
    // frame or two a second, a settled move (title → setup, the result framing) therefore took
    // tens of seconds of real time, and the setup showed the title's view with only the runner's
    // head above the dock. Outside the run the springs follow real time too (capped at 1 s a frame);
    // presentation keyframes still run on game time.
    const now = performance.now();
    const wall = this.wallClock && this.lastWall > 0 ? Math.min(1, (now - this.lastWall) / 1000) : 0;
    this.lastWall = now;
    // Clarity round 21: in the settled shots without keyframes (title, setup) every step of the
    // shot — springs, clearance, the fit into the free band — runs on one dt, the frame's real time
    // capped at 0.25 s. With the springs on real time (up to 1 s a frame) and the fit on 50 ms of
    // presentation, a device at a frame every few seconds never settled: the runner sank behind the
    // dock, then rose out of the top of the frame. (Crash and cash-out shots, keyed to presentation
    // time, keep their springs on real time as before.)
    const settled = this.mode === 'title' || this.mode === 'setup';
    if (settled) dt = Math.max(dt, Math.min(wall, 0.25));
    const sdt = this.mode === 'run' || this.mode === 'lead' ? dt : settled ? dt : Math.max(dt, wall);
    const fov = this.computeTarget(runnerPos, runnerYaw, intensity, dt);
    this.clearance(dt);
    const running = this.mode === 'run';
    const stiff = running ? 7.5 : this.mode === 'title' ? 1.2 : this.mode === 'lead' ? 2.4 : 3.2;
    dampV(this.pos, this.targetPos, stiff, sdt);
    if (running) {
      // Hold the chase distance along the route; springs only carry sway and height. For the first
      // moments of a run the hold is loose, so the runner bursts away before the lens catches up.
      const along = this.tmp.copy(this.targetPos).sub(this.pos).dot(this.fwd);
      const hold = 30 * (0.12 + 0.88 * ease(this.modeT / 0.9));
      this.pos.addScaledVector(this.fwd, along * (1 - Math.exp(-dt * hold)));
    }
    if (this.mode === 'cashout' || this.mode === 'crash') {
      // Settled shots: keep up with a runner still carrying speed (a big escape's run-out) along the
      // route, so the figure never shrinks into the distance while the springs catch up.
      const along = this.tmp.copy(this.targetPos).sub(this.pos).dot(this.fwd);
      // An escape's run-out carries real speed for its first second: keep up harder then.
      // (Round 20: and a fall's first second — the dive over the drum, the slam — carries him on at
      // run speed: a slack follow read as the lens backing away. The output spring smooths it.)
      const k = this.mode === 'cashout' && this.modeT < 1.6 ? 10 : this.mode === 'crash' && this.modeT < 1.4 ? 16 : 6;
      this.pos.addScaledVector(this.fwd, along * (1 - Math.exp(-dt * k)));
    }
    dampV(this.look, this.targetLook, stiff * 1.4, sdt);
    this.constrain(this.pos);
    if (this.mode === 'cashout' || this.mode === 'crash') this.keepMedium(runnerPos);
    // Never let the lens dip under the runner's feet.
    this.pos.y = Math.max(this.pos.y, runnerPos.y + 0.6);
    // Portrait screens: open the vertical angle so the way ahead still fits across.
    const a = this.camera.aspect;
    const portrait = a < 1 ? Math.min(1.55, 1 + (1 - a) * 0.95) : 1;
    this.fovKick *= Math.exp(-dt * 2.2);
    this.fov = damp(this.fov, Math.min((fov + this.fovKick) * portrait, 96), 2.5, sdt);

    // Operator: footfall bob and a little sway on a spring.
    const n = Math.max(1, Math.ceil(dt * 120));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      const fk = Math.exp(-h * JOLT_K);
      this.bobV += this.joltY * (1 - fk) / JOLT_K;
      this.swayV += this.joltX * (1 - fk) / JOLT_K;
      this.joltY *= fk;
      this.joltX *= fk;
      this.bobV += (-160 * this.bob - 15 * this.bobV) * h;
      this.bob += this.bobV * h;
      this.swayV += (-60 * this.sway - 9 * this.swayV) * h;
      this.sway += this.swayV * h;
    }
    // Bank a touch into turns.
    const yawRate = dt > 0 ? angleDelta(this.lastYaw, runnerYaw) / dt : 0;
    this.lastYaw = runnerYaw;
    const bank = 0.08 * (1 + 0.25 * this.drive);
    // (FX round 21: at most ~4° — at the old 7° a bend's bank on a phone's tall frame tipped the
    // whole way over; the same limit the settled shots keep.)
    this.dutch = damp(this.dutch, running ? THREE.MathUtils.clamp(yawRate * bank, -0.07, 0.07) * this.motionScale : 0, 3, dt);

    this.trauma = Math.max(0, this.trauma - dt * 0.9);
    const m = this.shakeEnabled ? this.motionScale : 0;
    // Continuous tremor rises with intensity; trauma adds sharp shake on impacts.
    const base = running ? 0.008 + 0.045 * intensity * intensity : 0.003;
    const amp = (base + this.trauma * this.trauma * 0.35) * m;
    const t = this.t;
    // Round 20 (motion critic): the impact part of the shake heaves at 1.5-2.5 Hz (a heavy knock,
    // ≤ 5 cm/frame² at 30 fps), not the tremor's 3-7 Hz buzz, which at impact amplitude jerked the
    // lens ~40 cm/frame². Its heave is also 30 % smaller.
    const tA = base * m;
    const kA = this.trauma * this.trauma * 0.24 * m;
    const sx = (Math.sin(t * 17.3) * 0.6 + Math.sin(t * 31.1 + 1.3) * 0.4) * tA + (Math.sin(t * 8.3) * 0.6 + Math.sin(t * 12.1 + 1.3) * 0.4) * kA;
    const sy = (Math.sin(t * 21.7 + 0.7) * 0.6 + Math.sin(t * 43.3 + 2.1) * 0.4) * tA + (Math.sin(t * 10.1 + 0.7) * 0.6 + Math.sin(t * 13.3 + 2.1) * 0.4) * kA;
    // A slow handheld breath outside the run; in the run, an operator's sway (low, uneven).
    const breathe = running ? 0 : Math.sin(t * 0.7) * 0.012 * this.motionScale;
    const hand = running ? this.motionScale * (0.6 + 0.4 * intensity) : 0;
    const hx = (Math.sin(t * 1.13) * 0.6 + Math.sin(t * 2.31 + 1.0) * 0.4) * 0.035 * hand;
    const hy = (Math.sin(t * 1.57 + 0.4) * 0.6 + Math.sin(t * 2.9 + 2.2) * 0.4) * 0.022 * hand;
    const hr = (Math.sin(t * 0.83 + 0.9) * 0.7 + Math.sin(t * 1.9) * 0.3) * 0.009 * hand;

    this.camera.position.copy(this.pos);
    // (Round 20: the shake and the footfall bob go on after the output spring below, which would
    // otherwise swallow them; the spring smooths the shot, not the deliberate tremor.)
    this.camera.position.addScaledVector(this.right, this.sway + hx);
    this.camera.position.y += breathe + hy;
    this.camera.lookAt(this.look);
    // (Camera round 5: the ceiling and the duck under a beam, before the framing, so the band sees them.)
    this.preFrame?.(dt);
    this.stakeFade = this.mode === 'run' && this.camera.aspect < 1 ? Math.min(1, this.duckLean / 0.22) : 0;
    this.camera.fov = this.fov * this.fovK;
    // Round 18: the title too (its high pass looked down the way ahead with him just under the
    // bottom edge): the boots tilt up into the band, never a stand-back (settled shots only).
    // (Round 20: the result card comes in on real time, so the composition beside it does too: on
    // the slow motion's clock the lens took a second to move him out from behind the 60x card.)
    const rdt = this.realDt > 0 ? this.realDt : dt;
    this.keepInFrame(this.bodyAt ?? runnerPos, dt, rdt);
    this.rollKick *= Math.exp(-dt * 2.6);
    this.camera.rotateZ(this.dutch + hr + this.rollKick);
    const lens = this.fov * this.fovK;
    this.camera.fov = this.zoom > 1.001 ? (2 * Math.atan(Math.tan((lens * Math.PI) / 360) * this.zoom) * 180) / Math.PI : lens;
    this.revealK += ((this.revealed && (this.mode === 'crash' || this.mode === 'cashout') ? 1 : 0) - this.revealK) * (1 - Math.exp(-rdt * 2.5));
    // The title fly-over rides high over the causeway, level with the arch crowns: their stones
    // passed a metre or two above the lens and filled the top of a phone frame as huge, soft blocks.
    // Nothing the title is about is nearer than the runner, so its near plane follows him: up to
    // 6.5 m out on the high pass (the floor is ≥ 9 m below it there), ~1.5 m on the low pass.
    // The setup on a wide screen stands back down the corridor: the walls right beside the lens are
    // clipped the same way (nothing it frames is nearer than ~40 % of the way to the runner).
    // (The upright phone's low title pass has no arch under the lens, and the road at its feet in frame: nearer.)
    if (this.mode === 'title' || this.mode === 'setup') {
      const d = this.camera.position.distanceTo(this.tmp.copy(runnerPos).setY(runnerPos.y + 1));
      this.camera.near = this.mode === 'title' ? Math.min(6.5, Math.max(0.1, (this.insetBottom > 0.2 && this.camera.aspect < 1 ? 0.27 : 0.55) * d)) : Math.min(3.5, Math.max(0.1, 0.4 * d));
    } else this.camera.near = 0.1;
    // The game's own corrections (the ceiling, the guard that draws a lens out of a wall) act on
    // the shot before the output spring, so they too are jerk-limited.
    this.preOutput?.(dt);
    this.smoothOut(dt);
    this.camera.position.addScaledVector(this.right, sx);
    this.camera.position.y += sy + this.bob;
    this.camera.rotateZ((Math.sin(t * 13.1) * 0.5 + Math.sin(t * 7.7)) * amp * 0.06); // (≤ ~2° of roll at full trauma: no Dutch angle)
    this.applyShift(dt);
    this.camera.updateProjectionMatrix();
  }

  private shift = 0;
  /** Setup only: 0..1, how high the lens still is from the title's pass (the aim and the framing wait). */
  private setupHigh = 0;
  private shiftTarget = 0;
  /** Compose for the part of the screen the interface leaves free (px covered at top/bottom). */
  setInsets(top: number, bottom: number, heightPx: number, forTitle = false): void {
    this.titleBand = forTitle;
    this.shiftTarget = Math.min(0.32, Math.max(-0.1, (bottom - top) / 2 / Math.max(1, heightPx)));
    this.free = Math.min(1, Math.max(0.3, 1 - (Math.max(0, top) + Math.max(0, bottom)) / Math.max(1, heightPx)));
    this.insetTop = Math.min(0.45, Math.max(0, top / Math.max(1, heightPx)));
    this.insetBottom = Math.min(0.6, Math.max(0, bottom / Math.max(1, heightPx)));
    this.heightPx = Math.max(1, heightPx);
  }
  /** The insets in force are the title copy's: they go with it. */
  private titleBand = false;
  private heightPx = 844;
  /** Fraction of the screen height the interface leaves free (1 with no insets). */
  private free = 1;
  private insetTop = 0;
  private insetBottom = 0;

  /**
   * Keep the whole runner, boots to head, in the band the interface leaves free. In the unshifted
   * projection (NDC y, before the view offset moves the frame by `shift`) that band runs from
   * -1 - 2s + 2b (the dock's top edge) to 1 - 2s - 2t (the top bar's lower edge). The frame first
   * tilts down until the boots clear the dock line; if the head would then leave the top of the band,
   * it stands further back and tries again. Only lowers the aim or pulls back, never the reverse.
   */
  /** Follow real time in the springs outside the run (set by the game: false while it steps QA time). */
  wallClock = true;
  private lastWall = 0;

  /**
   * The runner, whole, in the part of the frame the interface leaves free — every frame, whatever
   * the springs are doing. The composed targets (fitInBand, the setup shot, resultFrame) aim for
   * this; the lens trails them on springs (further behind the faster he runs, and for long seconds on
   * a slow device), so the real view is checked here and corrected directly:
   *  - settled shots (setup, falls, escapes) stand back along the view until boots to crown and
   *    both arms fit, then tilt and pan just enough to bring him inside;
   *  - the run and the lead tilt down until the boots clear the cash-out plate (never so far that
   *    the crown leaves the band), and pan so no arm leaves the side margin (~16 pt on a phone).
   * In unshifted NDC the band runs from -1 - 2s + 2b (the dock's top edge) to 1 - 2s - 2t.
   */
  /** Eased stand-back distance of a settled shot (m along the view; see keepInFrame). */
  private standBack = 0;
  private standBackV = 0;
  /** Round 20: the escape's lens widening (tan of the half-angle times this), in place of a long stand-back. */
  private zoom = 1;
  private zoomV = 0;
  /** FX round 9: the wider lens the pier's far end asks for beside the card (1: none). */
  private endWide = 1;
  private tmp2 = new THREE.Vector3();
  private tmp3 = new THREE.Vector3();
  /**
   * Round 17 — the result shot. Once the result card is up (revealK), the runner is framed big (head
   * to boots ≥ ~30 % of the frame height) and, on a landscape screen whose interface is a centre
   * column (card + dock), composed on a third beside that column so the card never covers him.
   * Portrait keeps him centred in the band between card and dock. `sideK` and the size target ease
   * in critically damped.
   */
  setUiColumn(left: number, right: number, topBar: number, widthPx: number, heightPx: number): void {
    this.uiCol = widthPx > 0 ? [left / widthPx, right / widthPx] : null;
    this.uiTopBar = Math.min(0.3, Math.max(0, topBar / Math.max(1, heightPx)));
  }
  private uiCol: [number, number] | null = null;
  /** Real (unscaled) frame time, set by the game before update(): the interface runs on it. */
  realDt = 0;
  /** The result card lands within about half a second (set by the game). */
  revealSoon = false;
  private uiTopBar = 0;
  private sideK = 0;
  private sideV = 0;
  private sideX = 0;
  private sideRight = false;
  /**
   * Round 18: where the figure actually is (ground height), when a clip carries him off the
   * composition's subject (the 50x+ slide turns about a point metres from his hips). The shot
   * composes on the eased subject; keeping him in frame measures the body itself.
   */
  bodyAt: THREE.Vector3 | null = null;
  /**
   * Camera round 8: a far end of what brought him down (the toppled pier's broken head; set by the
   * game, world), framed with him: the landscape result shot stands him on the side of the card's
   * column that has it outward of him, so it runs out toward the frame's edge, not in behind the card.
   */
  sideEnd: THREE.Vector3 | null = null;
  private sideTmpA = new THREE.Vector3();
  private sideTmpB = new THREE.Vector3();
  /** Round 18: world positions of the posed limbs (head, hands, feet) to keep in frame, or null. */
  bodyPts: THREE.Vector3[] | null = null;
  /** FX round 21: his body (hips) in a fall into the water, where the root stays at the lip; or null. */
  gapBody: THREE.Vector3 | null = null;
  /** Camera round 2: the chasm fall's broken causeway edge and heading, and where he went in (game). */
  gapLip: { pos: THREE.Vector3; fwd: THREE.Vector3 } | null = null;
  gapSplash: THREE.Vector3 | null = null;
  /** Crash: metres the settled lens rises over debris lying between it and him (game, eased). */
  craneUp = 0;
  /** The held chasm shot's aim (world) and its weight (0..1), for keepInFrame. */
  private gapAim = new THREE.Vector3();
  private gapAimK = 0;
  private gapPos = new THREE.Vector3();

  /**
   * Camera round 2 (coordinator): once the card is up, the chasm's end shot holds on the broken
   * causeway edge with the water below it — the lens back over the causeway and up, aimed between
   * the lip and where he went in — not top-down on empty water. Before the card, the drop and the
   * splash play as before (the lens over the lip, tilting down after him).
   */
  private chasmHold(s: number): void {
    const L = this.gapLip;
    this.gapAimK = 0;
    if (this.crashShot !== 'chasm' || this.gap <= 0 || !L) return;
    const k = ease(this.revealK) * Math.min(1, this.gap);
    const side = this.tmp.set(-L.fwd.z, 0, L.fwd.x); // right of the heading (fwd × up)
    const splash = this.gapSplash ?? this.tmp2.copy(L.pos).addScaledVector(L.fwd, 1.6).setY(L.pos.y - 3);
    // Camera round 3 (coordinator): "the way is gone". The lens stands at eye height on the intact
    // causeway, 3 m back from the break on its centre line, and looks along the way at its broken
    // end, the water in the gap (where he went under; it keeps stirring, see the game) and the far
    // side beyond, the horizon level. (From 3.6 m up, looking steeply down, the walls leaned every
    // way and the foam read as pale blobs; lower and 2.6 m back, the paving under the lens filled the
    // frame's foot; 4 m back it stood under the gate's soffit.)
    const far = this.tmp3.copy(L.pos).addScaledVector(L.fwd, 6);
    this.gapAim.copy(splash).lerp(far, 0.5);
    // Camera round 5: where it stands is chosen against what is there (see pickHold), once for each
    // way it is composed (centred, or beside the card's column on either side).
    const phi = this.holdSideAngle();
    // (Chosen from the moment he goes over the edge, a few milliseconds a frame, so it is ready by
    // the time the card comes up: all at once it stalled the frame for some hundreds of ms.)
    const known = this.gapSplash !== null;
    if (this.holdLip !== L || this.holdPhi !== phi || this.holdKnown !== known) {
      this.holdJob = this.pickHold(L, splash, phi);
      this.holdLip = L;
      this.holdPhi = phi;
      this.holdKnown = known;
    }
    if (this.holdJob && this.stepJob(this.holdJob)) this.holdJob = null;
    if (k < 0.001) return;
    this.gapPos.copy(this.holdPos);
    // (Beside the card, aimed so the broken edge and the far side share the frame: see pickHold.)
    if (this.holdDep !== null) {
      const xs = this.tmp4.copy(splash).sub(L.pos).dot(L.fwd);
      this.gapAim.copy(L.pos).addScaledVector(L.fwd, xs);
      const dist = Math.hypot(this.gapAim.x - this.gapPos.x, this.gapAim.z - this.gapPos.z);
      this.gapAim.y = this.gapPos.y - Math.tan(this.holdDep) * dist;
    }
    this.targetPos.lerp(this.gapPos, k);
    this.targetLook.lerp(this.gapAim, k);
    this.gapAimK = k;
  }

  /** Camera round 5: tests for the held shot's lens, against the scene's solids, the set pieces and debris (set by the game). */
  holdSight: (a: THREE.Vector3, b: THREE.Vector3) => number | null = (a, b) => this.occlude(a, b);
  holdBlocked: (p: THREE.Vector3) => boolean = () => false;
  /** Camera round 7: the first foliage (leaf cards, which the solids leave out) from `a` to `b` (set by the game). */
  holdLeaf: (a: THREE.Vector3, b: THREE.Vector3) => number | null = () => null;
  private holdLip: object | null = null;
  private holdJob: Generator<void> | null = null;
  private holdKnown = false;
  private holdPhi = NaN;
  private holdPos = new THREE.Vector3();

  /**
   * Where the held result shot puts its subject across the frame, as the angle (rad, + to the right)
   * from the lens's axis: 0 when centred (portrait, or no column), else on the third beside the
   * result card's column, as keepInFrame composes it.
   */
  private holdSideAngle(frac = 0.45, ahead = false): number {
    const c = this.camera;
    // (Camera round 8: `ahead`, for a hold chosen before the card is up: on landscape the card's
    // column as keepInFrame estimates it until then — the column reported ahead of the card is the
    // dock's, the full width, and a ledge hold chosen against it was chosen for a centred frame.)
    const col = ahead && c.aspect > 1.15 && !(this.uiCol && this.uiCol[1] - this.uiCol[0] < 0.62) ? CARD_COL_EST : this.uiCol;
    if (!(c.aspect > 1.15 && col && col[1] - col[0] < 0.62)) return 0;
    const [l, r] = col;
    // (Either side of the column: pickHold chooses; this is the larger of the two.)
    const x = Math.max(1 - l * (1 - frac) * 2, (r + (1 - r) * frac) * 2 - 1);
    // (Rounded: the column is reported in pixels, and a pixel's change must not re-choose the hold.)
    return Math.round(Math.atan(x * Math.tan((this.fov * Math.PI) / 360) * c.aspect) * 20) / 20;
  }
  /** The side of the card the chasm's hold sets its subject on (-1 left, 1 right; 0 as keepInFrame chooses). */
  private holdSign = 0;
  /** The held subject's place across the frame for that side (NDC x), for keepInFrame. */
  private holdX(): number | null {
    const col = this.uiCol;
    if (!this.holdSign || !col || (this.gapAimK <= 0 && this.pitK <= 0)) return null;
    // (The ledge's hold frames him, a figure: on the third beside the card, as every result shot does.)
    const fr = this.pitK > 0 ? FALLEN_FRAC : 0.45;
    return this.holdSign < 0 ? col[0] * (1 - fr) * 2 - 1 : (col[1] + (1 - col[1]) * fr) * 2 - 1;
  }

  /**
   * Camera round 5 (coordinator, the chasm's end shot on desktop): the hold's place, chosen against
   * the geometry instead of fixed at 3 m back on the centre line. That place stood inside the lintel
   * he had slid under (the frame a wall of stone); and beside the desktop's result card, where the
   * subject sits on a third and the lens therefore looks ~30° off the way, it showed paving and the
   * pier at the lip, the water in the gap hidden behind the edge from eye height. Candidates from
   * 1.2 to 4.4 m back, up to 2.4 m across the way, from eye height to 2.3 m up, and (beside the card)
   * the subject on either side of it, are scored: rejected where the lens would stand outside the
   * corridor, in or against anything solid, lose sight of the broken edge or the splash, or not fit
   * the edge and the far side in the frame; then the least cost of — the water in the gap hidden
   * behind the edge (beside the card above all), the lens looking off the way, solids crowding the
   * frame within 7 m, and the distance from the shot as composed (eye height, 3 m back, on the centre
   * line: the phone's, which works).
   */
  private *pickHold(L: { pos: THREE.Vector3; fwd: THREE.Vector3 }, splash: THREE.Vector3, phiMag: number): Generator<void> {
    const f = new THREE.Vector3(L.fwd.x, 0, L.fwd.z).normalize();
    const right = new THREE.Vector3(-f.z, 0, f.x);
    const aim = this.gapAim;
    const dw = Math.max(0.5, L.pos.y - splash.y);
    const xs = Math.max(0.5, this.tmp4.copy(splash).sub(L.pos).dot(f));
    const tanV = Math.tan((this.fov * Math.PI) / 360);
    const tanH = tanV * Math.max(1, this.camera.aspect);
    const side = phiMag !== 0;
    const lip = new THREE.Vector3().copy(L.pos).addScaledVector(f, 0.05).setY(L.pos.y + 0.08);
    const wet = new THREE.Vector3().copy(splash).setY(splash.y + 0.3);
    const farPt = new THREE.Vector3().copy(L.pos).addScaledVector(f, Math.max(6, xs + 1.5)).setY(L.pos.y + 0.6);
    const p = new THREE.Vector3();
    const q = new THREE.Vector3();
    const d = new THREE.Vector3();
    const up = new THREE.Vector3();
    const rt = new THREE.Vector3();
    let best = Infinity;
    this.holdPos.copy(L.pos).addScaledVector(f, -3).setY(L.pos.y + 1.7);
    // The costs that need no sight lines first; the candidates then tried in their order, until the
    // next one could not beat the best found even with nothing in its way (the sight lines are slow).
    const cands: { b: number; lat: number; h: number; cost: number; axis: number; dep: number; sign: number }[] = [];
    this.holdDep = null;
    this.holdSign = 0;
    for (const sign of side ? [-1, 1] : [0])
    for (const b of [3, 2.6, 2.2, 1.8, 1.5, 1.2, 3.6, 4.4])
      for (const lat of [0, 0.55, -0.55, 1.1, -1.1, 1.8, -1.8, 2.4, -2.4])
        for (const h of [1.7, 2.0, 2.3]) {
          const phi = sign * phiMag;
          p.copy(L.pos).addScaledVector(f, -b).addScaledVector(right, lat).setY(L.pos.y + h);
          // The water hidden behind the edge: from b back and h up, the first b·dw/h metres beyond it.
          const seen = THREE.MathUtils.clamp(1 - (b * dw) / h / xs, 0, 1);
          // The axis, once the subject is set at phi across the frame, off the way.
          d.copy(aim).sub(p);
          const axis = Math.atan2(d.dot(right), d.dot(f)) - phi;
          const cost = (side ? 1.2 : 0.3) * (1 - seen) + 0.6 * Math.abs(axis) + 0.15 * (Math.abs(b - 3) + Math.abs(lat) + Math.abs(h - 1.7));
          // The broken edge itself in the frame, and the far side. Centred (a phone), aimed at the gap
          // as composed: the edge's line no lower than 90 % of the way to the frame's foot. Beside the
          // card (a landscape frame, short), aimed between the edge and the far side's top, which
          // must fit 85 % of its height. (Close over the edge, looking down, the edge went under it.)
          const lipDep = Math.atan2(h, b);
          const farDep = Math.atan2(h - 0.6, b + xs + 1.5);
          const half = Math.atan(tanV);
          const dep = side ? Math.max((lipDep + farDep) / 2, lipDep - 0.65 * half) : Math.atan2(-d.y, Math.hypot(d.dot(right), d.dot(f)));
          if (side ? farDep < dep - 0.85 * half : lipDep - dep > 0.9 * half) continue;
          cands.push({ b, lat, h, cost, axis, dep, sign });
        }
    cands.sort((x, y) => x.cost - y.cost);
    const ax = new THREE.Vector3();
    for (const cd of cands) {
      yield;
      if (cd.cost >= best) break;
      const { b, lat, h, axis, dep, sign } = cd;
      p.copy(L.pos).addScaledVector(f, -b).addScaledVector(right, lat).setY(L.pos.y + h);
      // (Outside the corridor the result shot keeps to: the constraint would only move it.)
      q.copy(p);
      this.constrain(q);
      if (q.distanceToSquared(p) > 0.01) continue;
      if (this.holdBlocked(p)) continue;
      if (this.holdSight(p, lip) !== null || this.holdSight(p, wet) !== null) continue;
      let cost = cd.cost + (this.holdSight(p, farPt) !== null ? 0.5 : 0);
      // Solids crowding the frame (a 4 x 2 grid of sight lines, 7 m out).
      const pitch = -dep;
      ax.copy(f).applyAxisAngle(WORLD_UP, -axis).multiplyScalar(Math.cos(pitch)).setY(Math.sin(pitch));
      rt.crossVectors(ax, WORLD_UP).normalize();
      up.crossVectors(rt, ax).normalize();
      let hits = 0;
      for (const gx of [-0.75, -0.25, 0.25, 0.75])
        for (const gy of [-0.5, 0.5]) {
          if (cost + 4 * (hits / 8) >= best) break;
          d.copy(ax).addScaledVector(rt, gx * tanH).addScaledVector(up, gy * tanV).normalize();
          // (Out to 7 m, the nearer the more: a gorge wall 5 m off filled half a desktop frame.)
          const hit = this.holdSight(p, q.copy(p).addScaledVector(d, 7));
          if (hit !== null) hits += Math.min(1, 1.4 - hit / 7);
        }
      cost += 4 * (hits / 8);
      if (cost < best - 1e-6) {
        best = cost;
        this.holdPos.copy(p);
        this.holdDep = side ? dep : null;
        this.holdSign = sign;
      }
    }
  }
  /** The chosen hold's aim beside the card, as a depression (rad) along the gap's centre line; else null. */
  private holdDep: number | null = null;
  private tmp4 = new THREE.Vector3();

  /**
   * Camera round 6: the ledge's cave-in (set by the game once the floor has given): the broken edge of
   * the floor still standing behind him (on the way's centre line, at floor height), the way's
   * heading, the trough's floor height and half its width; or null.
   */
  pitLip: { pos: THREE.Vector3; fwd: THREE.Vector3; bedY: number; half: number; shaft?: THREE.Vector3 } | null = null;
  /** 0..1: how far the ledge's shot stands at its hold over the broken edge (read by the game). */
  pitK = 0;
  /** QA: how the ledge's last hold search went. */
  pitDebug: { cands: number; tried: number; corridor: number; blocked: number; hidden: number; found: string; frames: number } | null = null;
  /**
   * Camera round 8 (critic, world 7's ledge on desktop: the hold differed between runs of the same
   * fall — ~1 m back at 1.7 m, or out over the hole at 2.2 m). Its search ran from the moment he
   * landed, a slice of wall time a frame, while the slabs and fragments were still falling round him
   * and while the result card came in (which narrows the corridor the lens may stand in): each
   * candidate was judged against the world as it happened to be on the frame its turn came. Now the
   * game says when the trough has settled (the big pieces at rest, or a fixed time after he lands:
   * pitSettled); the search starts then, against the pieces as they lie at that moment (holdFreeze),
   * the corridor as it will be with the card up (holdConstrain) and the card's column as it will
   * stand, and its choice is taken only once it has finished: the same place whatever the frame rate.
   */
  pitSettled = false;
  /** Set by the game: true freezes what holdSight/holdBlocked test against (as it is now), false releases it. */
  holdFreeze: (on: boolean) => void = () => {};
  /** Set by the game: the corridor the result shot keeps to once the card is up (see constrain). */
  holdConstrain: (p: THREE.Vector3) => void = (p) => this.constrain(p);
  /** True once the ledge's hold is chosen; pitView is then the level direction from it to him. */
  pitChosen = false;
  readonly pitView = new THREE.Vector3();
  private pitFor: object | null = null;
  private pitJob: Generator<void> | null = null;
  private pitSearched = false;
  private pitPos = new THREE.Vector3();
  private pitAim = new THREE.Vector3();

  /**
   * Camera round 6 (critic, ledge0 in world 3): the floor gives and he drops 2.75 m into the trough
   * under the causeway. The lens used to follow him down: it went on from the chase over the floor
   * that was caving in (the slabs tipping away under it filled a phone frame as big soft blocks), and
   * once he was down it came into the 3.2 m trough beside him, where the result shot's stand-back
   * pressed it into a side wall (a stretched wall of stone on a desktop, no runner) and a phone saw
   * him from the murk at the bottom. Now the collapse is seen from outside it: as the floor goes the
   * lens backs out and rises to the floor still standing behind the broken edge and looks down after
   * him; once he is down, where it holds is chosen against what is really there (as the chasm's
   * hold is, a few milliseconds a frame): eye height to 3 m over the standing floor, at or a little
   * behind the edge, the edge never between the lens and him, nothing solid against the lens or
   * crowding the near frame, beside the desktop's card on whichever side keeps the view down the
   * trough rather than into its wall.
   */
  private pitHold(s: number, subj: THREE.Vector3, T: number): void {
    const L = this.pitLip;
    if (this.crashShot !== 'ledge' || !L) {
      this.pitK = 0;
      if (!L) this.pitFor = null;
      if (this.pitJob) {
        this.pitJob = null;
        this.holdFreeze(false);
      }
      return;
    }
    const f = this.tmp4.copy(L.fwd).setY(0).normalize();
    if (this.pitFor !== L) {
      // (As composed until the search has run: a metre behind the edge, out on the open side, 2.2 m up.)
      this.pitFor = L;
      if (this.pitJob) this.holdFreeze(false);
      this.pitJob = null;
      this.pitSearched = false;
      this.pitChosen = false;
      this.holdSign = 0;
      this.pitPos.copy(L.pos).addScaledVector(f, -1.0).add(this.tmp3.set(-f.z, 0, f.x).multiplyScalar(0.5 * (s || 1))).setY(L.pos.y + 2.2);
    }
    // His body: the limbs' centre as posed (he drops out from under the root), else the subject.
    const body = this.tmp2.set(0, 0, 0);
    if (this.bodyPts?.length) {
      for (const b of this.bodyPts) body.add(b);
      body.divideScalar(this.bodyPts.length);
    } else body.copy(subj).setY(subj.y + 0.9);
    // Once he is down and the trough has settled round him (see pitSettled), the search, started
    // once, a few ms a frame, against the world as it lies then.
    if (this.closeIn > 0 && this.pitSettled && !this.pitSearched) {
      this.pitSearched = true;
      this.pitAim.copy(subj).setY(L.bedY + 0.3);
      // (His body as it lies: head, feet and hands as posed — the game's limbs, head first — and his hips.)
      const pts = (this.bodyPts ?? []).filter((_, i) => i < 3 || i >= 5).map((b) => b.clone());
      pts.push(this.pitAim.clone());
      this.holdFreeze(true);
      this.pitJob = this.pickPit(L, this.pitAim.clone(), pts, this.holdSideAngle(FALLEN_FRAC, true), s || 1);
    }
    if (this.pitJob) {
      if (this.pitDebug) this.pitDebug.frames++;
      if (this.stepJob(this.pitJob, 4)) {
        this.pitJob = null;
        this.holdFreeze(false);
        this.pitChosen = true;
        this.pitView.copy(this.pitAim).sub(this.pitPos).setY(0);
        if (this.pitView.lengthSq() < 1e-6) this.pitView.copy(f);
        this.pitView.normalize();
      }
    }
    const k = ease(T / 0.85);
    this.pitK = k;
    if (k < 0.001) return;
    this.targetPos.lerp(this.pitPos, k);
    this.targetLook.lerp(body, k);
  }

  /**
   * Camera round 6: the ledge's hold, chosen against the geometry (see pitHold). Candidates from 2.6 m
   * back of the broken edge to 1.6 m out over the hole (there only 2.2 m or more over the floor: the
   * cave-in can take the floor back over the trough's end wall, whose ruined top then hides the
   * trough from behind the edge), across the way, 1.7 to 3 m up; rejected where the lens would stand
   * outside the corridor, in or against anything solid, or would see less than half of him (the
   * trough's walls, the debris; where no place sees that much, the one that sees the most); then
   * the least cost of — his distance off ~5 m
   * (whole and readable on a phone, the trough round him), a steep look straight down into the hole,
   * the view looking off the way (beside the desktop's card, on either side of it: into the trough's
   * wall), solids crowding the near frame, and the distance from the place as composed.
   */
  private *pickPit(L: { pos: THREE.Vector3; fwd: THREE.Vector3; bedY: number; half: number; shaft?: THREE.Vector3 }, aim: THREE.Vector3, body: THREE.Vector3[], phiMag: number, s: number): Generator<void> {
    const f = new THREE.Vector3(L.fwd.x, 0, L.fwd.z).normalize();
    const right = new THREE.Vector3(-f.z, 0, f.x);
    const floorY = L.pos.y;
    const tanV = Math.tan((this.fov * Math.PI) / 360);
    const tanH = tanV * Math.max(1, this.camera.aspect);
    const side = phiMag !== 0;
    const p = new THREE.Vector3();
    const q = new THREE.Vector3();
    const d = new THREE.Vector3();
    const ax = new THREE.Vector3();
    const up = new THREE.Vector3();
    const rt = new THREE.Vector3();
    const cands: { b: number; lat: number; h: number; cost: number; axis: number; dep: number; sign: number; wash: number }[] = [];
    for (const sign of side ? [-1, 1] : [0])
      for (const b of [1.0, 0.6, 1.5, 0.25, -0.4, 2.0, -1.0, 2.6, -1.6, -2.3, -3.0])
        for (const lat of [0.5, -0.5, 0, 1.0, -1.0, 1.5, -1.5])
          for (const h of [2.2, 1.7, 2.6, 3.0]) {
            // (Out over the hole only high over it: above the cave-in, never down in it.)
            if (b < 0 && h < 2.2) continue;
            p.copy(L.pos).addScaledVector(f, -b).addScaledVector(right, lat).setY(floorY + h);
            d.copy(aim).sub(p);
            const ahead = d.dot(f);
            // (He lies beyond the edge, and the line to him clears it by 0.3 m.)
            if (ahead < b + 0.4) continue;
            if (p.y - ((p.y - aim.y) * b) / ahead < floorY + 0.3) continue;
            const horiz = Math.hypot(d.x, d.z);
            const dist = d.length();
            const dep = Math.atan2(-d.y, horiz);
            const axis = Math.atan2(d.dot(right), ahead) - sign * phiMag;
            // (A depression past ~50°, looking straight down a pit, reads as a plan, not a place.)
            // Camera round 7 (critic, world 7's ledge on desktop: he lay washed out by the shaft of sun
            // down through the hole): looking down along the shaft, its glow lies over him; across it,
            // it stands up off him into the dark. (0 at 60° and more off its axis.)
            const wash = L.shaft ? Math.max(0, (-(d.x * L.shaft.x + d.y * L.shaft.y + d.z * L.shaft.z) / dist - 0.5) * 2) : 0;
            // (Camera round 7: beside the desktop's card a steep look down the hole read as a plan of the
            // paving, him small on it: past ~43° it costs more there.)
            const steep = side ? 2.2 * Math.max(0, dep - 0.75) : 1.2 * Math.max(0, dep - 0.85);
            const cost = (side ? SHAFT_COST : 0.5 * SHAFT_COST) * wash + 0.45 * Math.abs(dist - 5) + steep + 0.3 * Math.max(0, 0.5 - dep) + (side ? 0.5 : 0.25) * Math.abs(axis) + 0.12 * (Math.abs(b - 1) + Math.abs(lat - 0.5 * s) + Math.abs(h - 2.2)) + (b < 0 ? 0.25 : 0);
            cands.push({ b, lat, h, cost, axis, dep, sign, wash });
          }
    cands.sort((x, y) => x.cost - y.cost);
    let best = Infinity;
    const dbg = (this.pitDebug = { cands: cands.length, tried: 0, corridor: 0, blocked: 0, hidden: 0, found: '', frames: 0 });
    const seen = new Map<string, number>();
    // (Camera round 8: kept here until the search ends — taken as each better place was found, the
    // lens set off toward places it then left a few frames on.)
    const bestPos = new THREE.Vector3().copy(this.pitPos);
    let bestSign = 0;
    let bestFound = '';
    let fallHidden = Infinity;
    let fallSign = 0;
    const fallPos = new THREE.Vector3();
    for (const cd of cands) {
      yield;
      if (cd.cost >= best) break;
      dbg.tried++;
      const { b, lat, h, axis, dep, sign } = cd;
      p.copy(L.pos).addScaledVector(f, -b).addScaledVector(right, lat).setY(floorY + h);
      q.copy(p);
      this.holdConstrain(q);
      if (q.distanceToSquared(p) > 0.01) {
        dbg.corridor++;
        continue;
      }
      // How much of him it sees (head, hands, feet, hips; to just short of each: a fragment he lies
      // against is no reason to stand elsewhere): most of him, or it is no place for this shot. Tested
      // first (the cheapest way to turn a place down when the trough is cluttered), once a place: both
      // sides of the card's column share it.
      const key = `${b},${lat},${h}`;
      let hidden = seen.get(key);
      if (hidden === undefined) {
        hidden = 0;
        for (const pt of body) {
          if (hidden > body.length * 0.5) break;
          if (this.holdSight(p, q.copy(pt).lerp(p, 0.25 / Math.max(0.5, p.distanceTo(pt)))) !== null) hidden++;
        }
        if (hidden <= body.length * 0.5 && this.holdBlocked(p)) {
          dbg.blocked++;
          hidden = Infinity;
        }
        seen.set(key, hidden);
      }
      if (hidden > body.length * 0.5) {
        dbg.hidden++;
        // (Where nothing sees most of him — the world's own masonry can stand in the trough — the
        // place that sees the most of him, of those the lens may stand in.)
        if (hidden < fallHidden && Number.isFinite(hidden) && !this.holdBlocked(p)) {
          fallHidden = hidden;
          fallPos.copy(p);
          fallSign = sign;
        }
        continue;
      }
      let cost = cd.cost + 2.5 * (hidden / body.length);
      // Solids crowding the near frame (a 4 x 2 grid of sight lines, 2.5 m out; the floor under the
      // lens is no crowding).
      ax.copy(f).applyAxisAngle(WORLD_UP, -axis).multiplyScalar(Math.cos(dep)).setY(-Math.sin(dep));
      rt.crossVectors(ax, WORLD_UP).normalize();
      up.crossVectors(rt, ax).normalize();
      let hits = 0;
      for (const gx of [-0.75, -0.25, 0.25, 0.75])
        for (const gy of [-0.5, 0.5]) {
          if (cost + 3 * (hits / 8) >= best) break;
          d.copy(ax).addScaledVector(rt, gx * tanH).addScaledVector(up, gy * tanV).normalize();
          const hit = this.holdSight(p, q.copy(p).addScaledVector(d, 2.5));
          if (hit !== null && p.y + d.y * hit > floorY + 0.15) hits += Math.min(1, 1.3 - hit / 2.5);
        }
      cost += 3 * (hits / 8);
      // Camera round 7 (critic, world 7's ledge on desktop: a dark plant lay across the frame's top
      // left): foliage crossing the frame — the leaf cards the solids leave out — on a 4 x 3 grid of
      // sight lines over the whole frame, out to 8 m, the nearer the more (a frond a metre off is a
      // black blot; at 7 m, the place's dressing).
      // (Camera round 8: on a 6 x 4 grid — 12 lines passed between the clumps on the trough's edge.)
      let leaf = 0;
      for (const gx of [-0.88, -0.53, -0.18, 0.18, 0.53, 0.88])
        for (const gy of [-0.75, -0.25, 0.25, 0.75]) {
          if (cost + LEAF_COST * (leaf / 24) >= best) break;
          d.copy(ax).addScaledVector(rt, gx * tanH).addScaledVector(up, gy * tanV).normalize();
          const hit = this.holdLeaf(p, q.copy(p).addScaledVector(d, 8));
          if (hit !== null) leaf += Math.min(1, 1.25 - hit / 8);
        }
      cost += LEAF_COST * (leaf / 24);
      if (cost < best - 1e-6) {
        best = cost;
        bestPos.copy(p);
        bestSign = sign;
        bestFound = `b${b} lat${lat} h${h} s${sign} hid${hidden} cost${cost.toFixed(2)} crowd${hits.toFixed(1)} leaf${leaf.toFixed(1)} dep${dep.toFixed(2)} wash${cd.wash.toFixed(2)}`;
      }
    }
    if (best === Infinity && fallHidden < Infinity) {
      bestPos.copy(fallPos);
      bestSign = fallSign;
      bestFound = `fallback hid${fallHidden}`;
    }
    if (best < Infinity || fallHidden < Infinity) {
      this.pitPos.copy(bestPos);
      this.holdSign = bestSign;
    }
    dbg.found = bestFound;
  }

  private keepInFrame(runnerPos: THREE.Vector3, dt = 1 / 60, rdt = dt): void {
    // (Looking down into the gap after him; once the lens has closed in on him lying on the ledge's
    // stone, he is framed again.)
    const inGap = this.mode === 'crash' && this.gap > 0.3 && this.closeK < 0.5;
    if (inGap && (this.crashShot !== 'chasm' || !this.gapBody)) return;
    const c = this.camera;
    const s = this.shift;
    // (Round 20: from just before the card lands, too — set by the game half a second ahead — so he
    // is already moving out from behind where it will stand.)
    const result = (this.mode === 'cashout' || this.mode === 'crash') ? Math.max(this.revealK, this.revealSoon ? 0.02 : 0) : 0;
    // Landscape with a centre interface column: compose beside it, on the wider free side.
    let sideWant = 0;
    // (Ahead of the card the column reported is the dock's, the full width: the card's own, centred
    // and about 45% wide on landscape, is taken until it is up.)
    const col: [number, number] | null = this.revealK < 0.01 && this.revealSoon ? CARD_COL_EST : this.uiCol;
    if (result > 0.01 && c.aspect > 1.15 && col) {
      const [l, r] = col;
      if (r - l < 0.62) {
        sideWant = 1;
        const leftRoom = l;
        const rightRoom = 1 - r;
        // The wider free side, part of the way out from the column (HERO_FRAC; a fallen figure in its
        // middle, FALLEN_FRAC).
        // (Camera round 6, critic: in the escape, with the column centred, the side that keeps the
        // lens looking along the way — the causeway running on behind him — not across it into the
        // jungle beside it: set on the side he stands toward from the lens's place, off the way's
        // line, he is the near end of that line.)
        let right = rightRoom > leftRoom;
        if (this.sideK >= 0.02) right = this.sideRight;
        else if (this.mode === 'crash' && this.sideEnd) {
          c.updateMatrixWorld();
          const inv = this.tmpInv.copy(c.matrixWorld).invert();
          const e = this.sideTmpA.copy(this.sideEnd).applyMatrix4(inv);
          const b = this.sideTmpB.copy(runnerPos).applyMatrix4(inv);
          if (e.z < -0.3 && b.z < -0.3) right = e.x / -e.z > b.x / -b.z;
        } else if (this.mode === 'cashout' && Math.abs(rightRoom - leftRoom) < 0.08) {
          const dx = runnerPos.x - c.position.x;
          const dz = runnerPos.z - c.position.z;
          const bearing = Math.atan2(dx * this.right.x + dz * this.right.z, dx * this.fwd.x + dz * this.fwd.z);
          // (Measured against the way either way along it: the lens may look back down it.)
          right = Math.abs(bearing) < Math.PI / 2 ? bearing > 0 : bearing < 0;
        }
        this.sideRight = right;
        const fr = this.mode === 'crash' ? FALLEN_FRAC : HERO_FRAC;
        const target = right ? r + (1 - r) * fr : l * (1 - fr);
        // (The side is kept once chosen; the place follows the column as the card's own replaces the
        // estimate taken ahead of it — latched there, he stood on the frame's outer edge.)
        if (this.sideK < 0.02) this.sideX = target * 2 - 1;
        else this.sideX = damp(this.sideX, target * 2 - 1, 3, rdt);
        // (Camera round 5: the chasm's hold sets its subject on the side it chose for the place it
        // stands — see pickHold.)
        const hx = this.holdX();
        if (hx !== null) this.sideX = hx;
      }
    }
    const ws = 5.5;
    this.sideV += (ws * ws * (sideWant - this.sideK) - 2 * ws * this.sideV) * rdt;
    this.sideK = THREE.MathUtils.clamp(this.sideK + this.sideV * rdt, 0, 1);
    // (The band beside the column only once the card is actually landing: ahead of it the dock still
    // stands under him, and the pan alone starts early.)
    const side = Math.min(this.sideK, this.revealK * 1.5);
    // Beside the column, the free band is the full height under the top bar (the shift eases to 0).
    // (The title stands his boots clear of its footer line, a little higher than the dock margin.)
    // (Camera round 2, QA hunt: and clear of the letterbox — at the 30× escape his head went under the top bar.)
    const lo = Math.max(THREE.MathUtils.lerp(-1 - 2 * s + 2 * this.insetBottom + (this.mode === 'title' ? (this.insetBottom > 0 ? 0.06 : 0.24) : 0.11), -1 - 2 * s + 0.08, side) + (this.mode === 'cashout' ? 0.08 : 0), -1 - 2 * s + 2 * this.bars + 0.04); // (the slide's legs swing out: footroom too)
    // (Round 20: the celebration's leaps and raised arms move faster than the jerk-limited lens
    // turns: the cash-out keeps more headroom so the lag never takes his head or hands off the frame.)
    const head = this.mode === 'cashout' ? 0.14 : 0;
    let hi = Math.min(THREE.MathUtils.lerp(1 - 2 * s - 2 * this.insetTop - 0.05, 1 - 2 * s - 2 * this.uiTopBar - 0.06, side) - head, 1 - 2 * s - 2 * this.bars - 0.04 - head);
    // (Camera round 7: with the stake line faded under a beam, the band's top is the multiplier's foot.)
    if (this.mode === 'run') hi += ((2 * STAKE_LINE_PX) / this.heightPx) * this.stakeFade;
    if (hi - lo < 0.2) return;
    // (FX round 9: a fall's wider lens, see below, is part of what it frames with; 1 but for the pier.)
    const wide = this.mode === 'crash' ? this.zoom : 1;
    const tanV = Math.tan((this.fov * this.fovK * Math.PI) / 360) * wide;
    const tanH = tanV * c.aspect;
    if (inGap) {
      // FX round 21 (coordinator): the slabs gave and he went down into the water. While the lens
      // looks down after him he is not framed; once the result card is up the place he went in is
      // set clear of the interface — on landscape on the third beside the card's column, otherwise
      // in the band between card and dock — never left under the dock. Only his body is measured
      // (gapBody, the game's: the root stays at the lip). The lens looks steeply down here, so the
      // moves are about its own axes (about the world's vertical a pan would only roll the image).
      const k = Math.min(1, this.revealK * 1.5);
      if (k < 0.001) return;
      c.updateMatrixWorld();
      const p = this.tmp4.copy(this.gapBody!).lerp(this.gapAim, this.gapAimK).applyMatrix4(this.tmpInv.copy(c.matrixWorld).invert());
      if (p.z > -0.3) return;
      const beside = Math.min(this.sideK, k);
      const yWant = lerp(lerp(-1 - 2 * s + 2 * this.insetBottom + 0.11, 1 - 2 * s - 2 * this.insetTop - 0.05, 0.5), -2 * s, beside);
      c.rotateX((Math.atan(p.y / -p.z) - Math.atan(yWant * tanV)) * k);
      if (beside > 0.001) {
        const yaw = (Math.atan(this.sideX * tanH) - Math.atan(p.x / -p.z)) * beside;
        // (The grounded hold over the broken edge pans about the world's vertical: about its own
        // axis a tilted lens rolled the horizon.)
        if (this.gapAimK > 0.5) c.rotateOnWorldAxis(WORLD_UP, yaw);
        else c.rotateY(yaw);
      }
      return;
    }
    // (FX round 21: the escape's run-on — still the run shot, closing in on his shoulder — keeps the
    // escape's wider margin as it comes in: his swinging hand and boot reach past the arm points.)
    const esc = this.mode === 'cashout' ? 1 : this.mode === 'run' ? Math.min(1, this.escapeIn * 4) : 0;
    // (And on a phone a fall keeps a little more too: the reworked clips throw a hand out faster than
    // the jerk-limited pan follows — the pillar's recoil reached the edge for three frames.)
    const fall = this.mode === 'crash' && this.camera.aspect < 1 ? 0.12 : 0;
    const mx = 1 - 0.09 - fall - esc * (this.camera.aspect < 1 ? (this.mode === 'run' ? 0.14 : 0.1) : 0.06); // side margin in NDC (16 pt of a 390 pt phone)
    const settled = this.mode === 'setup' || this.mode === 'crash' || this.mode === 'cashout';
    const pts = this.framePts;
    const measure = () => {
      c.updateMatrixWorld();
      const inv = this.tmpInv.copy(c.matrixWorld).invert();
      pts[0]!.copy(runnerPos);
      // (FX round 21: through the ledge's fall the clip takes him 2.75 m under the root, and a crown
      // measured over the root stood where he no longer was, holding the lens up while his boots left
      // the bottom of the frame: there the crown is his posed head's.)
      let crown = runnerPos.y + 1.85;
      // (Camera round 7: and once any fall has him down — the close-in, or the card up — the figure
      // as it lies or sits: measured as a man standing 1.85 m over his hips, the result shot centred
      // that phantom and laid the fallen trip and pillar at the band's foot, against the dock.)
      if (this.mode === 'crash' && this.bodyPts?.length && (this.crashShot === 'ledge' || this.closeK > 0.5 || this.revealK > 0.3)) crown = Math.max(...this.bodyPts.map((b) => b.y)) + 0.25;
      // (Camera round 5, QA phone slide: in the run, his posed head's. Stood 1.85 m over his root
      // while he slid under a beam, the crown held the look up as if he were standing, and the beam's
      // dark underside came down into the top of the frame.)
      // (Camera round 7: and, as he is about to stand up out of a slide, his standing crown: see standSoon.)
      else if (this.mode === 'run' && this.headAt) crown = lerp(Math.max(runnerPos.y + 0.6, this.headAt.y + 0.22), Math.max(runnerPos.y + 1.85, this.headAt.y + 0.22), this.standSoon);
      pts[1]!.copy(runnerPos).setY(crown);
      const down = this.mode === 'crash' && this.bodyPts?.length && (this.closeK > 0.5 || this.revealK > 0.3);
      const sh = down ? Math.min(runnerPos.y + 1.2, Math.max(runnerPos.y + 0.2, crown - 0.4)) : runnerPos.y + 1.2;
      pts[2]!.copy(runnerPos).setY(sh).addScaledVector(this.right, -0.45);
      pts[3]!.copy(runnerPos).setY(sh).addScaledVector(this.right, 0.45);
      // (Camera round 11: down a flight his boots are framed where they will be once the jerk-limited look has caught
      // up: it trailed his height, and at the foot of a stair they had left a phone's frame.)
      if (this.mode === 'run' || this.mode === 'cashout') pts[0]!.y += Math.max(-0.7, this.sinkV * SINK_LEAD);
      const m = this.frameM;
      m.feet = m.head = m.left = m.right = 0;
      m.depth = 0;
      for (let i = 0; i < 4; i++) {
        const p = pts[i]!.applyMatrix4(inv);
        if (p.z > -0.3) return false;
        const x = p.x / -p.z;
        const y = p.y / -p.z;
        if (i === 0) m.feet = y;
        if (i === 1) m.head = y;
        if (i === 0 || i === 1) m.depth += -p.z / 2;
        // Round 18: the extent over every point. (It took the shoulder points by name, so with the
        // lens looking back at him, his right on the frame's left, both collapsed onto the feet:
        // no width, no side margin, no stand-back for it.)
        m.left = i === 0 ? x : Math.min(m.left, x);
        m.right = i === 0 ? x : Math.max(m.right, x);
      }
      m.figL = m.left;
      m.figR = m.right;
      // Round 18: the limbs as posed (a slide throws the legs a metre out from the hips): widen
      // the extent to take them in (never narrower than the standing figure above).
      if (this.bodyPts) {
        this.bodyPts.forEach((b, i) => {
          // Camera round 2: each limb where it is and where it will be when the jerk-limited output
          // has caught up (LIMB_LEAD ahead at its present speed). Framed only where it is, a flung
          // hand outran the output: the pillar's recoil threw his right hand from 0.7 to the frame's
          // edge on a phone while the lens was still turning toward it.
          for (let k = 0; k < 2; k++) {
            const w = this.tmp4.copy(b);
            if (k === 1) {
              const v = this.limbVel[i];
              if (!v) continue;
              w.addScaledVector(v, LIMB_LEAD);
            }
            const p = w.applyMatrix4(inv);
            if (p.z > -0.3) continue;
            const x = p.x / -p.z;
            const y = p.y / -p.z;
            m.left = Math.min(m.left, x);
            m.right = Math.max(m.right, x);
            // (The last three are the pier's when it has a far end: see sideEnd.)
            if (!this.sideEnd || i < this.bodyPts!.length - 3) {
              m.figL = Math.min(m.figL, x);
              m.figR = Math.max(m.figR, x);
            }
            m.feet = Math.min(m.feet, y);
            m.head = Math.max(m.head, y);
          }
        });
      }
      return true;
    };
    if (rdt > 1e-4) {
      const vy = this.sinkY === null ? 0 : (runnerPos.y - this.sinkY) / rdt;
      this.sinkV += ((Math.abs(vy) < 12 ? Math.min(0, vy) : 0) - this.sinkV) * (1 - Math.exp(-rdt * 6));
      this.sinkY = runnerPos.y;
    }
    // The limbs' velocities about his body (world, per second of real time), for the lead in
    // measure(). (About the body only: the whole figure carried by a throw is the follow's to lead —
    // leading every limb by the throw's speed panned on past where he landed, off the frame.)
    // (At most a metre ahead.)
    if (this.bodyPts) {
      const pts = this.bodyPts;
      const bv = this.bodyVel;
      const ok = this.bodyPrevOk && rdt > 1e-4;
      if (ok) bv.copy(runnerPos).sub(this.bodyPrev).divideScalar(rdt);
      else bv.set(0, 0, 0);
      this.bodyPrev.copy(runnerPos);
      this.bodyPrevOk = true;
      while (this.limbPrev.length < pts.length) this.limbPrev.push(null);
      while (this.limbVel.length < pts.length) this.limbVel.push(null);
      pts.forEach((b, i) => {
        const prev = this.limbPrev[i];
        if (prev && ok) {
          const v = (this.limbVel[i] ??= new THREE.Vector3()).copy(b).sub(prev).divideScalar(rdt).sub(bv);
          if (v.length() * LIMB_LEAD > 1.0) v.setLength(1.0 / LIMB_LEAD);
        } else this.limbVel[i] = null;
        (this.limbPrev[i] ??= new THREE.Vector3()).copy(b);
      });
    } else {
      this.limbPrev.length = 0;
      this.limbVel.length = 0;
      this.bodyPrevOk = false;
    }
    if (!measure()) return;
    const m = this.frameM;
    {
      // Too big for the band (or the width): stand back along the view. Eased (round 16): when the
      // result card and dock arrive (or the shot settles) the band shrinks at once, and an instant
      // stand-back cut the lens several metres back in one frame.
      let want = 0;
      let zoomWant = 1;
      if (settled) {
        const needV = (m.head - m.feet) / ((hi - lo) * tanV * 0.92);
        // (Camera round 7: beside the column, the width there is from the frame's margin to the
        // column's, which the pan keeps clear: the trip's drum reached in behind the dock.)
        const uc = this.column();
        const cm = this.colMargin();
        const besideW = uc && uc[1] - uc[0] < 0.62 ? Math.max(0.3, this.sideX > 0 ? mx - (uc[1] * 2 - 1 + cm) : uc[0] * 2 - 1 - cm + mx) : 0.6;
        let needH = (m.right - m.left) / ((side > 0.5 ? besideW : 2 * mx) * tanH * 0.92);
        // FX round 9 (critic, desktop pillar in world 7: the pier's broken end ran off the frame's right edge). So
        // far out from the frame's middle the same angle covers half as much frame again: what must fit
        // beside the card with a far end to it (see sideEnd) is measured in angle, not across the axis.
        if (this.mode === 'crash' && this.sideEnd && this.sideK > 0.5) needH = Math.max(needH, this.besideNeed(tanH));
        const k = Math.max(needV, needH) * wide;
        if (k > 1) want = Math.min(3.5, m.depth * (k - 1));
        // Round 20 (coordinator, cash-out review): the escape stands back a metre at most; the rest
        // is taken by a wider lens. Under the multiplier and the dock the band is short, and the
        // stand-back took the lens 3.5 m out from the close three-quarter view — into a boulder.
        zoomWant = 1;
        if (this.mode === 'cashout' && want > 1.0) {
          zoomWant = Math.min(1.6, (m.depth + want) / (m.depth + 1.0));
          want = 1.0;
        }

        // Never back into the scenery behind the lens (a wall, a statue): stop short of the first
        // solid on the way out from his chest.
        if (want > 0.05) {
          c.getWorldDirection(this.tmp);
          const from = this.tmp2.set(runnerPos.x, runnerPos.y + 1.3, runnerPos.z);
          const to = this.tmp3.copy(c.position).addScaledVector(this.tmp, -want);
          const len = from.distanceTo(to);
          const hit = this.occlude(from, to);
          if (hit !== null && hit < len) want = Math.max(0, want - (len - hit) - 0.5);
        }
      }
      if (this.mode === 'crash') zoomWant = this.endWide;
      // Critically damped (it starts from rest, so the dolly-out has no lurch at its first frame).
      const w = 4;
      this.zoomV += (w * w * (zoomWant - this.zoom) - 2 * w * this.zoomV) * dt;
      this.zoom = Math.max(1, this.zoom + this.zoomV * dt);
      this.standBackV += (w * w * (want - this.standBack) - 2 * w * this.standBackV) * dt;
      this.standBack = Math.max(0, this.standBack + this.standBackV * dt);
      if (Math.abs(this.standBack) > 0.01) {
        c.getWorldDirection(this.tmp);
        c.position.addScaledVector(this.tmp, -this.standBack);
        if (!measure()) return;
      }
      // (FX round 9: what the stand-back cannot give — a wall behind the lens — is taken by a wider lens, a
      // seventh at most: for the next frame's spring, above.)
      this.endWide = this.mode === 'crash' && this.sideEnd && this.sideK > 0.5 ? THREE.MathUtils.clamp(this.besideNeed(tanH) * wide, 1, 1.14) : 1;
      // Camera round 5 (QA, stairs): in the run, when boots to crown no longer fit the band (a climb,
      // the lens under him), the boots won and his head rose behind the multiplier. The chase stands
      // back instead (the composition, next frames, eased): to the depth he fits from, kept while he
      // needs it. (He is ~4 % taller here than fitInBand composes for: only past that.)
      if (this.mode === 'run') {
        const fitD = (m.depth * (m.head - m.feet)) / ((hi - lo) * tanV * RUN_FIT);
        this.runBackWant = THREE.MathUtils.clamp(this.runBack + fitD - m.depth, 0, 1.6);
      } else this.runBackWant = 0;
      this.runBackV += (16 * (this.runBackWant - this.runBack) - 8 * this.runBackV) * dt;
      this.runBack = Math.max(0, this.runBack + this.runBackV * dt);
    }
    // Vertical: boots above the dock line first; then the crown under the top of the band.
    const loT = lo * tanV;
    const hiT = hi * tanV;
    let tilt = 0;
    if (m.feet < loT) tilt = -(Math.atan(loT) - Math.atan(m.feet));
    // (Camera round 3, QA hunt: in the run too — at a flight's foot or head on a phone his head rose
    // behind the multiplier. The boots still come first: the tilt up stops at the dock line.)
    else if ((settled || this.mode === 'run') && m.head > hiT) tilt = Math.atan(m.head) - Math.atan(hiT);
    // (FX round 21: in a fall, while he is still too tall for the band — the stand-back eases in over
    // half a second — the boots come first and the crown may rise to the frame's own edge: the chase
    // now hands over from where it is composed, a metre nearer than when it trailed, and a fall that
    // carries him down (the rock's crouch, the ledge's drop) took his boots out of the bottom.)
    const headCap = this.mode === 'crash' ? Math.max(hiT, 0.92 * tanV) : hiT;
    if (tilt < 0) tilt = -Math.min(-tilt, Math.max(0, Math.atan(headCap) - Math.atan(m.head)));
    else if (tilt > 0) tilt = Math.min(tilt, Math.max(0, Math.atan(m.feet) - Math.atan(loT)));
    // (Camera round 2: in a fall the crown never reaches the frame's top edge either. When the boots
    // already sit on the dock line and the stand-back is still easing in — the pillar fall after the
    // longer slide run-up put his head at 0.98 of the frame — the boots give way below the dock line
    // instead, never past the frame's own bottom.)
    if (this.mode === 'crash' && tilt >= 0 && m.head > 0.9 * tanV) {
      const need = Math.atan(m.head) - Math.atan(0.9 * tanV);
      const room = Math.max(0, Math.atan(m.feet) - Math.atan(-0.94 * tanV));
      tilt = Math.max(tilt, Math.min(need, room));
    }
    // Camera round 7 (critic, desktop trip in world 7): once the result card is up, the fallen (or
    // cheering) figure is held in the middle of the band it has, not wherever the two limits above
    // leave it — the trip's lens drifted until he and the block across his calves lay at the band's
    // foot, half behind the dock. (Within those limits, where he fits; the chasm's hold frames the
    // water, not him. On a phone a fall sets him in the band's lower part: what brought him down —
    // the gap of the 1.00x collapse, the column — lies beyond him, above him in the frame, and stood
    // behind the card.)
    const rk = (this.mode === 'crash' || this.mode === 'cashout') && this.gapAimK <= 0 ? Math.min(1, this.revealK * 1.5) : 0;
    if (rk > 0.001) {
      const tMin = Math.atan(m.head) - Math.atan(hiT);
      const tMax = Math.atan(m.feet) - Math.atan(loT);
      if (tMin <= tMax) {
        const tc = THREE.MathUtils.clamp(Math.atan((m.feet + m.head) / 2) - Math.atan(lerp(loT, hiT, this.mode === 'crash' ? lerp(0.35, 0.53, side) : 0.47)), tMin, tMax);
        tilt = lerp(tilt, tc, rk);
      }
    }
    // (Camera round 2, QA hunt: out of the title's high pass the setup does not drag him into the
    // band from 9.8 m up — that tilt pointed the first frames after ENTER down onto the crown of
    // the arch under the lens. The framing comes in as the lens descends, with the aim.)
    const high = this.mode === 'setup' ? this.setupHigh : 0;
    tilt *= 1 - high;
    // Camera round 7: the duck's lean on a tall screen (see duckLean), as far as his crown stays under
    // the band's top (less a margin for the output spring), the two blended smoothly (a soft minimum:
    // a kink where the crown takes over reads to the output spring as a swap).
    if (this.mode === 'run' && this.duckLean > 1e-4) {
      const room = Math.max(0, Math.atan(hiT - DUCK_MARGIN * tanV) - (Math.atan(m.head) - tilt));
      const kk = 0.05;
      const lean = -kk * Math.log(Math.exp(-this.duckLean / kk) + Math.exp(-room / kk));
      tilt -= Math.max(0, lean);
    }
    if (Math.abs(tilt) > 1e-4) c.rotateX(tilt);
    // Horizontal: both arms inside the side margins.
    const mT = mx * tanH;
    let pan = 0;
    let figMin = -Infinity;
    let figMax = Infinity;
    if (m.left < -mT) pan = Math.atan(-mT) - Math.atan(m.left);
    else if (m.right > mT) pan = -(Math.atan(m.right) - Math.atan(mT));
    pan *= 1 - high;
    // The result shot on landscape: pan so he stands on a third, beside the interface column.
    if (this.sideK > 0.001) {
      const cx = (m.left + m.right) / 2;
      const want = Math.atan(this.sideX * tanH) - Math.atan(cx);
      pan = THREE.MathUtils.lerp(pan, want, this.sideK);
      // Round 18: the third never pushes a limb past the side margins (the 50x+ slide's turn
      // swings him a metre or two across the frame).
      let pMin = Math.atan(-mT) - Math.atan(m.left);
      let pMax = Math.atan(mT) - Math.atan(m.right);
      // Camera round 7: nor a limb in behind the card's column (card above, dock below: the trip's
      // fallen runner lay half behind the dock).
      // (Camera round 8, critic, desktop ledge in world 3: and from the pan's start — ahead of the card,
      // against its estimated column — not only once the card was half in: he lay where it landed,
      // his hand on its edge.)
      const col = this.revealK < 0.01 && this.revealSoon ? CARD_COL_EST : this.uiCol;
      if (col && this.sideK > 0.5 && col[1] - col[0] < 0.62) {
        const cm = this.colMargin();
        if (this.sideX > 0) pMin = Math.max(pMin, Math.atan((col[1] * 2 - 1 + cm) * tanH) - Math.atan(m.left));
        else pMax = Math.min(pMax, Math.atan((col[0] * 2 - 1 - cm) * tanH) - Math.atan(m.right));
      }
      if (pMin <= pMax) pan = THREE.MathUtils.clamp(pan, pMin, pMax);
      // FX round 9: him and the pier's far end together may be more than the room there is (while the lens is
      // still standing back): then it is the pier that leaves the frame, never his head.
      else if (this.sideEnd) {
        // (Further in until the card is up: he is still being flung and the lens still coming round, and its
        // smoothed output runs a sixth of the frame past the shot asked for.)
        const edge = lerp(0.68, 0.85, Math.min(1, this.revealK * 1.5)) * tanH;
        figMin = Math.atan(-edge) - Math.atan(m.figL);
        figMax = Math.atan(edge) - Math.atan(m.figR);
      }
    }
    // (Round 20: about the world's vertical. About the lens's own Y, a pan on a shot looking down
    // (the crash close-in) rolled the horizon by up to ~25°.)
    // (Camera round 8, critic, desktop ledge in world 3: his hand on the card's edge for seconds. A
    // turn about the world's vertical carries what lies on the view's axis across the frame by only
    // the cosine of the lens's pitch of it: looking 45° down at the ledge, the pan beside the card
    // came 0.7 of the way, and its limit off the card's column held at 0.02, not 0.08. Beside the card
    // the pan is turned over that cosine, so he goes where it was measured to put him. Elsewhere the
    // margins' small corrections stay as they were tuned: in full on a phone's pillar close-in, the
    // recoil's flung hand reached the frame's edge.)
    if (Math.abs(pan) > 1e-4) {
      c.getWorldDirection(this.tmp);
      const cp = Math.max(0.5, Math.hypot(this.tmp.x, this.tmp.z));
      // (FX round 9: his limits hold for the turn made, not the one asked for: high in the frame, his head goes
      // round by all of it, and that cosine took it off the edge.)
      c.rotateOnWorldAxis(WORLD_UP, THREE.MathUtils.clamp(pan / lerp(1, cp, this.sideK), Math.min(figMin, figMax), figMax));
    }
  }
  /** The interface's column as the shot is composed against it: ahead of the card, the card's own (estimated). */
  private column(): [number, number] | null {
    return this.revealK < 0.01 && this.revealSoon ? CARD_COL_EST : this.uiCol;
  }
  /** The measured extent (frameM) over the room between the card's column and the frame's edge, both as angles. */
  private besideNeed(tanH: number): number {
    const uc = this.column();
    if (!uc || uc[1] - uc[0] >= 0.62) return 1;
    const inner = this.sideX > 0 ? uc[1] * 2 - 1 : 1 - uc[0] * 2;
    const room = Math.atan(0.97 * tanH) - Math.atan((inner + this.colMargin()) * tanH);
    return (Math.atan(this.frameM.right) - Math.atan(this.frameM.left)) / Math.max(0.15, room);
  }
  /**
   * How far (NDC) the figure's outermost bone stays off the card's column beside it. Camera round 8
   * (critic, desktop ledge in world 3: his hand on the card's edge): a fallen man's hand or boot reaches
   * a hand's breadth past its bone, and his limbs move after the lens has settled — 0.08 for a fall.
   */
  private colMargin(): number {
    return this.mode === 'crash' ? 0.08 : 0.04;
  }
  private limbPrev: (THREE.Vector3 | null)[] = [];
  private limbVel: (THREE.Vector3 | null)[] = [];
  private bodyPrev = new THREE.Vector3();
  private bodyVel = new THREE.Vector3();
  /** How fast the floor is taking him down (m/s, ≤ 0, smoothed), and his height a frame ago. */
  private sinkV = 0;
  private sinkY: number | null = null;
  private bodyPrevOk = false;
  private framePts = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  private frameM = { feet: 0, head: 0, left: 0, right: 0, depth: 0, figL: 0, figR: 0 };
  private tmpInv = new THREE.Matrix4();

  private fitInBand(f: Frame): Frame {
    const s = this.shiftTarget;
    // The bottom margin clears the gem crest that stands proud of the cash-out plate's top edge.
    const lo = -1 - 2 * s + 2 * this.insetBottom + 0.11;
    const hi = 1 - 2 * s - 2 * this.insetTop - 0.05;
    if (hi - lo < 0.2) return f;
    const a = this.camera.aspect;
    const lens = Math.min(96, f.fov * (a < 1 ? Math.min(1.55, 1 + (1 - a) * 0.95) : 1));
    const tanHF = Math.tan((lens * Math.PI) / 360);
    const H = 1.8; // boots to crown, metres
    const U = f.up;
    const D0 = Math.max(0.5, -f.along);
    const reach = f.lAlong + D0;
    const theta0 = Math.atan2(U - f.lUp, reach);
    // The aim that puts the boots on the dock line from D (never above the shot's own aim), or null
    // where the head would then leave the top of the band.
    const aim = (d: number): number | null => {
      const t = Math.max(theta0, Math.atan2(U, d) + Math.atan(lo * tanHF));
      return t <= Math.atan(hi * tanHF) - Math.atan2(H - U, d) ? t : null;
    };
    let D = D0;
    let theta = aim(D);
    if (theta === null) {
      // FX round 21: the nearest distance he fits from, solved (it stepped out 10 % at a time, so
      // the chase stood up to a tenth further back than the band needs, and he was that much smaller).
      let far = D0;
      for (let i = 0; i < 10 && aim(far) === null; i++) far *= 1.1;
      let near = far / 1.1;
      if (aim(far) !== null) {
        for (let i = 0; i < 12; i++) {
          const mid = (near + far) / 2;
          if (aim(mid) === null) near = mid;
          else far = mid;
        }
      }
      D = far;
      theta = aim(D) ?? Math.max(theta0, Math.atan2(U, D) + Math.atan(lo * tanHF));
    }
    if (theta === theta0 && D === D0) return f;
    const k = D / Math.max(0.5, -f.along);
    return { ...f, along: -D, lat: f.lat * k, lUp: U - Math.tan(theta) * (f.lAlong + D) };
  }

  private applyShift(dt: number) {
    // A settled shot under the result card centres the band between the card and the dock, which
    // can sit higher than the run's own limits allow.
    const cine = this.revealK > 0.001 ? Math.min(0.32, Math.max(-0.3, (this.insetBottom - this.insetTop) / 2)) : this.shiftTarget;
    // (Camera round 2: nor does the band's shift reveal what lies under the high lens — the arch
    // crown the title's copy had covered — until it comes down.)
    const target = lerp(lerp(this.shiftTarget, cine, this.revealK), 0, Math.min(this.sideK, this.revealK * 1.5)) * (1 - (this.mode === 'setup' ? this.setupHigh : 0));
    this.shift += (target - this.shift) * (1 - Math.exp(-dt * 3));
    const c = this.camera;
    if (Math.abs(this.shift) < 0.001) {
      if (c.view) c.clearViewOffset();
      return;
    }
    const w = 1000;
    const h = w / c.aspect;
    c.setViewOffset(w, h, 0, this.shift * h, w, h);
  }

  setAspect(a: number): void {
    this.camera.aspect = a;
    this.camera.updateProjectionMatrix();
  }
}
