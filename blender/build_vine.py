"""World round 31: render the hanging vine's cell of the leaf atlas alone (foliage.build_vine), for
tools/kit-cell.mjs to set into the shipped kit without re-baking anything else.

    python3 blender/build_vine.py          -> blender/cache/leaf_vine.png
    node tools/kit-cell.mjs public/assets/kit.glb foliage_color blender/cache/leaf_vine.png 0.5 0 0.625 0.25
    npm run assets:optimize
"""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
import bpy  # noqa: F401  (first: it brings mathutils)
import detnoise

detnoise.install()
from common import reset
import foliage as F

reset()
F.render_atlas(only={"vine"})
