/**
 * Round 11: time-of-day looks. Every new world picks one (never the same as the last world's) from the
 * world's own cosmetic seed, so consecutive rounds read differently. Presentation only: the seed is drawn
 * on the client when the world is built and knows nothing of the round's fall point.
 *
 * A look is a handful of light and air parameters (no extra passes, no textures): the Low tier pays
 * nothing for it.
 */
export interface Look {
  name: string;
  /** Sun colour (hex) and intensity. */
  sun: number;
  sunI: number;
  /** Bounce fill behind the lens. */
  fillI: number;
  /** Hemisphere (sky, ground, intensity). */
  hemiSky: number;
  hemiGround: number;
  hemiI: number;
  envI: number;
  /** Sky panorama brightness. */
  skyI: number;
  /** Haze colour and density (FogExp2), and a multiplier on the mist over the water. */
  fog: number;
  fogDensity: number;
  mist: number;
  /** Multiplier on the stone materials' albedo (a gentle per-look palette shift). */
  stoneTint: [number, number, number];
  /** Sky panorama after its grade: rgb multiplier and how far it is drained of colour (0..1). */
  skyTint?: [number, number, number];
  skyDesat?: number;
  /** Sun disc brightness (0: hidden behind cloud) and how dark the sun's shadows are (0..1). */
  sunDisc?: number;
  shadow?: number;
  /** Multiplier on the wind in the foliage; rain-wet sheen on every stone (0..1); rain streaks (0..1). */
  wind?: number;
  wet?: number;
  rain?: number;
  /** Lightning flashes per minute (0: none). */
  lightning?: number;
  /** Multiplier on the exposure (1: the base). */
  exposure?: number;
}

/**
 * Light round (the owner: light and shadow): shade is lit by the open sky. It used to get almost nothing
 * (hemisphere 0.4, environment 0.2 against a sun of 15), so shaded stone, trunks and bushes went to black
 * and the frame read murky whatever the sun did. Every look now has a cool, open shade against its warm sun,
 * and the exposure to show it. The runner's own lift is normalised to HEMI_REF, so he does not glow.
 */
export const HEMI_REF = 1.5;

export const LOOKS: Look[] = [
  {
    name: 'golden',
    sun: 0xffcf96, sunI: 16, fillI: 1.0,
    hemiSky: 0x8fbfdc, hemiGround: 0x94643c, hemiI: 1.5, envI: 0.55, skyI: 0.96, exposure: 1.3,
    fog: 0x8db2b9, fogDensity: 0.0022, mist: 1,
    stoneTint: [1, 1, 1],
  },
  {
    // Hazy morning: a softer, paler sun, cooler air, mist lying thick on the water.
    name: 'morning',
    sun: 0xffeccd, sunI: 14, fillI: 1.0,
    hemiSky: 0xa6cfe4, hemiGround: 0x8f7a5a, hemiI: 1.6, envI: 0.6, skyI: 1.0, exposure: 1.25,
    fog: 0xabc8d2, fogDensity: 0.003, mist: 2.0,
    stoneTint: [0.97, 0.98, 1.0],
  },
  {
    // Late afternoon: a hot orange sun, the shade deep and long.
    name: 'afternoon',
    sun: 0xffbe7a, sunI: 17.5, fillI: 0.9,
    hemiSky: 0x84b2d6, hemiGround: 0x8a5632, hemiI: 1.35, envI: 0.5, skyI: 0.9, exposure: 1.3,
    fog: 0x9aa9a2, fogDensity: 0.0024, mist: 0.8,
    stoneTint: [1.04, 0.98, 0.92],
  },
  {
    // Storm: the light before the weather. A low sun breaks under a slate-blue sky and rakes the stone,
    // then dims behind the cloud as the run climbs and the wind, rain and lightning come (the values here
    // are the top of the run; game.ts applyMood). It used to open already overcast, with a quarter of the
    // sun and almost no shadow: on one stone colour the whole world went to a single flat tone.
    name: 'storm',
    sun: 0xffdcae, sunI: 12, fillI: 0.6,
    hemiSky: 0x7fa2c8, hemiGround: 0x54493a, hemiI: 1.7, envI: 0.55, skyI: 0.76, exposure: 1.34,
    fog: 0x5d7a94, fogDensity: 0.0038, mist: 1.8,
    stoneTint: [0.88, 0.9, 0.95],
    skyTint: [0.7, 0.83, 1.0], skyDesat: 0.62,
    sunDisc: 0, shadow: 0.88,
    wind: 2.6, wet: 0.75, rain: 1, lightning: 5,
  },
];
