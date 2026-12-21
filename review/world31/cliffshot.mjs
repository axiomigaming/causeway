// World round 31: a cliff face filling part of the frame, to judge its surface. A run is staged (as
// tools/premium-hunt.mjs stages one) through sections with cliffs; at each time the game's own camera
// frame is drawn (the "run" still) and then the lens is moved beside the runner, turned toward the
// nearest cliff face found by rays fanned out to either side (the "cliff" still: ~1.7 m over the way,
// looking at the face's hit point; and a "near" still ~6 m from that point).
//   CHROME=... URL=http://localhost:5194 node review/world31/cliffshot.mjs --view phone --q low --w 3 \
//     --sections gorge,cliff,gorge --at 4,6 --out dir --tag before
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
const OUT = arg('out', '.');
const TAG = arg('tag', '');
const SECTIONS = arg('sections', 'gorge,cliff,gorge').split(',');
const AT = arg('at', '4,6').split(',').map(Number);
const NEAR = +arg('near', '6');
const FPS = 30;
const [VW, VH] = VIEW === 'phone' ? [390, 844] : [1280, 720];
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const mobile = VIEW === 'phone';
const page = await browser.newPage({ viewport: { width: VW, height: VH }, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(`${URL}/?qa&q=${Q}&w=${W}&seed=hunt22`, { waitUntil: 'load' });
await page.waitForFunction(() => document.body.dataset.ready === '1', null, { timeout: 1800000, polling: 500 });
await page.evaluate(async (sections) => {
  const g = window.__game;
  const ctl = window.__ctl;
  let s = 0;
  for (const c of 'cliffs') s = (s * 31 + c.charCodeAt(0)) >>> 0;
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
  g.track.forceNext = [...sections];
  g.newWorld('setup');
  await g.toSetup();
  g.debugStep(1);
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
  window.__THREE = await import('/node_modules/three/build/three.module.js');
}, SECTIONS);
let t = 1.1;
for (const at of AT) {
  const r = await page.evaluate(({ dt, fps }) => {
    const g = window.__game;
    const n = Math.max(1, Math.round(dt * fps));
    for (let i = 0; i < n; i++) {
      g.virtualNow += 1000 / fps;
      g.frame(1 / fps, i === n - 1);
    }
    return { sec: g.track.sectionAt?.(g.s)?.type ?? '', s: +g.s.toFixed(1), calls: g.renderer.info.render.calls, tris: g.renderer.info.render.triangles };
  }, { dt: at - t, fps: FPS });
  t = at;
  await page.waitForTimeout(150);
  writeFileSync(`${OUT}/cliff-${VIEW}-w${W}-${Q}-${TAG}-t${at}-run.png`, await page.screenshot({ type: 'png', timeout: 900000 }));
  // Find the nearest cliff face beside the way and look at it.
  const found = await page.evaluate(({ near }) => {
    const THREE = window.__THREE;
    const g = window.__game;
    const cam = g.rig.camera;
    g.scene.updateMatrixWorld(true);
    const f = g.track.path.sample(g.s);
    const o = f.pos.clone().setY(f.pos.y + 1.7);
    const rc = new THREE.Raycaster();
    rc.far = 60;
    let best = null;
    for (let a = -1; a <= 1; a += 2)
      for (let k = 0; k < 24; k++) {
        const yaw = f.yaw + a * (0.3 + (k / 23) * 2.4);
        for (const up of [0.05, 0.25, 0.45]) {
          const d = new THREE.Vector3(-Math.sin(yaw), up, -Math.cos(yaw)).normalize();
          rc.set(o, d);
          const hit = rc.intersectObject(g.scene, true).find((h) => h.object.isMesh && h.object.visible && h.object.material && !Array.isArray(h.object.material));
          if (!hit) continue;
          const mn = hit.object.material.name || '';
          if (!/cliff/i.test(mn)) continue;
          // Prefer a face hit square on, 8-30 m off.
          const nrm = hit.face ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld) : d.clone().negate();
          const sq = Math.abs(nrm.dot(d));
          const score = sq * (hit.distance > 7 && hit.distance < 35 ? 1 : 0.3);
          if (!best || score > best.score) best = { score, p: hit.point.clone(), n: nrm, dist: hit.distance, d };
        }
      }
    if (!best) return null;
    window.__cliffHit = best;
    return { dist: +best.dist.toFixed(1), score: +best.score.toFixed(2), mat: 'cliff' };
  }, { near: NEAR });
  if (!found) {
    console.log(JSON.stringify({ at, ...r, cliff: null }));
    continue;
  }
  for (const mode of ['side', 'near']) {
    await page.evaluate(({ mode, near }) => {
      const g = window.__game;
      const cam = g.rig.camera;
      const h = window.__cliffHit;
      const f = g.track.path.sample(g.s);
      if (mode === 'side') {
        cam.position.copy(f.pos).setY(f.pos.y + 1.7);
      } else {
        const n = h.n.clone().setY(0).normalize();
        cam.position.copy(h.p).addScaledVector(n, near).setY(h.p.y + 1.0);
      }
      cam.lookAt(h.p);
      cam.updateMatrixWorld();
      g.post.render(1 / 30);
    }, { mode, near: NEAR });
    await page.waitForTimeout(150);
    writeFileSync(`${OUT}/cliff-${VIEW}-w${W}-${Q}-${TAG}-t${at}-${mode}.png`, await page.screenshot({ type: 'png', timeout: 900000 }));
  }
  console.log(JSON.stringify({ at, ...r, cliff: found }));
}
console.log(JSON.stringify({ errors }));
await browser.close();
