// One contact sheet of several worlds at the same moments of the run, to judge light and colour side by side.
//   CHROME=... URL=http://localhost:5199 node tools/look-sheet.mjs --view desktop --q medium --w 2,3,4 --at 4,12 --out sheet.jpg
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const URL = process.env.URL ?? 'http://localhost:5199';
const VIEW = arg('view', 'desktop'), Q = arg('q', 'medium'), OUT = arg('out', 'look-sheet.jpg'), EXTRA = arg('extra', '');
const worlds = arg('w', '2,3,4,5,6,7').split(','), at = arg('at', '4,12').split(',').map(Number);
const [VW, VH] = VIEW === 'phone' ? [390, 844] : [1120, 630];
// --patch looks.json ({ "storm": { "sunI": 9 } }): every look on one frozen frame of the first world, as built and patched.
const PATCH = arg('patch', '');
const b = await chromium.launch({ executablePath: process.env.CHROME, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const tw = VIEW === 'phone' ? 300 : 800, th = Math.round((tw * VH) / VW), cells = [];
// (Written after every world: a run cut short still leaves a sheet.)
const save = async () => {
  const W = Math.max(...cells.map((c) => c.left)) + tw, H = Math.max(...cells.map((c) => c.top)) + th;
  await sharp({ create: { width: W, height: H, channels: 3, background: '#000' } }).composite(cells).jpeg({ quality: 82 }).toFile(OUT);
};
for (const [r, w] of worlds.entries()) {
  const t0 = Date.now();
  const page = await b.newPage({ viewport: { width: VW, height: VH }, isMobile: VIEW === 'phone', hasTouch: VIEW === 'phone' });
  await page.goto(`${URL}/?qa&q=${Q}&w=${w}&seed=hunt22${EXTRA}`);
  await page.waitForFunction(() => document.body.dataset.ready === '1', null, { timeout: 300000, polling: 200 });
  const info = await page.evaluate(async () => {
    const g = window.__game, ctl = window.__ctl, st = window.__store;
    g.autoQuality = false; g.paused = true;
    ctl.enter();
    await new Promise((r) => setTimeout(r, 300));
    g.newWorld('setup'); await g.toSetup(); g.debugStep(1);
    const t0 = g.virtualNow + 1100;
    g.elapsed = () => g.virtualNow - t0;
    ctl.currentMult = () => Math.max(100, Math.floor(g.live.mult * 100));
    ctl.elapsedMs = () => g.virtualNow - t0;
    st.getState().set({ phase: 'lead', live: { id: 'l', stake: 1000, commitment: '0'.repeat(64), runStartsAt: 0, nonce: 7, clientSeed: 'x', autoCashout: null } });
    g.lead();
    return `${g.track.look?.name} / ${g.track.style?.name} / ${g.track.stone?.name}`;
  });
  if (PATCH) {
    const patch = JSON.parse(readFileSync(PATCH, 'utf8'));
    await page.evaluate((s) => { const g = window.__game; for (let i = 0; i < s * 30; i++) { g.virtualNow += 1000 / 30; g.frame(1 / 30, false); } }, at[0]);
    for (let i = 0; i < 4; i++) for (const on of [0, 1]) {
      const name = await page.evaluate(({ i, on, patch }) => {
        const g = window.__game;
        g.track.lookIndex = i;
        const L = g.track.look;
        if (on) Object.assign(L, patch[L.name] ?? {});
        g.lookApplied = null;
        for (let k = 0; k < 2; k++) g.frame(0, true);
        return L.name;
      }, { i, on, patch });
      await page.waitForTimeout(80);
      const label = Buffer.from(`<svg width="${tw}" height="18"><rect width="${tw}" height="18" opacity=".6"/><text x="4" y="13" font-size="12" fill="#fff" font-family="monospace">w${w} ${name} ${on ? 'AFTER' : 'before'}</text></svg>`);
      cells.push({ input: await sharp(await page.screenshot({ type: 'png' })).resize(tw, th).composite([{ input: label, top: 0, left: 0 }]).toBuffer(), left: VIEW === 'phone' ? (i * 2 + on) * tw : on * tw, top: VIEW === 'phone' ? 0 : i * th });
    }
    await page.close();
    await save();
    continue;
  }
  let t = 0;
  for (const [c, a] of at.entries()) {
    await page.evaluate((s) => { const g = window.__game; for (let i = 0; i < Math.round(s * 30); i++) { g.virtualNow += 1000 / 30; g.frame(1 / 30, false); } g.virtualNow += 33; g.frame(1 / 30, true); g.frame(0, true); }, a - t);
    t = a;
    await page.waitForTimeout(100);
    const label = Buffer.from(`<svg width="${tw}" height="18"><rect width="${tw}" height="18" opacity=".6"/><text x="4" y="13" font-size="12" fill="#fff" font-family="monospace">w${w} ${a}s ${info}</text></svg>`);
    cells.push({ input: await sharp(await page.screenshot({ type: 'png' })).resize(tw, th).composite([{ input: label, top: 0, left: 0 }]).toBuffer(), left: VIEW === 'phone' ? (r * at.length + c) * tw : c * tw, top: VIEW === 'phone' ? 0 : r * th });
  }
  await page.close();
  await save();
  console.log(w, info, `${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
await b.close();
