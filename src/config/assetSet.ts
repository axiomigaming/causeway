import manifest from '../../public/assets/manifest.json';
import type { QualityLevel } from './quality';

/** What to download, and from where: known before three.js or the world are (no imports from either). */
export { manifest };
export const ASSETS = `${import.meta.env.BASE_URL}assets/`;

/**
 * Which compressed asset set to download (see tools/optimize-assets.mjs): "mobile" (1K textures) for
 * phones, the Low tier, Save-Data and small-memory devices; "high" (2K) otherwise. `?assets=` overrides.
 */
export type AssetSet = keyof typeof manifest.sets;
export function pickAssetSet(quality: QualityLevel): AssetSet {
  const forced = new URLSearchParams(location.search).get('assets');
  if (forced && forced in manifest.sets) return forced as AssetSet;
  const nav = navigator as Navigator & { connection?: { saveData?: boolean }; deviceMemory?: number };
  const phone = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || matchMedia('(pointer: coarse)').matches;
  if (quality === 'low' || phone || nav.connection?.saveData || (nav.deviceMemory ?? 8) <= 4) return 'mobile';
  return 'high';
}

/** Hashed URL: the content hash rides in the query, so every file can be cached as immutable. */
export const assetUrl = (e: { file: string; v: string }) => `${ASSETS}${e.file}?v=${e.v}`;

/** Bytes the first load downloads for a set (for honest progress before any response arrives). */
export function assetBytes(set: AssetSet): number {
  const s = manifest.sets[set];
  return s.kit.bytes + s.runner.bytes + manifest.shared.backdrop.bytes + manifest.shared.env.bytes + manifest.shared.backdropMeta.bytes;
}

const early = new Map<string, Promise<Response>>();

/**
 * Ask for the models now, side by side with the renderer's own chunks: they are nine tenths of the
 * first download and used to wait for three.js and the game to arrive, parse and make a context.
 */
export function startAssets(quality: QualityLevel): void {
  const { kit, runner } = manifest.sets[pickAssetSet(quality)];
  for (const e of [kit, runner]) {
    const u = assetUrl(e);
    const res = fetch(u);
    res.catch(() => {}); // (the loader reports it)
    early.set(u, res);
  }
}

/** The response asked for early, or a new one. */
export function takeEarly(u: string): Promise<Response> {
  const res = early.get(u);
  early.delete(u);
  return res ? res.catch(() => fetch(u)) : fetch(u);
}
