// Performance harness (perf round 9). Headless Chromium on SwiftShader: every millisecond here is
// software rendering on a shared CPU, so compare builds RELATIVE to each other on the same machine,
// interleaved, with --repeat to show the noise. Counters (draw calls, triangles, programs compiled,
// texture uploads and memory, React commits, bytes) are deterministic and do not need repeats.
//
//   URL=http://localhost:5196 CHROME=... node tools/perf-run.mjs [--mode run] [--q low] [--view phone]
//       [--dpr 1] [--repeat 1] [--secs 60] [--every 4] [--net none|4g|slow4g] [--rounds 30] [--json out.jsonl]
//
// Modes (comma-separated, or `all`):
//   load      cold load (fresh context, no cache): first paint (title + loading bar), first frame drawn to the
//             screen, title playable (body[data-ready]), bytes downloaded by kind, JS heap at ready.
//   run       a 60 s run on the virtual round clock; every `--every`-th 30 fps frame is drawn and timed with a
//             GPU sync (readPixels): p50/p95/p99 frame ms, frames > 50 ms, draw calls, triangles, programs,
//             shaders linked during the run (first-use compiles), texture uploads, texture memory, GC.
//   crash     each crash kind (and two cash-outs) in turn on one page, every 2nd frame drawn and timed:
//             max/p95 frame ms, shaders linked and textures uploaded at first use.
//   rounds    30 rounds (lead, run, crash or cash-out, back to setup): JS heap after a forced GC and GPU
//             resource counts every 5 rounds, against the first round.
//   realtime  the game's own rAF loop for --secs on the title and in a run (wall-clock frame intervals,
//             long tasks, React commits, style recalcs and layouts per second).
//   alloc     sampling heap profile through a stepped run: the top allocation sites per frame.
// The original single-line summary (median/p90 ms, calls, tris) is still printed by `--mode legacy`.
import { chromium } from 'playwright-core';
import { appendFileSync } from 'node:fs';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const URL = process.env.URL ?? 'http://localhost:5196';
const q = arg('q', 'low');
const view = arg('view', 'phone');
const [W, H] = view === 'phone' ? [390, 844] : [1280, 720];
const w = +arg('w', W);
const h = +arg('h', H);
const dpr = +arg('dpr', 1);
const repeat = +arg('repeat', 1);
const secs = +arg('secs', 60);
const every = +arg('every', 4);
const net = arg('net', 'none');
const nRounds = +arg('rounds', 30);
const jsonOut = arg('json', '');
const label = arg('label', '');
let modes = arg('mode', 'run').split(',');
if (modes.includes('all')) modes = ['load', 'run', 'crash', 'rounds', 'realtime'];
const NET = { '4g': { latency: 60, downloadThroughput: (9e6 / 8) | 0, uploadThroughput: (1.5e6 / 8) | 0 }, slow4g: { latency: 150, downloadThroughput: (1.6e6 / 8) | 0, uploadThroughput: (0.75e6 / 8) | 0 } };

const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-precise-memory-info', '--js-flags=--expose-gc', '--autoplay-policy=no-user-gesture-required'],
});

/** Instrumentation installed before any page script: WebGL program/texture/buffer accounting, React commits, long tasks, first screen draw. */
function instrument() {
  const P = (window.__perf = { link: 0, linkMs: 0, compile: 0, uploads: 0, uploadBytes: 0, texMem: 0, rbMem: 0, bufMem: 0, textures: 0, buffers: 0, commits: 0, long: [], cls: 0, firstScreenDraw: 0, firstPaint: 0, readyAt: 0, titleAt: 0, draws: 0 });
  const BPP = { 0x8058: 4, 0x8c43: 4, 0x881a: 8, 0x8814: 16, 0x8051: 4, 0x8c41: 4, 0x8229: 1, 0x822b: 2, 0x822d: 2, 0x822f: 4, 0x822e: 4, 0x8230: 8, 0x8881: 6, 0x8c3a: 4, 0x8c3d: 4, 0x88f0: 4, 0x81a6: 4, 0x8cac: 4, 0x81a5: 2, 0x8d48: 1, 0x8cad: 8 };
  const typeBytes = (type) => (type === 0x140b || type === 0x8d61 ? 2 : type === 0x1406 ? 4 : 1);
  const chans = (fmt) => ({ 0x1908: 4, 0x1907: 4, 0x1903: 1, 0x8227: 2, 0x1909: 1, 0x190a: 2, 0x1906: 1, 0x1902: 4, 0x84f9: 4 })[fmt] ?? 4;
  const texSizes = new Map(); // WebGLTexture -> Map(face/level -> bytes)
  const texInfo = new Map(); // WebGLTexture -> 'w x h fmt'
  const rbInfo = new Map();
  P.dump = () => {
    const top = (m, info) => [...m.entries()].map(([k, v]) => [info.get(k) ?? '', typeof v === 'number' ? v : [...v.values()].reduce((a, b) => a + b, 0)]).sort((a, b) => b[1] - a[1]);
    const t = top(texSizes, texInfo);
    const byDesc = {};
    for (const [d, b] of t) {
      const e = (byDesc[d] ??= { n: 0, bytes: 0 });
      e.n++;
      e.bytes += b;
    }
    return { textures: Object.entries(byDesc).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 30).map(([d, e]) => `${d} x${e.n} = ${(e.bytes / 1048576).toFixed(1)} MB`), rbs: top(rbSizes, rbInfo).slice(0, 20).map(([d, b]) => `${d} ${(b / 1048576).toFixed(1)} MB`), buffers: (() => { const s = [...bufSizes.values()].sort((a, b) => b - a); return { n: s.length, top: s.slice(0, 10), over1MB: s.filter((x) => x > 1048576).length, sum: s.reduce((a, b) => a + b, 0) }; })() };
  };
  const rbSizes = new Map();
  const bufSizes = new Map();
  const ctxState = new WeakMap();
  const st = (gl) => {
    let s = ctxState.get(gl);
    if (!s) ctxState.set(gl, (s = { unit: 0x84c0, bound: new Map(), rb: null, fb: null, buf: new Map() }));
    return s;
  };
  // Running totals (O(1) per call: the harness must not cost the frame it measures).
  const sumOf = (v) => (typeof v === 'number' ? v : [...v.values()].reduce((a, b) => a + b, 0));
  const put = (map, key, val, field, countField) => {
    const prev = map.has(key) ? sumOf(map.get(key)) : 0;
    if (val === undefined) map.delete(key);
    else map.set(key, val);
    P[field] += (val === undefined ? 0 : sumOf(val)) - prev;
    if (countField) P[countField] = map.size;
  };
  const isFace = (t) => t >= 0x8515 && t <= 0x851a;
  const bindKey = (t) => (isFace(t) ? 0x8513 : t);
  const setLevel = (gl, target, key, bytes) => {
    const s = st(gl);
    const tex = s.bound.get(`${s.unit}:${bindKey(target)}`);
    if (!tex) return;
    const m = new Map(texSizes.get(tex) ?? []);
    m.set(key, bytes);
    put(texSizes, tex, m, 'texMem', 'textures');
  };
  for (const C of [window.WebGL2RenderingContext, window.WebGLRenderingContext]) {
    if (!C) continue;
    const p = C.prototype;
    const wrap = (name, fn) => {
      const orig = p[name];
      if (!orig) return;
      p[name] = function (...a) {
        return fn.call(this, orig, a);
      };
    };
    wrap('linkProgram', function (o, a) {
      P.link++;
      const t = performance.now();
      const r = o.apply(this, a);
      P.linkMs += performance.now() - t;
      return r;
    });
    wrap('getProgramParameter', function (o, a) {
      const t = performance.now();
      const r = o.apply(this, a);
      P.linkMs += performance.now() - t;
      return r;
    });
    wrap('compileShader', function (o, a) {
      P.compile++;
      return o.apply(this, a);
    });
    wrap('activeTexture', function (o, a) {
      st(this).unit = a[0];
      return o.apply(this, a);
    });
    wrap('bindTexture', function (o, a) {
      const s = st(this);
      s.bound.set(`${s.unit}:${a[0]}`, a[1]);
      return o.apply(this, a);
    });
    wrap('deleteTexture', function (o, a) {
      put(texSizes, a[0], undefined, 'texMem', 'textures');
      return o.apply(this, a);
    });
    wrap('texStorage2D', function (o, a) {
      const [target, levels, fmt, w, hh] = a;
      const bpp = BPP[fmt] ?? 4;
      let b = 0;
      for (let l = 0; l < levels; l++) b += Math.max(1, w >> l) * Math.max(1, hh >> l) * bpp;
      setLevel(this, target, 'storage', b * (target === 0x8513 ? 6 : 1));
      { const s = st(this); const tex = s.bound.get(`${s.unit}:${target}`); if (tex) texInfo.set(tex, `${w}x${hh} f${fmt.toString(16)} L${levels}${target === 0x8513 ? ' cube' : ''}`); }
      return o.apply(this, a);
    });
    wrap('texStorage3D', function (o, a) {
      const [target, levels, fmt, w, hh, d] = a;
      const bpp = BPP[fmt] ?? 4;
      let b = 0;
      for (let l = 0; l < levels; l++) b += Math.max(1, w >> l) * Math.max(1, hh >> l) * (target === 0x8c1a ? d : Math.max(1, d >> l)) * bpp;
      setLevel(this, target, 'storage', b);
      return o.apply(this, a);
    });
    wrap('texImage2D', function (o, a) {
      let bytes = 0;
      let w = 0, hh = 0;
      if (a.length >= 8) {
        [, , , w, hh] = a;
        const fmt = a[2];
        bytes = w * hh * (BPP[fmt] ?? chans(a[6]) * typeBytes(a[7]));
        if (a[8] != null) (P.uploads++, (P.uploadBytes += bytes));
      } else {
        const src = a[5];
        w = src?.width ?? src?.videoWidth ?? src?.displayWidth ?? 0;
        hh = src?.height ?? src?.videoHeight ?? src?.displayHeight ?? 0;
        bytes = w * hh * (BPP[a[2]] ?? chans(a[3]) * typeBytes(a[4]));
        P.uploads++;
        P.uploadBytes += bytes;
      }
      setLevel(this, a[0], `${a[0]}:${a[1]}`, bytes);
      if (a[1] === 0) { const s = st(this); const tex = s.bound.get(`${s.unit}:${bindKey(a[0])}`); if (tex) texInfo.set(tex, `${w}x${hh} f${a[2].toString(16)} img`); }
      return o.apply(this, a);
    });
    wrap('texImage3D', function (o, a) {
      const [, , fmt, w, hh, d] = a;
      const bytes = w * hh * d * (BPP[fmt] ?? 4);
      if (a[9] != null) (P.uploads++, (P.uploadBytes += bytes));
      setLevel(this, a[0], `3d:${a[1]}`, bytes);
      return o.apply(this, a);
    });
    wrap('compressedTexImage2D', function (o, a) {
      const data = a[6];
      const bytes = data?.byteLength ?? 0;
      P.uploads++;
      P.uploadBytes += bytes;
      setLevel(this, a[0], `${a[0]}:${a[1]}`, bytes);
      return o.apply(this, a);
    });
    for (const name of ['texSubImage2D', 'texSubImage3D', 'compressedTexSubImage2D']) {
      wrap(name, function (o, a) {
        P.uploads++;
        if (name === 'texSubImage2D') {
          if (a.length >= 9) P.uploadBytes += a[4] * a[5] * chans(a[6]) * typeBytes(a[7]);
          else {
            const src = a[6];
            P.uploadBytes += (src?.width ?? 0) * (src?.height ?? 0) * 4;
          }
        }
        return o.apply(this, a);
      });
    }
    wrap('generateMipmap', function (o, a) {
      const s = st(this);
      const tex = s.bound.get(`${s.unit}:${a[0]}`);
      const m = tex && texSizes.get(tex);
      if (m && !m.has('storage') && !m.has('mips')) {
        const n = new Map(m);
        n.set('mips', sumOf(m) / 3);
        put(texSizes, tex, n, 'texMem', 'textures');
      }
      return o.apply(this, a);
    });
    wrap('bindRenderbuffer', function (o, a) {
      st(this).rb = a[1];
      return o.apply(this, a);
    });
    wrap('renderbufferStorage', function (o, a) {
      const rb = st(this).rb;
      if (rb) (put(rbSizes, rb, a[2] * a[3] * (BPP[a[1]] ?? 4), 'rbMem'), rbInfo.set(rb, `${a[2]}x${a[3]} f${a[1].toString(16)}`));
      return o.apply(this, a);
    });
    wrap('renderbufferStorageMultisample', function (o, a) {
      const rb = st(this).rb;
      if (rb) (put(rbSizes, rb, a[3] * a[4] * (BPP[a[2]] ?? 4) * Math.max(1, a[1]), 'rbMem'), rbInfo.set(rb, `${a[3]}x${a[4]} f${a[2].toString(16)} ms${a[1]}`));
      return o.apply(this, a);
    });
    wrap('deleteRenderbuffer', function (o, a) {
      put(rbSizes, a[0], undefined, 'rbMem');
      return o.apply(this, a);
    });
    wrap('bindBuffer', function (o, a) {
      st(this).buf.set(a[0], a[1]);
      return o.apply(this, a);
    });
    wrap('bufferData', function (o, a) {
      const b = st(this).buf.get(a[0]);
      if (b) put(bufSizes, b, typeof a[1] === 'number' ? a[1] : a[1]?.byteLength ?? 0, 'bufMem', 'buffers');
      return o.apply(this, a);
    });
    wrap('deleteBuffer', function (o, a) {
      put(bufSizes, a[0], undefined, 'bufMem', 'buffers');
      return o.apply(this, a);
    });
    wrap('bindFramebuffer', function (o, a) {
      st(this).fb = a[1];
      return o.apply(this, a);
    });
    for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
      wrap(name, function (o, a) {
        P.draws++;
        if (!P.firstScreenDraw && !st(this).fb && this.canvas?.id === 'world') P.firstScreenDraw = performance.now();
        return o.apply(this, a);
      });
    }
  }
  // React commits (the production build reports to a DevTools hook when one is present).
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject() {
      return 1;
    },
    onCommitFiberRoot() {
      P.commits++;
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onScheduleFiberRoot() {},
    checkDCE() {},
  };
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) P.long.push([Math.round(e.startTime), Math.round(e.duration)]);
    }).observe({ type: 'longtask', buffered: true });
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) P.cls = Math.round((P.cls + e.value) * 1e4) / 1e4;
    }).observe({ type: 'layout-shift', buffered: true });
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) if (e.name === 'first-contentful-paint') P.firstPaint = e.startTime;
    }).observe({ type: 'paint', buffered: true });
  } catch {}
  document.addEventListener('DOMContentLoaded', () => {
    new MutationObserver(() => {
      if (!P.titleAt && document.querySelector('#app *')) P.titleAt = performance.now();
      if (!P.readyAt && document.body.dataset.ready === '1') ((P.readyAt = performance.now()), (P.atReady = { link: P.link, uploads: P.uploads, uploadBytes: P.uploadBytes, draws: P.draws }));
    }).observe(document.body, { subtree: true, childList: true, attributes: true });
  });
}

const pct = (a, p) => {
  if (!a.length) return 0;
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};
const r1 = (x) => Math.round(x * 10) / 10;
const MB = (b) => Math.round((b / 1048576) * 10) / 10;

async function open({ cold = true } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: dpr, isMobile: w < 700, hasTouch: w < 700 });
  await ctx.addInitScript(instrument);
  const page = await ctx.newPage();
  const issues = [];
  page.on('pageerror', (e) => issues.push(`pageerror: ${e.message.slice(0, 200)}`));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') issues.push(`${m.type()}: ${m.text().slice(0, 200)}`);
  });
  const cdp = await ctx.newCDPSession(page);
  if (NET[net]) {
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, ...NET[net] });
  }
  if (cold) {
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
  }
  const t0 = Date.now();
  await page.goto(`${URL}/?qa&q=${q}&seed=perf`, { waitUntil: 'load', timeout: 900000 });
  await page.waitForFunction(() => document.body.dataset.ready === '1', null, { timeout: 900000, polling: 200 });
  return { ctx, page, cdp, issues, wall: Date.now() - t0 };
}

async function gcHeap(cdp) {
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  const u = await cdp.send('Runtime.getHeapUsage');
  return u.usedSize;
}

/** GC events from a Chrome trace (MinorGC / MajorGC top-level slices on the renderer main thread). */
async function traced(page, fn) {
  await browser.startTracing(page, { categories: ['devtools.timeline', 'v8', 'disabled-by-default-v8.gc'] });
  const out = await fn();
  const buf = await browser.stopTracing();
  const ev = JSON.parse(buf.toString()).traceEvents ?? [];
  const gc = { minor: 0, major: 0, minorMs: 0, majorMs: 0, maxMs: 0 };
  for (const e of ev) {
    if (e.ph !== 'X' || !e.dur) continue;
    const ms = e.dur / 1000;
    if (e.name === 'MinorGC' || e.name === 'V8.GC_MINOR_MARK_SWEEPER' ) ((gc.minor++), (gc.minorMs += ms), (gc.maxMs = Math.max(gc.maxMs, ms)));
    else if (e.name === 'MajorGC') ((gc.major++), (gc.majorMs += ms), (gc.maxMs = Math.max(gc.maxMs, ms)));
  }
  gc.minorMs = r1(gc.minorMs);
  gc.majorMs = r1(gc.majorMs);
  gc.maxMs = r1(gc.maxMs);
  return { out, gc };
}

const counters = (page) =>
  page.evaluate(() => {
    const P = window.__perf;
    const g = window.__game;
    const i = g.renderer.info;
    return { link: P.link, linkMs: P.linkMs, uploads: P.uploads, uploadBytes: P.uploadBytes, texMem: P.texMem, rbMem: P.rbMem, bufMem: P.bufMem, glTextures: P.textures, glBuffers: P.buffers, programs: i.programs?.length ?? 0, geometries: i.memory.geometries, textures: i.memory.textures, commits: P.commits, heap: performance.memory?.usedJSHeapSize ?? 0 };
  });

// ------------------------------------------------------------------ load
async function modeLoad() {
  const { ctx, page, issues, wall } = await open();
  await page.waitForTimeout(1500); // let the first screen frames land (title fly-over)
  const r = await page.evaluate(() => {
    const P = window.__perf;
    const nav = performance.getEntriesByType('navigation')[0];
    const kinds = {};
    const add = (k, n) => (kinds[k] = (kinds[k] ?? 0) + n);
    let total = nav?.transferSize ?? 0;
    let beforeReady = total;
    for (const e of performance.getEntriesByType('resource')) {
      const n = e.transferSize || e.encodedBodySize || 0;
      const u = e.name.split('?')[0];
      const k = /\.js$/.test(u) ? 'js' : /\.css$/.test(u) ? 'css' : /\.woff2?$/.test(u) ? 'font' : /\.glb$/.test(u) ? 'glb' : /\.(webp|png|jpe?g|hdr)$/.test(u) ? 'image' : /\/audio\//.test(u) ? 'audio' : 'other';
      add(k, n);
      total += n;
      if (e.responseEnd <= P.readyAt) beforeReady += n;
    }
    const g = window.__game;
    const span = (re) => { const e = performance.getEntriesByType('resource').find((x) => re.test(x.name)); return e ? [Math.round(e.startTime), Math.round(e.responseEnd)] : null; };
    return { net: { three: span(/three-/), game: span(/game-/), kit: span(/kit\./), runner: span(/runner\./), font: span(/woff2/), env: span(/env\./) }, cls: P.cls, fcp: Math.round(P.firstPaint), title: Math.round(P.titleAt), firstFrame: Math.round(P.firstScreenDraw), ready: Math.round(P.readyAt), domContentLoaded: Math.round(nav.domContentLoadedEventEnd), loadEvent: Math.round(nav.loadEventEnd), bytesTotal: total, bytesBeforeReady: beforeReady, kinds, programs: g.renderer.info.programs?.length ?? 0, link: P.link, texMem: P.texMem, rbMem: P.rbMem, bufMem: P.bufMem, heap: performance.memory?.usedJSHeapSize ?? 0, long: P.long.length, longMax: Math.max(0, ...P.long.map((l) => l[1])), longList: P.long.filter((l) => l[1] > 200), afterReady: { link: P.link - P.atReady.link, uploads: P.uploads - P.atReady.uploads, uploadMB: Math.round((P.uploadBytes - P.atReady.uploadBytes) / 104857.6) / 10 }, pixelRatio: g.renderer.getPixelRatio(), quality: g.quality };
  });
  await ctx.close();
  return { ...r, wall, issues };
}

// ------------------------------------------------------------------ run (stepped)
async function startRun(page) {
  await page.evaluate(async () => {
    const g = window.__game;
    g.autoQuality = false;
    g.paused = true;
    Math.random = (() => {
      let s = 12345;
      return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    })();
    const p = g.toSetup();
    g.debugStep(1.2);
    await p;
    const start = g.virtualNow + 1100;
    g.elapsed = () => g.virtualNow - start;
    g.lead();
    g.debugStep(1.2);
  });
}

/** Steps `secs` at 30 fps, drawing and timing every `every`-th frame. */
const stepTimed = (page, secs, every) =>
  page.evaluate(
    ({ secs, every }) => {
      const g = window.__game;
      const P = window.__perf;
      const gl = g.renderer.getContext();
      const px = new Uint8Array(4);
      const ms = [], cpu = [], calls = [], tris = [];
      const n = Math.round((secs * 30) / every);
      const l0 = P.link, u0 = P.uploads, ub0 = P.uploadBytes;
      const heap0 = performance.memory?.usedJSHeapSize ?? 0;
      let worst = { ms: 0, at: 0, link: 0 };
      for (let i = 0; i < n; i++) {
        if (every > 1) g.debugStep((every - 1) / 30, 30);
        const lb = P.link;
        const t = performance.now();
        g.debugStep(1 / 30);
        const c = performance.now();
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        const e = performance.now();
        ms.push(e - t);
        cpu.push(c - t);
        calls.push(g.renderer.info.render.calls);
        tris.push(g.renderer.info.render.triangles);
        if (e - t > worst.ms) worst = { ms: Math.round(e - t), at: +(((i + 1) * every) / 30).toFixed(2), link: P.link - lb };
      }
      return { ms, cpu, calls, tris, link: P.link - l0, uploads: P.uploads - u0, uploadMB: Math.round(((P.uploadBytes - ub0) / 1048576) * 10) / 10, heapDelta: (performance.memory?.usedJSHeapSize ?? 0) - heap0, worst, stage: g.debugState.stage, mult: +g.live.mult.toFixed(2) };
    },
    { secs, every },
  );

const summarize = (r) => ({
  frames: r.ms.length,
  p50: r1(pct(r.ms, 0.5)),
  p95: r1(pct(r.ms, 0.95)),
  p99: r1(pct(r.ms, 0.99)),
  max: r1(Math.max(...r.ms)),
  cpuP50: r1(pct(r.cpu, 0.5)),
  cpuP95: r1(pct(r.cpu, 0.95)),
  over50: r.ms.filter((x) => x > 50).length,
  callsP50: pct(r.calls, 0.5),
  callsMax: Math.max(...r.calls),
  trisP50: pct(r.tris, 0.5),
  trisMax: Math.max(...r.tris),
  link: r.link,
  uploads: r.uploads,
  uploadMB: r.uploadMB,
  worst: r.worst,
});

async function modeRun() {
  const { ctx, page, cdp, issues } = await open();
  await startRun(page);
  const before = await counters(page);
  const heap0 = await gcHeap(cdp);
  const { out, gc } = await traced(page, () => stepTimed(page, secs, every));
  const after = await counters(page);
  const heap1 = await gcHeap(cdp);
  await ctx.close();
  return { ...summarize(out), mult: out.mult, gc, heapGrowthMB: MB(heap1 - heap0), heapLiveMB: MB(heap1), texMB: MB(after.texMem), rtMB: MB(after.rbMem), bufMB: MB(after.bufMem), programs: after.programs, programsNew: after.programs - before.programs, geometries: after.geometries, textures: after.textures, issues };
}

// ------------------------------------------------------------------ crash kinds
async function modeCrash() {
  const { ctx, page, issues } = await open();
  await page.evaluate(() => {
    window.__game.autoQuality = false;
  });
  const cases = [...['chasm', 'gate', 'rockfall', 'pillar', 'trip', 'ledge'].map((k) => ({ name: k, kind: k, mult: 2.2 })), { name: 'cash1.5', mult: 1.5 }, { name: 'cash20', mult: 20 }];
  const out = {};
  for (const c of cases) {
    await page.evaluate((c) => {
      const g = window.__game;
      g.paused = true;
      let s = 777 + c.name.length;
      Math.random = () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      g.virtualNow = 1e6;
      g.newWorld('setup');
      g.debugStep(1);
      const E = Math.log(c.mult) / 0.000063;
      g.lead();
      const start = g.virtualNow + 2600 - E;
      g.elapsed = () => g.virtualNow - start;
      g.debugStep(2.6);
    }, c);
    const pre = await counters(page);
    await page.evaluate((c) => {
      const g = window.__game;
      if (c.kind) g.crash(Math.round(c.mult * 100), `perf-${c.kind}`, c.kind, 0);
      else {
        g.live.mult = Math.floor(g.live.mult * 100) / 100;
        g.cashout(`perf-cash-${c.mult}`);
      }
      g.elapsed = () => null;
    }, c);
    const r = await stepTimed(page, 6, 2);
    const post = await counters(page);
    const s = summarize(r);
    out[c.name] = { p50: s.p50, p95: s.p95, max: s.max, over50: s.over50, worst: s.worst, callsMax: s.callsMax, trisMax: s.trisMax, link: post.link - pre.link, uploads: s.uploads, uploadMB: s.uploadMB, programsNew: post.programs - pre.programs, stage: r.stage };
  }
  await ctx.close();
  return { cases: out, issues };
}

// ------------------------------------------------------------------ rounds (leaks)
async function modeRounds() {
  const { ctx, page, cdp, issues } = await open();
  await page.evaluate(() => {
    window.__game.autoQuality = false;
  });
  const kinds = ['chasm', 'gate', 'rockfall', 'pillar', 'trip', 'ledge', null];
  const samples = [];
  for (let i = 0; i < nRounds; i++) {
    await page.evaluate(
      async ({ i, kind }) => {
        const g = window.__game;
        g.paused = true;
        const p = g.toSetup();
        g.debugStep(1.2);
        await p;
        const mult = 1.3 + (i % 5);
        const E = Math.log(mult) / 0.000063;
        g.lead();
        const start = g.virtualNow + 2000 - E;
        g.elapsed = () => g.virtualNow - start;
        g.debugStep(2, 10);
        if (kind) g.crash(Math.round(mult * 100), `leak-${i}`, kind, i % 2);
        else {
          g.live.mult = Math.floor(g.live.mult * 100) / 100;
          g.cashout(`leak-cash-${i}`);
        }
        g.elapsed = () => null;
        g.debugStep(5, 10);
      },
      { i, kind: kinds[i % kinds.length] },
    );
    if (i === 0 || (i + 1) % 5 === 0) {
      const heap = await gcHeap(cdp);
      const c = await counters(page);
      const objs = await page.evaluate(() => {
        let n = 0;
        window.__game.scene.traverse(() => n++);
        return n;
      });
      samples.push({ round: i + 1, heapMB: MB(heap), geometries: c.geometries, textures: c.textures, programs: c.programs, glTextures: c.glTextures, glBuffers: c.glBuffers, texMB: MB(c.texMem), bufMB: MB(c.bufMem), sceneObjects: objs });
    }
  }
  await ctx.close();
  const a = samples[0], b = samples[samples.length - 1];
  return { samples, growth: { heapMB: r1(b.heapMB - a.heapMB), geometries: b.geometries - a.geometries, textures: b.textures - a.textures, programs: b.programs - a.programs, glBuffers: b.glBuffers - a.glBuffers, bufMB: r1(b.bufMB - a.bufMB), sceneObjects: b.sceneObjects - a.sceneObjects }, issues };
}

// ------------------------------------------------------------------ realtime (the game's own loop)
async function modeRealtime() {
  const { ctx, page, cdp, issues } = await open();
  await cdp.send('Performance.enable');
  const sample = async (name, fn) => {
    const m0 = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    const c0 = await page.evaluate(() => ({ commits: window.__perf.commits, long: window.__perf.long.length }));
    await page.evaluate(() => {
      window.__rt = [];
      let last = performance.now();
      const tick = () => {
        const n = performance.now();
        window.__rt.push(n - last);
        last = n;
        window.__rtRaf = requestAnimationFrame(tick);
      };
      window.__rtRaf = requestAnimationFrame(tick);
    });
    const { gc } = await traced(page, async () => {
      if (fn) await fn();
      await page.waitForTimeout(secs * 1000);
    });
    const dts = await page.evaluate(() => (cancelAnimationFrame(window.__rtRaf), window.__rt.slice(1)));
    const m1 = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    const c1 = await page.evaluate(() => ({ commits: window.__perf.commits, long: window.__perf.long.length, longMax: Math.max(0, ...window.__perf.long.map((l) => l[1])) }));
    const s = secs;
    return { name, frames: dts.length, fps: r1(dts.length / s), p50: r1(pct(dts, 0.5)), p95: r1(pct(dts, 0.95)), p99: r1(pct(dts, 0.99)), over50: dts.filter((x) => x > 50).length, gc, commitsPerS: r1((c1.commits - c0.commits) / s), layoutsPerS: r1((m1.LayoutCount - m0.LayoutCount) / s), recalcsPerS: r1((m1.RecalcStyleCount - m0.RecalcStyleCount) / s), scriptPerS: r1(((m1.ScriptDuration - m0.ScriptDuration) * 1000) / s), taskPerS: r1(((m1.TaskDuration - m0.TaskDuration) * 1000) / s), longTasks: c1.long - c0.long, heapMB: MB(m1.JSHeapUsedSize), heapDeltaMB: r1(MB(m1.JSHeapUsedSize - m0.JSHeapUsedSize)) };
  };
  const title = await sample('title');
  // A real round through the controller and the demo authority, with a high auto cash-out so it runs.
  const run = await sample('run', async () => {
    await page.evaluate(async () => {
      const ctl = window.__ctl;
      const st = window.__store.getState();
      st.set({ autoOn: true, auto: 100000 });
      ctl.enter?.();
    });
    await page.waitForFunction(() => window.__store.getState().phase === 'setup', null, { timeout: 120000, polling: 250 });
    await page.evaluate(() => void window.__ctl.run());
  });
  const phase = await page.evaluate(() => window.__store.getState().phase);
  await ctx.close();
  return { title, run: { ...run, phaseAtEnd: phase }, issues };
}

// ------------------------------------------------------------------ alloc (heap sampling)
async function modeAlloc() {
  const { ctx, page, cdp } = await open();
  await startRun(page);
  await cdp.send('HeapProfiler.enable');
  await cdp.send('HeapProfiler.startSampling', { samplingInterval: 4096, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  const frames = Math.round((secs * 30) / every);
  await stepTimed(page, secs, every);
  const { profile } = await cdp.send('HeapProfiler.stopSampling');
  const self = new Map();
  let total = 0;
  const fname = (f) => `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}:${f.columnNumber + 1}`;
  // Natives (string ops, iterators) and three's accessors are charged to the nearest caller in the game's own code.
  const walk = (n, stack) => {
    const f = n.callFrame;
    let name = fname(f);
    if (!/game-|index-/.test(f.url)) {
      const owner = [...stack].reverse().find((c) => /game-|index-/.test(c.url));
      if (owner) name = `${name} <- ${fname(owner)}`;
    }
    if (n.selfSize) {
      self.set(name, (self.get(name) ?? 0) + n.selfSize);
      total += n.selfSize;
    }
    stack.push(f);
    for (const c of n.children) walk(c, stack);
    stack.pop();
  };
  walk(profile.head, []);
  const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, v]) => [k, Math.round(v / (frames * every))]);
  await ctx.close();
  // Only every `every`-th frame is drawn, all are simulated: bytes per simulated frame.
  return { bytesPerFrame: Math.round(total / (frames * every)), framesSimulated: frames * every, top };
}

// ------------------------------------------------------------------ legacy one-liner
async function modeLegacy() {
  const { ctx, page } = await open();
  await startRun(page);
  const r = await stepTimed(page, 60, 60);
  await ctx.close();
  return { msMedian: Math.round(pct(r.ms, 0.5)), msP90: Math.round(pct(r.ms, 0.9)), callsMedian: pct(r.calls, 0.5), callsMax: Math.max(...r.calls), trisMedian: pct(r.tris, 0.5), trisMax: Math.max(...r.tris) };
}

async function modeDiag() {
  const { ctx, page } = await open();
  await page.waitForTimeout(1000);
  const d = await page.evaluate(() => window.__perf.dump());
  await ctx.close();
  return d;
}

const RUN = { diag: modeDiag, load: modeLoad, run: modeRun, crash: modeCrash, rounds: modeRounds, realtime: modeRealtime, alloc: modeAlloc, legacy: modeLegacy };
for (const m of modes) {
  for (let i = 0; i < repeat; i++) {
    const t = Date.now();
    const r = await RUN[m]();
    const line = JSON.stringify({ label, url: URL, mode: m, q, view, w, h, dpr, throttle: net, rep: i, secs: Math.round((Date.now() - t) / 1000), ...r });
    console.log(line);
    if (jsonOut) appendFileSync(jsonOut, line + '\n');
  }
}
await browser.close();
