"""World round 30: re-unwrap and re-bake the cliff walls alone, then splice them into the shipped kit.

    python3 blender/build_cliff.py [--fast | --half] [--stats-only]
    node tools/kit-splice.mjs public/assets/kit.glb blender/cache/cliff_kit.glb public/assets/kit.glb M_cliff
    npm run assets:optimize

The pieces are built exactly as build_kit.py builds them (stage.cliff_set, the same seeds and sizes;
their plants and crest trees are discarded: the splice keeps the shipped ones), unwrapped and baked
with cliff_surface.py, and exported with only the M_cliff material. A full kit build does the same for
the cliff group (build_kit.py calls cliff_surface for it).

--fast bakes at quarter size, --half at half size without supersampling (look-dev); --stats-only stops
after the unwrap and prints its numbers. Passes are kept in blender/cache/cliff_passes/<digest>.
"""
import json
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(__file__))
import bpy
import detnoise

detnoise.install()
from mathutils import Vector

from common import CACHE, export_glb, reset
import cliff_surface as CS
import stage as G
from uvcheck import overlap_texels

FAST = "--fast" in sys.argv
# --half: half size, no supersampling (an in-game look in a few minutes).
HALF = "--half" in sys.argv
Q = 4 if FAST else 2 if HALF else 1
SIZE = 2048
CREASE = 50
T0 = time.time()


def log(*a):
    print(f"[cliff {time.time() - T0:6.1f}s]", *a, flush=True)


reset()
# (As the kit's bake: the world's AO distance. build_kit.py's world is the foliage atlas's sky, at
# Blender's default distance.)
w = bpy.data.worlds.new("bake")
bpy.context.scene.world = w
objs = []
for i, (h, ln) in enumerate([(18, 24), (23, 24), (27, 28)]):
    r, v, t = G.cliff_set(f"cliff_wall_{i}", 900 + i, length=ln, height=h)
    bpy.data.objects.remove(v)
    bpy.data.objects.remove(t)
    objs.append(r)
log("built", [(o.name, len(o.data.polygons)) for o in objs])
# Resumable: the passes and the UVs they were baked on are kept under a digest of the inputs (the
# packing is not bit-identical from run to run).
import hashlib
import numpy as np

import inspect


def _digest(*parts):
    return hashlib.sha256("|".join(str(p) for p in parts).encode()).hexdigest()[:16]


# The UVs (and the occlusion, which only the geometry and the UVs decide) under the unwrap's inputs; the
# material's passes under the material's, within them.
here = os.path.dirname(__file__)
uv_key = _digest(open(os.path.join(here, "stage.py")).read(), *(inspect.getsource(f) for f in (CS.unwrap, CS._islands, CS._kind, CS._island)),
                 CS.SHRINK, CS.BAND, CS.METHOD, CS.UNDER_Z, SIZE, Q)
mat_key = _digest(inspect.getsource(CS.material), inspect.getsource(CS.bake), open(os.path.join(here, "materials.py")).read(), CREASE, FAST, HALF)
UVDIR = os.path.join(CACHE, "cliff_passes", uv_key)
PASSES = os.path.join(UVDIR, mat_key)
uvf = os.path.join(UVDIR, "uvs.npz")
if os.path.exists(uvf):
    uvs = np.load(uvf)
    for o in objs:
        o.data.uv_layers.new(name="UVMap")
        o.data.uv_layers.active.data.foreach_set("uv", uvs[o.name])
    log("UVs from", UVDIR)
else:
    CS.unwrap(objs, SIZE // Q, margin_px=max(2, 6 // Q))
    os.makedirs(UVDIR, exist_ok=True)
    arrs = {}
    for o in objs:
        uv = np.zeros(len(o.data.loops) * 2, np.float32)
        o.data.uv_layers.active.data.foreach_get("uv", uv)
        arrs[o.name] = uv
    np.savez(uvf, **arrs)
st = CS.stats(objs, SIZE)
log("uv", json.dumps(st))
over, covered = overlap_texels(objs, 512)
log(f"overlap {over} of {covered} texels at 512 px")
if "--stats-only" in sys.argv:
    sys.exit(0)
if over > 0.005 * covered:
    raise SystemExit("cliff UV islands overlap; fix the unwrap before baking")
# Spread out so each piece's AO sees only itself (as build_kit.py).
for i, o in enumerate(objs):
    o.location = Vector((i * 60.0, 0, 0))
# (World round 31: the shading creases at 50 degrees, not stage.py's 32: with the mesh's 0.7 m quads each
# triangle stood out as a lit or a black splinter in the low sun. The broken planes are in the relief now.)
for o in objs:
    o.data.set_sharp_from_angle(angle=math.radians(CREASE))
mat = CS.material("cliff")
CS.bake(objs, mat, "cliff", SIZE // Q, ss=1 if FAST or HALF else 2, ao_samples=8 if FAST else 32, pass_dir=PASSES, ao_dir=UVDIR)
for o in objs:
    o.location = (0, 0, 0)
out = os.environ.get("CLIFF_OUT", os.path.join(CACHE, "cliff_kit.glb"))
export_glb(out, objs, quality=82)
log("done", out)
