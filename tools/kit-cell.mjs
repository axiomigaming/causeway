// Set one freshly rendered cell into an atlas of the shipped kit, everything else as it was.
//   node tools/kit-cell.mjs <kit.glb> <texture name> <cell.png> <u0> <v0> <u1> <v1>     (UVs, v up)
// The cell's colour is bled into its transparent texels (as blender/foliage.py does for the atlas), so the
// mipmaps do not fringe it.
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import sharp from 'sharp';

const [kit, name, cell, u0, v0, u1, v1] = process.argv.slice(2);
await MeshoptDecoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
const doc = await io.read(kit);
const tex = doc.getRoot().listTextures().find((t) => t.getName() === name);
if (!tex) throw new Error(`no texture ${name}`);
const { data, info } = await sharp(Buffer.from(tex.getImage())).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height;
const x0 = Math.round(+u0 * W), y0 = Math.round((1 - +v1) * H), w = Math.round((+u1 - +u0) * W), h = Math.round((+v1 - +v0) * H);
const { data: c } = await sharp(cell).resize(w, h).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const rgb = Float32Array.from({ length: w * h * 3 }, (_, i) => c[((i / 3) | 0) * 4 + (i % 3)]);
let mask = Uint8Array.from({ length: w * h }, (_, i) => (c[i * 4 + 3] > 127 ? 1 : 0));
for (let pass = 0; pass < 40; pass++) {
  const next = mask.slice();
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (mask[i]) continue;
      let n = 0;
      const s = [0, 0, 0];
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h || !mask[Y * w + X]) continue;
        for (let k = 0; k < 3; k++) s[k] += rgb[(Y * w + X) * 3 + k];
        n++;
      }
      if (!n) continue;
      for (let k = 0; k < 3; k++) rgb[i * 3 + k] = s[k] / n;
      next[i] = 1;
    }
  mask = next;
}
for (let y = 0; y < h; y++)
  for (let x = 0; x < w; x++) {
    const o = ((y + y0) * W + x + x0) * 4, i = y * w + x;
    for (let k = 0; k < 3; k++) data[o + k] = Math.round(rgb[i * 3 + k]);
    data[o + 3] = c[i * 4 + 3];
  }
const out = await sharp(data, { raw: { width: W, height: H, channels: 4 } }).webp({ quality: 94, alphaQuality: 100 }).toBuffer();
tex.setImage(out).setMimeType('image/webp');
await io.write(kit, doc);
console.log(`${name}: ${w}x${h} at ${x0},${y0}; ${out.length} bytes`);
