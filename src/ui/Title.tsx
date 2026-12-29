import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from '../state/store';
import { useCtl } from './context';
import { Logo } from './Logo';

export function Title({ onLeave }: { onLeave?: () => void }) {
  const phase = useStore((s) => s.phase);
  const loading = useStore((s) => s.loading);
  const fatal = useStore((s) => s.fatal);
  const limits = useStore((s) => s.limits);
  const set = useStore((s) => s.set);
  const ctl = useCtl();
  const [leaving, setLeaving] = useState(false);
  const ready = phase !== 'loading' && !!ctl;

  const enter = () => {
    if (!ctl || leaving) return;
    setLeaving(true);
    onLeave?.();
    setTimeout(() => {
      ctl.enter();
      setLeaving(false);
    }, 520);
  };

  // On an upright phone the copy stands over the lower half of the world: the lens composes for the rest
  // (cameraRig 'title'). Beside or over the middle of a wide screen it covers no band.
  const copy = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = copy.current;
    if (!el || !ctl) return;
    const report = () => {
      const top = el.getBoundingClientRect().top;
      const upright = window.innerWidth <= 760 && window.innerHeight > window.innerWidth * 1.2 && top > window.innerHeight * 0.3;
      ctl.game.rig.setInsets(0, upright ? window.innerHeight - top : 0, window.innerHeight, true);
    };
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    window.addEventListener('resize', report);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', report);
    };
  }, [ctl]);

  // Space on the title takes the same way out as the button (the copy leaves, the veil dips).
  useEffect(() => {
    const go = () => enter();
    window.addEventListener('causeway:enter', go);
    return () => window.removeEventListener('causeway:enter', go);
  });

  return (
    <>
      {/* the copy's backing: a deep shade from the left (from below on phones) and a low band under
          the footer facts, so the type never sits on bright paving, the bridge or a pillar */}
      <div className="scrim-left" />
      <div className="scrim-foot" />
      <section className={`title${leaving ? ' leaving' : ''}`} aria-labelledby="wordmark">
        <div className="title-inner" ref={copy}>
          <div className="eyebrow">A crash game in the sunken ruins</div>
          <h1 className="wordmark" id="wordmark" aria-label="Causeway">
            <Logo />
          </h1>
          <p className="tagline">The old road is coming apart beneath you. Every step deeper raises the multiplier — leave with it before the way falls.</p>
          {fatal ? (
            <div className="notice" role="alert">
              <span className="eyebrow">Can't reach the ruins</span>
              <p>{fatal}</p>
            </div>
          ) : ready ? (
            <div className="title-actions">
              <button className={`btn btn-cta cta-go enter-btn${leaving ? ' busy' : ''}`} onClick={enter} onMouseEnter={() => ctl?.audio.ui('hover')}>
                <span className="btn-label">
                  <span className="cta-word">Enter the ruins</span>
                </span>
              </button>
              <button
                className="btn btn-ghost"
                onClick={() => {
                  ctl?.audio.unlock();
                  ctl?.audio.ui('open');
                  set({ modal: 'how' });
                }}
              >
                <span className="btn-label">How it works</span>
              </button>
            </div>
          ) : (
            <div className="loadbar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(loading.progress * 100)} aria-label="Loading">
              <div className="track">
                <div className="fill" style={{ width: `${Math.round(loading.progress * 100)}%` }} />
              </div>
              <div className="label">
                <span>{loading.label}</span>
                <span className="num">{Math.round(loading.progress * 100)}%</span>
              </div>
            </div>
          )}
        </div>
        <div className="title-foot">
          <span>
            <b>Demo credits</b> · no real money
          </span>
          <span>
            <b>{limits ? `${limits.rtpPercent}%` : '97%'}</b> return to player
          </span>
          <span>
            <b>Provably fair</b> · every run verifiable
          </span>
        </div>
      </section>
    </>
  );
}
