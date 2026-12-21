"""World round 30: the cliff faces' surface, unwrapped and baked properly.

The cliff walls (stage.cliff_wall: 18-27 m faces, 24-28 m long, ~1350 m2 each) shared the kit's generic
unwrap — smart projection at 60 degrees, hundreds of small islands cut wherever the strata fold — and
a material whose moss and algae streaks were noise stretched twelvefold down the face and whose grain
and cracks were finer than a texel. Shipped: ~22 texels/m (the atlas a little under half covered),
the streaks a smear, in shade a flat clay.

Here:
  unwrap(objs, size, margin_px)  one island per sheet of each cliff (the face, the top, the two ends; the
                                 face's foot under the water its own island), each flattened by
                                 angle-based unwrap (the face's folds and steps keep their true lengths),
                                 one texel density for all of them, then the sheets nobody sees from the
                                 way (the sloping top behind the crest, the foot under the opaque water)
                                 given a fraction of it, and packed;
  material(name)                 sandstone with real structure at the scales a texel holds (0.1-3 m):
                                 the beds (vertex colour, stage._sub_beds), lamination inside them,
                                 vertical joints and a crack network cut into the relief and dark in
                                 their depth, fracture facets, varnish runs no more than 3x longer than
                                 wide, lichen, moss on the shelves, the wet foot;
  bake(objs, mat, name, size)    colour and normal baked at twice the atlas and box-filtered down (no
                                 sub-texel aliasing), roughness, occlusion (Cycles AO) and the material's
                                 own cavity (its joints and cracks) multiplied into the colour.
"""
import math
import os

import bmesh
import bpy
import numpy as np
from mathutils import Vector

import materials as M
from common import CACHE, L, N, hexcol, maprange, math_node, mix, nodes_clear, ramp, textured_material

# Linear texel scale per island kind (1 = the face's density).
SHRINK = {"face": 1.0, "end": 1.0, "top": 0.35, "under": 0.25}
# The face's foot below this (m, the water line at 0) is under the water (opaque) on every placement.
UNDER_Z = -0.6


# The face and the ends are cut into bands this tall (m): one sheet flattened whole spread its density
# ±15 % and stretched its folds.
BAND = float(os.environ.get("CLIFF_BAND", "0"))
METHOD = os.environ.get("CLIFF_UV_METHOD", "ANGLE_BASED")


def _kind(sheet, z):
    if sheet == 1:
        return "top"
    if sheet in (2, 3):
        return "end"
    return "under" if z < UNDER_Z else "face"


def _island(sheet, z):
    k = _kind(sheet, z)
    if BAND > 0 and k in ("face", "end"):
        return f"{k}{sheet}:{int((z - UNDER_Z) // BAND)}"
    return f"{k}{sheet}"


def unwrap(objs, size, margin_px=6):
    """See the module docstring. Needs the `sheet` face attribute stage.cliff_wall writes."""
    kinds = {}
    for o in objs:
        me = o.data
        if not me.uv_layers:
            me.uv_layers.new(name="UVMap")
        bm = bmesh.new()
        bm.from_mesh(me)
        sl = bm.faces.layers.int.get("sheet")
        if sl is None:
            raise SystemExit(f"{o.name}: no `sheet` face attribute (stage.cliff_wall writes it)")
        fk = {f.index: _kind(f[sl], f.calc_center_median().z) for f in bm.faces}
        fi = {f.index: _island(f[sl], f.calc_center_median().z) for f in bm.faces}
        kinds[o.name] = fk
        for e in bm.edges:
            lf = e.link_faces
            e.seam = len(lf) != 2 or fi[lf[0].index] != fi[lf[1].index]
        bm.to_mesh(me)
        bm.free()
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.unwrap(method=METHOD, fill_holes=True, correct_aspect=True, margin=0.0)
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.uv.average_islands_scale()
    bpy.ops.object.mode_set(mode="OBJECT")
    # The unseen sheets give up texels: each island scaled about its centre.
    for o in objs:
        me = o.data
        uv = np.zeros(len(me.loops) * 2, np.float32)
        me.uv_layers.active.data.foreach_get("uv", uv)
        uv = uv.reshape(-1, 2)
        fk = kinds[o.name]
        for kind, k in SHRINK.items():
            if k == 1.0:
                continue
            for isl in _islands(me, [p.index for p in me.polygons if fk[p.index] == kind]):
                li = np.array([l for p in isl for l in range(me.polygons[p].loop_start, me.polygons[p].loop_start + me.polygons[p].loop_total)])
                c = uv[li].mean(axis=0)
                uv[li] = c + (uv[li] - c) * k
        me.uv_layers.active.data.foreach_set("uv", uv.ravel())
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.uv.pack_islands(margin_method="FRACTION", margin=margin_px / size, rotate=True, shape_method="CONCAVE")
    bpy.ops.object.mode_set(mode="OBJECT")


def _islands(me, polys):
    """Connected groups (through shared UV-continuous edges) of the given polygons."""
    uvd = me.uv_layers.active.data
    keyof = {}
    for p in polys:
        P = me.polygons[p]
        for li in range(P.loop_start, P.loop_start + P.loop_total):
            v = me.loops[li].vertex_index
            u = uvd[li].uv
            keyof.setdefault((v, round(u.x, 6), round(u.y, 6)), []).append(p)
    parent = {p: p for p in polys}

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for ps in keyof.values():
        for q in ps[1:]:
            ra, rb = find(ps[0]), find(q)
            if ra != rb:
                parent[ra] = rb
    out = {}
    for p in polys:
        out.setdefault(find(p), []).append(p)
    return list(out.values())


def stats(objs, size):
    """Texels per metre (area-weighted median, 10th and 90th percentiles) and stretch (each
    triangle's larger singular value of the surface->texel map over its smaller), per island kind,
    and the atlas share the islands cover."""
    rows = {}
    cover = 0.0
    for o in objs:
        me = o.data
        me.calc_loop_triangles()
        uvd = me.uv_layers.active.data
        sl = me.attributes.get("sheet")
        for t in me.loop_triangles:
            P = [Vector(me.vertices[v].co) for v in t.vertices]
            U = [Vector((uvd[li].uv.x, uvd[li].uv.y)) * size for li in t.loops]
            e1, e2 = P[1] - P[0], P[2] - P[0]
            a3 = e1.cross(e2).length / 2
            if a3 < 1e-8:
                continue
            # A frame in the triangle's plane.
            x = e1.normalized()
            y = e1.cross(e2).cross(e1).normalized()
            S = np.array([[e1.dot(x), e2.dot(x)], [e1.dot(y), e2.dot(y)]])
            T = np.array([[U[1].x - U[0].x, U[2].x - U[0].x], [U[1].y - U[0].y, U[2].y - U[0].y]])
            try:
                J = T @ np.linalg.inv(S)
            except np.linalg.LinAlgError:
                continue
            sv = np.linalg.svd(J, compute_uv=False)
            a2 = abs(np.linalg.det(T)) / 2
            cover += a2
            sheet = sl.data[t.polygon_index].value if sl else 0
            z = sum(p.z for p in P) / 3
            k = _kind(sheet, z)
            rows.setdefault(k, []).append((math.sqrt(a2 / a3), sv[0] / max(sv[1], 1e-9), a3))
    out = {"cover": cover / (size * size)}
    for k, r in rows.items():
        a = np.array(r)
        order = np.argsort(a[:, 0])
        w = np.cumsum(a[order, 2]) / a[:, 2].sum()
        q = lambda arr, p: float(arr[order][np.searchsorted(w, p)])
        o2 = np.argsort(a[:, 1])
        w2 = np.cumsum(a[o2, 2]) / a[:, 2].sum()
        out[k] = {"area": round(float(a[:, 2].sum()), 1), "tpm_p10": round(q(a[:, 0], 0.1), 1), "tpm_p50": round(q(a[:, 0], 0.5), 1),
                  "tpm_p90": round(q(a[:, 0], 0.9), 1), "stretch_p50": round(float(a[o2, 1][np.searchsorted(w2, 0.5)]), 2),
                  "stretch_p95": round(float(a[o2, 1][np.searchsorted(w2, 0.95)]), 2)}
    return out


# ---------------------------------------------------------------- material
def material(name="cliff"):
    """Stratified sandstone. Object space, metres (the face toward -X, Z up). Every feature is at least
    ~8 cm across (2-3 texels at the face's density), so the bake holds it instead of aliasing it."""
    m = bpy.data.materials.new(name)
    nt = nodes_clear(m)
    out = N(nt, "ShaderNodeOutputMaterial")
    bsdf = N(nt, "ShaderNodeBsdfPrincipled")
    L(nt, bsdf.outputs[0], out.inputs[0])
    tc = N(nt, "ShaderNodeTexCoord")
    co = tc.outputs["Object"]

    def mapped(scale, loc=(0, 0, 0)):
        mp = N(nt, "ShaderNodeMapping")
        mp.inputs["Scale"].default_value = scale
        mp.inputs["Location"].default_value = loc
        L(nt, co, mp.inputs[0])
        return mp.outputs[0]

    sep = N(nt, "ShaderNodeSeparateXYZ")
    L(nt, co, sep.inputs[0])
    z = sep.outputs[2]
    beds = N(nt, "ShaderNodeVertexColor", _layer_name="Col").outputs[0]

    # -- structure (heights 0..1 and masks)
    # Lamination: thin wavy laminae inside each bed (~28 cm), their lines warped with the face.
    # (World round 31: in the relief only, and barely distorted: in the colour, at distortion 6, it was wood grain.)
    lam = N(nt, "ShaderNodeTexWave", Scale=1.1, Distortion=2.0, Detail=3, **{"Detail Scale": 1.0})
    lam.bands_direction = "Z"
    L(nt, mapped((1.0, 1.0, 1.0)), lam.inputs["Vector"])
    lam_h = lam.outputs["Fac"]
    # Joints: near-vertical fractures 2-5 m apart (Voronoi cells drawn out up the face), a groove
    # ~7 cm wide at its core with a darker 20 cm lip, each running a few beds and stopping.
    jv = M._voronoi(nt, mapped((0.3, 0.3, 0.06), (3.1, 7.7, 0.0)), 1.0)
    jd = jv.outputs["Distance"]
    jopen = maprange(nt, M._noise(nt, mapped((0.25, 0.25, 0.9), (1.0, 4.0, 2.0)), 1.0, 2, 0.5).outputs[0], 0.4, 0.52)
    joint = math_node(nt, "MULTIPLY", maprange(nt, jd, 0.0, 0.011, 1.0, 0.0), jopen)
    joint_lip = math_node(nt, "MULTIPLY", maprange(nt, jd, 0.0, 0.03, 1.0, 0.0), jopen)
    # The crack network: blocks ~1.5-2.5 m, thinner, shallower, and broken (only some of its edges open:
    # a full cellular net reads as dried mud).
    cv = M._voronoi(nt, mapped((0.42, 0.42, 0.3), (11.3, 2.9, 5.0)), 1.0)
    cd = cv.outputs["Distance"]
    copen = maprange(nt, M._noise(nt, mapped((1.0, 1.0, 1.0), (6.0, 2.0, 8.0)), 0.9, 2, 0.5).outputs[0], 0.56, 0.66)
    crack = math_node(nt, "MULTIPLY", maprange(nt, cd, 0.0, 0.014, 1.0, 0.0), copen)
    crack_lip = math_node(nt, "MULTIPLY", maprange(nt, cd, 0.0, 0.04, 1.0, 0.0), copen)
    # Fracture facets: ~0.5 m chips of the face, each a slightly different plane and tone.
    # (World round 31: broken along bent lines, and stepped (below), not only domed: chips, not cobbles.)
    fw = N(nt, "ShaderNodeVectorMath", _operation="MULTIPLY_ADD")
    L(nt, M._noise(nt, mapped((1.0, 1.0, 1.0), (1.0, 8.0, 3.0)), 2.4, 3, 0.6).outputs["Color"], fw.inputs[0])
    fw.inputs[1].default_value = (0.7, 0.7, 0.7)
    L(nt, mapped((1.7, 1.7, 2.3), (4.4, 1.3, 9.1)), fw.inputs[2])
    fv = M._voronoi(nt, fw.outputs[0], 1.0, "F1")
    facet_h = fv.outputs["Distance"]
    fsep = N(nt, "ShaderNodeSeparateColor")
    L(nt, fv.outputs["Color"], fsep.inputs[0])
    facet_c = fsep.outputs[0]
    # Broken slabs: 1-3 m planes of the face where rock has come away, bounded by slanting breaks (cells
    # sheared across the beds), each its own tone and set back or proud of its neighbours.
    sw = N(nt, "ShaderNodeVectorMath", _operation="MULTIPLY_ADD")
    L(nt, M._noise(nt, mapped((1.0, 1.0, 1.0), (4.0, 2.0, 6.0)), 0.9, 3, 0.55).outputs["Color"], sw.inputs[0])
    sw.inputs[1].default_value = (0.9, 0.9, 0.9)
    smp = N(nt, "ShaderNodeMapping")
    smp.inputs["Rotation"].default_value = (0.5, 0.25, 0.0)
    smp.inputs["Scale"].default_value = (0.62, 0.5, 0.75)
    L(nt, co, smp.inputs[0])
    L(nt, smp.outputs[0], sw.inputs[2])
    slab_v = M._voronoi(nt, sw.outputs[0], 1.0, "F1", 1.0)
    slab_e = maprange(nt, M._voronoi(nt, sw.outputs[0], 1.0, "DISTANCE_TO_EDGE", 1.0).outputs["Distance"], 0.0, 0.035, 1.0, 0.0)
    ssep = N(nt, "ShaderNodeSeparateColor")
    L(nt, slab_v.outputs["Color"], ssep.inputs[0])
    # Grain: a fractal at 8-30 cm.
    grain = M._noise(nt, mapped((1.0, 1.0, 1.0)), 4.5, 5, 0.62)
    # Broad tone: 2-6 m blotches (weathered, fresh, iron-stained).
    broad = M._noise(nt, mapped((1.0, 1.0, 1.0), (2.0, 5.0, 1.0)), 0.32, 3, 0.5)
    iron = M._noise(nt, mapped((1.0, 1.0, 1.0), (9.0, 1.0, 4.0)), 0.55, 3, 0.55, 0.4)
    # Varnish runs: dark streaks down the face from the shelves, at most 3x longer than wide.
    var = M._noise(nt, mapped((1.0, 1.0, 0.33), (1.7, 3.3, 0.0)), 1.1, 4, 0.6)
    # Occlusion of the local relief (the beds' undercuts, the shelves' angles).
    ao = M._ao(nt, 1.2)

    # World round 31: strata from the geometry's own beds. Round 30's beds were bands of the object's z at
    # their own spacing (0.9 m and 0.3 m, a distorted wave inside them): level stripes that ran straight
    # through the face's ledges and steps, smooth from end to end, and in the sun near the lens they read
    # as wood grain or paint. Here every band is one of the beds the relief was built from (stage.py:
    # `bed_zi`, the big beds whose steps, overhangs and undercuts are the ledges; `sub_zi`, the thin beds
    # inside them), each broken along its length into blocks (cells that never cross a bed's boundary,
    # each its own tone, split by a dark fracture), so a bed reads as a course of broken rock, not a
    # stripe. The parting at a bed's foot sits in its undercut, in the shade the ledge above throws.
    sep_o = N(nt, "ShaderNodeSeparateXYZ")
    L(nt, co, sep_o.inputs[0])

    def attr(name):
        a = N(nt, "ShaderNodeAttribute")
        a.attribute_type = "GEOMETRY"
        a.attribute_name = name
        return a.outputs["Fac"]

    def bedset(src, salt):
        k = math_node(nt, "FLOOR", src)
        f = math_node(nt, "SUBTRACT", src, k)
        wn = N(nt, "ShaderNodeTexWhiteNoise")
        wn.noise_dimensions = "1D"
        L(nt, math_node(nt, "ADD", k, salt), wn.inputs["W"])
        return k, f, wn.outputs["Value"], wn.outputs["Color"]

    def blocks(k, scale, salt, along=0.45):
        """Cells along the bed (x and y of the face), new ones in every bed: (cell colour, edge distance)."""
        cxyz = N(nt, "ShaderNodeCombineXYZ")
        L(nt, math_node(nt, "MULTIPLY", sep_o.outputs[0], along), cxyz.inputs[0])
        L(nt, math_node(nt, "MULTIPLY", sep_o.outputs[1], along), cxyz.inputs[1])
        L(nt, math_node(nt, "MULTIPLY", math_node(nt, "ADD", k, salt), 3.7), cxyz.inputs[2])
        # (Wandering: a straight cut through every bed at even spacing read as coursed masonry.)
        wn = M._noise(nt, mapped((0.7, 0.7, 0.9), (salt, 2.0 * salt, 0.0)), 1.0, 2, 0.5)
        wv = N(nt, "ShaderNodeVectorMath", _operation="MULTIPLY_ADD")
        L(nt, wn.outputs["Color"], wv.inputs[0])
        wv.inputs[1].default_value = (0.9, 0.9, 0.9)
        L(nt, cxyz.outputs[0], wv.inputs[2])
        vc = M._voronoi(nt, wv.outputs[0], scale, "F1", 0.9)
        ve = M._voronoi(nt, wv.outputs[0], scale, "DISTANCE_TO_EDGE", 0.9)
        return vc.outputs["Color"], ve.outputs["Distance"]

    k1, f1, h1, c1 = bedset(attr("bed_zi"), 0.37)
    k2, f2, h2, _c2 = bedset(attr("sub_zi"), 5.11)
    bc1, be1 = blocks(k1, 0.75, 1.3)
    bc2, be2 = blocks(k2, 1.6, 9.0)
    bsep = N(nt, "ShaderNodeSeparateColor")
    L(nt, bc1, bsep.inputs[0])
    bsep2 = N(nt, "ShaderNodeSeparateColor")
    L(nt, bc2, bsep2.inputs[0])
    tone = math_node(nt, "MULTIPLY", maprange(nt, h1, 0.0, 1.0, 0.92, 1.08, False), maprange(nt, bsep.outputs[0], 0.0, 1.0, 0.76, 1.2, False))
    tone = math_node(nt, "MULTIPLY", tone, maprange(nt, h2, 0.0, 1.0, 0.97, 1.03, False))
    tone = math_node(nt, "MULTIPLY", tone, maprange(nt, bsep2.outputs[1], 0.0, 1.0, 0.84, 1.13, False))
    # Partings: the big bed's foot (in its undercut) deep, the thin beds' broken (open over about half
    # their length) and faint; the blocks' fractures thin and dark, a little wider where they open.
    popen = maprange(nt, M._noise(nt, mapped((0.6, 0.6, 0.6), (3.0, 1.0, 2.0)), 1.0, 2, 0.5).outputs[0], 0.5, 0.62)
    # (Every parting unbroken from end to end drew level boards across the face: each opens over about half
    # its length, and its edge is ragged.)
    ragged = math_node(nt, "MULTIPLY", math_node(nt, "SUBTRACT", M._noise(nt, mapped((1.0, 1.0, 1.0), (2.0, 7.0, 5.0)), 1.6, 4, 0.65).outputs[0], 0.5), 0.5)
    f1r = math_node(nt, "ABSOLUTE", math_node(nt, "ADD", f1, ragged))
    bopen = maprange(nt, M._noise(nt, mapped((0.45, 0.45, 0.9), (5.0, 1.0, 9.0)), 0.8, 2, 0.5).outputs[0], 0.48, 0.6)
    seam = math_node(nt, "ADD", math_node(nt, "MULTIPLY", math_node(nt, "MULTIPLY", maprange(nt, f1r, 0.0, 0.07, 1.0, 0.0), bopen), 0.6),
                     math_node(nt, "MULTIPLY", maprange(nt, f1r, 0.0, 0.3, 1.0, 0.0), 0.14))
    seam = math_node(nt, "ADD", seam, math_node(nt, "MULTIPLY", math_node(nt, "MULTIPLY", maprange(nt, f2, 0.0, 0.06, 1.0, 0.0), popen), 0.3))
    fopen = maprange(nt, M._noise(nt, mapped((0.9, 0.9, 0.9), (7.0, 3.0, 1.0)), 1.0, 2, 0.5).outputs[0], 0.47, 0.58)
    frac = math_node(nt, "MAXIMUM", maprange(nt, be1, 0.0, 0.025, 1.0, 0.0), math_node(nt, "MULTIPLY", maprange(nt, be2, 0.0, 0.03, 1.0, 0.0), 0.5))
    frac = math_node(nt, "MULTIPLY", frac, fopen)
    seam = math_node(nt, "ADD", seam, math_node(nt, "MULTIPLY", frac, 0.4))
    strata = math_node(nt, "MULTIPLY", tone, math_node(nt, "SUBTRACT", 1.0, math_node(nt, "MINIMUM", seam, 0.7)))
    # Each bed a hue of its own, gently (round 30's ±10-18 % in red read as paint in the sun).
    bedhue = ramp(nt, c1, [(0.0, (1.01, 1.0, 0.98, 1)), (0.45, (1.0, 1.0, 1.0, 1)), (0.78, (1.03, 0.99, 0.95, 1)), (1.0, (0.98, 1.0, 1.02, 1))])
    bedhue.node.color_ramp.interpolation = "CONSTANT"

    # -- colour
    # (The vertex colour's thin beds — a pale one in five — nearly all the way to the
    # weathered stone's grey-tan: stripes of near-white and rust read as paint, or as boards.)
    beds = mix(nt, 0.82, beds, hexcol("#9a8a76"), "MIX")
    col = mix(nt, 1.0, beds, bedhue, "MULTIPLY")
    col = mix(nt, 1.0, col, _grey3(nt, strata), "MULTIPLY")
    col = mix(nt, 1.0, col, ramp(nt, broad.outputs[0], [(0.3, (0.82, 0.8, 0.78, 1)), (0.5, (1.0, 0.98, 0.96, 1)), (0.72, (1.13, 1.1, 1.05, 1))]), "MULTIPLY")
    col = mix(nt, maprange(nt, iron.outputs[0], 0.56, 0.72, 0.0, 0.45), col, (1.1, 0.88, 0.72, 1), "MULTIPLY")
    col = mix(nt, 1.0, col, ramp(nt, facet_c, [(0.0, (0.82, 0.82, 0.83, 1)), (1.0, (1.13, 1.12, 1.1, 1))]), "MULTIPLY")
    col = mix(nt, 1.0, col, ramp(nt, grain.outputs[0], [(0.32, (0.7, 0.69, 0.68, 1)), (0.5, (0.98, 0.97, 0.96, 1)), (0.68, (1.18, 1.16, 1.13, 1))]), "MULTIPLY")
    varnish = maprange(nt, var.outputs[0], 0.56, 0.72, 0.0, 0.45)
    col = mix(nt, varnish, col, (0.42, 0.34, 0.3, 1), "MULTIPLY")
    col = mix(nt, 1.0, col, ramp(nt, ssep.outputs[0], [(0.0, (0.76, 0.76, 0.78, 1)), (1.0, (1.18, 1.17, 1.13, 1))]), "MULTIPLY")
    col = mix(nt, math_node(nt, "MULTIPLY", slab_e, 0.45), col, (0.45, 0.41, 0.37, 1), "MULTIPLY")
    # Lichen crusts: grey-green and pale patches on the open face.
    lich = math_node(nt, "MULTIPLY", maprange(nt, M._noise(nt, mapped((1.0, 1.0, 1.0), (5.0, 5.0, 5.0)), 2.2, 4, 0.65).outputs[0], 0.62, 0.7),
                     maprange(nt, M._noise(nt, mapped((1.0, 1.0, 1.0)), 0.5, 3, 0.5).outputs[0], 0.45, 0.62))
    col = mix(nt, math_node(nt, "MULTIPLY", lich, 0.55), col, ramp(nt, grain.outputs[0], [(0.35, hexcol("#7c8068")), (0.65, hexcol("#a8a692"))]), "MIX")
    # Joints and cracks: dark in their depth, a little darker on their lips.
    col = mix(nt, math_node(nt, "MULTIPLY", joint, 0.8), col, hexcol("#1e1712"), "MIX")
    col = mix(nt, math_node(nt, "MULTIPLY", joint_lip, 0.35), col, (0.55, 0.5, 0.46, 1), "MULTIPLY")
    col = mix(nt, math_node(nt, "MULTIPLY", crack, 0.6), col, hexcol("#2a2018"), "MIX")
    col = mix(nt, math_node(nt, "MULTIPLY", crack_lip, 0.25), col, (0.6, 0.55, 0.5, 1), "MULTIPLY")
    # Dirt where the relief shuts the sky out (under each bed's overhang, in the steps).
    dirt = maprange(nt, ao, 0.3, 0.8, 0.22, 0.0)
    col = mix(nt, dirt, col, hexcol("#2a1c14"), "MIX")
    # Moss on the shelves (what faces the sky), in patches with a broken edge; a little in the joints' foot.
    up = M._up_mask(nt, 0.5, 0.85)
    mpatch = M._noise(nt, mapped((1.0, 1.0, 1.0), (3.0, 1.0, 7.0)), 1.1, 5, 0.65, 0.5)
    medge = maprange(nt, M._noise(nt, mapped((1.0, 1.0, 1.0)), 5.5, 3, 0.6).outputs[0], 0.38, 0.6)
    moss = math_node(nt, "MULTIPLY", up, math_node(nt, "MULTIPLY", maprange(nt, mpatch.outputs[0], 0.42, 0.58), medge))
    moss = math_node(nt, "MAXIMUM", moss, math_node(nt, "MULTIPLY", math_node(nt, "MULTIPLY", dirt, up), 0.6))
    mc = ramp(nt, grain.outputs[0], [(0.3, hexcol("#222e16")), (0.6, hexcol("#36441f")), (0.85, hexcol("#4d5a2b"))])
    col = mix(nt, moss, col, mc, "MIX")
    # Wet and dark at the foot, green-black at the water line.
    wet = maprange(nt, z, 1.4, -0.3, 0.0, 1.0)
    col = mix(nt, math_node(nt, "MULTIPLY", wet, 0.75), col, hexcol("#2b3424"), "MULTIPLY")
    # Real rock tones: two fifths of the way to its own grey.
    grey = N(nt, "ShaderNodeRGBToBW")
    L(nt, col, grey.inputs[0])
    col = mix(nt, 0.42, col, grey.outputs[0], "MIX")
    # (Its overall value: ~0.12 linear at the median after occlusion: weathered sandstone, and the boulders'
    # own (the rock atlas: 0.11). Leaning to buff: at the beds' own hues the faces were salmon pink.)
    col = mix(nt, 1.0, col, (1.0, 1.0, 0.97, 1), "MULTIPLY")
    L(nt, col, bsdf.inputs["Base Color"])

    # -- roughness
    rough = maprange(nt, grain.outputs[0], 0.3, 0.7, 0.84, 0.95)
    rough = math_node(nt, "MAXIMUM", rough, moss)
    rough = mix(nt, wet, rough, (0.55, 0.55, 0.55, 1), "MIX")
    L(nt, rough, bsdf.inputs["Roughness"])

    # Planes: the height that tilts each cell of a Voronoi its own way (its colour as the slope, from the
    # cell's point), so slabs and chips catch the light as flat broken faces, not only as outlines.
    def planes(coords, vor):
        d = N(nt, "ShaderNodeVectorMath", _operation="SUBTRACT")
        L(nt, coords, d.inputs[0])
        L(nt, vor.outputs["Position"], d.inputs[1])
        t = N(nt, "ShaderNodeVectorMath", _operation="SUBTRACT")
        L(nt, vor.outputs["Color"], t.inputs[0])
        t.inputs[1].default_value = (0.5, 0.5, 0.5)
        o = N(nt, "ShaderNodeVectorMath", _operation="DOT_PRODUCT")
        L(nt, d.outputs[0], o.inputs[0])
        L(nt, t.outputs[0], o.inputs[1])
        return o.outputs["Value"]

    # -- relief (bump chain: facets, grain, laminae, then the joints and cracks cut into it)
    nrm = M._bump(nt, facet_h, 0.45, 0.08)
    nrm = M._bump(nt, planes(fw.outputs[0], fv), 1.0, 0.3, nrm)
    nrm = M._bump(nt, grain.outputs[0], 0.55, 0.07, nrm)
    nrm = M._bump(nt, lam_h, 0.35, 0.025, nrm)
    nrm = M._bump(nt, planes(sw.outputs[0], slab_v), 1.0, 1.0, nrm)
    nrm = M._bump(nt, math_node(nt, "SUBTRACT", 1.0, slab_e), 0.5, 0.04, nrm)
    # (World round 31: each block of a bed a step proud of or behind its neighbours.)
    nrm = M._bump(nt, math_node(nt, "ADD", bsep.outputs[1], math_node(nt, "MULTIPLY", bsep2.outputs[2], 0.5)), 0.3, 0.035, nrm)
    nrm = M._bump(nt, math_node(nt, "SUBTRACT", 1.0, math_node(nt, "MINIMUM", seam, 1.0)), 0.6, 0.05, nrm)
    nrm = M._bump(nt, math_node(nt, "SUBTRACT", 1.0, joint_lip), 0.9, 0.09, nrm)
    nrm = M._bump(nt, math_node(nt, "SUBTRACT", 1.0, crack_lip), 0.7, 0.035, nrm)
    L(nt, nrm, bsdf.inputs["Normal"])

    # The cavity the bake multiplies into the colour with the AO (read by bake() as an emission pass).
    cav = math_node(nt, "MULTIPLY", math_node(nt, "SUBTRACT", 1.0, math_node(nt, "MULTIPLY", joint_lip, 0.5)),
                    math_node(nt, "SUBTRACT", 1.0, math_node(nt, "MULTIPLY", crack_lip, 0.3)))
    em = N(nt, "ShaderNodeEmission")
    L(nt, cav, em.inputs["Color"])
    em.name = "cavity"
    return m


def _grey3(nt, v):
    c = N(nt, "ShaderNodeCombineColor")
    for i in range(3):
        L(nt, v, c.inputs[i])
    return c.outputs[0]


# ---------------------------------------------------------------- bake
def _down(a, f):
    """Box filter an (H, W, C) image by an integer factor."""
    h, w, c = a.shape
    return a.reshape(h // f, f, w // f, f, c).mean(axis=(1, 3))


def _srgb(a):
    a = np.clip(a, 0, 1)
    return np.where(a <= 0.0031308, a * 12.92, 1.055 * np.power(np.maximum(a, 1e-8), 1 / 2.4) - 0.055).astype(np.float32)


def bake(objs, mat, name, size, ss=2, ao_samples=32, ao_strength=0.5, ao_distance=4.0, cavity_strength=1.0, pass_dir=None, ao_dir=None):
    """bake_group (common.py) for the cliffs: colour and normal at `ss` times the atlas, box-filtered
    down; roughness, AO and the material's cavity at the atlas size. Writes <name>_{color,normal,orm}
    to blender/cache and puts the textured material on the objects. With `pass_dir`, every pass is kept
    there as it finishes and a rerun takes it back (a bake at 4096 px runs an hour on a shared CPU); the
    occlusion, which the material does not touch, under `ao_dir`."""
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    # (The occlusion's reach: the beds' undercuts and the shelves, not the whole fold of the face — at
    # Blender's default 10 m the faces' hollows baked near black, and in-game shade has no light to spare.)
    # (Put back afterwards: build_kit.py bakes other groups after this one in the same world.)
    if sc.world is None:
        sc.world = bpy.data.worlds.new("bake")
    keep_distance = sc.world.light_settings.distance
    sc.world.light_settings.distance = ao_distance
    big = size * ss
    sc.render.bake.margin = 6 * ss
    for o in objs:
        o.data.materials.clear()
        o.data.materials.append(mat)
    nt = mat.node_tree
    tex = nt.nodes.new("ShaderNodeTexImage")
    nt.nodes.active = tex
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]

    def img(key, n, cs):
        im = bpy.data.images.new(f"{name}_{key}_bake", n, n, alpha=False, float_buffer=True)
        im.colorspace_settings.name = cs
        return im

    def run(key, n, typ, samples, **kw):
        d = ao_dir if key == "ao" else pass_dir
        kept = os.path.join(d, f"{key}_{n}_{samples}" + (f"_{ao_distance:g}m" if key == "ao" else "") + ".npy") if d else None
        if kept and os.path.exists(kept):
            print(f"  bake {name}:{key} {n}px (kept)", flush=True)
            return np.load(kept)
        a = _run(key, n, typ, samples, **kw)
        if kept:
            os.makedirs(d, exist_ok=True)
            np.save(kept, a)
        return a

    def _run(key, n, typ, samples, **kw):
        im = img(key, n, "Non-Color" if key != "color" else "Linear Rec.709")
        tex.image = im
        sc.cycles.samples = samples
        print(f"  bake {name}:{key} {n}px …", flush=True)
        bpy.ops.object.bake(type=typ, margin=6 * (n // size), use_clear=True, **kw)
        a = np.array(im.pixels[:], dtype=np.float32).reshape(n, n, 4)
        bpy.data.images.remove(im)
        return a

    col = _down(run("color", big, "DIFFUSE", 1, pass_filter={"COLOR"}), ss)
    nrm = run("normal", big, "NORMAL", 1)
    # (Normals averaged in [-1, 1] and renormalised, then back to the 0..1 encoding.)
    v = nrm[:, :, :3] * 2 - 1
    v = _down(v, ss)
    v /= np.maximum(np.linalg.norm(v, axis=2, keepdims=True), 1e-6)
    nrm = np.concatenate([(v + 1) / 2, np.ones((size, size, 1), np.float32)], axis=2)
    rough = run("rough", size, "ROUGHNESS", 1)[:, :, 0:1]
    ao = run("ao", size, "AO", ao_samples)[:, :, 0:1]
    # The cavity: the material's emission node wired to the output for one EMIT pass.
    outn = next(n for n in nt.nodes if n.type == "OUTPUT_MATERIAL")
    keep = outn.inputs["Surface"].links[0].from_socket
    L(nt, nt.nodes["cavity"].outputs[0], outn.inputs["Surface"])
    cav = run("cavity", size, "EMIT", 1)[:, :, 0:1]
    L(nt, keep, outn.inputs["Surface"])
    sc.world.light_settings.distance = keep_distance
    occ = ((1 - ao_strength) + ao_strength * ao) * (1 - cavity_strength * (1 - cav))
    cov = col[:, :, :3].sum(axis=2) > 1e-4
    lum = col[:, :, :3] @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    print(f"  {name}: albedo lum p10/50/90 {np.percentile(lum[cov], [10, 50, 90]).round(4)}, ao mean {ao[cov].mean():.3f}, "
          f"cavity mean {cav[cov].mean():.3f}, occlusion mean {occ[cov].mean():.3f}", flush=True)
    col[:, :, 0:3] *= occ
    col[:, :, 3] = 1
    # World round 31: encoded for the byte image. Its `pixels` are the stored bytes, not linear light, and
    # round 30 wrote the linear values straight in: the atlas decoded at a quarter of its value (0.026 at the
    # median for 0.12), its contrast and its reds drawn out by the same curve. That was the cliffs' near
    # black in the shade and the painted stripes in the sun.
    col[:, :, :3] = _srgb(col[:, :, :3])
    orm = np.concatenate([ao * cav, rough, np.zeros_like(ao), np.ones_like(ao)], axis=2)
    imgs = {}
    for key, arr, cs in (("color", col, "sRGB"), ("normal", nrm, "Non-Color"), ("orm", orm, "Non-Color")):
        im = bpy.data.images.new(f"{name}_{key}", size, size, alpha=False)
        im.colorspace_settings.name = cs
        im.pixels[:] = np.clip(arr, 0, 1).ravel()
        im.filepath_raw = os.path.join(CACHE, f"{name}_{key}.png")
        im.file_format = "PNG"
        im.save()
        imgs[key] = im
    pbr = textured_material(name, imgs["color"], imgs["normal"], imgs["orm"])
    for o in objs:
        o.data.materials.clear()
        o.data.materials.append(pbr)
    return pbr
