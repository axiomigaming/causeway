import { beforeAll, expect, it } from 'vitest';
import { hangs, settleHangers, strandGaps } from '../src/world/hangers';
import type { Layout } from '../src/world/sections';
import { collectLayouts, kitPoints } from './worldGeom';

/**
 * What hangs, hangs from something: the vine curtains, the leaf spills and the hanging roots were placed at a rolled height over
 * ragged walls, and a third of them began up to 1.8 m up in the air. Settled on the kit's own geometry, no
 * more than a stray strand of any of them starts more than a hand over the stone that carries it.
 */
let layouts: Map<Layout, string>;
let pts: Map<string, Float32Array>;
beforeAll(async () => {
  pts = await kitPoints();
  layouts = await collectLayouts();
}, 600_000);

it('lets every vine and spill down onto what carries it, and keeps most of them', () => {
  const get = (piece: string) => pts.get(piece);
  const count = (L: Layout) => L.props.filter((p) => hangs(p.piece, p.m)).length;
  let before = 0;
  let after = 0;
  const loose: string[] = [];
  for (const [L0, name] of layouts) {
    const L = { ...L0, props: L0.props.map((p) => ({ piece: p.piece, m: p.m.clone() })) };
    before += count(L);
    settleHangers(L, get);
    after += count(L);
    L.props.forEach((p, k) => {
      if (!hangs(p.piece, p.m)) return;
      const g = strandGaps(L, k, get);
      if (g.filter((x) => x > 0.35).length > 0.3 * g.length) loose.push(`${name}: ${p.piece} ${g.map((x) => x.toFixed(1)).join(' ')}`);
    });
  }
  expect(before).toBeGreaterThan(100);
  expect(after).toBeGreaterThan(before * 0.85);
  expect(loose.slice(0, 10)).toEqual([]);
  if (process.env.SAY) process.stdout.write(`${before} ${after}\n`);
}, 600_000);
