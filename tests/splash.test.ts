import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { Splash } from '../src/render/fxSplash';

const CROWN = 0;
const FOAM = 1;
const PLUME = 2;

describe('splash', () => {
  const cam = new THREE.PerspectiveCamera(50, 9 / 16, 0.1, 200);
  cam.position.set(0, 6, 3);
  cam.lookAt(0, -2.2, 0);
  cam.updateMatrixWorld();
  const sun = new THREE.Vector3(0.3, 0.8, 0.2).normalize();
  const step = (s: Splash) => s.update(1 / 30, cam, sun, 9 / 16);
  const drawn = (s: Splash) => (s.mesh.geometry as THREE.InstancedBufferGeometry).instanceCount;
  const kinds = (s: Splash, kind: number) => {
    const d = s.mesh.geometry.getAttribute('aD') as THREE.InstancedBufferAttribute;
    let n = 0;
    for (let k = 0; k < drawn(s); k++) if (d.getW(k) === kind) n++;
    return n;
  };

  it('stays within its pool through its whole life, and leaves nothing behind', () => {
    for (const budget of [0.5, 0.75, 1]) {
      const s = new Splash(200);
      s.budget = budget;
      s.entry(0, -2.2, 0, 1);
      for (let f = 0; f < 200; f++) {
        if (f === 5) s.column(0, -2.2, 0);
        step(s);
        expect(s.count).toBeLessThanOrEqual(200 * budget);
      }
      expect(s.count).toBe(0);
      expect(s.mesh.visible).toBe(false);
    }
  });

  it('gives a body its whole splash however many stones went in before it', () => {
    for (const budget of [0.5, 1]) {
      const alone = new Splash(200);
      alone.budget = budget;
      alone.entry(0, -2.2, 0, 1);
      step(alone);
      const s = new Splash(200);
      s.budget = budget;
      for (let i = 0; i < 30; i++) s.entry(i * 0.2, -2.2, -3, 0.75);
      // (The stones alone keep to their share.)
      expect(s.count).toBeLessThan(200 * budget);
      s.entry(0, -2.2, 0, 1);
      step(s);
      expect(s.count).toBeLessThanOrEqual(200);
      const body = kinds(alone, CROWN);
      expect(body).toBeGreaterThan(20);
      expect(kinds(s, CROWN)).toBeGreaterThanOrEqual(body);
      expect(kinds(s, PLUME)).toBe(kinds(alone, PLUME));
    }
  });

  it('leaves foam on the water for seconds after the crown has gone', () => {
    const s = new Splash(200);
    s.entry(0, -2.2, 0, 1);
    for (let f = 0; f < 90; f++) step(s);
    expect(kinds(s, CROWN)).toBe(0);
    expect(kinds(s, FOAM)).toBeGreaterThan(2);
  });
});
