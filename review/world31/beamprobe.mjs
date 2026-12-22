// World round 31: how much of the frame's height the slide beam's assembly (lintel, jambs, any
// dressing: every visible mesh of the obstacle_beam / obstacle_bough group) covers while he slides
// under it. A run is staged as tools/premium-hunt.mjs does, a beam forced at 6 s (as its run scene), and
// every frame a grid of rays (COLS x ROWS over the whole screen) is cast; a ray counts when it hits the
// assembly (the runner is not counted out: the fullest column stands beside him). Per frame: the share of the frame's height it
// covers in its fullest column, and the same over the middle third of the frame's width (his head and
// the multiplier).
//
//   CHROME=... URL=http://localhost:5194 node review/world31/beamprobe.mjs --view phone --w 3 [--q low] [--shots 1,2 --stills dir]
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const URL = process.env.URL ?? 'http://localhost:5194';
const VIEW = arg('view', 'desktop');
const Q = arg('q', 'medium');
const W = arg('w', '3');
const STILLS = arg('stills', '');
const TAG = arg('tag', '');
const FPS = 30;
const [VW, VH] = VIEW === 'phone' ? [390, 844] : [1280, 720];
if (STILLS) mkdirSync(STILLS, { recursive: true });

const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const mobile = VIEW === 'phone';
const page = await browser.newPage({ viewport: { width: VW, height: VH }, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(`${URL}/?qa&q=${Q}&w=${W}&seed=hunt22`, { waitUntil: 'load' });
await page.waitForFunction(() => document.body.dataset.ready === '1', null, { timeout: 900000, polling: 500 });
await page.evaluate(async () => {
  const g = window.__game;
  const ctl = window.__ctl;
  let s = 0;
  for (const c of 'run') s = (s * 31 + c.charCodeAt(0)) >>> 0;
  Math.random = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  g.autoQuality = false;
  g.paused = true;
  ctl.enter();
  await new Promise((r) => setTimeout(r, 800));
  g.track.forceNext = ['corridor', 'bridge', 'turnL', 'corridor', 'arcade', 'turnR', 'corridor', 'plaza'];
  g.newWorld('setup');
  await g.toSetup();
  g.debugStep(1);
});
await page.evaluate(async () => {
  const g = window.__game;
  const ctl = window.__ctl;
  const st = window.__store;
  window.__t0 = g.virtualNow + 1100;
  g.elapsed = () => g.virtualNow - window.__t0;
  ctl.currentMult = () => (g.virtualNow < window.__t0 ? 100 : Math.max(100, Math.floor(g.live.mult * 100)));
  ctl.elapsedMs = () => g.virtualNow - window.__t0;
  const live = { id: 'hunt', stake: 1000, commitment: '0'.repeat(64), runStartsAt: 0, nonce: 7, clientSeed: 'hunt22', autoCashout: null };
  st.getState().set({ phase: 'lead', live, balance: st.getState().balance - 1000 });
  g.lead();
  await new Promise((r) => setTimeout(r, 400));
  g.debugStep(1.1);
  st.getState().set({ phase: 'running' });
  g.debugStep(6 - 1.1);
  window.__placed = g.debugObstacle('beam');
  window.__THREE = await import('/node_modules/three/build/three.module.js');
});

const rows = [];
// --shots: a still drawn at the first frame past each of these seconds after the beam is forced.
const SHOTS = (arg('shots', '') || '').split(',').filter(Boolean).map(Number);
for (let f = 0; f < Math.round(3.6 * FPS); f++) {
  const tf = (f + 1) / FPS;
  const shoot = SHOTS.find((x) => tf - 1 / FPS < x && tf >= x);
  const r = await page.evaluate(({ fps, draw }) => {
    const g = window.__game;
    g.virtualNow += 1000 / fps;
    g.frame(1 / fps, draw);
    const cam = g.rig.camera;
    cam.updateMatrixWorld();
    g.scene.updateMatrixWorld(true);
    const parts = [];
    g.scene.traverse((o) => {
      if (!o.isMesh || !o.visible) return;
      let p = o.parent;
      let vis = true;
      while (p) {
        if (!p.visible) vis = false;
        if (/^obstacle_(beam|bough)$/.test(p.name)) break;
        p = p.parent;
      }
      if (p && vis) parts.push(o);
    });
    const runner = [];
    g.runner.root.traverse((o) => o.isMesh && runner.push(o));
    const THREE = window.__THREE;
    const rc = new THREE.Raycaster();
    const COLS = 24;
    const ROWS = 128;
    let best = 0;
    let bestMid = 0;
    let dMin = Infinity;
    const byPart = {};
    for (let ix = 0; ix < COLS; ix++) {
      let n = 0;
      for (let iy = 0; iy < ROWS; iy++) {
        const v = new THREE.Vector2(((ix + 0.5) / COLS) * 2 - 1, 1 - ((iy + 0.5) / ROWS) * 2);
        rc.setFromCamera(v, cam);
        rc.near = cam.near;
        rc.far = 80;
        const hits = rc.intersectObjects(parts, false);
        const hit = hits[0];
        if (!hit || !parts.includes(hit.object)) continue;
        n++;
        const k = hit.object.name.replace('obstacle|', '');
        byPart[k] = (byPart[k] ?? 0) + 1;
        dMin = Math.min(dMin, hit.distance);
      }
      best = Math.max(best, n / ROWS);
      if (ix >= COLS / 3 && ix < (2 * COLS) / 3) bestMid = Math.max(bestMid, n / ROWS);
    }
    const ob = g.track.obstacles.list.find((o) => o.kind === 'beam' || o.kind === 'bough');
    return { t: +((g.virtualNow - window.__t0) / 1000 + 1.1).toFixed(3), clip: g.runner.current, kind: ob?.kind, ds: ob ? +(g.s - ob.s).toFixed(2) : null, share: +best.toFixed(3), shareMid: +bestMid.toFixed(3), dMin: Number.isFinite(dMin) ? +dMin.toFixed(2) : null, camY: +(cam.position.y - g.track.path.sample(g.s).pos.y).toFixed(2), parts: byPart, clearance: ob ? +ob.clearance.toFixed(3) : null };
  }, { fps: FPS, draw: shoot !== undefined && STILLS !== '' });
  rows.push(r);
  if (shoot !== undefined && STILLS) {
    await page.waitForTimeout(120);
    writeFileSync(`${STILLS}/beam-${VIEW}-w${W}-${Q}${TAG}-t${shoot}.png`, await page.screenshot({ type: 'png', timeout: 900000 }));
  }
}
const peak = rows.reduce((a, b) => (b.share > a.share ? b : a), rows[0]);
const peakMid = rows.reduce((a, b) => (b.shareMid > a.shareMid ? b : a), rows[0]);
console.log(JSON.stringify({ view: VIEW, w: W, q: Q, placed: await page.evaluate(() => window.__placed), peak, peakMid, errors }, null, 0));
writeFileSync(`${STILLS || '.'}/beamprobe-${VIEW}-w${W}${TAG}.json`, JSON.stringify(rows));
await browser.close();
