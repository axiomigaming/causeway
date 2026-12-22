// World round 31: stills of a set piece at given distances past it (m, negative: before it), in a run
// staged as tools/premium-hunt.mjs stages one.
//   CHROME=... URL=http://localhost:5194 node review/world31/pieceshot.mjs --view phone --w 3 --q low --kind log --force 3 --ds -0.5,0,0.4,0.8 --stills dir [--tag x]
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
const KIND = arg('kind', 'log');
const FORCE = +arg('force', '3');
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
await page.evaluate(async ({ FORCE, KIND }) => {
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
  g.debugStep(FORCE - 1.1);
  window.__placed = g.debugObstacle(KIND);
  window.__THREE = await import('/node_modules/three/build/three.module.js');
}, { FORCE, KIND });

// --pick x,y;x,y (0..1 of the frame): every mesh under each point, nearest first.
const PICK = arg('pick', '').split(';').filter(Boolean).map((p) => p.split(',').map(Number));
const DS = arg('ds', '0').split(',').map(Number);
for (let f = 0; f < 6 * FPS && DS.length; f++) {
  const r = await page.evaluate(({ fps, next }) => {
    const g = window.__game;
    const at = () => g.track.obstacles.list[0]?.s;
    const near = at() !== undefined && g.s + (g.speed ?? 8) / fps - at() >= next;
    g.virtualNow += 1000 / fps;
    g.frame(1 / fps, near);
    const log = g.track.obstacles.list[0]?.root.children[0];
    return { near, ds: +(g.s - at()).toFixed(2), clip: g.runner.current, keep: log?.material?.userData?.lensKeep?.value, calls: g.renderer.info.render.calls, tris: g.renderer.info.render.triangles };
  }, { fps: FPS, next: DS[0] });
  if (!r.near) continue;
  const d = DS.shift();
  await page.waitForTimeout(100);
  writeFileSync(`${STILLS || '.'}/${KIND}-${VIEW}-w${W}-${Q}${TAG}-ds${d}.png`, await page.screenshot({ type: 'png', timeout: 900000 }));
  console.log(JSON.stringify({ d, ...r }));
  if (PICK.length)
    for (const l of await page.evaluate((pts) => {
      const g = window.__game;
      const THREE = window.__THREE;
      const rc = new THREE.Raycaster();
      window.__secs = g.track.sections.map((q) => `${q.type}@${(q.s0 ?? q.seg?.s0 ?? 0).toFixed?.(0)}`);
      return pts.map(([x, y]) => {
        rc.setFromCamera(new THREE.Vector2(x * 2 - 1, 1 - y * 2), g.rig.camera);
        const f = g.track.path.sample(g.s);
        return rc.intersectObject(g.scene, true).slice(0, 5).map((h) => `${h.object.name}|${h.object.material?.name || h.object.material?.type}@${h.distance.toFixed(1)} y${(h.point.y - f.pos.y).toFixed(2)} x${h.point.clone().sub(f.pos).dot(f.right ?? new THREE.Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw))).toFixed(2)} s${(g.s + h.point.clone().sub(f.pos).dot(new THREE.Vector3(-Math.sin(f.yaw), 0, -Math.cos(f.yaw)))).toFixed(1)}${h.object.visible ? '' : ' hidden'}`).join('  ');
      });
    }, PICK)) console.log(l);
  if (PICK.length) console.log((await page.evaluate(() => window.__secs)).join(' '));
}
console.log(JSON.stringify(errors));
await browser.close();
