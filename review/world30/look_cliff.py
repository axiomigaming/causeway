"""Look-dev: the baked cliff walls (blender/cache/cliff_kit.glb, or the shipped kit) from the way.

    python3 review/world30/look_cliff.py <kit or cliff_kit .glb> <out prefix>

Two views as the chase sees a cliff section: down the way with a face 9 m out on the right (20-40 m of
it in frame) and a face 4 m from the lens; each lit by a low sun and again in shade (sky only).
"""
import math
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "blender"))
import bpy
from common import reset, preview

src, prefix = sys.argv[-2], sys.argv[-1]
reset()
bpy.ops.import_scene.gltf(filepath=src)
keep = [o for o in bpy.data.objects if o.type == "MESH" and o.name == "cliff_wall_1"]
for o in list(bpy.data.objects):
    if o.type == "MESH" and o not in keep:
        bpy.data.objects.remove(o)
# (glTF import: the pieces come in Y-up converted to Blender's Z-up, the face toward -X as modelled.)
a = keep[0]
a.location = (9.0, 14.0, 0.0)
# A grey ground at the water line.
bpy.ops.mesh.primitive_plane_add(size=400, location=(0, 0, 0.0))
g = bpy.context.active_object
gm = bpy.data.materials.new("ground")
gm.use_nodes = True
gm.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.03, 0.05, 0.05, 1)
g.data.materials.append(gm)
for tag, sun in (("sun", (28, 0, 230)), ("shade", (28, 0, 40))):
    preview(f"{prefix}-far-{tag}.png", (0.0, -6.0, 2.6), (6.0, 30.0, 6.0), lens=24, res=(960, 540), samples=16, sun=sun)
    preview(f"{prefix}-near-{tag}.png", (4.6, 6.0, 1.8), (8.0, 14.0, 3.0), lens=24, res=(960, 540), samples=16, sun=sun)
