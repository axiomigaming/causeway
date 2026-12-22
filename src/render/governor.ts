import { TIERS, type QualityLevel } from '../config/quality';

const FRAME = 1000 / 60;
/** A decision is taken on this much play (ms): one hitch is not a trend. */
const WINDOW = 750;
/** Nothing is judged for this long after a tier change, a resume or the first frame (compiles, uploads). */
const GRACE = 2000;
/** The frame's work must fit in half its budget for this long before a tier is added. */
const HEADROOM_MS = 8000;

export type Moment =
  /** Title and setup: the tier may change either way. */
  | 'quiet'
  /** A run (or its lead-in): only a frame rate that spoils it is worth a change of tier. */
  | 'run'
  /** The fall's or the escape's shot, or a fade: the picture is left alone. */
  | 'shot';

/**
 * Holds the frame budget (perf round 9b). First the render scale (within the tier's pixel-ratio cap),
 * then, at its floor, one tier down; from a tier with clear headroom, one tier up.
 *
 *  - Fast: the scale goes straight to what the overshoot asks for, and a tier goes 1.5 s later.
 *  - It never thrashes: a tier once stepped down from is not climbed to again (`ceiling`), so the tier
 *    changes at most once up and then only down.
 *  - Headroom cannot be read off the frame interval (vsync hides it): `busy` is the time from the
 *    frame's start until the GPU has finished it (GpuProbe). It also tells a slow frame from a slow
 *    display: a phone in low-power mode draws 30 a second however light the picture.
 */
export class FrameGovernor {
  /** Multiplier on the tier's pixel ratio, in [min, 1]. */
  scale = 1;
  private min = 0.8;
  private sum = 0;
  private n = 0;
  private worst = 0;
  private busySum = 0;
  private busyN = 0;
  private good = 0;
  private patience = 3;
  private climbed = false;
  private bad = 0;
  private head = 0;
  private grace = GRACE;
  private want: 'up' | 'down' | null = null;

  constructor(
    public tier: QualityLevel,
    public ceiling: QualityLevel,
  ) {}

  /** A tier was applied (by the governor or by hand). */
  reset(tier: QualityLevel, min: number): void {
    this.tier = tier;
    this.min = min;
    this.scale = 1;
    this.good = this.bad = this.head = 0;
    this.patience = 3;
    this.climbed = false;
    this.want = null;
    this.rest();
  }

  /** The clock stopped (a hidden tab, a lost context): judge nothing until play has settled again. */
  rest(): void {
    this.sum = this.n = this.worst = this.busySum = this.busyN = 0;
    this.grace = GRACE;
  }

  /** One frame: its interval, and the GPU probe's latest reading if there is one. */
  sample(dt: number, busy: number | null, moment: Moment): 'scale' | 'up' | 'down' | null {
    if (moment === 'shot') {
      this.sum = this.n = this.worst = this.busySum = this.busyN = 0;
      return null;
    }
    if (this.grace > 0) {
      this.grace -= dt;
      return null;
    }
    const d = Math.min(dt, 250);
    this.sum += d;
    this.n++;
    this.worst = Math.max(this.worst, d);
    if (busy !== null) ((this.busySum += Math.min(busy, 100)), this.busyN++);
    if (this.sum >= WINDOW && this.n >= 8) {
      const avg = (this.sum - this.worst) / (this.n - 1);
      const work = this.busyN ? this.busySum / this.busyN : null;
      const span = this.sum;
      this.sum = this.n = this.worst = this.busySum = this.busyN = 0;
      if (this.judge(avg, work, span)) return 'scale';
    }
    if (this.want === 'down' && (moment === 'quiet' || this.urgent)) return this.step(-1);
    if (this.want === 'up' && moment === 'quiet') return this.step(1);
    return null;
  }

  private judge(avg: number, work: number | null, span: number): boolean {
    const slowDisplay = avg > 28 && avg < 40 && work !== null && work < 14;
    const prev = this.scale;
    if (avg > FRAME * 1.25 && !slowDisplay) {
      this.good = this.head = 0;
      if (this.want === 'up') this.want = null;
      if (this.scale > this.min + 1e-3) {
        // (A climb that did not hold: the next one waits twice as long.)
        if (this.climbed) this.patience = Math.min(48, this.patience * 2);
        this.climbed = false;
        // Pixel cost is about quadratic in the scale.
        this.scale = Math.max(this.min, this.scale * Math.sqrt((FRAME * 1.05) / avg));
        this.bad = 0;
      } else if (avg > 23 && ++this.bad >= 2) this.want = this.tier === 'low' ? null : 'down';
    } else {
      this.bad = 0;
      if (this.want === 'down') this.want = null;
      if (this.scale < 1) {
        // Climb back slowly (after ~2 s of headroom, longer each time it failed) so it does not pump.
        if ((avg < FRAME * 1.06 || slowDisplay) && ++this.good >= this.patience) {
          this.scale = Math.min(1, this.scale * 1.08);
          this.good = 0;
          this.climbed = true;
        }
        this.head = 0;
      } else if (work !== null && work < FRAME * 0.5 && !slowDisplay) {
        this.head += span;
        if (this.head >= HEADROOM_MS && TIERS.indexOf(this.tier) < TIERS.indexOf(this.ceiling)) this.want = 'up';
      } else {
        this.head = 0;
        if (this.want === 'up') this.want = null;
      }
    }
    // Quantised, so a small change does not reallocate the render targets.
    this.scale = Math.max(this.min, Math.round(this.scale * 20) / 20);
    this.urgent = this.want === 'down' && avg > 36;
    return this.scale !== prev;
  }

  /** Below ~28 fps at the scale's floor: not worth waiting for the round's end. */
  private urgent = false;

  private step(by: 1 | -1): 'up' | 'down' {
    const to = TIERS[Math.max(0, TIERS.indexOf(this.tier) + by)]!;
    if (by < 0) this.ceiling = to;
    this.tier = to;
    this.want = null;
    return by < 0 ? 'down' : 'up';
  }
}

/**
 * How long a frame takes from its start until the GPU has finished it, measured with a fence on every
 * few frames (no timer-query extension: Safari has none). Good to a few milliseconds, which is enough
 * to tell half a budget from a full one.
 */
export class GpuProbe {
  /** The last reading (ms), consumed by take(). */
  private ms: number | null = null;
  private sync: WebGLSync | null = null;
  private frame = 0;
  constructor(private gl: WebGL2RenderingContext) {}

  /** After the frame's last draw; `t0`: performance.now() when the frame began. */
  mark(t0: number): void {
    if (this.sync || ++this.frame % 6) return;
    const gl = this.gl;
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) return;
    this.sync = sync;
    gl.flush();
    const poll = () => {
      const t = performance.now() - t0;
      const done = gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.SIGNALED;
      if (!done && t < 250 && !gl.isContextLost()) return void setTimeout(poll, 1);
      if (!gl.isContextLost()) this.ms = t;
      gl.deleteSync(sync);
      this.sync = null;
    };
    setTimeout(poll, 1);
  }

  take(): number | null {
    const v = this.ms;
    this.ms = null;
    return v;
  }
}
