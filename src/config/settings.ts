import { detectQuality, type QualityLevel } from './quality';

export interface Settings {
  master: number; // 0..1
  music: number;
  sfx: number;
  muted: boolean;
  quality: QualityLevel;
  motion: 'full' | 'reduced';
  cameraShake: boolean;
  autoQuality: boolean;
  /** The highest tier this device has held (the governor stepped down from the one above), and when. */
  autoMax?: { tier: QualityLevel; at: number };
  /** Vibration on phones that support it. */
  haptics: boolean;
}

const KEY = 'causeway.settings.v1';

export function defaultSettings(quality = detectQuality()): Settings {
  const reduced = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  return {
    master: 0.8,
    music: 0.6,
    sfx: 0.85,
    muted: false,
    quality,
    motion: reduced ? 'reduced' : 'full',
    cameraShake: !reduced,
    autoQuality: true,
    haptics: !reduced,
  };
}

/** A lesson from the governor is worth this long (a phone was hot, a tab was busy). */
const AUTO_MAX_MS = 7 * 24 * 3600 * 1000;

export function loadSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Settings> | null;
    if (!saved) return defaultSettings();
    if (saved.autoMax && Date.now() - saved.autoMax.at > AUTO_MAX_MS) delete saved.autoMax;
    // (The device is probed only when nothing is saved.)
    return { ...defaultSettings(saved.quality), ...saved };
  } catch {
    return defaultSettings();
  }
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable: settings last for this visit */
  }
}
