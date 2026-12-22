export type QualityLevel = 'low' | 'medium' | 'high' | 'ultra';

export interface QualityProfile {
  pixelRatioCap: number;
  shadows: boolean;
  shadowMapSize: number;
  /**
   * Sections cast through simplified stand-ins, one draw each (see render/leanShadows): 'leaves' keeps the
   * canopy's own dappled shadow, 'solid' drops it; 'full': every mesh casts as itself.
   */
  casters: 'full' | 'leaves' | 'solid';
  bloom: boolean;
  speedBlur: boolean;
  smaa: boolean;
  /** One-pass FXAA where SMAA is off (Low, Medium): no stair-steps on the runner and the bricks. */
  fxaa: boolean;
  /** Hardware MSAA samples on the main render (0 = off): true geometric edges on top of SMAA. */
  msaa: number;
  foliageDensity: number; // 0..1
  sceneryDensity: number; // 0..1 (islands, far props)
  viewDistance: number; // metres of track kept ahead
  dust: number; // particle budget multiplier
  waterDetail: 0 | 1 | 2;
  /** Sun-shaft samples per pixel; 0 turns the pass off. */
  godRays: number;
  /** Birds, butterflies, falling leaves (0..1). */
  ambientLife: number;
  /** Screen-space ambient occlusion taps per pixel (depth only, no extra draws); 0 turns it off. */
  ao: number;
  /** Floor for dynamic resolution, as a fraction of the pixel-ratio cap (perf). */
  minRenderScale: number;
  /** 'camera': depth-reprojected camera motion blur (true streaks); 'radial': zoom blur only, no depth. */
  motionBlur: 'radial' | 'camera';
  /** Taps per pixel along the blur. */
  blurSamples: number;
  /** Sun glare, starburst and ghosts, occlusion-tested against depth. */
  lensFlare: boolean;
  /** Screen-space reflection march steps on the water; 0 keeps the panorama reflection only. */
  waterReflections: number;
  /** Ground mist lying on the water, as a fog layer (0 = off, 1 = full). */
  mist: number;
  /** Sunlit dust motes around the lens (fraction of the pool). */
  motes: number;
  /** Half-size in metres of the sun's shadow box around the runner (smaller = crisper). */
  shadowExtent: number;
  /**
   * Contrast-adaptive sharpening (0..1) at native resolution. It rises on its own when the frame is
   * drawn below the screen's pixel ratio (tier cap or dynamic resolution) and upscaled.
   */
  sharpen: number;
  /**
   * The most the sharpen may reach once the browser's stretch is added (QA hunt: at 0.6 on a 3x phone
   * at Low it cut the crowns' alpha-tested outlines into hard stair-steps before FXAA could soften them).
   */
  sharpenMax: number;
}

// Clarity: phones are ~3× screens. Low and Medium used to draw at 1× and 1.05× (cap × render-scale
// floor) and let the browser stretch the frame 2–3×, which reads as a blurred image. The caps and
// floors below keep Low at ≥ 1.2× and Medium at ≥ 1.4×; CAS restores the rest. Speed blur
// is off on Low and zoom-only on Medium (see Post).
export const QUALITY: Record<QualityLevel, QualityProfile> = {
  low: { pixelRatioCap: 1.5, shadows: true, shadowMapSize: 1024, casters: 'solid', bloom: false, speedBlur: false, smaa: false, fxaa: true, msaa: 0, foliageDensity: 0.45, sceneryDensity: 0.4, viewDistance: 95, dust: 0.4, waterDetail: 0, godRays: 0, ambientLife: 0.35, ao: 0, minRenderScale: 0.8, motionBlur: 'radial', blurSamples: 6, lensFlare: false, waterReflections: 0, mist: 0.6, motes: 0.35, shadowExtent: 16, sharpen: 0.25, sharpenMax: 0.35 },
  medium: { pixelRatioCap: 1.75, shadows: true, shadowMapSize: 2048, casters: 'leaves', bloom: true, speedBlur: true, smaa: false, fxaa: true, msaa: 0, foliageDensity: 0.7, sceneryDensity: 0.7, viewDistance: 140, dust: 0.7, waterDetail: 1, godRays: 18, ambientLife: 0.6, ao: 5, minRenderScale: 0.8, motionBlur: 'radial', blurSamples: 6, lensFlare: true, waterReflections: 0, mist: 1, motes: 0.7, shadowExtent: 22, sharpen: 0.2 , sharpenMax: 1 },
  high: { pixelRatioCap: 2, shadows: true, shadowMapSize: 2048, casters: 'full', bloom: true, speedBlur: true, smaa: true, fxaa: false, msaa: 0, foliageDensity: 1, sceneryDensity: 1, viewDistance: 165, dust: 1, waterDetail: 2, godRays: 26, ambientLife: 1, ao: 8, minRenderScale: 0.8, motionBlur: 'camera', blurSamples: 12, lensFlare: true, waterReflections: 14, mist: 1, motes: 1, shadowExtent: 22, sharpen: 0.15 , sharpenMax: 1 },
  ultra: { pixelRatioCap: 2.5, shadows: true, shadowMapSize: 4096, casters: 'full', bloom: true, speedBlur: true, smaa: true, fxaa: false, msaa: 4, foliageDensity: 1, sceneryDensity: 1, viewDistance: 200, dust: 1.3, waterDetail: 2, godRays: 32, ambientLife: 1, ao: 12, minRenderScale: 0.85, motionBlur: 'camera', blurSamples: 16, lensFlare: true, waterReflections: 22, mist: 1, motes: 1, shadowExtent: 26, sharpen: 0.1 , sharpenMax: 1 },
};

export const TIERS: readonly QualityLevel[] = ['low', 'medium', 'high', 'ultra'];

/** What a device says about itself before a frame has been drawn. */
export interface DeviceFacts {
  mobile: boolean;
  ios: boolean;
  cores: number;
  /** navigator.deviceMemory (GB, rounded down to a power of two); undefined outside Chromium. */
  memoryGb?: number;
  /** The unmasked WebGL renderer string ('' when withheld; "Apple GPU" for every Apple device). */
  gpu: string;
  /** WebGL's ASTC extension lists the 'hdr' profile. */
  astcHdr: boolean;
}

/** Entry-level phone GPUs, whatever their CPU: eight small cores are common beside them. */
const WEAK_GPU = /Adreno \(TM\) ([345]\d\d|6[012]\d)\b|Mali-(4|T|G(31|51|52|57|68|71|72)\b)|PowerVR|Videocore|Vivante/i;
/** Integrated or software desktop GPUs. */
const MODEST_GPU = /Intel.*\b(HD|UHD) Graphics|Intel\(R\) (HD|UHD)/i;
const SOFTWARE_GPU = /SwiftShader|llvmpipe|softpipe|Basic Render/i;

/**
 * The tier to start on (perf round 9b). The frame-time governor (render/governor) refines it.
 *
 * iPhones: Safari never gives the core count away. WebKit reports 4 for any device with fewer than
 * eight cores and 8 above (NavigatorBase::hardwareConcurrency), so every iPhone ever made says 4, and
 * "fewer than 8 cores: Low" put the fastest phones there are on the tier without shadows. What
 * does tell them apart is the GPU family: the Metal backend offers ASTC's HDR profile from Apple6
 * (A13, iPhone 11, 2019) on, and not before.
 */
export function pickTier(f: DeviceFacts): QualityLevel {
  if (SOFTWARE_GPU.test(f.gpu)) return 'low';
  if (f.mobile) {
    if (f.ios) return f.astcHdr ? 'medium' : 'low';
    if (WEAK_GPU.test(f.gpu) || (f.memoryGb ?? 8) <= 4) return 'low';
    return f.cores >= 8 ? 'medium' : 'low';
  }
  return f.cores >= 8 && !MODEST_GPU.test(f.gpu) ? 'high' : 'medium';
}

/** The highest tier the governor may climb to by itself (Ultra is only ever chosen by hand). */
export const autoCeiling = (mobile: boolean): QualityLevel => (mobile ? 'medium' : 'high');

export function isMobile(): boolean {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || matchMedia('(pointer: coarse)').matches;
}

function deviceFacts(): DeviceFacts {
  const ua = navigator.userAgent;
  const mobile = isMobile();
  // (An iPad, or an iPhone asking for desktop sites, calls itself a Macintosh.)
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const facts: DeviceFacts = { mobile, ios, cores: navigator.hardwareConcurrency ?? 4, memoryGb: (navigator as Navigator & { deviceMemory?: number }).deviceMemory, gpu: '', astcHdr: false };
  try {
    const gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: false });
    if (gl) {
      facts.gpu = String(gl.getParameter(gl.RENDERER) ?? '');
      // (Firefox names the GPU in RENDERER itself, and warns on the extension.)
      const ext = /^WebKit WebGL$/i.test(facts.gpu) ? gl.getExtension('WEBGL_debug_renderer_info') : null;
      if (ext) facts.gpu = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '');
      const astc = gl.getExtension('WEBGL_compressed_texture_astc') as { getSupportedProfiles?: () => string[] } | null;
      facts.astcHdr = !!astc?.getSupportedProfiles?.().includes('hdr');
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    /* no probe: the counts above decide */
  }
  return facts;
}

export function detectQuality(): QualityLevel {
  return pickTier(deviceFacts());
}
