// Motion audit (clarity, round 15): films canonical sequences frame by frame (1280×720, 30 fps, time
// stepped) and checks the runner's motion and the camera against natural limits. For every frame it reads
// the skeleton (every bone's local rotation, key world positions), the runner's ground and heading, and
// the camera, then flags:
//   joint      a joint outside its natural range (relative to the bind pose: swing and twist per joint;
//              knees and elbows as hinges: no reverse bend, little side bend or twist)
//   slide      a planted foot sliding over the ground (or sinking through it)
//   pop        a velocity discontinuity: a joint snapping (angular velocity spike), the hips or a hand,
//              foot or head jumping relative to the body, or the runner's ground position jumping
//   frozen     airborne frames with (almost) no limb motion — a held pose in mid-air; or a statue: the
//              whole body still while the runner travels
//   framing    the runner (head, hips, hands, feet) leaving the frame or the safe band, or too small
//   camera     a camera angular-velocity spike or snap, or a position jerk
// Flagged frames are drawn and kept; a contact sheet per sequence and a report (markdown + JSON) go to
// --out. With --compare <old flags.json> it also writes the delta (new / gone flags by frame).
//
// The sequences drive the game the way the controller does (toSetup, lead, the round clock, cashout(id),
// crash(mult, id)), on the game's virtual clock: the demo round server runs on the wall clock in a
// worker, which software rendering cannot keep at 30 fps.
//
//   URL=http://localhost:5180 node tools/motion-audit.mjs [--seq start,log,...] [--out review/motion/base]
//       [--w 7] [--q high] [--shots 14] [--compare review/motion/old/flags.json] [--strip slide,vault [--keep]]
//
// Sequences: start, log, beam (lintel slide), pillar (vault), blocks (slabs: leaps), each of those four
// again at the sprint's and the dash's tier (log5 … blocks20: the run-outs keyed on those strides), corner,
// cash1.5, cash5, cash20, cash60, fall_start, and each crash variant: chasm0/1, gate0/1, rock0/1/2,
// pillar0/1, trip0, ledge0 (a kind the build does not have yet is staged as whatever the game falls back to).
// A crash name may carry a multiplier (ledge0@5: at 5x, not 3x); run1, run5, run20, run60 film a plain stretch of run there;
// win<from>-<to> films any frames of a plain run (the corners it cuts in world --w).
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import * as THREE from 'three';
import sharp from 'sharp';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const URL = process.env.URL ?? 'http://localhost:5180';
const OUT = arg('out', 'review/motion/base');
const WORLD = arg('w', '7');
const Q = arg('q', 'high');
const MAX_SHOTS = +arg('shots', 18);
const COMPARE = arg('compare', '');
// --strip <clips>: an eye-check strip per sequence: every frame from the first that plays one of these clips
// (comma-separated, e.g. slide,vault) to 4 frames after the last is drawn and laid out in order, numbered,
// as strip-<sequence>.png (frames under --out/strip, deleted once the strip is made unless --keep).
const STRIP = new Set(arg('strip', '').split(',').filter(Boolean));
const KEEP = process.argv.includes('--keep');
// --tail <n>: frames drawn after the last frame that plays one of the --strip clips (default 4; 8 shows a move's hand-back fade whole).
const TAIL = +arg('tail', 4);
// --strip-every <n>: draw every nth strip frame only (a long clip reviewed at a lower rate; the flags still see every frame).
const STRIP_EVERY = +arg('strip-every', 1);
// --strip-at a-b[:n],...: frame windows drawn into the strip whatever clip plays (every nth frame; default 1): one long
// film (cash60) then shows the start, the run at each tier and the escape in one strip.
const STRIP_AT = arg('strip-at', '')
  .split(',')
  .filter(Boolean)
  .map((w) => {
    const [r, n] = w.split(':');
    const [a, b] = r.split('-').map(Number);
    return [a, b, Number(n ?? 1)];
  });
// --side: each strip frame drawn again in profile, from 5 m to his right (what stands between is cut by the near plane),
// as strip-side-<sequence>.png: the same frames as the chase strip's, for judging the gait, the jumps and the contacts.
const SIDE = process.argv.includes('--side');
// --reanalyse: no filming; recompute the flags from the raw samples a previous run saved in --out.
const REANALYSE = process.argv.includes('--reanalyse');
const FPS = 30;
/** The water's surface (src/world/water.ts WATER_Y). */
const WATER_Y = -2.2;
// --size WxH: the viewport (default 1280x720). The strips crop the same part of the frame, scaled, so a half-size
// film (640x360) gives the same tiles at a quarter of SwiftShader's cost.
const [W, H] = arg('size', '1280x720').split('x').map(Number);
mkdirSync(`${OUT}/frames`, { recursive: true });

// ------------------------------------------------------------------ sequences
const LEAD_MS = 1100;
/** Frames of run from the start of the run to a multiplier (the round clock: mult = e^(0.000063·ms)). */
const runFrames = (m) => Math.round((Math.log(m) / 0.000063 / 1000) * FPS);
const LEAD_F = Math.round((LEAD_MS / 1000) * FPS);
/** Each: events by frame, the measured window [from, to]. Lead is at frame 30 unless said otherwise. */
function seq(name) {
  const L = 30;
  const runAt = L + LEAD_F;
  if (name === 'start') return { name, events: [[45, 'lead']], from: 0, to: 45 + LEAD_F + 150 };
  if (['log', 'beam', 'pillar', 'blocks'].includes(name))
    return { name, events: [[L, 'lead'], [runAt + 90, `obstacle:${name}`]], from: runAt + 15, to: runAt + 300 };
  // The obstacles at a higher tier (x5: the sprint, x20: the dash), set off once the run gets there.
  const mo = /^(log|beam|pillar|blocks)(5|20)$/.exec(name);
  if (mo) {
    const at = runAt + runFrames(Number(mo[2]));
    return { name, events: [[L, 'lead'], [at, `obstacle:${mo[1]}`]], from: at - 75, to: at + 210 };
  }
  if (name === 'corner')
    return { name, sections: ['corridor', 'turnL', 'corridor', 'corridor', 'turnR', 'corridor', 'corridor'], events: [[L, 'lead']], from: runAt + 15, to: runAt + 300 };
  // (Any window of a plain run, by frame: win990-1060. With --w: a corner the run cuts, at whatever tier it comes.)
  const mw = /^win(\d+)-(\d+)$/.exec(name);
  if (mw) return { name, events: [[L, 'lead']], from: Number(mw[1]), to: Number(mw[2]) };
  if (name.startsWith('cash')) {
    const m = Number(name.slice(4));
    const at = runAt + runFrames(m === 60 ? 62 : m);
    return { name, events: [[L, 'lead'], [at, 'cashout']], from: at - 90, to: at + 240 };
  }
  if (name === 'fall_start') return { name, events: [[L, 'lead'], [L + 15, 'crash:start']], from: L - 10, to: L + 240 };
  // (A plain stretch of run at a multiplier: run1, run5, run20, run60.)
  const mr = /^run([\d.]+)$/.exec(name);
  if (mr) {
    const at = runAt + runFrames(Number(mr[1]));
    return { name, events: [[L, 'lead']], from: Math.max(at - 30, runAt + 15), to: Math.max(at, runAt + 45) + 60 };
  }
  // (A crash at another multiplier than 3: ledge0@5 — the ledge stages only where the course allows it.)
  const m = /^(chasm|gate|rock|pillar|trip|ledge)(\d)(?:@([\d.]+))?$/.exec(name);
  if (m) {
    const at = runAt + runFrames(m[3] ? Number(m[3]) : 3);
    return { name, events: [[L, 'lead'], [at, `crash:${m[1] === 'rock' ? 'rockfall' : m[1]}:${m[2]}`]], from: at - 60, to: at + 210 };
  }
  throw new Error(`unknown sequence ${name}`);
}
const ALL = ['start', 'log', 'beam', 'pillar', 'blocks', 'log5', 'beam5', 'pillar5', 'blocks5', 'log20', 'beam20', 'pillar20', 'blocks20', 'corner', 'cash1.5', 'cash5', 'cash20', 'cash60', 'fall_start', 'chasm0', 'chasm1', 'gate0', 'gate1', 'rock0', 'rock1', 'rock2', 'pillar0', 'pillar1', 'trip0', 'ledge0'];
const SEQS = (arg('seq', '') || ALL.join(',')).split(',').filter(Boolean);

// ------------------------------------------------------------------ limits (degrees, from the bind pose)
// swing: the bone's direction leaving its bind direction; twist: about its own axis.
// hinge: flexion range [min, max] (negative = reverse bend), side: sideways bend.
const LIMITS = {
  spine: { swing: 45, twist: 40 },
  chest: { swing: 45, twist: 45 },
  neck: { swing: 50, twist: 60 },
  head: { swing: 55, twist: 70 },
  shoulderL: { swing: 40, twist: 45 },
  shoulderR: { swing: 40, twist: 45 },
  upper_armL: { swing: 178, twist: 110 },
  upper_armR: { swing: 178, twist: 110 },
  forearmL: { hinge: [-12, 160], side: 30, twist: 110 },
  forearmR: { hinge: [-12, 160], side: 30, twist: 110 },
  handL: { swing: 85, twist: 60 },
  handR: { swing: 85, twist: 60 },
  thighL: { swing: 135, twist: 55 },
  thighR: { swing: 135, twist: 55 },
  shinL: { hinge: [-10, 160], side: 20, twist: 35 },
  shinR: { hinge: [-10, 160], side: 20, twist: 35 },
  footL: { swing: 60, twist: 35 },
  footR: { swing: 60, twist: 35 },
  toeL: { swing: 70, twist: 30 },
  toeR: { swing: 70, twist: 30 },
};
const LIMB = ['thighL', 'thighR', 'shinL', 'shinR', 'upper_armL', 'upper_armR', 'forearmL', 'forearmR', 'footL', 'footR'];
const POP_JOINTS = Object.keys(LIMITS);
const KEYS = ['hips', 'head', 'handL', 'handR', 'footL', 'footR', 'toeL', 'toeR'];
const TH = {
  // A pop is a one-frame discontinuity: this frame's step is spike× both neighbours' and above a floor.
  // (A sprint's foot strike reaches ~35 cm/frame² and ~50°/frame every stride: acceleration alone
  // cannot tell a snap from a stride.)
  spike: 3,
  popOmega: 25, // °/frame floor for a joint snap
  // Judder: J = mean |ω_t − (ω_t−1 + ω_t+1)/2| / mean ω over the plain run. Judged as the excess over
  // the same joint's curve low-passed at the 4th stride harmonic (J has a curve-dependent floor: ~0.2
  // for a joint that swings once a stride, ~0.5 for one that bends twice).
  judder: 0.1,
  flip: 90, // °/frame: a flip whatever the neighbours
  popStep: 0.04, // m/frame floor for a hand, foot or head jump (relative to the ground frame)
  hipsAccel: 0.1, // m/frame² of the hips relative to the ground frame
  groundAccel: 0.12, // the runner's ground position
  slide: 0.025, // m/frame horizontal, foot planted on both frames
  sink: 0.05, // m below the planted height
  plantH: 0.02, // m above the lowest height seen = planted (and still vertically: plantVy)
  plantVy: 0.01,
  airH: 0.1,
  frozenLimb: 1.2, // °/frame mean over the limbs
  frozenRun: 4, // frames
  statueBody: 0.4,
  statueRun: 6,
  camOmega: 12, // °/frame
  camSnap: 6, // °/frame² change of angular velocity
  camJerk: 0.25, // m/frame²
};

// ------------------------------------------------------------------ in-page helper
const HELPER = () => {
  const g = window.__game;
  const V = g.runner.root.position.constructor;
  const Q4 = g.runner.root.quaternion.constructor;
  const M4 = g.runner.root.matrixWorld.constructor;
  let skin = null;
  g.runner.body.traverse((o) => {
    if (o.isSkinnedMesh && !skin) skin = o;
  });
  const bones = skin.skeleton.bones;
  const names = bones.map((b) => b.name);
  const byName = Object.fromEntries(bones.map((b) => [b.name, b]));
  // Bind local rotations, from the skeleton's inverse bind matrices.
  const bindWorld = skin.skeleton.boneInverses.map((m) => new M4().copy(m).invert());
  const bindLocal = bones.map((b, i) => {
    const p = bones.indexOf(b.parent);
    const m = p >= 0 ? new M4().copy(bindWorld[p]).invert().multiply(bindWorld[i]) : bindWorld[i].clone();
    const pos = new V(), q = new Q4(), s = new V();
    m.decompose(pos, q, s);
    return q;
  });
  const r6 = (x) => Math.round(x * 1e5) / 1e5;
  const v3 = (v) => [r6(v.x), r6(v.y), r6(v.z)];
  const tmp = new V();
  const fwd = () => new V(0, 0, -1).applyQuaternion(g.runner.root.getWorldQuaternion(new Q4())).normalize();
  // Hinge direction, in the bind pose: +X flexes if it moves the foot back (knee) or the hand forward (elbow).
  function hingeSigns() {
    const saved = bones.map((b) => b.quaternion.clone());
    bones.forEach((b, i) => b.quaternion.copy(bindLocal[i]));
    g.runner.root.updateMatrixWorld(true);
    const f = fwd();
    const out = {};
    for (const [joint, end, want] of [['shinL', 'footL', -1], ['shinR', 'footR', -1], ['forearmL', 'handL', 1], ['forearmR', 'handR', 1]]) {
      const j = byName[joint];
      if (!j) continue;
      const p0 = byName[end].getWorldPosition(new V());
      const q0 = j.quaternion.clone();
      j.quaternion.multiply(new Q4().setFromAxisAngle(new V(1, 0, 0), 0.2));
      g.runner.root.updateMatrixWorld(true);
      const p1 = byName[end].getWorldPosition(new V());
      j.quaternion.copy(q0);
      g.runner.root.updateMatrixWorld(true);
      const d = p1.sub(p0).dot(f);
      out[joint] = Math.sign(d) === want ? 1 : -1;
    }
    bones.forEach((b, i) => b.quaternion.copy(saved[i]));
    g.runner.root.updateMatrixWorld(true);
    return out;
  }
  // The heel and the ball on the sole, in each foot bone's frame (from the bind pose, where the soles are flat).
  const sole = Object.fromEntries(['L', 'R'].map((s) => {
    const i = names.indexOf(`foot${s}`), t = names.indexOf(`toe${s}`);
    const A = new V().setFromMatrixPosition(bindWorld[i]);
    const d = new V().setFromMatrixPosition(bindWorld[t]).sub(A).setY(0).normalize();
    const inv = new M4().copy(bindWorld[i]).invert();
    return [s, [-0.07, 0.12].map((x) => A.clone().addScaledVector(d, x).add(new V(0, -0.1, 0)).applyMatrix4(inv))];
  }));
  function sample(f) {
    g.runner.root.updateMatrixWorld(true);
    const cam = g.rig.camera;
    cam.updateMatrixWorld();
    const wp = {};
    for (const n of ['hips', 'head', 'handL', 'handR', 'footL', 'footR', 'toeL', 'toeR']) wp[n] = byName[n] ? v3(byName[n].getWorldPosition(tmp)) : null;
    const ndc = {};
    for (const n of ['head', 'hips', 'handL', 'handR', 'footL', 'footR']) {
      if (!byName[n]) continue;
      const p = byName[n].getWorldPosition(new V()).project(cam);
      ndc[n] = [r6(p.x), r6(p.y), r6(p.z)];
    }
    const r = g.rig;
    return {
      f,
      stage: g.stage,
      clip: g.runner.current,
      // (The playing clip's own time, s: where in a move a frame falls.)
      ct: r6(g.runner.actions?.get(g.runner.current)?.time ?? -1),
      // (The mixer's weights over 0.01, each clip's time, and the stride's phase: what the frame is a blend of.)
      mix: g.runner.mixer ? Object.fromEntries(g.runner.mixer._actions.filter((a) => a.getEffectiveWeight() > 0.01).map((a) => [a.getClip().name, [r6(a.getEffectiveWeight()), r6(a.time)]])) : null,
      ph: r6(g.runner.phase ?? -1),
      mult: r6(g.live.mult),
      speed: r6(g.speed ?? 0),
      grp: v3(g.runner.root.getWorldPosition(tmp)),
      fwd: v3(fwd()),
      q: bones.map((b) => [r6(b.quaternion.x), r6(b.quaternion.y), r6(b.quaternion.z), r6(b.quaternion.w)]),
      wp,
      cam: { p: v3(cam.getWorldPosition(tmp)), q: (() => { const q = cam.getWorldQuaternion(new Q4()); return [q.x, q.y, q.z, q.w].map(r6); })(), mode: r.mode },
      sole: Object.fromEntries(['L', 'R'].map((s) => [`foot${s}`, sole[s].map((v) => v3(tmp.copy(v).applyMatrix4(byName[`foot${s}`].matrixWorld)))])),
      ndc,
      vis: g.runner.root.visible,
      band: [r6(-1 + 2 * (r.insetBottom ?? 0)), r6(1 - 2 * (r.insetTop ?? 0))],
    };
  }
  window.__ma = {
    names,
    bindLocal: bindLocal.map((q) => [q.x, q.y, q.z, q.w]),
    hingeSigns,
    sample,
    step() {
      g.virtualNow += 1000 / 30;
      g.frame(1 / 30, false);
    },
    draw() {
      g.post.render(1 / 30);
    },
    drawSide() {
      const cam = g.rig.camera;
      const keep = { p: cam.position.clone(), q: cam.quaternion.clone(), fov: cam.fov, near: cam.near };
      const at = g.runner.root.getWorldPosition(new V());
      const f = fwd();
      const right = new V(-f.z, 0, f.x);
      cam.position.copy(at).addScaledVector(right, 5.2).add(new V(0, 1.0, 0));
      cam.fov = 35;
      cam.near = 4.0;
      cam.lookAt(at.x, at.y + 0.95, at.z);
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld(true);
      g.post.render(1 / 30);
      cam.position.copy(keep.p);
      cam.quaternion.copy(keep.q);
      cam.fov = keep.fov;
      cam.near = keep.near;
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld(true);
    },
  };
  return { names, bindLocal: window.__ma.bindLocal };
};

// ------------------------------------------------------------------ metrics (node)
const D = 180 / Math.PI;
const quat = (a) => new THREE.Quaternion(a[0], a[1], a[2], a[3]);
/** Swing (vector: x and z components of axis·angle, degrees) and twist (about local Y, degrees). */
function swingTwist(q) {
  if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w);
  const tw = new THREE.Quaternion(0, q.y, 0, q.w);
  const tl = tw.length();
  let twist = 0;
  if (tl > 1e-9) {
    tw.set(0, q.y / tl, 0, q.w / tl);
    twist = 2 * Math.atan2(tw.y, tw.w) * D;
    if (twist > 180) twist -= 360;
    if (twist < -180) twist += 360;
  } else tw.identity();
  const sw = q.clone().multiply(tw.clone().invert());
  if (sw.w < 0) sw.set(-sw.x, -sw.y, -sw.z, -sw.w);
  const ang = 2 * Math.acos(Math.min(1, sw.w)) * D;
  const s = Math.sqrt(Math.max(1e-12, 1 - sw.w * sw.w));
  return { swing: ang, sx: (sw.x / s) * ang, sz: (sw.z / s) * ang, twist };
}
const angle = (a, b) => {
  const d = Math.abs(a.dot(b));
  return 2 * Math.acos(Math.min(1, d)) * D;
};
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (v) => Math.hypot(v[0], v[1], v[2]);
const acc = (a, b, c) => len([a[0] - 2 * b[0] + c[0], a[1] - 2 * b[1] + c[1], a[2] - 2 * b[2] + c[2]]);

function analyse(name, frames, meta, signs, opts = {}) {
  const idx = Object.fromEntries(meta.names.map((n, i) => [n, i]));
  const bind = meta.bindLocal.map(quat);
  const flags = [];
  const flag = (f, type, what, value, detail) => flags.push({ seq: name, f: f.f, type, what, value: +value.toFixed(3), detail, stage: f.stage, clip: f.clip });
  // Planted height per foot: the lowest height above the ground seen (relative to the runner's ground).
  const footH = (f, n) => (f.wp[n] ? f.wp[n][1] - f.grp[1] : null);
  const low = {};
  for (const n of ['footL', 'footR']) low[n] = opts.low?.[n] ?? Math.min(...frames.map((f) => footH(f, n) ?? 9).filter((x) => x > -0.5));
  const rel = (f, n) => (f.wp[n] ? sub(f.wp[n], f.grp) : null);
  let frozenRun = 0, statueRun = 0;
  let camOmegaPrev = null;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const p = frames[i - 1];
    const pp = frames[i - 2];
    // Joint limits.
    for (const [j, L] of Object.entries(LIMITS)) {
      const k = idx[j];
      if (k === undefined) continue;
      const d = bind[k].clone().invert().multiply(quat(f.q[k]));
      const st = swingTwist(d);
      if (L.hinge) {
        const flex = (signs[j] ?? 1) * st.sx;
        if (flex < L.hinge[0]) flag(f, 'joint', `${j} reverse bend`, flex, `${flex.toFixed(0)}° (limit ${L.hinge[0]}°)`);
        if (flex > L.hinge[1]) flag(f, 'joint', `${j} over-flexed`, flex, `${flex.toFixed(0)}° (limit ${L.hinge[1]}°)`);
        if (Math.abs(st.sz) > L.side) flag(f, 'joint', `${j} side bend`, Math.abs(st.sz), `${st.sz.toFixed(0)}° (limit ${L.side}°)`);
      } else if (st.swing > L.swing) flag(f, 'joint', `${j} swing`, st.swing, `${st.swing.toFixed(0)}° (limit ${L.swing}°)`);
      if (Math.abs(st.twist) > L.twist) flag(f, 'joint', `${j} twist`, Math.abs(st.twist), `${st.twist.toFixed(0)}° (limit ${L.twist}°)`);
    }
    {
      const tn = ['neck', 'head'].map((j) => (idx[j] === undefined ? 0 : swingTwist(bind[idx[j]].clone().invert().multiply(quat(f.q[idx[j]]))).twist)).reduce((a, b) => a + b, 0);
      if (Math.abs(tn) > 100) flag(f, 'joint', 'neck+head twist', Math.abs(tn), `${tn.toFixed(0)}° (limit 100°)`);
    }
    if (!p) continue;
    // Angular velocity per joint (°/frame) and pops (one-frame spikes; needs the next frame).
    const n = frames[i + 1];
    let limbSum = 0, limbN = 0, bodySum = 0, bodyN = 0;
    for (const j of POP_JOINTS) {
      const k = idx[j];
      if (k === undefined) continue;
      const w = angle(quat(f.q[k]), quat(p.q[k]));
      if (LIMB.includes(j)) ((limbSum += w), limbN++);
      bodySum += w;
      bodyN++;
      if (w > TH.flip) flag(f, 'pop', `${j} flips`, w, `${w.toFixed(0)}°/frame`);
      else if (n && pp) {
        const wb = angle(quat(p.q[k]), quat(pp.q[k]));
        const wa = angle(quat(n.q[k]), quat(f.q[k]));
        if (w > TH.popOmega && w > TH.spike * Math.max(wb, wa, 2)) flag(f, 'pop', `${j} snaps`, w, `${w.toFixed(0)}°/frame between ${wb.toFixed(0)}° and ${wa.toFixed(0)}°`);
      }
    }
    if (pp) {
      for (const nm of ['head', 'handL', 'handR', 'footL', 'footR']) {
        const a = rel(f, nm), b = rel(p, nm), c = rel(pp, nm), d = n && rel(n, nm);
        if (!a || !b || !c || !d) continue;
        const st = len(sub(a, b)), sb = len(sub(b, c)), sa = len(sub(d, a));
        if (st > TH.popStep && st > TH.spike * Math.max(sb, sa, 0.005)) flag(f, 'pop', `${nm} jumps`, st, `${(st * 100).toFixed(0)} cm in one frame between ${(sb * 100).toFixed(0)} and ${(sa * 100).toFixed(0)} cm`);
      }
      const ha = acc(rel(f, 'hips'), rel(p, 'hips'), rel(pp, 'hips'));
      if (ha > TH.hipsAccel) flag(f, 'pop', 'hips jump', ha, `${(ha * 100).toFixed(0)} cm/frame² relative to the ground`);
      const ga = acc(f.grp, p.grp, pp.grp);
      if (ga > TH.groundAccel) flag(f, 'pop', 'runner ground jumps', ga, `${(ga * 100).toFixed(0)} cm/frame²`);
    }
    // Feet: slide while planted, sinking.
    let air = true;
    for (const n of ['footL', 'footR']) {
      const h = footH(f, n), hp = footH(p, n);
      if (h === null || hp === null) continue;
      if (h > low[n] + TH.airH) continue;
      air = false;
      // (Anim round 9: a foot bears nothing while he slides along the stone on his hip: with the hips on the floor
      // the folded leg's instep drags with him, as it should. The rise from it is judged as any stance.)
      const lying = f.wp.hips && f.wp.hips[1] - f.grp[1] < 0.3;
      const planted = !lying && h < low[n] + TH.plantH && hp < low[n] + TH.plantH && Math.abs(h - hp) < TH.plantVy;
      if (planted && (f.stage === 'run' || f.stage === 'lead' || f.stage === 'setup' || f.stage === 'cashout')) {
        // (Anim round 10: the sole's own travel, the heel's or the ball's, whichever stands: the ankle goes forward
        // 3 cm a frame over a planted heel as the foot comes flat, and that is a step, not a skid.)
        const go = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
        const d = f.sole ? Math.min(...f.sole[n].map((v, q) => go(v, p.sole[n][q]))) : go(f.wp[n], p.wp[n]);
        if (d > TH.slide) flag(f, 'slide', `${n} slides`, d, `${(d * 100).toFixed(1)} cm/frame while planted`);
      }
      if ((f.stage === 'run' || f.stage === 'setup') && h < low[n] - TH.sink) flag(f, 'slide', `${n} sinks`, low[n] - h, `${((low[n] - h) * 100).toFixed(0)} cm below the floor`);
    }
    // (Crash round 6: a body lying, sitting or kneeling on the floor is not in the air whatever its feet
    // do: the feet of a man lying face down, on his back or kneeling with his feet flat behind him stand
    // 10-15 cm over their lowest — the toes, a hand, the head or the hips on the floor say he is down.
    // Points well below the floor, a body dropping into a gap, do not count.)
    if (air) {
      for (const nm of ['toeL', 'toeR', 'handL', 'handR', 'head', 'hips']) {
        const w = f.wp[nm];
        if (!w) continue;
        const hh = w[1] - f.grp[1];
        if (hh > -0.05 && hh < (nm === 'hips' ? 0.3 : 0.12)) {
          air = false;
          break;
        }
      }
    }
    // Frozen in the air; statue while travelling.
    const limb = limbN ? limbSum / limbN : 0;
    const body = bodyN ? bodySum / bodyN : 0;
    if (air && limb < TH.frozenLimb) frozenRun++;
    else frozenRun = 0;
    if (frozenRun >= TH.frozenRun) flag(f, 'frozen', 'airborne, limbs still', limb, `${limb.toFixed(2)}°/frame mean limb motion, ${frozenRun} frames in the air`);
    const travel = Math.hypot(f.grp[0] - p.grp[0], f.grp[2] - p.grp[2]) * FPS;
    if (body < TH.statueBody && travel > 2) statueRun++;
    else statueRun = 0;
    if (statueRun >= TH.statueRun) flag(f, 'frozen', 'statue while travelling', body, `${body.toFixed(2)}°/frame body motion at ${travel.toFixed(1)} m/s`);
    // Framing.
    {
      // (Crash round 6: a body gone under the water — hidden, or a point below the surface — cannot be
      // clipped by the frame's edge.)
      const pts = f.vis === false ? [] : Object.entries(f.ndc).filter(([k, v]) => v[2] < 1 && !(f.stage === 'crash' && f.wp[k] && f.wp[k][1] < WATER_Y - 0.05));
      const out = pts.filter(([, v]) => Math.abs(v[0]) > 0.98 || v[1] < -0.98 || v[1] > 0.98).map(([k]) => k);
      const vis = pts.filter(([, v]) => Math.abs(v[0]) <= 1 && Math.abs(v[1]) <= 1).length;
      if (vis === 0 && f.stage !== 'crash') flag(f, 'framing', 'runner out of frame', 1, 'no body point in the frame');
      else if (out.length) flag(f, 'framing', 'runner clipped', out.length, `${out.join(', ')} at the frame edge`);
      const hd = f.ndc.head, ft = f.ndc.footL && f.ndc.footR ? (f.ndc.footL[1] < f.ndc.footR[1] ? f.ndc.footL : f.ndc.footR) : null;
      if (hd && ft && hd[2] < 1 && f.stage !== 'crash') {
        const hgt = hd[1] - ft[1];
        if (hgt < 0.12) flag(f, 'framing', 'runner tiny', hgt, `${(hgt * 50).toFixed(0)} % of the frame height`);
      }
    }
    // Camera.
    {
      const w = angle(quat(f.cam.q), quat(p.cam.q));
      if (w > TH.camOmega) flag(f, 'camera', 'fast turn', w, `${w.toFixed(1)}°/frame`);
      if (camOmegaPrev !== null && Math.abs(w - camOmegaPrev) > TH.camSnap) flag(f, 'camera', 'snap', Math.abs(w - camOmegaPrev), `angular velocity ${camOmegaPrev.toFixed(1)} → ${w.toFixed(1)}°/frame`);
      camOmegaPrev = w;
      if (pp) {
        const j = acc(f.cam.p, p.cam.p, pp.cam.p);
        if (j > TH.camJerk) flag(f, 'camera', 'position jerk', j, `${(j * 100).toFixed(0)} cm/frame²`);
      }
    }
  }
  // Judder per joint over the longest stretch of plain run (clip 'run', stage 'run'). J alone has a floor
  // that depends on the curve: a smooth joint that bends twice per stride (knee, ankle, toe) already
  // reads ~0.5, one that swings once (thigh) ~0.2. So the joint's own curve is low-passed at the 4th
  // stride harmonic (zero phase, on the even extension), J is measured on both, and the excess
  // J − J_lp is what is judged: zig-zag that the motion itself does not explain.
  const judder = {};
  {
    let best = [0, -1], st = -1;
    for (let i = 0; i <= frames.length; i++) {
      const ok = i < frames.length && frames[i].clip === 'run' && frames[i].stage === 'run';
      if (ok && st < 0) st = i;
      if (!ok && st >= 0) {
        if (i - st > best[1] - best[0] + 1) best = [st, i - 1];
        st = -1;
      }
    }
    const seg = best[1] - best[0] + 1 >= 40 ? frames.slice(best[0], best[1] + 1) : [];
    if (seg.length) {
      const N = seg.length;
      // Stride frequency (cycles/frame) from the left foot's height: the strongest component
      // between 1 and 3.5 strides per second.
      const hz = seg.map((f) => (f.wp.footL ? f.wp.footL[1] - f.grp[1] : 0));
      const mh = hz.reduce((x, y) => x + y, 0) / N;
      let fs = 0, pw = -1;
      for (let k = 1; k < N / 2; k++) {
        const fr = k / N;
        if (fr * FPS < 1 || fr * FPS > 3.5) continue;
        let re = 0, im = 0;
        for (let t = 0; t < N; t++) {
          re += (hz[t] - mh) * Math.cos(2 * Math.PI * k * t / N);
          im -= (hz[t] - mh) * Math.sin(2 * Math.PI * k * t / N);
        }
        if (re * re + im * im > pw) ((pw = re * re + im * im), (fs = fr));
      }
      const cut = 4 * fs; // cycles per frame
      const lowpass = (x) => {
        // Even extension (no jump at the ends), DFT, keep |f| <= cut, inverse.
        const e = x.concat(x.slice().reverse());
        const M = e.length;
        const K = Math.floor(cut * M);
        const out = new Array(M).fill(0);
        for (let k = 0; k <= K; k++) {
          let re = 0, im = 0;
          for (let t = 0; t < M; t++) {
            re += e[t] * Math.cos(2 * Math.PI * k * t / M);
            im -= e[t] * Math.sin(2 * Math.PI * k * t / M);
          }
          const w = k === 0 ? 1 : 2;
          for (let t = 0; t < M; t++) out[t] += (w / M) * (re * Math.cos(2 * Math.PI * k * t / M) - im * Math.sin(2 * Math.PI * k * t / M));
        }
        return out.slice(0, x.length);
      };
      const Jof = (qs) => {
        const w = [];
        for (let i = 1; i < qs.length; i++) w.push(angle(qs[i], qs[i - 1]));
        let num = 0, den = 0, n = 0;
        const per = [];
        for (let i = 1; i < w.length - 1; i++) {
          const e = Math.abs(w[i] - (w[i - 1] + w[i + 1]) / 2);
          num += e;
          den += w[i];
          n++;
          per.push(e);
        }
        return { J: num / Math.max(den, n), per };
      };
      for (const j of POP_JOINTS) {
        const k = idx[j];
        if (k === undefined || fs === 0) continue;
        const qs = seg.map((f) => quat(f.q[k]));
        // Rotation vectors about the segment's mean rotation (small enough to filter linearly).
        const ref = qs[Math.floor(N / 2)].clone();
        const rv = qs.map((q) => {
          const d = ref.clone().invert().multiply(q);
          if (d.w < 0) d.set(-d.x, -d.y, -d.z, -d.w);
          const ang = 2 * Math.acos(Math.min(1, d.w));
          const sn = Math.sqrt(Math.max(1e-12, 1 - d.w * d.w));
          return [(d.x / sn) * ang, (d.y / sn) * ang, (d.z / sn) * ang];
        });
        const lp = [0, 1, 2].map((c) => lowpass(rv.map((v) => v[c])));
        const qlp = rv.map((_, t) => {
          const v = new THREE.Vector3(lp[0][t], lp[1][t], lp[2][t]);
          const ang = v.length();
          const q = ang > 1e-9 ? new THREE.Quaternion().setFromAxisAngle(v.normalize(), ang) : new THREE.Quaternion();
          return ref.clone().multiply(q);
        });
        const A = Jof(qs), B = Jof(qlp);
        const ex = A.J - B.J;
        judder[j] = { J: +A.J.toFixed(3), Jlp: +B.J.toFixed(3), excess: +ex.toFixed(3), strideHz: +(fs * FPS).toFixed(2) };
        if (ex > TH.judder) {
          const worst = A.per.map((e, i) => [seg[i + 2].f, e - (B.per[i] ?? 0)]).sort((x, y) => y[1] - x[1]);
          const fr = frames.find((x) => x.f === worst[0][0]);
          flags.push({ seq: name, f: worst[0][0], type: 'judder', what: `${j} judders in the gait`, value: +ex.toFixed(3), detail: `J ${A.J.toFixed(2)} vs ${B.J.toFixed(2)} for its own curve low-passed at 4× stride (${(fs * FPS).toFixed(2)} Hz): excess ${ex.toFixed(2)} (limit ${TH.judder}); worst frames ${worst.slice(0, 6).map((x) => `f${x[0]}`).join(', ')}`, stage: fr.stage, clip: fr.clip });
        }
      }
    }
  }
  // In the plain run a leg joint's per-stride spikes (foot strike, toe-off) are judged by the judder
  // measure above, against the joint's own curve; as single-frame "snaps" they are the stride itself.
  // Any joint that judders is reported once as such.
  const jud = new Set(flags.filter((x) => x.type === 'judder').map((x) => x.what.split(' ')[0]));
  const leg = /^(thigh|shin|foot|toe)[LR] snaps/;
  // (Anim round 8) A move's run-in is the stride itself: its first frames are keyed on the tier's own gait
  // (runner_anim.py run_up) and it starts on a strike, so the striking leg's snap there is the run's own
  // strike, which the plain run's exemption above covers. Exempted only where it is that and no more: in the
  // move's run-in (its first frames, before the earliest takeoff at the fastest rate), within a frame of that
  // foot's touchdown, and no faster than the same joint at the plain run's own touchdowns in this sequence
  // (+10%). Anything else in a move is judged as before.
  // (Touchdowns by the stride's own planted height: the lowest the ankle gets in the plain run. A slide or a fall in the
  // sequence takes the ankle lower than any stance.)
  const touch = { L: new Set(), R: new Set() };
  for (const s of ['L', 'R']) {
    const n = `foot${s}`;
    const hs = frames.filter((f) => f.clip === 'run' && f.stage === 'run').map((f) => footH(f, n)).filter((x) => x !== null && x > -0.5);
    const base = hs.length ? Math.min(...hs) : low[n];
    let up = false;
    for (const f of frames) {
      const h = footH(f, n);
      if (h === null) continue;
      if (h > base + 0.06) up = true;
      if (up && h < base + 0.025) {
        up = false;
        for (const d of [-1, 0, 1, 2]) touch[s].add(f.f + d);
      }
    }
  }
  const ref = {};
  for (let i = 1; i < frames.length; i++) {
    const f = frames[i];
    if (f.clip !== 'run' || f.stage !== 'run') continue;
    for (const j of POP_JOINTS) {
      const side = /^(thigh|shin|foot|toe)([LR])$/.exec(j)?.[2];
      if (!side || !touch[side].has(f.f) || idx[j] === undefined) continue;
      ref[j] = Math.max(ref[j] ?? 0, angle(quat(f.q[idx[j]]), quat(frames[i - 1].q[idx[j]])));
    }
  }
  const MOVES = { jump_log: 5, leap_gap: 6, vault: 5, slide: 12, turn_cut_L: 8, turn_cut_R: 8 };
  const runIn = new Set();
  for (let i = 0, k = 0; i < frames.length; i++) {
    k = i > 0 && frames[i].clip === frames[i - 1].clip ? k + 1 : 0;
    const to = MOVES[frames[i].clip];
    if (to !== undefined && k < Math.floor(to / 1.45)) runIn.add(frames[i].f);
  }
  const strideStrike = (x) => {
    const m = /^((thigh|shin|foot|toe)([LR])) snaps/.exec(x.what);
    return x.type === 'pop' && m && runIn.has(x.f) && touch[m[3]].has(x.f) && ref[m[1]] !== undefined && x.value <= ref[m[1]] * 1.1;
  };
  const exempt = flags.filter(strideStrike).map((x) => ({ f: x.f, what: x.what, value: x.value, run: +ref[/^(\w+) /.exec(x.what)[1]].toFixed(1), clip: x.clip }));
  const kept = flags.filter((x) => !(x.type === 'pop' && x.clip === 'run' && (leg.test(x.what) || jud.has(x.what.split(' ')[0]))) && !strideStrike(x));
  kept.judder = judder;
  kept.exempt = exempt;
  return kept;
}

/** Runs of consecutive frames with the same (type, what). */
function ranges(flags) {
  const key = (x) => `${x.type}|${x.what}`;
  const by = new Map();
  for (const x of flags) {
    const k = key(x);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(x);
  }
  const out = [];
  for (const [, list] of by) {
    list.sort((a, b) => a.f - b.f);
    let cur = null;
    for (const x of list) {
      if (cur && x.f <= cur.to + 2) {
        cur.to = x.f;
        if (x.value > cur.peak.value) cur.peak = x;
        cur.n++;
      } else {
        cur = { seq: x.seq, type: x.type, what: x.what, from: x.f, to: x.f, peak: x, n: 1 };
        out.push(cur);
      }
    }
  }
  return out.sort((a, b) => a.from - b.from);
}

// ------------------------------------------------------------------ filming
const launch = () =>
  chromium.launch({
    executablePath: process.env.CHROME ?? '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
// (A browser killed under memory pressure is relaunched for the next attempt.)
let browser = REANALYSE ? null : await launch();
let lastErrors = [];
const judderBy = {};
const exemptBy = {};
const allFlags = [];
const allRanges = [];
const summary = [];
const timeline = {};
for (const name of SEQS) {
  const S = seq(name);
  // (Strip windows before the measured window widen it: those frames must be sampled to be drawn.)
  if (STRIP_AT.length) S.from = Math.min(S.from, ...STRIP_AT.map((w) => w[0]));
  if (REANALYSE) {
    if (!existsSync(`${OUT}/raw-${name}.json`)) {
      console.log(`${name.padEnd(10)} no raw samples (not filmed)`);
      summary.push({ name, frames: 0, window: [S.from, S.to], actual: {}, counts: {}, shots: 0, errors: ['not filmed'] });
      timeline[name] = [];
      continue;
    }
    const raw = JSON.parse(readFileSync(`${OUT}/raw-${name}.json`, 'utf8'));
    const flags = analyse(name, raw.frames, raw.meta, raw.signs);
    judderBy[name] = flags.judder;
    exemptBy[name] = flags.exempt;
    const rg = ranges(flags);
    allFlags.push(...flags);
    allRanges.push(...rg);
    timeline[name] = raw.timeline;
    const counts = {};
    for (const r of rg) counts[r.type] = (counts[r.type] ?? 0) + 1;
    summary.push({ ...raw.summary, counts });
    console.log(`${name.padEnd(10)} ${raw.frames.length} frames  ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'clean'}`);
    continue;
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await film(name, S);
      break;
    } catch (e) {
      console.log(`${name.padEnd(10)} attempt ${attempt} failed: ${String(e.message).split('\n')[0]}${lastErrors.length ? ` | page: ${lastErrors.slice(-4).join(' ; ')}` : ''}`);
      if (attempt === 2) {
        summary.push({ name, frames: 0, window: [S.from, S.to], actual: {}, counts: {}, shots: 0, errors: [String(e.message).split('\n')[0]] });
        timeline[name] = [];
      }
    }
  }
}

async function film(name, S) {
  if (!browser.isConnected()) {
    await browser.close().catch(() => {});
    browser = await launch();
  }
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  try {
    await filmOn(page, name, S);
  } finally {
    await page.close().catch(() => {});
  }
}

async function filmOn(page, name, S) {
  const errors = (lastErrors = []);
  page.on('pageerror', (e) => errors.push(e.message));
  // A reload mid-sequence (the helper vanishes) must say why.
  let loaded = 0;
  page.on('framenavigated', (fr) => {
    if (fr === page.mainFrame() && ++loaded > 1) errors.push(`page navigated/reloaded: ${fr.url()}`);
  });
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text().slice(0, 200)}`);
  });
  await page.goto(`${URL}/?qa&q=${Q}&w=${WORLD}`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.body.dataset.ready === '1', null, { timeout: 900000, polling: 500 });
  const meta = await page.evaluate(HELPER);
  // Deterministic run: seeded cosmetic randomness, the world from ?w, the sections forced if asked.
  await page.evaluate(
    ({ name, sections }) => {
      const g = window.__game;
      let s = 0;
      for (const c of name) s = (s * 31 + c.charCodeAt(0)) >>> 0;
      Math.random = () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      g.autoQuality = false;
      g.paused = true;
      document.querySelector('#app')?.style.setProperty('visibility', 'hidden');
      if (sections) g.track.forceNext = [...sections];
      g.newWorld('setup');
      void g.toSetup();
    },
    { name, sections: S.sections ?? null },
  );
  const signs = await page.evaluate(() => window.__ma.hingeSigns());
  const frames = [];
  const shots = [];
  const events = new Map(S.events.map(([f, e]) => [f, e]));
  const seen = new Set();
  const low = { footL: 9, footR: 9 };
  let lastCount = 0;
  const actual = {};
  const strip = [];
  let stripTail = -1;
  for (let f = 0; f <= S.to; f++) {
    const ev = events.get(f);
    if (ev) {
      const r = await page.evaluate(
        ({ ev, name }) => {
          const g = window.__game;
          const id = `motion-${name}`;
          if (ev === 'lead') {
            g.lead();
            const start = g.virtualNow + 1100;
            g.elapsed = () => g.virtualNow - start;
            return { ev };
          }
          if (ev.startsWith('obstacle:')) return { ev, ...g.debugObstacle(ev.slice(9)) };
          if (ev === 'cashout') {
            // As the controller: the settled cash-out multiplier, then the escape.
            g.live.mult = Math.floor(g.live.mult * 100) / 100;
            g.cashout(id);
            return { ev, mult: g.live.mult };
          }
          if (ev === 'crash:start') {
            g.crash(100, id);
            return { ev, kind: g.debugState.crashKind };
          }
          const [, kind, v] = ev.split(':');
          g.crash(Math.round(g.live.mult * 100), id, kind, Number(v));
          return { ev, kind: g.debugState.crashKind, clip: g.runner.current, mult: g.live.mult };
        },
        { ev, name },
      );
      // A set piece the run's own director has crowded out (a move already planned within ~1.4 s) is tried
      // again each frame for up to 3.3 s: the run's history before it depends on every move's length, so a
      // retimed move could leave the obstacle sequences at a higher tier without their obstacle.
      if (ev.startsWith('obstacle:') && !r.placed && (actual.tries ?? 0) < 100 && !events.has(f + 1)) {
        events.set(f + 1, ev);
        r.tries = (actual.tries ?? 0) + 1;
      }
      Object.assign(actual, r);
    }
    await page.evaluate(() => window.__ma.step());
    if (f < S.from) continue;
    const smp = await page.evaluate((f) => window.__ma.sample(f), f);
    frames.push(smp);
    if (STRIP.size || STRIP_AT.length) {
      if (STRIP.has(smp.clip)) stripTail = TAIL;
      const at = STRIP_AT.find(([a, b]) => f >= a && f <= b);
      if ((stripTail-- > 0 && f % STRIP_EVERY === 0) || (at && (f - at[0]) % at[2] === 0)) {
        mkdirSync(`${OUT}/strip`, { recursive: true });
        await page.evaluate(() => window.__ma.draw());
        const file = `${OUT}/strip/${name}-f${String(f).padStart(4, '0')}.jpg`;
        writeFileSync(file, await page.screenshot({ timeout: 900000, type: 'jpeg', quality: 85 }));
        let side = null;
        if (SIDE) {
          await page.evaluate(() => window.__ma.drawSide());
          side = `${OUT}/strip/${name}-f${String(f).padStart(4, '0')}-side.jpg`;
          writeFileSync(side, await page.screenshot({ timeout: 900000, type: 'jpeg', quality: 85 }));
        }
        strip.push({ f, file, side, clip: smp.clip });
      }
    }
    // Flags so far (the analysis is cheap; recomputed on the tail, with the planted height seen so far).
    for (const n of ['footL', 'footR']) if (smp.wp[n]) low[n] = Math.min(low[n], smp.wp[n][1] - smp.grp[1]);
    const tail = frames.slice(-12);
    // (A pop needs the next frame: the flags of the previous frame are final now; this frame is drawn.)
    const fl = analyse(name, tail, meta, signs, { low }).filter((x) => x.f === f - 1);
    // What to draw: a gait snap of a leg joint (or the head's bob) in the plain run is the judder,
    // drawn once per sequence; anything else once per kind per 2 s.
    const gaitNoise = (x) => x.clip === 'run' && x.type === 'pop' && (/^(thigh|shin|foot|toe)/.test(x.what) || x.what.startsWith('head jumps'));
    const keyOf = (x) => (gaitNoise(x) ? 'gait' : `${x.type}|${x.what}|${Math.floor(f / 60)}`);
    const want = fl.filter((x) => !seen.has(keyOf(x)));
    if (want.length && shots.length < MAX_SHOTS) {
      for (const x of fl) seen.add(keyOf(x));
      await page.evaluate(() => window.__ma.draw());
      const file = `${OUT}/frames/${name}-f${String(f).padStart(4, '0')}.jpg`;
      writeFileSync(file, await page.screenshot({ timeout: 900000, type: 'jpeg', quality: 85 }));
      const lab = want.map((x) => (gaitNoise(x) ? `gait judder: ${x.what} ${x.detail}` : `${x.type}: ${x.what} ${x.detail}`));
      shots.push({ f: f - 1, file, label: lab.slice(0, 3) });
    }
    if (f % 60 === 0 && frames.length !== lastCount) {
      lastCount = frames.length;
      process.stdout.write(`  ${name} f${f}/${S.to}\r`);
    }
  }
  // Full analysis over the whole window (the per-frame pass saw only a short tail).
  const flags = analyse(name, frames, meta, signs);
  judderBy[name] = flags.judder;
  exemptBy[name] = flags.exempt;
  const rg = ranges(flags);
  allFlags.push(...flags);
  allRanges.push(...rg);
  // The clip/stage timeline (for the agents reading frame numbers).
  const tl = [];
  for (const fr of frames) {
    const last = tl[tl.length - 1];
    const k = `${fr.stage}/${fr.clip}`;
    if (!last || last.k !== k) tl.push({ k, from: fr.f, to: fr.f });
    else last.to = fr.f;
  }
  timeline[name] = tl;
  // Contact sheet of the drawn frames.
  if (shots.length) {
    const tw = 426, th = 240, cols = 3;
    const rows = Math.ceil(shots.length / cols);
    const tiles = [];
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      const img = await sharp(s.file).resize(tw, th).toBuffer();
      const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      const txt = [`${name} f${s.f} (drawn f${s.f + 1})`, ...s.label].map((t, j) => `<text x="6" y="${16 + j * 14}" font-family="monospace" font-size="${j ? 11 : 13}" fill="#fff" stroke="#000" stroke-width="3" paint-order="stroke">${esc(t.slice(0, 64))}</text>`).join('');
      const svg = Buffer.from(`<svg width="${tw}" height="${th}" xmlns="http://www.w3.org/2000/svg">${txt}</svg>`);
      tiles.push({ input: await sharp(img).composite([{ input: svg }]).png().toBuffer(), left: (i % cols) * tw, top: Math.floor(i / cols) * th });
    }
    await sharp({ create: { width: tw * cols, height: th * rows, channels: 3, background: '#000' } }).composite(tiles).png().toFile(`${OUT}/sheet-${name}.png`);
  }
  // The eye-check strips: the move frame by frame, cropped to the runner's part of the chase shot (and of the side one).
  for (const view of strip.length ? (SIDE ? ['file', 'side'] : ['file']) : []) {
    const k = W / 1280;
    const cw = Math.round(640 * k), ch = Math.round(540 * k), cx = (W - cw) >> 1, cy = view === 'side' ? (H - ch) >> 1 : H - ch - Math.round(40 * k);
    const tw = 320, th = 270, cols = 8;
    const tiles = [];
    for (let i = 0; i < strip.length; i++) {
      const s = strip[i];
      const img = await sharp(s[view]).extract({ left: cx, top: cy, width: cw, height: ch }).resize(tw, th).toBuffer();
      const svg = Buffer.from(`<svg width="${tw}" height="${th}" xmlns="http://www.w3.org/2000/svg"><text x="6" y="18" font-family="monospace" font-size="14" fill="#fff" stroke="#000" stroke-width="3" paint-order="stroke">${name} f${s.f} ${s.clip}</text></svg>`);
      tiles.push({ input: await sharp(img).composite([{ input: svg }]).png().toBuffer(), left: (i % cols) * tw, top: Math.floor(i / cols) * th });
    }
    await sharp({ create: { width: tw * cols, height: th * Math.ceil(strip.length / cols), channels: 3, background: '#000' } }).composite(tiles).png().toFile(`${OUT}/strip-${view === 'side' ? 'side-' : ''}${name}.png`);
    if (!KEEP) for (const s of strip) rmSync(s[view], { force: true });
  }
  const counts = {};
  for (const r of rg) counts[r.type] = (counts[r.type] ?? 0) + 1;
  summary.push({ name, frames: frames.length, window: [S.from, S.to], actual, counts, shots: shots.length, errors });
  writeFileSync(`${OUT}/raw-${name}.json`, JSON.stringify({ frames, meta, signs, timeline: tl, summary: summary[summary.length - 1] }));
  console.log(`${name.padEnd(10)} ${frames.length} frames  ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'clean'}${errors.length ? `  page errors: ${errors.length}` : ''}`);
}
await browser?.close();

// ------------------------------------------------------------------ report
const md = [];
md.push(`# Motion audit — ${OUT}`);
md.push('');
md.push(`World ${WORLD}, quality ${Q}, ${W}×${H}, ${FPS} fps time-stepped. Frame numbers count from the sequence start (frame 0 = the world built, setup shot).`);
md.push('Each row is a run of consecutive flagged frames (same check); the peak frame and value are given. Sheets show the frame each new kind of flag was first seen.');
md.push('');
md.push('| sequence | frames | judder | joint | slide | pop | frozen | framing | camera | staged |');
md.push('|---|---|---|---|---|---|---|---|---|---|');
for (const s of summary)
  md.push(`| ${s.name} | ${s.window[0]}–${s.window[1]} | ${s.counts.judder ?? 0} | ${s.counts.joint ?? 0} | ${s.counts.slide ?? 0} | ${s.counts.pop ?? 0} | ${s.counts.frozen ?? 0} | ${s.counts.framing ?? 0} | ${s.counts.camera ?? 0} | ${Object.entries(s.actual).filter(([k]) => k !== 'ev').map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ')} |`);
md.push('');
for (const s of summary) {
  md.push(`## ${s.name}`);
  md.push('');
  md.push(`Timeline: ${timeline[s.name].map((t) => `${t.from}–${t.to} ${t.k}`).join(' · ')}`);
  const jd = judderBy[s.name] ?? {};
  if (Object.keys(jd).length)
    md.push('', `Gait judder (J / J of the joint's curve low-passed at 4× stride / excess; stride ${Object.values(jd)[0].strideHz} Hz): ${Object.entries(jd).map(([j, v]) => `${j} ${v.J.toFixed(2)}/${v.Jlp.toFixed(2)}/${v.excess >= 0 ? '+' : ''}${v.excess.toFixed(2)}`).join(', ')}`);
  const ex = exemptBy[s.name] ?? [];
  if (ex.length) md.push('', `Run-in strikes (a move's first frames on the stride, the striking leg at its touchdown, no faster than the plain run's own: not flagged): ${ex.map((x) => `f${x.f} ${x.what} ${x.value.toFixed(0)}° (run ≤ ${x.run}°, ${x.clip})`).join(', ')}`);
  md.push('');
  const rs = allRanges.filter((r) => r.seq === s.name);
  if (!rs.length) md.push('No flags.');
  else {
    md.push('| frames | check | peak | clip at peak |');
    md.push('|---|---|---|---|');
    for (const r of rs) md.push(`| ${r.from === r.to ? r.from : `${r.from}–${r.to}`} | ${r.type}: ${r.what} | f${r.peak.f}: ${r.peak.detail} | ${r.peak.stage}/${r.peak.clip} |`);
  }
  if (s.shots) md.push('', `![${s.name}](sheet-${s.name}.png)`);
  if (s.errors.length) md.push('', `Page errors: ${s.errors.join('; ')}`);
  md.push('');
}
writeFileSync(`${OUT}/report.md`, md.join('\n'));
writeFileSync(`${OUT}/flags.json`, JSON.stringify({ world: WORLD, q: Q, summary, ranges: allRanges.map((r) => ({ ...r, peak: { f: r.peak.f, value: r.peak.value, detail: r.peak.detail, clip: r.peak.clip, stage: r.peak.stage } })), thresholds: TH, limits: LIMITS }, null, 1));
console.log(`report: ${OUT}/report.md`);

// ------------------------------------------------------------------ delta
if (COMPARE && existsSync(COMPARE)) {
  const old = JSON.parse(readFileSync(COMPARE, 'utf8'));
  const k = (r) => `${r.seq}|${r.type}|${r.what}`;
  const overlap = (a, b) => a.from <= b.to + 3 && b.from <= a.to + 3;
  const newer = allRanges.filter((r) => !old.ranges.some((o) => k(o) === k(r) && overlap(o, r)));
  const gone = old.ranges.filter((o) => SEQS.includes(o.seq) && !allRanges.some((r) => k(o) === k(r) && overlap(o, r)));
  const dl = [`# Motion audit delta — ${OUT} vs ${COMPARE}`, '', `New flags: ${newer.length}. Gone: ${gone.length}.`, ''];
  dl.push('## New', '', '| sequence | frames | check | peak |', '|---|---|---|---|');
  for (const r of newer) dl.push(`| ${r.seq} | ${r.from}–${r.to} | ${r.type}: ${r.what} | f${r.peak.f}: ${r.peak.detail} (${r.peak.stage}/${r.peak.clip}) |`);
  dl.push('', '## Gone', '', '| sequence | frames | check | peak |', '|---|---|---|---|');
  for (const r of gone) dl.push(`| ${r.seq} | ${r.from}–${r.to} | ${r.type}: ${r.what} | f${r.peak.f}: ${r.peak.detail} |`);
  writeFileSync(`${OUT}/delta.md`, dl.join('\n'));
  console.log(`delta: ${OUT}/delta.md (${newer.length} new, ${gone.length} gone)`);
}
