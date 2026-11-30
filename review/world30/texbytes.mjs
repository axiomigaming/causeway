// Atlas sizes and bytes per kit set (the cliff and rock atlases listed, every texture summed).
//   node review/world30/texbytes.mjs public/assets/kit.glb public/assets/kit.high.glb public/assets/kit.mobile.glb
import { statSync } from 'node:fs';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import sharp from 'sharp';

await MeshoptDecoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
const re = new RegExp(process.env.TEX ?? '^(cliff|rock)_');
for (const f of process.argv.slice(2)) {
  const doc = await io.read(f);
  let tot = 0;
  const name = f.split('/').pop();
  for (const t of doc.getRoot().listTextures()) {
    const m = await sharp(Buffer.from(t.getImage())).metadata();
    tot += t.getImage().byteLength;
    if (re.test(t.getName())) console.log(`${name.padEnd(18)} ${t.getName().padEnd(14)} ${String(m.width).padStart(5)} px ${String(t.getImage().byteLength).padStart(9)} B`);
  }
  console.log(`${name.padEnd(18)} all textures ${tot} B, file ${statSync(f).size} B`);
}
