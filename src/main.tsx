// One family: Archivo (Omnibus-Type, OFL), variable in weight (100–900) and width (62–125 %),
// self-hosted as its Latin subset (woff2), preloaded by index.html (vite.config.ts), font-display: swap.
import archivoLatin from '@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2?url';
import './ui/styles.css';
{
  const face = new FontFace('Archivo', `url(${archivoLatin}) format('woff2')`, { weight: '100 900', stretch: '62% 125%', display: 'swap' });
  document.fonts.add(face);
  void face.load().catch(() => {});
}
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AudioEngine } from './audio/engine';
import { WorkerRoundService } from './service/WorkerRoundService';
import { Controller } from './state/controller';
import { useStore } from './state/store';
import { startAssets } from './config/assetSet';
import { autoCeiling, isMobile } from './config/quality';
import { App } from './ui/App';
import { Ctl } from './ui/context';

const params = new URLSearchParams(location.search);
const canvas = document.getElementById('world') as HTMLCanvasElement;
const root = createRoot(document.getElementById('app')!);
const render = (ctl: Controller | null) =>
  root.render(
    <StrictMode>
      <Ctl.Provider value={ctl}>
        <App />
      </Ctl.Provider>
    </StrictMode>,
  );
render(null);

async function boot() {
  const store = useStore.getState();
  const forced = params.get('q') as typeof store.settings.quality | null;
  if (forced && ['low', 'medium', 'high', 'ultra'].includes(forced)) store.setSettings({ quality: forced, autoQuality: false });
  const quality = useStore.getState().settings.quality;
  startAssets(quality);
  // The first sounds (1.1 MB, asked for as the engine is made) wait for the models: on a phone's line they
  // cost the first picture a second. They come in while the world is being laid.
  let sound: AudioEngine | null = null;
  const theSound = () => (sound ??= new AudioEngine());
  const service = new WorkerRoundService({ seed: params.get('seed') });
  // three.js and the world load as a separate chunk, so the title and loading bar paint first.
  const { Game } = await import('./render/game');
  const [game] = await Promise.all([
    Game.create(canvas, quality, (progress, label) => {
      if (progress > 0.7) theSound();
      useStore.getState().set({ loading: { progress, label } });
    }),
    // The session is cheap; fetch it alongside the assets.
    service.connect(),
  ]);
  const audio = theSound();
  const ctl = new Controller(service, game, audio);
  await ctl.connect();
  game.sounds = audio;
  window.addEventListener('resize', game.resize);
  window.visualViewport?.addEventListener('resize', game.resize);

  const apply = () => {
    const s = useStore.getState().settings;
    audio.setLevels(s);
    game.motion = s.motion;
    game.autoQuality = s.autoQuality;
    game.governor.ceiling = s.autoMax?.tier ?? autoCeiling(isMobile());
    if (s.quality !== game.quality) game.applyQuality(s.quality);
  };
  // Quietly: the picture's tier is the game's business, not the player's (Settings shows it).
  game.onAutoTier = (to, down) => useStore.getState().setSettings({ quality: to, ...(down ? { autoMax: { tier: to, at: Date.now() } } : {}) });
  let gone = 0;
  game.onContext = (lost) => {
    window.clearTimeout(gone);
    if (lost) gone = window.setTimeout(() => useStore.getState().toast('The picture was lost. Reload the page once this run has settled.', 'warn'), 6000);
  };
  useStore.subscribe((s, prev) => {
    if (s.settings !== prev.settings) apply();
  });
  apply();

  canvas.classList.add('on');
  useStore.getState().set({ phase: 'title' });
  render(ctl);
  document.body.dataset.ready = '1';
  if (import.meta.env.DEV || params.has('qa')) Object.assign(window, { __game: game, __ctl: ctl, __store: useStore });
}

boot().catch((e: unknown) => {
  console.error(e);
  useStore.getState().set({
    fatal: /WebGL|context/i.test(String(e)) ? 'This device could not start 3D graphics. Try another browser, or enable hardware acceleration.' : 'The ruins failed to load. Please reload the page.',
    phase: 'title',
  });
});
