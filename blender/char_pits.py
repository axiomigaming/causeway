"""The insides of the sleeves, the flanks under the arms and the seat of the jeans (build_runner.py)."""
import bmesh
import bpy
import numpy as np
from mathutils import Vector
from PIL import Image, ImageDraw, ImageFilter


ARM = ("upper_arm", "forearm", "sleeve")
CLOTH = ARM + ("chest", "spine", "shoulder", "thigh", "hips")


def ease(bm, dl, names, caps):
    """The cut's rims run along the scan's triangles, in and out: scraps of the old webbing stand off the sleeve
    as tabs. The rims and the two rows of cloth behind them are relaxed (not the straps and pouches)."""
    def cloth(v):
        return v[dl] and names[max(v[dl].items(), key=lambda kv: kv[1])[0]].split(".")[0] in CLOTH
    rows = {v: 1.0 for f in caps for v in f.verts if cloth(v)}
    front = set(rows)
    for w in (0.6, 0.3):
        front = {o for v in front for e in v.link_edges for o in [e.other_vert(v)] if o not in rows and cloth(o)}
        rows.update({v: w for v in front})
    vs = list(rows)
    for _ in range(EASE):
        to = [v.co.lerp(sum((e.other_vert(v).co for e in v.link_edges), Vector()) / len(v.link_edges), 0.5 * rows[v]) for v in vs]
        for v, c in zip(vs, to):
            v.co = c
    # And the flank's weights along them: a vertex on the shoulder blade beside one on the ribs crumpled the rim
    # whenever the shoulder came forward. (Not the arm's: shared with the ribs, the sleeve tears in a raised arm.)
    def ribs(v):
        return not any(names[g].split(".")[0] in ARM and x > 0.12 for g, x in v[dl].items())
    vs = [v for v in vs if ribs(v)]
    for _ in range(SPREAD):
        new = []
        for v in vs:
            k = 0.5 * rows[v]
            near = [o for e in v.link_edges for o in [e.other_vert(v)] if ribs(o)]
            if not near:
                new.append(dict(v[dl].items()))
                continue
            w = {g: x * (1 - k) for g, x in v[dl].items()}
            for o in near:
                for g, x in o[dl].items():
                    w[g] = w.get(g, 0.0) + x * k / len(near)
            new.append(w)
        for v, w in zip(vs, new):
            top = sorted(w.items(), key=lambda kv: -kv[1])[:4]
            t = sum(x for _, x in top)
            v[dl].clear()
            for g, x in top:
                v[dl][g] = x / t


def rims(edges):
    """The open loops the edges of a removed skin leave, each in the order a face filling it is wound (against the
    neighbour's winding); where two loops touch at a vertex they part there."""
    nxt = {}
    for e in edges:
        if e.is_valid and len(e.link_faces) == 1:
            lo = e.link_loops[0]
            nxt.setdefault(lo.link_loop_next.vert, []).append(lo.vert)
    loops = []
    while nxt:
        order = [next(iter(nxt))]
        while True:
            a = order[-1]
            if a not in nxt:  # an open chain (the scan's own gap): not a loop
                break
            b = nxt[a].pop()
            if not nxt[a]:
                del nxt[a]
            if b in order:
                i = order.index(b)
                if len(order) - i > 2:
                    loops.append(order[i:])
                order = order[:i + 1]
                if i == 0 and b not in nxt:
                    break
            else:
                order.append(b)
    return loops


def film(bm, dl, order, puff, seat=None):
    """Fill a rim with rings of vertices down to a centre, settled as a film on it. `seat`:
    the bone the middle rides with (the seat of the jeans stays with the hips when the thighs part)."""
    n = len(order)
    c = sum((v.co for v in order), Vector()) / n
    R = max(1, min(5, round(max((v.co - c).length for v in order) / 0.02)))
    rings = [order] + [[bm.verts.new(v.co.lerp(c, r / (R + 1))) for v in order] for r in range(1, R + 1)]
    mid = bm.verts.new(c)
    new = []
    for r in range(R):
        for i in range(n):
            j = (i + 1) % n
            a, b, d, e = rings[r][i], rings[r][j], rings[r + 1][j], rings[r + 1][i]
            new += [bm.faces.new(t) for t in ((a, b, d), (a, d, e))]
    new += [bm.faces.new((rings[R][i], rings[R][(i + 1) % n], mid)) for i in range(n)]
    for f in new:
        f.normal_update()
    free = [v for r in rings[1:] for v in r] + [mid]
    at = {v: i for i, v in enumerate(free)}
    A = np.zeros((len(free), len(free)))
    groups = sorted({g for v in order for g in v[dl].keys()})
    B = np.zeros((len(free), 3 + len(groups)))
    for v, i in at.items():
        A[i, i] = len(v.link_edges)
        for e in v.link_edges:
            o = e.other_vert(v)
            if o in at:
                A[i, at[o]] -= 1
            else:
                B[i] += [*o.co] + [o[dl].get(g, 0.0) for g in groups]
    X = np.linalg.solve(A, B)
    for v, i in at.items():
        v.co = X[i, :3]
        r = 0.0 if v is mid else 1 - next(k for k, q in enumerate(rings) if v in q) / (R + 1)
        keep = 1.0 if seat is None else 0.25 + 0.75 * r
        if seat is not None:
            v[dl][seat] = 1.0 - keep
        for g, w in zip(groups, X[i, 3:]):
            if w * keep > 0.004:
                v[dl][g] = float(w * keep) + (v[dl].get(g, 0.0) if g == seat else 0.0)
    if puff:
        nrm = Vector()
        for f in new:
            f.normal_update()
            nrm += f.normal * f.calc_area()
        nrm.normalize()
        for v, i in at.items():
            r = 0 if v is mid else 1 - (next(k for k, q in enumerate(rings) if v in q)) / (R + 1)
            v.co += nrm * puff * (1 - r * r)
    for f in new:
        f.normal_update()
    return set(new)


# How far the sleeves' skins are blown out at the middle (m), and how many times the rims and
# their weights are relaxed.
PUFF = 0.018
EASE = 10
SPREAD = 8
# A piece of fewer faces than this is a scrap of the webbing.
SCRAP = 40


def armpits(mesh):
    """The skins that close the arm and the flank where the scan's webbing was cut (char_rig.unweld) are flat
    fans of one texel, picked dark: a crease, with the arms down. Raised in a win, they are the inside of
    the sleeve in plain view: brown, faceted slabs, some of their triangles wound the wrong way and seen through.
    Each is made again from its own rim: the ragged rim is eased, rings of new vertices close it (a soap film,
    blown out on the sleeve, so the arm is round), wound as the surface round it, its weights spread from the
    rim's, and it is dressed in a piece of the shirt itself: a clean patch of the atlas, folds and all, of
    the rim's own tone. The skin between the thighs is made the same way, its middle carried by the hips."""
    if mesh.get("armpits"):
        return
    M = mesh.matrix_world
    names = {g.index: g.name for g in mesh.vertex_groups}
    bm = bmesh.new()
    bm.from_mesh(mesh.data)
    uv = bm.loops.layers.uv.active
    dl = bm.verts.layers.deform.active
    im = bpy.data.images["runner_color"]
    W, H = im.size
    px = np.array(im.pixels[:], dtype=np.float32).reshape(H, W, 4)[..., :3]

    def flat(f):
        return all((lo[uv].uv - f.loops[0][uv].uv).length < 1e-7 for lo in f.loops)

    def main(v):
        return names[max(v[dl].items(), key=lambda kv: kv[1])[0]].split(".")[0] if v[dl] else ""

    def shirt(c):  # khaki cloth: not the harness's leather, the skin or the T-shirt
        mx, mn = c.max(-1), c.min(-1)
        sat = (mx - mn) / (mx + 1e-6)
        return (mx > 0.3) & (mx < 0.62) & (sat > 0.3) & (sat < 0.56) & (c[..., 0] > c[..., 1]) & (c[..., 1] - c[..., 2] > 0.35 * (mx - mn))

    def hide(c):  # the harness's and the pouches' leather
        mx, mn = c.max(-1), c.min(-1)
        return (mx > 0.12) & (mx < 0.5) & ((mx - mn) / (mx + 1e-6) > 0.42) & (c[..., 0] > c[..., 1]) & (c[..., 1] - c[..., 2] < 0.6 * (mx - mn))

    def denim(c):
        mx, mn = c.max(-1), c.min(-1)
        return (mx > 0.1) & (mx < 0.4) & ((mx - mn) / (mx + 1e-6) < 0.34) & (c[..., 0] <= c[..., 1])
    # The shirt's own texels: its faces in the atlas, less a margin, with cloth in all of the window round them.
    own, straps, legs = (Image.new("L", (W, H), 0) for _ in range(3))
    dr, ds, dl_ = ImageDraw.Draw(own), ImageDraw.Draw(straps), ImageDraw.Draw(legs)
    dens = []
    for f in bm.faces:
        if flat(f):
            continue
        if any(main(v) in ("chest", "spine", "pouch") for v in f.verts):
            ds.polygon([(lo[uv].uv.x * W, lo[uv].uv.y * H) for lo in f.loops], fill=255)
        if all(main(v) in ("thigh", "hips") for v in f.verts):
            dl_.polygon([(lo[uv].uv.x * W, lo[uv].uv.y * H) for lo in f.loops], fill=255)
        if not all(main(v) in ("chest", "spine", "shoulder", "upper_arm", "sleeve") for v in f.verts):
            continue
        q = [(lo[uv].uv.x * W, lo[uv].uv.y * H) for lo in f.loops]
        dr.polygon(q, fill=255)
        a = abs(sum(q[i][0] * q[(i + 1) % len(q)][1] - q[(i + 1) % len(q)][0] * q[i][1] for i in range(len(q)))) / 2
        dens.append((a / max(f.calc_area(), 1e-9)) ** 0.5)
    dens = float(np.median(dens))  # texels per metre

    def unfit(area, test):
        ok = (np.array(area) > 0) & test(px)
        ok = np.array(Image.fromarray((ok * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(5))) > 0
        return np.pad(np.cumsum(np.cumsum(~ok, 0), 1), ((1, 0), (1, 0)))
    bads = {"shirt": unfit(own, shirt), "leather": unfit(straps, hide), "denim": unfit(legs, denim)}
    tot = [np.pad(np.cumsum(np.cumsum(px[..., k].astype(np.float64), 0), 1), ((1, 0), (1, 0))) for k in range(3)]

    def box(t, n):
        return t[n:, n:] - t[:-n, n:] - t[n:, :-n] + t[:-n, :-n]
    caps = {f for f in bm.faces if flat(f)}
    comps, done = [], set()
    for f0 in caps:
        if f0 in done:
            continue
        comp, st = [], [f0]
        done.add(f0)
        while st:
            f = st.pop()
            comp.append(f)
            for e in f.edges:
                for f2 in e.link_faces:
                    if f2 in caps and f2 not in done and (f2.loops[0][uv].uv - f0.loops[0][uv].uv).length < 1e-7:
                        done.add(f2)
                        st.append(f2)
        P = [M @ v.co for f in comp for v in f.verts]
        if min(p.z for p in P) > 1.1 and max(p.z for p in P) < 1.36 and all(abs(p.x) > 0.13 for p in P):
            comps.append(comp)
        elif min(p.z for p in P) > 0.7 and max(p.z for p in P) < 0.9 and all(abs(p.x) < 0.1 for p in P):
            comps.append(comp)  # between the thighs: open in a stride, some of it wound the wrong way
    n0 = len(bm.faces)
    allcaps = {f for c in comps for f in c}
    ease(bm, dl, names, allcaps)
    scraps = 0
    for comp in comps:
        comp = [f for f in comp if f.is_valid]
        if not comp:
            continue
        cs = set(comp)
        rim = {v for f in comp for v in f.verts}
        near = {f for v in rim for f in v.link_faces if f not in caps}
        near |= {f for g in list(near) for v in g.verts for f in v.link_faces if f not in caps}
        col = np.array([px[min(H - 1, int(lo[uv].uv.y * H)), min(W - 1, int(lo[uv].uv.x * W))] for f in near for lo in f.loops])
        fork = all(abs((M @ v.co).x) < 0.1 for v in rim)
        near_col = col
        acc = {}
        for v in rim:
            for g, x in v[dl].items():
                k = names[g].split(".")[0]
                acc[k] = acc.get(k, 0.0) + x / len(rim)
        arm = sum(acc.get(k, 0.0) for k in ("upper_arm", "forearm", "sleeve"))
        span = sum(f.calc_area() for f in cs) ** 0.5
        edges = list({e for f in cs for e in f.edges})
        bmesh.ops.delete(bm, geom=comp, context="FACES_ONLY")
        # a scrap of webbing that hung on this skin alone (it joins the sleeve only where three faces share an
        # edge) goes with it: it floated beside the arm
        for f0 in {f for e in edges for f in e.link_faces}:
            if not f0.is_valid:
                continue
            isle, st = {f0}, [f0]
            while st and len(isle) < SCRAP:
                for e in st.pop().edges:
                    if len(e.link_faces) == 2:
                        for f2 in e.link_faces:
                            if f2 not in isle:
                                isle.add(f2)
                                st.append(f2)
            if len(isle) < SCRAP:
                edges += [e for f in isle for e in f.edges if e not in edges]
                caps -= isle
                scraps += len(isle)
                bmesh.ops.delete(bm, geom=list(isle), context="FACES_ONLY")
        loops = rims(edges)
        for e in edges:
            if e.is_valid and not e.link_faces:
                bm.edges.remove(e)
        caps -= cs
        cs = set()
        hips = next(i for i, n in names.items() if n == "hips") if fork else None
        for order in loops:
            cs |= film(bm, dl, order, PUFF * min(1.0, span / 0.1) if arm > 0.7 and span > 0.05 else 0.0, hips)
        if not cs:
            continue
        caps |= cs
        nrm = sum((f.normal * f.calc_area() for f in cs), Vector())
        nrm.normalize()
        # its piece of cloth: laid flat across the skin, at the shirt's own scale where the patch allows it
        up = Vector((0, 0, 1))
        ax = up.cross(nrm)
        ax.normalize()
        ay = nrm.cross(ax)
        vs = {v for f in cs for v in f.verts}
        a = [v.co.dot(ax) for v in vs]
        b = [v.co.dot(ay) for v in vs]
        size = max(max(a) - min(a), max(b) - min(b), 0.01)
        # Where a strap runs into the cut it carries on across: each face takes after the rim nearest to it.
        # (On the flank only: the scan's baked grime inside the sleeves passes for leather.)
        like = {v: 0.5 for v in vs}
        fixed = set()
        for v in vs:
            t = [px[min(H - 1, int(u.y * H)), min(W - 1, int(u.x * W))] for f in v.link_faces if f not in caps
                 for c in [sum((lo[uv].uv for lo in f.loops), Vector((0, 0))) / len(f.loops)]
                 for lo in f.loops if lo.vert is v for u in (lo[uv].uv.lerp(c, 0.3), lo[uv].uv.lerp(c, 0.7), c)]
            t = np.array(t) if t else None
            if t is not None and (hide(t) | shirt(t)).any():
                like[v] = float(hide(t).sum() / (hide(t) | shirt(t)).sum())
                fixed.add(v)
        for _ in range(150 if not fork and fixed else 0):
            for v in vs:
                if v not in fixed:
                    near = [o for e in v.link_edges for o in [e.other_vert(v)] if o in like]
                    like[v] = sum(like[o] for o in near) / len(near)
        said = []
        for sort in ("denim",) if fork else ("shirt", "leather"):
            part = [f for f in cs if fork or (arm < 0.1 and sum(like[v] for v in f.verts) / 3 > 0.55) == (sort == "leather")]
            if not part:
                continue
            c = near_col[{"leather": hide, "shirt": shirt, "denim": denim}[sort](near_col)]
            tone = np.median(c, axis=0) if len(c) > 5 else np.array({"shirt": (0.42, 0.34, 0.23), "leather": (0.2, 0.13, 0.08), "denim": (0.16, 0.18, 0.15)}[sort])
            best = None
            for n in sorted({int(min(size * dens, 120) * k) for k in (1.0, 0.8, 0.62, 0.48, 0.36)} | {14}, reverse=True):
                if n < 12:
                    continue
                clean = box(bads[sort], n) < 0.01 * n * n
                if not clean.any():
                    continue
                d = sum((box(t, n) / (n * n) - tone[k]) ** 2 for k, t in enumerate(tot)) ** 0.5
                d = np.where(clean, d, 9.0)
                i = int(np.argmin(d))
                if best is None or d.flat[i] < best[0] - 0.02:
                    best = (float(d.flat[i]), n, i // d.shape[1], i % d.shape[1])
                if best[0] < 0.035:
                    break
            off, n, y0, x0 = best
            k = (n - 2) / max(max(a) - min(a), max(b) - min(b), 0.01)
            for f in part:
                for lo in f.loops:
                    lo[uv].uv = ((x0 + 1 + (lo.vert.co.dot(ax) - min(a)) * k) / W, (y0 + 1 + (lo.vert.co.dot(ay) - min(b)) * k) / H)
            said.append(f"{len(part)} {sort} {np.round(tone, 2)} (patch {n}px, off {off:.3f}, scale {k / dens:.2f})")
        for f in cs:
            f.smooth = True
            for e in f.edges:
                e.smooth = True
        print(f"  armpit skin: {len(comp)} -> {len(cs)} faces, {span * 100:.0f} cm: {', '.join(said)}", flush=True)
    bm.normal_update()
    bm.to_mesh(mesh.data)
    bm.free()
    mesh.data.update()
    mesh["armpits"] = 1
    print(f"  armpits: {len(comps)} skins, {scraps} faces of scraps gone, +{len(mesh.data.polygons) - n0} faces", flush=True)
