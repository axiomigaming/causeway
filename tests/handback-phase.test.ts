import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OBSTACLES } from '../src/world/runner';

/**
 * A move hands back to the run on OBSTACLES[move].to: the run joins at that phase and the two cross-fade through a
 * stance, so it must be the phase the clip's last frame is keyed on (runner_anim.py). Measured on the exported
 * clips: the leg bones of the move's last frame against the gait clip (and each stride copy against its own gait).
 * (jump_log had 0.089 against a clip ending on 0.148: the run joined 0.06 of a stride behind it and the planted
 * foot skidded 8-9 cm a frame through the fade at 5x.)
 */
type Track = { t: Float32Array; q: Float32Array };

function load(): { anims: Map<string, Map<string, Track>> } {
  const b = readFileSync(new URL('../public/assets/runner.glb', import.meta.url));
  const jl = b.readUInt32LE(12);
  const J = JSON.parse(b.subarray(20, 20 + jl).toString('utf8'));
  const bin = b.subarray(20 + jl + 8);
  const acc = (i: number): Float32Array => {
    const a = J.accessors[i];
    const bv = J.bufferViews[a.bufferView];
    const n = ({ SCALAR: 1, VEC3: 3, VEC4: 4 } as Record<string, number>)[a.type]!;
    const off = bin.byteOffset + (bv.byteOffset ?? 0) + (a.byteOffset ?? 0);
    return new Float32Array(bin.buffer.slice(off, off + a.count * n * 4));
  };
  const anims = new Map<string, Map<string, Track>>();
  for (const A of J.animations) {
    const m = new Map<string, Track>();
    for (const c of A.channels) {
      if (c.target.path !== 'rotation') continue;
      const s = A.samplers[c.sampler];
      m.set(J.nodes[c.target.node].name, { t: acc(s.input), q: acc(s.output) });
    }
    anims.set(A.name, m);
  }
  return { anims };
}

function at(tr: Track, time: number): number[] {
  const { t, q } = tr;
  const x = Math.min(Math.max(time, t[0]!), t[t.length - 1]!);
  let i = 0;
  while (i < t.length - 2 && t[i + 1]! < x) i++;
  const u = (x - t[i]!) / Math.max(1e-9, t[i + 1]! - t[i]!);
  const a = [0, 1, 2, 3].map((k) => q[i * 4 + k]!);
  let c = [0, 1, 2, 3].map((k) => q[(i + 1) * 4 + k]!);
  if (a.reduce((s, v, k) => s + v * c[k]!, 0) < 0) c = c.map((v) => -v);
  const r = a.map((v, k) => v * (1 - u) + c[k]! * u);
  const l = Math.hypot(...r);
  return r.map((v) => v / l);
}

const deg = (a: number[], b: number[]): number => (2 * Math.acos(Math.min(1, Math.abs(a.reduce((s, v, k) => s + v * b[k]!, 0)))) * 180) / Math.PI;

describe('moves hand back on the phase their last frame is keyed on', () => {
  const { anims } = load();
  const legs = ['thigh.L', 'shin.L', 'foot.L', 'thigh.R', 'shin.R', 'foot.R'];
  for (const move of ['jump_log', 'leap_gap', 'vault', 'slide'] as const) {
    for (const [sfx, gait] of [['', 'run'], ['_sprint', 'sprint'], ['_dash', 'dash']] as const) {
      it(`${move}${sfx}`, () => {
        const M = anims.get(move + sfx)!;
        const G = anims.get(gait)!;
        const end = OBSTACLES[move].duration;
        const cyc = G.get('foot.L')!.t[G.get('foot.L')!.t.length - 1]! - G.get('foot.L')!.t[0]!;
        const err = (ph: number) => legs.reduce((s, n) => s + deg(at(M.get(n)!, end), at(G.get(n)!, (((ph % 1) + 1) % 1) * cyc)), 0);
        // On the stated phase the legs are the gait's (a few degrees in all); 0.03 of a stride either side they are not.
        expect(err(OBSTACLES[move].to)).toBeLessThan(6);
        expect(err(OBSTACLES[move].to + 0.03)).toBeGreaterThan(err(OBSTACLES[move].to));
        expect(err(OBSTACLES[move].to - 0.03)).toBeGreaterThan(err(OBSTACLES[move].to));
      });
    }
  }
});

/**
 * And a move starts on OBSTACLES[move].from: the runtime waits for that phase and plays the clip at the stride's own
 * cadence, so its first frame must be the gait at that phase. (The turn cuts started on 0 / 0.5 with a run-in 3.6%
 * slower than the stride it is played at: the planted ball skidded 3.6-4.7 cm a frame as a cut began at 5x. They now
 * start 0.0187 of a stride earlier, runner_anim.py CUT_IN.)
 */
describe('moves start on the phase their first frame is keyed on', () => {
  const { anims } = load();
  const legs = ['thigh.L', 'shin.L', 'foot.L', 'thigh.R', 'shin.R', 'foot.R'];
  for (const move of ['jump_log', 'leap_gap', 'vault', 'slide', 'turn_cut_L', 'turn_cut_R'] as const) {
    for (const [sfx, gait] of [['', 'run'], ['_sprint', 'sprint'], ['_dash', 'dash']] as const) {
      it(`${move}${sfx}`, () => {
        const M = anims.get(move + sfx)!;
        const G = anims.get(gait)!;
        const cyc = G.get('foot.L')!.t[G.get('foot.L')!.t.length - 1]! - G.get('foot.L')!.t[0]!;
        // (The first two frames: the phase's rate as well as its start.)
        const err = (ph: number) =>
          [0, 1 / 30].reduce((s, t) => s + legs.reduce((a, n) => a + deg(at(M.get(n)!, t), at(G.get(n)!, ((((ph + (t * 1.945)) % 1) + 1) % 1) * cyc)), 0), 0);
        expect(err(OBSTACLES[move].from)).toBeLessThan(4);
        expect(err(OBSTACLES[move].from + 0.012)).toBeGreaterThan(err(OBSTACLES[move].from));
        expect(err(OBSTACLES[move].from - 0.012)).toBeGreaterThan(err(OBSTACLES[move].from));
      });
    }
  }
});
