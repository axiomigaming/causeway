"""Build, bake and export the CAUSEWAY environment kit → public/assets/kit.glb.

    python3 blender/build_kit.py [--fast]

--fast bakes at quarter resolution with few AO samples (look-dev only).
"""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(__file__))
import bpy
import detnoise

# Every piece must come out the same on every run, or its group misses the bake cache: Blender's
# noise_vector is not repeatable between processes (see detnoise.py).
detnoise.install()
from mathutils import Vector

from common import reset, bake_group, ensure_uvs_packed_weighted, export_glb, textured_material, OUT, CACHE
import kit_geo as K
import materials as M
import materials_scan as MS
import cliff_surface as CS
import obstacle_geo as OG
import foliage as F
import setpieces as S
import stage as G
import jungle as J
import meso as X
from uvcheck import overlap_texels

FAST = "--fast" in sys.argv
Q = 4 if FAST else 1
T0 = time.time()


def log(*a):
    print(f"[kit {time.time() - T0:6.1f}s]", *a, flush=True)


reset()
# KIT_HASH_ONLY=1: build and pack everything, print each group's cache hash and whether the cache holds
# it, and stop before any rendering or baking (a quick determinism / cache check).
HASH_ONLY = os.environ.get("KIT_HASH_ONLY") == "1"
# Leaves are rendered first, while the scene is still empty.
if HASH_ONLY:
    leaf_img = bpy.data.images.new("foliage_atlas", 4, 4, alpha=True)
elif os.environ.get("KIT_REUSE") and "leaf" in os.environ.get("KIT_REUSE_GROUPS", "").split(","):
    # (World round 24: KIT_REUSE_GROUPS may name `leaf`: the foliage atlas from the earlier export.)
    log("reusing foliage atlas")
    leaf_img = bpy.data.images.load(os.path.join(os.environ["KIT_REUSE"], "foliage_color.png"))
    leaf_img.name = "foliage_atlas"
    leaf_img.alpha_mode = "STRAIGHT"
else:
    log("rendering foliage atlas")
    leaf_img = F.render_atlas(2048 // (2 if FAST else 1))

groups = {"stoneA": [], "stoneB": [], "floor": [], "rock": [], "wood": [], "bark": [], "leaf": [], "statue": [], "flora": [],
          "relief": [], "cliff": [], "gold": [], "jungle": []}

# ---- stone A: walls
for i, (h, ruin) in enumerate([(1.3, 0.35), (1.6, 0.55), (1.15, 0.7), (1.8, 0.4)]):
    groups["stoneA"].append(K.wall(f"wall_low_{i}", 100 + i, height=h, ruin=ruin))
for i in range(2):
    groups["stoneA"].append(K.wall(f"wall_mid_{i}", 120 + i, height=2.6, ruin=0.45, depth=0.8))
for i in range(2):
    groups["stoneA"].append(K.wall(f"wall_tall_{i}", 140 + i, height=5.2, ruin=0.3, depth=1.0, tall=True))
# Ivy draped over the ragged crests of the low and mid walls (placed with the wall, same transform).
for i, o in enumerate(list(groups["stoneA"])):
    if o.name.startswith(("wall_low_", "wall_mid_")):
        groups["leaf"].append(F.wall_ivy(o.name + "_ivy", 1100 + i, K.CRESTS[o.name], depth=0.8 if "mid" in o.name else 0.7, density=0.85))
groups["stoneA"].append(K.foundation("foundation_0", 160))
groups["stoneA"].append(K.foundation("foundation_1", 161, height=4.0))
# Round 21: broken masonry for crash debris (a raw fracture face, the fresh stone inside).
groups["stoneA"] += [K.broken_chunk(f"chunk_broken_{i}", 1500 + i, size=sz) for i, sz in enumerate([(0.9, 0.7, 0.6), (1.2, 0.6, 0.5), (0.6, 0.55, 0.7), (1.5, 0.8, 0.7)])]

# ---- stone B: architecture
groups["stoneB"] += [
    # Round 10: square glyph piers (the drum columns read Greco-Roman).
    X.square_pier("pillar_0", 200, height=5.0),
    X.square_pier("pillar_1", 201, height=5.0, broken=True),
    X.square_pier("pillar_2", 202, height=3.0, broken=True),
    K.arch("arch_0", 210),
    K.arch("arch_1", 211, span=7.2, pier_h=4.6),
    K.stairs("stairs_0", 220),
    X.stele_glyph("stele_0", 240),
    X.stele_glyph("stele_1", 241, w=1.1, h=2.4),
    K.drum("drum_0", 250),
    OG.beam_lintel("beam_lintel_0", 1410),
    OG.pillar_topple("pillar_topple_0", 1420),
    K.tower("tower_0", 260),
    K.tower("tower_1", 261, w=3.4, h=14),
]
for i in range(4):
    groups["stoneB"].append(K.rubble(f"rubble_{i}", 270 + i, n=4 + i * 2, spread=0.6 + 0.4 * i))
groups["stoneB"].append(K.rubble("debris_0", 290, n=1, spread=0, size=(0.5, 0.5)))
# ---- round 4: the vaulted tunnel, ruined facades and a lintel gate for the vanishing point, a lone column
groups["stoneB"] += [
    K.vault("vault_0", 1010),
    K.vault("vault_1", 1011),
    K.tunnel_mouth("tunnel_mouth_0", 1000),
    K.facade("facade_0", 1030),
    K.facade("facade_1", 1031, width=8.0, height=11.0, windows=1),
    K.lintel_gate("lintel_gate_0", 1020),
    K.column_lone("column_lone_0", 1040),
]

# ---- statuary and set pieces (their own atlas, so the faces get texels)
groups["statue"] += [
    S.colossal_head("head_0", 700, size=1.9),
    S.colossal_head("head_1", 701, size=2.5),
    S.guardian("guardian_0", 710),
    S.guardian("guardian_1", 711, broken=True),
    S.fallen_column("column_fallen_0", 720),
    S.fallen_column("column_fallen_1", 721, radius=0.6, n=4),
    S.colossal_hand("hand_colossal_0", 740),
    S.stepping_stones("steps_water_0", 730),
]
# Round 10: the FX door (gate_0 with relief_wall_0/1 and the gold mask as children) is drawn in the statue
# material (game.ts dressDoor), so its pieces live in the statue atlas — which now holds only near pieces
# (the pyramids and the gateway moved to their own "temple" atlas), for texel density on the door.
groups["statue"] += [X.door_slab("gate_0", 230), X.relief_wall("relief_wall_0", 740), X.relief_wall("relief_wall_1", 741)]
# Round 9: carved parapets, serpent posts and pillar capitals share the glyph atlas (and its carving).
groups["relief"] += [X.carved_wall("wall_carved_0", 1300), X.carved_wall("wall_carved_1", 1301, ruin=0.5),
                     X.serpent_post("serpent_0", 1310), X.pillar_cap("pillar_cap_0", 1320)]

# ---- floors
groups["floor"] += [
    K.floor("floor_0", 300),
    K.floor("floor_1", 301),
    K.floor("floor_2", 302, broken=0.5),
    K.floor("floor_wide_0", 303, width=10.0, length=8.0),
    K.floor("floor_narrow_0", 304, width=3.0),
]
# Rubble strewn along the wall feet and, sparser and flatter, across the path (no shadows; see track.ts).
groups["floor"] += [K.scatter(f"scatter_edge_{i}", 980 + i, n=40 + 8 * i, shards=8 + 2 * i, chunks=2 + i) for i in range(3)]
groups["floor"] += [K.scatter(f"scatter_path_{i}", 990 + i, width=4.0, n=14 + 6 * i, shards=4 + 2 * i, chunks=0, low=True) for i in range(2)]

# ---- rocks
for i in range(3):
    groups["rock"].append(K.rock_obj(f"rock_big_{i}", 400 + i, size=(12, 9, 18), detail=5))
for i in range(3):
    groups["rock"].append(K.rock_obj(f"rock_mid_{i}", 410 + i, size=(3.2, 2.6, 2.4), detail=4))

# ---- wood
groups["wood"] += [K.planks("planks_0", 500), K.planks("planks_1", 501), S.rope_rail("rope_rail_0", 510, width=3.6)]
groups["bark"] += [S.roots("roots_0", 520), S.roots("roots_1", 521, width=4.5, n=10, length=(2.0, 4.5))]
# Round 17: giant buttress roots heaved over the parapets of the "roots" sections (were hanging tubes: stakes).
groups["bark"] += [S.buttress_roots("root_giant_0", 530, n=2), S.buttress_roots("root_giant_1", 531, n=3, crest=1.3)]
# Round 11: obstacle pieces for the obstacle director (obstacle_geo.py).
groups["bark"].append(OG.log_fallen("log_fallen_0", 1400))
groups["flora"] += [
    S.lily_pads("lily_0", 800),
    S.lily_pads("lily_1", 801, n=20, spread=2.4, flowers=3),
    S.lily_pads("lily_2", 802, n=7, spread=1.0, flowers=1),
    S.moss_clump("moss_0", 810),
    S.moss_clump("moss_1", 811, radius=0.9, n=7),
    S.moss_clump("moss_2", 812, radius=0.4, n=3),
]

# ---- foliage: palms (drooping crowns built as clumps), bushes, grass, vines, ferns
for i in range(3):
    t, c = F.palm(f"palm_{i}", 600 + i, height=8 + i * 2.2)
    groups["bark"].append(t)
    me = t.data
    zmax = max(v.co.z for v in me.vertices)
    ring = [v.co for v in me.vertices if v.co.z > zmax - 0.05]
    top = sum(ring, Vector()) / len(ring)
    bpy.data.objects.remove(c)
    groups["jungle"].append(J.palm_crown(f"palm_{i}_crown", 605 + i, top))
for i in range(2):
    t, c = F.jungle_tree(f"jungle_{i}", 620 + i, height=11 + i * 3)
    groups["bark"].append(t)
    groups["leaf"].append(c)
for i in range(4):
    groups["jungle"].append(J.bush(f"bush_{i}", 640 + i, radius=0.9 + 0.35 * i, cells=("cluster_s", "broad") if i % 2 else ("cluster_s",), n=2 + i // 2))
for i in range(2):
    groups["leaf"].append(F.grass(f"grass_{i}", 660 + i, n=4 + 3 * i))
for i in range(2):
    groups["leaf"].append(F.vines(f"vines_{i}", 680 + i, width=4.0 + 2 * i, n=6 + 3 * i))
groups["leaf"].append(F.vines("vines_2", 682, width=5.0, n=12, length=(2.2, 5.0)))
# Ferns that sprout from the joints of walls and floors.
groups["jungle"].append(J.fern("fern_0", 690, 0.75))
groups["jungle"].append(J.fern("fern_1", 691, 1.0))
# ---- round 5 jungle: banks of jungle, limbs over the path, banana plants, green spilling over walls
for i in range(3):
    groups["jungle"].append(J.jungle_bank(f"jungle_bank_{i}", 1200 + i, height=1.0 + 0.15 * i))
for i in range(2):
    limb, leaves = J.canopy(f"canopy_{i}", 1210 + i, reach=7.0 + 1.2 * i, height=8.0 + 1.0 * i)
    groups["bark"].append(limb)
    groups["jungle"].append(leaves)
for i in range(2):
    groups["jungle"].append(J.banana(f"banana_{i}", 1220 + i, s=1.0 + 0.2 * i))
for i in range(2):
    groups["jungle"].append(J.spill(f"spill_{i}", 1230 + i, length=3.2 + 0.6 * i))

# ---- round 3 stage: cliffs that close in on the path, temples, a golden face gate, big trees
for i, (h, ln) in enumerate([(18, 24), (23, 24), (27, 28)]):
    r, v, t = G.cliff_set(f"cliff_wall_{i}", 900 + i, length=ln, height=h)
    groups["cliff"].append(r)
    groups["jungle"].append(v)
    groups["bark"].append(t)
# Temples share the statuary atlas (mid-distance pieces; packed tight, there is room).
# Round 8: Mesoamerican, not Khmer — talud-tablero pyramids, a corbel-vaulted gateway, an angular mask.
groups["temple"] = [X.step_pyramid("temple_0", 930), X.step_pyramid("temple_1", 931, base=12.0, tiers=4, ruin=0.6)]
s_, g_ = X.face_gate("face_gate_0", 950)
groups["temple"].append(s_)
groups["gold"].append(g_)
s_, g_ = X.idol("idol_0", 940)
groups["temple"].append(s_)
groups["gold"].append(g_)
for i in range(2):
    t, c = J.tree_big(f"tree_big_{i}", 920 + i, height=13 + 3 * i)
    groups["bark"].append(t)
    groups["jungle"].append(c)
    groups["jungle"].append(J.shrub_mass(f"shrub_mass_{i}", 925 + i, w=3.5 + 1.5 * i, h=1.5 + 0.6 * i))
groups["floor"].append(G.floor_medallion("floor_medallion_0", 960))

# Spread pieces out so baked AO only sees each piece itself.
all_objs = [o for g in groups.values() for o in g]
# World round 24: texel weights (linear, see common.ensure_uvs_packed_weighted). Measured on the shipped
# kit (review/world24/texel.mjs) every stoneB, rock and bark piece had one density, ~23 texels/m:
# the rubble, drums, pillars and lintel beside and over the runner as blurred as towers 40 m out.
# Per group: a weight moves texels between that group's pieces only (a group reused from an earlier bake
# with KIT_REUSE must keep its packing, so it carries no weights).
TEXEL = {
    # stoneB: what stands within a few metres of the lens, and the far skyline that never does.
    # (Not the facades: ruinFront stands them 8.5-10.5 m from the path. At 0.45 they fell to 5 texels/m.)
    "stoneB": [(("rubble_", "debris_", "drum_", "pillar_", "beam_lintel_", "stairs_"), 2.5), (("tower_",), 0.7)],
    # rock: the boulders on the banks beside the way; the rock islands out over the water.
    "rock": [(("rock_mid_",), 3.0), (("rock_big_",), 0.8)],
    # bark: roots at the path's edge and the log he jumps; the trees on the cliff tops.
    "bark": [(("log_fallen_",), 3.0), (("roots_", "root_giant_"), 2.0), (("cliff_wall_",), 0.6)],
    # stoneA (World round 26): the parapets beside the runner, a metre or two from the lens, were soft;
    # the footings below them (mostly under the paving's edge and the water) give up texels to them.
    "stoneA": [(("wall_low_",), 1.6), (("foundation_",), 0.55)],
    # wood (World round 26): the rail's posts and ropes stand at the lens's side on every bridge.
    "wood": [(("rope_rail_",), 2.0)],
}
# (World round 24: the jump log keeps a little moss in its furrows, not a green back; see MS.bark.)
for o in groups["bark"]:
    if o.name.startswith("log_fallen_"):
        o["moss_cut"] = 0.75
for gkey, rules in TEXEL.items():
    for o in groups[gkey]:
        for prefixes, k in rules:
            if o.name.startswith(prefixes):
                o["texel"] = k
                break
for i, o in enumerate(all_objs):
    o.location = Vector(((i % 8) * 40.0, (i // 8) * 40.0, 0))

mats = {
    "stoneA": (MS.stone_ragged("stoneA", 0.7), 4096),
    "stoneB": (M.stone("stoneB", moss=0.45, glyphs=False), 4096),
    "floor": (M.floor("floor"), 4096),
    "rock": (MS.rock("rock"), 2048),
    "wood": (M.wood("wood"), 1024),
    # (Round 24: 2048 — the roots and the jump log stand a metre or two from the lens.)
    "bark": (MS.bark("bark"), 2048),
    "statue": (M.stone("statue", moss=0.5, glyphs=False), 2048),
    "flora": (MS.flora("flora"), 1024),
    # (World round 30: the cliffs' own unwrap, material and bake: cliff_surface.py.)
    "cliff": (CS.material("cliff"), 2048),
    "gold": (M.gold("gold"), 1024),
    # Round 11: 1024, not 512: at 512 the thousands of block faces of the pyramids and the face gate
    # packed to islands smaller than a texel and baked to nothing (the gate shipped flat black, then white).
    "temple": (M.stone("temple", moss=0.5, glyphs=False), 1024),
}
# The gate and stelae carry carved glyphs: give them their own small atlas.
glyph_objs = [o for o in groups["stoneB"] if o.name.startswith(("gate_", "stele_"))]
groups["stoneB"] = [o for o in groups["stoneB"] if o not in glyph_objs]
groups["glyph"] = glyph_objs + groups.pop("relief")
# Round 10: no procedural glyph strokes (they read as smeared letters): the carving is geometry now.
# (Round 24: the ragged moss, as stoneA — the steles and pillar caps stand 2 m from the lens at the start.)
mats["glyph"] = (MS.stone_ragged("glyph", 0.35), 2048)

# KIT_REUSE=<dir> (with KIT_REUSE_GROUPS=a,b,…): for groups whose pieces and materials did not change,
# lay out the UVs exactly as a full bake does (packing is deterministic) and take the atlases from a
# previous full bake (tools/kit-atlases.mjs extracts them) instead of re-baking: hours on a shared CPU.
REUSE = os.environ.get("KIT_REUSE")
REUSE_GROUPS = set(filter(None, os.environ.get("KIT_REUSE_GROUPS", "").split(",")))


def reuse_group(objs, key):
    imgs = []
    for k, cs in (("color", "sRGB"), ("normal", "Non-Color"), ("orm", "Non-Color")):
        im = bpy.data.images.load(os.path.join(REUSE, f"{key}_{k}.png"))
        im.colorspace_settings.name = cs
        im.name = f"{key}_{k}"
        imgs.append(im)
    pbr = textured_material(key, *imgs)
    for o in objs:
        o.data.materials.clear()
        o.data.materials.append(pbr)


# Resumable: every baked group is cached in blender/cache/bake_<key>/ with a hash of its inputs (the
# packed meshes, their vertex colours, the bake size and the material scripts). A rerun after a crash
# re-bakes only the groups whose cache is missing or stale.
import hashlib
import json
import shutil

SRC_HASH = hashlib.sha256(b"".join(open(os.path.join(os.path.dirname(__file__), f), "rb").read()
                                   for f in ("materials.py", "common.py"))).hexdigest()


def group_hash(objs, key, size):
    import numpy as np
    # MAT_TAG: bump when a group's material arguments change in this file (not covered by SRC_HASH).
    MAT_TAG = {"glyph": "geom-glyphs-r10|ragged-moss-r24", "rock": "scan-r11|texel-moss-r24|tone-r26b", "cliff": f"surface-r30|{CLIFF_SRC}", "flora": "moss-r11", "temple": "uvfit-r11", "bark": "grain-r23|texel-moss-r24|pale-roots-r26", "stoneA": "tall-undersides-r11|ragged-moss-r24", "stoneB": "vault-undersides-r11|texel-r24b"}
    h = hashlib.sha256(f"{SRC_HASH}|{key}|{size}|{FAST}|{MAT_TAG.get(key, '')}".encode())
    OBJ_DIGESTS[key] = {}
    for o in objs:
        me = o.data
        h.update(o.name.encode())
        ho = hashlib.sha256()
        co = np.zeros(len(me.vertices) * 3, np.float32)
        me.vertices.foreach_get("co", co)
        parts = [np.round(co, 4).tobytes(), np.array([len(me.loops), len(me.polygons)], np.int64).tobytes()]
        for ca in me.color_attributes:
            c = np.zeros(len(ca.data) * 4, np.float32)
            ca.data.foreach_get("color", c)
            parts.append(np.round(c, 3).tobytes())
        for p in parts:
            h.update(p)
            ho.update(p)
        OBJ_DIGESTS[key][o.name] = ho.hexdigest()[:16]
    return h.hexdigest()


# (World round 30: the cliff group's unwrap, material and bake live in cliff_surface.py.)
CLIFF_SRC = hashlib.sha256(open(os.path.join(os.path.dirname(__file__), "cliff_surface.py"), "rb").read()).hexdigest()[:12]

# Per-object digests, stored with each cached group: a cache miss logs which pieces changed (some
# groups re-baked on every run; this names the culprit).
OBJ_DIGESTS = {}


def _uv_file(key):
    return os.path.join(CACHE, f"bake_{key}", "uvs.npz")


def save_uvs(objs, key):
    import numpy as np
    arrs = {}
    for o in objs:
        uv = np.zeros(len(o.data.loops) * 2, np.float32)
        o.data.uv_layers.active.data.foreach_get("uv", uv)
        arrs[o.name] = uv
    np.savez(_uv_file(key), **arrs)


def cached_group(objs, key, digest):
    """The packing is not bit-identical from run to run: the hash covers the meshes, and a hit puts
    back the very UVs the cached atlas was baked with."""
    import numpy as np
    d = os.path.join(CACHE, f"bake_{key}")
    try:
        with open(os.path.join(d, "hash.json")) as f:
            stored = json.load(f)
        if stored["hash"] != digest:
            old = stored.get("objs", {})
            changed = [n for n, v in OBJ_DIGESTS.get(key, {}).items() if old.get(n) != v]
            if old:
                log(f"  {key}: cache stale; changed pieces: {', '.join(changed) or '(none: material/settings)'}")
            return False
        uvs = np.load(_uv_file(key))
        for o in objs:
            if len(uvs[o.name]) != len(o.data.loops) * 2:
                return False
    except (OSError, ValueError, KeyError):
        return False
    for o in objs:
        o.data.uv_layers.active.data.foreach_set("uv", uvs[o.name])
    global REUSE
    keep = REUSE
    REUSE = d
    reuse_group(objs, key)
    REUSE = keep
    return True


def cache_group(key, digest):
    d = os.path.join(CACHE, f"bake_{key}")
    os.makedirs(d, exist_ok=True)
    for k in ("color", "normal", "orm"):
        shutil.copyfile(os.path.join(CACHE, f"{key}_{k}.png"), os.path.join(d, f"{key}_{k}.png"))
    save_uvs(groups[key], key)
    with open(os.path.join(d, "hash.json"), "w") as f:
        json.dump({"hash": digest, "objs": OBJ_DIGESTS.get(key, {})}, f)


def fit_uvs(objs):
    """With very many islands the packer can overflow the unit square (the temple group — face gate,
    idols, pyramids — packed to 1.77 and baked to nothing, a flat white): scale the layout back in."""
    import numpy as np
    hi = 0.0
    for o in objs:
        uv = np.zeros(len(o.data.loops) * 2, np.float32)
        o.data.uv_layers.active.data.foreach_get("uv", uv)
        if len(uv):
            hi = max(hi, float(uv.max()))
    if hi > 1.0:
        log(f"  UVs overflowed to {hi:.2f}: fitted back into the unit square")
        for o in objs:
            uv = np.zeros(len(o.data.loops) * 2, np.float32)
            o.data.uv_layers.active.data.foreach_get("uv", uv)
            o.data.uv_layers.active.data.foreach_set("uv", uv / hi)


for key, (mat, size) in mats.items():
    objs = groups[key]
    if not objs:
        continue
    reuse = bool(REUSE) and key in REUSE_GROUPS and not FAST
    # Margins in texels of the shipped (optimized, halved) atlas stay at 3–4 px.
    margin = max(2, (8 if size >= 4096 else 6 if size >= 2048 else 4) // Q)
    if key == "cliff":
        CS.unwrap(objs, size // Q, margin_px=margin)
    else:
        ensure_uvs_packed_weighted(objs, size // Q, margin_px=margin)
    fit_uvs(objs)
    if reuse:
        log(f"reuse {key} ({len(objs)} objects)")
        reuse_group(objs, key)
        continue
    # KIT_BAKE_CAP: bake no larger than this (the UVs keep the full size's packing). The shipped sets
    # are capped at 2048 px by assets:optimize, so a 2048 bake ships the same texels in a quarter of the time.
    bake_size = min(size // Q, int(os.environ.get("KIT_BAKE_CAP", "0")) or size // Q)
    # Two faces on the same texels bake as one: refuse to bake a group whose packing overlaps.
    # (Slivers where curved islands graze, well under 0.5 % of the coverage, are tolerated: the
    # shipped glyph and cliff atlases have them; a shared island is far more.)
    over, covered = overlap_texels(objs, 512)
    if over:
        log(f"  {key}: {over} of {covered} texels overlap at 512 px")
    # The cliff walls (curved, folded rock faces) pack with ~1 % slivers where islands graze; the shipped
    # cliff atlas always had them (it was reused from the base kit until round 11).
    if over > {"cliff": 0.015}.get(key, 0.005) * covered:
        raise SystemExit(f"{key}: UV islands overlap ({over} of {covered} texels at 512 px); fix the packing before baking")
    digest = group_hash(objs, key, bake_size)
    if HASH_ONLY:
        try:
            with open(os.path.join(CACHE, f"bake_{key}", "hash.json")) as f:
                hit = json.load(f)["hash"] == digest
        except (OSError, ValueError, KeyError):
            hit = False
        log(f"HASH {key} {digest[:16]} {'hit' if hit else 'MISS'} (bake {bake_size}px; the hash covers it: run with the same KIT_BAKE_CAP as the bake, 2048 in review/world11/bake.sh)")
        continue
    if cached_group(objs, key, digest):
        log(f"cached {key} ({len(objs)} objects)")
        continue
    log(f"bake {key} ({len(objs)} objects, {bake_size}px)")
    if key == "cliff":
        CS.bake(objs, mat, key, bake_size, ss=1 if FAST else 2, ao_samples=8 if FAST else 32)
    else:
        bake_group(objs, mat, key, bake_size, ao_samples=6 if FAST else 20, ao_strength=0.6 if key != "rock" else 0.7)
    cache_group(key, digest)
    log(f"cached {key} for reruns")

if HASH_ONLY:
    log("hash only: done")
    sys.exit(0)
leaf_mat = textured_material("leaf", leaf_img, None, None, alpha=True)
for o in groups["leaf"]:
    o.data.materials.clear()
    o.data.materials.append(leaf_mat)
# Round 5 clumps carry authored normals: a material of their own keeps the loader from rebuilding
# them (track.ts merges them back into the `leaf` draw calls). Same image, so no extra bytes.
jungle_mat = textured_material("leaf_jungle", leaf_img, None, None, alpha=True)
# A glTF-visible difference, or the optimizer's dedup() folds it into M_leaf (and the loader then
# rebuilds the clumps' normals). The runtime never reads this roughness (track.ts restyles the leaves).
next(n for n in jungle_mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED").inputs["Roughness"].default_value = 0.8
for o in groups["jungle"]:
    o.data.materials.clear()
    o.data.materials.append(jungle_mat)

for o in all_objs:
    o.location = (0, 0, 0)

export_glb(os.environ.get("KIT_OUT", os.path.join(OUT, "kit.glb")), all_objs, quality=82)
log("done")
