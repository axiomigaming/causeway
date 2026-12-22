import { describe, expect, it } from 'vitest';
import { pickTier, TIERS, type DeviceFacts, type QualityLevel } from '../src/config/quality';
import { FrameGovernor, type Moment } from '../src/render/governor';

const phone = (p: Partial<DeviceFacts>): DeviceFacts => ({ mobile: true, ios: false, cores: 8, gpu: '', astcHdr: false, ...p });

describe('the starting tier', () => {
  it('reads an iPhone by its GPU family, not by the 4 cores Safari reports for all of them', () => {
    expect(pickTier(phone({ ios: true, cores: 4, gpu: 'Apple GPU', astcHdr: true }))).toBe('medium');
    expect(pickTier(phone({ ios: true, cores: 4, gpu: 'Apple GPU' }))).toBe('low'); // A12 and older
    expect(pickTier(phone({ ios: true, cores: 8, gpu: 'Apple GPU', astcHdr: true }))).toBe('medium'); // iPad
  });
  it('starts capable Androids on Medium and entry-level ones on Low, though both have 8 cores', () => {
    const A = 'ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)';
    expect(pickTier(phone({ memoryGb: 8, gpu: A }))).toBe('medium');
    expect(pickTier(phone({ memoryGb: 8, gpu: 'Mali-G78' }))).toBe('medium');
    expect(pickTier(phone({ memoryGb: 8, gpu: 'Mali-G715-Immortalis MC11' }))).toBe('medium');
    expect(pickTier(phone({ memoryGb: 8, gpu: 'Mali-G610 MC6' }))).toBe('medium');
    expect(pickTier(phone({ memoryGb: 8, gpu: 'Adreno (TM) 610' }))).toBe('low');
    expect(pickTier(phone({ memoryGb: 8, gpu: 'Mali-G57 MC2' }))).toBe('low');
    expect(pickTier(phone({ memoryGb: 4, gpu: A }))).toBe('low');
    expect(pickTier(phone({ cores: 4 }))).toBe('low');
  });
  it('leaves desktops as they were, but for integrated and software GPUs', () => {
    const d = (cores: number, gpu: string) => pickTier({ mobile: false, ios: false, cores, gpu, astcHdr: false });
    expect(d(12, 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)')).toBe('high');
    expect(d(8, 'Apple GPU')).toBe('high');
    expect(d(4, 'ANGLE (AMD, Radeon RX 580)')).toBe('medium');
    expect(d(8, 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11)')).toBe('medium');
    expect(d(16, 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))')).toBe('low');
  });
});

/** A device: ms a frame costs at each tier at full scale; drawn at the display's interval. */
function play(g: FrameGovernor, cost: Record<QualityLevel, number>, secs: number, moment: (t: number) => Moment, o: { hz?: number; probe?: boolean; jitter?: number } = {}) {
  const tick = 1000 / (o.hz ?? 60);
  const log: { t: number; act: string; moment: Moment }[] = [];
  let t = 0, i = 0;
  while (t < secs * 1000) {
    i++;
    // (Two thirds of a frame's cost goes with its pixels.)
    const work = cost[g.tier] * (0.33 + 0.67 * g.scale * g.scale) * (1 + (o.jitter ?? 0) * Math.sin(i * 12.9898));
    const dt = Math.max(1, Math.ceil(work / tick - 0.02)) * tick;
    const m = moment(t);
    const act = g.sample(dt, o.probe !== false && i % 6 === 0 ? work : null, m);
    if (act) log.push({ t: t / 1000, act, moment: m });
    if (act === 'up' || act === 'down') g.reset(g.tier, 0.8);
    t += dt;
  }
  return log;
}
const tiers = (log: { act: string }[]) => log.filter((x) => x.act !== 'scale').map((x) => x.act);

describe('the frame governor', () => {
  it('steps a tier down within a few seconds when the budget is missed, and stays there', () => {
    const g = new FrameGovernor('medium', 'medium');
    const log = play(g, { low: 7, medium: 40, high: 90, ultra: 200 }, 300, () => 'quiet');
    expect(tiers(log)).toEqual(['down']); // though Low then has headroom to spare
    expect(log.find((x) => x.act === 'down')!.t).toBeLessThan(6);
    expect(g.scale).toBe(1);
  });
  it('climbs from Low when there is clear headroom, once, between rounds', () => {
    const g = new FrameGovernor('low', 'medium');
    const round = (t: number): Moment => (t % 20000 < 4000 ? 'quiet' : t % 20000 < 15000 ? 'run' : 'shot');
    const log = play(g, { low: 5, medium: 11, high: 30, ultra: 60 }, 300, round);
    expect(tiers(log)).toEqual(['up']);
    expect(log.find((x) => x.act === 'up')!.moment).toBe('quiet');
    expect(g.tier).toBe('medium');
  });
  it('never climbs without a measure of the headroom, nor when half the budget is spent', () => {
    expect(tiers(play(new FrameGovernor('low', 'medium'), { low: 5, medium: 9, high: 1, ultra: 1 }, 60, () => 'quiet', { probe: false }))).toEqual([]);
    expect(tiers(play(new FrameGovernor('low', 'medium'), { low: 11, medium: 15, high: 1, ultra: 1 }, 60, () => 'quiet'))).toEqual([]);
  });
  it('climbs at most to its ceiling, then only comes down, whatever the device', () => {
    for (let low = 3; low < 40; low += 3)
      for (let k = 1.2; k < 5; k += 0.4)
        for (const start of ['low', 'medium', 'high'] as const) {
          const g = new FrameGovernor(start, 'high');
          const log = play(g, { low, medium: low * k, high: low * k * k, ultra: 1e3 }, 240, (t) => (t % 9000 < 3000 ? 'quiet' : 'run'), { jitter: 0.15 });
          const seq = tiers(log);
          expect(seq.join(' ')).toMatch(/^(up ?)*(down ?)*$/);
          expect(seq.length).toBeLessThanOrEqual(3);
          expect(log.filter((x) => x.act === 'scale').length).toBeLessThan(30);
          expect(TIERS.indexOf(g.tier)).toBeLessThan(3);
        }
  });
  it('leaves the picture alone in a crash or an escape', () => {
    const g = new FrameGovernor('medium', 'medium');
    expect(play(g, { low: 9, medium: 60, high: 90, ultra: 90 }, 30, () => 'shot')).toEqual([]);
  });
  it('mid-run gives up a tier only below 28 fps; a milder miss waits for the round to end', () => {
    expect(tiers(play(new FrameGovernor('medium', 'medium'), { low: 9, medium: 60, high: 90, ultra: 90 }, 20, () => 'run'))).toEqual(['down']);
    const g = new FrameGovernor('medium', 'medium');
    const log = play(g, { low: 9, medium: 36, high: 90, ultra: 90 }, 40, (t) => (t < 30000 ? 'run' : 'quiet'));
    expect(log.find((x) => x.act === 'down')!.moment).toBe('quiet');
  });
  it('does not take a 30 Hz display (low-power mode) for a slow GPU', () => {
    const g = new FrameGovernor('medium', 'medium');
    expect(play(g, { low: 5, medium: 9, high: 20, ultra: 40 }, 60, () => 'quiet', { hz: 30 })).toEqual([]);
    expect(g.scale).toBe(1);
  });
});
