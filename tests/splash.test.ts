import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { Splash } from '../src/render/fxSplash';

/** A body's crown as the splash is staged: a ring of white-water puffs thrown alike, plus a column. */
function crown(s: Splash): void {
  for (let i = 0; i < 18; i++) {
    const a = (i / 18) * Math.PI * 2;
    s.fromPuff(Math.cos(a) * 0.6, -2.2, Math.sin(a) * 0.6, Math.cos(a) * 2.2, 3.4, Math.sin(a) * 2.2, 0.5, 1.1, 1.2, 0.9, -9.8, 0.6, -2.2);
  }
  for (let i = 0; i < 6; i++) s.fromPuff(0, -2.2, 0, 0, 4 + i, 0, 0.4, 0.8, 1.4, 0.8, -9.5, 0.4, -2.2);
}

describe('splash', () => {
  const cam = new THREE.PerspectiveCamera(50, 9 / 16, 0.1, 200);
  cam.position.set(0, 6, 3);
  cam.lookAt(0, -2.2, 0);
  cam.updateMatrixWorld();
  const sun = new THREE.Vector3(0.3, 0.8, 0.2).normalize();

  it('stays within its pool, and its droplets and landing foam within the budget, through its whole life', () => {
    for (const budget of [0.5, 0.75, 1]) {
      const s = new Splash(200);
      s.budget = budget;
      crown(s);
      let peak = 0;
      const kinds = s.mesh.geometry.getAttribute('aD') as THREE.InstancedBufferAttribute;
      for (let f = 0; f < 200; f++) {
        s.update(1 / 30, cam, sun, 9 / 16);
        peak = Math.max(peak, s.count);
        expect(s.count).toBeLessThanOrEqual(200);
        // The droplets (kind 3) only while the pool is under the budget's share of it.
        let drops = 0;
        for (let k = 0; k < s.count; k++) if (kinds.getW(k) === 3) drops++;
        expect(drops).toBeLessThanOrEqual(Math.round(200 * budget));
      }
      expect(peak).toBeGreaterThan(20);
      // Gone again within ~7 s: foam lingers, nothing stays.
      expect(s.count).toBe(0);
      expect(s.mesh.visible).toBe(false);
    }
  });

  it('draws the crown wall as curtains (a share of the ring each) and everything else as capsules', () => {
    const s = new Splash(200);
    crown(s);
    for (let f = 0; f < 8; f++) s.update(1 / 30, cam, sun, 9 / 16);
    const t = s.mesh.geometry.getAttribute('aT') as THREE.InstancedBufferAttribute;
    const d = s.mesh.geometry.getAttribute('aD') as THREE.InstancedBufferAttribute;
    let walls = 0;
    for (let k = 0; k < s.count; k++) {
      const w = Math.hypot(t.getX(k), t.getZ(k));
      if (w > 0) {
        walls++;
        expect(d.getW(k)).toBe(0);
        expect(w).toBeLessThanOrEqual(0.7);
      }
    }
    expect(walls).toBeGreaterThan(18);
  });
});
