// World round 31: stills from a staged run through chosen sections (as tools/premium-hunt.mjs stages a
// round), at given seconds into the run. For the cliffs: a gorge and a cliff section in frame.
//   CHROME=... URL=http://localhost:5194 node review/world31/runshots.mjs --view desktop --q medium --w 3 \
//     --sections gorge,cliff,gorge --at 2,4,6 --out dir --tag before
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
const AT = arg('at', '2,4,6').split(',').map(Number);
const FPS = 30;
// --pick x,y;x,y (0..1 of the frame): the mesh and material under each point, and the kit piece it came from.
const PICK = arg('pick', '').split(';').filter(Boolean).map((p) => p.split(',').map(Number));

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
  if (sections[0] !== 'none') g.track.forceNext = [...sections];
  g.newWorld('setup');
  await g.toSetup();
  g.debugStep(1);
  window.__THREE = await import('/node_modules/three/build/three.module.js');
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
}, SECTIONS);
let t = 1.1;
const log = [];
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
  const file = `${OUT}/run-${VIEW}-w${W}-${Q}-${TAG}-t${at}.png`;
  writeFileSync(file, await page.screenshot({ type: 'png', timeout: 900000 }));
  log.push({ at, file, ...r });
  console.log(JSON.stringify(log[log.length - 1]));
  if (PICK.length)
    console.log(JSON.stringify(await page.evaluate((pts) => {
      const g = window.__game;
      const rc = new window.__THREE.Raycaster();
      const inst = g.track.sectionAt?.(g.s);
      return pts.map(([x, y]) => {
        rc.setFromCamera(new window.__THREE.Vector2(x * 2 - 1, 1 - y * 2), g.rig.camera);
        const h = rc.intersectObject(g.scene, true).filter((q) => q.object.visible && q.object.isMesh)[0];
        if (!h) return 'sky';
        // The kit piece: the placement of the section's layout nearest the hit, by its bounds.
        let sec = h.object;
        while (sec && !g.track.sections.some((q) => q.root === sec)) sec = sec.parent;
        const S = g.track.sections.find((q) => q.root === sec);
        const T = window.__THREE;
        const props = (S?.layout?.props ?? S?.variant?.layout?.props ?? []).filter((pl) => g.kit.matOf.get(pl.piece) === h.object.material.name).map((pl) => {
          const bb = g.kit.geo.get(pl.piece).boundingBox.clone().applyMatrix4(pl.m).applyMatrix4(sec.matrixWorld);
          return [pl.piece, +bb.distanceToPoint(h.point).toFixed(2), +bb.getSize(new T.Vector3()).length().toFixed(1)];
        }).sort((a, b) => a[1] - b[1] || a[2] - b[2]).slice(0, 4);
        return { mesh: h.object.name, d: +h.distance.toFixed(1), n: h.face.normal.toArray().map((v) => +v.toFixed(2)), props, keys: S ? undefined : Object.keys(g.track.sections[0]).join() };
      });
    }, PICK)));
}
console.log(JSON.stringify({ errors }));
await browser.close();
