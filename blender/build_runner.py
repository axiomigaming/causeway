"""The runner → public/assets/runner.glb.

The body is the owner-supplied character (blender/sources/runner, see PROVENANCE.md) exactly as
supplied — his face and hair, the cream henley with rolled sleeves, blue-grey jeans, the brown leather
cross-harness and holster, the boots — rigged here, locally, onto the CAUSEWAY skeleton (never uploaded
to an auto-rigging or animation service) and driven by all of our clips.

Pipeline:
  1. Source (char_source.py): import, Z-up / +Y forward, scaled to the game's 1.81 m stature, welded,
     smooth-shaded (sharp only at real creases), area-weighted custom normals.
  2. Maps (char_paint.py): the supplied albedo and normal untouched; roughness + metallic packed to ORM.
  3. Rig (char_rig.py): joints measured from cross-sections; bone heat on a closed voxel proxy, repaired
     at the crotch, flanks, boots and hands; A-pose → our rest pose (arms down, feet under the hips)
     baked and applied, so the clips read as authored.
  4. Animate (runner_anim.py: every clip regenerated on this rig; the contact solver and gait IK take
     their leg lengths and soles from it) and export (PNG maps: tools/optimize-assets.mjs encodes once).

    python3 blender/build_runner.py [--preview[=model|run|react|react2|all]] [--reuse]
    python3 blender/build_runner.py --procedural …   (the round-1…4 sculpted character, build_runner_procedural.py)

`--reuse` skips 1–3 and loads the last built model from blender/cache (for animation work).
"""
import os
import runpy
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

if "--procedural" in sys.argv:
    runpy.run_path(os.path.join(HERE, "build_runner_procedural.py"), run_name="__main__")
    sys.exit(0)

import bpy  # noqa: E402
from mathutils import Matrix, Vector  # noqa: E402

from common import reset, export_glb, textured_material, OUT, CACHE  # noqa: E402
import char_sculpt as S  # noqa: E402
import char_source as CS  # noqa: E402
import char_paint as CP  # noqa: E402
import char_rig as R  # noqa: E402

PREVIEW = next((a.split("=", 1)[1] if "=" in a else "all" for a in sys.argv if a.startswith("--preview")), None)
REUSE = "--reuse" in sys.argv
MODEL_BLEND = os.path.join(CACHE, "runner_src_model.blend")
TEXDIR = os.path.join(CACHE, "runner_src")
FPS = 30


def build_model():
    reset()
    bpy.context.scene.render.fps = FPS
    os.makedirs(TEXDIR, exist_ok=True)
    body = CS.load()
    CS.weld_and_smooth(body)
    CS.relax_crown(body)
    tex = CP.source_maps(CS.SRC, TEXDIR)
    J = CS.landmarks(body)
    rig = R.build_rig(J)
    rig["sole"] = [J["heel.L"].y - J["ankle.L"].y, J["toe.L"].y - J["ankle.L"].y, J["tip.L"].y - J["ankle.L"].y, J["ankle.L"].z]
    R.heat_skin(rig, body)
    R.repair(body, J)
    hue, sat, val = CP.vertex_hsv(body, tex["color"])
    R.gear(body, J, (hue < 33) & (sat > 0.42) & (val < 0.72), rig)
    leather = (hue < 33) & (sat > 0.42) & (val < 0.72)
    cls = CP.refine_classes(body, hue, sat, val, leather)
    jeans = ((hue > 150) & (hue < 270)) | ((sat < 0.22) & (val < 0.33))
    R.soft_bones(body, J, rig, [int(c) if c else (4 if jn else 5) for c, jn in zip(cls, jeans)])
    R.arm_clean(body, rig)
    # (On the final weights: cut where they now part the arm from the flank. The cut adds cap vertices, so the
    # per-vertex colours are taken again.)
    R.unweld(body, rig, tex["color"], tex["orm"])
    hue, sat, val = CP.vertex_hsv(body, tex["color"])
    R.bind(body, rig)
    CP.refine_orm(body, tex, hue, sat, val, (hue < 33) & (sat > 0.42) & (val < 0.72))
    CP.delight_albedo(body, tex, hue, sat, val, (hue < 33) & (sat > 0.42) & (val < 0.72))
    R.recap_texels(body, tex)
    R.repose(rig, body, J)
    # The sole as it now stands: the ankle's height above the lowest point of the boot (left).
    ank = rig.data.bones["foot.L"].head_local
    zmin = min(v.co.z for v in body.data.vertices if v.co.x > 0.03 and v.co.z < 0.05)
    s_ = list(rig["sole"])
    s_[3] = ank.z - zmin
    rig["sole"] = s_
    R.set_rolls(rig)
    for m in list(body.modifiers):
        body.modifiers.remove(m)
    CS.weighted_normals(body)
    imgs = []
    for k in ("color", "normal", "orm"):
        im = bpy.data.images.load(tex[k])
        im.name = f"runner_{k}"
        if k != "color":
            im.colorspace_settings.name = "Non-Color"
        imgs.append(im)
    mat = textured_material("runner", *imgs)
    body.data.materials.clear()
    body.data.materials.append(mat)
    mesh = body
    mesh.name = mesh.data.name = "runner_mesh"
    R.finish(mesh, rig)
    R.bind(mesh, rig)
    print("runner tris:", S.tri_count(mesh), flush=True)
    return rig, mesh


if REUSE and os.path.exists(MODEL_BLEND):
    bpy.ops.wm.open_mainfile(filepath=MODEL_BLEND)
    rig = bpy.data.objects["runner"]
    mesh = bpy.data.objects["runner_mesh"]
    for a in list(bpy.data.actions):
        bpy.data.actions.remove(a)
    for o in list(bpy.data.objects):
        if o not in (rig, mesh):
            bpy.data.objects.remove(o)
else:
    rig, mesh = build_model()
    if not PREVIEW or "--save" in sys.argv:
        bpy.ops.file.pack_all()
        bpy.ops.wm.save_as_mainfile(filepath=MODEL_BLEND, compress=True)



def gusset(rig, mesh):
    """The seat of the jeans between the thighs. The cut that parts the legs (char_rig.unweld) goes up into the
    crotch, and stood on parted feet a chink of sunlit floor showed through under the fly: a small patch of the jeans' own
    cloth, carried by the hips, closes it."""
    import bmesh
    import numpy as np
    if mesh.get("gusset"):
        return
    M = mesh.matrix_world.inverted()
    b = rig.data.bones
    z = 0.5 * (b["thigh.L"].head_local.z + b["thigh.R"].head_local.z)
    y = 0.5 * (b["thigh.L"].head_local.y + b["thigh.R"].head_local.y)
    names = {g.index: g.name for g in mesh.vertex_groups}
    me = mesh.data
    bm = bmesh.new()
    bm.from_mesh(me)
    uv = bm.loops.layers.uv.active
    dl = bm.verts.layers.deform.active
    # The cloth's texel: the thighs' inner faces just under the crotch, the middle one by colour.
    im = bpy.data.images["runner_color"]
    W, H = im.size
    px = np.array(im.pixels[:], dtype=np.float32).reshape(H, W, 4)[..., :3]
    cand = []
    for f in bm.faces:
        c = mesh.matrix_world @ f.calc_center_median()
        if abs(c.x) < 0.09 and z - 0.3 < c.z < z - 0.08 and all(v[dl] and names[max(v[dl].items(), key=lambda kv: kv[1])[0]].startswith("thigh") for v in f.verts):
            u = f.loops[0][uv].uv
            cand.append((float(px[min(H - 1, int(u.y * H)), min(W - 1, int(u.x * W))].sum()), u.copy()))
    cand.sort(key=lambda t: t[0])
    tex = cand[len(cand) // 2][1]
    n0 = len(bm.verts)
    mat = M @ Matrix.Translation((0, y, z - GUSSET[3])) @ Matrix.Diagonal((GUSSET[0], GUSSET[1], GUSSET[2], 1.0))
    new = bmesh.ops.create_uvsphere(bm, u_segments=12, v_segments=8, radius=1.0, matrix=mat)["verts"]
    hips = next(i for i, n in names.items() if n == "hips")
    for v in new:
        v[dl][hips] = 1.0
        for f in v.link_faces:
            f.smooth = True
            f.material_index = 0
            for lo in f.loops:
                lo[uv].uv = tex
    bm.to_mesh(me)
    bm.free()
    me.update()
    mesh["gusset"] = 1
    print(f"  gusset: {len(new)} verts from {n0}, texel of {len(cand)}", flush=True)


# Half width, half depth, half height and how far under the hip joints (m).
GUSSET = (0.06, 0.07, 0.05, 0.075)
gusset(rig, mesh)

import runner_anim  # noqa: E402

bpy.context.scene.render.fps = FPS
runner_anim.build(rig)
if PREVIEW:
    runner_anim.previews(rig, PREVIEW)
    sys.exit(0)
def tint_scalp(rig):
    """From above and behind under the sun, the crown and back of the head (the supplied albedo's hair
    there is the brow's mid brown, blurred) read as a bald, skin-coloured scalp. Those texels are darkened
    under a feathered UV mask (the brow's hue, ~30% darker) and kept matte, with no metal."""
    import numpy as np
    from PIL import Image, ImageDraw, ImageFilter
    body = bpy.data.objects["runner_mesh"]
    me = body.data
    M = body.matrix_world
    head = rig.matrix_world @ rig.data.bones["head"].head_local
    uv = me.uv_layers.active.data
    col = bpy.data.images["runner_color"]
    W, H = col.size
    px = np.array(col.pixels[:], dtype=np.float32).reshape(H, W, 4)
    back = Image.new("L", (W, H), 0)
    front = Image.new("L", (W, H), 0)
    db, df = ImageDraw.Draw(back), ImageDraw.Draw(front)
    for p in me.polygons:
        c = M @ p.center
        n = (M.to_3x3() @ p.normal).normalized()
        rel = c - head
        if rel.length > 0.17 or rel.z < 0.02:
            continue
        poly = [(uv[li].uv.x * W, (1 - uv[li].uv.y) * H) for li in p.loop_indices]
        if n.y > 0.35 and rel.z > 0.13:
            df.polygon(poly, fill=255)  # the hair over the brow (+Y is his front)
        elif n.y < 0.25 and (n.z > 0.25 or n.y < -0.3) and rel.z > 0.05:
            db.polygon(poly, fill=255)  # crown and back of the head
    fm = np.array(front)[::-1] > 0  # image rows run bottom-up in Blender's pixel buffer
    bm = np.array(back)[::-1] > 0
    if fm.sum() < 50 or bm.sum() < 50:
        print("  tint_scalp: masks empty, skipped", flush=True)
        return
    fr = px[fm][:, :3]
    lum = fr.mean(axis=1)
    hair = fr[lum < np.percentile(lum, 40)]  # the hair at the brow, not the skin of the forehead under it
    bk = np.median(px[bm][:, :3], axis=0)
    print(f"  tint_scalp: front hair {np.round(np.median(hair, axis=0), 3)} back {np.round(bk, 3)}", flush=True)
    gain = np.median(hair, axis=0) / np.maximum(bk, 1e-3)
    # (Same colour as the brow in the texture, but the crown faces the sun: it is taken ~30% darker still,
    # as hair reads against the sky, and it must not read as skin.)
    gain = np.clip(gain * 0.7, 0.4, 0.75)
    feather = np.array(back.filter(ImageFilter.GaussianBlur(4)))[::-1].astype(np.float32) / 255.0
    px[..., :3] *= 1.0 - feather[..., None] * (1.0 - gain[None, None, :])
    col.pixels.foreach_set(px.ravel())
    col.pack()
    orm = bpy.data.images["runner_orm"]
    po = np.array(orm.pixels[:], dtype=np.float32).reshape(H, W, 4)
    print(f"  tint_scalp: orm back {np.round(np.median(po[bm], axis=0), 3)} front {np.round(np.median(po[fm], axis=0), 3)}", flush=True)
    po[..., 1] = np.maximum(po[..., 1], feather * 0.85)  # roughness (G): matte hair
    po[..., 2] *= 1.0 - feather  # metallic (B): none
    orm.pixels.foreach_set(po.ravel())
    orm.pack()
    print(f"  tint_scalp: {int(bm.sum())} texels, gain {np.round(gain, 2)}", flush=True)


tint_scalp(rig)
# The clips are authored from frame 1 and the runtime reads clip seconds as (frame − 1) / 30, but the
# exporter writes a key's time as frame / 30: every clip started with a one-frame hold (three.js holds the
# first key before it), and a gait cycle froze a frame at each wrap (the left strike: the planted foot
# rode the floor ~9 cm). Shift every action to start on frame 0.
for act in bpy.data.actions:
    for fc in act.fcurves:
        for kp in fc.keyframe_points:
            kp.co.x -= 1
            kp.handle_left.x -= 1
            kp.handle_right.x -= 1
        fc.update()
export_glb(os.path.join(OUT, "runner.glb"), [rig, mesh], anim=True, webp=False)
os._exit(0)  # bpy can crash on interpreter teardown after an export
