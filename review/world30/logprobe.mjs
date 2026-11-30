// World round 30: how much of the frame's height the jump log covers as it passes under the lens.
// A run is staged (as tools/premium-hunt.mjs does), a log forced at 3 s, and every frame from there a
// grid of rays (COLS x ROWS over the whole screen) is cast at the log's meshes; a ray counts when its
// first hit is the log (the runner in front of it hides it). Per frame: the share of the frame's
// height the log covers in its fullest column, and the same with each hit weighted by the log's
// near-lens fade as drawn (src/world/obstacles.ts LOG_FADE: opacity by distance from the lens).
//
//   CHROME=... URL=http://localhost:5194 node review/world30/logprobe.mjs --view desktop --w 3 [--q medium] [--stills dir]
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
  g.debugStep(3 - 1.1);
  window.__placed = g.debugObstacle('log');
  window.__THREE = await import('/node_modules/three/build/three.module.js');
});

const rows = [];
// --shots: a still drawn at the first frame past each of these distances past the log (m).
const SHOTS = (arg('shots', '') || '').split(',').filter(Boolean).map(Number);
let lastDs = -Infinity;
for (let f = 0; f < Math.round(4.2 * FPS); f++) {
  const nextDs = lastDs + 0.22;
  const shoot = SHOTS.find((x) => lastDs < x && nextDs >= x);
  const r = await page.evaluate(({ fps, draw }) => {
    const g = window.__game;
    g.virtualNow += 1000 / fps;
    g.frame(1 / fps, draw);
    const cam = g.rig.camera;
    cam.updateMatrixWorld();
    g.scene.updateMatrixWorld(true);
    const logs = [];
    g.scene.traverse((o) => o.isMesh && o.visible && o.name === 'obstacle|log_fallen_0' && logs.push(o));
    const runner = [];
    g.runner.root.traverse((o) => o.isMesh && runner.push(o));
    const THREE = window.__THREE;
    const rc = new THREE.Raycaster();
    const COLS = 48;
    const ROWS = 96;
    let best = 0;
    let bestFade = 0;
    let dMin = Infinity;
    // (The fade is set on each log's own material just before it draws: run that hook here.)
    for (const o of logs) o.onBeforeRender?.(null, g.scene, cam, o.geometry, o.material, null);
    const keepOf = (o) => o.material?.userData?.lensKeep?.value ?? 1;
    for (let ix = 0; ix < COLS; ix++) {
      let n = 0;
      let nf = 0;
      for (let iy = 0; iy < ROWS; iy++) {
        const v = new THREE.Vector2(((ix + 0.5) / COLS) * 2 - 1, 1 - ((iy + 0.5) / ROWS) * 2);
        rc.setFromCamera(v, cam);
        rc.near = cam.near;
        rc.far = 60;
        const hit = rc.intersectObjects(logs, false)[0];
        if (!hit) continue;
        rc.far = hit.distance;
        if (rc.intersectObjects(runner, false).length) continue;
        n++;
        nf += keepOf(hit.object);
        dMin = Math.min(dMin, hit.distance);
      }
      best = Math.max(best, n / ROWS);
      bestFade = Math.max(bestFade, nf / ROWS);
    }
    const ob = g.track.obstacles.list.find((o) => o.kind === 'log');
    return { t: +((g.virtualNow - window.__t0) / 1000 + 1.1).toFixed(3), clip: g.runner.current, ds: ob ? +(g.s - ob.s).toFixed(2) : null, share: +best.toFixed(3), shareFaded: +bestFade.toFixed(3), dMin: Number.isFinite(dMin) ? +dMin.toFixed(2) : null, camY: +(cam.position.y - g.track.path.sample(g.s).pos.y).toFixed(2), logs: logs.length, keep: logs.map((o) => +keepOf(o).toFixed(2)) };
  }, { fps: FPS, draw: shoot !== undefined && STILLS !== '' });
  rows.push(r);
  if (shoot !== undefined && STILLS) {
    await page.waitForTimeout(100);
    writeFileSync(`${STILLS}/log-${VIEW}-w${W}${TAG}-ds${shoot}.png`, await page.screenshot({ type: 'png', timeout: 900000 }));
  }
  if (r.ds !== null) lastDs = r.ds;
}
const peak = rows.reduce((a, b) => (b.share > a.share ? b : a), rows[0]);
const peakF = rows.reduce((a, b) => (b.shareFaded > a.shareFaded ? b : a), rows[0]);
// Peak while the log is still ahead of or under him (ds < 1.2: before he has landed past it).
const ahead = rows.filter((r) => r.ds !== null && r.ds < 1.2).reduce((a, b) => (b.share > a.share ? b : a), { share: 0 });
console.log(JSON.stringify({ view: VIEW, w: W, q: Q, placed: await page.evaluate(() => window.__placed), peak, peakFaded: peakF, peakAhead: ahead, errors }, null, 0));
writeFileSync(`${STILLS || '.'}/logprobe-${VIEW}-w${W}${TAG}.json`, JSON.stringify(rows));
await browser.close();
