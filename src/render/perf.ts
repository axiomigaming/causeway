import * as THREE from 'three';

/**
 * The sky panorama as the background cube (perf round 9). three converts an equirect background to a
 * cube render target `image.height` texels square with mipmaps and a depth buffer per face: for the
 * 4096×2048 panorama that was 2048² × 6 faces (128 MB of colour with mips, 96 MB of depth) on every
 * device, phone Low included, plus a 2.5 s software upload of the panorama's own mips on first draw.
 * A face of a quarter of the panorama's width carries all of its detail (its texel density at the
 * horizon is the panorama's own), and the box needs no depth buffer: 1024² × 6 with mips, ~32 MB.
 *
 * The water still samples the panorama (2D). With `lean` (the phone asset set), the full panorama
 * is only the conversion's source: it is uploaded without mips, the water gets a half-size copy
 * (2048×1024 with mips: its reflection is rippled and fogged, and was sampled at low mip levels anyway),
 * and the full one is released from the GPU once converted (its image stays for a context restore).
 */
export class SkyCube {
  readonly target: THREE.WebGLCubeRenderTarget;
  /** The panorama for the water's reflection. */
  readonly water: THREE.Texture;

  constructor(
    private renderer: THREE.WebGLRenderer,
    private pano: THREE.Texture,
    private lean: boolean,
  ) {
    const img = pano.image as { width: number; height: number };
    const size = Math.min(1024, THREE.MathUtils.ceilPowerOfTwo(Math.max(16, Math.round(img.width / 4))));
    this.target = new THREE.WebGLCubeRenderTarget(size, { depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, type: pano.type, colorSpace: pano.colorSpace as THREE.ColorSpace });
    if (lean) {
      pano.generateMipmaps = false;
      pano.minFilter = THREE.LinearFilter;
      this.water = halfSize(pano);
    } else {
      // The water samples it trilinearly: upload it with its mips before the conversion samples it.
      renderer.initTexture(pano);
      this.water = pano;
    }
    this.convert();
  }

  get texture(): THREE.CubeTexture {
    return this.target.texture;
  }

  /** (Again after a context restore: the cube's texels lived only on the GPU.) */
  convert(): void {
    const { pano, target } = this;
    const mat = new THREE.ShaderMaterial({
      name: 'SkyFromPanorama',
      uniforms: { tEquirect: { value: pano } },
      vertexShader: /* glsl */ `
        varying vec3 vWorldDirection;
        void main() {
          vWorldDirection = normalize((modelMatrix * vec4(position, 0.0)).xyz);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D tEquirect;
        varying vec3 vWorldDirection;
        #include <common>
        void main() { gl_FragColor = texture2D(tEquirect, equirectUv(normalize(vWorldDirection))); }`,
      side: THREE.BackSide,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
    });
    const box = new THREE.Mesh(new THREE.BoxGeometry(5, 5, 5), mat);
    // (As three's own conversion: the source's mips would blur the poles.)
    const minFilter = pano.minFilter;
    if (minFilter === THREE.LinearMipmapLinearFilter) pano.minFilter = THREE.LinearFilter;
    new THREE.CubeCamera(1, 10, target).update(this.renderer, box);
    pano.minFilter = minFilter;
    box.geometry.dispose();
    mat.dispose();
    if (this.lean) pano.dispose();
  }

  dispose(): void {
    this.target.dispose();
    if (this.water !== this.pano) this.water.dispose();
  }
}

/** A half-size copy of an image texture (canvas, high-quality resampling), sRGB, with mips. */
function halfSize(src: THREE.Texture): THREE.Texture {
  const img = src.image as CanvasImageSource & { width: number; height: number };
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, img.width >> 1);
  cv.height = Math.max(1, img.height >> 1);
  const c = cv.getContext('2d')!;
  c.imageSmoothingEnabled = true;
  c.imageSmoothingQuality = 'high';
  c.drawImage(img, 0, 0, cv.width, cv.height);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = src.colorSpace;
  t.mapping = src.mapping;
  t.wrapS = src.wrapS;
  t.wrapT = src.wrapT;
  t.anisotropy = src.anisotropy;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.flipY = src.flipY;
  return t;
}

/**
 * Compile every program a round can need, before the first one (perf round 9b).
 *
 * three keys a program by where it draws as well: `compileAsync` with no render target set compiled the
 * whole scene for the screen (sRGB out), while the composer draws it into a linear half-float buffer. So
 * the set made at load was never used, the first frame compiled its own, and whatever was hidden until
 * then (spray, foam, the escape's light) compiled at its first use, mid-fall. The target is set first now.
 * `cast`: meshes for the materials the scene does not hold yet. The depth programs (the shadow
 * pass has its own) come from one real draw into a pixel.
 */
export async function rehearse(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, cast: THREE.Mesh[], sun: THREE.DirectionalLight): Promise<void> {
  const group = new THREE.Group();
  for (const m of cast) {
    m.castShadow = true;
    m.receiveShadow = !m.userData.unshaded; // (part of the program's key)
    m.frustumCulled = false;
    group.add(m);
  }
  // (At the sun's target, a millimetre big: inside its shadow box, seen by nobody.)
  group.position.copy(sun.target.position);
  group.scale.setScalar(1e-3);
  scene.add(group);
  const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
  const parallel = renderer.extensions.has('KHR_parallel_shader_compile');
  renderer.setRenderTarget(rt);
  if (parallel) {
    const done = renderer.compileAsync(scene, camera);
    renderer.setRenderTarget(null);
    await done;
    renderer.setRenderTarget(rt);
  } else renderer.compile(scene, camera); // (compileAsync would warn, and wait for nothing.)
  renderer.render(scene, camera);
  renderer.setRenderTarget(null);
  rt.dispose();
  scene.remove(group);
}

/**
 * Upload everything the run can show before it starts: every texture of the given materials and
 * every geometry under `roots` (section variants are only instanced as the route grows, so without
 * this their first appearance uploads megabytes mid-run). Draws once into a 1×1 target with a plain
 * material; programs are compiled separately (compileAsync).
 */
export function warmUp(renderer: THREE.WebGLRenderer, roots: THREE.Object3D[], materials: Iterable<THREE.Material> = []): { geometries: number; textures: number } {
  const textures = new Set<THREE.Texture>();
  const addTextures = (m: THREE.Material) => {
    for (const v of Object.values(m)) if ((v as THREE.Texture | null)?.isTexture) textures.add(v as THREE.Texture);
  };
  for (const m of materials) addTextures(m);
  const scene = new THREE.Scene();
  const plain = new THREE.MeshBasicMaterial();
  const geos = new Set<THREE.BufferGeometry>();
  for (const root of roots)
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || geos.has(mesh.geometry)) return;
      geos.add(mesh.geometry);
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) addTextures(m);
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh || (mesh as THREE.InstancedMesh).isInstancedMesh) return;
      const proxy = new THREE.Mesh(mesh.geometry, plain);
      proxy.frustumCulled = false;
      scene.add(proxy);
    });
  for (const t of textures) renderer.initTexture(t);
  const rt = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: true });
  const cam = new THREE.PerspectiveCamera();
  const prev = renderer.getRenderTarget();
  const shadows = renderer.shadowMap.autoUpdate;
  renderer.shadowMap.autoUpdate = false;
  renderer.setRenderTarget(rt);
  renderer.render(scene, cam);
  renderer.setRenderTarget(prev);
  renderer.shadowMap.autoUpdate = shadows;
  rt.dispose();
  plain.dispose();
  return { geometries: geos.size, textures: textures.size };
}

/**
 * Texture sampling for every world material (clarity, round 12): the GPU's full anisotropy (up to
 * 16×) so floor planks and wall courses seen at a grazing angle keep their detail instead of
 * shimmering into a dotted moiré, and trilinear mips. Colour spaces are only checked, never
 * changed: the loader already marks base colour / emissive sRGB and data maps linear, and one image
 * can sit in two slots (a leaf atlas used as `map` and as `alphaMap`). Forcing the data slot linear
 * there undid the colour slot's sRGB decode and washed the jungle out to a pale grey (round 12 fix).
 * Returns the textures changed and any colour-space mismatches (for QA).
 */
export function tuneTextures(renderer: THREE.WebGLRenderer, roots: THREE.Object3D[], materials: Iterable<THREE.Material> = []): { changed: number; mismatches: string[] } {
  const maxAniso = Math.min(16, renderer.capabilities.getMaxAnisotropy());
  const SLOTS = ['map', 'emissiveMap', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'bumpMap', 'alphaMap'];
  const COLOR = new Set(['map', 'emissiveMap']);
  const seenM = new Set<THREE.Material>();
  const seenT = new Set<THREE.Texture>();
  const mismatches: string[] = [];
  let changed = 0;
  const tune = (m: THREE.Material) => {
    if (seenM.has(m)) return;
    seenM.add(m);
    const rec = m as unknown as Record<string, THREE.Texture | null | undefined>;
    for (const k of SLOTS) {
      const t = rec[k];
      if (!t?.isTexture || (t as THREE.DataTexture).isDataTexture) continue;
      if (COLOR.has(k) !== (t.colorSpace === THREE.SRGBColorSpace)) mismatches.push(`${m.name || m.type}.${k}: ${t.colorSpace || 'none'}`);
      if (seenT.has(t)) continue;
      seenT.add(t);
      let dirty = false;
      if (t.anisotropy < maxAniso) ((t.anisotropy = maxAniso), (dirty = true));
      if (t.minFilter === THREE.LinearFilter || t.minFilter === THREE.NearestFilter || t.minFilter === THREE.LinearMipmapNearestFilter) {
        t.minFilter = THREE.LinearMipmapLinearFilter;
        t.generateMipmaps = true;
        dirty = true;
      }
      if (dirty) ((t.needsUpdate = true), changed++);
    }
  };
  for (const m of materials) tune(m);
  for (const root of roots)
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) tune(m);
    });
  return { changed, mismatches };
}
