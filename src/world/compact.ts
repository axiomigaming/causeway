import * as THREE from 'three';

/**
 * perf (round 9b): merged world geometry in fewer bytes, for the phone tiers. The kit's vertices come
 * quantised and are unpacked to floats to be placed and merged; once merged, a normal is worth four
 * bytes (three signed bytes and a pad, the precision it was shipped with), not twelve, and a texture
 * coordinate inside its atlas four (two 16-bit fractions, 1/64 of a texel at 1K), not eight. Positions stay floats.
 * three reads normalised attributes back as the same numbers, on the CPU as in the shader.
 */
export function compactVertices(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const n = g.getAttribute('normal');
  if (n && n.array instanceof Float32Array && n.itemSize === 3) {
    const src = n.array;
    const out = new Int8Array(n.count * 4);
    for (let i = 0, k = 0; k < out.length; i += 3, k += 4) {
      out[k] = Math.round(src[i]! * 127);
      out[k + 1] = Math.round(src[i + 1]! * 127);
      out[k + 2] = Math.round(src[i + 2]! * 127);
    }
    g.setAttribute('normal', new THREE.BufferAttribute(out, 4, true));
  }
  const uv = g.getAttribute('uv');
  if (uv && uv.array instanceof Float32Array && uv.itemSize === 2) {
    const src = uv.array;
    let inside = true;
    for (let i = 0; i < src.length && inside; i++) inside = src[i]! >= 0 && src[i]! <= 1;
    if (inside) {
      const out = new Uint16Array(src.length);
      for (let i = 0; i < out.length; i++) out[i] = Math.round(src[i]! * 65535);
      g.setAttribute('uv', new THREE.BufferAttribute(out, 2, true));
    }
  }
  return g;
}
