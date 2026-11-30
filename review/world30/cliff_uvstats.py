"""Texel density and stretch of the shipped cliff walls (kit.glb), as cliff_surface.stats measures them.

    python3 review/world30/cliff_uvstats.py public/assets/kit.glb
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "blender"))
import bpy
from common import reset
import cliff_surface as CS

reset()
bpy.ops.import_scene.gltf(filepath=sys.argv[-1])
objs = [o for o in bpy.data.objects if o.type == "MESH" and o.name.startswith("cliff_wall_") and o.name.count("_") == 2]
for o in objs:
    bpy.context.view_layer.objects.active = o
    o.select_set(True)
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
print("STATS", json.dumps(CS.stats(objs, 2048)))
