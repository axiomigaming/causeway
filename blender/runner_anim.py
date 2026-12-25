"""Runner animation library (imported by build_runner.py).

Rig conventions (verified by render): down-pointing bones (thigh, shin, upper
arm, forearm, fingers) flex forward with −X, knees flex with +X; up-pointing
bones (hips, spine, chest, neck, head) lean forward with −X, yaw with +Y (the
left side comes forward, the face turns to the character's right) and roll with
+Z (the left side rises); feet point toes-down with −X.

Every clip keys every bone each key, so clips blend cleanly. The root height is
solved from contacts (soles, knees, seat) so feet meet the ground; gait cycles
add ballistic flight phases between stances.
"""
import math
import numpy as np
import os

import bpy
from mathutils import Vector, Euler, Quaternion

from common import CACHE, preview, link, hexcol

FPS = 30
# Leg geometry (thigh, shin, hip-joint height, half the hip width). configure() measures them from the
# rig, so the contact solver and the gait IK plant this body's feet, whatever its proportions.
LT, LS, HIP_Z, HIP_W = 0.42, 0.43, 0.95, 0.1
# Rest-pose sagittal angles (forward +): the thigh's lean, the knee's bend and the shin's lean.
THIGH0, K0, A0 = 0.0, 0.0, 0.0
# Sole points relative to the ankle in the foot's rest frame (y forward, z up): heel, mid, ball, toe tip.
SOLE = [(-0.07, -0.1), (0.02, -0.1), (0.12, -0.097), (0.19, -0.078)]
BONES = None
RIG = None


def mirror(s):
    return "R" if s == "L" else "L"


def sgn(s):
    return 1 if s == "L" else -1


# ------------------------------------------------------------------ semantic pose helpers
def leg(P, s, hip=0.0, knee=0.0, ankle=0.0, toe=0.0, out=0.07, yaw=0.0):  # a hip-width base unless told otherwise
    P[f"thigh.{s}"] = (-hip, yaw, out * sgn(s))
    P[f"shin.{s}"] = (knee, 0, 0)
    P[f"foot.{s}"] = (-ankle, 0, 0)
    P[f"toe.{s}"] = (toe, 0, 0)


ARM_TWIST_MAX = math.radians(70)


def _arm_twist(x, y, z):
    tw = Euler((x, y, z)).to_quaternion().to_swing_twist("Y")[1]
    return math.atan2(math.sin(tw), math.cos(tw))


def arm(P, s, fwd=0.0, elbow=0.0, out=0.12, wrist=0.0, twist=0.0, curl=0.3, shrug=0.0, prot=0.0):
    x, y, z = -fwd, twist * sgn(s), out * sgn(s)
    # Raised arms come out of the Euler wrung about their own length (overhead, 110-170° from bind: they
    # read as twisted). Keep the aim, clamp the twist about the arm's length to ~70°.
    e = Euler((x, y, z))
    q = e.to_quaternion()
    sw, tw = q.to_swing_twist("Y")
    tw = math.atan2(math.sin(tw), math.cos(tw))
    if abs(tw) > ARM_TWIST_MAX:
        q2 = sw @ Quaternion((0.0, 1.0, 0.0), math.copysign(ARM_TWIST_MAX, tw))
        x, y, z = q2.to_euler("XYZ", e)
    P[f"upper_arm.{s}"] = (x, y, z)
    P[f"forearm.{s}"] = (-elbow, 0, 0)
    P[f"hand.{s}"] = (wrist, 0, 0)
    P[f"fingers.{s}"] = (0, 0, -curl * sgn(s))
    P[f"shoulder.{s}"] = (shrug, 0, prot * sgn(s))


def torso(P, lean=0.0, look=0.0, yaw=0.0, roll=0.0, hp=0.0, hyaw=0.0, hroll=0.0, head_yaw=0.0, head_roll=0.0, breath=0.0):
    """lean: upper body forward relative to the pelvis; hp: pelvis pitch forward; yaw/head_yaw are
    absolute (world) rotations of the chest and the head; look: head pitch up relative to the chest."""
    P["hips"] = (-hp, hyaw, hroll)
    dy = yaw - hyaw
    P["spine"] = (-lean * 0.55, dy * 0.5, roll * 0.5)
    P["chest"] = (-lean * 0.45 - breath, dy * 0.5, roll * 0.5)
    hy = head_yaw - yaw
    P["neck"] = (look * 0.6, hy * 0.6, head_roll * 0.5)
    P["head"] = (look * 0.4, hy * 0.4, head_roll * 0.5)


def contact_z(P):
    """Lowest contact point (soles, knees, seat) relative to the hip joints, sagittal plane."""
    hp = -P.get("hips", (0, 0, 0))[0]
    pts = [-0.125 - 0.02 * max(0.0, hp)]  # the seat
    for s in "LR":
        hip = -P.get(f"thigh.{s}", (0, 0, 0))[0]
        knee = P.get(f"shin.{s}", (0, 0, 0))[0]
        ankle = -P.get(f"foot.{s}", (0, 0, 0))[0]
        at = THIGH0 + hip - hp
        as_ = at - knee - K0
        af = as_ - ankle - A0
        kz = -LT * math.cos(at)
        az = kz - LS * math.cos(as_)
        pts.append(kz - 0.058 * abs(math.cos(as_ - at * 0.5)) - 0.01)
        for y, z in SOLE[:2]:
            pts.append(az + y * math.sin(af) + z * math.cos(af))
        # Ball and toes hinge at the toe joint.
        tf = af + P.get(f"toe.{s}", (0, 0, 0))[0]
        jz = az + BALL_J[0] * math.sin(af) + BALL_J[1] * math.cos(af)
        for y, z in TOE_PTS:
            pts.append(jz + y * math.sin(tf) + z * math.cos(tf))
    return min(pts)


def solve_root(P):
    return -(HIP_Z + contact_z(P))


SEAT_D = 0.125  # the seat below the hip joints (sitting on the ground)


def _sole_z(P, s, knee, ankle):
    """Lowest sole point of one leg relative to the hip joints, for a given knee bend and ankle."""
    hp = -P.get("hips", (0, 0, 0))[0]
    hip = -P.get(f"thigh.{s}", (0, 0, 0))[0]
    at = THIGH0 + hip - hp
    as_ = at - knee - K0
    af = as_ - ankle - A0
    az = -LT * math.cos(at) - LS * math.cos(as_)
    return min(az + y * math.sin(af) + z * math.cos(af) for y, z in SOLE)


def sit_ground(P, sides=("L", "R"), splay=0.0):
    """Sitting on the ground, not on an invisible chair: returns the root height that puts the seat on the
    floor, and bends each listed leg's knee until its sole is on the floor too, the sole flat (with the thighs this low, the legs lie out along the stone)."""
    hp = -P.get("hips", (0, 0, 0))[0]
    seat = -SEAT_D - 0.02 * max(0.0, hp)
    for s in sides:
        hip = -P[f"thigh.{s}"][0]
        at = THIGH0 + hip - hp
        lo, hi = 0.0, max(0.05, at - K0 - A0)  # from the shin in line with the thigh to the shin hanging plumb
        for _ in range(40):
            k = 0.5 * (lo + hi)
            as_ = at - k - K0
            if _sole_z(P, s, k, as_ - A0 + splay) > seat:
                lo = k
            else:
                hi = k
        k = 0.5 * (lo + hi)
        as_ = at - k - K0
        P[f"shin.{s}"] = (k, 0, 0)
        # (Legs out along the stone, a sole laid flat wrenched the foot ~85° down from the shin: it rests on
        # the heel instead, the toes falling out a little, ≤ ~45°.)
        P[f"foot.{s}"] = (max(-0.8, -(as_ - A0 + splay)), 0, 0)
    return -(HIP_Z + seat)


def hips_loc(x, y, h):
    """The hips' pose location for a body offset of x (to his L), y (forward) and h (up) in the root's frame.
    The hips bone's rest frame is not quite level (it leans ~1.6°), so this goes through its real rest
    rotation: a long forward travel must not lift or sink the body."""
    R = RIG.data.bones["hips"].matrix_local.to_3x3()
    return R.inverted() @ Vector((x, y, h))


# Where a clip stands after a turn on the spot: later keys (given as before the turn) shift in time and
# place by this, so the body stays where the turn's steps left it. new_action() clears it.
STAGE = {"dt": 0, "x": 0.0, "y": 0.0}


LAST = {}  # the last pose keyed (turn_to steps off from it)


def key(frame, P, z=None, y=0.0, x=0.0, lift=0.0):
    frame += STAGE["dt"]
    x += STAGE["x"]
    y += STAGE["y"]
    LAST.update(frame=frame, P=dict(P), x=x, y=y)
    pb = RIG.pose.bones
    for p in pb:
        p.rotation_euler = Euler((0, 0, 0))
        p.location = Vector((0, 0, 0))
    for name, rot in P.items():
        pb[name].rotation_euler = Euler(rot)
    if z is None:
        # The escapes stand, crouch and kneel in poses the sagittal solve misreads (legs spread, turned,
        # hands on the knees): it left them 5-10 cm off the floor ("frozen in the air"). They go on the
        # floor by forward kinematics. (So does fall_pillar_b, standing up off the stone and turning: the
        # sagittal solve had him ~11 cm up.)
        act = RIG.animation_data.action
        fk = act is not None and (act.name.startswith("win") or act.name == "fall_pillar_b")
        z = floor_z(P, 0.0, 0.0) if fk else solve_root(P)
    # The hips bone points up (+Z world): local X = world X, local Y = world Z, local Z = −world Y.
    pb["hips"].location = hips_loc(x, y, z + lift)
    for p in pb:
        p.keyframe_insert("rotation_euler", frame=frame)
        p.keyframe_insert("location", frame=frame)


def new_action(name):
    STAGE.update(dt=0, x=0.0, y=0.0)
    act = bpy.data.actions.new(name)
    act.use_fake_user = True
    RIG.animation_data_create()
    RIG.animation_data.action = act
    return act


def sample(keys, t):
    """Periodic Catmull-Rom through (t, *values) keys."""
    n = len(keys)
    for i in range(n):
        t0 = keys[i][0]
        t1 = keys[(i + 1) % n][0] + (1.0 if i + 1 == n else 0.0)
        tt = t if t >= t0 else t + 1.0
        if t0 <= tt < t1:
            u = (tt - t0) / (t1 - t0)
            p0, p1, p2, p3 = (keys[(i + k) % n][1:] for k in (-1, 0, 1, 2))
            return [0.5 * ((2 * b) + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u * u + (-a + 3 * b - 3 * c + d) * u ** 3)
                    for a, b, c, d in zip(p0, p1, p2, p3)]
    return list(keys[0][1:])


def lerp(a, b, t):
    return a + (b - a) * t


def ease(t):
    t = max(0.0, min(1.0, t))
    return t * t * (3 - 2 * t)


# ------------------------------------------------------------------ gaits
# Round 31: the run, sprint and dash rebuilt from sprint biomechanics (the numbers are in
# blender/RUN_NOTES.md). One stride cycle, t = 0 the left foot's strike, 0.5 the right's.
#
#   stance (0 … ts): the foot is fixed to the floor. Its anchor slides back under the hip by exactly the
#     contact length D, the foot rolls (midfoot strike → flat → toe-off on the ball in the run; ball →
#     heel down near the floor → ball in the sprint and dash), and the leg is solved by two-bone IK, so
#     the sole never skates. The knee is a stiff spring: ~20° at the strike, 35–40° at mid-stance, near
#     straight at toe-off — not the deep sit of the old cycles.
#   vertical: the hips follow the physics of a bounce. Flight is a ballistic arc (g) from toe-off to the
#     next strike; stance is a smooth dip to the mid-stance low and back up, meeting the flight's
#     velocities at both ends (C1), so the body lands with weight and leaves with push.
#   swing: front-side mechanics. The knee folds straight after toe-off, the heel comes up under the seat
#     as the thigh passes vertical — by the other foot's strike the swing knee is already level with
#     the stance knee — the thigh peaks at the other foot's toe-off (knee drive), then the shin swings
#     out and the foot paws back into the strike at the floor's own speed. Hermite through the keys,
#     joined to the stance solutions at both ends with matching velocities.
#   pelvis: rotation with the reaching leg, the swing side dropping after each strike, an anterior tilt
#     that peaks at each toe-off; a small sway over the stance foot.
#   trunk: a steady forward lean with a little flex as each stance loads; the shoulders counter-rotate
#     against the pelvis.
#   arms: counter-phase with the legs, from the shoulder: driven well back past the hip with the elbow
#     opening, brought through to chest (run) or chin (sprint) height with the elbow closing; the
#     hands toward the midline but not across it, the elbows flaring a little behind.
#   head: level gaze, no yaw: the neck takes out the trunk's rotation, roll and pitch.
#
# S = D / ts is the ground covered per cycle when the stance foot is still: the runtime sets its
# cadence to speed / S (STRIDE in src/world/runner.ts), so the planted foot moves with the floor.
HEEL = SOLE[0]
BALL = SOLE[2]
BALL_OFF = BALL[0] - HEEL[0]
# The toe hinge (relative to the ankle), its height above the floor, and the toes' sole (relative to it).
BALL_J, BALL_JH = BALL, 0.0
TOE_PTS = [(0.0, 0.0), (SOLE[3][0] - BALL[0], SOLE[3][1] - BALL[1])]


def configure(rig):
    """Measure the legs and soles from the rig (rest pose). A rig built from a supplied mesh carries its
    boot's sole as `sole` = (heel, ball, toe tip) forward of the ankle and the ankle's height."""
    global LT, LS, HIP_Z, HIP_W, SOLE, HEEL, BALL, BALL_OFF, THIGH0, K0, A0, BALL_J, BALL_JH, TOE_PTS
    B = rig.data.bones
    hip, knee, ank = B["thigh.L"].head_local, B["shin.L"].head_local, B["foot.L"].head_local
    THIGH0 = math.atan2(knee.y - hip.y, hip.z - knee.z)
    shin0 = math.atan2(ank.y - knee.y, knee.z - ank.z)
    K0 = THIGH0 - shin0
    A0 = shin0
    LT = (B["thigh.L"].tail_local - B["thigh.L"].head_local).length
    LS = (B["shin.L"].tail_local - B["shin.L"].head_local).length
    HIP_Z = B["thigh.L"].head_local.z
    HIP_W = abs(B["thigh.L"].head_local.x)
    if "sole" in rig.keys():
        heel, ball, tip, az = (float(x) for x in rig["sole"])
        SOLE = [(heel + 0.012, -az), (0.3 * heel + 0.7 * ball - 0.05, -az), (ball, -az), (tip - 0.012, -az + 0.008)]
    HEEL, BALL = SOLE[0], SOLE[2]
    BALL_OFF = BALL[0] - HEEL[0]
    if "sole" in rig.keys():
        jz = B["toe.L"].head_local.z - ank.z
        BALL_J = (BALL[0], jz)
        BALL_JH = jz - BALL[1]
        TOE_PTS = [(0.0, -BALL_JH), (SOLE[3][0] - BALL[0], -BALL_JH + 0.012)]
    global R_PAW
    R_PAW = _reach(math.radians(5))
    _HCACHE.clear()
    _CYC.clear()
    print(f"  anim rig rest angles: thigh {math.degrees(THIGH0):+.1f}° knee {math.degrees(K0):+.1f}° shin {math.degrees(A0):+.1f}°", flush=True)
    print(f"  anim rig: thigh {LT:.3f} shin {LS:.3f} hip {HIP_Z:.3f} ±{HIP_W:.3f}  sole {[(round(a, 3), round(b, 3)) for a, b in SOLE]}", flush=True)


G_ACC = 9.81

# Per gait (RUN_NOTES.md):
#   v       design speed (m/s): sets the flight time, hence the ballistic rise
#   ts, D   stance share of the cycle and contact length (m); S = D / ts
#   xtd     the heel's anchor ahead of the hip joint at the strike (m; the ball lands BALL_OFF further on)
#   knee    stance knee flexion at the strike, mid-stance and toe-off (rad): sets the hip heights
#   af      stance foot pitch through the contact (toes up +), by stance fraction
#   swing   (swing fraction, thigh from vertical forward +, knee flexion, ankle) keys between toe-off and strike
#   hp/hp_a pelvis anterior tilt and its wobble; hyaw/hroll pelvis rotation and drop amplitudes
#   lean    trunk lean over the pelvis; chest: shoulder counter-rotation (× the pelvis's); head_down: gaze
#   flex, lag    the trunk's give as each stance loads (rad), and how far the shoulders trail the pelvis (cycles)
#   arm_f/arm_b  upper arm forward / back of the trunk at the peaks; el_f/el_b the elbow there
RUN = dict(
    v=6.6, ts=0.223, D=0.8, xtd=0.15, frames=96, sig_swing=11.0,
    knee=(0.5, 0.98, 0.2),
    af=[(0.0, 0.06), (0.15, 0.0), (0.38, -0.08), (0.7, -0.46), (1.0, -0.9)],
    swing=[(0.13, -0.3, 0.95, 0.45), (0.35, 0.2, 2.05, 0.2), (0.56, 0.86, 1.98, -0.02),
           (0.68, 0.95, 1.62, -0.12), (0.86, 0.62, 1.15, -0.14)],
    hp=0.18, hp_a=0.04, hyaw=0.14, hroll=0.09, lean=0.31, chest=1.2, head_down=0.12, flex=0.044, lag=0.05,
    arm_f=0.72, arm_b=-1.15, el_f=2.0, el_b=0.95, arm_out=0.17, curl=0.65, sway=0.012,
)
SPRINT = dict(
    v=9.0, ts=0.193, D=0.8, xtd=0.15, frames=96, thigh_harm=4, sig_swing=12.0,
    knee=(0.5, 0.95, 0.2),
    af=[(0.0, -0.15), (0.3, -0.08), (0.5, -0.22), (0.75, -0.54), (1.0, -0.97)],
    swing=[(0.13, -0.3, 1.05, 0.5), (0.36, 0.34, 2.35, 0.15), (0.55, 1.1, 2.2, -0.05),
           (0.67, 1.24, 1.84, -0.15), (0.85, 0.8, 1.35, -0.16)],
    hp=0.215, hp_a=0.04, hyaw=0.155, hroll=0.085, lean=0.38, chest=1.25, head_down=0.1, flex=0.036, lag=0.045,
    arm_f=1.0, arm_b=-1.25, el_f=2.05, el_b=0.75, arm_out=0.15, curl=0.8, sway=0.01,
)
# The desperate all-out run of the top tiers: a longer reach, higher knees, a harder pump, more lean.
DASH = dict(
    v=12.0, ts=0.165, D=0.8, xtd=0.15, frames=96, sig_swing=11.0,
    knee=(0.5, 0.92, 0.2),
    af=[(0.0, -0.2), (0.3, -0.11), (0.5, -0.26), (0.75, -0.59), (1.0, -0.98)],
    swing=[(0.13, -0.28, 1.1, 0.5), (0.36, 0.42, 2.32, 0.15), (0.54, 1.22, 2.26, -0.05),
           (0.66, 1.42, 2.0, -0.16), (0.84, 0.92, 1.48, -0.18)],
    hp=0.26, hp_a=0.04, hyaw=0.17, hroll=0.075, lean=0.5, chest=1.3, head_down=0.13, flex=0.024, lag=0.04,
    arm_f=1.15, arm_b=-1.35, el_f=2.1, el_b=0.68, arm_out=0.15, curl=0.95, sway=0.009,
)


# leap_gap's landing stride: the run's contact, stride and strike, the knees much deeper through the
# stance (it soaks the drop); the clip eases from it into the run (both solved, so the plant holds).
RUN_LAND = dict(RUN, knee=(0.72, 1.4, 0.6), frames=96)
SPRINT_LAND = dict(SPRINT, knee=(0.72, 1.4, 0.6), frames=96)
DASH_LAND = dict(DASH, knee=(0.72, 1.4, 0.6), frames=96)
# The moves' run-outs are keyed on a tier's own stride: the run's in the clips as named, the sprint's and the
# dash's in copies suffixed _sprint and _dash (runner.ts blends the three by the tier). Keyed on the run's
# 3.6 m stride only, the run-outs fell 25% short of the floor at the top tier (4.8 m), and a planted foot
# slid 18 cm a frame out of a leap at 60x. (The run-ups and the moves themselves are the same in all three.)
OG, OG_LAND, SFX = RUN, RUN_LAND, ""
LEAP_END = 37  # leap_gap's last frame: its run-out hands back at the phase it reaches (runner.ts OBSTACLES)

# The start clip's run-in: one stride cycle in this many frames (the game's speed is ~6 m/s by then;
# runner.ts EVENTS.start has its footfalls).
START_CYC = round(FPS * (RUN["D"] / RUN["ts"]) / 6.0)


def _rot(y, z, a):
    return y * math.cos(a) - z * math.sin(a), y * math.sin(a) + z * math.cos(a)


def _ankle_from(anchor, af, H):
    """Ankle (x fwd, z up, relative to the hip joint) for a foot pitched af (toes up +) whose heel
    would rest at `anchor` if flat: it pivots on the heel while toes-up, on the ball while toes-down."""
    if af > 0:
        ox, oz = _rot(*HEEL, af)
        return anchor - ox, -H - oz
    # Toes-down the foot hinges at the ball joint (BALL_J, BALL_JH above the floor) while the toes stay
    # flat on the ground: the pivot is the joint, not the sole under it, or the planted toes would slide.
    ox, oz = _rot(*BALL_J, af)
    return anchor + BALL_OFF - ox, -H + BALL_JH - oz


def _ik(ax, az):
    """Sagittal two-bone IK → (world thigh angle, knee flexion). Knee in front of the hip–ankle line."""
    d = min(math.hypot(ax, az), (LT + LS) * 0.9995)
    phi = math.atan2(ax, -az)
    al = math.acos(max(-1.0, min(1.0, (LT * LT + d * d - LS * LS) / (2 * LT * d))))
    at = phi + al
    kx, kz = LT * math.sin(at), -LT * math.cos(at)
    return at, at - math.atan2(ax - kx, -(az - kz))


def _pw(keys, u):
    """Smooth monotone (PCHIP) interpolation through (u, value) keys."""
    if u <= keys[0][0]:
        return keys[0][1]
    if u >= keys[-1][0]:
        return keys[-1][1]
    n = len(keys)
    h = [keys[i + 1][0] - keys[i][0] for i in range(n - 1)]
    d = [(keys[i + 1][1] - keys[i][1]) / h[i] for i in range(n - 1)]
    m = [0.0] * n
    m[0], m[-1] = d[0], d[-1]
    for i in range(1, n - 1):
        if d[i - 1] * d[i] <= 0:
            m[i] = 0.0
        else:
            w1, w2 = 2 * h[i] + h[i - 1], h[i] + 2 * h[i - 1]
            m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i])
    for i in range(n - 1):
        u0, u1 = keys[i][0], keys[i + 1][0]
        if u <= u1:
            t = (u - u0) / h[i]
            a, b = keys[i][1], keys[i + 1][1]
            h00, h10, h01, h11 = 2 * t ** 3 - 3 * t ** 2 + 1, t ** 3 - 2 * t ** 2 + t, -2 * t ** 3 + 3 * t ** 2, t ** 3 - t ** 2
            return h00 * a + h10 * h[i] * m[i] + h01 * b + h11 * h[i] * m[i + 1]
    return keys[-1][1]


def _hermite(pts, t):
    """Cubic Hermite through (t, values, tangent-or-None) points; missing tangents are Catmull-Rom."""
    n = len(pts)
    tans = []
    for i, (ti, vi, mi) in enumerate(pts):
        if mi is not None:
            tans.append(mi)
            continue
        a = pts[max(0, i - 1)]
        b = pts[min(n - 1, i + 1)]
        tans.append([(y - x) / max(1e-6, b[0] - a[0]) for x, y in zip(a[1], b[1])])
    for i in range(n - 1):
        t0, p0, _ = pts[i]
        t1, p1, _ = pts[i + 1]
        if t <= t1 or i == n - 2:
            h = t1 - t0
            s = max(0.0, min(1.0, (t - t0) / h))
            h00, h10, h01, h11 = 2 * s ** 3 - 3 * s ** 2 + 1, s ** 3 - 2 * s ** 2 + s, -2 * s ** 3 + 3 * s ** 2, s ** 3 - s ** 2
            return [h00 * a + h10 * h * ma + h01 * b + h11 * h * mb for a, b, ma, mb in zip(p0, p1, tans[i], tans[i + 1])]
    return list(pts[-1][1])


def _scaled(G, k):
    """Amplitude k < 1 (easing down out of a run, or into one): shorter contacts, lower knees, a smaller
    pump. (decel() and the escapes' slowing steps rely on D scaling by 0.35 + 0.65 k.)"""
    if k >= 0.999:
        return G
    g = dict(G)
    g["D"] = G["D"] * (0.35 + 0.65 * k)
    g["xtd"] = G["xtd"] * (0.45 + 0.55 * k) + 0.06 * (1 - k)
    g["swing"] = [(s, at * (0.35 + 0.65 * k), kn * (0.45 + 0.55 * k), an * k) for s, at, kn, an in G["swing"]]
    g["v"] = G["v"] * k
    for n_ in ("hyaw", "hroll", "hp_a", "sway"):
        g[n_] = G[n_] * k
    g["arm_f"] = 0.1 + (G["arm_f"] - 0.1) * k
    g["arm_b"] = -0.1 + (G["arm_b"] + 0.1) * k
    g["el_b"] = G["el_f"] + (G["el_b"] - G["el_f"]) * k
    g["knee"] = tuple(0.3 + (x - 0.3) * k for x in G["knee"])
    g["af"] = [(u, a * (0.7 + 0.3 * k)) for u, a in G["af"]]  # (a slow step's heel comes up less off the push)
    return g


def _height_for(G, u, knee):
    """Hip height at which the stance knee is flexed `knee` at stance fraction u (bisection)."""
    lo, hi = 0.63 * HIP_Z, HIP_Z + 0.02
    for _ in range(40):
        mid = 0.5 * (lo + hi)
        k_ = _ik(*_ankle_from(G["xtd"] - G["D"] * u, _pw(G["af"], u), mid))[1]
        lo, hi = (lo, mid) if k_ < knee else (mid, hi)
    return 0.5 * (lo + hi)


_HCACHE = {}
MID_U = 0.45  # the stance's low point (the knee's deepest bend), as a share of the contact


def _heights(G):
    """Hip heights at the strike, mid-stance and toe-off, from the stance knee targets."""
    key_ = (G["D"], G["xtd"], G["knee"], tuple(G["af"]))
    if key_ not in _HCACHE:
        ktd, kmid, kto = G["knee"]
        _HCACHE[key_] = (_height_for(G, 0.0, ktd), _height_for(G, MID_U, kmid), _height_for(G, 1.0, kto))
    return _HCACHE[key_]


def _cycle_time(G):
    """Seconds per stride cycle at the gait's design speed (kept to a runner's turnover)."""
    cad = G["v"] / (G["D"] / G["ts"]) if G["v"] > 0.1 else 1.0
    return 1.0 / min(2.8, max(1.2, cad))


def _vertical(G, loc):
    """Hip-joint height at step phase loc ∈ [0, 0.5): a bounce. Flight is ballistic from toe-off to the
    strike. The stance is a spring between the two: it takes over the fall at the flight's own speed, sinks
    to the height of the deepest knee and drives up to the speed the next flight leaves at, so the whole
    curve is smooth and the weight reads. (Solved from a knee curve instead, the hips fell 4-5 cm in the
    first third of the contact, rose, and sank again behind the push-off: a stab and a bump each step.)"""
    htd, hmid, hto = _heights(G)
    T = _cycle_time(G)
    ts = G["ts"]
    tf = (0.5 - ts) * T
    # Out of a full run the flight shrinks with the stride (a jog's feet barely leave the floor).
    g = G_ACC * min(1.0, G["v"] / 6.0) ** 2
    vto = (htd - hto) / tf + g * tf / 2
    if loc >= ts:
        tau = (loc - ts) * T
        return hto + vto * tau - g * tau * tau / 2
    ds, vtd = ts * T, vto - g * tf

    def spring(u):
        return ((2 * u ** 3 - 3 * u * u + 1) * htd + (u ** 3 - 2 * u * u + u) * ds * vtd
                + (3 * u * u - 2 * u ** 3) * hto + (u ** 3 - u * u) * ds * vto)

    u = loc / ts
    give = min(0.0, hmid - spring(MID_U)) / (MID_U * (1 - MID_U)) ** 2
    return spring(u) + give * (u * (1 - u)) ** 2


def _pelvis(ph, G):
    """Pelvis yaw (left side forward +), roll (left side up +), forward tilt and hip height at phase ph."""
    tw = 2 * math.pi
    ts = G["ts"]
    # The hip of the reaching leg comes forward into its strike.
    hy = G["hyaw"] * math.cos(tw * (ph - 0.97))
    # The swing side drops through each stance (the stance side up), most just before mid-stance.
    roll = G["hroll"] * math.sin(tw * (ph - (0.42 * ts + 0.02) + 0.25))
    # Tilted forward most as each hip extends behind at toe-off.
    hp = G["hp"] + G["hp_a"] * math.cos(2 * tw * (ph - ts))
    return hy, roll, hp, _vertical(G, ph % 0.5)


def _hip_of(s, hy, roll):
    """Hip joint (forward, up) offset from the pelvis centre for the pelvis yaw and roll."""
    return sgn(s) * HIP_W * math.sin(hy), sgn(s) * HIP_W * math.sin(roll)


def _stance_leg(s, ph, t, G):
    """(world thigh angle, knee, ankle joint, toe) of leg s in stance at its own phase t."""
    hy, roll, _, H = _pelvis(ph, G)
    hx, hz = _hip_of(s, hy, roll)
    u = t / G["ts"]
    af = _pw(G["af"], u)
    ax, az = _ankle_from(G["xtd"] - G["D"] * u - hx, af, H + hz)
    at, knee = _ik(ax, az)
    ankle = (at - knee) - af
    toe = min(1.2, max(0.0, -af))  # the toes stay flat on the ground
    return at, knee, ankle, toe


ROLL_COMP = -1.0  # the thighs take out the pelvis roll: tilted with it, the planted foot swung sideways
STRIKE_U0 = 0.62  # share of the swing from which the leg is steered onto its strike about the hip ...
STRIKE_W = 0.22  # ... taking over fully this much later


def _reach(knee):
    return math.sqrt(LT * LT + LS * LS + 2 * LT * LS * math.cos(knee))


PAW_GIVE = 0.0
# How fast the leg may still be opening as it starts down (× the mean rate to its strike's length): slow, so
# the shin stays folded under the high knee and opens only as the thigh comes down and back. (At 2 it kicked
# out ahead with the thigh still up, nearly straight, 52 cm in front of the hips: a jogger's reach.)
STRIKE_OPEN = 0.25
R_PAW = None  # the longest the pawing leg gets: the hip-to-ankle reach at 5° of knee, a safety stop (set by configure): the curve itself turns before it


# The hip extends on a moment after toe-off, then turns forward: the share of the push-off's extension speed
# the swing starts with. (0.8 turned it in ~0.04 of a cycle, under a frame at the sprint's turnover: the
# thighs' 5th-plus harmonics, the critic's judder at 5x. Cut much harder, the lifting toe dragged forward.)
SWING_HIP_CARRY = 0.8


def _swing_leg(s, ph, t, G):
    off = 0.0 if s == "L" else 0.5
    ts = G["ts"]
    sw = 1.0 - ts
    e = 0.003
    ph_to = (ts - off) % 1.0
    ph_td = (1.0 - off) % 1.0
    a0 = _stance_leg(s, ph_to, ts - 1e-6, G)[:3]
    a0m = _stance_leg(s, (ph_to - e) % 1.0, ts - e, G)[:3]
    a1 = _stance_leg(s, ph_td, 0.0, G)[:3]
    a1p = _stance_leg(s, (ph_td + e) % 1.0, e, G)[:3]
    # Leaving the floor the leg carries the push-off's speed into the swing; it meets the next stance at
    # the stance's own speed (the foot paws back at the floor's pace: no skid, no stop at the strike).
    m0 = [(x - y) / (e / sw) for x, y in zip(a0, a0m)]
    m1 = [(y - x) / (e / sw) for x, y in zip(a1, a1p)]
    # The knee is still extending through the push-off: it carries on a moment before it folds (stopped dead
    # at toe-off, the hips hauled the leg on and the lifting toe dragged forward over the floor).
    m0[1] = m0[1] if m0[1] > 0 else 0.6 * m0[1]
    m0[0] *= SWING_HIP_CARRY
    m1[2] *= 0.5  # the ankle comes into the strike already turning, at half the stance's rate (at none, it turned all at once on the stone)
    m0[2] *= 0.3  # the push-off's plantarflexion eases off as the foot leaves the stone (in full it flicked on ~38° in a frame)
    m1[1] *= 0.3
    # (A right-footed man: the right knee drives ~4 % higher, the left a little less. The strikes are the same.)
    side = 1.035 if s == "R" else 0.965
    pts = [(0.0, list(a0), m0)] + [(k[0], [k[1] * side, k[2] * (0.5 + 0.5 * side), k[3]], None) for k in G["swing"]] + [(1.0, list(a1), m1)]
    u = (t - ts) / sw
    at, knee, ankle = _hermite(pts, u)
    if u > STRIKE_U0:
        # The strike: the leg paws back onto the stone as a sprinter's does, steered as a length and an angle
        # about the hip. From where the swing has the ankle at STRIKE_U0 (and how fast it is moving) both run
        # on Hermite curves into the strike's own length and angle at the stance's own rates: the foot lands
        # exactly where the stance plants it, moving as the stance moves it (still over the floor: no skid),
        # the knee's extension slowing to nothing just before it lands and turning into the stance's give.
        # (In joint space the run's foot skimmed forward over the floor for a frame or two before the strike;
        # steered in floor space it reached past its contact and the knee locked straight, 0.1 of a cycle,
        # then snapped ~35° at the strike.)
        t0 = ts + STRIKE_U0 * sw

        def polar(at_, kn_):
            ax_ = LT * math.sin(at_) + LS * math.sin(at_ - kn_)
            az_ = -LT * math.cos(at_) - LS * math.cos(at_ - kn_)
            return math.hypot(ax_, az_), math.atan2(ax_, -az_)
        q0 = _hermite(pts, STRIKE_U0)
        q0p = _hermite(pts, STRIKE_U0 + e)
        r0, th0 = polar(q0[0], q0[1])
        r0p, th0p = polar(q0p[0], q0p[1])
        r1, th1 = polar(a1[0], a1[1])
        r1p, th1p = polar(a1p[0], a1p[1])
        h = 1.0 - t0
        V0 = ((r0p - r0) / (e * sw), (th0p - th0) / (e * sw))
        # (The leg comes into the strike at PAW_GIVE of the stance's own shortening: at none, still reaching down, so
        # the foot drops the last 3-5 cm onto the stone. Already shortening at 0.6 it skimmed in under 1 cm up, and at
        # the full rate the curve overshot to the longest the leg reaches and held it there for a tenth of a cycle.)
        V1 = (PAW_GIVE * (r1p - r1) / e, (th1p - th1) / e)
        # The leg lengthens only into its strike: it never overreaches its length there and shortens back.
        V0 = (max(0.0, min(V0[0], STRIKE_OPEN * (r1 - r0) / h)), V0[1])
        sN = (t - t0) / h
        b = (2 * sN ** 3 - 3 * sN ** 2 + 1, sN ** 3 - 2 * sN ** 2 + sN, -2 * sN ** 3 + 3 * sN ** 2, sN ** 3 - sN ** 2)
        rr = b[0] * r0 + b[1] * h * V0[0] + b[2] * r1 + b[3] * h * V1[0]
        tt = b[0] * th0 + b[1] * h * V0[1] + b[2] * th1 + b[3] * h * V1[1]
        rr = min(rr, R_PAW)
        at_i, kn_i = _ik(rr * math.sin(tt), -rr * math.cos(tt))
        w = ease((u - STRIKE_U0) / STRIKE_W)
        at += (at_i - at) * w
        knee += (kn_i - knee) * w
    knee = max(0.04, knee)
    # The toes leave the ground bent and straighten over the first part of the swing; a forefoot strike's
    # toes come round to meet the stone.
    toe = min(1.2, max(0.0, -G["af"][-1][1])) * math.exp(-(u / 0.22) ** 2)
    toe += min(1.2, max(0.0, -G["af"][0][1])) * ease((u - 0.75) / 0.25)
    return at, knee, ankle, toe


def _leg_state(s, ph, G):
    t = (ph + (0.0 if s == "L" else 0.5)) % 1.0
    if t < G["ts"]:
        return _stance_leg(s, ph, t, G)
    return _swing_leg(s, ph, t, G)


def _arm_pose(P, m, t, G, k):
    """Arm m pumping in counter-phase with the opposite leg, whose own phase is t. (Anim round 9: worked from
    the shoulder down, each joint after the one before it: the girdle carries the shoulder forward and back,
    the upper arm follows, the elbow opens late in the drive back and closes late coming through, and the hand
    trails the forearm, loose. In step with one another they moved as one bent stick.)"""
    tw = 2 * math.pi
    # Forward peak with the opposite thigh's (its knee drive, at the other foot's toe-off); the drive back
    # is a little quicker than the swing through (a 2nd harmonic skews it).
    # (Not a mirror: the left arm swings a little less and later, its elbow kept more closed.)
    left = m == "L"
    peak = G["ts"] + 0.5 + (0.012 if left else 0.0)

    def swing(d):
        a_ = math.cos(tw * (t - peak - d)) + 0.12 * math.sin(2 * tw * (t - peak - d))
        return max(-1.0, min(1.0, a_ / 1.03))
    a = swing(0.0)
    mid = 0.5 * (G["arm_f"] + G["arm_b"])
    amp = 0.5 * (G["arm_f"] - G["arm_b"]) * (0.92 if left else 1.0)
    fwd = mid + amp * a
    e = math.cos(tw * (t - peak - 0.07)) + 0.18 * math.cos(2 * tw * (t - peak - 0.07))
    e = max(-1.0, min(1.0, e / 1.02))
    elbow = 0.5 * (G["el_f"] + G["el_b"]) + 0.5 * (G["el_f"] - G["el_b"]) * e + (0.1 if left else 0.0)
    # In front the hand comes toward the midline (not across it); behind, the elbow flares out a little.
    out = G["arm_out"] + 0.17 * max(0.0, -a) - 0.05 * max(0.0, a) + (0.02 if left else 0.0)
    # The hand trails: bent back as the forearm comes through, falling forward as it is driven down and back.
    va = (swing(0.12 - 0.02) - swing(0.12 + 0.02)) / (0.04 * tw)
    girdle = swing(-0.03)
    arm(P, m, fwd=fwd, elbow=elbow, out=out, wrist=0.05 - 0.24 * va * k, twist=0.16 * a * k,
        curl=G["curl"] + 0.12 * e * k, prot=0.22 * girdle * k, shrug=(0.03 + 0.06 * max(0.0, girdle)) * k)


def _gait(ph, G, k=1.0):
    """Pose, lateral root offset and hip-joint height for gait G at cycle phase ph (0 = left strike)."""
    G = _scaled(G, k)
    tw = 2 * math.pi
    P = {}
    hy, roll, hp, H = _pelvis(ph, G)
    hp = hp * (0.4 + 0.6 * k)
    ts = G["ts"]
    for s in "LR":
        at, knee, ankle, toe = _leg_state(s, ph, G)
        t = (ph + (0.0 if s == "L" else 0.5)) % 1.0
        # A narrow track: the stance foot lands near the body's line; the swing knee tracks straight
        # (eased out and back in, so the planted foot does not step sideways at the strike).
        out = -0.03 if t < ts else -0.03 + 0.05 * math.sin(math.pi * (t - ts) / (1 - ts)) ** 2
        # Solved angles are world (sagittal); take the rig's rest angles out so the joints land where the
        # solver put them.
        P[f"thigh.{s}"] = (-(at + hp - THIGH0), hy * 0.8, out * sgn(s) + ROLL_COMP * roll)
        P[f"shin.{s}"] = (knee - K0, 0, 0)
        P[f"foot.{s}"] = (-(ankle - A0), 0, 0)
        P[f"toe.{s}"] = (toe, 0, 0)
        _arm_pose(P, mirror(s), t, G, k)
    # Trunk (anim round 9): the pelvis leads and the shoulders answer it a moment later, turning against it and
    # tilting the other way; the spine gives as each stance loads, after the knee has, and lifts in the push;
    # the head rides on top, level, but on a neck: it dips and turns with the chest a little, later still.
    # (All on the pelvis's own instant the back moved as a board, and the head as if on a rail.)
    lag = G["lag"]

    def loaded(d):
        x = ((ph - d) % 0.5) - MID_U * ts
        return math.exp(-(x / (0.5 * ts + 0.04)) ** 2)
    flex = G["flex"] * k * (loaded(0.045) - 0.4)
    lean = G["lean"] * (0.4 + 0.6 * k) + flex
    chest_yaw = -G["chest"] * _pelvis(ph - lag, G)[0] + 0.02 * k
    late = -G["chest"] * _pelvis(ph - 2.2 * lag, G)[0]
    tilt = -0.95 * _pelvis(ph - lag, G)[1] - 0.012 * k
    look = hp + lean - G["head_down"] - 0.15 * G["flex"] * k * (loaded(0.06) - 0.4)
    torso(P, lean=lean, look=look, yaw=chest_yaw, roll=tilt, hp=hp, hyaw=hy, hroll=roll,
          head_yaw=0.12 * late, head_roll=0.14 * tilt + 0.012 * k)
    # The body sways a little over each stance foot.
    x = G["sway"] * math.cos(tw * (ph - ts * 0.5))
    return P, x, H - HIP_Z


# The cycle is sampled densely and the swing legs and upper body lightly filtered (a periodic Gaussian):
# played at 2-2.6 cycles a second, any corner left in a velocity zig-zags frame to frame. The stance legs
# are not filtered — the IK keeps the planted foot exact — and the filter on a swing leg fades out
# over the last and first few samples either side of the contact, so the joins stay where they are.
CYCLE_N = 240
SIG_SWING = 3.0  # samples (1.25 % of the cycle)
SIG_BODY = 2.0
SIG_TOE = 18.0
EDGE = 0.055  # share of the cycle over which the swing's filter fades in after toe-off and out before the strike

_CYC = {}
# The hips' height through a gait cycle is low-passed with this σ, in game frames at the gait's design speed
# (_cycle). 0.5 keeps a 2.3-3.4 cm bob; 0.8 smoothed it to 1.6-2.9 cm and put more of the turn in the knee.
Z_SIG = 0.5
_ZRES = {}  # per cycle: the planted ankle's largest error after the stance leg's re-solve (m), for checks

# A gait's thighs (its thigh_harm) kept to the stride's first harmonics, and its swing legs filtered wider
# (sig_swing samples). The sprint's push-off ends in a turn back within a frame at its turnover, and what
# that leaves above the 4th harmonic (1.5° at the 5th) aliased frame to frame: the critic's thigh judder,
# 0.12 at 5x (limit 0.1), anywhere from 0.03 to 0.13 by how the frames fell on the stride. Through each
# stance the knee and the hips' height take up the change, so the planted ankle (and the foot's pitch) stay
# exactly where the stance put them; the take-up eases out over COMP_EDGE of the swing either side. (Not
# the dash's: its hips' bob would take up to 10.5 cm/frame², and its thighs judder less.)
COMP_EDGE = 0.06


def _thigh_band(raw, G, k, harm):
    import numpy as np
    Gs = _scaled(G, k)
    ts = Gs["ts"]
    n = len(raw)
    hp = [_pelvis(i / n, Gs)[2] * (0.4 + 0.6 * k) for i in range(n)]
    out = [(dict(P), x, z) for P, x, z in raw]
    dz = [0.0] * n
    for s_ in "LR":
        X = np.array([R[0][f"thigh.{s_}"][0] for R in raw])
        F = np.fft.rfft(X)
        F[harm + 1:] = 0
        X2 = np.fft.irfft(F, n)
        off = 0.0 if s_ == "L" else 0.5
        for i in range(n):
            P = out[i][0]
            th = P[f"thigh.{s_}"]
            P[f"thigh.{s_}"] = (float(X2[i]), th[1], th[2])
            t = (i / n + off) % 1.0
            d = 0.0 if t < ts else min(t - ts, 1.0 - t)
            w = 1.0 - ease(d / COMP_EDGE)
            if w <= 0.0:
                continue
            at = THIGH0 - hp[i] - X[i]
            at2 = THIGH0 - hp[i] - float(X2[i])
            kn = raw[i][0][f"shin.{s_}"][0] + K0
            ax = LT * math.sin(at) + LS * math.sin(at - kn)
            az = -LT * math.cos(at) - LS * math.cos(at - kn)
            v = max(-1.0, min(1.0, (ax - LT * math.sin(at2)) / LS))
            kn2 = at2 - math.asin(v)
            az2 = -LT * math.cos(at2) - LS * math.cos(at2 - kn2)
            kn_new = kn + (kn2 - kn) * w
            P[f"shin.{s_}"] = (kn_new - K0,) + tuple(raw[i][0][f"shin.{s_}"][1:])
            # the foot's pitch in the world kept (its joint turns by what the shin's direction changed)
            fo = raw[i][0][f"foot.{s_}"]
            ankle = A0 - fo[0]
            ankle2 = ankle + ((at2 - kn_new) - (at - kn)) * w
            P[f"foot.{s_}"] = (A0 - ankle2,) + tuple(fo[1:])
            dz[i] += (az - az2) * w
    res = [(P, x, z + dz[i]) for i, (P, x, z) in enumerate(out)]
    for P, x, z in res:
        for nm, v in P.items():
            if any(vv != vv for vv in v):
                raise ValueError(f"NaN in banded {nm} (k {k})")
        if z != z:
            raise ValueError(f"NaN hip height (k {k})")
    return res


def _wrap_smooth(vals, sig):
    n = len(vals)
    r = int(math.ceil(3 * sig))
    w = [math.exp(-0.5 * (j / sig) ** 2) for j in range(-r, r + 1)]
    sw = sum(w)
    return [sum(w[j + r] * vals[(i + j) % n] for j in range(-r, r + 1)) / sw for i in range(n)]


def _cycle(G, k):
    key_ = (id(G), round(k, 4))
    if key_ in _CYC:
        return _CYC[key_]
    raw = [_gait(i / CYCLE_N, G, k) for i in range(CYCLE_N)]
    if G.get("thigh_harm"):
        raw = _thigh_band(raw, G, k, G["thigh_harm"])
    ts = _scaled(G, k)["ts"]
    names = list(raw[0][0].keys())
    out = [dict() for _ in range(CYCLE_N)]
    for nm in names:
        side = nm[-1] if nm[-2:] in (".L", ".R") else None
        legb = nm.split(".")[0] in ("thigh", "shin", "foot", "toe")
        for a in range(3):
            vals = [R[0][nm][a] for R in raw]
            if nm.startswith("toe."):
                # The toes hinge at the ball, which bears the load through the push-off: smoothing them moves
                # no planted point, and unfiltered they flicked straight from the toe-off bend in a frame.
                sm = _wrap_smooth(vals, SIG_TOE)
            else:
                sm = _wrap_smooth(vals, G.get("sig_swing", SIG_SWING) if legb else SIG_BODY)
            if legb and not nm.startswith("toe."):
                off = 0.0 if side == "L" else 0.5
                for i in range(CYCLE_N):
                    t = (i / CYCLE_N + off) % 1.0
                    # 0 through the stance, easing to 1 within EDGE of its ends.
                    d = min(t - ts, 1.0 - t) if t >= ts else 0.0
                    w = ease(d / EDGE)
                    sm[i] = vals[i] + (sm[i] - vals[i]) * w
            for i in range(CYCLE_N):
                out[i].setdefault(nm, [0.0, 0.0, 0.0])[a] = sm[i]
    xs = _wrap_smooth([R[1] for R in raw], SIG_BODY)
    # The hips' height low-passed over Z_SIG of a game frame (σ). The stance's height is solved from the knee
    # spring and falls through the last fifth of the contact (the leg trailing) while the flight launches
    # rising; with the sprint's banded thighs taken up in it too, that met as a V in one game frame at every
    # toe-off (5.6 cm/frame² in the dash, 8.4 in the sprint at their design speeds; a 2.5-3 cm hitch from
    # the chase camera). Now C1 into the flight: 2.0 / 3.4 / 2.7 cm/frame² at most (run / sprint / dash).
    zr = [R[2] for R in raw]
    zs = _wrap_smooth(zr, Z_SIG * CYCLE_N / (30.0 * _cycle_time(_scaled(G, k))))
    # The planted leg is solved again for the height it now hangs from (thigh and knee, the foot's pitch kept
    # in the world), so the ankle stays exactly where the stance put it: the leg extends through the push-off
    # as the hips carry on smoothly into the flight. Full through the contact, easing out within EDGE of its
    # ends. (The knee alone left the ankle travelling 2.5-4.9 cm along the floor.)
    Gs = _scaled(G, k)
    hp = [_pelvis(i / CYCLE_N, Gs)[2] * (0.4 + 0.6 * k) for i in range(CYCLE_N)]
    slip = 0.0
    for s_ in "LR":
        off = 0.0 if s_ == "L" else 0.5
        for i in range(CYCLE_N):
            t = (i / CYCLE_N + off) % 1.0
            w = 1.0 if t < ts else 1.0 - ease(min(t - ts, 1.0 - t) / EDGE)
            r = (zs[i] - zr[i]) * w
            if w <= 0.0 or abs(r) < 1e-6:
                continue
            P = out[i]
            at = THIGH0 - hp[i] - P[f"thigh.{s_}"][0]
            kn = P[f"shin.{s_}"][0] + K0
            ax = LT * math.sin(at) + LS * math.sin(at - kn)
            az = -LT * math.cos(at) - LS * math.cos(at - kn)
            at2, kn2 = _ik(ax, az - r)
            P[f"thigh.{s_}"][0] = THIGH0 - hp[i] - at2
            P[f"shin.{s_}"][0] = kn2 - K0
            P[f"foot.{s_}"][0] -= (at2 - kn2) - (at - kn)
            if t < ts:
                ex = LT * math.sin(at2) + LS * math.sin(at2 - kn2) - ax
                ez = -LT * math.cos(at2) - LS * math.cos(at2 - kn2) - (az - r)
                slip = max(slip, math.hypot(ex, ez))
    _ZRES[key_] = slip
    res = [({nm: tuple(v) for nm, v in out[i].items()}, xs[i], zs[i]) for i in range(CYCLE_N)]
    _CYC[key_] = res
    return res


# Lateral plant lock (per gait, filled by gait_clip from the rig's real forward kinematics): the thigh's
# side swing (rad) per stride phase that holds each planted ball still across the floor. The stance IK is
# sagittal; the pelvis's twist and drop and the leg's counter-twist moved the planted ball 2-3 cm sideways
# through each contact (2 cm a game frame late in the run's).
_LAT = {}


def _lat(G, s, ph):
    tab = _LAT.get(id(G))
    if not tab:
        return 0.0
    c = tab[s]
    n = len(c) - 1
    f = (ph % 1.0) * n
    i = int(f)
    return c[i] + (c[min(n, i + 1)] - c[i]) * (f - i)


def _gait_smooth(ph, G, k=1.0):
    c = _cycle(G, k)
    f = (ph % 1.0) * CYCLE_N
    i = int(f) % CYCLE_N
    j = (i + 1) % CYCLE_N
    u = f - int(f)
    P = {nm: tuple(a + (b - a) * u for a, b in zip(c[i][0][nm], c[j][0][nm])) for nm in c[i][0]}
    if id(G) in _LAT:
        for s_ in "LR":
            x_, y_, z_ = P[f"thigh.{s_}"]
            P[f"thigh.{s_}"] = (x_, y_, z_ + k * _lat(G, s_, ph))
    return P, c[i][1] + (c[j][1] - c[i][1]) * u, c[i][2] + (c[j][2] - c[i][2]) * u


def loco(ph, G, k=1.0):
    P, x, _ = _gait_smooth(ph, G, k)
    return P, x


def gait_root(ph, G, k=1.0):
    return _gait_smooth(ph, G, k)[2]


def _ball_x(s, fr):
    bpy.context.scene.frame_set(fr)
    return (RIG.matrix_world @ RIG.pose.bones[f"toe.{s}"].head).x


LAT_TAPER = 0.08  # share of the cycle over which the plant lock's correction eases out into the swing


def gait_clip(name, G):
    new_action(name)
    n = G["frames"]
    _LAT.pop(id(G), None)

    def key_all():
        for f in range(n + 1):
            P, x, z = _gait_smooth(f / n, G)
            key(f + 1, P, z=z, x=x)
    key_all()
    # Lateral plant lock: measure each planted ball across the floor on the posed rig, swing the thigh to
    # hold it where it landed (mean of the contact), ease the correction out into the swing. Three passes.
    ts = G["ts"]
    tab = {"L": [0.0] * (n + 1), "R": [0.0] * (n + 1)}
    for _ in range(3):
        for s in "LR":
            off = 0.0 if s == "L" else 0.5
            st = [f for f in range(n + 1) if (f / n + off) % 1.0 < ts]
            xs = {f: _ball_x(s, f + 1) for f in st}
            target = sum(xs.values()) / len(xs)
            # Gain: the ball's sideways travel per radian of thigh side swing (hip-to-ball drop, signed).
            f0 = st[len(st) // 2]
            fc = RIG.animation_data.action.fcurves.find(f'pose.bones["thigh.{s}"].rotation_euler', index=2)
            kp = next(k for k in fc.keyframe_points if abs(k.co[0] - (f0 + 1)) < 1e-3)
            kp.co[1] += 0.02
            fc.update()
            gain = (_ball_x(s, f0 + 1) - xs[f0]) / 0.02
            kp.co[1] -= 0.02
            fc.update()
            corr = {f: (target - xs[f]) / gain for f in st}
            for f in range(n + 1):
                t = (f / n + off) % 1.0
                if f in corr:
                    tab[s][f] += corr[f]
                    continue
                # Swing: ease from the nearest contact edge's correction to none.
                d_to, d_td = t - ts, 1.0 - t
                edge = max(st, key=lambda g: (g / n + off) % 1.0) if d_to < d_td else min(st, key=lambda g: (g / n + off) % 1.0)
                tab[s][f] += corr[edge] * (1.0 - ease(min(d_to, d_td) / LAT_TAPER))
        _LAT[id(G)] = {s: list(v) for s, v in tab.items()}
        key_all()
    hs = _heights(G)
    T = _cycle_time(G)
    print(f"  gait {name}: S = {G['D'] / G['ts']:.3f} m/cycle; hip heights strike/mid/toe-off {['%.3f' % h for h in hs]}; "
          f"contact {G['ts'] * T * 1000:.0f} ms, flight {(0.5 - G['ts']) * T * 1000:.0f} ms at {G['v']} m/s", flush=True)


# ------------------------------------------------------------------ poses
def ready_pose(br=0.0):
    P = {}
    torso(P, lean=0.62 + 0.02 * br, look=0.62, hp=0.2, yaw=0.08, hyaw=0.05, head_yaw=0.0)
    leg(P, "L", hip=0.95, knee=1.45, ankle=-0.35)
    leg(P, "R", hip=-0.12, knee=0.85, ankle=0.25, toe=0.5)
    arm(P, "R", fwd=0.85, elbow=1.25, out=0.14, curl=0.7)
    arm(P, "L", fwd=-0.7, elbow=0.95, out=0.2, curl=0.7)
    return P


def standing(P, wide=0.06, bend=0.05):
    # Feet flat whatever the pelvis does: a pelvis pitched forward (torso hp, set before this) takes the
    # thighs with it, so the hips flex by as much again to keep the knees over the feet, and the ankles take
    # exactly the shins' tilt. (Anim round 9: the ankles followed the pelvis too, and a crouch with the hands
    # on the knees stood on its heels, the toes 12° up off the stone.)
    hp = -P.get("hips", (0.0, 0.0, 0.0))[0]
    leg(P, "L", hip=0.04 + bend + hp, knee=0.06 + bend * 2, ankle=-0.02 - bend, out=wide)
    leg(P, "R", hip=-0.02 + bend + hp, knee=0.03 + bend * 2, ankle=-0.05 - bend, out=wide + 0.02)


START_ACC, START_V = 8.4, 6.5  # game.ts: the launch (6 m/s² × 1.4 in the run's first second) to speedOf at 1x


def start_disp(fr):
    """How far the game has carried him (m) by frame fr of the start clip (clip time (fr - 1) / 30)."""
    t = (fr - 1) / FPS
    t1 = START_V / START_ACC
    return 0.5 * START_ACC * t * t if t < t1 else 0.5 * START_ACC * t1 * t1 + START_V * (t - t1)


def start_frames(keys):
    """Every frame between sparse keys (frame, pose, lift): each angle and the root height on a monotone
    cubic (PCHIP: no overshoot at a held extreme), as [pose, root z, lateral x]."""
    out = {}
    names = set().union(*(set(P) for _, P, _ in keys))
    zs = [(fr, solve_root(P) + lift) for fr, P, lift in keys]
    for fr in range(keys[0][0], keys[-1][0] + 1):
        P = {}
        for nm in names:
            P[nm] = tuple(_pw([(k, Q.get(nm, (0.0, 0.0, 0.0))[i]) for k, Q, _ in keys], fr) for i in range(3))
        out[fr] = [P, _pw(zs, fr), 0.0]
    return out


def _leg_sag(P, s):
    """Leg s of pose P in the sagittal plane: (hip joint fwd, up offsets, pelvis pitch, ankle rel. the hip
    joint (fwd, up), foot pitch (toes up +))."""
    hp = -P["hips"][0]
    hx, hz = _hip_of(s, P["hips"][1], P["hips"][2])
    at = THIGH0 - P[f"thigh.{s}"][0] - hp
    as_ = at - P[f"shin.{s}"][0] - K0
    af = as_ + P[f"foot.{s}"][0] - A0
    return hx, hz, hp, LT * math.sin(at) + LS * math.sin(as_), -LT * math.cos(at) - LS * math.cos(as_), af


def plant_legs(frames, plants, disp, out_n=2):
    """Hold each listed stance (side, first frame, last frame) on the floor: the ball of the foot stays where
    it is on the first frame (set on the stone) while the root travels disp(frame) metres forward, the leg
    solved by sagittal two-bone IK under the hips as keyed, the foot pitched as keyed but never toes-up
    (the heel would go through the stone). The leg eases back to its keyed motion over out_n frames after
    the last (its toe-off). frames: {frame: [pose, root z, x]}, edited in place."""
    for s, f0, f1 in plants:
        P0, z0, _ = frames[f0]
        hx, hz, hp, ax, az, af = _leg_sag(P0, s)
        ox, oz = _rot(*BALL_J, min(af, 0.0))
        bx = disp(f0) + hx + ax + ox  # the ball, forward along the floor from where the clip began
        solved = {}
        for fr in range(f0, f1 + 1):
            P, z, _ = frames[fr]
            hx, hz, hp, ax, az, af = _leg_sag(P, s)
            af = min(af, 0.0)
            ox, oz = _rot(*BALL_J, af)
            H = HIP_Z + z + hz
            at, knee = _ik(bx - disp(fr) - hx - ox, BALL_JH - H - oz)
            solved[fr] = {f"thigh.{s}": (-(at + hp - THIGH0),) + tuple(P[f"thigh.{s}"][1:]),
                          f"shin.{s}": (knee - K0,) + tuple(P[f"shin.{s}"][1:]),
                          f"foot.{s}": (-((at - knee) - af - A0),) + tuple(P[f"foot.{s}"][1:])}
        for fr, Q in solved.items():
            frames[fr][0].update(Q)
        for i in range(1, out_n + 1):
            fr = f1 + i
            if fr not in frames:
                break
            w = ease(i / (out_n + 1.0))
            P = frames[fr][0]
            for nm, v in solved[f1].items():
                P[nm] = lerp_pose({nm: v}, {nm: P[nm]}, w)[nm]


def put_ball(P, s, z, bx, bz, af):
    """Leg s solved so that its ball is bx ahead of the root's hips and bz over the floor, the foot pitched af."""
    hx, hz, hp, _, _, _ = _leg_sag(P, s)
    ox, oz = _rot(*BALL_J, af)
    at, knee = _ik(bx - hx - ox, bz - (HIP_Z + z + hz) - oz)
    P[f"thigh.{s}"] = (-(at + hp - THIGH0),) + tuple(P[f"thigh.{s}"][1:])
    P[f"shin.{s}"] = (knee - K0,) + tuple(P[f"shin.{s}"][1:])
    P[f"foot.{s}"] = (-((at - knee) - af - A0),) + tuple(P[f"foot.{s}"][1:])


def ball_of(P, s, z):
    """Leg s's ball: (ahead of the root's hips, over the floor) and the foot's pitch, from the pose."""
    hx, hz, _, ax, az, af = _leg_sag(P, s)
    ox, oz = _rot(*BALL_J, af)
    return hx + ax + ox, HIP_Z + z + hz + az + oz, af


def clear_feet(frames, over={}):
    """No ball under the stone on any frame, and over it by `over`[(side, frame)] metres where a swinging foot
    comes down to its strike (or it skims the floor on the way): the leg is folded that much by sagittal IK,
    the foot where it was along the floor and pitched as it was."""
    for fr in sorted(frames):
        P, z, _ = frames[fr]
        for s in "LR":
            hx, hz, hp, ax, az, af = _leg_sag(P, s)
            H = HIP_Z + z + hz
            lack = BALL_JH + over.get((s, fr), 0.0) - (H + az + _rot(*BALL_J, af)[1])
            if lack <= 0.001:
                continue
            at, knee = _ik(ax, az + lack)
            P[f"thigh.{s}"] = (-(at + hp - THIGH0),) + tuple(P[f"thigh.{s}"][1:])
            P[f"shin.{s}"] = (knee - K0,) + tuple(P[f"shin.{s}"][1:])
            P[f"foot.{s}"] = (-((at - knee) - af - A0),) + tuple(P[f"foot.{s}"][1:])


def build(rig):
    global RIG
    RIG = rig
    configure(rig)
    for p in rig.pose.bones:
        p.rotation_mode = "XYZ"

    # ---------------------------------------------------------- gaits
    gait_clip("run", RUN)
    gait_clip("sprint", SPRINT)
    gait_clip("dash", DASH)
    # (leap_gap's landing stride: solved here for its plant lock, not exported.)
    gait_clip("run_land", RUN_LAND)
    bpy.data.actions.remove(bpy.data.actions["run_land"])
    for nm, G in (("sprint_land", SPRINT_LAND), ("dash_land", DASH_LAND)):
        gait_clip(nm, G)
        bpy.data.actions.remove(bpy.data.actions[nm])

    # ---------------------------------------------------------- idle: a ready stance — knees soft, weight rocking
    # from foot to foot, hands loose in front of the hips, a breathing cycle, glances back down the
    # causeway, a strap tug
    new_action("idle")
    for f in range(0, 151, 5):
        t = f / 150
        br = math.sin(t * 2 * math.pi * 2)
        glance_l = ease((f - 40) / 12) * (1 - ease((f - 68) / 12))
        glance_r = ease((f - 80) / 12) * (1 - ease((f - 108) / 14))
        tug = ease((f - 112) / 10) * (1 - ease((f - 136) / 10))
        sway = math.sin(t * 2 * math.pi)
        P = {}
        torso(P, lean=0.11 + 0.015 * br, look=0.1 + 0.08 * glance_r - 0.04 * tug, yaw=-0.14 * glance_l + 0.1 * glance_r + 0.04 * sway,
              roll=0.02 * sway, hroll=-0.045 * sway, hyaw=0.05 * sway, hp=0.06, head_yaw=-0.8 * glance_l + 0.65 * glance_r + 0.15 * tug,
              head_roll=0.03 * sway, breath=0.025 * br)
        # Left foot a half step ahead; the weight rocks onto the right hip and back.
        leg(P, "L", hip=0.2 + 0.05 * sway, knee=0.32 + 0.08 * sway, ankle=0.12 + 0.03 * sway, out=0.07)
        leg(P, "R", hip=0.05 - 0.05 * sway, knee=0.18 - 0.06 * sway, ankle=0.12 - 0.03 * sway, out=0.1)
        # (The arms hang, elbows soft: held out in front at ~50° the forearms read as carrying a tray.)
        arm(P, "L", fwd=0.14 + 0.03 * br, elbow=0.42 + 0.05 * br, out=0.1, wrist=0.15, twist=-0.25, curl=0.3)
        arm(P, "R", fwd=0.1 + 0.57 * tug, elbow=0.36 + 1.54 * tug, out=0.1 - 0.1 * tug, wrist=0.12 + 0.03 * tug, twist=-0.25 + 0.5 * tug, curl=0.3 + 0.8 * tug)
        P["shoulder.L"] = (0.03 * br, 0, 0.04)
        P["shoulder.R"] = (0.03 * br + 0.08 * tug, 0, 0.04)
        key(f + 1, P, x=0.012 * sway)

    # ---------------------------------------------------------- idle_b: weight onto one hip, roll the neck and
    # shoulders, look up at the ruins, brush dust off the forearm, settle (plays in turn with idle)
    new_action("idle_b")
    for f in range(0, 181, 5):
        t = f / 180
        br = math.sin(t * 2 * math.pi * 3)
        hipk = ease(f / 25) * (1 - ease((f - 150) / 25))          # weight onto the right leg
        neck = ease((f - 20) / 12) * (1 - ease((f - 56) / 14))    # a slow neck roll
        nroll = math.sin((f - 20) / 36 * 2 * math.pi) if 20 <= f <= 56 else 0.0
        up = ease((f - 62) / 16) * (1 - ease((f - 104) / 16))     # looks up at the heights
        brush = ease((f - 108) / 8) * (1 - ease((f - 142) / 10))  # brushes the left forearm
        stroke = math.sin((f - 108) / 34 * 3 * 2 * math.pi) if 108 <= f <= 142 else 0.0
        P = {}
        torso(P, lean=0.03 + 0.1 * brush + 0.01 * br, look=0.05 + 0.5 * up - 0.25 * brush + 0.2 * neck * nroll, yaw=0.06 * hipk - 0.1 * brush,
              roll=-0.03 * hipk, hroll=0.06 * hipk, hyaw=-0.04 * hipk, head_yaw=0.25 * up - 0.2 * brush + 0.15 * neck,
              head_roll=0.18 * neck * math.cos((f - 20) / 36 * 2 * math.pi) if 20 <= f <= 56 else 0.0, breath=0.016 * br)
        leg(P, "R", hip=0.02, knee=0.02, ankle=0.0, out=0.08 + 0.02 * hipk)
        leg(P, "L", hip=0.1 + 0.12 * hipk, knee=0.12 + 0.3 * hipk, ankle=0.08 + 0.12 * hipk, out=0.06 - 0.02 * hipk)
        arm(P, "L", fwd=0.13 + 0.68 * brush, elbow=0.42 + 1.03 * brush, out=0.1 - 0.12 * brush, twist=-0.25 + 0.75 * brush, curl=0.3 - 0.1 * brush)
        arm(P, "R", fwd=0.1 + 0.54 * brush + 0.05 * stroke * brush, elbow=0.38 + 1.32 * brush, out=0.1 - 0.16 * brush + 0.04 * stroke * brush,
            twist=-0.25 + 0.55 * brush, curl=0.3 - 0.2 * brush)
        P["shoulder.L"] = (0.02 * br + 0.1 * neck * max(0.0, nroll), 0, 0)
        P["shoulder.R"] = (0.02 * br + 0.1 * neck * max(0.0, -nroll), 0, 0)
        key(f + 1, P, x=-0.03 * hipk)

    # ---------------------------------------------------------- idle_c: getting ready to run — a look down the
    # causeway, shake out the hands, two quick bounces on the balls of the feet, a shoulder roll, a big breath out
    new_action("idle_c")
    for f in range(0, 181, 3):
        br = math.sin(f / 180 * 2 * math.pi * 3)
        look = ease((f - 6) / 14) * (1 - ease((f - 44) / 14))                 # peers down the way ahead
        shake = ease((f - 48) / 6) * (1 - ease((f - 86) / 8))                 # shakes out the hands
        sh = math.sin(f * 2.6) * shake
        bounce = ease((f - 92) / 5) * (1 - ease((f - 124) / 6))               # bounces on the toes
        bz = abs(math.sin((f - 92) / 32 * 2 * math.pi)) * bounce
        roll = ease((f - 126) / 8) * (1 - ease((f - 160) / 10))               # rolls the shoulders back
        rph = (f - 126) / 34 * 2 * math.pi
        blow = ease((f - 150) / 10) * (1 - ease((f - 176) / 6))               # a long breath out
        P = {}
        torso(P, lean=0.05 + 0.08 * look - 0.03 * blow + 0.012 * br + 0.03 * bz, look=0.02 - 0.06 * look - 0.1 * blow,
              yaw=0.05 * look, head_yaw=0.12 * look, roll=0.02 * sh, breath=0.018 * br - 0.03 * blow)
        bend = 0.1 + 0.1 * bz + 0.04 * look
        standing(P, wide=0.07, bend=bend)
        for s_, k in (("L", 1.0), ("R", -1.0)):
            arm(P, s_, fwd=0.12 + 0.27 * shake + 0.05 * sh * k + 0.05 * bz, elbow=0.4 + 0.45 * shake + 0.2 * bz,
                out=0.1 + 0.02 * shake + 0.03 * sh, wrist=0.35 * sh * k, twist=-0.25 + 0.25 * shake + 0.2 * sh, curl=0.3 - 0.2 * shake,
                shrug=0.08 * roll * max(0.0, math.sin(rph)), prot=0.1 * roll * math.cos(rph))
        # On the toes at the top of each bounce.
        for s_ in "LR":
            if bz > 0.01:
                th, kn, an, to = P[f"thigh.{s_}"], P[f"shin.{s_}"], P[f"foot.{s_}"], P[f"toe.{s_}"]
                P[f"foot.{s_}"] = (an[0] - 0.35 * bz, 0, 0)
                P[f"toe.{s_}"] = (0.35 * bz, 0, 0)
        key(f + 1, P, x=0.01 * sh)

    # ---------------------------------------------------------- ready: coiled, rocking gently on the balls of the feet
    new_action("ready")
    for f in range(0, 41, 4):
        br = math.sin(f / 40 * 2 * math.pi)
        key(f + 1, ready_pose(br), y=0.015 * br)

    # ---------------------------------------------------------- start: the burst out of the crouch into the run
    # Anticipation (sink and cock the arms), an explosive push off the front foot with the rear knee
    # driving through, then three accelerating steps — short and low, rising to the run by the fourth
    # plant (a left strike, where the run cycle begins).
    new_action("start")
    SK = [(1, ready_pose(), 0.0)]
    # Set: the weight rocks back a touch onto the rear foot, the arms cock.
    P = ready_pose()
    torso(P, lean=0.55, look=0.6, hp=0.16, yaw=0.08, hyaw=0.05)
    leg(P, "L", hip=0.9, knee=1.6, ankle=-0.4)
    leg(P, "R", hip=-0.05, knee=1.0, ankle=0.3, toe=0.55)
    arm(P, "R", fwd=0.7, elbow=1.4, out=0.14, curl=0.9)
    arm(P, "L", fwd=-0.8, elbow=1.0, out=0.2, curl=0.9)
    SK.append((3, P, -0.02))
    P = ready_pose()
    torso(P, lean=0.7, look=0.66, hp=0.24, yaw=0.12, hyaw=0.06)
    leg(P, "L", hip=1.15, knee=1.85, ankle=-0.5)
    leg(P, "R", hip=0.0, knee=1.2, ankle=0.4, toe=0.65)
    arm(P, "R", fwd=1.15, elbow=1.5, out=0.14, curl=0.9)
    arm(P, "L", fwd=-0.85, elbow=1.05, out=0.2, curl=0.9)
    SK.append((5, P, -0.035))
    P = {}
    torso(P, lean=0.85, look=0.78, hp=0.24, hyaw=-0.2, yaw=0.18)
    leg(P, "L", hip=-0.32, knee=0.06, ankle=0.95, toe=0.85)
    leg(P, "R", hip=1.35, knee=2.1, ankle=0.25)
    arm(P, "L", fwd=1.15, elbow=1.75, curl=1.0, prot=0.15, out=0.04, shrug=0.05)
    # (Not further back: bent 60° forward as he drives out, an arm thrown back past ~50° came up beside the
    # head, the hand open, like a wave.)
    arm(P, "R", fwd=-0.8, elbow=1.3, out=0.16, curl=1.0)
    SK.append((9, P, 0.04))
    P = {}
    torso(P, lean=0.7, look=0.64, hp=0.2, hyaw=-0.06)
    leg(P, "R", hip=0.42, knee=0.55, ankle=-0.05)
    leg(P, "L", hip=-0.42, knee=1.1, ankle=0.55)
    arm(P, "L", fwd=1.15, elbow=1.5, out=0.1, curl=1.0, prot=0.12)
    arm(P, "R", fwd=-0.95, elbow=1.05, out=0.22, curl=1.0)
    SK.append((12, P, 0.0))
    P = {}
    torso(P, lean=0.62, look=0.6, hp=0.18, hyaw=0.14, yaw=-0.12)
    leg(P, "R", hip=-0.42, knee=0.3, ankle=0.72, toe=0.6)
    leg(P, "L", hip=1.12, knee=1.5, ankle=0.15)
    arm(P, "R", fwd=1.3, elbow=1.35, curl=0.85, prot=0.12, out=0.07)
    arm(P, "L", fwd=-1.0, elbow=0.95, out=0.2, curl=0.85)
    SK.append((16, P, 0.025))
    P = {}
    torso(P, lean=0.55, look=0.55, hp=0.16, hyaw=0.05)
    leg(P, "L", hip=0.4, knee=0.45, ankle=-0.05)
    leg(P, "R", hip=-0.4, knee=1.2, ankle=0.55)
    arm(P, "R", fwd=1.05, elbow=1.5, out=0.1, curl=1.0, prot=0.1)
    arm(P, "L", fwd=-0.85, elbow=1.05, out=0.22, curl=1.0)
    for nm, v in loco(0.0, RUN, 0.85)[0].items():
        if nm.split(".")[0] in ("thigh", "shin", "foot", "toe"):
            P[nm] = v
    SK.append((19, P, 0.0))
    P19, z19 = P, solve_root(P)
    # Into the run: keyed every frame on the gait itself (phase 0 = this left strike at frame 19, the next a
    # stride cycle later at the game's pace by then, ~6 m/s: START_CYC frames), the stride lengthening.
    # Keyed every 3-4 frames, the in-betweens dropped the swinging foot to the floor early and it touched down still travelling (the "planted" foot slid ~9 cm/frame in game). The
    # legs take the gait over 2 frames, the trunk and arms over 6 (cut in at once, the arms swung 70°+ in
    # a frame).
    SF = start_frames(SK)
    for fr in range(20, 20 + START_CYC):
        ph = (fr - 19) / START_CYC
        k = 0.85 + 0.15 * min(1.0, (fr - 19) / 10)
        G, x = loco(ph % 1.0, RUN, k)
        z = gait_root(ph % 1.0, RUN, k)
        wl = ease((fr - 19) / 2.0)
        wb = ease((fr - 19) / 6.0)
        P = {}
        for nm in set(G) | set(P19):
            w = wl if nm.split(".")[0] in ("thigh", "shin", "foot", "toe") else wb
            P[nm] = lerp_pose({nm: P19.get(nm, (0.0, 0.0, 0.0))}, {nm: G.get(nm, (0.0, 0.0, 0.0))}, w)[nm]
        SF[fr] = [P, z19 + (z - z19) * wl, x * wl]
    # (Anim round 9) The feet that bear him are held on the stone. Played unpinned (runner.ts UNPINNED: the
    # launch outruns a pin), the keyed steps slid against the floor the game launches under him (8.4 m/s²
    # from rest to 6.5 m/s): the pushing ball 6-18 cm a frame and 8 cm into the stone, the first right
    # strike 3-15 cm, the left 20-23 cm a frame. Each stance is solved on the floor (plant_legs) against
    # that launch, the ball held where it struck (the push foot's heel rising off it as keyed).
    plant_legs(SF, (("L", 1, 8), ("R", 1, 4), ("R", 12, 15), ("L", 19, 22), ("R", 28, 31)), start_disp)
    for f_, b_ in ((19, "foot.L"), (28, "foot.R")):  # (each strike's foot already turning flat)
        SF[f_][0][b_] = lerp_pose({"f": SF[f_][0][b_]}, {"f": SF[f_ + 1][0][b_]}, 0.35)["f"]
    clear_feet(SF, {("L", 17): 0.07, ("L", 18): 0.025, ("R", 10): 0.12, ("R", 11): 0.05})
    for fr in sorted(SF):
        P, z, x = SF[fr]
        key(fr, P, z=z, x=x)

    # ---------------------------------------------------------- chasm: skid, teeter and windmill at the edge, sit back hard
    new_action("fall_chasm")
    P0, x0 = loco(0.0, RUN)
    key(1, P0, z=gait_root(0.0, RUN), x=x0)
    P = {}
    torso(P, lean=-0.12, look=0.25, hp=-0.05)
    leg(P, "L", hip=0.75, knee=0.25, ankle=-0.3)
    leg(P, "R", hip=0.1, knee=0.9, ankle=0.2)
    arm(P, "L", fwd=1.1, elbow=0.6, out=0.4, curl=0.1)
    arm(P, "R", fwd=0.9, elbow=0.7, out=0.45, curl=0.1)
    key(4, P, lift=-0.035)
    # The catch: thrown back off the skid, arms flung out wide (it reads from behind as well as the side).
    P = {}
    torso(P, lean=-0.28, look=0.3, hp=-0.08, roll=0.05)
    leg(P, "L", hip=0.9, knee=0.45, ankle=-0.35)
    leg(P, "R", hip=0.35, knee=1.3, ankle=0.0)
    arm(P, "L", fwd=0.7, elbow=0.3, out=1.25, curl=0.0)
    arm(P, "R", fwd=0.6, elbow=0.35, out=1.3, curl=0.0)
    key(9, P)
    # The teeter: the lip under his toes, he rocks side to side on one foot then the other, the arms
    # windmilling out at the sides against it, the head snapping to the drop and back.
    teeter = [
        # fr, lean, roll, lifted leg, L arm (fwd, out), R arm (fwd, out), head yaw, look
        (13, 0.35, 0.2, "R", (1.6, 1.25), (0.2, 0.9), 0.15, -0.55),
        (17, 0.22, -0.22, "L", (0.3, 0.85), (1.7, 1.3), -0.2, -0.3),
        (21, -0.08, 0.14, "R", (1.95, 0.7), (1.0, 1.35), 0.1, 0.1),
        (25, 0.45, -0.12, None, (1.3, 0.95), (1.45, 1.0), 0.0, -0.6),
    ]
    for fr, lean, roll, lift, la, ra, hy, look in teeter:
        P = {}
        torso(P, lean=lean, look=look, hp=0.12, roll=roll, hroll=-0.5 * roll, head_yaw=hy, head_roll=-0.3 * roll)
        leg(P, "L", hip=0.3, knee=0.3, ankle=0.35, toe=0.4)
        leg(P, "R", hip=-0.05, knee=0.3, ankle=0.55, toe=0.5, out=0.08)
        if lift == "R":
            leg(P, "R", hip=-0.45, knee=1.2, ankle=0.3, out=0.25)
        elif lift == "L":
            leg(P, "L", hip=-0.4, knee=1.15, ankle=0.3, out=0.25)
        arm(P, "L", fwd=la[0], elbow=0.35, out=la[1], curl=0.05)
        arm(P, "R", fwd=ra[0], elbow=0.35, out=ra[1], curl=0.05)
        key(fr, P)
    # The lip crumbles: the knees buckle, he snatches down at the edge with both hands.
    P = {}
    torso(P, lean=0.75, look=-0.55, hp=0.3, roll=0.05)
    leg(P, "L", hip=0.75, knee=1.1, ankle=0.1, toe=0.3)
    leg(P, "R", hip=0.4, knee=1.25, ankle=0.4, toe=0.5, out=0.1)
    arm(P, "L", fwd=1.25, elbow=0.25, out=0.35, wrist=-0.6, curl=0.6)
    arm(P, "R", fwd=1.15, elbow=0.3, out=0.4, wrist=-0.6, curl=0.6)
    key(29, P, lift=-0.06)
    # Over the edge: the grab closes on nothing, arms up after it, legs kicking.
    P = {}
    torso(P, lean=0.62, look=-0.3, hp=0.25, roll=0.06)
    leg(P, "L", hip=0.5, knee=0.9, ankle=0.4, toe=0.5)
    leg(P, "R", hip=-0.3, knee=0.7, ankle=0.5, toe=0.4, out=0.08)
    arm(P, "L", fwd=1.9, elbow=0.5, out=0.55, curl=0.4)
    arm(P, "R", fwd=1.7, elbow=0.6, out=0.65, curl=0.4)
    key(33, P, y=0.18)
    z_fall = solve_root(P)
    # Falling (ballistic from frame 34, 1.1 s: the game drops the slab under him then): pitched forward
    # over the lip and drifting on past it, never sitting back; legs trailing and kicking, arms flailing
    # up and out. The water (2.2 m below the deck) takes his feet at ~1.77 s (the game's splash is at
    # 1.75 s); he plunges in, slows, and is fully under by ~2.4 s (the game hides him at 2.6 s).
    WATER = -2.2  # the lowest point (his feet) reaches the surface
    for fr in range(35, 83, 2):
        u = (fr - 34) / FPS
        w = fr * 0.9
        drop = -0.5 * G_ACC * u * u
        if drop < WATER:
            # In the water: the plunge slows hard; the body folds a little as it goes under.
            ui = math.sqrt(2 * -WATER / G_ACC)
            v0 = G_ACC * ui
            t2 = u - ui
            drop = WATER - (v0 * t2 - 0.5 * 10.0 * t2 * t2 if t2 < v0 / 10.0 else v0 * v0 / 20.0)
        k = min(1.0, u * 1.5)
        P = {}
        # The whole body tips forward from the hips as he goes (a tumble, not a standing drop), ~60°
        # by the water; the trunk dips further, the head lifts to look where he is going.
        torso(P, lean=0.5 + 0.3 * k, look=0.1 + 0.45 * k, hp=0.25 + 0.8 * k, roll=0.14 * math.sin(w * 0.5),
              head_yaw=0.1 * math.sin(w * 0.4))
        leg(P, "L", hip=-0.1 + 0.4 * math.sin(w), knee=0.45 + 0.45 * max(0.0, math.sin(w + 1.2)), ankle=0.4, out=0.2)
        leg(P, "R", hip=-0.1 - 0.4 * math.sin(w), knee=0.45 + 0.45 * max(0.0, -math.sin(w + 1.2)), ankle=0.4, out=0.24)
        # Arms thrown up and out, clawing at the air (kept short of overhead, where the axes flip).
        arm(P, "L", fwd=2.0 + 0.35 * math.sin(w * 1.3), elbow=0.35 + 0.3 * math.sin(w), out=0.75 + 0.25 * math.sin(w * 1.1), curl=0.3)
        arm(P, "R", fwd=1.95 - 0.35 * math.sin(w * 1.3 + 0.8), elbow=0.45, out=0.8 + 0.25 * math.cos(w * 1.1), curl=0.3)
        # (On one root height: solved from each flailing pose it jumped ±25 cm key to key.)
        key(fr, P, z=z_fall + drop, y=0.18 + 1.6 * min(u, 0.9) + 0.4 * max(0.0, u - 0.9))

    # ---------------------------------------------------------- gate: slam to a stop, recoil, stagger back, sink down
    new_action("fall_gate")
    run_in()
    # Brake: the front foot plants hard, the hips drop, the arms start up.
    P = {}
    torso(P, lean=-0.12, look=0.2, hp=-0.03)
    # (Anim round 9: deep over the braking leg, and bent through the recoil: on knees of 20-35° he stopped
    # dead like a post, the legs straight together, and stood there through the slow motion.)
    leg(P, "L", hip=1.0, knee=0.8, ankle=-0.25, out=0.11)
    leg(P, "R", hip=0.2, knee=1.45, ankle=0.35, toe=0.3, out=0.13)
    arm(P, "L", fwd=0.9, elbow=1.3, out=0.3, curl=0.4)
    arm(P, "R", fwd=0.85, elbow=1.35, out=0.3, curl=0.4)
    key(4, P, lift=-0.035)
    # Shield: forearms up in front of the face (hands at brow height, never above the head), chin
    # tucked, the face turning away from the slab.
    shield = dict(fwd=1.3, elbow=2.15, out=0.46, twist=-0.35, wrist=0.2, curl=0.85, shrug=0.25)
    P = {}
    torso(P, lean=-0.06, look=-0.28, hp=-0.04, head_yaw=0.38, head_roll=0.08)
    leg(P, "L", hip=0.95, knee=1.05, ankle=-0.2, out=0.12)
    leg(P, "R", hip=0.05, knee=1.3, ankle=0.4, toe=0.3, out=0.15)
    arm(P, "L", **shield)
    arm(P, "R", **shield)
    key(7, P, y=0.04)
    # The slam: thrown back, still shielding.
    P = {}
    torso(P, lean=-0.42, look=0.1, hp=-0.12, roll=0.06, head_yaw=0.3, head_roll=-0.04)
    leg(P, "L", hip=0.7, knee=0.75, ankle=-0.05, out=0.13)
    leg(P, "R", hip=-0.3, knee=0.95, ankle=0.4, toe=0.3, out=0.17)
    arm(P, "L", **dict(shield, fwd=1.15, elbow=1.95))
    arm(P, "R", **dict(shield, fwd=1.1, elbow=2.0))
    key(10, P, y=-0.02)
    # Stagger back: right foot, then left, arms coming down and out for balance.
    P = {}
    torso(P, lean=-0.24, look=0.0, hp=-0.08, roll=0.1, head_yaw=0.15)
    leg(P, "R", hip=-0.45, knee=0.85, ankle=0.3, toe=0.2, out=0.17)
    leg(P, "L", hip=0.6, knee=0.95, ankle=-0.05, out=0.13)
    arm(P, "L", fwd=0.85, elbow=1.6, out=0.48, curl=0.5)
    arm(P, "R", fwd=0.8, elbow=1.65, out=0.5, curl=0.5)
    key(15, P, y=-0.18)
    P = {}
    torso(P, lean=-0.1, look=-0.05, hp=-0.05, roll=-0.08)
    leg(P, "L", hip=-0.3, knee=0.95, ankle=0.35, toe=0.2, out=0.13)
    leg(P, "R", hip=0.5, knee=0.9, ankle=0.0, out=0.15)
    arm(P, "L", fwd=0.7, elbow=1.0, out=0.45, curl=0.4)
    arm(P, "R", fwd=0.15, elbow=0.75, out=0.75, curl=0.4)
    key(21, P, y=-0.32)
    P = {}
    torso(P, lean=0.06, look=-0.05)
    standing(P, wide=0.12, bend=0.26)
    arm(P, "L", fwd=0.25, elbow=0.6, out=0.3, curl=0.4)
    arm(P, "R", fwd=0.22, elbow=0.6, out=0.32, curl=0.4)
    key(27, P, y=-0.38)
    # The fight goes out of him: hands drop, the shoulders round and sag, the head goes down.
    for fr, slump, br in ((34, 0.5, 0.0), (40, 1.0, 1.0)):
        P = {}
        torso(P, lean=0.12 + 0.2 * slump, look=-0.15 - 0.3 * slump, hp=0.04, breath=0.03 * br)
        standing(P, wide=0.1, bend=0.14 + 0.1 * slump)
        arm(P, "L", fwd=0.08, elbow=0.2, out=0.12, curl=0.3)
        arm(P, "R", fwd=0.05, elbow=0.18, out=0.12, curl=0.3)
        P["shoulder.L"] = (-0.1 * slump, 0, 0.16 * slump)
        P["shoulder.R"] = (-0.1 * slump, 0, 0.16 * slump)
        key(fr, P, y=-0.4)
    # Crash round 6 (critic: "he stands in front of a closed door"): shut out, he does not stand there.
    # The knees go (1.5 s): down onto both knees on the stone, then he sinks back onto his heels, the
    # hands dropping onto his thighs, the head bowed; a long breath, a slow shake of the head, and the
    # head sinks lower. Kneeling keyed on the floor (fkey: knees, shins and feet on the stone).
    # (Half way down: the knees bend over the feet, the trunk leaning out over them to balance.)
    P = {}
    torso(P, lean=0.35, look=-0.45, hp=0.1)
    leg(P, "L", hip=0.85, knee=1.35, ankle=0.35, toe=0.3)
    leg(P, "R", hip=0.75, knee=1.45, ankle=0.4, toe=0.35, out=0.08)
    arm(P, "L", fwd=0.35, elbow=0.3, out=0.18, curl=0.3)
    arm(P, "R", fwd=0.3, elbow=0.32, out=0.18, curl=0.3)
    fkey(46, P, y=-0.4)
    def heels(fr, t, br, hy=0.0, low=0.0):
        """Sat back on the heels (t: how far down), hands on the thighs, the head bowed."""
        P = {}
        torso(P, lean=0.3 + 0.12 * low - 0.04 * br, look=-0.5 - 0.15 * low, hp=0.12 - 0.25 * t, head_yaw=hy, breath=0.05 * br)
        u = min(1.0, t / 0.6)
        # (The feet laid flat behind, on their tops: ~55° from the stance, inside the ankle's range.)
        leg(P, "L", hip=0.1 + 0.55 * t, knee=1.75 + 0.6 * t, ankle=-0.5 + 1.42 * u, toe=0.5 * (1 - u))
        leg(P, "R", hip=0.15 + 0.55 * t, knee=1.8 + 0.6 * t, ankle=-0.5 + 1.42 * u, toe=0.5 * (1 - u), out=0.08)
        arm(P, "L", fwd=0.15 + 0.45 * t, elbow=0.2 + 0.35 * t, out=0.15, wrist=-0.2 * t, curl=0.4)
        arm(P, "R", fwd=0.12 + 0.45 * t, elbow=0.22 + 0.35 * t, out=0.15, wrist=-0.2 * t, curl=0.4)
        P["shoulder.L"] = (-0.08, 0, 0.14)
        P["shoulder.R"] = (-0.08, 0, 0.14)
        fkey(fr, P, y=-0.4)
    # (Down onto the knees and straight on back onto the heels: kneeling upright on tucked toes held the
    # knees off the stone.)
    for fr, t in ((52, 0.12), (55, 0.3), (58, 0.6), (62, 0.85), (66, 1.0)):
        heels(fr, t, 0.0)
    for fr in range(69, LIVE_END + 1, 3):
        tt = (fr - 66) / FPS
        br = 0.5 - 0.5 * math.cos(2 * math.pi * tt / (0.9 + 0.4 * min(1.0, tt / 5)))
        shake = math.sin(tt * 2.2) * ease((tt - 1.2) / 0.6) * (1 - ease((tt - 3.2) / 0.6))
        heels(fr, 1.0, br, hy=0.25 * shake, low=ease((tt - 3.6) / 1.2))

    # ---------------------------------------------------------- rockfall: flinch, cover the head, drop to a crouch
    new_action("fall_rock")
    P0, x0 = loco(0.0, RUN)
    key(1, P0, z=gait_root(0.0, RUN), x=x0)
    P, x = loco(0.12, RUN)
    torso(P, lean=0.0, look=0.55, hp=0.06, head_yaw=0.15)
    arm(P, "L", fwd=0.6, elbow=1.3, out=0.3, curl=0.4, shrug=0.1)
    arm(P, "R", fwd=0.4, elbow=1.3, out=0.3, curl=0.4, shrug=0.1)
    key(3, P, z=gait_root(0.12, RUN), x=x)
    P = {}
    torso(P, lean=0.1, look=-0.4, hp=0.0)
    leg(P, "L", hip=0.6, knee=0.4, ankle=-0.2)
    leg(P, "R", hip=0.0, knee=0.9, ankle=0.3)
    arm(P, "L", fwd=1.2, elbow=1.2, out=0.5, curl=0.5, shrug=0.25)
    arm(P, "R", fwd=1.15, elbow=1.25, out=0.5, curl=0.5, shrug=0.25)
    key(5, P, lift=-0.02)
    # Hands clasped over the back of the head, elbows forward round the face: a crouch under the
    # falling rock, not arms in the air.
    cover = dict(fwd=1.9, elbow=2.45, out=0.5, twist=-0.45, curl=0.9, shrug=0.3)
    P = {}
    torso(P, lean=0.35, look=-0.35, hp=0.05)
    # (Down into a squat on the left foot, the sole flat on the stone, keyed on the floor: tucked with the
    # feet hanging under him he hung 20-40 cm in the air, limbs still.)
    leg(P, "L", hip=0.9, knee=1.15, ankle=-0.65)
    leg(P, "R", hip=0.3, knee=1.4, ankle=0.4, toe=0.4)
    arm(P, "L", **cover)
    arm(P, "R", **cover)
    fkey(8, P)
    P8r = P
    P = {}
    torso(P, lean=0.6, look=-0.4, hp=0.2)
    leg(P, "L", hip=1.25, knee=1.7, ankle=-0.8)
    leg(P, "R", hip=0.9, knee=2.1, ankle=0.3, toe=0.5)
    arm(P, "L", **cover)
    arm(P, "R", **cover)
    fkey(14, P)
    P14r = P
    # (and on the floor every frame between: the joints' in-betweens lifted both feet ~10 cm)
    for fr in range(9, 14):
        fkey(fr, lerp_pose(P8r, P, ease((fr - 8) / 6.0)))
    # Crash round 6 (critic: "the rock misses him and he ends crouching beside it, unhurt"): a stone
    # comes down on his back as he crouches (ROCK_HIT, 0.53 s; the game throws it there: game.ts
    # ROCK_HIT_*), and drives him flat onto the stone: the back caves under it, the knees skid out
    # behind, the chest goes down with the hands still clasped over his head (0.77 s). He lies there,
    # face down, the breath knocked out of him; once he tries to lift his head and get a hand under him,
    # and it gives; the hands stay over his head to the end of the shot.
    # The blow (frame 17): the back pushed down and forward, the head down between the arms.
    P = {}
    torso(P, lean=0.95, look=-0.6, hp=0.42, roll=0.06)
    leg(P, "L", hip=1.25, knee=1.75, ankle=-0.6)
    leg(P, "R", hip=0.85, knee=2.05, ankle=0.3, toe=0.5)
    c = dict(cover, shrug=0.4)
    arm(P, "L", **c)
    arm(P, "R", **c)
    for fr in (15, 16):
        fkey(fr, lerp_pose(P14r, P, ease((fr - 14) / 3.0)))
    fkey(17, P, y=0.04)
    P17 = P
    # Pitching forward: the knees slide back and out from under him, the trunk going down flat.
    P = {}
    torso(P, lean=0.55, look=-0.2, hp=0.95, roll=0.05)
    # (The left foot still under its toes as the knee goes: pointed already, it drove 11 cm into the stone.)
    leg(P, "L", hip=0.7, knee=1.25, ankle=-0.45, toe=0.75)
    leg(P, "R", hip=0.5, knee=1.4, ankle=0.3, toe=0.4)
    arm(P, "L", **c)
    arm(P, "R", **c)
    fkey(18, lerp_pose(P17, P, 0.4), y=0.12)
    fkey(20, P, y=0.3)
    P20 = P
    # Chest on the stone (0.77 s), the head turned to the side under the clasped arms, the legs out.
    PRONE_COVER = dict(fwd=2.3, elbow=2.2, out=0.85, twist=-0.45, curl=0.9, shrug=0.3)

    def prone(look, hy, br=0.0, kn=0.25, kh=0.15, sh=0.3, la=None, ra=None, hroll=0.08, hp=1.55):
        P = {}
        # (The small of the back sags, the pelvis down on the stone: propped on the elbows the chest
        # rides ~25 cm up, and a straight back held the hips and legs that far off the stone.)
        torso(P, lean=-0.18, look=look + 0.12, hp=hp, hroll=hroll, head_yaw=hy, breath=0.07 * br)
        leg(P, "L", hip=kh, knee=kn, ankle=0.95, out=0.12, yaw=-0.55)
        leg(P, "R", hip=kh - 0.05, knee=kn - 0.08, ankle=0.95, out=0.1, yaw=0.55)
        # (Lying, the clasp over the head lies forward along the stone, the elbows out to the sides: the
        # standing cover's elbows went down into the floor and propped him 20 cm off it.)
        arm(P, "L", **(la or dict(PRONE_COVER, shrug=sh)))
        arm(P, "R", **(ra or dict(PRONE_COVER, shrug=sh)))
        return P
    P = prone(0.15, 0.7, kn=0.55, kh=0.3, sh=0.4, hp=1.45)
    fkey(22, lerp_pose(P20, P, 0.55), y=0.46)
    fkey(24, P, y=0.55)
    # (A bounce as the legs come down.)
    fkey(26, prone(0.1, 0.75, kn=0.3, kh=0.2, sh=0.35), y=0.58)
    fkey(28, prone(0.12, 0.8, kn=0.22, kh=0.15, sh=0.32), y=0.6)

    def bump(t, a, b, r=0.5):
        return ease((t - a) / r) * (1 - ease((t - b) / r))
    for fr in range(31, LIVE_END + 1, 3):
        t = (fr - 28) / FPS
        br = 0.5 - 0.5 * math.cos(2 * math.pi * t / (0.7 + 0.35 * min(1.0, t / 5)))
        lift = bump(t, 2.2, 3.4, 0.55)  # the head up, a hand out from over it onto the stone, a push that fails
        stir = bump(t, 4.6, 5.8, 0.6)  # the knee drawn up a little and let go
        quiver = lift * math.sin(t * 10.0)
        la = dict(PRONE_COVER, shrug=0.32 - 0.08 * t / 8)
        if lift > 0.01:
            # The L hand comes off the head and out onto the stone by his face, the elbow under him.
            la = dict(fwd=lerp(2.3, 1.35, lift), elbow=lerp(2.2, 1.5, lift) + 0.12 * quiver, out=lerp(0.85, 0.6, lift),
                      twist=lerp(-0.45, 0.0, lift), wrist=-0.6 * lift, curl=lerp(0.9, 0.2, lift), shrug=0.3)
        P = prone(0.12 + 0.35 * lift + 0.04 * math.sin(t * 0.8), 0.8 - 0.5 * lift + 0.1 * math.sin(t * 0.6), br,
                  kn=0.22 + 0.5 * stir, kh=0.15 + 0.25 * stir, la=la, hp=1.55 - 0.07 * lift)
        fkey(fr, P, y=0.6)

    # ---------------------------------------------------------- win: run out of it, look back, catch breath, fist raised
    new_action("win")
    P0, x0 = loco(0.0, RUN)
    key(1, P0, z=gait_root(0.0, RUN), x=x0)
    P, x = loco(0.5, RUN, 0.75)
    key(7, P, z=gait_root(0.5, RUN, 0.75), x=x)
    P, x = loco(0.0, RUN, 0.45)
    key(13, P, z=gait_root(0.0, RUN, 0.45), x=x)
    P = {}
    torso(P, lean=0.08, look=0.05, hp=0.02)
    leg(P, "L", hip=0.3, knee=0.35, ankle=-0.1)
    leg(P, "R", hip=0.12, knee=0.55, ankle=0.1, out=0.08)
    arm(P, "L", fwd=0.35, elbow=0.9, curl=0.5)
    arm(P, "R", fwd=0.25, elbow=0.8, curl=0.5)
    key(19, P)
    for fr, br in ((26, 0.0), (34, 1.0), (40, 0.0)):
        P = {}
        torso(P, lean=-0.03, look=0.1, yaw=0.4, hyaw=0.12, head_yaw=1.05, breath=0.03 * br)
        standing(P, wide=0.08, bend=0.03)
        arm(P, "L", fwd=0.15, elbow=0.5, out=0.15, curl=0.5)
        arm(P, "R", fwd=-0.05, elbow=0.4, out=0.14, curl=0.5)
        key(fr, P)
    for fr, br in ((48, 0.0), (55, 1.0), (62, 0.0), (69, 1.0)):
        P = {}
        torso(P, lean=0.72 - 0.05 * br, look=0.55, hp=0.35, breath=0.04 * br)
        leg(P, "L", hip=0.45, knee=0.6, ankle=0.12, out=0.1)
        leg(P, "R", hip=0.4, knee=0.55, ankle=0.12, out=0.12)
        arm(P, "L", fwd=0.72, elbow=0.18, out=0.2, wrist=0.3, curl=0.35)
        arm(P, "R", fwd=0.7, elbow=0.2, out=0.2, wrist=0.3, curl=0.35)
        key(fr, P)
    P = {}
    torso(P, lean=0.02, look=0.05)
    standing(P, wide=0.09, bend=0.04)
    arm(P, "L", fwd=0.15, elbow=0.6, curl=0.8)
    arm(P, "R", fwd=0.5, elbow=1.4, curl=1.0)
    key(78, P)
    P = {}
    torso(P, lean=0.1, look=0.0, yaw=0.08)
    standing(P, wide=0.1, bend=0.1)
    arm(P, "L", fwd=0.2, elbow=0.9, out=0.2, curl=1.2)
    arm(P, "R", fwd=1.2, elbow=2.0, out=0.3, curl=1.35, twist=0.2)
    key(84, P)
    for fr, up in ((90, 1.0), (98, 0.94), (120, 0.97), (140, 0.95)):
        P = {}
        torso(P, lean=-0.12 * up, look=0.35 * up, yaw=-0.1, roll=-0.05, breath=0.03 * (fr % 20 == 0))
        standing(P, wide=0.1, bend=0.02)
        arm(P, "R", fwd=2.95 * up, elbow=0.3 + (1 - up) * 3, out=-0.25, curl=1.35, twist=0.3)
        arm(P, "L", fwd=0.12, elbow=0.95, out=0.22, curl=1.2)
        P["shoulder.R"] = (0.2, 0, -0.05)
        key(fr, P)

    extra_clips()

    for act in bpy.data.actions:
        gait = act.name in ("run", "sprint", "dash")
        for fc in act.fcurves:
            for kp in fc.keyframe_points:
                kp.interpolation = "LINEAR" if gait else "BEZIER"
    for act in bpy.data.actions:
        base = act.name.removesuffix("_sprint").removesuffix("_dash")
        # (The log jump, the leap and the vault are keyed every frame on smooth curves of their own.)
        if act.name.startswith("fall_"):
            # the crash keys' jolts (the falls key the body's path every 2-4 frames); the impacts that stop his
            # travel against something (under root motion the root carries it) a little wider still
            ease_hips(act, sigma=4.0 if act.name in ("fall_pillar", "fall_side_hit") else 1.5 if act.name == "fall_drop" else 3.0)
            # (the drop: not σ 4 through its impact, which slowed the fall before the stone into a soft landing)
        elif base == "slide":
            ease_hips(act, upto=SLIDE_LIE + 4)  # the drop only: the rise stays as keyed (head room under the bough)
        elif act.name == "win_slide":
            # The hop down onto the seat, the landing, the knee coming down and the drive up onto his feet
            # each turned the hips in a frame (11-12 cm/frame², the critic's 60x hips jump); not the stand
            # over the planted feet from 38 on.
            ease_hips(act, sigma=1.5, upto=38)
        if act.name == "fall_side_hit":
            smooth_world_travel(act, 0, 40, sigma=3.0)
    for act in bpy.data.actions:
        # (Not the vault: its support arm is baked to the stone.)
        if act.name == "start" or act.name.startswith(("fall_", "win", "jump_", "leap_", "slide", "turn_cut", "stumble_")):
            follow_through(act)
    # (Anim round 9) The falls that stay on the floor and the escapes: nothing through the stone between keys.
    for nm in ("fall_trip", "fall_rock", "fall_rock_b", "fall_gate", "fall_gate_b", "fall_pillar", "fall_pillar_b", "fall_start",
               "fall_side_hit", "win", "win_cheer", "win_pump", "win_cheer_big", "win_salute", "win_leap", "win_slide"):
        if nm in bpy.data.actions:
            if nm in HANDS:
                hands_up(bpy.data.actions[nm], *HANDS[nm])
            got = ground_guard(bpy.data.actions[nm], snap=SNAP.get(nm, ()))
            if got:
                print(f"  ground_guard {nm}: lifted up to {got * 100:.1f} cm", flush=True)
    rig.animation_data.action = bpy.data.actions["run"]


# Overlapping action for the one-shots: (driven bone, axis, driver bones, gain). The head and neck drag
# behind the trunk's pitch and roll and overshoot when it stops; the forearms and hands trail the swing of
# the upper arms. Each is a damped spring (~2.4 Hz, ζ 0.42) driven by the driver's angular acceleration.
FOLLOW = [("neck", 0, ("hips", "spine", "chest"), 0.22), ("head", 0, ("hips", "spine", "chest"), 0.32),
          ("head", 2, ("spine", "chest"), 0.25),
          ("forearm.L", 0, ("upper_arm.L",), 0.3), ("forearm.R", 0, ("upper_arm.R",), 0.3),
          ("hand.L", 0, ("upper_arm.L", "forearm.L"), 0.25), ("hand.R", 0, ("upper_arm.R", "forearm.R"), 0.25)]


def smooth_world_travel(act, f0, f1, sigma=3.0):
    """The hips' path over the floor smoothed in the world (Gaussian, σ in frames) between frames f0 and f1,
    the hips' location re-keyed to follow it. ease_hips smooths the location in the root bone's frame: under
    a spinning root (the side hit) the world path still lurched (the hips forward 9, 9, -10, -7, +5 cm a frame
    through the turn, a 12-19 cm/frame² jolt of the root under root motion)."""
    rig = RIG
    pb = rig.pose.bones["hips"]
    prev = rig.animation_data.action
    rig.animation_data.action = act
    fa, fb = (int(x) for x in act.frame_range)
    f0, f1 = max(f0, fa), min(f1, fb)
    frames = list(range(f0, f1 + 1))

    def world(t):
        bpy.context.scene.frame_set(t)
        w = rig.matrix_world @ pb.head
        return w.x, w.y
    W = [world(t) for t in frames]
    r = int(math.ceil(3 * sigma))
    wts = [math.exp(-0.5 * (d / sigma) ** 2) for d in range(-r, r + 1)]
    n = len(W)
    T = []
    for i in range(n):
        acc = [0.0, 0.0]
        sw = 0.0
        for j, w in zip(range(i - r, i + r + 1), wts):
            # odd reflection at the ends, so they stay where they were keyed
            if j < 0:
                p = tuple(2 * W[0][k] - W[-j][k] for k in range(2))
            elif j >= n:
                p = tuple(2 * W[-1][k] - W[2 * n - 2 - j][k] for k in range(2))
            else:
                p = W[j]
            acc[0] += w * p[0]
            acc[1] += w * p[1]
            sw += w
        # blended back to the keyed path over the last σ frames before f1
        b = min(1.0, max(0.0, (f1 - frames[i]) / sigma))
        T.append((W[i][0] + (acc[0] / sw - W[i][0]) * b, W[i][1] + (acc[1] / sw - W[i][1]) * b))
    fcs = {fc.array_index: fc for fc in act.fcurves if fc.data_path == 'pose.bones["hips"].location'}
    for t, (tx, ty) in zip(frames, T):
        for _ in range(2):
            bpy.context.scene.frame_set(t)
            base = [fcs[k].evaluate(t) for k in range(3)]
            wx, wy = world(t)
            # the world's response to the location's two horizontal channels (x and z), by finite difference
            J = []
            # (Each key looked up afresh after the scene is evaluated: a key held across frame_set crashed
            # Blender now and then.)
            def at_t(k):
                return next(p for p in fcs[k].keyframe_points if abs(p.co[0] - t) < 0.01)
            for k in (0, 2):
                at_t(k).co[1] = base[k] + 0.01
                fcs[k].update()
                ex, ey = world(t)
                J.append(((ex - wx) / 0.01, (ey - wy) / 0.01))
                at_t(k).co[1] = base[k]
                fcs[k].update()
            (a, c), (b_, d) = J
            det = a * d - b_ * c
            if abs(det) < 1e-6:
                break
            dx, dy = tx - wx, ty - wy
            u = (d * dx - b_ * dy) / det
            v = (-c * dx + a * dy) / det
            for k, dv in ((0, u), (2, v)):
                kp = next(p for p in fcs[k].keyframe_points if abs(p.co[0] - t) < 0.01)
                kp.co[1] = base[k] + dv
                fcs[k].update()
    for fc in fcs.values():
        for kp in fc.keyframe_points:
            kp.handle_left_type = kp.handle_right_type = "AUTO_CLAMPED"
        fc.update()
    rig.animation_data.action = prev


def ease_hips(act, sigma=1.25, upto=None):
    """Take-offs and landings with a body behind them: the hips' path is smoothed (Gaussian, σ in frames),
    so the change from the stride's rise and fall into the flight arc, and out of it onto the landing leg,
    builds over 2–3 frames instead of in one (a one-frame kink is a 11–16 cm/frame² jolt). The arc itself
    barely changes (a parabola sinks by its curvature × σ²/2: under a centimetre). The ends are padded by
    odd reflection, so the clip still starts and ends on the gait it joins."""
    f0, f1 = (int(x) for x in act.frame_range)
    frames = list(range(f0, f1 + 1))
    r = int(math.ceil(3 * sigma))
    wts = [math.exp(-0.5 * (d / sigma) ** 2) for d in range(-r, r + 1)]
    sw = sum(wts)
    for fc in act.fcurves:
        if fc.data_path != 'pose.bones["hips"].location':
            continue
        v = [fc.evaluate(t) for t in frames]
        n = len(v)
        pad = [2 * v[0] - v[min(n - 1, r - i)] for i in range(r)] + v + [2 * v[-1] - v[max(0, n - 2 - i)] for i in range(r)]
        out = [sum(w * pad[i + j] for j, w in enumerate(wts)) / sw for i in range(n)]
        if upto is not None:
            # Smoothed up to frame `upto`, blended back to the keyed curve over the next 3 frames.
            out = [o + (x - o) * ease((t - upto) / 3.0) for t, o, x in zip(frames, out, v)]
        fc.keyframe_points.clear()
        for t, x in zip(frames, out):
            kp = fc.keyframe_points.insert(t, x, options={"FAST"})
            kp.interpolation = "LINEAR"
        fc.update()


def follow_through(act, hz=2.4, zeta=0.42, lim=0.3):
    fc = {(f.data_path, f.array_index): f for f in act.fcurves}

    def curve(b, i):
        return fc.get((f'pose.bones["{b}"].rotation_euler', i))
    f0, f1 = (int(x) for x in act.frame_range)
    frames = list(range(f0, f1 + 1))
    dt = 1.0 / FPS
    w0 = 2 * math.pi * hz
    base = {}
    for b, i, drv, g in FOLLOW:
        c = curve(b, i)
        if c is None:
            continue
        if (b, i) not in base:
            base[(b, i)] = [c.evaluate(t) for t in frames]
        a = [sum(curve(d, i).evaluate(t) for d in drv if curve(d, i)) for t in frames]
        o = v = 0.0
        out = []
        for k in range(len(frames)):
            acc = (a[min(k + 1, len(a) - 1)] - 2 * a[k] + a[max(k - 1, 0)]) / (dt * dt)
            for _ in range(4):
                h = dt / 4
                v += (-w0 * w0 * o - 2 * zeta * w0 * v - g * acc) * h
                o += v * h
            o = max(-lim, min(lim, o))
            out.append(o)
        base[(b, i)] = [x + y for x, y in zip(base[(b, i)], out)]
    for (b, i), vals in base.items():
        c = curve(b, i)
        c.keyframe_points.clear()
        for t, x in zip(frames, vals):
            kp = c.keyframe_points.insert(t, x, options={"FAST"})
            kp.interpolation = "LINEAR"
        c.update()


def _skin():
    """The body mesh the rig deforms (None for a rig without one)."""
    for o in bpy.data.objects:
        if o.type == "MESH" and any(m.type == "ARMATURE" and m.object == RIG for m in o.modifiers):
            return o
    return None


def _mesh_low(mesh, mask):
    """The lowest point (z) of the deformed body mesh at the current frame."""
    dg = bpy.context.evaluated_depsgraph_get()
    ev = mesh.evaluated_get(dg)
    m = ev.to_mesh()
    co = np.empty(len(m.vertices) * 3)
    m.vertices.foreach_get("co", co)
    ev.to_mesh_clear()
    z = co.reshape(-1, 3) @ np.array(mesh.matrix_world)[2, :3] + mesh.matrix_world[2][3]
    return float(z[mask].min())


# Clips where something is on the floor on every frame of these spans (ground_guard's snap), and where he lies or
# sits and an arm that goes through the stone is itself lifted out of it (hands_up).
SNAP = {"fall_trip": ((28, 240),), "fall_rock": ((5, 19),), "fall_rock_b": ((17, 40),), "fall_gate": ((42, 66),), "fall_gate_b": ((30, 58),), "fall_pillar_b": ((22, 38),), "fall_start": ((12, 40),)}
HANDS = {"fall_trip": (17, 240), "fall_rock": (22, 238), "fall_rock_b": (22, 240), "fall_pillar": (28, 240), "fall_start": (26, 238)}


def hands_up(act, f0, f1, tol=0.004):
    """An arm of a man lying down never goes through the stone: on each frame the upper arm turns the least that
    brings the lowest of its forearm, hand and fingers back onto it (three Newton steps on the deformed mesh),
    the turn eased over the frames round it. (The clips lay him by the legs and the trunk and move the arms
    freely; the trip's palms went 8-13 cm down, and lifting the body off the floor for them bobbed it.)"""
    rig, sc, mesh = RIG, bpy.context.scene, _skin()
    if mesh is None:
        return
    rig.animation_data.action = act
    f1 = min(f1, int(round(act.frame_range[1])))
    nm = {g.index: g.name for g in mesh.vertex_groups}
    dom = [nm[max(v.groups, key=lambda g: g.weight).group] if v.groups else "" for v in mesh.data.vertices]
    for s in "LR":
        mask = np.array([d in (f"forearm.{s}", f"hand.{s}", f"fingers.{s}") for d in dom])
        pb = rig.pose.bones[f"upper_arm.{s}"]
        fix = {}
        for f in range(f0, f1 + 1):
            sc.frame_set(f)
            e0 = Vector(pb.rotation_euler)
            e = e0.copy()
            z = _mesh_low(mesh, mask)
            if z >= -tol:
                continue
            for _ in range(3):
                g = Vector((0.0, 0.0, 0.0))
                for k in range(3):
                    q = e.copy()
                    q[k] += 0.05
                    pb.rotation_euler = Euler(q)
                    bpy.context.view_layer.update()
                    g[k] = (_mesh_low(mesh, mask) - z) / 0.05
                if g.length < 0.05:
                    break
                step = g * ((0.002 - z) / g.length_squared)
                e += step * min(1.0, 0.5 / max(1e-6, step.length))
                pb.rotation_euler = Euler(e)
                bpy.context.view_layer.update()
                z = _mesh_low(mesh, mask)
                if z > -tol:
                    break
            fix[f] = e - e0
        if not fix:
            continue
        frames = list(range(int(round(act.frame_range[0])), int(round(act.frame_range[1])) + 1))
        env = {}
        for f in frames:
            v, wt = Vector((0.0, 0.0, 0.0)), 0.0
            for d in range(-5, 6):
                u = 0.5 * (1.0 + math.cos(math.pi * d / 6.0))
                if f + d in fix and u * fix[f + d].length > wt:
                    v, wt = fix[f + d] * u, u * fix[f + d].length
            env[f] = v
        for fc in act.fcurves:
            if fc.data_path != f'pose.bones["upper_arm.{s}"].rotation_euler':
                continue
            vals = [fc.evaluate(f) + env[f][fc.array_index] for f in frames]
            fc.keyframe_points.clear()
            for t, x in zip(frames, vals):
                kp = fc.keyframe_points.insert(t, x, options={"FAST"})
                kp.interpolation = "LINEAR"
            fc.update()


def ground_guard(act, upto=None, tol=0.01, snap=()):
    """(Anim round 9) Nothing through the floor between the keys. The one-shots key the body on the floor
    (floor_z, bone radii) every 2-4 frames, and the in-betweens, then the hips' smoothing (ease_hips) and the
    overlap on the arms (follow_through), took a hand or a foot through the stone: the trip's palms 16-19 cm
    into it as the elbows gave, a pushing toe 10-14 cm (fall_start, fall_rock, fall_pillar, fall_gate_b), the
    slowing steps of the escapes 2-3 cm. Per frame, the lowest point of the deformed body mesh is held at most
    `tol` under the floor (a boot sole's give) by lifting the hips by what it lacks; the lift is a smooth
    envelope (each frame at least what it needs, eased over the frames round it), so it builds and lets go
    without a jolt, and a body that only touches the floor is not lifted at all."""
    rig = RIG
    sc = bpy.context.scene
    mesh = _skin()
    if mesh is None:
        return 0.0
    mask = np.array([len(v.groups) > 0 for v in mesh.data.vertices])
    rig.animation_data.action = act
    f0, f1 = (int(round(x)) for x in act.frame_range)
    f1 = f1 if upto is None else min(f1, upto)
    frames = list(range(f0, f1 + 1))
    low = []
    for f in frames:
        sc.frame_set(f)
        low.append(_mesh_low(mesh, mask))
    need = [max(0.0, -z - tol) for z in low]
    if max(need) < 0.002 and not snap:
        return 0.0
    # The lift: under each frame's need a raised-cosine bump, wider for a deeper one (3 to 7 frames each side:
    # about 5 cm/frame² at the worst), and the highest of them on every frame. (Blurred over and over until it
    # covered the need, it stayed up a dozen frames either side, and floated the body it was there to lay down.)
    lift = [0.0] * len(need)
    for i, n in enumerate(need):
        if n <= 0.0:
            continue
        r = min(7.0, 3.0 + n / 0.03)
        for k in range(max(0, i - 7), min(len(need), i + 8)):
            u = abs(k - i) / (r + 1.0)
            if u < 1.0:
                lift[k] = max(lift[k], n * 0.5 * (1.0 + math.cos(math.pi * u)))
    # snap ((a, b), …): from a to b he has something on the floor on every frame (going down onto the knees or
    # the seat): lowered as well as lifted to it, eased in over 4 frames each side. (Smoothed between the keys
    # the knees went down through 8-12 cm of air, both feet off the stone.)
    for a, b in snap:
        for i, f in enumerate(frames):
            w = ease(1.0 - max(0, a - f, f - b) / 4.0)
            if w > 0.0:
                lift[i] = lift[i] * (1.0 - w) + (-low[i] - 0.3 * tol) * w
    fcs = {fc.array_index: fc for fc in act.fcurves if fc.data_path == 'pose.bones["hips"].location'}
    d = [hips_loc(0.0, 0.0, 1.0)[k] for k in range(3)]
    full = list(range(f0, int(round(act.frame_range[1])) + 1))
    for k, fc in fcs.items():
        vals = [fc.evaluate(t) + (lift[t - f0] * d[k] if t - f0 < len(lift) else 0.0) for t in full]
        fc.keyframe_points.clear()
        for t, x in zip(full, vals):
            kp = fc.keyframe_points.insert(t, x, options={"FAST"})
            kp.interpolation = "LINEAR"
        fc.update()
    return max(need)


def run_in(fr=1):
    P0, x0 = loco(0.0, RUN)
    key(fr, P0, z=gait_root(0.0, RUN), x=x0)


def sit_look_up(P, look, br):
    torso(P, lean=0.23, look=look, hp=-0.2, breath=0.02 * br, head_yaw=0.05)
    leg(P, "L", hip=1.5, knee=1.65, ankle=-0.2, out=0.1)
    leg(P, "R", hip=1.6, knee=1.0, ankle=0.0, out=0.14)
    arm(P, "L", fwd=0.9, elbow=1.3, out=0.2, curl=0.4)
    arm(P, "R", fwd=-0.4, elbow=0.3, out=0.25, wrist=-0.7, curl=0.2, shrug=-0.3)  # palm down on the stone beside him


def kneel_one(P, lean=0.4, look=0.0, head_yaw=0.0):
    torso(P, lean=lean, look=look, hp=0.2, head_yaw=head_yaw)
    leg(P, "L", hip=0.25, knee=1.8, ankle=0.3, toe=0.6)
    leg(P, "R", hip=1.95, knee=1.7, ankle=0.0, out=0.14)


def standing_turned(P, yaw):
    # The root bone's local Z is world up: rotation about it turns the whole body.
    P["root"] = (0, 0, yaw)

AKIMBO = dict(fwd=-0.1, elbow=1.8, out=0.5, twist=-1.1, wrist=0.3, curl=0.5)  # hand on the hip, knuckles in
FISTS = dict(fwd=0.1, elbow=0.75, out=0.2, curl=0.95)  # loose fists by the hips (they swing with the turn's steps)


DECEL = 30  # frames from the run to the braking root's stop (decel())
SETTLE = 11  # frames from the braking plant to the stand over it


def _stance_back(P0, P1):
    """How far the lower (planted) foot sweeps back under the hips from pose P0 to P1 (m, sagittal FK)."""
    def fk(P, s):
        hp = -P.get("hips", (0, 0, 0))[0]
        at = THIGH0 - P.get(f"thigh.{s}", (0, 0, 0))[0] - hp
        as_ = at - P.get(f"shin.{s}", (0, 0, 0))[0] - K0
        return LT * math.sin(at) + LS * math.sin(as_), -LT * math.cos(at) - LS * math.cos(as_)
    s = min("LR", key=lambda s: fk(P0, s)[1] + fk(P1, s)[1])
    return fk(P0, s)[0] - fk(P1, s)[0]


def decel(f0=1):
    """Run → stop over ~1 s: four slowing steps, each a little longer, the stride shortening, the arm
    swing dying away and the trunk coming up and back to brake; a last braking plant, a glance back over
    the shoulder at what he got away from, and the arms swinging on through it."""
    # Keyed every frame on the ground-speed curve the game brakes the root on (game.ts BRAKE_KEYS:
    # 5.6 m/s × brake(t), t in s): the stride shortens (amplitude k = brake^1.5) and the turnover is set
    # so the stance foot slides back at exactly that speed (cadence × contact length / stance share), so
    # a planted foot stays planted under the braking root frame by frame. The last strike (the right
    # foot, ~frame 28) is the braking plant: the settle over it is below.
    S = RUN["D"] / RUN["ts"]
    ph = 0.0
    f_plant = None
    for i in range(DECEL):
        t = i / FPS
        b = brake(t)
        k = max(0.05, b ** 1.5)
        back = 0.08 * min(1.0, max(0.0, (t - 0.17) / 0.5)) ** 0.8
        P, x = loco(ph % 1.0, RUN, k)
        z = gait_root(ph % 1.0, RUN, k)
        nudge(P, "spine", dx=0.55 * back)
        nudge(P, "chest", dx=0.45 * back)
        nudge(P, "neck", dx=-0.3 * back)
        if f_plant is not None:
            break
        key(f0 + i, P, z=z, x=x)
        bm = brake((i + 0.5) / FPS)
        dph = CLIP_PACE * bm / (S * (0.35 + 0.65 * max(0.05, bm ** 1.5))) / FPS
        # (Then trued on the legs themselves: the planted foot is to sweep back under the hips at the
        # braking speed. On the turnover formula alone the slowing stance swept back at ~2 m/s where the
        # root brakes at 4-5: the foot skated 10-12 cm a frame through the first steps of every escape.)
        k1 = max(0.05, brake((i + 1) / FPS) ** 1.5)
        for _ in range(3 if f_plant is None else 0):
            P1, x1 = loco((ph + dph) % 1.0, RUN, k1)
            sweep = _stance_back(P, P1) - (x1 - x)  # (the hips' own sway in the cycle carries the foot too)
            if sweep > 0.004:
                dph *= min(1.6, max(0.6, CLIP_PACE * bm / FPS / sweep))
        ph += dph
        if f_plant is None and ph >= 1.5:
            f_plant = i + 1
    # (Anim round 9) The braking plant and the settle. The right foot strikes and stays where it struck; the
    # body, still carried by the braking root, goes on over it on the clip's own travel and comes to rest
    # there, the knee giving, the chest nodding on forward and coming back; the left foot is lifted and set
    # down beside. The stand he ends in is over that right foot, SETTLE frames later (STAGE carries the
    # rest of the clip there). (Eased onto a stand as poses, the body popped up 10 cm off both feet as he
    # stopped and the feet slid 6-12 cm a frame into it.)
    def bdisp(fr):
        t1 = (fr - 1) / FPS
        return sum(CLIP_PACE * brake((n + 0.5) * t1 / 300) for n in range(300)) * t1 / 300
    fp = f_plant
    P0, x0 = loco(ph % 1.0, RUN, max(0.05, brake(fp / FPS) ** 1.5))
    z0 = gait_root(ph % 1.0, RUN, max(0.05, brake(fp / FPS) ** 1.5))
    E = {}
    torso(E, lean=0.05, look=0.16, hp=0.02)
    standing(E, wide=0.1, bend=0.07)
    arm(E, "R", fwd=0.12, elbow=0.5, out=0.18, curl=0.6)
    arm(E, "L", fwd=0.1, elbow=0.5, out=0.18, curl=0.6)
    ze = solve_root(E)
    rb, lb = ball_of(P0, "R", z0), ball_of(P0, "L", z0)
    re_, le = ball_of(E, "R", ze), ball_of(E, "L", ze)
    v0 = CLIP_PACE * brake(fp / FPS) / FPS  # (m a frame, as the foot strikes)
    X = max(rb[0] - re_[0], v0 * SETTLE / 3.0)  # the hips' way from the strike to the stand over the foot
    rx = rb[0]  # the right ball, ahead of where the hips are at the strike
    lx = X + le[0]
    side = x = 0.0
    for n in range(SETTLE + 1):
        u = n / float(SETTLE)
        h = (u - 2 * u * u + u ** 3) * SETTLE * v0 + (3 * u * u - 2 * u ** 3) * X  # out at the brake's speed, to rest
        w = ease(u)
        P = lerp_pose(P0, E, w)
        nod = math.sin(math.pi * min(1.0, u / 0.85)) ** 2
        nudge(P, "spine", dx=-0.09 * nod)
        nudge(P, "chest", dx=-0.08 * nod)
        nudge(P, "neck", dx=0.1 * nod)
        nudge(P, "head", dy=0.2 * nod)
        z = z0 + (ze - z0) * w - 0.05 * math.sin(math.pi * min(1.0, u / 0.8)) ** 2
        put_ball(P, "R", z, rx - h, BALL_JH, min(0.0, rb[2]) * (1 - ease(u / 0.3)))
        lw = ease(n / (0.7 * SETTLE))
        put_ball(P, "L", z, lb[0] + (lx - lb[0]) * lw - h,
                 BALL_JH + (lb[1] - BALL_JH) * (1 - lw) + 0.05 * math.sin(math.pi * min(1.0, n / (0.7 * SETTLE))), lb[2] * (1 - lw))
        fr = fp + 1 + n
        # (The hips move over the planted foot sideways too: as the feet part into the stand it crept 8 cm out.)
        bx = balls(P)["R"].x
        side = x0 + bx if n == 0 else side
        x = side - bx
        key(f0 - 1 + fr, P, z=z, x=x, y=h - (bdisp(fr) - bdisp(fp + 1)))
    STAGE["x"] = x
    STAGE["y"] = X - (bdisp(DECEL + 40) - bdisp(fp + 1))
    return f0 + fp + SETTLE


CLIP_PACE = 5.6  # m/s: the run pace the escapes' slowing steps start from (game.ts CLIP_PACE)
BRAKE_KEYS = ((0.0, 1.0), (0.17, 4.5 / 5.6), (0.37, 3.4 / 5.6), (0.6, 2.3 / 5.6), (0.87, 1.5 / 5.6), (1.0, 0.0))


def brake(t):
    """The braking speed curve (share of CLIP_PACE) at t s into the slowing steps: game.ts brakeCurve."""
    if t <= 0:
        return 1.0
    for (u0, v0), (u1, v1) in zip(BRAKE_KEYS, BRAKE_KEYS[1:]):
        if t <= u1:
            return v0 + (v1 - v0) * (t - u0) / (u1 - u0)
    return 0.0


def balls(P, x=0.0, y=0.0):
    """World (x, y) of each foot's ball (the toe joint) for pose P with the hips offset (x, y) in the root
    frame (forward kinematics on the rig, the root bone's turn included)."""
    act = RIG.animation_data.action
    RIG.animation_data.action = None
    pb = RIG.pose.bones
    for p in pb:
        p.rotation_euler = Euler((0, 0, 0))
        p.location = Vector((0, 0, 0))
    for name, rot in P.items():
        pb[name].rotation_euler = Euler(rot)
    pb["hips"].location = hips_loc(x, y, 0.0)
    bpy.context.view_layer.update()
    M = RIG.matrix_world
    out = {s: (M @ pb[f"toe.{s}"].head).to_2d() for s in "LR"}
    RIG.animation_data.action = act
    return out


def turn_to(f0, yaw, arms, y=0.0, yaw0=0.0):
    """Round to `yaw` in real steps: each one a pivot on the ball of the planted foot (it stays put while the
    heel swings round), then the other foot lifted, carried round and set down. The head leads and the
    trunk follows a little ahead of the hips (never wound up against them). Four steps for a half turn,
    6 frames each. The clip's later keys shift (time and place) to where the steps end (see STAGE)."""
    # (Anim round 10: keyed every frame. The body stands on the support foot alone: solved on the lowest point, the
    # lifted foot, its toes hanging, held him up 6 cm at every step and the foot under him slid. The ball he pivots on
    # is held on every frame, not only on the keys, and the turn goes mostly through the middle of a step, so that
    # neither foot is swept round while both are down.)
    n = max(2, int(math.ceil(abs(yaw - yaw0) / 0.8)))
    f0 += STAGE["dt"]
    was = dict(LAST)
    saved = dict(STAGE)
    y0 = y
    STAGE.update(dt=0, x=0.0, y=0.0)

    def pose(k, lift_leg, w):
        P = {}
        lead = 0.3 * (1.0 - k)
        torso(P, lean=0.05, look=0.3, yaw=0.5 * lead, head_yaw=lead + 0.1 * (1.0 - k), breath=0.03)
        standing(P, wide=0.11, bend=0.1)
        U = {}
        leg(U, lift_leg, hip=0.5, knee=0.95, ankle=-0.22, out=0.1)
        P.update(lerp_pose({b: P[b] for b in U}, U, w))
        for sd in "LR":
            a = dict(arms)
            if arms is not AKIMBO:
                # the arm opposite the lifted leg comes forward, as in a walk
                sw = (0.22 if sd != lift_leg else -0.16) * w
                a["fwd"] = a.get("fwd", 0.0) + sw
                a["elbow"] = a.get("elbow", 0.0) + 0.25 * max(0.0, sw)
            arm(P, sd, **a)
        return P
    first = "R" if yaw > yaw0 else "L"
    x_cur, y_cur = was["x"], was["y"]
    planted = balls(was["P"], x_cur, y_cur)
    for j in range(1, 6 * n + 1):
        i, r = divmod(j - 1, 6)
        frac = (r + 1) / 6.0
        swing = first if i % 2 == 0 else mirror(first)
        sup = mirror(swing)
        k = (i + 0.4 * frac + 0.6 * ease(frac)) / n
        P = pose(k, swing, math.sin(math.pi * frac) ** 2)
        G_ = pose(k, swing, 0.0)
        # (Out of the pose he was in, over the first step and the frames before it.)
        u = ease((f0 + j - was["frame"]) / float(max(1, f0 + 6 - was["frame"])))
        if u < 1.0:
            P0 = {b: v for b, v in was["P"].items() if b != "root"}
            P, G_ = (lerp_pose({b: P0.get(b, (0.0, 0.0, 0.0)) for b in Q}, Q, u) for Q in (P, G_))
        a = yaw0 + (yaw - yaw0) * k
        standing_turned(P, a)
        # The support foot's ball stays where it is: the hips offset (root frame) that puts it there.
        d = planted[sup] - balls(P, 0.0, 0.0)[sup]
        x_cur = d.x * math.cos(-a) - d.y * math.sin(-a)
        y_cur = d.x * math.sin(-a) + d.y * math.cos(-a)
        key(f0 + j, P, z=floor_z(G_), x=x_cur, y=y_cur)
        if r == 5:
            planted = balls(P, x_cur, y_cur)
    STAGE.update(dt=saved["dt"] + 6 * n - 14, x=x_cur, y=y_cur - y0)


def hold(f0, yaw, arms, n=8, step=14, y=0.0, wipe=True):
    """The held payoff, alive to the end (keyed every 3 frames; held on sparse alternating keys it froze
    into a statue for 1-2 s): the chest and shoulders heaving, slowing; the weight rocking from foot to
    foot; a second, smaller pump of the celebration; a glance back over the shoulder at the way he came;
    then the arms come down of their own accord, a hand wipes the brow, and he settles, still breathing."""
    span = (n - 1) * step
    rest = {}
    for sd in "LR":
        arm(rest, sd, fwd=0.12, elbow=0.4, out=0.14, curl=0.45)

    def arm_bones(P):
        return {k: v for k, v in P.items() if k.split(".")[0] in ("shoulder", "upper_arm", "forearm", "hand", "fingers")}
    for f in range(0, span + 1, 3):
        t = f / FPS
        i = min(n - 1, int(f / step))
        rock = math.sin(2 * math.pi * f / (2 * step))           # the weight from foot to foot
        br = 0.5 - 0.5 * math.cos(2 * math.pi * t / (1.1 + 0.5 * min(1.0, t / 3)))
        def bump(a, b, r=0.35):
            return ease((t - a) / r) * (1 - ease((t - b) / r))
        pump = bump(0.1, 0.2, 0.17) + 0.8 * bump(0.5, 0.62, 0.17)  # the second, smaller pumps
        glance = bump(1.6, 2.4, 0.35)                            # over the shoulder, at the way he came
        down = ease((t - 0.85) / 0.95)                           # the arms come down
        brow = bump(2.55, 3.05, 0.3) if wipe else 0.0            # the back of the wrist across the brow
        P = {}
        stretch = bump(0.3, 0.9, 0.3)                            # a big breath in, the chest lifting, back arching
        torso(P, lean=-0.05 - 0.14 * stretch + 0.04 * down + 0.03 * pump, look=0.3 + 0.2 * stretch - 0.06 * down + 0.06 * glance - 0.08 * brow,
              breath=0.06 * br + 0.06 * stretch, hroll=0.05 * rock, roll=-0.035 * rock, yaw=0.35 * glance,
              head_yaw=0.08 * rock + 1.1 * glance, head_roll=0.04 * rock)
        standing(P, wide=0.12, bend=0.04 + 0.04 * pump)
        # The unweighted leg relaxes: knee forward, heel light.
        side = "R" if rock > 0 else "L"
        leg(P, side, hip=0.03 + 0.07 * abs(rock), knee=0.1 + 0.14 * abs(rock), ankle=0.04 + 0.08 * abs(rock), out=0.1)
        A = {}
        arms(A, i)
        cel = arm_bones(A)
        if pump > 0:
            # the raised arms pulled down a little and thrown up again (the bent arms bend further)
            for sd in "LR":
                k = f"upper_arm.{sd}"
                if k in cel and cel[k][0] < -1.2:
                    ua, fa = cel[k], cel[f"forearm.{sd}"]
                    cel[k] = (ua[0] + 0.45 * pump, ua[1], ua[2])
                    cel[f"forearm.{sd}"] = (fa[0] - 0.9 * pump, fa[1], fa[2])
        # (Down through the fists at the shoulders, elbows bent: straight from the V to the sides an arm
        # swung through level, held out stiff for a beat.)
        mid = {}
        for sd in "LR":
            arm(mid, sd, fwd=1.2, elbow=1.9, out=0.3, curl=1.2)
        armsP = {}
        for sd in "LR":
            side_ = lambda D: {k: v for k, v in D.items() if k.endswith("." + sd)}
            c_, m_, r_ = side_(cel), side_(arm_bones(mid)), side_(arm_bones(rest))
            if c_.get(f"upper_arm.{sd}", (0.0,))[0] < -1.2:
                armsP.update(lerp_pose(c_, m_, ease(down / 0.5)) if down < 0.5 else lerp_pose(m_, r_, ease((down - 0.5) / 0.5)))
            else:
                armsP.update(lerp_pose(c_, r_, down))
        if brow > 0:
            W = {}
            arm(W, "R", fwd=1.95, elbow=2.2, out=0.4, wrist=-0.25, curl=0.6, twist=0.3)
            armsP.update(lerp_pose({k: v for k, v in armsP.items() if k.endswith(".R")}, arm_bones(W), brow))
        P.update(armsP)
        P["shoulder.L"] = tuple(a + b for a, b in zip(P.get("shoulder.L", (0, 0, 0)), (0.04 * br, 0, 0)))
        P["shoulder.R"] = tuple(a + b for a, b in zip(P.get("shoulder.R", (0, 0, 0)), (0.04 * br, 0, 0)))
        standing_turned(P, yaw)
        key(f0 + f, P, x=0.04 * rock, y=y)


def extra_clips():
    """Crash and escape variants, and the fall at the push-off."""
    # ---------------------------------------------------------- fall_start: the gate slams as they push off
    new_action("fall_start")
    key(1, ready_pose())
    P = {}
    torso(P, lean=0.2, look=0.4, hp=0.08)
    # (Anim round 9: checked in the crouch, thrown back on bent legs, the arms windmilling against each other,
    # and down: he straightened up to a post with both arms held out for 20 frames, then sat.)
    leg(P, "L", hip=0.95, knee=1.25, ankle=-0.25, out=0.1)
    leg(P, "R", hip=0.3, knee=1.25, ankle=0.25, toe=0.3, out=0.13)
    arm(P, "L", fwd=1.35, elbow=1.5, out=0.35, curl=0.3, shrug=0.2)
    arm(P, "R", fwd=1.3, elbow=1.55, out=0.35, curl=0.3, shrug=0.2)
    key(6, P, y=-0.05)
    P = {}
    torso(P, lean=-0.25, look=0.35, hp=-0.08, roll=0.08)
    leg(P, "L", hip=-0.3, knee=1.0, ankle=0.35, toe=0.2, out=0.13)
    leg(P, "R", hip=0.6, knee=0.95, ankle=-0.05, out=0.15)
    arm(P, "L", fwd=1.7, elbow=0.7, out=0.5, curl=0.2)
    arm(P, "R", fwd=0.35, elbow=0.6, out=0.75, curl=0.2)
    key(12, P, y=-0.3)
    P = {}
    torso(P, lean=-0.05, look=0.2, hp=-0.05, roll=-0.08)
    leg(P, "R", hip=-0.1, knee=1.45, ankle=0.35, toe=0.3, out=0.15)
    leg(P, "L", hip=0.95, knee=1.4, ankle=-0.1, out=0.13)
    arm(P, "L", fwd=0.4, elbow=0.6, out=0.7, curl=0.3)
    arm(P, "R", fwd=1.35, elbow=0.8, out=0.45, curl=0.3)
    key(18, P, y=-0.5)
    P = {}
    torso(P, lean=-0.1, look=0.15, hp=-0.15)
    leg(P, "L", hip=1.25, knee=1.45, ankle=-0.15, out=0.12)
    leg(P, "R", hip=1.0, knee=1.75, ankle=0.15, toe=0.2, out=0.14)
    arm(P, "L", fwd=-0.1, elbow=0.4, out=0.5, curl=0.2)
    arm(P, "R", fwd=-0.15, elbow=0.35, out=0.55, curl=0.2)
    key(23, P, z=solve_root(P), y=-0.56)  # legs going out from under him, the feet still over the stone
    P = {}
    torso(P, lean=0.1, look=0.05, hp=-0.25)
    leg(P, "L", hip=1.4, knee=1.2, ankle=-0.1)
    leg(P, "R", hip=1.55, knee=1.6, ankle=0.1)
    arm(P, "L", fwd=-0.6, elbow=0.2, out=0.4, wrist=-0.5, curl=0.1)
    arm(P, "R", fwd=-0.55, elbow=0.25, out=0.4, wrist=-0.5, curl=0.1)
    key(29, P, z=sit_ground(P), y=-0.6)  # lands on the seat
    for fr, look, br in ((34, -0.3, 0.0), (46, -0.25, 1.0), (58, -0.1, 0.0)):
        P = {}
        sit_look_up(P, look, br)
        key(fr, P, z=sit_ground(P), y=-0.62)  # on the seat on the floor, legs out (not on an invisible chair)
    # Crash round 6: the way gone before he took a step (or the door down in his face), the fight goes
    # out of him where he sits: the knees come up, the elbows go onto them and the head drops into his
    # hands (from ~2.3 s), rocking a little with the breath, to the end of the shot.
    def despair(P, d, br, rock=0.0):
        sit_look_up(P, -0.1 - 0.45 * d, br)
        torso(P, lean=0.23 + 0.5 * d + 0.03 * rock, look=-0.1 - 0.5 * d, hp=-0.2 + 0.08 * d, breath=0.04 * br, head_yaw=0.05 * (1 - d))
        leg(P, "L", hip=1.5 + 0.35 * d, knee=1.65, ankle=-0.2, out=0.1 + 0.04 * d)
        leg(P, "R", hip=1.6 + 0.3 * d, knee=1.0, ankle=0.0, out=0.14)
        # The hands up to the face (elbows on the knees): the R comes up off the stone, the L off the knee.
        arm(P, "L", fwd=0.9 + 0.45 * d, elbow=1.3 + 0.9 * d, out=0.2 - 0.05 * d, twist=-0.3 * d, curl=0.4 + 0.2 * d)
        arm(P, "R", fwd=-0.4 + 1.75 * d, elbow=0.3 + 1.9 * d, out=0.25 - 0.08 * d, wrist=-0.7 * (1 - d), twist=-0.3 * d, curl=0.2 + 0.4 * d,
            shrug=-0.3 * (1 - d))
    for fr in range(64, LIVE_END + 1, 3):
        t = (fr - 58) / FPS
        br = 0.5 - 0.5 * math.cos(2 * math.pi * t / (0.9 + 0.3 * min(1.0, t / 5)))
        d = ease((t - 1.3) / 1.0)
        P = {}
        despair(P, d, br, rock=math.sin(t * 1.4) * d)
        key(fr, P, z=sit_ground(P), y=-0.62)

    # ---------------------------------------------------------- fall_gate_b: turn away from the slam, drop to a knee
    new_action("fall_gate_b")
    run_in()
    P = {}
    torso(P, lean=-0.1, look=0.25, hp=-0.02)
    leg(P, "L", hip=0.7, knee=0.3, ankle=-0.3)
    leg(P, "R", hip=0.0, knee=1.0, ankle=0.3)
    arm(P, "L", fwd=1.2, elbow=0.6, out=0.3, curl=0.1)
    arm(P, "R", fwd=1.1, elbow=0.6, out=0.3, curl=0.1)
    key(5, P)
    P = {}
    torso(P, lean=0.15, look=-0.1, yaw=-0.45, hyaw=-0.2, head_yaw=-1.0, head_roll=0.15)
    leg(P, "L", hip=0.35, knee=0.7, ankle=0.0)
    leg(P, "R", hip=-0.2, knee=0.8, ankle=0.4)
    arm(P, "R", fwd=2.1, elbow=1.75, out=0.68, twist=-0.3, curl=0.9, shrug=0.25)
    arm(P, "L", fwd=-0.3, elbow=0.9, out=0.45, curl=0.6)
    key(10, P, y=-0.08)
    P = {}
    torso(P, lean=0.35, look=-0.2, yaw=-0.35, hyaw=-0.15, head_yaw=-0.8)
    leg(P, "L", hip=0.6, knee=1.3, ankle=0.1)
    leg(P, "R", hip=0.1, knee=1.3, ankle=0.4)
    arm(P, "R", fwd=2.2, elbow=1.85, out=0.62, twist=-0.3, curl=0.9, shrug=0.25)
    arm(P, "L", fwd=0.2, elbow=0.8, out=0.4, curl=0.6)
    key(16, P, y=-0.25)
    P = {}
    kneel_one(P, lean=0.5, look=-0.3, head_yaw=-0.4)
    arm(P, "R", fwd=2.0, elbow=1.9, out=0.5, twist=-0.3, curl=0.9)
    arm(P, "L", fwd=0.9, elbow=0.1, out=0.25, wrist=-0.8, curl=0.1)
    key(24, P, y=-0.35)
    P = {}
    kneel_one(P, lean=0.5, look=-0.3, head_yaw=-0.4)
    arm(P, "R", fwd=2.0, elbow=1.9, out=0.5, twist=-0.3, curl=0.9)
    arm(P, "L", fwd=0.9, elbow=0.1, out=0.25, wrist=-0.8, curl=0.1)
    key(34, P, y=-0.35)
    P34 = P
    # Crash round 6 (critic: "he stands in front of a closed door"): shut out, he goes down. The guard
    # comes down, the other knee goes to the stone (1.4 s) and he folds forward over his knees onto
    # both hands, the head hanging between his arms; a fist comes down on the stone, once, then the
    # forehead sinks toward it. Keyed on the floor (fkey).
    def fold(t, br=0.0, fist=0.0, low=0.0, hy=0.0):
        """On both knees folded forward over them (t: how far), hands on the stone before the knees."""
        P = {}
        torso(P, lean=0.55 + 0.4 * t + 0.15 * low - 0.04 * br, look=-0.45 - 0.25 * t - 0.15 * low, hp=0.15 + 0.25 * t,
              head_yaw=hy, breath=0.05 * br)
        # (The feet go down flat behind him on their tops as he folds: on tucked toes the ankles stood
        # 25 cm up and the audit read him as held in the air.)
        leg(P, "L", hip=0.15 + 0.5 * t, knee=1.75 + 0.1 * t, ankle=0.4 + 0.52 * t, toe=0.5 * (1 - t))
        leg(P, "R", hip=0.2 + 0.5 * t, knee=1.8 + 0.1 * t, ankle=0.4 + 0.52 * t, toe=0.5 * (1 - t), out=0.08)
        # The hands down on the stone in front of the knees, the elbows giving as he sinks; the R fist
        # lifts and comes down.
        arm(P, "L", fwd=0.75 + 0.15 * t, elbow=0.25 + 0.25 * low, out=0.22, wrist=-0.8, curl=0.15)
        arm(P, "R", fwd=0.72 + 0.15 * t + 0.55 * fist, elbow=0.27 + 0.25 * low + 0.9 * fist, out=0.24, wrist=-0.8 * (1 - fist),
            curl=0.15 + 0.95 * max(fist, low))
        return P
    for fr, t in ((40, 0.0), (44, 0.35), (48, 0.7), (52, 1.0)):
        P = fold(t)
        if fr == 40:
            P = lerp_pose(P34, P, 0.55)
        fkey(fr, P, y=-0.35)
    for fr in range(55, LIVE_END + 1, 3):
        tt = (fr - 52) / FPS
        br = 0.5 - 0.5 * math.cos(2 * math.pi * tt / (0.8 + 0.4 * min(1.0, tt / 5)))
        # The fist: up over 0.35 s, down hard in 0.12 s, resting there.
        up = ease((tt - 1.6) / 0.35) * (1 - ease((tt - 1.98) / 0.14))
        fkey(fr, fold(1.0, br, fist=up, low=ease((tt - 2.6) / 1.4), hy=0.15 * math.sin(tt * 0.7)), y=-0.35)
    # (The fist's fall keyed every frame: on 3-frame keys it floated down.)
    for fr in range(108, 119):
        tt = (fr - 52) / FPS
        up = ease((tt - 1.6) / 0.35) * (1 - ease((tt - 1.98) / 0.14))
        fkey(fr, fold(1.0, 0.5 - 0.5 * math.cos(2 * math.pi * tt / (0.8 + 0.4 * min(1.0, tt / 5))), fist=up,
                       low=ease((tt - 2.6) / 1.4), hy=0.15 * math.sin(tt * 0.7)), y=-0.35)

    # ---------------------------------------------------------- fall_rock_b: thrown back onto the seat, arm up against the dust
    new_action("fall_rock_b")
    run_in()
    P = {}
    torso(P, lean=0.05, look=0.3, hp=0.0)
    leg(P, "L", hip=0.7, knee=0.4, ankle=-0.3)
    leg(P, "R", hip=0.0, knee=0.9, ankle=0.3)
    arm(P, "L", fwd=1.4, elbow=1.1, out=0.5, curl=0.4, shrug=0.2)
    arm(P, "R", fwd=1.3, elbow=1.2, out=0.5, curl=0.4, shrug=0.2)
    key(4, P)
    P = {}
    torso(P, lean=-0.45, look=0.55, hp=-0.15)
    leg(P, "L", hip=0.9, knee=0.5, ankle=-0.2)
    leg(P, "R", hip=0.4, knee=1.2, ankle=0.1)
    arm(P, "L", fwd=2.0, elbow=1.2, out=0.6, curl=0.6)
    arm(P, "R", fwd=0.6, elbow=0.6, out=0.8, curl=0.3)
    key(9, P, y=-0.25)
    P = {}
    torso(P, lean=-0.35, look=0.4, hp=-0.3)
    leg(P, "L", hip=1.35, knee=0.5, ankle=-0.2)
    leg(P, "R", hip=1.1, knee=1.3, ankle=0.0, out=0.1)
    arm(P, "L", fwd=1.9, elbow=1.3, out=0.6, curl=0.6)
    arm(P, "R", fwd=-0.8, elbow=0.15, out=0.35, wrist=-0.7, curl=0.1)
    key(16, P, y=-0.55)
    P = {}
    torso(P, lean=-0.25, look=0.3, hp=-0.28)
    leg(P, "L", hip=1.45, knee=0.45, ankle=-0.2)
    leg(P, "R", hip=1.5, knee=1.1, ankle=0.0, out=0.1)
    arm(P, "L", fwd=1.9, elbow=1.3, out=0.6, curl=0.6)
    arm(P, "R", fwd=-0.8, elbow=0.15, out=0.4, wrist=-0.75, curl=0.1)
    key(18, P, z=solve_root(P) + 0.05, y=-0.57)  # the feet kick up as the seat comes down
    P = {}
    torso(P, lean=-0.1, look=0.15, hp=-0.26, head_roll=-0.08)
    leg(P, "L", hip=1.4, knee=0.55, ankle=-0.2)
    leg(P, "R", hip=1.55, knee=1.35, ankle=0.0, out=0.1)
    arm(P, "L", fwd=1.95, elbow=1.25, out=0.6, curl=0.6)
    arm(P, "R", fwd=-0.75, elbow=0.15, out=0.4, wrist=-0.75, curl=0.1, shrug=-0.3)
    # Down on the seat on the stone (legs out along it), the hand behind propping him up.
    key(22, P, z=sit_ground(P), y=-0.58)
    # Crash round 6 (critic: "he ends crouching beside it, unhurt"): a block comes down across his shins
    # as he sits there (ROCK_PIN_T, 0.9 s: the game drops it there, game.ts ROCK_PIN_*). The jolt throws
    # him back flat on the stone; he lifts his head to it, reaches for it, gets up on his elbows and
    # heaves at his legs; they do not come; he sinks back, the arm over his eyes. The legs lie still
    # and straight under it from the moment it lands.
    P = {}
    torso(P, lean=-0.18, look=0.3, hp=-0.28, head_yaw=0.1)
    leg(P, "L", hip=1.45, out=0.09)
    leg(P, "R", hip=1.6, out=0.12)
    arm(P, "L", fwd=1.9, elbow=1.25, out=0.55, curl=0.6)
    arm(P, "R", fwd=-0.75, elbow=0.12, out=0.38, wrist=-0.8, curl=0.1, shrug=-0.3)
    key(26, P, z=sit_ground(P), y=-0.6)

    def lie(hp, lean=0.0, look=0.0, la=(-0.12, 0.35, 0.75), ra=(-0.12, 0.4, 0.7), br=0.0, hy=0.0, jolt=0.0):
        """Thrown back on the stone, the legs straight out under the block (hips taking the pelvis's pitch)."""
        P = {}
        torso(P, lean=lean, look=look, hp=hp, head_yaw=hy, breath=0.08 * br)
        leg(P, "L", hip=math.pi / 2 + hp - 0.05 + 0.08 * jolt, knee=0.02 + 0.12 * jolt, ankle=0.15, out=0.09)
        leg(P, "R", hip=math.pi / 2 + hp - 0.05 + 0.1 * jolt, knee=0.02 + 0.15 * jolt, ankle=0.2, out=0.12)
        arm(P, "L", fwd=la[0], elbow=la[1], out=la[2], curl=0.5)
        arm(P, "R", fwd=ra[0], elbow=ra[1], out=ra[2], curl=0.5)
        return P
    # The block lands (frame 28): the knees jerk, the trunk thrown back, the arms flung up.
    fkey(28, lie(-0.6, lean=-0.2, look=0.45, la=(1.2, 0.9, 0.6), ra=(0.2, 0.6, 0.6), jolt=1.0), y=-0.6)
    fkey(30, lie(-1.05, lean=-0.1, look=0.5, la=(0.9, 0.7, 0.7), ra=(0.4, 0.6, 0.65), jolt=0.6), y=-0.6)
    fkey(33, lie(-1.45, look=0.3, la=(0.3, 0.5, 0.75), ra=(0.2, 0.5, 0.7), jolt=0.2), y=-0.6)
    fkey(36, lie(-1.5, look=0.15), y=-0.6)

    def bump(t, a, b, r=0.5):
        return ease((t - a) / r) * (1 - ease((t - b) / r))
    for fr in range(39, LIVE_END + 1, 3):
        t = (fr - 36) / FPS
        br = 0.5 - 0.5 * math.cos(2 * math.pi * t / (0.75 + 0.35 * min(1.0, t / 5)))
        look = bump(t, 0.3, 1.5, 0.45)  # the head up to look at his legs
        heave = bump(t, 1.9, 3.3, 0.55)  # up on the elbows, heaving
        cover = ease((t - 3.9) / 0.8)  # the R forearm over his eyes
        quiver = heave * math.sin(t * 10.0)
        P = lie(-1.5 + 0.35 * heave + 0.08 * look, lean=-0.4 * heave - 0.15 * look, look=0.15 + 0.55 * look + 0.35 * heave - 0.1 * cover, br=br,
                la=(-0.12 - 0.55 * heave, 0.35 + 1.3 * heave + 0.1 * quiver, 0.75 - 0.4 * heave),
                ra=(-0.12 - 0.55 * heave + 1.6 * cover, 0.4 + 1.3 * heave + 1.6 * cover, 0.7 - 0.4 * heave - 0.45 * cover),
                hy=0.12 * math.sin(t * 0.8) * (1 - look))
        fkey(fr, P, y=-0.6)

    # ---------------------------------------------------------- fall_chasm_b: skid down onto the knees at the lip
    new_action("fall_chasm_b")
    run_in()
    P = {}
    torso(P, lean=-0.15, look=0.25, hp=-0.05)
    leg(P, "L", hip=0.8, knee=0.3, ankle=-0.3)
    leg(P, "R", hip=0.05, knee=1.0, ankle=0.2)
    arm(P, "L", fwd=1.2, elbow=0.6, out=0.45, curl=0.1)
    arm(P, "R", fwd=1.0, elbow=0.7, out=0.5, curl=0.1)
    key(4, P)
    P = {}
    torso(P, lean=-0.3, look=0.2, hp=-0.1)
    leg(P, "L", hip=1.0, knee=0.6, ankle=-0.3)
    leg(P, "R", hip=0.1, knee=1.6, ankle=0.4, toe=0.4)
    arm(P, "L", fwd=1.5, elbow=0.4, out=0.7, curl=0.0)
    arm(P, "R", fwd=0.4, elbow=0.4, out=0.9, curl=0.0)
    key(10, P)
    P = {}
    torso(P, lean=0.45, look=-0.05, hp=0.15)
    leg(P, "L", hip=0.05, knee=1.75, ankle=0.4, toe=0.5)
    leg(P, "R", hip=0.1, knee=1.8, ankle=0.4, toe=0.5, out=0.08)
    arm(P, "L", fwd=1.0, elbow=0.25, out=0.3, wrist=-0.6, curl=0.1)
    arm(P, "R", fwd=0.95, elbow=0.25, out=0.3, wrist=-0.6, curl=0.1)
    key(16, P, y=-0.05)
    P = {}
    torso(P, lean=0.75, look=-0.1, hp=0.2)
    leg(P, "L", hip=0.1, knee=1.75, ankle=0.4, toe=0.5)
    leg(P, "R", hip=0.15, knee=1.8, ankle=0.4, toe=0.5, out=0.08)
    arm(P, "L", fwd=1.2, elbow=0.15, out=0.3, wrist=-0.8, curl=0.1)
    arm(P, "R", fwd=1.15, elbow=0.15, out=0.3, wrist=-0.8, curl=0.1)
    key(26, P, y=-0.05)
    # Settling back toward the heels: the knees stay on the stone (the pelvis lowers as the hips flex, the
    # shins fold a little further and the feet lie out flat behind), never a kneel hovering over the floor.
    def settle(fr, t, br, fix, unt=0.0):
        P = {}
        torso(P, lean=0.75 - 0.35 * t, look=-0.1 - 0.25 * t, hp=0.2 - 0.3 * t, head_yaw=0.25 * math.sin(fr * 0.3) * (1 - t), breath=0.03 * br)
        u = min(1.0, t / 0.6) * fix  # the feet lay out flat early in the settle, before the weight sinks back
        dk, da = (0.2 * t + unt) * fix, 1.2 * u  # unt: the shins fold up to lift the feet as the toes untuck
        leg(P, "L", hip=0.1 + 0.5 * t, knee=1.75 + 0.6 * t + dk, ankle=0.4 - 0.2 * t - da, toe=0.5 * (1 - u))
        leg(P, "R", hip=0.15 + 0.5 * t, knee=1.8 + 0.6 * t + dk, ankle=0.4 - 0.2 * t - da, toe=0.5 * (1 - u), out=0.08)
        arm(P, "L", fwd=1.2 - 0.9 * t, elbow=0.15 + 0.5 * t, out=0.3, wrist=-0.8 * (1 - t), curl=0.3)
        arm(P, "R", fwd=1.15 - 0.85 * t, elbow=0.15 + 0.5 * t, out=0.3, wrist=-0.8 * (1 - t), curl=0.3)
        return P

    for fr, t, br, unt in ((40, 0.0, 0.0, 0.0), (47, 0.3, 0.5, 0.45), (56, 0.6, 1.0, 0.0), (72, 1.0, 0.0, 0.0), (95, 1.0, 1.0, 0.0)) + tuple(
            (fr, 1.0, float(i % 2 == 0), 0.0) for i, fr in enumerate(range(112, LIVE_END + 1, 16))):
        key(fr, settle(fr, t, br, 1, unt), z=solve_root(settle(fr, t, br, 0)) - 0.16 * t, y=-0.08)

    # ---------------------------------------------------------- the escapes, scaled by the multiplier (runner.ts picks):
    # win_pump (low), win_cheer (mid), win_cheer_big (high). Each: 2–3 slowing steps, relief, a turn to the
    # lens, the celebration, then a living hold (breathing, weight shifts, a nod) under the result card.
    FACE = 2.9
    PUMP_YAW = -0.45  # the first pump's turn of the chest toward the camera behind him
    # The "yes!" fist (round 32): cocked up and out to the side, the elbow above the shoulder and bent ~75°,
    # the fist at the top of the head and ~50 cm out from it, held two frames, so the silhouette never crosses the head (a
    # fist cocked over and behind the head read as scratching it); then yanked down, the elbow driven
    # into the ribs and the fist ending at the belly.
    COCK = dict(fwd=0.1, out=1.6, elbow=1.05, twist=1.2, shrug=0.1, curl=1.35)
    YANK = dict(fwd=-0.25, out=0.08, elbow=1.25, twist=0.1, shrug=0.08, curl=1.35)
    for name in ("win_pump", "win_cheer", "win_cheer_big"):
        lvl = ("win_pump", "win_cheer", "win_cheer_big").index(name)
        new_action(name)
        decel(1)
        if lvl == 0:
            # "Yes!": the fist cocks as he stops, is yanked down with a dip of the knees and a hunch, rebounds;
            # then the breath out, the head dropping, the hands going to the hips. (Not a stare at the sky
            # with the arms hung: it read as a statue.)
            # (Anim round 11: five frames up into the cock, four down out of it: keyed a frame after the settle's last pose,
            # the arm went from his side to over his shoulder in one, 102°.)
            for fr, ph in ((DECEL + 17, 0), (DECEL + 19, 0), (DECEL + 23, 1), (DECEL + 27, 2), (DECEL + 33, 3)):
                P = {}
                if ph == 0:
                    # (the chest and head come round toward the lens behind him, so the pump reads)
                    torso(P, lean=-0.08, look=0.38, hp=0.0, yaw=PUMP_YAW, hyaw=0.35 * PUMP_YAW, head_yaw=1.3 * PUMP_YAW, breath=-0.04)
                    standing(P, wide=0.11, bend=0.1)
                    arm(P, "R", **COCK)
                    arm(P, "L", fwd=0.3, elbow=0.9, out=0.25, curl=0.9)
                elif ph == 1:
                    torso(P, lean=0.38, look=0.05, hp=0.1, yaw=0.8 * PUMP_YAW, hyaw=0.3 * PUMP_YAW, head_yaw=1.1 * PUMP_YAW, breath=0.05)
                    standing(P, wide=0.12, bend=0.34)
                    arm(P, "R", **YANK)
                    arm(P, "L", fwd=0.15, elbow=1.1, out=0.28, curl=1.0)
                elif ph == 2:
                    torso(P, lean=0.12, look=0.3, hp=0.03, yaw=0.6 * PUMP_YAW, hyaw=0.2 * PUMP_YAW, head_yaw=0.8 * PUMP_YAW)
                    standing(P, wide=0.11, bend=0.12)
                    arm(P, "R", fwd=0.25, elbow=1.8, out=0.22, curl=1.35, twist=0.1)
                    arm(P, "L", fwd=0.1, elbow=1.0, out=0.25, curl=0.9)
                else:
                    torso(P, lean=0.1, look=-0.05, hp=0.02, breath=0.07)
                    standing(P, wide=0.11, bend=0.07)
                    for sd in "LR":
                        arm(P, sd, **AKIMBO)
                key(fr, P)
            t = DECEL + 33
        else:
            # Hands on the knees, back heaving, eyes up the road.
            # (Down over a third of a second, one breath, and pushed back up as long: he folded from upright and
            # straightened again in 3 frames each, a puppet's hinge.)
            heave = ((22, 0.0), (28, 1.0), (33, 0.2))
            heave = tuple((DECEL + d, br) for d, br in heave)
            for fr, br in heave:
                P = {}
                # (the head never still: it shakes in disbelief and comes up with each breath)
                torso(P, lean=0.95 - 0.08 * br, look=0.72 + 0.2 * br, hp=0.35, breath=0.08 * br,
                      head_yaw=0.28 * math.sin(fr * 0.9), head_roll=0.06 * math.sin(fr * 0.9 + 1.0))
                standing(P, wide=0.13, bend=0.3)
                for sd in "LR":
                    arm(P, sd, fwd=1.0, elbow=0.25, out=0.22, wrist=-0.3, curl=0.35, shrug=0.06 * br)
                # (On the floor: the stand-up root solve left this deep a crouch ~10 cm in the air.)
                key(fr, P, z=floor_z(P, 0.0, 0.0))
            t = heave[-1][0]
            for d, lean, look, bend, k in ((5, 0.6, 0.55, 0.2, 0.55), (11, 0.02, 0.2, 0.07, 0.0)):
                P = {}
                torso(P, lean=lean, look=look, hp=0.02 + 0.33 * k, breath=0.05 * (1 - k))
                standing(P, wide=0.13, bend=bend)
                for sd in "LR":
                    arm(P, sd, fwd=0.15 + 0.6 * k, elbow=0.55 - 0.2 * k, out=0.2, curl=0.7)
                key(t + d, P)
            t += 11
        # Turn to the lens: three small steps, head leading.
        turn_to(t, FACE, arms=AKIMBO if lvl == 0 else FISTS)
        t += 14
        if lvl == 0:
            # A small fist pump: "yes!" — pulled down to the hip twice, a little dip into it.
            # (Big and snappy: cocked high over the head, yanked down to the hip in 3 frames with a deep dip
            # of the knees and a hunch, twice; from the camera behind a smaller one did not read.)
            for d, ph in ((4, 0), (6, 0), (10, 1), (14, 0), (16, 0), (20, 1), (26, 2)):
                P = {}
                torso(P, lean=0.35 if ph == 1 else -0.1, look=0.0 if ph == 1 else 0.48, yaw=0.25 if ph == 1 else -0.2)
                standing(P, wide=0.12, bend=0.36 if ph == 1 else 0.05)
                if ph == 0:
                    arm(P, "R", **COCK)
                elif ph == 1:
                    arm(P, "R", **YANK)
                else:
                    arm(P, "R", fwd=0.15, elbow=1.8, out=0.2, curl=1.35, twist=0.1)
                arm(P, "L", **AKIMBO)
                standing_turned(P, FACE)
                key(t + d, P)
            t += 30
            hold(t, FACE, lambda P, i: (arm(P, "R", **AKIMBO), arm(P, "L", **AKIMBO)))
            continue
        if lvl == 1:
            # Both fists up in a V, pumped twice (overhead, a negative "out" spreads the arms).
            P = {}
            torso(P, lean=0.22, look=0.2)
            standing(P, wide=0.13, bend=0.24)
            for sd in "LR":
                arm(P, sd, fwd=0.35, elbow=1.9, out=0.3, curl=1.35)
            standing_turned(P, FACE)
            key(t + 3, P)
            for d, up, bend in ((7, 1.0, 0.0), (11, 0.88, 0.16), (16, 1.0, 0.03), (22, 0.92, 0.12), (30, 1.0, 0.04)):
                P = {}
                torso(P, lean=-0.18 * up - (0.08 if d == 7 else 0.0), look=0.45 * up + (0.12 if d == 7 else 0.0))
                standing(P, wide=0.13, bend=bend)
                for sd in "LR":
                    arm(P, sd, fwd=2.85 * up, elbow=0.05 + (1 - up) * 1.6, out=-0.45 * up + 0.3 * (1 - up), curl=1.35)
                standing_turned(P, FACE)
                key(t + d, P)
            t += 30

            def arms1(P, i):
                arm(P, "R", fwd=2.75 - 0.05 * (i % 2), elbow=0.15, out=-0.4, curl=1.35)
                arm(P, "L", **AKIMBO)
            hold(t + 7, FACE, arms1)
            continue
        # High: the roar, arms flung wide; then two jumping cheers, fists up; then the V held.
        for d, sh in ((4, -1.0), (7, 1.0), (10, 0.4), (14, 1.0)):
            P = {}
            if sh < 0:
                # the wind-up: fists pulled in low, knees bent, chin down
                torso(P, lean=0.3, look=0.05, breath=0.02)
                standing(P, wide=0.17, bend=0.3)
                for sd in "LR":
                    arm(P, sd, fwd=0.2, elbow=2.0, out=0.35, curl=1.35, shrug=0.1)
            else:
                torso(P, lean=-0.3 + 0.04 * (1 - sh), look=0.6 - 0.08 * (1 - sh), roll=0.05 * (sh - 0.7), breath=0.06)
                standing(P, wide=0.18, bend=0.14 + 0.05 * (1 - sh))
                for sd in "LR":
                    arm(P, sd, fwd=0.35 + 0.15 * (1 - sh), elbow=1.55 + 0.25 * (1 - sh), out=1.05 - 0.1 * (1 - sh), twist=0.4, curl=1.35,
                        shrug=0.12 * sh)
            standing_turned(P, FACE)
            key(t + d, P)
        t += 14
        for j in range(2):
            # Crouch, spring, air (knees tucked, fists up), land soft.
            P = {}
            torso(P, lean=0.35, look=0.3)
            standing(P, wide=0.14, bend=0.42)
            for sd in "LR":
                arm(P, sd, fwd=1.0 if j else 0.4, elbow=1.7 if j else 2.0, out=0.3 if j else 0.85, curl=1.35)
            standing_turned(P, FACE)
            key(t + 5, P)
            zc = solve_root(P)
            U = {}
            torso(U, lean=-0.15, look=0.5)
            leg(U, "L", hip=0.7, knee=1.3, ankle=0.3, out=0.1)
            leg(U, "R", hip=0.6, knee=1.2, ankle=0.3, out=0.12)
            for sd in "LR":
                arm(U, sd, fwd=2.9, elbow=0.1, out=-0.45, curl=1.35)
            standing_turned(U, FACE)
            # The arms throw up through the front (a key on the way, so they don't flip over the top).
            M = dict(U)
            for sd in "LR":
                arm(M, sd, fwd=1.6, elbow=0.5, out=0.3, curl=1.35)
            key(t + 7, M, z=-0.02 + 0.08)
            # In the air it keeps moving: the knees tuck up and kick out again, the fists punch, the head
            # tips back with the shout (not one held pose).
            for d, h, k in ((9, 0.22, 0.0), (11, 0.3, 1.0), (13, 0.26, 0.5), (14, 0.18, -0.4)):
                A = dict(U)
                torso(A, lean=-0.15 - 0.1 * k, look=0.5 + 0.2 * k, roll=0.06 * k * (1 if j else -1))
                leg(A, "L", hip=0.7 + 0.35 * k, knee=1.3 + 0.4 * k, ankle=0.3, out=0.1)
                leg(A, "R", hip=0.6 + 0.25 * k, knee=1.2 + 0.5 * k, ankle=0.3, out=0.12)
                for sd in "LR":
                    arm(A, sd, fwd=2.9 - 0.25 * k * (1 if sd == "L" else -0.5), elbow=0.1 + 0.25 * max(0.0, k), out=-0.45, curl=1.35)
                standing_turned(A, FACE)
                key(t + d, A, z=-0.02 + h)
            L = {}
            torso(L, lean=0.25, look=0.4)
            standing(L, wide=0.14, bend=0.32)
            for sd in "LR":
                arm(L, sd, fwd=2.4, elbow=0.4, out=-0.35, curl=1.35)
            standing_turned(L, FACE)
            key(t + 17, L)
            t += 17

        def arms2(P, i):
            for sd in "LR":
                arm(P, sd, fwd=2.75 - 0.06 * ((i + (sd == "L")) % 2), elbow=0.15, out=-0.42, curl=1.35)
        hold(t + 8, FACE, arms2)

    # ---------------------------------------------------------- win_salute: ease down to a walk, turn back, salute
    new_action("win_salute")
    # The slowing steps on the game's braking curve (decel(): keyed every frame, so the planted feet stay
    # planted; two sparse keys let the left foot skate ~25 cm in a frame), then the rest 17 frames later.
    decel(1)
    STAGE["dt"] = 26
    # Plant, and a fist pump pulled down to the hip: "yes!" (the low-tier escape's payoff starts here).
    P = {}
    torso(P, lean=0.28, look=0.12, hp=0.08)
    standing(P, wide=0.1, bend=0.2)
    arm(P, "R", fwd=0.55, elbow=2.1, out=0.22, curl=1.35, twist=0.2)
    arm(P, "L", fwd=0.2, elbow=0.9, out=0.2, curl=0.9)
    key(18, P)
    # ... then punched at the sky, held a beat (the camera is behind him: it has to clear his head).
    for fr in (22, 27):
        P = {}
        torso(P, lean=-0.04, look=0.3, hp=0.0)
        standing(P, wide=0.1, bend=0.08)
        arm(P, "R", fwd=2.75, elbow=0.3, out=-0.25, curl=1.35, twist=0.2)
        arm(P, "L", fwd=0.15, elbow=1.0, out=0.25, curl=0.9)
        key(fr, P)
    # Turn back toward the ruins in real steps, each foot pivoting where it stands (turn_to; it swung round
    # 150° in half a second over feet that slid).
    akimbo = AKIMBO
    turn_to(32, 2.85, arms=FISTS)
    # Two fingers to the brow, then out: a salute to the ruins.
    for fr, ph in ((54, 1), (62, 1), (68, 2), (76, 3)):
        P = {}
        torso(P, lean=0.0, look=0.15, yaw=-0.08)
        standing(P, wide=0.09, bend=0.04)
        if ph == 1:
            arm(P, "R", fwd=1.2, elbow=2.35, out=0.75, twist=0.5, wrist=0.3, curl=0.9)
        elif ph == 2:
            arm(P, "R", fwd=1.6, elbow=0.9, out=0.95, twist=0.2, curl=0.9)
        else:
            arm(P, "R", fwd=0.5, elbow=1.9, out=0.2, curl=1.35, twist=0.2)
        arm(P, "L", **akimbo)
        standing_turned(P, 2.85)
        key(fr, P)
    # And it holds as a payoff: the fist raised above the head, a hand on the hip, chest out, chin up,
    # still catching his breath (the result card shows over this; the clip clamps on its last key).
    for fr, br in ((86, 0.0), (92, 0.6)):
        P = {}
        torso(P, lean=-0.06, look=0.28, yaw=-0.1, breath=0.04 * br)
        standing(P, wide=0.1, bend=0.05)
        # Raised wide of the head (out < 0 overhead), so the lens in front still sees his face.
        arm(P, "R", fwd=2.3 + 0.05 * br, elbow=0.8, out=-0.42, curl=1.35, twist=0.25)
        arm(P, "L", **akimbo)
        standing_turned(P, 2.85)
        key(fr, P)
    # (Then the living hold of the other escapes: the fist shaken, brought down, the weight shifting. It
    # was held up on five near-identical keys and froze on the last at 4.3 s, under the result card.)

    def arms_s(P, i):
        arm(P, "R", fwd=2.3, elbow=0.8, out=-0.42, curl=1.35, twist=0.25)
        arm(P, "L", **akimbo)
    hold(97, 2.85, arms_s)

    # ---------------------------------------------------------- win_leap: a bound and a leap, fist punched at the sky
    new_action("win_leap")
    # The run into the bound keyed every frame at the game's braking pace (two sparse gait keys a half
    # stride apart in 4 frames: the planted foot skated ~3 cm/frame), the L foot reaching for the plant.
    S = RUN["D"] / RUN["ts"]
    ph = 0.0
    for i in range(6):
        b = brake(i / FPS)
        k = 1.0 - 0.1 * i / 5
        P, x = loco(ph % 1.0, RUN, k)
        key(1 + i, P, z=gait_root(ph % 1.0, RUN, k), x=x)
        ph += CLIP_PACE * b / (S * (0.35 + 0.65 * k)) / FPS
    P = {}
    torso(P, lean=0.5, look=0.45, hp=0.2)
    leg(P, "L", hip=0.7, knee=1.2, ankle=-0.1)
    leg(P, "R", hip=0.0, knee=0.9, ankle=0.4)
    arm(P, "L", fwd=-0.9, elbow=0.6, out=0.2, curl=0.8)
    arm(P, "R", fwd=-0.8, elbow=0.6, out=0.2, curl=0.8)
    key(9, P, )
    # The arm swings up through the front on the way (not through the gimbal over the top).
    P = {}
    torso(P, lean=0.25, look=0.4)
    leg(P, "L", hip=1.0, knee=1.45, ankle=0.0)
    leg(P, "R", hip=-0.25, knee=0.6, ankle=0.55, toe=0.3)
    arm(P, "R", fwd=1.4, elbow=0.55, out=0.12, curl=1.2, twist=0.1)
    arm(P, "L", fwd=0.1, elbow=0.7, out=0.5, curl=0.8)
    key(12, P, lift=0.25)
    P = {}
    torso(P, lean=0.05, look=0.35)
    leg(P, "L", hip=1.25, knee=1.6, ankle=0.1)
    leg(P, "R", hip=-0.35, knee=0.5, ankle=0.6, toe=0.3)
    arm(P, "R", fwd=2.85, elbow=0.3, out=-0.25, curl=1.35, twist=0.2)
    arm(P, "L", fwd=0.4, elbow=0.8, out=0.9, curl=0.8)
    key(14, P, lift=0.45)
    P14 = P
    P = {}
    torso(P, lean=-0.05, look=0.45)
    leg(P, "L", hip=1.1, knee=1.3, ankle=0.1)
    leg(P, "R", hip=0.2, knee=1.2, ankle=0.3)
    arm(P, "R", fwd=2.8, elbow=0.25, out=-0.25, curl=1.35, twist=0.0)
    arm(P, "L", fwd=0.5, elbow=0.8, out=1.0, curl=0.8)
    # On a real arc: the apex at 17, falling from there (rising to 20 and dropping 55 cm in the last 7
    # frames, he hung in the air).
    Pm = lerp_pose(P14, P, 0.5)
    leg(Pm, "L", hip=1.25, knee=1.55, ankle=0.1)
    key(17, Pm, lift=0.52)
    key(20, P, lift=0.4)
    P = dict(P)
    leg(P, "L", hip=1.2, knee=1.1, ankle=-0.1)
    leg(P, "R", hip=0.35, knee=1.0, ankle=0.2)
    arm(P, "R", fwd=2.0, elbow=0.8, out=0.1, curl=1.35, twist=0.2)
    key(23, P, lift=0.17)
    P = {}
    torso(P, lean=0.55, look=0.4, hp=0.25)
    leg(P, "L", hip=1.3, knee=2.0, ankle=-0.55)  # (the heel down: up on the toes he read as hovering)
    leg(P, "R", hip=0.5, knee=2.0, ankle=0.35, toe=0.5)
    arm(P, "R", fwd=1.0, elbow=1.2, out=0.5, curl=1.2)
    arm(P, "L", fwd=0.9, elbow=0.2, out=0.4, wrist=-0.7, curl=0.1)
    key(27, P, )
    P = {}
    torso(P, lean=0.68, look=0.3, hp=0.3)
    leg(P, "L", hip=1.45, knee=2.2, ankle=-0.75)
    leg(P, "R", hip=0.6, knee=2.2, ankle=0.4, toe=0.55)
    arm(P, "R", fwd=0.9, elbow=1.3, out=0.5, curl=1.2)
    arm(P, "L", fwd=1.0, elbow=0.15, out=0.4, wrist=-0.8, curl=0.1)
    key(30, P, )
    key(35, P, )
    P = {}
    torso(P, lean=0.2, look=0.2)
    standing(P, wide=0.1, bend=0.2)
    arm(P, "R", fwd=0.6, elbow=2.1, out=0.2, curl=1.35)
    arm(P, "L", fwd=0.2, elbow=0.7, out=0.25, curl=0.8)
    key(44, P, )
    for fr, up in ((52, 0.0), (60, 1.0), (72, 0.97)):
        P = {}
        torso(P, lean=0.12 - 0.22 * up, look=0.1 + 0.3 * up, yaw=-0.1 * up)
        standing(P, wide=0.1, bend=0.12 - 0.08 * up)
        if up > 0:
            arm(P, "R", fwd=2.95 * up, elbow=0.3, out=-0.25, curl=1.35, twist=0.3)
        else:
            arm(P, "R", fwd=0.7, elbow=2.3, out=0.15, curl=1.35)
        arm(P, "L", fwd=0.12, elbow=0.95, out=0.22, curl=1.2)
        key(fr, P, )
    # Round to the lens, both fists up, and the living hold.
    turn_to(74, 2.9, arms=FISTS)
    P = {}
    torso(P, lean=-0.2, look=0.5)
    standing(P, wide=0.14, bend=0.05)
    for sd in "LR":
        arm(P, sd, fwd=2.85, elbow=0.08, out=-0.45, curl=1.35)
    standing_turned(P, 2.9)
    key(94, P)

    def arms_l(P, i):
        arm(P, "R", fwd=2.75 - 0.05 * (i % 2), elbow=0.15, out=-0.4, curl=1.35)
        arm(P, "L", **AKIMBO)
    hold(104, 2.9, arms_l)

    epic_clips()
    obstacle_clips()
    global OG, OG_LAND, SFX
    for SFX, OG, OG_LAND in (("_sprint", SPRINT, SPRINT_LAND), ("_dash", DASH, DASH_LAND)):
        obstacle_clips()
    OG, OG_LAND, SFX = RUN, RUN_LAND, ""
    crash_clips()


def epic_clips():
    """Payoffs for the biggest settled rounds (50x+): the FX director picks them."""
    # ---------------------------------------------------------- win_slide: a baseball slide under a closing gate,
    # pop up on the far side, fist to the sky (held under the result card)
    new_action("win_slide")

    def slide_carry(fr):
        # The slide's own carry over the stone comes in gradually, from the stride's right strike (where an
        # escape can join, frame 4) to the end of the slide (25): the game's braking root carries him on
        # meanwhile. (In full from the hop, the run's 0.2 s fade into the clip scaled a hips path already
        # running ~10 cm a frame: when the fade finished, the hips lost a third of their speed in a frame,
        # the critic's 60x hips jump.)
        return ease((fr - 4) / 21.0)
    run_in()
    P, x = loco(0.5, RUN, 0.95)
    key(4, P, z=gait_root(0.5, RUN, 0.95), x=x)
    # Drop: the lead leg shoots forward, the other folds under, the trunk lies back, a hand trails.
    # (Keyed every frame and never still: the stone chatters under him, the trunk rocks, the trailing hand
    # bounces, the lead heel skips; held between sparse keys he read as a statue sliding along.)
    LIE = {}
    for fr in range(8, 28):
        u = min(1.0, (fr - 8) / 17.0)
        y = 0.25 + 1.25 * (1 - (1 - u) ** 1.6)
        wob = 1.3 * (math.sin(fr * 0.9) + 0.5 * math.sin(fr * 2.1 + 1))
        P = {}
        # Down on the stone: sat on the folded right leg (thigh, shin and instep along the floor), the lead
        # heel skimming it. (Sat up on the right toes with the leg folded behind, he slid along ~30 cm in
        # the air.)
        torso(P, lean=-0.55 + 0.05 * wob, look=-0.25 + 0.05 * math.sin(fr * 0.7), hp=-0.2, roll=0.06 * wob, head_yaw=0.12 * math.sin(fr * 0.5))
        leg(P, "L", hip=1.66 + 0.02 * math.sin(fr * 0.9), knee=0.34 + 0.06 * max(0.0, math.sin(fr * 0.9)), ankle=-0.12 + 0.06 * math.sin(fr * 0.8))
        leg(P, "R", **dict(FOLD, hip=FOLD["hip"] + 0.02 * math.sin(fr * 0.9), out=FOLD["out"] + 0.015 * wob))
        arm(P, "R", fwd=-0.6 + 0.05 * math.sin(fr * 0.9), elbow=0.25 + 0.05 * max(0.0, math.sin(fr * 0.9)), out=0.45, wrist=-0.6, curl=0.3)
        arm(P, "L", fwd=1.3 + 0.16 * wob, elbow=0.7 + 0.15 * math.sin(fr * 0.8), out=0.35, curl=1.1)
        LIE[fr] = (P, y * slide_carry(fr))
    P8 = LIE[8][0]
    z4 = gait_root(0.5, RUN, 0.95)

    def seat(fr, P):
        # (Onto the hip on frame 13, out of the lying pose: a 74 cm drop.)
        return z4 + (seat_z(P) - z4) * ease((fr - 4) / 8.5)
    TUCK = {}
    leg(TUCK, "L", hip=1.2, knee=0.72, ankle=-0.3)
    leg(TUCK, "R", hip=0.52, knee=2.3, ankle=-0.6, out=0.11)
    for fr in range(8, 22):
        # (The legs open from the hop's tuck into the lying fold over the drop, not in the frame he passes 8.)
        P = LIE[fr][0]
        z = seat(fr, P)
        w = ease((fr - 7) / 5.0)
        if w < 1.0:
            P = dict(P)
            for nm in TUCK:
                P[nm] = lerp_pose({nm: TUCK[nm]}, {nm: P.get(nm, (0.0, 0.0, 0.0))}, w)[nm]
        key(fr, P, z=z, y=LIE[fr][1])
    # The run-in and the drop keyed every frame on the floor: left to the curves between the stride at 4
    # and the slide at 8, the lead foot swept down through the stone (the toes 14 cm under it at 6).
    for fr in (2, 3):
        ph = (fr - 1) / 6.0
        G_, x_ = loco(ph, RUN, 1.0 - 0.05 * (fr - 1) / 3.0)
        key(fr, G_, x=x_)
    # A little hop into it: off the right foot, both legs fold up under him in the air, the lead leg only
    # opening out ahead as he lands on his seat at 8.
    # (The right thigh comes back from the strike steadily, 44° to 30°: to 12° at 5 and forward again, it
    # turned 34° in a frame.)
    for fr, w, L_, R_ in ((5, 0.2, (0.75, 1.6, -0.3), (0.62, 1.35, -0.2)), (6, 0.45, (1.05, 1.2, -0.35), (0.55, 1.8, 0.05)),
                          (7, 0.75, (1.2, 0.72, -0.3), (0.52, 2.3, -0.6))):
        ph = 0.5 + (fr - 4) / 6.0
        G_, x_ = loco(ph, RUN, 0.95)
        Q = lerp_pose(G_, P8, w)
        G4, _ = loco(0.5, RUN, 0.95)
        wa = ease((fr - 4) / 4.0)
        for b in ("shoulder.L", "shoulder.R", "upper_arm.L", "upper_arm.R", "forearm.L", "forearm.R", "hand.L", "hand.R", "fingers.L", "fingers.R"):
            if b in G4 or b in P8:
                Q[b] = lerp_pose({b: G4.get(b, (0.0, 0.0, 0.0))}, {b: P8.get(b, (0.0, 0.0, 0.0))}, wa)[b]
        leg(Q, "L", hip=L_[0], knee=L_[1], ankle=L_[2])
        leg(Q, "R", hip=R_[0], knee=R_[1], ankle=R_[2], out=0.15 * w)
        # (the hips sink on a steady curve, the feet clear of the stone: held up by the legs to 6 they fell
        # 28 cm in two frames)
        key(fr, Q, z=seat(fr, P8), x=x_ * (1 - w), y=0.25 * w * slide_carry(fr))
    # Up: the folded knee drives him onto his feet. (The lead leg comes up and folds first, the foot kept
    # off the stone: swung straight round to the kneel, it swept 15 cm down through it.)
    P = {}
    torso(P, lean=0.15, look=0.35, hp=0.0)
    leg(P, "L", hip=1.7, knee=1.5, ankle=0.2, out=0.15)
    leg(P, "R", hip=0.6, knee=2.1, ankle=0.35, out=0.14)
    arm(P, "R", fwd=0.2, elbow=0.4, out=0.35, wrist=-0.6, curl=0.4)
    arm(P, "L", fwd=1.0, elbow=1.2, out=0.25, curl=1.1)
    # (From 22 on, over 7 frames: the hips have 45 cm to come up now that he sits on the stone.)
    z28 = floor_z(P, 0.0, 1.62)
    for fr in range(22, 28):
        w = ease((fr - 21) / 7.0)
        zl = seat_z(LIE[fr][0])
        key(fr, lerp_pose(LIE[fr][0], P, w), z=zl + (z28 - zl) * w, y=LIE[fr][1] + (1.62 - LIE[fr][1]) * w)
    key(28, P, y=1.62)
    P28 = P
    P = {}
    kneel_one(P, lean=0.45, look=0.2)
    arm(P, "R", fwd=0.6, elbow=0.4, out=0.3, wrist=-0.6, curl=0.4)
    arm(P, "L", fwd=0.8, elbow=1.4, out=0.2, curl=1.1)
    P30 = lerp_pose(P28, P, 0.6)
    leg(P30, "L", hip=0.55, knee=2.15, ankle=0.45, toe=0.6, out=0.12)  # the knee comes down, the foot trails up
    z28, z31 = floor_z(P28, 0.0, 1.62), floor_z(P, 0.0, 1.7)
    key(30, P30, z=max(z28 + 0.67 * (z31 - z28), floor_z(P30, 0.0, 1.67) - 0.08), y=1.67)
    key(31, P, y=1.7)
    # (Rising off the R foot, the L foot steps through off the stone, not dragged under it.)
    P = {}
    torso(P, lean=0.35, look=0.2, hp=0.1)
    leg(P, "R", hip=1.0, knee=1.1, ankle=0.0, out=0.13)
    leg(P, "L", hip=0.7, knee=1.6, ankle=0.2, out=0.12)
    arm(P, "R", fwd=0.5, elbow=1.2, out=0.25, curl=1.2)
    arm(P, "L", fwd=0.5, elbow=1.1, out=0.28, curl=1.0)
    key(34, P, y=1.75)
    P = {}
    torso(P, lean=0.15, look=0.2)
    standing(P, wide=0.12, bend=0.25)
    arm(P, "R", fwd=0.5, elbow=2.1, out=0.2, curl=1.35)
    arm(P, "L", fwd=0.3, elbow=1.0, out=0.3, curl=1.0)
    key(37, P, y=1.8)
    ref = balls(P, 0.0, 1.8)
    # A breath on his feet, hands to the thighs, a look back at the gate he went under … (the body moves
    # over feet that stay where he stood up: bending over them shifted them ~11 cm in a frame)
    for fr, br, hy in ((42, 0.0, 0.2), (48, 1.0, 0.75), (54, 0.0, 0.9)):
        P = {}
        torso(P, lean=0.55 - 0.05 * br, look=0.6, hp=0.2, breath=0.07 * br, head_yaw=hy)
        standing(P, wide=0.13, bend=0.22)
        for sd in "LR":
            arm(P, sd, fwd=0.75, elbow=0.35, out=0.22, wrist=-0.3, curl=0.35, shrug=0.05 * br)
        b = balls(P, 0.0, 1.8)
        dx = 0.5 * ((ref["L"].x - b["L"].x) + (ref["R"].x - b["R"].x))
        dy = 0.5 * ((ref["L"].y - b["L"].y) + (ref["R"].y - b["R"].y))
        key(fr, P, x=dx, y=1.8 + dy)
    STAGE.update(x=STAGE["x"] + dx, y=STAGE["y"] + dy)  # the turn starts where he stands
    # … then round to it (and the lens), both fists punched up, and the living hold.
    turn_to(56, 2.9, arms=FISTS, y=1.8)
    # (The fists come up bent, past the shoulders, after a little dip: straight from the hips to overhead
    # one arm swung through level, held out stiff for a beat.)
    P = {}
    torso(P, lean=0.12, look=0.3)
    standing(P, wide=0.14, bend=0.2)
    for sd in "LR":
        arm(P, sd, fwd=1.4, elbow=1.8, out=0.3, curl=1.35)
    standing_turned(P, 2.9)
    key(72, P, y=1.8)
    for d, up, bend in ((6, 1.0, 0.04), (11, 0.88, 0.16), (16, 1.0, 0.03), (24, 0.95, 0.08)):
        P = {}
        torso(P, lean=-0.2 * up, look=0.5 * up, breath=0.05)
        standing(P, wide=0.14, bend=bend)
        for sd in "LR":
            arm(P, sd, fwd=2.85 * up, elbow=0.05 + (1 - up) * 1.6, out=-0.45 * up + 0.3 * (1 - up), curl=1.35)
        standing_turned(P, 2.9)
        key(70 + d, P, y=1.8)

    def arms_s(P, i):
        arm(P, "R", fwd=2.75 - 0.05 * (i % 2), elbow=0.15, out=-0.4, curl=1.35)
        arm(P, "L", **AKIMBO)
    hold(104, 2.9, arms_s, y=1.8)

    # ---------------------------------------------------------- fall_ledge: the floor goes; a desperate leap for the
    # far lip, a catch, a hang, one hand slips, and the drop (root below the floor: for collapse staging only)
    new_action("fall_ledge")
    run_in()
    P = {}
    torso(P, lean=0.5, look=0.3, hp=0.2)
    leg(P, "L", hip=-0.3, knee=0.25, ankle=0.8, toe=0.8)
    leg(P, "R", hip=1.3, knee=1.9, ankle=0.2)
    arm(P, "L", fwd=1.4, elbow=1.0, curl=0.9)
    arm(P, "R", fwd=-0.8, elbow=0.9, curl=0.9)
    key(5, P, lift=0.03)
    P = {}
    torso(P, lean=0.3, look=0.45, hp=0.15)
    leg(P, "L", hip=-0.35, knee=0.9, ankle=0.5)
    leg(P, "R", hip=0.5, knee=1.2, ankle=0.2)
    arm(P, "L", fwd=2.6, elbow=0.2, out=0.15, curl=0.3)
    arm(P, "R", fwd=2.5, elbow=0.25, out=0.15, curl=0.3)
    key(11, P, y=0.7, lift=0.35)
    # The catch: hands on the lip, the body slams against the wall below it and swings.
    hang = dict(fwd=2.95, elbow=0.35, out=-0.15, curl=1.2)
    for fr, sw, z in ((17, 0.0, -1.95), (23, 0.5, -1.98), (30, -0.35, -1.96), (37, 0.2, -1.97)):
        P = {}
        torso(P, lean=-0.05 + 0.1 * sw, look=0.6, hp=-0.05 + 0.1 * sw)
        leg(P, "L", hip=0.25 * sw + 0.1, knee=0.3 + 0.2 * abs(sw), ankle=0.3)
        leg(P, "R", hip=-0.2 * sw, knee=0.5, ankle=0.3)
        arm(P, "L", **hang)
        arm(P, "R", **hang)
        key(fr, P, z=z, y=1.45)
    # The left hand slips; he claws back up for it — and the right lets go.
    for fr, la in ((43, 1.4), (49, 2.6), (54, 1.7)):
        P = {}
        torso(P, lean=0.05, look=0.65, roll=-0.12, hp=0.0)
        leg(P, "L", hip=0.4, knee=0.8, ankle=0.3)
        leg(P, "R", hip=-0.1, knee=0.4, ankle=0.3)
        arm(P, "L", fwd=la, elbow=0.6, out=0.25, curl=0.5)
        arm(P, "R", **hang)
        key(fr, P, z=-2.0, y=1.45)
    for fr in range(57, 85, 2):
        u = (fr - 56) / FPS
        w = fr * 0.8
        P = {}
        torso(P, lean=-0.3, look=0.7, hp=-0.1, roll=0.08 * math.sin(w * 0.5))
        leg(P, "L", hip=0.3 + 0.3 * math.sin(w), knee=0.7, ankle=0.3, out=0.1)
        leg(P, "R", hip=0.3 - 0.3 * math.sin(w), knee=0.6, ankle=0.3, out=0.12)
        arm(P, "L", fwd=2.7 + 0.3 * math.sin(w * 1.3), elbow=0.4, out=0.3, curl=0.3)
        arm(P, "R", fwd=2.5 - 0.3 * math.sin(w * 1.3), elbow=0.4, out=0.35, curl=0.3)
        key(fr, P, z=-2.0 - 0.5 * G_ACC * u * u, y=1.45)


# ------------------------------------------------------------------ obstacle moves (the FX obstacle director)
def lerp_pose(A, B, u):
    out = {}
    for k in set(A) | set(B):
        a = A.get(k, (0.0, 0.0, 0.0))
        b = B.get(k, (0.0, 0.0, 0.0))
        out[k] = tuple(x + (y - x) * u for x, y in zip(a, b))
    return out


def slerp_bones(P, A, B, w, bones):
    """P with `bones` turned from A's rotation to B's by w along the shortest arc (not Euler by Euler)."""
    out = dict(P)
    for b in bones:
        qa = Euler(A.get(b, (0.0, 0.0, 0.0)), "XYZ").to_quaternion()
        qb = Euler(B.get(b, (0.0, 0.0, 0.0)), "XYZ").to_quaternion()
        out[b] = tuple(qa.slerp(qb, w).to_euler("XYZ", Euler(A.get(b, (0.0, 0.0, 0.0)), "XYZ")))
    return out


def pose_path(stops, u, arrive=False):
    """Piecewise eased blend through [(u, pose), ...]. With `arrive`, the last stretch eases in only: the
    limbs reach the last pose still moving (a landing leg reaching for the floor), not stopped on it."""
    last = len(stops) - 2
    for i, ((u0, A), (u1, B)) in enumerate(zip(stops, stops[1:])):
        if u <= u1:
            t = max(0.0, min(1.0, (u - u0) / max(1e-6, u1 - u0)))
            return lerp_pose(A, B, t * t if arrive and i == last else ease(t))
    return dict(stops[-1][1])


def pose_curve(stops, u):
    """A smooth path through [(u, pose), ...]: each angle on a monotone cubic (PCHIP) through its stops, so
    the limbs carry their speed through a stop instead of easing to rest on every pose and lurching off
    it again, and never overshoot one (no joint swung past the range its poses keep to)."""
    names = set().union(*(set(P) for _, P in stops))
    return {nm: tuple(_pw([(us, P.get(nm, (0.0, 0.0, 0.0))[i]) for us, P in stops], u) for i in range(3)) for nm in names}


def air(f0, f1, stops, z0, z1, h, x0=0.0, x1=0.0, arrive=False, smooth=False):
    """Key every frame of a flight: poses along `stops`, the hips on a parabola of apex h over the chord."""
    for f in range(f0, f1 + 1):
        u = (f - f0) / (f1 - f0)
        P = pose_curve(stops, u) if smooth else pose_path(stops, u, arrive)
        key(f, P, z=z0 + (z1 - z0) * u + 4 * h * u * (1 - u), x=x0 + (x1 - x0) * u)


LEG = dict(hip=0.0, knee=0.0, ankle=0.0, toe=0.0, out=0.07, yaw=0.0)


HP0 = 0.2


def tracks(spec, f):
    """A pose with every part on its own clock: spec maps "lean", "legR.hip", "armL.elbow" … (the keywords of
    torso, leg and arm) to (frame, value) knots on a monotone cubic. Parts keyed apart lead and drag one
    another; whole poses keyed together start and stop as one, and the flight between two of them is a pose held.
    The thighs are given over a pelvis tilted HP0: its own tilting under them does not swing the legs."""
    v = {"": {}, "legL": {}, "legR": {}, "armL": {}, "armR": {}}
    for nm, knots in spec.items():
        g, _, k = nm.rpartition(".")
        v[g][k] = _pw(knots, f)
    P = {}
    torso(P, **v[""])
    for s in "LR":
        leg(P, s, **v["leg" + s])
        nudge(P, f"thigh.{s}", dx=HP0 - v[""].get("hp", 0.0))
        arm(P, s, **v["arm" + s])
    return P


def leg_knots(spec, s, f, P):
    """The leg of pose P as knots at frame f of its track: one that takes a
    leg from the gait, or gives it back, passes through the gait's own angles at the gait's own speed."""
    a = dict(hip=HP0 + P["hips"][0] - P[f"thigh.{s}"][0], yaw=P[f"thigh.{s}"][1], out=P[f"thigh.{s}"][2] * sgn(s), knee=P[f"shin.{s}"][0],
             ankle=-P[f"foot.{s}"][0], toe=P[f"toe.{s}"][0])
    for k, x in a.items():
        spec.setdefault(f"leg{s}.{k}", []).append((f, x))
        spec[f"leg{s}.{k}"].sort()


def rehang(P, s, h0):
    """Leg s of the gait's pose under another pelvis than the gait's own h0: aimed as it was in the world."""
    d = [a - b for a, b in zip(P["hips"], h0)]
    nudge(P, f"thigh.{s}", dx=d[0], dy=0.8 * d[1], dz=ROLL_COMP * d[2])


def bear(P, s, f, fs, z, G):
    """Leg s of P set down where the stride that struck on frame fs has it, under the hips at root height z
    (the stance solved in the sagittal plane; the side and twist the gait's own)."""
    H = P["hips"]
    for b, v in slide_stance(s, f, z, -H[0], H[1], H[2], G=G, fs=fs).items():
        P[b] = (v[0],) + tuple(P[b][1:])


def off_stance(keyed, s, last, n=2):
    """Off its stance (last solved on frame `last`) and into the stride's swing on one curve, at the speed it left
    the stone with: into the free gait at once, the foot turned ~35° in the one frame."""
    K = {}
    for f in (last - 1, last, last + n, last + n + 1):
        leg_knots(K, s, f, keyed[f][0])
    for f in range(last + 1, last + n):
        P = keyed[f][0]
        Q = tracks(dict(K, hp=[(last, -P["hips"][0])]), f)
        P.update({b: Q[b] for b in (f"thigh.{s}", f"shin.{s}", f"foot.{s}", f"toe.{s}")})


def nudge(P, bone, dx=0.0, dy=0.0, dz=0.0):
    a = P.get(bone, (0.0, 0.0, 0.0))
    P[bone] = (a[0] + dx, a[1] + dy, a[2] + dz)


OBST_CADENCE = 1.945  # stride cycles per clip second through the moves (runner.ts OBST_CADENCE)
# The turn cut's run-in: 8 frames at the moves' cadence to the plant's strike (phase 0.5) on frame 9, so it
# starts this far before the stride's left strike (runner.ts OBSTACLES.turn_cut_L from = 1 - CUT_IN).
CUT_IN = 8 * OBST_CADENCE / FPS - 0.5
# ... and hands back this far past the next strike (runner.ts OBSTACLES.turn_cut_L to).
CUT_TO = 10 * OBST_CADENCE / FPS - 0.5


def hand_back(f_land, Q, ph_end, f_end, f_pose=None, k0=1.0, absorb=None, sink=0.0, zq=None, leg_n=3.0, arm_n=None, stance=None):
    """Landing → run, keyed every frame. The run's phase counts back from ph_end on f_end at the moves'
    cadence; the landing pose Q (on f_pose, default the landing frame) eases into it over 3 frames; an
    absorb (a callback nudging the pose by a weight, and a sink of the hips) peaks 2 frames after the
    landing and is gone by f_end. The trunk and arms take the gait over arm_n frames (default: to f_end).
    stance=(side, strike frame): that foot's first stance is solved on the floor (slide_stance: the anchor
    sliding back at the floor's pace under the hips as keyed), and the pelvis takes the gait with the legs
    (so the legs are the gait's own once the stance is over)."""
    f_pose = f_land if f_pose is None else f_pose
    zq = solve_root(Q) if zq is None else zq
    if f_pose > f_land:
        key(f_pose, Q, z=zq)
    for fr in range(f_pose + 1, f_end + 1):
        ph = (ph_end - (f_end - fr) * OBST_CADENCE / FPS) % 1.0
        k = k0 + (1.0 - k0) * (fr - f_pose) / (f_end - f_pose)
        P, x = loco(ph, OG, k)
        z = gait_root(ph, OG, k)
        a = max(0.0, 1.0 - abs(fr - (f_land + 2)) / 2.0) if absorb else 0.0
        if a > 0:
            absorb(P, a)
            z -= sink * a
        # The legs take the gait over 3 frames; the trunk and arms over the rest of the clip (cut in with
        # the legs, the arms swung ~40° in a frame into the gait's pump).
        w = ease((fr - f_pose) / leg_n)
        wb = ease((fr - f_pose) / float(arm_n or (f_end - f_pose)))
        if wb < 1.0:
            legs = ("thigh", "shin", "foot", "toe") + (("hips",) if stance else ())
            P = {nm: lerp_pose({nm: Q.get(nm, (0.0, 0.0, 0.0))}, {nm: P.get(nm, (0.0, 0.0, 0.0))},
                               w if nm.split(".")[0] in legs else wb)[nm]
                 for nm in set(Q) | set(P)}
            z = zq + (z - zq) * w
            x *= w
        if stance and 0.0 <= (fr - stance[1]) * OBST_CADENCE / FPS / OG["ts"] <= 1.0:
            P.update(slide_stance(stance[0], fr, z, -P["hips"][0], P["hips"][1], P["hips"][2], G=OG, fs=stance[1]))
        key(fr, P, z=z, x=x)


def run_up(f_end):
    """The moves' run-in keyed every frame on the gait at the moves' cadence (frame 1 = the left strike):
    two gait keys three frames apart, Bezier-joined, bent the shins off the gait's own path. On the tier's
    own gait (OG): the stride copies share the move's weight by the gait mix, so the run-in is the stride
    the game is running on. (Keyed on the run's stride in every copy, the planted foot the move starts on
    slid back at the run's pace, 3.6 m a cycle, under a floor going by at the sprint's 4.1 or the dash's
    4.8: 5.6-6.7 cm a frame on the first frames of the log jump, the vault and the leap at the 5x tier.)"""
    for fr in range(1, f_end + 1):
        gkey(fr, (fr - 1) * OBST_CADENCE / FPS, G=OG)


def gkey(fr, ph, G=None, k=1.0, **mods):
    G = G or RUN
    P, x = loco(ph, G, k)
    key(fr, P, z=gait_root(ph, G, k), x=x)
    return P


JL_LAND = 24
# The log jump's run-out: 10 frames after the landing (it was 4). The landing's arms are swapped against the
# run's (the right arm drives forward with the trail knee coming through high), and in 4 frames they had to
# cross back into the gait's swing while the runtime's hand-back fade, which starts 3-4 game frames before
# the end at the top tiers, blended the same change in again: the left hand jumped 21 cm in a game frame at
# 27x. The arms now cross over 7 frames, done before the fade. The landing (23/30) is where it was; the move
# hands back 6 frames later, on the phase the run-out reaches (JL_TO; runner.ts OBSTACLES.jump_log). The
# landing stance is solved on the floor (hand_back's stance) and the stride runs on from the strike at the
# moves' cadence: it stalled a frame on the landing (phase 0.5 → 0.506), and the planted right foot, moving
# 0.4 cm against the floor's 27, slid 8.5 cm a game frame once the run-out was long enough to show it.
JL_END = JL_LAND + 10
JL_TO = (0.5 + (JL_END - JL_LAND) * 1.945 / 30) % 1.0
# The vault: take-off on frame 6, the palm on the stone 12-18, the left foot down on 24. (The plant came at
# 10, and the legs swung up and round the hand from the take-off's last pose, at 8.7, to the plant's first in
# one authored frame: 93 cm of foot, 81 cm in a game frame at the top tier. They now have 3 frames, through
# a breakdown.) runner.ts OBSTACLES.vault and VAULT_PLANT move with these.
V_LAND, V_H = 24, 0.28
V_PLANT = (12, 18)  # frames the palm is on the stone
VY = 1.75  # the legs swing round to his left
# ... of which this share is the thighs turning in the hips (≤ ~50°, a natural range); the rest is the whole
# body turning sideways over the planted hand, the pelvis leading (no femur wrung 100° in its socket).
VT = 0.45
VL = (2.12, 2.18, 2.02)  # and up (thigh flexion) through the plant
VA = (1.0, 0.85, 0.1, -0.65, -1.1)  # the support arm: reach, plant start, over it, plant end, shove
# (Anim round 9: the root of the lying slide, the right hip's and thigh's skin on the stone: seat_z of slide_lie is
# within a centimetre of it. At -0.55 he slid with the hip 23 cm and the thigh 22 cm up, only a toe touching.)
SLIDE_Z = -0.785
# The folded leg of a slide, flat on the stone: thigh, shin and instep in the floor's plane, the knee out to
# his right and ahead, the foot behind it (solved on the deformed mesh; the hip turned ≤ 48°, its natural range).
FOLD = dict(hip=0.72, knee=2.45, ankle=0.8, out=1.48, yaw=0.24)
# The slide's drop: from the right foot's strike (frame 8.7) to the first lying key. Over 7 frames, not 5:
# the run-up's last stride key (8) to the tuck (9) was one authored frame, 53 cm of right foot, and at the
# top tier's 1.45x the foot jumped 54 cm in a game frame. runner.ts OBSTACLES.slide moves with it.
SLIDE_LIE = 15
# The rise (anim round 9): the left heel strikes the stone on SL_STRIKE (the gait's phase 0 there) and the clip
# ends on SL_END, on the gait's phase SL_TO (runner.ts OBSTACLES.slide.to; it handed back on 0.45 before).
SL_STRIKE = SLIDE_LIE + 11
SL_END = SLIDE_LIE + 21
SL_TO = (SL_END - SL_STRIKE) * 1.945 / 30
TK_F = 0
# The hips' share of the drop: from frame 8 onto the stone at SLIDE_SEAT, a couple of frames after the body
# has taken the lying pose (he lands on the hip out of it): the fall is 73 cm, and in 7 frames it would
# outrun gravity twice over.
SLIDE_SEAT = 17


def slide_sink(f):
    return ease((f - 8) / float(SLIDE_SEAT - 8))


# The push-off toes bend at most this far (rad) as the heel comes up: bent to keep them flat, they flicked
# ~30° up and back in two frames at the top tier as the foot left (the tips dip ~1 cm into the stone).
SLIDE_TOE = 0.3


def slide_stance(s, f, z, hp, hy, roll, foot=None, G=RUN, fs=None):
    """Leg s still on the stone at frame f of the slide (its strike on gait phase 0.5 at the moves' cadence),
    the hip joint at root height z: the run's own stance (the anchor sliding back with the floor) solved by
    sagittal IK under the dropping hips, so the knee takes the drop. With `foot` (the ankle's own bend, as
    keyed on the foot bone) the heel comes up off the stone as the shin tilts over it, the ankle holding
    that bend: on the run's foot roll the ankle flexed 25° in a frame as the knee gave and then snapped
    back for the tuck. G is the tier's gait (OG): the anchor slides back at its stride × the moves'
    cadence, the floor's own pace under the clip at that tier (the runtime does not pin a slide's feet:
    on the run's stride the planted foot slid 12 cm a frame at the top tier)."""
    fs = 1 + 0.5 * FPS / OBST_CADENCE if fs is None else fs  # (the strike's frame: the slide's, or as given)
    u = (f - fs) * OBST_CADENCE / FPS / G["ts"]
    hx, hz = _hip_of(s, hy, roll)
    af = _pw(G["af"], max(0.0, min(1.0, u)))
    for _ in range(4 if foot is not None else 1):
        ax, az = _ankle_from(G["xtd"] - G["D"] * u - hx, af, HIP_Z + z + hz)
        at, knee = _ik(ax, az)
        if foot is not None:
            af = max(-1.0, min(0.06, (at - knee) - (A0 - foot)))
    ankle = (at - knee) - af
    return {f"thigh.{s}": (-(at + hp - THIGH0), hy * 0.8, -0.03 * sgn(s) + ROLL_COMP * roll),
            f"shin.{s}": (knee - K0, 0.0, 0.0), f"foot.{s}": (-(ankle - A0), 0.0, 0.0),
            f"toe.{s}": (min(SLIDE_TOE, max(0.0, -af)), 0.0, 0.0)}


def slide_lie(fr):
    """The slide's lying key at frame fr: down on the right hip, never still (the stone chatters under him,
    the trunk rocks, the trailing hand skips, the lead heel bounces)."""
    fo = fr - (SLIDE_LIE - 13)  # (the chatter's phase as first authored, lying from frame 13)
    wob = 0.7 * math.sin((fo - 4) * 0.75)
    P = {}
    # Down on the right hip: the folded leg lies flat (thigh turned out), the trunk well back.
    # (The lean back is mostly the pelvis rolling back; the spine itself arches no more than ~25°.)
    # (The chin tucked, the eyes along his body to where he is going: with the head let back he slid under the
    # beam staring at the sky.)
    torso(P, lean=-0.56 + 0.04 * wob, look=-0.42 + 0.04 * math.sin((fo - 4) * 0.6), hp=-0.36, roll=0.05 + 0.04 * wob,
          head_yaw=0.08 * math.sin((fo - 4) * 0.5))
    # (The limbs' chatter at 1.8x: played at the slower rate of the longer stride, the slide lay still as
    # a held pose, under a degree a frame.)
    c = 1.0 + 0.8 * min(1.0, max(0.0, (21 - fo) / 3.0))  # (back to 1x by the last lying key: the rise starts from it)
    # (The lead leg's bounce comes in over the first lying keys: at full chatter from the first, the heel,
    # still rising off the swing through, was thrown back down 8 cm in a game frame.)
    # (Anim round 8: eased in over 6 keys. Over 3, linear, the heel settled onto the stone and was kicked off it again on
    # the next key: at 20x the lead foot stopped (2 cm a frame), jumped 7-8 cm, and stopped.)
    cl = c * ease((fr - SLIDE_LIE + 1) / 6.0)
    leg(P, "L", hip=1.44 + cl * 0.02 * math.sin((fo - 4) * 0.8), knee=0.34 + cl * 0.05 * max(0.0, math.sin((fo - 4) * 0.8)), ankle=-0.12 + cl * 0.05 * math.sin((fo - 4) * 0.7))
    leg(P, "R", **dict(FOLD, hip=FOLD["hip"] + c * 0.015 * math.sin((fo - 4) * 0.8 + 1.0), out=FOLD["out"] + c * 0.02 * wob))
    arm(P, "R", fwd=-0.5 + c * 0.018 * math.sin((fo - 4) * 0.9), elbow=0.2 + c * 0.025 * max(0.0, math.sin((fo - 4) * 0.9)), out=0.5, wrist=-0.6, curl=0.3)
    arm(P, "L", fwd=0.3 + c * 0.08 * wob, elbow=0.45 + c * 0.06 * math.sin((fo - 4) * 0.6), out=0.45, curl=1.0)
    return P


def _thigh_world(P, s):
    """A thigh's flexion in the world's sagittal plane (the leg's own angle less the pelvis tilt)."""
    return -P[f"thigh.{s}"][0] + P.get("hips", (0.0, 0.0, 0.0))[0]


def slide_drop():
    """The slide's drop, keyed every frame from the run-up's stride (frame 8) into the first lying key.
    Each part on its own clock, so the body does not change pose as one: the pelvis rolls back and the
    trunk follows; the lead (left) thigh drives up through the stride's own swing and the knee unfolds
    after it, the heel reaching out for the stone; the right foot keeps its strike, the knee giving
    under the sinking hips, then comes off the stone behind, folds heel to seat and swings out to lie
    flat under him; the arms go out and back for the fall."""
    f0, f1 = 8, SLIDE_LIE
    ph = lambda f: (f - 1) * OBST_CADENCE / FPS  # noqa: E731
    L1 = slide_lie(f1)
    z8 = gait_root(ph(f0), OG)
    groups = {
        # (from, to) frames of each part's ease from the stride into the lying pose
        "trunk": (8.5, 14.0), "head": (9.0, 14.5), "armR": (8.0, 14.0), "armL": (8.5, 14.5),
        "thighL": (8.0, 13.5), "shinL": (9.5, 14.5), "footL": (9.5, 14.5),
    }

    def group(b):
        n, s = (b.split(".") + [""])[:2]
        if n in ("hips", "spine", "chest", "root"):
            return "trunk"
        if n in ("neck", "head"):
            return "head"
        if n in ("shoulder", "upper_arm", "forearm", "hand", "fingers"):
            return "arm" + s
        if s == "L":
            return {"thigh": "thighL", "shin": "shinL"}.get(n, "footL")
        return None
    R_STANCE = (9, 10)  # the right foot on the stone (its strike at 8.7; off it before 11)
    R_FOOT = (0.14, 0.42, 0.48)  # its ankle through them, flexing as the knee gives, the heel coming up
    keys = {}
    for f in range(9, f1):
        G, xg = loco(ph(f), OG)
        zg = gait_root(ph(f), OG)
        d = slide_sink(f)
        z = zg + (SLIDE_Z - zg) * d
        P = dict(G)
        for b in set(G) | set(L1):
            g = group(b)
            if g is None:
                continue
            a, c = groups[g]
            P[b] = lerp_pose({b: G.get(b, (0.0, 0.0, 0.0))}, {b: L1.get(b, (0.0, 0.0, 0.0))}, ease((f - a) / (c - a)))[b]
        if f in R_STANCE:
            hp = -P["hips"][0]
            P.update(slide_stance("R", f, z, hp, P["hips"][1], P["hips"][2], foot=R_FOOT[f - R_STANCE[0]], G=OG))
        keys[f] = (P, z, xg * (1.0 - ease((f - 8.5) / 5.5)))
    # The right leg off the stone: from its last stance key, on its own momentum, through the tuck (heel to
    # the seat, the knee coming forward under him, the thigh starting to turn out) into the lying fold.
    # Hermite through the leg's world-frame flexion (so the pelvis rolling back does not swing it), the
    # rest of its angles as keyed.
    Tk = {}
    torso(Tk, lean=-0.3, hp=-0.2)
    leg(Tk, "R", hip=0.35, knee=2.3, ankle=-0.15, toe=0.3, out=0.45)  # (the instep still pointed off the push)
    bones = ("thigh.R", "shin.R", "foot.R", "toe.R")

    def vec(P):
        return [_thigh_world(P, "R")] + list(P["thigh.R"][1:]) + [P[b][i] for b in bones[1:] for i in range(3)]
    fa = R_STANCE[-1]
    va, vb = vec(keys[fa][0]), vec(keys[fa - 1][0])
    pts = [(fa, va, [x - y for x, y in zip(va, vb)])] + ([(TK_F, vec(Tk), None)] if TK_F else []) + [(f1, vec(L1), [0.0] * len(va))]
    for f in range(fa + 1, f1):
        v = _hermite(pts, f)
        P = keys[f][0]
        P["thigh.R"] = (-(v[0] - P["hips"][0]), v[1], v[2])
        for i, b in enumerate(bones[1:]):
            P[b] = tuple(v[3 + 3 * i:6 + 3 * i])
    for f in range(9, f1):
        P, z, x = keys[f]
        key(f, P, z=z, x=x)


def plant_hand(action, side, f0, f1, where, ramp=1):
    """Hold a wrist on a world point through frames f0..f1 with an IK constraint, baked into the action."""
    rig = RIG
    pb = rig.pose.bones
    emp = bpy.data.objects.new(f"plant_{action}", None)
    bpy.context.scene.collection.objects.link(emp)
    for f in range(f0 - ramp, f1 + ramp + 1):
        emp.location = where((f - 1) / FPS)
        emp.keyframe_insert("location", frame=f)
    c = pb[f"forearm.{side}"].constraints.new("IK")
    c.target = emp
    c.chain_count = 2
    for f, w in ((f0 - ramp - 1, 0.0), (f0, 1.0), (f1, 1.0), (f1 + ramp + 1, 0.0)):
        c.influence = w
        c.keyframe_insert("influence", frame=f)
    bpy.context.view_layer.objects.active = rig
    rig.select_set(True)
    bpy.ops.object.mode_set(mode="POSE")
    for b in rig.data.bones:
        b.select = b.name in (f"forearm.{side}", f"upper_arm.{side}")
    bpy.ops.nla.bake(frame_start=f0 - ramp - 1, frame_end=f1 + ramp + 1, only_selected=True, visual_keying=True,
                     clear_constraints=True, use_current_action=True, bake_types={"POSE"})
    bpy.ops.object.mode_set(mode="OBJECT")
    ea = emp.animation_data.action if emp.animation_data else None
    bpy.data.objects.remove(emp)
    if ea is not None:
        bpy.data.actions.remove(ea)
    if rig.animation_data.action.name != action:
        print(f"  plant_hand: bake wrote to {rig.animation_data.action.name}", flush=True)


def pin_stance(side, f0, f1, ramp=2, h=0.095, G=RUN, ramp_out=None, smooth=0.0):
    """Hold a stance ankle still on the floor (the floor sliding back at the run's pace, as the gait's own
    stance foot does) through frames f0..f1 by moving the body over it: the hips' location takes the
    ankle's error, eased in and out over `ramp` frames each side. The legs keep the gait's stance solve; a
    move that turns, leans or drops the body about the root (a cut's yaw and bank) no longer swings the
    planted foot with it."""
    rig = RIG
    pb = rig.pose.bones
    sc = bpy.context.scene
    act = rig.animation_data.action
    fcs = {fc.array_index: fc for fc in act.fcurves if fc.data_path == 'pose.bones["hips"].location'}
    S = G["D"] / G["ts"]  # (the stride of the gait the move is keyed on: the floor's pace under the clip)

    def ankle(f):
        sc.frame_set(f)
        return rig.matrix_world @ pb[f"foot.{side}"].head

    def shift(f, d):
        for k in range(3):
            kp = next(p for p in fcs[k].keyframe_points if abs(p.co[0] - f) < 0.01)
            kp.co[1] += d[k]
            kp.handle_left[1] += d[k]
            kp.handle_right[1] += d[k]
        for k in range(3):
            fcs[k].update()
    a0 = ankle(f0)
    total = {}

    def rolled(u):
        """The ankle (forward, up) as the foot rolls over the stance's anchor: the heel comes up over the ball. (Held at
        the strike's height all through, the rising heel drove the toe 3-4 cm into the stone.)"""
        return _ankle_from(G["xtd"] - G["D"] * u, _pw(G["af"], u), 0.0)
    r0 = rolled(0.0)
    for f in range(f0, f1 + 1):
        r = rolled(min(1.0, S * OBST_CADENCE / FPS * (f - f0) / G["D"]))
        tgt = Vector((a0.x, a0.y + r[0] - r0[0], h + r[1] - r0[1]))
        acc = Vector((0.0, 0.0, 0.0))
        for _ in range(3):
            err = tgt - ankle(f)
            Rr = (rig.matrix_world @ pb["root"].matrix).to_3x3().normalized()
            d = hips_loc(*(Rr.inverted() @ err))
            shift(f, d)
            acc += d
        total[f] = acc
    # Eased in and out, the way out over `ramp_out` frames, and the whole correction smoothed (σ `smooth`
    # frames): it grows through the stance as the body turns and drops over the foot, and let go linearly
    # over two frames the hips reversed in one (the cut's hips jumped 13-17 cm/frame² just after the plant
    # at the 5x tier). Smoothed, the planted ankle is held to within a few cm in the clip; the runtime's
    # pins hold it through the plant (Runner.stanceLock).
    ro = ramp_out or ramp
    want = {f: total[f] for f in total}
    for i in range(1, ramp + 1):
        want[f0 - i] = total[f0] * ease(1.0 - i / (ramp + 1))
    for i in range(1, ro + 1):
        want[f1 + i] = total[f1] * ease(1.0 - i / (ro + 1))
    if smooth:
        fs = sorted(want)
        zero = Vector((0.0, 0.0, 0.0))
        sm = {}
        for f in fs:
            acc, wsum = Vector((0.0, 0.0, 0.0)), 0.0
            for g in range(f - 3, f + 4):
                w = math.exp(-0.5 * ((g - f) / smooth) ** 2)
                acc += want.get(g, zero) * w
                wsum += w
            sm[f] = acc / wsum
        want = sm
    for f, v in want.items():
        shift(f, v - total.get(f, Vector((0.0, 0.0, 0.0))))


def obstacle_clips():
    """Moves over, under and around the course, authored at run pace (5 m/s); each starts on a left strike
    (gait phase 0) and hands back to the gait at the phase noted (runner.ts OBSTACLES)."""
    # ---------------------------------------------------------- jump_log: a running hurdle stride over the trunk
    # (log_fallen_0: Ø 0.84 m, top ~0.8 m). Off the left foot; the right leg reaches over nearly straight,
    # heel leading, the trunk dips toward it and the left arm reaches along it while the right swings
    # back; the left (trail) leg folds and comes over high and out to the side, then pulls through to
    # become the next stride. The right foot takes the landing and he is straight back into the run.
    # (Anim round 9: every part on its own clock (tracks), over real gravity. It was five poses eased one to the next:
    # no give before the push, one hurdle pose held for 12 frames in the air, a landing the trunk and arms
    # took no notice of.) He sinks into the last stance and drives up out of it; the lead knee comes up bent
    # and opens over the trunk, the trail leg stays behind on the push and then comes round; the chest folds
    # after the knee and opens again on the way down; the lead arm reaches, then sweeps down and out, the
    # other rides up behind for balance; and he lands into a deep stance, ankle, knee, hips, then spine and head.
    new_action("jump_log" + SFX)
    c = OBST_CADENCE / FPS
    # The landing's stance: the stride's own, met with the knee already soft, deeper, the heel down longer, and
    # the knee still bent as he leaves it.
    af = OG["af"]
    soak = dict(OG, knee=(OG["knee"][0] + 0.24, OG["knee"][1] + 0.3, 0.5),
                af=[af[0], (0.3, 0.5 * af[1][1]), (0.52, 0.8 * af[2][1]), (0.76, 1.05 * af[3][1]), af[4]])
    off = int(1 + OG["ts"] / c)  # the last frame the push-off foot is on the stone

    def gait_at(fr):
        """The run under the move: the take-off's left stance from frame 1, the landing's right from JL_LAND."""
        if fr < 0.5 * JL_LAND:
            ph, wl = (fr - 1) * c, 0.0
        else:
            ph, wl = 0.5 + (fr - JL_LAND) * c, 1.0 - ease((fr - JL_LAND) / 9.0)
        P, x = loco(ph % 1.0, OG)
        z = gait_root(ph % 1.0, OG)
        if wl > 0:
            P1, x1 = loco(ph % 1.0, soak)
            P, x, z = lerp_pose(P, P1, wl), x + (x1 - x) * wl, z + (gait_root(ph % 1.0, soak) - z) * wl
        return P, x, z

    zl = gait_at(JL_LAND)[2]
    apex = 0.5 * (6 + JL_LAND)
    fall = 0.5 * 1.12 * G_ACC / FPS ** 2  # (a touch over gravity: the height the log asks for, in the flight it has)

    def height(fr):
        if fr >= JL_LAND + 5:
            return gait_at(fr)[2]
        if fr >= JL_LAND:  # (the fall is taken up over two frames and more, on the way down to the deepest knee)
            up = gait_at(JL_LAND + 5)[2]
            return _hermite([(JL_LAND, [zl], [-0.058]), (JL_LAND + 1.9, [zl - 0.056], [0.0]),
                             (JL_LAND + 5, [up], [gait_at(JL_LAND + 6)[2] - up])], fr)[0]
        if fr >= 7:
            return zl + fall * ((JL_LAND - apex) ** 2 - (fr - apex) ** 2)
        if fr <= 2:  # (in on the stride as it runs, its first two frames)
            return gait_at(fr)[2]
        z2, slope = gait_at(2)[2], 0.5 * (gait_at(3)[2] - gait_at(1)[2])
        low = gait_root(MID_U * OG["ts"], OG) - 0.028
        return _hermite([(2, [z2], [slope]), (3.4, [low], [0.0]), (7, [height(7)], [2 * fall * (apex - 7)])], fr)[0]

    J = {
        "lean": [(1, 0.32), (3, 0.24), (5.5, 0.3), (9, 0.5), (14, 0.82), (17, 0.76), (21, 0.42), (24, 0.36), (27.5, 0.54), (31, 0.42), (34, 0.32)],
        "look": [(1, 0.2), (4, 0.22), (9, 0.5), (15, 0.72), (18, 0.62), (22, 0.32), (25, 0.36), (28, 0.44), (34, 0.24)],
        "hp": [(1, 0.18), (5.5, 0.1), (12, 0.24), (19, 0.2), (24, 0.16), (26.5, 0.24), (34, 0.18)],
        "yaw": [(1, -0.1), (6, 0.1), (13, 0.2), (19, 0.08), (24, -0.02), (34, 0.0)],
        "hyaw": [(1, 0.12), (5, -0.02), (12, -0.2), (18, 0.0), (23, 0.08), (34, 0.05)],
        "roll": [(1, 0.0), (6, -0.05), (15, 0.08), (22, -0.03), (26, 0.04), (34, 0.0)],
        "hroll": [(1, 0.0), (7, 0.06), (15, -0.12), (22, 0.0), (34, 0.0)],
        "head_yaw": [(1, 0.0), (14, 0.03), (34, 0.0)],
        # The lead (right) leg: the knee drives up bent, opens over the top, heel first, and reaches down.
        "legR.hip": [(6.5, 1.58), (8.5, 1.93), (11, 2.03), (14, 1.88), (18, 1.36), (21, 0.92)],
        "legR.knee": [(6.5, 1.74), (8.5, 1.5), (11, 0.95), (14, 0.34), (16.5, 0.2), (20, 0.36)],
        "legR.ankle": [(6, 0.0), (12, -0.24), (17, -0.1), (21, -0.05)],
        "legR.toe": [(7, 0.0), (21, 0.0)],
        "legR.out": [(7, 0.07), (13, 0.02), (21, 0.05)],
        "legR.yaw": [(7, 0.0), (21, 0.0)],
        # The trail (left) leg: long behind on the push, the heel folding up late, the knee round at the side, then through.
        "legL.hip": [(6, -0.52), (8, -0.4), (11, -0.02), (14, 0.42), (17, 0.88), (20, 1.08), (23.5, 0.92)],
        "legL.knee": [(6, 0.34), (8, 0.95), (11, 1.85), (14, 2.24), (18, 2.2), (21, 2.02), (25, 1.86)],
        "legL.ankle": [(6.5, 0.78), (9.5, 0.55), (14, 0.0), (20, 0.1), (25, 0.12)],
        "legL.toe": [(6.5, 0.4), (9.5, 0.1), (25, 0.0)],
        "legL.out": [(7, 0.1), (11, 0.5), (14.5, 1.06), (17, 0.95), (21, 0.36), (25, 0.12)],
        "legL.yaw": [(7, 0.0), (14.5, -0.3), (22, -0.05), (25, 0.0)],
        # The lead arm drives up with the knee, reaches along it, and sweeps down and out round the trail knee.
        "armL.fwd": [(1, -0.6), (3, 0.3), (5, 0.95), (9, 1.62), (12, 1.6), (16, 1.12), (20, 0.62), (23, 0.5), (25.5, 0.62), (29, -0.3), (34, -1.0)],
        "armL.elbow": [(1, 1.0), (4, 1.5), (7, 1.55), (12, 0.8), (15, 0.5), (18, 0.62), (22, 1.05), (26, 1.35), (34, 1.0)],
        "armL.out": [(1, 0.2), (8, 0.1), (13, 0.12), (19, 0.42), (23, 0.36), (28, 0.22), (34, 0.18)],
        "armL.wrist": [(1, 0.0), (8, -0.15), (14, 0.2), (20, -0.2), (26, 0.1), (34, 0.0)],
        "armL.curl": [(1, 0.6), (13, 0.25), (24, 0.5), (34, 0.6)],
        "armL.shrug": [(1, 0.0), (9, -0.08), (16, 0.04), (25, 0.06), (34, 0.0)],
        "armR.fwd": [(1, 0.3), (3, -0.6), (5, -0.95), (8, -1.06), (11, -1.0), (15, -0.72), (19, -0.42), (23, -0.62), (26, -0.8), (30, 0.1), (34, 0.7)],
        "armR.elbow": [(1, 1.7), (4, 1.15), (9, 0.8), (14, 1.05), (19, 1.3), (23, 0.95), (26, 0.8), (31, 1.5), (34, 1.9)],
        "armR.out": [(1, 0.18), (7, 0.26), (14, 0.62), (19, 0.66), (24, 0.36), (30, 0.2), (34, 0.17)],
        "armR.wrist": [(1, 0.0), (8, 0.2), (15, -0.15), (22, 0.15), (28, -0.05), (34, 0.0)],
        "armR.curl": [(1, 0.6), (13, 0.3), (24, 0.5), (34, 0.6)],
    }
    trunk = ("hips", "spine", "chest", "neck", "head")
    for s_, ins, outs in (("R", (1, 2, 3, 4), (23, 24)), ("L", (), (28, 29))):
        for f in ins + outs:
            leg_knots(J, s_, f, gait_at(f)[0])
    # The push-off leg from the stance's last two solves (the pelvis as keyed).
    keyed = {}
    for fr in range(1, JL_END + 1):
        P, x, _ = gait_at(fr)
        z = height(fr)
        w = min(ease((fr - 2) / 3.5), 1.0 - ease((fr - 27) / 6.0))  # the upper body's own acting, over the gait
        if fr == off + 1:
            for f in (off - 1, off):
                leg_knots(J, "L", f, keyed[f][0])
        Q = tracks(J, fr)
        h0 = P["hips"]
        wa = min(ease((fr - 1) / 6.0), 1.0 - ease((fr - 27) / 6.0))  # (the arms from the first frame, over longer)
        for b, v in Q.items():
            if b in trunk:
                P[b] = lerp_pose({b: P[b]}, {b: v}, w)[b]
            elif not b.startswith(("thigh", "shin", "foot", "toe")):
                P[b] = lerp_pose({b: P.get(b, (0.0, 0.0, 0.0))}, {b: v}, wa)[b]
        for s_ in "LR":
            rehang(P, s_, h0)
        air_ = {"L": off < fr < 28, "R": 4 < fr < JL_LAND}
        for s_ in "LR":
            if air_[s_]:
                P.update({b: Q[b] for b in (f"thigh.{s_}", f"shin.{s_}", f"foot.{s_}", f"toe.{s_}")})
        if fr <= off:
            bear(P, "L", fr, 1, z, OG)
        elif JL_LAND <= fr <= JL_LAND + OG["ts"] / c:
            bear(P, "R", fr, JL_LAND, z, soak)
            if fr == JL_LAND:  # (the foot already coming down flat as he strikes)
                P1 = dict(P)
                bear(P1, "R", fr + 1, JL_LAND, height(fr + 1), soak)
                P["foot.R"] = lerp_pose({"f": P["foot.R"]}, {"f": P1["foot.R"]}, 0.4)["f"]
        xw = ease((fr - 4) / 3.0) * (1.0 - ease((fr - 21) / 3.0))  # (the stride's sway, let go of in the air)
        keyed[fr] = (P, x * (1.0 - xw), z)
    # (The foot starts to come down flat a frame before it strikes: all of it in the strike's frame was a slap.)
    P = keyed[JL_LAND - 1][0]
    P["foot.R"] = lerp_pose({"f": P["foot.R"]}, {"f": keyed[JL_LAND][0]["foot.R"]}, 0.25)["f"]
    off_stance(keyed, "R", JL_LAND + int(OG["ts"] / c))
    for fr, (P, x, z) in keyed.items():
        key(fr, P, z=z, x=x)

    # ---------------------------------------------------------- leap_gap: bound across a 1.5–3 m gap
    # (nominal 0.5 s flight; the runtime stretches the flight and its arc to the actual gap)
    # (Anim round 9: a bound, every part on its own clock. Both arms went up to a boxer's guard and stayed there for
    # ten frames over legs that hung, and he came down with them held out in front.) He sinks into the last
    # stance and drives off it, the right knee and the left arm up; in the air the legs cycle through, the right
    # reaching down and back, the left coming under him and out for the far stone, the arms wheeling against
    # them; and he lands into the deep stance, the chest folding over the knee a moment after it, the arms
    # thrown down and out, then gathered into the stride.
    new_action("leap_gap" + SFX)
    c = OBST_CADENCE / FPS
    off = int(1 + OG["ts"] / c)  # the last frame the push-off foot is on the stone
    LL = 22  # the landing
    zl = gait_root(0.0, OG_LAND)
    zt = zl + 0.06  # (already rising off the push when the runtime's flight begins, 2.5 frames after the toe-off)

    def gait_at(fr):
        """The run under the leap: the take-off's left stance from frame 1; the landing's from LL, deep, eased out by
        the run-out's next strike (the right, on frame 30: any later, a fifth of the deep stride's legs was still in that
        strike, and the foot met the stone 3.6 cm a game frame off the floor's pace at the 5x tier). The deep stance
        is its own solved gait (RUN_LAND: the run's contact and stride, deeper knees), so the planted foot stays
        planted as the stride eases from it into the run."""
        if fr < 0.5 * LL:
            ph, wl = (fr - 1) * c, 0.0
        else:
            ph, wl = (fr - LL) * c, 1.0 - ease((fr - LL) / (0.5 * (LEAP_END - LL)))
        P, x = loco(ph % 1.0, OG)
        z = gait_root(ph % 1.0, OG)
        if wl > 0:
            P1, x1 = loco(ph % 1.0, OG_LAND)
            P, x, z = lerp_pose(P, P1, wl), x + (x1 - x) * wl, z + (gait_root(ph % 1.0, OG_LAND) - z) * wl
        return P, x, z

    def arc(fr):  # (the runtime stretches the flight to the gap and adds the arc it needs: runner.ts leapFlight)
        u = (fr - 7) / float(LL - 7)
        return zt + (zl - zt) * u + 4 * 0.31 * u * (1 - u)

    def height(fr):
        if fr <= 2 or fr >= LL:
            return gait_at(fr)[2]
        if fr >= 7:
            return arc(fr)
        low = gait_root(MID_U * OG["ts"], OG) - 0.028
        return _hermite([(2, [gait_at(2)[2]], [0.5 * (gait_at(3)[2] - gait_at(1)[2])]), (3.5, [low], [0.0]), (7, [zt], [arc(8) - zt])], fr)[0]

    J = {
        "lean": [(1, 0.32), (4, 0.24), (7, 0.2), (11, 0.28), (15, 0.42), (19, 0.52), (22, 0.44), (25.5, 0.74), (30, 0.5), (37, 0.32)],
        "look": [(1, 0.2), (4, 0.2), (8, 0.14), (13, 0.34), (18, 0.56), (22, 0.4), (26.5, 0.58), (31, 0.4), (37, 0.24)],
        "hp": [(1, 0.18), (7, 0.1), (13, 0.16), (19, 0.24), (22, 0.2), (37, 0.2)],
        "yaw": [(1, -0.1), (5, 0.08), (9, 0.17), (13, 0.02), (18, -0.17), (22, -0.1), (26, 0.05), (37, 0.0)],
        "hyaw": [(1, 0.12), (5, -0.06), (9, -0.17), (13, -0.02), (18, 0.17), (22, 0.13), (37, 0.0)],
        "roll": [(1, 0.0), (8, -0.06), (17, 0.06), (24, -0.04), (37, 0.0)],
        "hroll": [(1, 0.0), (8, 0.06), (17, -0.05), (22, 0.0), (37, 0.0)],
        # The right leg: the knee driven up, then the foot reached down and swept back under him, folding behind.
        "legR.hip": [(6.5, 1.56), (8.5, 1.72), (11, 1.42), (14, 0.42), (16.5, -0.24), (18.5, -0.2)],
        "legR.knee": [(6.5, 1.72), (8.5, 1.45), (11, 0.95), (13.5, 0.75), (16.5, 1.1), (19, 1.62)],
        "legR.ankle": [(6, 0.0), (11, -0.1), (15, 0.3), (19, 0.45)],
        "legR.toe": [(7, 0.0), (19, 0.0)],
        "legR.out": [(7, 0.05), (13, 0.07), (19, 0.03)],
        "legR.yaw": [(7, 0.0), (19, 0.0)],
        # The left: long behind on the push, the heel up late, the knee through and high, then opening for the landing.
        "legL.hip": [(7, -0.56), (9, -0.4), (12, 0.3), (15, 1.05), (17.5, 1.32), (19.5, 1.12)],
        "legL.knee": [(7, 0.42), (9, 1.05), (12, 1.85), (15, 1.72), (17.5, 1.12), (19.5, 0.62)],
        "legL.ankle": [(7, 0.76), (10, 0.5), (14, 0.05), (18, -0.16)],
        "legL.toe": [(7, 0.35), (10, 0.08), (18, 0.0)],
        "legL.out": [(7, 0.05), (12, 0.12), (18, 0.05)],
        "legL.yaw": [(7, 0.0), (18, 0.0)],
        # The arms wheel against the legs: the left up with the right knee, over and down; the right round behind and
        # up for the left; both thrown down and out by the landing.
        "armL.fwd": [(1, -0.6), (3, 0.3), (5, 0.95), (8, 1.85), (10.5, 2.05), (13.5, 1.6), (17, 0.55), (20, -0.15), (22.5, -0.3), (25, 0.05), (29, 0.5), (37, -0.2)],
        "armL.elbow": [(1, 1.0), (4, 1.45), (8, 1.2), (11, 0.72), (15, 0.5), (19, 0.72), (23, 0.85), (27, 1.35), (37, 1.4)],
        "armL.out": [(1, 0.2), (7, 0.18), (11, 0.4), (16, 0.72), (20, 0.62), (24, 0.52), (29, 0.24), (37, 0.18)],
        "armL.wrist": [(1, 0.0), (7, -0.2), (13, 0.2), (19, 0.1), (24, -0.25), (30, 0.05), (37, 0.0)],
        "armL.curl": [(1, 0.6), (11, 0.28), (21, 0.3), (30, 0.6), (37, 0.6)],
        "armL.shrug": [(1, 0.0), (10, 0.1), (17, 0.02), (24.5, 0.1), (31, 0.0), (37, 0.0)],
        "armR.fwd": [(1, 0.3), (3, -0.6), (5, -0.95), (8, -0.9), (11, -0.35), (14, 0.65), (17, 1.5), (19.5, 1.7), (22, 1.25), (25, 0.4), (28.5, -0.55), (32, -0.8), (37, 0.0)],
        "armR.elbow": [(1, 1.7), (4, 1.15), (8, 0.7), (12, 0.62), (16, 0.85), (19, 0.8), (22, 0.6), (26, 0.95), (31, 1.05), (37, 1.4)],
        "armR.out": [(1, 0.18), (6, 0.34), (10, 0.74), (14, 0.66), (18, 0.32), (22, 0.36), (25, 0.46), (30, 0.26), (37, 0.17)],
        "armR.wrist": [(1, 0.0), (8, 0.2), (14, -0.2), (19, 0.15), (24, -0.25), (30, 0.05), (37, 0.0)],
        "armR.curl": [(1, 0.6), (12, 0.3), (22, 0.3), (30, 0.6), (37, 0.6)],
        "armR.shrug": [(1, 0.0), (10, 0.02), (18, 0.1), (24.5, 0.1), (31, 0.0), (37, 0.0)],
    }
    for s_, ins in (("R", (1, 2, 3, 4)), ("L", ())):
        for f in ins + (LL - 1, LL):
            leg_knots(J, s_, f, gait_at(f)[0])
    trunk = ("spine", "chest", "neck", "head")
    keyed = {}
    for fr in range(1, LEAP_END + 1):
        P, x, _ = gait_at(fr)
        z = height(fr)
        if fr == off + 1:
            for f in (off - 1, off):
                leg_knots(J, "L", f, keyed[f][0])
        Q = tracks(J, fr)
        h0 = P["hips"]
        # (The pelvis is the stride's own from the landing on: its legs are solved from it.)
        P["hips"] = lerp_pose({"h": h0}, {"h": Q["hips"]}, min(ease((fr - 2) / 3.5), 1.0 - ease((fr - 18) / 4.0)))["h"]
        w = min(ease((fr - 2) / 3.5), 1.0 - ease((fr - 27) / 9.0))
        wa = min(ease((fr - 1) / 6.0), 1.0 - ease((fr - 26) / 8.0))
        for b, v in Q.items():
            if b != "hips" and not b.startswith(("thigh", "shin", "foot", "toe")):
                P[b] = lerp_pose({b: P.get(b, (0.0, 0.0, 0.0))}, {b: v}, w if b in trunk else wa)[b]
        for s_ in "LR":
            rehang(P, s_, h0)
            if (off if s_ == "L" else 4) < fr < LL:
                P.update({b: Q[b] for b in (f"thigh.{s_}", f"shin.{s_}", f"foot.{s_}", f"toe.{s_}")})
        if fr <= off:
            bear(P, "L", fr, 1, z, OG)
        xw = ease((fr - 4) / 3.0) * (1.0 - ease((fr - 19) / 3.0))
        keyed[fr] = (P, x * (1.0 - xw), z)
    off_stance(keyed, "L", LL + int(OG["ts"] / c))
    # (The landing foot already turning as it strikes: held to the strike's angle, the knee's give and the foot coming
    # flat fell into one frame at the top tier's rate, a snap.)
    P = keyed[LL][0]
    P["foot.L"] = lerp_pose({"f": P["foot.L"]}, {"f": keyed[LL + 1][0]["foot.L"]}, 0.45)["f"]
    for fr, (P, x, z) in keyed.items():
        key(fr, P, z=z, x=x)

    # ---------------------------------------------------------- slide: under a low beam (head ≤ ~1.0 m), up running
    new_action("slide" + SFX)
    # (The run-up is 8 frames, not 4: the drop comes as the lead (left) leg is already swinging through,
    # off the right foot's strike. Out of the left foot's stance it had to reach ~1 m forward in two
    # frames, and at the top tier's rate the foot jumped 75 cm in one.)
    run_up(8)
    # The drop over 7 frames into the first lying key (slide_drop). (Two keys between the stride and the
    # lying pose, frames 9 and 10, put the right leg's whole tuck and the left leg's swing through in one
    # authored frame: 53 cm of foot, a 54 cm jump in a game frame at the top tier.)
    slide_drop()
    dt = SLIDE_LIE - 13  # the lying stretch and the rise, later by the drop's two extra frames
    # (Keyed every frame and never still: on three near-identical keys he slid along as a statue for 7 frames.)
    for fr in range(SLIDE_LIE, 23 + dt):
        P = slide_lie(fr)
        zg = gait_root((fr - 1) * OBST_CADENCE / FPS, OG)
        key(fr, P, z=zg + (SLIDE_Z - zg) * slide_sink(fr))
    # Up (anim round 9): the lead (left) heel comes down onto the stone on SL_STRIKE and is the stride's own
    # left stance from there, solved on the floor (slide_stance: the anchor going back at the floor's pace)
    # while the hips rise over it, the chest driving forward and the right arm with it; the left foot leaves
    # the stone on the gait's toe-off and the right leg, folded under him, swings through to the run's right
    # strike. Keyed every frame on the tier's gait (OG) from the strike's phase, so the clip ends on the gait
    # at SL_TO (runner.ts OBSTACLES.slide.to). (The rise was keyed as poses: the heel touched down, slowed,
    # then hovered forward a few cm over the stone for 4 frames, 20-26 cm a frame against the floor at the
    # sprint's tier, and planted again for the gait's own stance: the heel slide as he rose, beam5.)
    UP = {}
    torso(UP, lean=0.55, look=0.45, hp=0.2)
    arm(UP, "R", fwd=0.9, elbow=1.2, out=0.25, curl=1.0)
    arm(UP, "L", fwd=-0.4, elbow=1.1, out=0.3, curl=1.0)
    c = OBST_CADENCE / FPS
    t_off = SL_STRIKE + OG["ts"] / c  # the left toe-off (frames)
    f_up = 22 + dt  # the trunk starts up off the stone
    f_fold = SL_STRIKE - 5  # the lead leg starts to draw in, the knee folding, the heel coming down
    trunk = ("hips", "spine", "chest", "neck", "head")

    def hips_z(fr, zg):
        # Up off the stone to the gait's height by just after the toe-off (the push), eased in from a couple
        # of frames before the trunk comes up (the legs draw in and take the weight first).
        return SLIDE_Z + (zg - SLIDE_Z) * ease((fr - (f_up - 1.5)) / (t_off + 1.0 - (f_up - 1.5)))

    def lstance(fr, P, z):
        return slide_stance("L", fr, z, -P["hips"][0], P["hips"][1], P["hips"][2], G=OG, fs=SL_STRIKE)
    lbones = ("thigh.L", "shin.L", "foot.L", "toe.L")
    frames = {}
    for fr in range(f_fold, SL_END + 4):
        lie_f = slide_lie(min(fr, 22 + dt))
        ph = ((fr - SL_STRIKE) * c) % 1.0
        G, xg = loco(ph, OG)
        zg = gait_root(ph, OG)
        P = {}
        for nm in set(G) | set(lie_f):
            b, sd = (nm.split(".") + [""])[:2]
            lie, gait = lie_f.get(nm, (0.0, 0.0, 0.0)), G.get(nm, (0.0, 0.0, 0.0))
            if b in trunk or b in ("shoulder", "upper_arm", "forearm", "hand", "fingers"):
                # the trunk comes forward off the stone (UP), the right arm driving, then into the gait's carriage
                v = lerp_pose({nm: lie}, {nm: UP.get(nm, gait)}, ease((fr - (f_up - 1)) / 4.0))[nm]
                # (The arms take the stride's own swing up from the strike: held forward past it, the right arm met
                # a stride that already had it going back, and jumped 37° at the hand-back at 20x.)
                P[nm] = lerp_pose({nm: v}, {nm: gait}, ease((fr - SL_STRIKE) / 5.5) if b in trunk else ease((fr - (SL_STRIKE - 1.5)) / 4.5))[nm]
            elif sd == "R":
                # the folded right leg swings through under him into the gait's swing
                P[nm] = lerp_pose({nm: lie}, {nm: gait}, ease((fr - f_up) / 6.0))[nm]
            else:
                P[nm] = gait
        z = hips_z(fr, zg)
        if SL_STRIKE <= fr <= t_off + 1:
            P.update(lstance(fr, P, z))  # (one past the toe-off: the swing's start takes its velocity from it)
        frames[fr] = (P, z, xg * ease((fr - SL_STRIKE) / 6.0), G, lie_f)

    # The lead leg comes down from the lying pose (still, the leg out long) into the strike's solve, arriving
    # with the stance's own motion (the foot already going back with the floor): Hermite through the leg's
    # world-frame flexion (so the pelvis coming up does not swing it) and its joints.
    def vec(P, H=None):
        H = P["hips"] if H is None else H
        return [-P["thigh.L"][0] + H[0]] + [P[b][0] for b in lbones[1:]]

    def put(P, v):
        P["thigh.L"] = (-(v[0] - P["hips"][0]),) + tuple(P["thigh.L"][1:])
        for i, b in enumerate(lbones[1:]):
            P[b] = (v[1 + i],) + tuple(P[b][1:])
    v0 = vec(frames[f_fold][4], frames[f_fold][0]["hips"])
    vs, vn = vec(frames[SL_STRIKE][0]), vec(frames[SL_STRIKE + 1][0])
    pts = [(f_fold, v0, [0.0] * 4), (SL_STRIKE, vs, [y - x for x, y in zip(vs, vn)])]
    for fr in range(f_fold, SL_STRIKE):
        P, _, _, _, lie_f = frames[fr]
        w = ease((fr - f_fold) / float(SL_STRIKE - f_fold))
        for nm in lbones:  # (the side and twist components eased; the flexion below)
            P[nm] = lerp_pose({nm: lie_f[nm]}, {nm: frames[SL_STRIKE][0][nm]}, w)[nm]
        put(P, _hermite(pts, fr))
    # Off the stone: from the stance's last solve into the gait's swing, Hermite again (out at the push's
    # speed, into the gait's own swing three frames on).
    fo = int(math.floor(t_off))
    va, vb = vec(frames[fo][0]), vec(frames[fo - 1][0])
    ve = vec(frames[fo + 3][3], frames[fo + 3][0]["hips"])
    vf = vec(frames[fo + 4][3], frames[fo + 4][0]["hips"])
    pts = [(fo, va, [x - y for x, y in zip(va, vb)]), (fo + 3, ve, [y - x for x, y in zip(ve, vf)])]
    for fr in range(fo + 1, fo + 3):
        P, _, _, G, _ = frames[fr]
        w = ease((fr - fo) / 3.0)
        for nm in lbones:
            P[nm] = lerp_pose({nm: P[nm]}, {nm: G[nm]}, w)[nm]
        put(P, _hermite(pts, fr))
    for fr in range(fo + 3, SL_END + 1):
        P, _, _, G, _ = frames[fr]
        for nm in lbones:
            P[nm] = G[nm]
    for fr in range(f_fold, SL_END + 1):
        P, z, x, _, _ = frames[fr]
        key(fr, P, z=z, x=x)

    # ---------------------------------------------------------- vault: a one-hand speed vault over the toppled pillar
    # (pillar_topple_0: Ø 0.95 m, top ~0.93 m). Off the left foot, the right hand plants on top; the body
    # leans out over it while both legs swing round to the left, near level, knees soft; the hand stays
    # put as he passes over it (it slides back with the floor), then shoves off; the left foot lands.
    new_action("vault" + SFX)
    run_up(2)
    T = {}
    torso(T, lean=0.55, look=0.45, hp=0.2, yaw=-0.1)
    leg(T, "L", hip=-0.42, knee=0.32, ankle=0.72, toe=0.5)
    leg(T, "R", hip=1.75, knee=2.0, ankle=-0.1)  # (the knee still folding: at 2.15 it stopped dead on the take-off, 17° to 4° a frame)
    arm(T, "R", fwd=VA[0], elbow=0.25, out=0.12, wrist=-0.9, curl=0.25)
    arm(T, "L", fwd=0.5, elbow=1.0, out=0.45, curl=0.4)
    # ... half-way there at the take-off from where the stride had it (all of it in 2 frames was a snap).
    G6, _ = loco(5 * OBST_CADENCE / FPS, OG)
    for b in ("shoulder.L", "upper_arm.L", "forearm.L", "hand.L"):
        T[b] = lerp_pose({b: G6.get(b, (0.0, 0.0, 0.0))}, {b: T.get(b, (0.0, 0.0, 0.0))}, 0.5)[b]
    zt = solve_root(T) + 0.05  # (already rising, the push-off foot just off the stone)
    # (Anim round 9: he sinks into the last stance and drives up off a leg that opens behind him, reaching for the
    # stone as he goes; he had drifted into it at the stride's height with the push-off leg folding at once.)
    # (The support arm reaches from frame 3, over three frames: from the stride's swing to the reach in two, 117°, it
    # turned ~60° a frame, at the top tier's rate near a flip.)
    c = OBST_CADENCE / FPS
    off = int(1 + OG["ts"] / c)  # the last frame the push-off foot is on the stone
    G = {fr: loco((fr - 1) * c, OG) for fr in range(1, 7)}
    zg = {fr: gait_root((fr - 1) * c, OG) for fr in range(1, 5)}
    low = gait_root(MID_U * OG["ts"], OG) - 0.025
    rise = 4 * V_H / (V_LAND - 6)
    K, legs_ = {}, {}
    for f in (1, 2, 3, 4):
        leg_knots(K, "R", f, G[f][0])
    leg_knots(K, "R", 6, T)
    leg_knots(K, "L", 6, T)
    for fr in range(3, 6):
        P = dict(G[fr][0])
        z = _hermite([(2, [zg[2]], [0.5 * (zg[3] - zg[1])]), (3.4, [low], [0.0]), (6, [zt], [rise])], fr)[0]
        h0 = P["hips"]
        w = ease((fr - 2) / 4.0)
        up = [b for b in set(P) | set(T) if not b.startswith(("thigh", "shin", "foot", "toe"))]
        P = {**P, **slerp_bones(P, P, T, w, [b for b in up if not b.endswith(".R")]),}
        P = slerp_bones(P, P, T, (fr - 2) / 4.0, [b for b in up if b.endswith(".R")])
        for s_ in "LR":
            rehang(P, s_, h0)
        if fr <= off:
            bear(P, "L", fr, 1, z, OG)
            legs_[fr] = P
            if fr == off:
                Pm = legs_.get(fr - 1)
                if Pm is None:  # (the dash's: off the stone on frame 3)
                    Pm = dict(G[2][0])
                leg_knots(K, "L", fr - 1, Pm)
                leg_knots(K, "L", fr, P)
        Q = tracks(dict(K, hp=[(1, -P["hips"][0])]), fr)
        for s_ in "LR":
            if s_ == "R" and fr > 4 or s_ == "L" and fr > off:
                P.update({b: Q[b] for b in (f"thigh.{s_}", f"shin.{s_}", f"foot.{s_}", f"toe.{s_}")})
        key(fr, P, z=z, x=G[fr][1] * (1.0 - ease((fr - 2) / 4.0)))
    # The push-off leg folds heel to seat at once, so it comes over the near face high.
    T2 = dict(T)
    torso(T2, lean=0.7, look=0.55, hp=0.2, yaw=0.0, hyaw=0.3, roll=-0.15)
    leg(T2, "L", hip=0.9, knee=1.95, ankle=-0.05, yaw=VY * 0.55 * VT)  # (the ankle on its way to the plant's, not there and stopped)
    leg(T2, "R", hip=2.05, knee=2.45, ankle=-0.45, yaw=VY * 0.7 * VT)
    standing_turned(T2, -VY * 0.6 * (1 - VT))
    arm(T2, "R", fwd=0.95, elbow=0.1, out=0.1, wrist=-1.1, curl=0.2)
    # (The free arm keeps travelling out toward its balance pose: held at the take-off pose, it swung in
    # ~26°/frame and stopped dead.)
    arm(T2, "L", fwd=0.6, elbow=0.85, out=0.65, curl=0.38)
    # Plant (u 0.2 → 0.72): the arm sweeps from ahead of the shoulder to behind it as he passes over the
    # hand (world angle ≈ fwd − trunk pitch), so the palm keeps its place on the stone.
    P1 = {}
    torso(P1, lean=1.1, look=0.75, hp=0.2, yaw=0.0, hyaw=0.3, roll=0.3, hroll=-0.2)
    leg(P1, "L", hip=VL[0], knee=0.9, ankle=-0.25, yaw=VY * 1.05 * VT)
    leg(P1, "R", hip=VL[0] + 0.1, knee=1.1, ankle=-0.45, yaw=VY * VT)
    standing_turned(P1, -VY * 1.02 * (1 - VT))
    arm(P1, "R", fwd=VA[1], elbow=0.05, out=0.08, wrist=-1.2, curl=0.15)
    arm(P1, "L", fwd=0.7, elbow=0.7, out=0.9, curl=0.35)
    P2 = {}
    torso(P2, lean=1.15, look=0.75, hp=0.2, yaw=0.0, hyaw=0.4, roll=0.4, hroll=-0.3)
    leg(P2, "L", hip=VL[1], knee=0.2, ankle=-0.25, yaw=VY * VT)
    leg(P2, "R", hip=VL[1] - 0.05, knee=0.2, ankle=-0.25, yaw=VY * VT)
    standing_turned(P2, -VY * (1 - VT))
    arm(P2, "R", fwd=VA[2], elbow=0.0, out=0.1, wrist=-1.35, curl=0.15)
    arm(P2, "L", fwd=0.9, elbow=0.4, out=1.3, curl=0.35)
    P3 = {}
    torso(P3, lean=1.0, look=0.7, hp=0.2, yaw=0.0, hyaw=0.3, roll=0.3, hroll=-0.2)
    leg(P3, "L", hip=VL[2], knee=0.3, ankle=-0.2, yaw=VY * 0.6 * VT)
    leg(P3, "R", hip=VL[2] - 0.1, knee=0.9, ankle=-0.15, yaw=VY * 0.6 * VT)
    standing_turned(P3, -VY * 0.6 * (1 - VT))
    arm(P3, "R", fwd=VA[3], elbow=0.05, out=0.15, wrist=-1.1, curl=0.2)
    arm(P3, "L", fwd=0.9, elbow=0.5, out=1.1, curl=0.35)
    # Shove off: the hand leaves the stone, the left leg reaches down for the floor.
    P4 = {}
    torso(P4, lean=0.45, look=0.45, hp=0.15, yaw=0.05, hyaw=0.45, roll=-0.05)
    leg(P4, "L", hip=1.0, knee=0.25, ankle=-0.1)
    leg(P4, "R", hip=1.3, knee=1.4, ankle=0.0)
    arm(P4, "R", fwd=VA[4], elbow=0.4, out=0.25, wrist=-0.6, curl=0.35)
    arm(P4, "L", fwd=0.7, elbow=0.7, out=0.8, curl=0.4)
    # The landing (anim round 9): the left foot down on the stride's strike, the knee soft and giving deep, the chest
    # folding over it, the right knee already up in front for the next step; the shoving arm still behind him and
    # the free one out ahead, where the stride has them. (He had come down standing, on a straight leg, his arms
    # at his sides.)
    af = OG["af"]
    soak = dict(OG, knee=(OG["knee"][0] + 0.2, OG["knee"][1] + 0.24, 0.45),
                af=[af[0], (0.3, 0.5 * af[1][1]), (0.52, 0.8 * af[2][1]), (0.76, 1.05 * af[3][1]), af[4]])
    V_END = V_LAND + 8
    fs = V_END - 0.5 / c  # the strike (a third of a frame after V_LAND)

    def gait_at(fr):
        ph, wl = (fr - fs) * c % 1.0, 1.0 - ease((fr - V_LAND) / 7.0)
        P, x = loco(ph, OG)
        P1, x1 = loco(ph, soak)
        z = gait_root(ph, OG)
        return lerp_pose(P, P1, wl), x + (x1 - x) * wl, z + (gait_root(ph, soak) - z) * wl

    J = {
        "lean": [(24, 0.42), (27, 0.68), (32, 0.36)], "look": [(24, 0.42), (28, 0.52), (32, 0.26)],
        "hp": [(24, 0.18), (32, 0.18)], "yaw": [(24, 0.0), (28, 0.05), (32, 0.0)], "roll": [(24, 0.0), (32, 0.0)],
        "legR.hip": [(24, 0.95)], "legR.knee": [(24, 1.5), (25.5, 1.72)], "legR.ankle": [(24, 0.12), (25.5, 0.1)],
        "legR.out": [(24, 0.05), (25.5, 0.04)],
        "armR.fwd": [(24, -0.76), (27, -0.85), (32, 0.0)], "armR.elbow": [(24, 0.9), (27, 1.0), (32, 1.4)],
        "armR.out": [(24, 0.36), (32, 0.2)], "armR.wrist": [(24, -0.2), (27, 0.1), (32, 0.0)], "armR.curl": [(24, 0.4), (32, 0.6)],
        "armL.fwd": [(24, 0.62), (26, 0.6), (28.5, 0.85), (32, 0.0)], "armL.elbow": [(24, 0.85), (28, 1.5), (32, 1.4)],
        "armL.out": [(24, 0.62), (28, 0.3), (32, 0.18)], "armL.wrist": [(24, 0.1), (26.5, -0.2), (32, 0.0)], "armL.curl": [(24, 0.4), (32, 0.6)],
        "armL.shrug": [(24, 0.0), (26, 0.1), (32, 0.0)],
    }
    for f in (28, 29):
        leg_knots(J, "R", f, gait_at(f)[0])
    keyed = {}
    for fr in range(V_LAND, V_END + 1):
        P, x, z = gait_at(fr)
        h0 = P["hips"]
        Q = tracks(J, fr)
        w = 1.0 - ease((fr - V_LAND - 2) / 6.0)
        for b_, v in Q.items():
            if b_ != "hips" and not b_.startswith(("thigh", "shin", "foot", "toe")):
                P[b_] = lerp_pose({b_: P.get(b_, (0.0, 0.0, 0.0))}, {b_: v}, w)[b_]
        if fr < 28:
            P.update({b_: Q[b_] for b_ in ("thigh.R", "shin.R", "foot.R", "toe.R")})
        if fs < fr <= fs + OG["ts"] / c:
            bear(P, "L", fr, fs, z, soak)
        keyed[fr] = (P, x * ease((fr - V_LAND) / 3.0), z)
    off_stance(keyed, "L", int(fs + OG["ts"] / c), 3)
    D, _, zl = keyed[V_LAND]
    D["foot.L"] = lerp_pose({"f": D["foot.L"]}, {"f": keyed[V_LAND + 1][0]["foot.L"]}, 0.5)["f"]
    # (The push-off leg folds over ~3 frames, not between two: 20° to 93° in one frame was a snap.)
    T1 = lerp_pose(T, T2, 0.35)
    leg(T1, "L", hip=0.1, knee=1.1, ankle=0.45, toe=0.25, yaw=VY * 0.2 * VT)
    # The swing up and round the hand, between the take-off's last pose and the plant's first: the thighs
    # lead (driven up off the push), the knees open after them, and the body turns over the hand last.
    # (The right, near the stone, keeps its heel tucked longest: unfolding with the left, its boot clipped
    # the pillar's near shoulder at the run's pace.)
    lead = {"thigh": 0.7, "shin": 0.3, "foot": 0.4, "toe": 0.4, "root": 0.45, "thigh.R": 0.9, "shin.R": 0.5}
    TB = {nm: lerp_pose({nm: T2.get(nm, (0.0, 0.0, 0.0))}, {nm: P1.get(nm, (0.0, 0.0, 0.0))}, lead.get(nm, lead.get(nm.split(".")[0], 0.5)))[nm]
          for nm in set(T2) | set(P1)}
    # Each pose on its frame (the flight is keyed 6 → V_LAND), the plant's from V_PLANT[0], and joined by
    # monotone cubics: the limbs keep moving through the poses (eased to rest on each, they lurched off
    # them again, the shins 27-32° in a frame).
    fr = (6, 7.5, 9, 10.5, V_PLANT[0], V_PLANT[0] + 3.36, V_PLANT[0] + 7.2, V_PLANT[0] + 9.76, V_LAND)
    poses = (T, T1, T2, TB, P1, P2, P3, P4, D)
    air(6, V_LAND, [((f - 6) / (V_LAND - 6), Q) for f, Q in zip(fr, poses)], zt, zl, V_H, smooth=True)
    for fr in range(V_LAND, V_END + 1):
        P, x, z = keyed[fr]
        key(fr, P, z=z, x=x)
    # The palm on the stone: through the plant the right wrist is held (IK, baked) on the pillar's top,
    # which slides back past him with the floor at run pace (5 m/s in clip time).
    apex = 0.5 * (5 / 30 + (V_LAND - 1) / 30)
    plant_hand("vault" + SFX, "R", V_PLANT[0], V_PLANT[1], lambda t: (-0.2, 5.0 * (apex - t), 0.93), ramp=3)

    # ---------------------------------------------------------- turn_cut_L / _R: plant the outside foot, cut 90°
    # (Anim round 7: with stride-tier copies too, keyed on the tier's gait (OG). On the run's stride alone the
    # cut's whole stride, its plant included, was the run's: at the sprint's and the dash's tiers the hand-in
    # and the hand-back crossed between two gaits, and the plant slid at the run's pace under the pins.)
    for side in "LR":
        sg = 1 if side == "L" else -1
        o = "R" if side == "L" else "L"
        new_action(f"turn_cut_{side}" + SFX)
        # A left cut plants the right foot (its strike is gait phase 0.5); a right cut the left (phase 0), so
        # the right cut starts half a cycle later (on a right strike) and both plant on frame 9.
        p0 = 0.0 if side == "L" else 0.5
        # Keyed every frame on the stride, which runs on underneath at the moves' cadence from CUT_IN before the
        # strike (the plant on frame 9) to CUT_TO at the end; the cut's own acting blends in and out over it.
        # (Anim round 9: the stride slowed to half its pace through the plant and was .05 of a cycle behind the
        # floor at the hand-back, where the legs jumped on to catch up; it now keeps pace, and is through the plant and
        # into the next step when it hands back.) He looks into the turn first, then the shoulders; the outside
        # leg takes him deep, the inside shoulder dropping; he drives out of it and comes upright into the stride.
        c = OBST_CADENCE / FPS
        sit = dict(OG, knee=(OG["knee"][0] + 0.1, OG["knee"][1] + 0.16, OG["knee"][2] + 0.05))

        def hat(fr, a, m, b):
            if fr <= a or fr >= b:
                return 0.0
            u = (fr - a) / (m - a) if fr <= m else (b - fr) / (b - m)
            return u * u * (3 - 2 * u)
        keyed = {}
        for fr in range(1, 20):
            ph = (p0 - CUT_IN + (fr - 1) * c) % 1.0
            P, x = loco(ph, OG)
            z = gait_root(ph, OG)
            wd = ease((fr - 2) / 5.0) * (1.0 - ease((fr - 12.5) / 4.0))
            if wd > 0:
                P1, x1 = loco(ph, sit)
                P, x, z = lerp_pose(P, P1, wd), x + (x1 - x) * wd, z + (gait_root(ph, sit) - z) * wd
            look, sh, tip = hat(fr, 2, 7.5, 15), hat(fr, 4, 11, 17), hat(fr, 3.5, 10.5, 17)
            nudge(P, "neck", dy=0.32 * look * sg)
            nudge(P, "head", dy=0.24 * look * sg)
            nudge(P, "spine", dx=-0.1 * tip, dy=0.08 * sg * sh, dz=0.06 * tip * sg)
            nudge(P, "chest", dx=-0.06 * tip, dy=0.17 * sg * sh, dz=0.07 * tip * sg)
            nudge(P, "neck", dx=0.1 * tip, dz=-0.08 * tip * sg)  # (the head stays level over the dropped shoulder)
            wa = hat(fr, 3, 9.5, 15.5)
            if wa > 0:
                # Arms for balance: the outside arm drives across, the inside one swings back and out.
                A = {}
                arm(A, side, fwd=-0.55, elbow=1.05, out=0.55, curl=0.7)
                arm(A, o, fwd=0.9, elbow=1.45, out=0.06, curl=0.8)
                for nm, v in A.items():
                    P[nm] = lerp_pose({nm: P.get(nm, (0.0, 0.0, 0.0))}, {nm: v}, 0.8 * wa)[nm]
            # (The bank into the cut: about the root's Y, negative leans him to his left. It had the sign the
            # other way, and leaned him out of the turn.) Gone by the next strike: nothing pins that foot.
            P["root"] = (0.0, -0.17 * tip * sg, 0.3 * hat(fr, 4, 12, 17) * sg)
            if fr == 8:  # (the foot clear of the stone until it strikes: the bank had it skim the last few cm)
                nudge(P, f"shin.{o}", dx=0.16)
                nudge(P, f"thigh.{o}", dx=-0.09)
            keyed[fr] = (P, x, z)
        off_stance(keyed, o, 9 + int(OG["ts"] / c))
        for f, w in ((9, 0.5), (8, 0.35)):  # (and turning flat over three frames, not slapped down in one)
            P = keyed[f][0]
            P[f"foot.{o}"] = lerp_pose({"f": P[f"foot.{o}"]}, {"f": keyed[f + 1][0][f"foot.{o}"]}, w)["f"]
        for fr, (P, x, z) in keyed.items():
            key(fr, P, z=z, x=x)
        # The outside foot's plant (its stance, frames 9-12) held on the stone while the body turns and
        # drops over it: keyed through the nudges alone it hovered 2-7 cm up and slid 14-24 cm a frame
        # sideways as the cut's yaw and lean swung the body about the root.
        # (To the stance's end on the tier's own stride: 12 on the run's, 11 on the sprint's and the dash's
        # shorter contact. Held on frame 12 at the dash's pace, the ankle had left the floor in the gait, and
        # pinned there it dragged the hips down 9 cm in a frame.)
        pin_stance(o, 9, int(9 + OG["ts"] / c - 0.1), ramp=3, G=OG, ramp_out=4, smooth=1.0)

    if SFX:
        return  # (the stumble: one stride only)

    # ---------------------------------------------------------- stumble_land: a landing that goes wrong, then saved
    # (start it at a jump's or leap's landing in place of the clean one)
    new_action("stumble_land")
    D = {}
    torso(D, lean=0.3, look=0.45, hp=0.15)
    leg(D, "R", hip=0.75, knee=0.3, ankle=0.05)
    leg(D, "L", hip=0.25, knee=1.5, ankle=0.3)
    arm(D, "L", fwd=0.9, elbow=1.3, out=0.25, curl=1.0)
    arm(D, "R", fwd=-0.3, elbow=1.2, out=0.3, curl=1.0)
    key(1, D, z=solve_root(D) + 0.08)
    key(3, D)
    P = {}
    torso(P, lean=0.95, look=0.8, hp=0.35, roll=0.16, head_roll=0.1)
    leg(P, "R", hip=1.0, knee=1.6, ankle=-0.35, out=-0.12)
    leg(P, "L", hip=-0.1, knee=1.2, ankle=0.4, toe=0.4)
    arm(P, "L", fwd=0.5, elbow=0.4, out=1.15, curl=0.3)
    arm(P, "R", fwd=1.45, elbow=0.1, out=0.2, wrist=-0.7, curl=0.2)
    key(6, P)
    P = {}
    torso(P, lean=0.65, look=0.6, hp=0.25, roll=0.06)
    leg(P, "L", hip=1.2, knee=0.5, ankle=-0.15)
    leg(P, "R", hip=-0.2, knee=1.1, ankle=0.6, toe=0.5)
    arm(P, "L", fwd=0.6, elbow=0.7, out=0.8, curl=0.6)
    arm(P, "R", fwd=0.7, elbow=0.8, out=0.4, curl=0.6)
    key(9, P)
    P = gkey(13, 0.15, k=0.8)
    gkey(17, 0.4, k=0.9)
    gkey(20, 0.6)


# ------------------------------------------------------------------ the crash director's reactions (round 18)
# Rig space: forward +Y, the "L" side +X, up +Z. Root yaw + turns him toward his R side; on the hips, roll
# (torso hroll) + tips him toward the R side, and with the pelvis pitched flat (hp ~1.5) it log-rolls him
# about the forward axis. The root height of a lying or crumpled pose comes from floor_z: forward kinematics
# of the pose with a radius per bone, so the lowest surface of the body (not just the soles) is on the floor.
RAD = {"hips": 0.12, "spine": 0.11, "chest": 0.12, "neck": 0.06, "head": 0.1, "shoulder": 0.06,
       "upper_arm": 0.085, "forearm": 0.065, "hand": 0.035, "fingers": 0.02,
       "thigh": 0.085, "shin": 0.06, "toe": 0.05}
V_RUN = 0.2  # m per frame at the crash (6 m/s)
CADENCE_F = V_RUN / (RUN["D"] / RUN["ts"])  # stride phase per frame at that pace (the planted foot keeps pace with the floor)


def floor_z(P, x=0.0, y=0.0):
    """The root height (hips location) that puts the lowest surface of pose P on the floor."""
    act = RIG.animation_data.action
    RIG.animation_data.action = None
    pb = RIG.pose.bones
    for p in pb:
        p.rotation_euler = Euler((0, 0, 0))
        p.location = Vector((0, 0, 0))
    for name, rot in P.items():
        pb[name].rotation_euler = Euler(rot)
    pb["hips"].location = hips_loc(x, y, 0.0)
    bpy.context.view_layer.update()
    M = RIG.matrix_world
    lo = 9.0
    for p in pb:
        base = p.name.split(".")[0]
        if base == "foot":
            # The heel sits ~9 cm under the ankle; the tail is the ball.
            lo = min(lo, (M @ p.head).z - 0.088, (M @ p.tail).z - 0.05)
        elif base in RAD:
            lo = min(lo, (M @ p.head).z - RAD[base], (M @ p.tail).z - RAD[base])
    RIG.animation_data.action = act
    return -lo


SEAT = ("hips", "thigh.R")
_SKIN = {}


def seat_z(P, parts=SEAT):
    """The root height that lays the named parts' own skin on the floor (the lowest vertex of the deformed body
    mesh weighted mostly to them; the bone radii of floor_z sat a sliding body on a folded foot's heel, the
    hip 23 cm in the air)."""
    mesh = _skin()
    if mesh is None:
        return floor_z(P)
    if parts not in _SKIN:
        nm = {g.index: g.name for g in mesh.vertex_groups}
        _SKIN[parts] = np.array([bool(v.groups) and nm[max(v.groups, key=lambda g: g.weight).group] in parts for v in mesh.data.vertices])
    act = RIG.animation_data.action
    RIG.animation_data.action = None
    pb = RIG.pose.bones
    for p in pb:
        p.rotation_euler = Euler((0, 0, 0))
        p.location = Vector((0, 0, 0))
    for name, rot in P.items():
        pb[name].rotation_euler = Euler(rot)
    bpy.context.view_layer.update()
    lo = _mesh_low(mesh, _SKIN[parts])
    RIG.animation_data.action = act
    return -lo


def fkey(fr, P, y=0.0, x=0.0, lift=0.0, base=0.0):
    """Key with the lowest point of the body on the floor (base: the floor's height; lift: off it)."""
    key(fr, P, z=floor_z(P, x, y) + base + lift, y=y, x=x)


def spin_keys(specs, flail_amp=0.0):
    """Key a turn through the air every frame, the body travelling (x, y) in the world. key() takes the
    offset in the root bone's frame, which the turn (standing_turned) rotates: given world offsets as
    such, the side hit swung him round on an arc ~1.6 m out and ~1.9 m back behind where he was hit (a
    lurch of 12-18 cm/frame² at every key). The offset is taken into the turning frame here."""
    def rot(a, x, y):
        return x * math.cos(a) - y * math.sin(a), x * math.sin(a) + y * math.cos(a)
    W = [(x, y) for _, P, x, y, _ in specs]
    n = len(specs)
    for i in range(n - 1):
        (fa, Pa, _, _, la), (fb, Pb, _, _, lb) = specs[i], specs[i + 1]
        p0, p1, p2, p3 = W[max(0, i - 1)], W[i], W[i + 1], W[min(n - 1, i + 2)]
        for fr in range(fa, fb + (1 if i == n - 2 else 0)):
            u = (fr - fa) / (fb - fa)
            P = lerp_pose(Pa, Pb, ease(u))
            if flail_amp:
                # (the arms and legs keep fighting the spin: it plays in the crash's slow motion, and held
                # poses between the keys read as a frozen body in the air)
                k = flail_amp * math.sin(math.pi * min(1.0, (fr - specs[0][0]) / 4.0)) if fr - specs[0][0] < 4 else flail_amp
                for b, ax, f, ph in (("upper_arm.L", 0, 1.3, 0.0), ("upper_arm.R", 0, 1.1, 1.7), ("forearm.L", 0, 1.7, 0.5),
                                     ("forearm.R", 0, 1.5, 2.2), ("thigh.L", 0, 1.2, 1.0), ("thigh.R", 0, 1.4, 2.6), ("shin.L", 0, 1.6, 0.3)):
                    r = list(P.get(b, (0.0, 0.0, 0.0)))
                    r[ax] += k * math.sin(fr * f + ph)
                    P[b] = tuple(r)
            wx, wy = (0.5 * ((2 * b) + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u * u + (-a + 3 * b - 3 * c + d) * u ** 3)
                      for a, b, c, d in zip(p0, p1, p2, p3))
            x, y = rot(-P.get("root", (0, 0, 0))[2], wx, wy)
            fkey(fr, P, y=y, x=x, lift=la + (lb - la) * u)


def wkey(fr, P, x, y):
    """fkey with the body offset (x, y) in the world, whatever the turn of the root bone."""
    a = -P.get("root", (0, 0, 0))[2]
    fkey(fr, P, y=x * math.sin(a) + y * math.cos(a), x=x * math.cos(a) - y * math.sin(a))


def run_keys(f0, f1, y0=0.0, ph0=0.0, arms=None):
    """Running strides keyed every frame, travelling forward at the crash pace (every 2 frames, the Bezier
    in-betweens eased the hips into and out of each key: a 12 cm/frame² jolt in the first frames)."""
    for fr in range(f0, f1 + 1):
        ph = (ph0 + CADENCE_F * (fr - f0)) % 1.0
        P, x = loco(ph, RUN)
        if arms:
            arms(P, fr)
        key(fr, P, z=gait_root(ph, RUN), x=x, y=y0 + V_RUN * (fr - f0))


def flail(P, w, k=1.0, arms=True, legs=True):
    """Arms windmilling and clawing, legs kicking: the struggle of a body in the air."""
    if legs:
        leg(P, "L", hip=0.15 + 0.45 * k * math.sin(w), knee=0.5 + 0.5 * k * max(0.0, math.sin(w + 1.2)), ankle=0.35, out=0.18)
        leg(P, "R", hip=0.15 - 0.45 * k * math.sin(w), knee=0.5 + 0.5 * k * max(0.0, -math.sin(w + 1.2)), ankle=0.35, out=0.22)
    if arms:
        # Up and out, windmilling (kept short of straight overhead, where the axes flip).
        arm(P, "L", fwd=1.95 + 0.55 * k * math.sin(w * 1.3), elbow=0.35 + 0.35 * math.sin(w), out=1.05 + 0.35 * k * math.sin(w * 1.1), curl=0.3)
        arm(P, "R", fwd=1.9 - 0.55 * k * math.sin(w * 1.3 + 0.8), elbow=0.4 + 0.3 * math.cos(w), out=1.1 + 0.35 * k * math.cos(w * 1.1), curl=0.3)


LIVE_END = 240  # the falls keep living to here (8 s): the crash shot and the result card run ~7 s


def crash_clips():
    # ---------------------------------------------------------- fall_trip: the trailing foot catches on a fallen
    # column; he pitches forward, one stumbling step, dives, hands then chest on the stone, rolls once, lies prone.
    new_action("fall_trip")
    run_keys(1, 5)
    # The catch (0.2 s): the R foot, swinging through, hooks the column and stops dead; the body carries
    # on over it, the L leg swings on, the arms jerk.
    P = {}
    torso(P, lean=0.3, look=0.2, hp=0.2)
    # (The L knee comes up high: that foot has to clear the column's top, ~0.5 m.)
    leg(P, "L", hip=1.55, knee=2.3, ankle=-0.35)
    leg(P, "R", hip=0.45, knee=1.2, ankle=0.4, toe=0.3)
    arm(P, "L", fwd=-0.5, elbow=1.2, out=0.25, curl=0.8)
    arm(P, "R", fwd=0.9, elbow=1.1, out=0.25, curl=0.8)
    # (A frame before: the L foot already snatched up off the stone, heel to the seat, to go over.)
    P6 = lerp_pose(loco((CADENCE_F * 5) % 1.0, RUN)[0], P, 0.5)
    # (The foot halfway to its tuck too: from the run's to the catch's in one frame it flicked ~38°.)
    leg(P6, "L", hip=0.55, knee=1.3, ankle=0.1, toe=0.15)
    fkey(6, P6, y=0.98, lift=0.08)
    fkey(7, P, y=1.15, lift=0.1)
    # Pitching over: the R foot flung up behind, the L reaching for a step, the arms going out ahead.
    P = {}
    torso(P, lean=0.25, look=0.5, hp=0.6)
    leg(P, "L", hip=1.25, knee=0.7, ankle=0.0)
    leg(P, "R", hip=-0.45, knee=1.25, ankle=0.4)
    arm(P, "L", fwd=1.1, elbow=0.4, out=0.35, curl=0.3)
    arm(P, "R", fwd=1.0, elbow=0.5, out=0.35, curl=0.3)
    fkey(10, P, y=1.6, lift=0.08)
    # The stumbling step lands (0.37 s), too far under him to save it.
    P = {}
    torso(P, lean=0.25, look=0.6, hp=0.8)
    leg(P, "L", hip=1.2, knee=0.5, ankle=0.3)
    leg(P, "R", hip=-0.2, knee=1.3, ankle=0.4)
    arm(P, "L", fwd=1.2, elbow=0.35, out=0.35, curl=0.2)
    arm(P, "R", fwd=1.15, elbow=0.4, out=0.4, curl=0.2)
    fkey(12, P, y=1.95)
    P12 = P
    # Diving off it, arms out for the floor.
    P = {}
    torso(P, lean=0.15, look=0.7, hp=1.05)
    # (The heels fold up behind him: the legs pass over the column, not through it.)
    leg(P, "L", hip=-0.15, knee=1.3, ankle=0.6)
    leg(P, "R", hip=-0.05, knee=1.35, ankle=0.4)
    arm(P, "L", fwd=1.25, elbow=0.25, out=0.3, wrist=-0.5, curl=0.1)
    arm(P, "R", fwd=1.2, elbow=0.3, out=0.32, wrist=-0.5, curl=0.1)
    # (The push-off foot folds up as it leaves the stone instead of sweeping back low over the column.)
    P13 = lerp_pose(P12, P, 0.45)
    leg(P13, "L", hip=0.75, knee=2.0, ankle=0.4)
    # (Over 3 frames, not 1: the thigh swung 48° and the foot 54° in a frame.)
    fkey(13, lerp_pose(P12, P13, 0.6), y=2.1, lift=0.06)
    fkey(14, lerp_pose(P13, P, 0.35), y=2.22, lift=0.1)
    fkey(15, P, y=2.35, lift=0.12)
    # The hands hit (0.53 s), palms flat, head up.
    P = {}
    torso(P, lean=0.12, look=0.7, hp=1.2)
    leg(P, "L", hip=-0.2, knee=1.2, ankle=0.5)
    leg(P, "R", hip=-0.1, knee=1.25, ankle=0.4)
    arm(P, "L", fwd=1.35, elbow=0.15, out=0.3, wrist=-0.9, curl=0.1)
    arm(P, "R", fwd=1.3, elbow=0.18, out=0.32, wrist=-0.9, curl=0.1)
    fkey(17, P, y=2.55)
    # The elbows give …
    P = {}
    torso(P, lean=0.05, look=0.75, hp=1.38)
    leg(P, "L", hip=-0.15, knee=1.0, ankle=0.5)
    leg(P, "R", hip=-0.1, knee=0.95, ankle=0.4)
    arm(P, "L", fwd=1.15, elbow=1.2, out=0.55, wrist=-0.6, curl=0.2)
    arm(P, "R", fwd=1.1, elbow=1.25, out=0.55, wrist=-0.6, curl=0.2)
    fkey(19, P, y=2.7)
    # … and the chest and the R shoulder take it (0.67 s), the face turned off the stone, the feet kicking up.
    # (Arms splayed out flat, the R one swept back, so it is the chest and the R shoulder on the stone.)
    for fr, roll, kn, y, la, ra in ((21, 0.3, 0.7, 2.85, (0.3, 0.9, 0.8), (0.0, 0.4, 0.4)), (23, 0.3, 0.95, 2.95, (0.2, 0.6, 1.0), (-0.3, 0.3, 0.2))):
        P = {}
        torso(P, lean=0.2, look=0.85, hp=1.62, hroll=roll, head_yaw=0.6)
        leg(P, "L", hip=-0.05, knee=kn, ankle=0.3, out=0.1)
        leg(P, "R", hip=-0.1, knee=kn - 0.2, ankle=0.3, out=0.1)
        arm(P, "L", fwd=la[0], elbow=la[1], out=la[2], curl=0.4)
        arm(P, "R", fwd=ra[0], elbow=ra[1], out=ra[2], curl=0.4)
        fkey(fr, P, y=y)
    # The momentum rolls him over once along the stone, arms in, legs together, slowing.
    # He skids on along the stone on his chest, keyed every frame, losing speed against it: the hips and
    # legs come down with a thud and bounce once, the arms splay to stop him, the head turned off the stone.
    # (A roll over along it, keyed with the legs folded, floated round on the head with the body in the air.)
    P23 = P
    for fr in range(24, 46):
        s_ = (fr - 24) / 21.0
        u = 1 - (1 - s_) ** 2.5  # fast off the dive, dragged to a stop
        thud = 0.05 * max(0.0, math.sin(math.pi * min(1.0, s_ / 0.35))) * (1 - s_)  # the legs bounce once
        P = {}
        torso(P, lean=0.15, look=0.45 - 0.15 * s_, hp=1.55 - 0.1 * thud / 0.05, hroll=0.3 - 0.2 * s_, head_yaw=0.6 + 0.3 * s_)
        leg(P, "L", hip=0.2 + 0.25 * thud / 0.05, knee=0.25 + 0.5 * thud / 0.05, ankle=0.6 + 0.4 * s_, out=0.1, yaw=-0.6 * s_)
        leg(P, "R", hip=0.15 + 0.2 * thud / 0.05, knee=0.15 + 0.4 * thud / 0.05, ankle=0.6 + 0.37 * s_, out=0.1, yaw=0.6 * s_)
        arm(P, "L", fwd=0.3 - 0.3 * s_, elbow=0.6 - 0.3 * s_, out=0.35 + 0.25 * s_, curl=0.5)
        arm(P, "R", fwd=0.0 - 0.2 * s_, elbow=0.4 - 0.1 * s_, out=0.3 + 0.2 * s_, curl=0.5)
        P = lerp_pose(P23, P, ease((fr - 23) / 5.0))  # out of the chest-first impact over 5 frames
        fkey(fr, P, y=2.95 + 0.37 * u)
    # Down, prone: the cheek turned to the stone, a hand by the head, breathing hard, then the head lifts;
    # legs out long on the stone (feet on their tops), and he never goes still: the breath, the hands
    # shifting, a foot dragging, the head turning (to the end of the shot).
    ROLLED = 0.1
    # Lying on the stone (arms out to the sides, the legs and the toes down, the cheek turned), heaving for
    # breath; at ~2.5 s he tries to rise (the head comes up, a knee draws up, a hand slides in under the
    # shoulder) and sinks back; then the head rolls to the other cheek, and the breath slows.
    def bump(t, a, b, r=0.5):
        return ease((t - a) / r) * (1 - ease((t - b) / r))
    # Crash round 6 (critic: "he falls flat on intact paving"): the drum he hooked rolls after him and
    # comes to rest across his calves at PIN_T (the game rolls it there: src/render/game.ts TRIP_PIN_T,
    # TRIP_PIN_AT = the calves' middle as he lies, ~2.62 m on). He is pinned: the legs are pressed flat
    # and jolt under it, he twists up to look back at it over his R shoulder, the R hand reaching back
    # toward his legs; then he pushes up on his arms to drag them free (they do not come), and sinks
    # back, the head down on the stone, the R hand closing into a fist. The legs never draw up (the drum
    # lies on them).
    PIN_T = 1.65
    frames = list(range(45, 64)) + list(range(66, LIVE_END + 1, 3))
    for fr in frames:
        t = (fr - 45) / FPS
        tp = (fr - 1) / FPS - PIN_T  # since the drum came to rest on his legs
        br = 0.5 - 0.5 * math.cos(2 * math.pi * t / (0.75 + 0.35 * min(1.0, t / 5)))
        # The jolt as it lands on him: a quick flinch up through the back and shoulders, eased both ways.
        jolt = math.sin(math.pi * min(1.0, max(0.0, tp / 0.42))) if tp > 0 else 0.0
        back = bump(tp, 0.35, 1.75, 0.45)  # twisting up to look back at it, reaching for his legs
        rise = bump(tp, 2.0, 3.4, 0.6)  # the push up and the drag that fails
        down = ease((tp - 3.9) / 0.9)  # sunk back: the head down, a fist
        turn = ease((t - 4.6) / 0.8)
        quiver = 1.6 * rise * math.sin(t * 11.0)
        strain = rise * math.sin(t * 7.0)  # the hips heaving against the weight on the legs
        look = 0.3 + 0.3 * jolt + 0.25 * back + 0.35 * rise - 0.2 * down + 0.05 * math.sin(t * 0.8)
        P = {}
        # (The push arches the back, chest up off the stone: the hips stay down, and the legs under the
        # drum with them. Pitching the pelvis up for it lifted the legs 15 cm, into the drum.)
        torso(P, lean=0.15 - 0.5 * rise, look=look, yaw=0.35 * back, hp=1.55 - 0.03 * jolt + 0.02 * strain,
              hroll=ROLLED + 0.35 * back + 0.06 * jolt,
              head_yaw=(0.9 - 1.6 * turn) * (1 - 0.6 * rise) + 0.55 * back, breath=0.07 * br)
        # Pinned: legs long on the stone, the feet on their tops (out to the sides), only a strain at the hips.
        leg(P, "L", hip=0.2 + 0.03 * strain, knee=0.2 + 0.03 * jolt, ankle=1.0, out=0.12, yaw=-0.6)
        leg(P, "R", hip=0.15 - 0.03 * strain, knee=0.12 + 0.03 * jolt + 0.03 * math.sin(t * 0.45 + 1), ankle=0.97 + 0.04 * math.sin(t * 0.7), out=0.1, yaw=0.6)
        # (The push shakes with the effort; the L hand only slides a little: propped on it, he rose off the stone.)
        arm(P, "L", fwd=0.0 + 0.25 * rise + 0.1 * jolt + 0.06 * quiver, elbow=0.3 + 1.5 * rise + 0.3 * jolt + 0.1 * br + 0.18 * quiver,
            out=0.6 - 0.15 * rise, curl=0.5 + 0.25 * br)
        # The R arm reaches back along his side toward the drum, then comes forward to push, then a fist.
        arm(P, "R", fwd=-0.2 - 0.55 * back + 0.25 * rise + 0.08 * math.sin(t * 0.55 + 2) + 0.12 * quiver,
            elbow=0.3 + 0.25 * jolt - 0.1 * back + 1.5 * rise + 0.12 * math.sin(t * 0.9) - 0.15 * quiver,
            out=0.5 + 0.15 * back, curl=0.5 + 0.25 * br + 0.6 * down)
        # On the stone by the legs and the trunk, not the arms (pinned, the legs stay down whatever the
        # arms do: solved on the arms, the push lifted him whole, legs and all, 25 cm into the drum).
        B = dict(P)
        arm(B, "L", fwd=0.0, elbow=0.3, out=0.6)
        arm(B, "R", fwd=-0.2, elbow=0.3, out=0.5)
        key(fr, P, z=floor_z(B, 0.0, 3.32), y=3.32)

    # ---------------------------------------------------------- fall_pillar: a toppled pier across the way; he
    # cannot stop: hands up, chest-first into it, rebounds, staggers back two steps, the legs go, he sits down hard.
    new_action("fall_pillar")

    def hands_up(P, fr):
        # Bracing for it: the arms come up in front, elbows bent, palms turned to the stone; the shoulders
        # hunch, the chest leads and the head turns away. (Not out to the sides: from behind, arms held
        # level out there read as a stiff T-pose.)
        u = ease((fr - 2) / 5)
        for sd in "LR":
            arm(P, sd, fwd=0.4 + 0.95 * u, elbow=1.3 - 0.55 * u, out=0.3 - 0.08 * u, wrist=-0.95 * u, curl=0.5 - 0.3 * u,
                shrug=0.18 * u, prot=0.15 * u)
        c, n, h = P.get("chest", (0, 0, 0)), P.get("neck", (0, 0, 0)), P.get("head", (0, 0, 0))
        P["chest"] = (c[0] - 0.1 * u, c[1], c[2])
        P["neck"] = (n[0] - 0.1 * u, n[1] - 0.3 * u, n[2])
        P["head"] = (h[0] - 0.05 * u, h[1] - 0.2 * u, h[2])
        # (Anim round 10: the legs go over to the impact's from the last push: left to the stride, the left knee snapped
        # up behind him, 39° in a frame, just as he is braked.)
        I = {}
        leg(I, "R", hip=0.45, knee=0.35, ankle=0.0)
        leg(I, "L", hip=-0.35, knee=0.6, ankle=0.5, toe=0.4)
        for sd, f0 in (("L", 2), ("R", 4)):
            w = ease((fr - f0) / 5)
            for b in (f"thigh.{sd}", f"shin.{sd}", f"foot.{sd}", f"toe.{sd}"):
                P[b] = tuple(x + (y - x) * w for x, y in zip(P.get(b, (0, 0, 0)), I.get(b, (0, 0, 0))))
    run_keys(1, 7, arms=hands_up)
    # (Anim round 10: the right leg in front, the left behind, as the stride brings them: the other way round, the
    # leg swinging forward was thrown back and the one behind forward, 43° a frame each for two frames.)
    # IMPACT (0.27 s, frame 9): the palms slap flat on the stone, the front foot planted, the head turned aside.
    P = {}
    torso(P, lean=0.25, look=-0.15, hp=0.08, head_yaw=-0.7)
    leg(P, "R", hip=0.45, knee=0.35, ankle=0.0)
    leg(P, "L", hip=-0.35, knee=0.6, ankle=0.5, toe=0.4)
    for sd in "LR":
        arm(P, sd, fwd=1.65, elbow=0.3, out=0.18, wrist=-1.2, curl=0.1, shrug=0.2, prot=0.25)
    fkey(9, P, y=1.5)
    # The crumple into it: the elbows fold, the chest and the turned head go to the stone, the knees give.
    for fr, k in ((10, 0.6), (11, 1.0)):
        P = {}
        torso(P, lean=0.25 + 0.17 * k, look=-0.15 - 0.3 * k, hp=0.06, head_yaw=-0.7 - 0.08 * k, roll=0.04 * k)
        leg(P, "R", hip=0.45 + 0.1 * k, knee=0.35 + 0.35 * k, ankle=0.15)
        leg(P, "L", hip=-0.35 + 0.12 * k, knee=0.6 + 0.3 * k, ankle=0.5, toe=0.4)
        for sd in "LR":
            arm(P, sd, fwd=1.65 - 0.08 * k, elbow=0.3 + 0.5 * k, out=0.22 + 0.12 * k, wrist=-1.15 + 0.2 * k, curl=0.12,
                shrug=0.2 + 0.08 * k, prot=0.2)
        fkey(fr, P, y=1.5 + 0.03 * k)
    # Thrown back off it (0.4 s): the hands leave the stone still in front of him, elbows bent, the head
    # whipping back.
    P = {}
    torso(P, lean=-0.3, look=0.35, hp=-0.15, roll=0.1)
    leg(P, "R", hip=0.3, knee=0.3, ankle=0.1)
    leg(P, "L", hip=-0.1, knee=0.5, ankle=0.3)
    arm(P, "L", fwd=0.75, elbow=0.75, out=0.45, wrist=-0.4, curl=0.3)
    arm(P, "R", fwd=0.6, elbow=1.0, out=0.36, wrist=-0.4, curl=0.3)
    fkey(14, P, y=1.3, lift=0.04)
    # Two staggering steps back, the arms grabbing at the air for balance, low and out of step.
    P = {}
    torso(P, lean=-0.3, look=0.25, hp=-0.1, roll=-0.08)
    leg(P, "L", hip=-0.3, knee=0.3, ankle=0.1)
    leg(P, "R", hip=0.4, knee=0.5, ankle=0.2)
    arm(P, "L", fwd=0.95, elbow=0.6, out=0.55, curl=0.3)
    arm(P, "R", fwd=0.25, elbow=1.0, out=0.4, curl=0.3)
    fkey(16, P, y=1.05)
    P = {}
    torso(P, lean=-0.2, look=0.1, hp=-0.1, roll=0.1)
    leg(P, "R", hip=-0.25, knee=0.45, ankle=0.1)
    leg(P, "L", hip=0.35, knee=0.7, ankle=0.2)
    arm(P, "L", fwd=0.35, elbow=0.6, out=0.55, curl=0.3)
    arm(P, "R", fwd=0.8, elbow=0.85, out=0.36, curl=0.3)
    fkey(19, P, y=0.8)
    # The legs give (0.77 s): knees fold, the pelvis tucks under, the arms out for balance …
    P = {}
    torso(P, lean=0.1, look=0.0, hp=-0.3)
    leg(P, "L", hip=0.9, knee=1.5, ankle=0.3)
    leg(P, "R", hip=0.7, knee=1.3, ankle=0.3)
    arm(P, "L", fwd=0.7, elbow=0.5, out=0.6, curl=0.3)
    arm(P, "R", fwd=0.5, elbow=1.1, out=0.24, curl=0.3)  # (close: out wide it left a phone's frame)
    fkey(22, P, y=0.7)
    # (half way down: the seat about to land, the hands going back for the stone)
    P = {}
    torso(P, lean=0.0, look=0.15, hp=-0.35)
    leg(P, "L", hip=1.25, knee=1.6, ankle=0.3)
    leg(P, "R", hip=1.1, knee=1.5, ankle=0.3)
    arm(P, "L", fwd=0.5, elbow=0.4, out=0.7, curl=0.3)
    arm(P, "R", fwd=-0.3, elbow=0.5, out=0.3, curl=0.3)
    fkey(25, P, y=0.64)

    def pillar_sit(lean, look, hp, br=0.0, la=None, ra=None, hy=0.0, kr=1.6, kl=1.4):
        """Sat on the stone; la/ra: (fwd, elbow, out) for an arm, None = propped back on that hand."""
        P = {}
        torso(P, lean=lean, look=look, hp=hp, breath=0.08 * br, head_yaw=hy)
        leg(P, "L", hip=kl, out=0.1)
        leg(P, "R", hip=kr, out=0.12)
        for sd, a in (("L", la), ("R", ra)):
            if a:
                arm(P, sd, fwd=a[0], elbow=a[1], out=a[2], curl=0.8)
            else:
                arm(P, sd, fwd=-0.75, elbow=0.2, out=0.4, wrist=-0.8, curl=0.1, shrug=-0.12)  # propped behind him
        return P
    CHEST = (0.5, 1.95, -0.05)  # the R hand clutched to the chest where the stone hit
    # He sits down hard (0.87 s) and is thrown on back onto both hands, the head snapping forward then back …
    for fr, lean, look, hp in ((28, -0.15, 0.3, -0.3), (31, -0.5, 0.5, -0.45)):
        P = pillar_sit(lean, look, hp)
        key(fr, P, z=sit_ground(P), y=0.6)
    # Crash round 6 (critic: "he sits next to rubble"): the blow takes him all the way down. Thrown back
    # off his seat, the propping hands give (1.1 s) and he goes over onto his back on the stone (1.25 s),
    # the head knocked back. He lies there winded at the pier's foot: the R hand to his chest where the
    # stone hit, the chest heaving; a knee draws up with the pain and lets go; once (~3.3 s) he lifts his
    # head and shoulders on the L elbow to look at what stopped him, and sinks back; the head rolls aside.
    def supine(hp=-1.5, lean=0.0, look=0.05, br=0.0, kl=0.0, kr=0.0, la=None, ra=None, hy=0.0, hroll=0.0):
        P = {}
        torso(P, lean=lean, look=look, hp=hp, hroll=hroll, head_yaw=hy, breath=0.08 * br)
        # (The thighs along the stone however far the pelvis has gone back: the hip takes the pitch.)
        leg(P, "L", hip=math.pi / 2 + hp - 0.05 + 0.9 * kl, knee=0.02 + 1.5 * kl, ankle=0.15 - 0.3 * kl, out=0.1)
        leg(P, "R", hip=math.pi / 2 + hp - 0.08 + 0.9 * kr, knee=0.0 + 1.5 * kr, ankle=0.2 - 0.3 * kr, out=0.12)
        # (Out along the stone: lying back, "forward" lifts an arm off it.)
        a = la or (-0.12, 0.35, 0.75)
        arm(P, "L", fwd=a[0], elbow=a[1], out=a[2], curl=0.5)
        b = ra or (-0.12, 0.4, 0.7)
        arm(P, "R", fwd=b[0], elbow=b[1], out=b[2], curl=0.6)
        return P
    # The hands give: going over backward, the knees coming up as the seat rocks, the head last.
    P = pillar_sit(-0.6, 0.55, -0.75)
    P["thigh.L"] = (P["thigh.L"][0] - 0.25, P["thigh.L"][1], P["thigh.L"][2])
    P["thigh.R"] = (P["thigh.R"][0] - 0.3, P["thigh.R"][1], P["thigh.R"][2])
    fkey(34, P, y=0.55)
    fkey(37, supine(hp=-1.2, lean=-0.1, look=0.45, kl=0.25, kr=0.3, la=(0.6, 0.6, 0.6), ra=(0.5, 0.6, 0.6)), y=0.45)
    # Down: the back and then the head on the stone (1.25 s), a bounce of the legs.
    fkey(39, supine(look=0.25, kl=0.2, kr=0.18, la=(0.4, 0.5, 0.75), ra=(0.35, 0.5, 0.7)), y=0.38)
    fkey(42, supine(look=0.0, kl=0.08, kr=0.1), y=0.36)

    def bump(t, a, b, r):
        return ease((t - a) / r) * (1 - ease((t - b) / r))
    for fr in range(45, LIVE_END + 1, 3):
        t = (fr - 42) / FPS
        br = 0.5 - 0.5 * math.cos(2 * math.pi * t / (0.75 + 0.35 * min(1.0, t / 5)))
        chest = ease((t - 0.2) / 0.5)  # the R hand comes up to his chest
        knee = bump(t, 1.0, 2.4, 0.6)
        up = bump(t, 3.0, 4.3, 0.55)  # up on the L elbow, to look
        roll = ease((t - 5.0) / 0.9)  # the head rolls aside
        ra = (-0.12 + 0.55 * chest + 0.1 * br * chest, 0.4 + 1.55 * chest, 0.7 - 0.75 * chest)
        la = (-0.12 - 0.4 * up, 0.35 + 1.2 * up, 0.75 - 0.35 * up)
        # (Up on the elbow: the trunk curls up off the stone, head and shoulders first.)
        P = supine(lean=0.5 * up, look=0.05 + 0.3 * up - 0.05 * br, br=br, kl=0.08 + 0.5 * knee + 0.05 * math.sin(t * 0.7),
                   kr=0.1 + 0.04 * max(0.0, math.sin(t * 0.5)), la=la, ra=ra, hy=(0.15 * math.sin(t * 0.8) + 0.7 * roll) * (1 - up))
        # (On the stone by the back and the legs: solved on the propping elbow, it lifted him whole.)
        B = dict(P)
        arm(B, "L", fwd=-0.12, elbow=0.35, out=0.75)
        arm(B, "R", fwd=-0.12, elbow=0.4, out=0.7)
        torso(B, lean=0.0, look=0.05, hp=-1.5)
        key(fr, P, z=floor_z(B, 0.0, 0.36), y=0.36)

    # ---------------------------------------------------------- fall_pillar_b: skids to a stop with both hands
    # on the fallen pier, hangs his head, then turns and looks back the way he came (it is cut off).
    new_action("fall_pillar_b")
    run_keys(1, 3)
    P = {}
    torso(P, lean=-0.15, look=0.25, hp=-0.05)
    leg(P, "R", hip=0.75, knee=0.8, ankle=-0.25)
    leg(P, "L", hip=0.1, knee=0.9, ankle=0.2)
    arm(P, "L", fwd=1.1, elbow=0.7, out=0.4, curl=0.2)
    arm(P, "R", fwd=1.0, elbow=0.75, out=0.42, curl=0.2)
    # (Anim round 10: he braces on the right leg, the one swinging through; it was the left, still on the stone, thrown
    # half a metre forward in a frame.)
    # (The bracing leg swings through clear of the stone: from the stride's push-off at 3 to the heel
    # planted ahead at 5 the in-between skimmed it, the foot jumping 22-50 cm a frame at 2 cm up.)
    G4, _ = loco(3 * CADENCE_F, RUN)
    P4 = lerp_pose(G4, P, 0.5)
    leg(P4, "R", hip=0.66, knee=1.4, ankle=-0.05)
    # (Anim round 11: the knee opens and the hands come forward over the five frames to the reach at 8; in the two to 5
    # the shin swung 86° in one frame and the arm 61°.)
    A8 = {}
    arm(A8, "L", fwd=1.4, elbow=0.4, out=0.3, wrist=-0.4, curl=0.1)
    arm(A8, "R", fwd=1.35, elbow=0.45, out=0.32, wrist=-0.4, curl=0.1)
    A3 = {b: G4.get(b, (0.0, 0.0, 0.0)) for b in A8}
    P4.update(lerp_pose(A3, A8, 0.2))
    P.update(lerp_pose(A3, A8, 0.42))
    y3 = 2 * V_RUN
    fkey(4, P4, y=0.5 * (y3 + 0.75), lift=0.03)
    fkey(5, P, y=0.75)
    P = {}
    torso(P, lean=-0.25, look=0.2, hp=-0.08)
    leg(P, "R", hip=0.85, knee=0.35, ankle=-0.3)
    leg(P, "L", hip=0.25, knee=1.1, ankle=0.2)
    arm(P, "L", fwd=1.4, elbow=0.4, out=0.3, wrist=-0.4, curl=0.1)
    arm(P, "R", fwd=1.35, elbow=0.45, out=0.32, wrist=-0.4, curl=0.1)
    fkey(8, P, y=1.05)
    # Hands on the stone (0.37 s), palms flat, the body checked into them.
    # (13-17: the breath knocked out of him into the stone, the head dropping between the arms and the
    # knees giving; on two near-alike keys he stood braced there still.)
    for fr, lean, look, el, y, kn, br in ((11, 0.2, 0.0, 0.35, 1.2, 0.0, 0.0), (13, 0.35, -0.3, 0.9, 1.22, 0.0, 0.0),
                                          (15, 0.46, -0.55, 1.05, 1.22, 0.12, 0.08), (17, 0.4, -0.45, 0.75, 1.22, 0.05, 0.0)):
        P = {}
        torso(P, lean=lean, look=look, hp=0.05, breath=br, head_yaw=0.12 * br / 0.08)
        leg(P, "R", hip=0.35 + 0.05 + 0.5 * kn, knee=0.3 + kn, ankle=-0.5 * kn)
        leg(P, "L", hip=-0.15 + 0.05 + 0.5 * kn, knee=0.35 + kn, ankle=0.3 - 0.5 * kn)
        arm(P, "L", fwd=1.45, elbow=el, out=0.28, wrist=-0.9, curl=0.1)
        arm(P, "R", fwd=1.42, elbow=el + 0.05, out=0.3, wrist=-0.9, curl=0.1)
        fkey(fr, P, y=y)
    # Crash round 6 (critic: "he stands next to rubble"): the way is shut and he does not turn away from
    # it standing. The knees give under him and he slides down the pier's face onto his knees, the hands
    # dragging down the stone (0.8 s); he sags against it, the forearms on its face and the head bowed
    # to them; a fist comes up and down on the stone once (~2.3 s), then he sinks back on his heels, the
    # head hanging. (The hands stay as far out as on the contact, so they stay on the face; the body
    # comes no nearer it than it was standing.)
    P17 = P
    def sag(t, back=0.0, br=0.0, fist=0.0, hy=0.0):
        """Kneeling against the pier (t: how far down), sitting back onto the heels by `back`."""
        P = {}
        torso(P, lean=0.42 + 0.15 * t + 0.12 * back - 0.03 * br, look=-0.45 - 0.2 * t - 0.12 * back, hp=0.1 + 0.05 * t,
              head_yaw=hy, breath=0.05 * br)
        # (On the knees with the toes tucked under, the shins rising to the heels: with the shins flat and
        # the feet at a stance's angle the feet stood on their toes and held the knees 20 cm off the stone.)
        leg(P, "L", hip=0.35 + 0.05 * t, knee=0.4 + 1.45 * t, ankle=0.1 + 0.82 * t)
        leg(P, "R", hip=0.3 + 0.1 * t, knee=0.45 + 1.45 * t, ankle=0.15 + 0.77 * t, out=0.08)
        # The forearms up against the stone, hands at about the height of his face; the R fist beats once.
        arm(P, "L", fwd=1.45 - 0.2 * t, elbow=0.75 + 0.85 * t, out=0.3, wrist=-0.9 + 0.5 * t, curl=0.1 + 0.4 * t)
        arm(P, "R", fwd=1.42 - 0.2 * t + 0.35 * fist, elbow=0.8 + 0.85 * t + 0.5 * fist, out=0.3, wrist=-0.9 + 0.5 * t + 0.4 * fist,
            curl=0.1 + 0.4 * t + 0.6 * fist)
        return P
    for fr, t in ((19, 0.15), (21, 0.35), (23, 0.6), (25, 0.85), (27, 1.0)):
        fkey(fr, lerp_pose(P17, sag(t), min(1.0, 0.4 + t)) if fr == 19 else sag(t), y=1.15 + 0.07 * t)
    for fr in range(30, LIVE_END + 1, 3):
        tt = (fr - 27) / FPS
        br = 0.5 - 0.5 * math.cos(2 * math.pi * tt / (0.8 + 0.4 * min(1.0, tt / 5)))
        fist = ease((tt - 1.25) / 0.3) * (1 - ease((tt - 1.6) / 0.12))
        back = ease((tt - 2.4) / 1.1)
        # (The hands held on the face as he sinks.)
        fkey(fr, sag(1.0, back=back, br=br, fist=fist, hy=0.12 * math.sin(tt * 0.6)), y=1.22)
    for fr in range(63, 76):  # (the fist's fall, every frame)
        tt = (fr - 27) / FPS
        br = 0.5 - 0.5 * math.cos(2 * math.pi * tt / (0.8 + 0.4 * min(1.0, tt / 5)))
        fist = ease((tt - 1.25) / 0.3) * (1 - ease((tt - 1.6) / 0.12))
        fkey(fr, sag(1.0, br=br, fist=fist, hy=0.12 * math.sin(tt * 0.6)), y=1.22)

    # ---------------------------------------------------------- fall_side_hit: rockfall from his R side: the stone
    # takes the R shoulder (0.23 s), he spins round toward it and goes down on his L side.
    new_action("fall_side_hit")

    def glance(P, fr):
        if fr >= 5:
            P["neck"] = (0.0, 0.25, 0.0)
            P["head"] = (0.0, 0.25, 0.0)
        # (Anim round 11: the right arm comes up to guard over the whole run-in; from the stride's back swing in two
        # frames it went 134°.)
        g_ = {}
        arm(g_, "R", fwd=1.2, elbow=1.6, out=0.5, curl=0.8)
        P.update(lerp_pose({b: P.get(b, (0.0, 0.0, 0.0)) for b in g_}, g_, ease((fr - 1) / 6.0)))
    run_keys(1, 5, arms=glance)
    P, x = loco((CADENCE_F * 6) % 1.0, RUN)
    arm(P, "R", fwd=1.2, elbow=1.6, out=0.5, curl=0.8)
    P["neck"] = (0.0, 0.3, 0.0)
    P["head"] = (0.0, 0.35, 0.0)
    key(7, P, z=gait_root((CADENCE_F * 6) % 1.0, RUN), x=x, y=1.2)
    P7 = P
    # IMPACT: the R shoulder knocked back, the trunk thrown toward the L side, the head whipped.
    P = {}
    torso(P, lean=0.1, look=0.1, hp=0.0, roll=-0.45, yaw=0.5, head_yaw=0.9, head_roll=-0.4)
    leg(P, "L", hip=0.5, knee=0.7, ankle=0.2)
    leg(P, "R", hip=-0.3, knee=0.6, ankle=0.4)
    # (The legs only half way there on the hit, the stride carried through it: snapped from the stride in a
    # frame, the R thigh swung 66° and the feet 65-84 cm; out of a slide, with no stride around it, a pop.)
    for sd in "LR":
        for b in ("thigh", "shin", "foot", "toe"):
            k = f"{b}.{sd}"
            if k in P and k in P7:
                P[k] = tuple(0.5 * (u + v) for u, v in zip(P[k], P7[k]))
    arm(P, "R", fwd=0.5, elbow=0.9, out=1.0, curl=0.3)
    arm(P, "L", fwd=0.6, elbow=1.0, out=0.7, curl=0.3)
    spin = [(8, P, 0.05, 1.35, 0.03)]
    # The spin: round toward the R, arms flung wide, feet leaving the stone, tipping toward the L side.
    for fr, yaw, roll, x, y, lift in ((10, 0.9, -0.3, 0.25, 1.5, 0.08), (13, 2.0, -0.6, 0.5, 1.62, 0.06)):
        P = {}
        torso(P, lean=0.15, look=0.1, hp=0.0, hroll=roll, roll=-0.2)
        leg(P, "L", hip=0.2, knee=0.9, ankle=0.2, out=0.3)
        leg(P, "R", hip=0.6, knee=0.4, ankle=0.3, out=0.2)
        arm(P, "L", fwd=1.0, elbow=0.3, out=1.3, curl=0.3)
        arm(P, "R", fwd=0.8, elbow=0.3, out=1.3, curl=0.3)
        standing_turned(P, yaw)
        spin.append((fr, P, x, y, lift))
    # A foot catches, the L hand goes down for the stone …
    P = {}
    torso(P, lean=0.3, look=0.0, hp=0.0, hroll=-0.8)
    leg(P, "L", hip=0.4, knee=0.8, ankle=0.2, out=0.15)
    leg(P, "R", hip=0.9, knee=1.0, ankle=0.2, out=0.15)
    arm(P, "L", fwd=0.6, elbow=0.2, out=0.9, wrist=-0.7, curl=0.1)
    arm(P, "R", fwd=0.9, elbow=0.6, out=0.8, curl=0.3)
    standing_turned(P, 2.9)
    spin.append((16, P, 0.7, 1.7, 0.0))

    def side_lie(P, roll, kn=1.0, br=0.0, ra=(0.6, 0.8, 0.3), look=0.0, hip=0.0, hy=0.0, bra=0.04, la=(1.5, 0.5, -0.3), knl=None):
        torso(P, lean=0.2, look=look, hp=0.25, hroll=roll, breath=bra * br, head_yaw=hy)
        leg(P, "L", hip=0.6 + hip, knee=kn if knl is None else knl, ankle=0.2, out=0.05)
        leg(P, "R", hip=0.75 + 1.2 * hip, knee=kn + 0.15, ankle=0.2, out=0.05)
        arm(P, "L", fwd=la[0], elbow=la[1], out=la[2], curl=0.5)
        arm(P, "R", fwd=ra[0], elbow=ra[1], out=ra[2], curl=0.5)
        standing_turned(P, 3.4)
    # … down on the L side (0.63 s), a bounce, curled up; the R hand comes over to the struck shoulder.
    # (… and curls up on it, the R hand reaching across for the shoulder: no held beat after the bounce.)
    P = {}
    side_lie(P, -1.45, 1.0)
    spin.append((19, P, 0.85, 1.72, 0.0))
    spin_keys(spin, flail_amp=0.22)
    # (No lull between the bounce and the curl: the knees come up and the hand goes over in one movement,
    # the under foot settling onto the stone as it does.)
    for fr, roll, kn, y, x in ((22, -1.62, 0.8, 1.74, 0.88), (26, -1.52, 1.25, 1.75, 0.9), (29, -1.5, 1.45, 1.75, 0.9), (32, -1.5, 0.95, 1.75, 0.9)):
        P = {}
        side_lie(P, roll, kn, ra={26: (0.75, 1.15, 0.2), 29: (0.95, 1.5, 0.1), 32: (1.3, 2.0, -0.05)}.get(fr, (0.6, 0.8, 0.3)))
        wkey(fr, P, x, y)
    # Curled on his side and alive to the end of the shot (keyed every 3 frames: on keys 14 frames apart he
    # lay still as a statue for 6 s): the breath heaving, slowing; the hand working at the struck shoulder;
    # the knees drawn up with the pain and let go; the head lifting once to look back at the stone.
    def bump(t, a, b, r=0.5):
        return ease((t - a) / r) * (1 - ease((t - b) / r))
    for fr in range(36, LIVE_END + 1, 3):
        t = (fr - 36) / FPS
        br = 0.5 - 0.5 * math.cos(2 * math.pi * t / (0.75 + 0.35 * min(1.0, t / 5)))
        rub = 0.5 + 0.5 * math.sin(t * 4.0)
        curl = bump(t, 1.0, 2.4, 0.6) + 0.7 * bump(t, 4.6, 5.8, 0.6)
        lift = bump(t, 2.8, 4.0, 0.5)
        ra = (1.15 + 0.3 * rub, 1.8 + 0.5 * rub, -0.1 - 0.15 * rub)
        # (the L arm under him stirs only a little: it is what he lies on, and the root follows the lowest point)
        la = (1.5 + 0.06 * math.sin(t * 1.3), 0.5, -0.3)
        P = {}
        side_lie(P, -1.5, 1.15 + 0.4 * curl + 0.25 * math.sin(t * 1.7), br, ra,
                 look=-0.2 + 0.5 * lift + 0.1 * math.sin(t * 1.4), hip=0.12 * curl + 0.08 * math.sin(t * 1.2),
                 hy=0.3 * lift + 0.2 * math.sin(t * 0.9), bra=0.09, la=la,
                 knl=1.1 + 0.1 * curl + 0.1 * math.sin(t * 1.7))  # (the under leg stays down on the stone)
        # (the feet working against each other with the pain)
        for sd, ph in (("L", 0.0), ("R", 2.0)):
            fx, fy, fz = P[f"foot.{sd}"]
            P[f"foot.{sd}"] = (fx + 0.35 * math.sin(t * 2.4 + ph), fy, fz)
        # (the top leg shifting on its own, out of step with the under one)
        for bn, amp in (("shin.R", 0.3), ("thigh.R", -0.15)):
            bx, by, bz = P[bn]
            P[bn] = (bx + amp * math.sin(t * 1.3 + 1.0), by, bz)
        wkey(fr, P, 0.9, 1.75)

    # ---------------------------------------------------------- fall_drop: the floor gives under him (0.13 s); he
    # drops 2.75 m to the stone below fighting the air all the way, lands hard (0.93 s), crumples, rolls onto his
    # back and lies there, winded.
    new_action("fall_drop")
    run_keys(1, 3)
    DROP = 2.75
    P = {}
    torso(P, lean=-0.1, look=0.3, hp=-0.05)
    # (Anim round 10: on from the stride, the right leg swinging through and the left behind; swapped, the right knee
    # was opened 60° and pulled back in the two frames.)
    leg(P, "R", hip=0.5, knee=0.95, ankle=0.2)
    leg(P, "L", hip=-0.2, knee=0.7, ankle=0.3)
    arm(P, "L", fwd=1.1, elbow=0.8, out=0.55, curl=0.2)
    arm(P, "R", fwd=0.35, elbow=0.95, out=0.55, curl=0.25)  # (on its way up from behind him: at the top by 7)
    fkey(5, P, y=0.75)
    z_fall = floor_z(P, 0.0, 0.75)
    # Falling (gravity from 0.13 s): pitching back and forth, the arms windmilling, the legs kicking.
    land_u = math.sqrt(2 * DROP / G_ACC)
    for fr in range(7, 26, 2):
        u = (fr - 5) / FPS
        w = fr * 0.85
        k = min(1.0, u * 4)
        P = {}
        torso(P, lean=0.1 + 0.15 * math.sin(w * 0.5), look=0.4 - 0.2 * math.sin(w * 0.4), hp=-0.1 + 0.15 * math.sin(w * 0.3),
              roll=0.12 * math.sin(w * 0.45), head_yaw=0.15 * math.sin(w * 0.35))
        flail(P, w, k)
        key(fr, P, z=z_fall - min(DROP, 0.5 * G_ACC * u * u), y=0.75 + 1.9 * u)
    # The landing (0.93 s): the feet strike, the knees fold, the arms come forward for the stone.
    fr_land = 5 + land_u * FPS
    P = {}
    torso(P, lean=0.6, look=0.3, hp=0.4)
    leg(P, "L", hip=0.9, knee=1.4, ankle=0.3, out=0.12)
    leg(P, "R", hip=0.8, knee=1.35, ankle=0.3, out=0.14)
    arm(P, "L", fwd=1.0, elbow=0.4, out=0.5, curl=0.3)
    arm(P, "R", fwd=0.95, elbow=0.45, out=0.55, curl=0.3)
    fkey(int(round(fr_land)) + 1, P, y=0.75 + 1.9 * land_u, base=-DROP)
    # (A 2.75 m drop does not land on its feet: he crumples on impact, the legs buckling under him and the
    # seat hitting the stone in 2 frames, and slams over onto his back within 8. Crumpling over 20 frames on
    # hips smoothed through the impact, he read as landing soft and standing there for a second.)
    # The legs buckle, the hands slap the stone …
    P = {}
    torso(P, lean=0.7, look=0.4, hp=0.75)
    leg(P, "L", hip=1.6, knee=2.2, ankle=0.4, out=0.12)
    leg(P, "R", hip=1.5, knee=2.15, ankle=0.4, out=0.14)
    arm(P, "L", fwd=1.3, elbow=0.3, out=0.4, wrist=-0.8, curl=0.1)
    arm(P, "R", fwd=1.25, elbow=0.35, out=0.45, wrist=-0.8, curl=0.1)
    fkey(int(round(fr_land)) + 3, P, y=2.3, base=-DROP)
    f_c = int(round(fr_land)) + 3
    # … the seat down, the trunk thrown back over it …
    P = {}
    torso(P, lean=0.2, look=0.5, hp=1.3, hroll=0.4)
    leg(P, "L", hip=0.8, knee=1.6, ankle=0.3)
    leg(P, "R", hip=0.7, knee=1.5, ankle=0.3)
    arm(P, "L", fwd=0.9, elbow=1.6, out=0.3, curl=0.6)
    arm(P, "R", fwd=0.9, elbow=1.6, out=0.3, curl=0.6)
    fkey(f_c + 2, P, y=2.5, base=-DROP)
    # … and over along the stone onto his back, a bounce, the knees dropping.
    for d, roll, y, kn in ((4, 1.3, 2.68, 1.2), (6, 2.3, 2.8, 0.9), (8, math.pi + 0.08, 2.88, 0.7), (12, math.pi + 0.02, 2.9, 0.55)):
        P = {}
        torso(P, lean=0.05, look=0.3 if d < 12 else 0.1, hp=1.5 if d < 8 else 1.6, hroll=roll)
        leg(P, "L", hip=0.3, knee=kn, ankle=0.3, out=0.06)
        leg(P, "R", hip=0.25, knee=kn - 0.1, ankle=0.3, out=0.06)
        # (flung out along the stone as his back hits it, not held up off it)
        if d < 8:
            arm(P, "L", fwd=0.7, elbow=1.8, out=0.25, curl=0.7)
            arm(P, "R", fwd=0.7, elbow=1.8, out=0.25, curl=0.7)
        else:
            arm(P, "L", fwd=0.25, elbow=0.4, out=0.95, curl=0.4)
            arm(P, "R", fwd=0.15, elbow=0.45, out=0.65, curl=0.4)
        fkey(f_c + d, P, y=y, base=-DROP)
    # Flat on his back, winded, and alive to the end of the shot (keyed every 3 frames: on sparse keys he
    # lay still for the last 2 s): the chest heaving, slowing; a hand comes up to his head, then down to
    # his ribs; the left knee draws up and lets go; the head rolls, dazed, and lifts once to look.
    def bump(t, a, b, r=0.5):
        return ease((t - a) / r) * (1 - ease((t - b) / r))
    for fr in range(56, LIVE_END + 1, 3):
        t = (fr - 56) / FPS
        br = 0.5 - 0.5 * math.cos(2 * math.pi * t / (0.8 + 0.4 * min(1.0, t / 5)))
        head = bump(t, 0.8, 2.6, 0.6)       # right hand to the forehead
        ribs = bump(t, 3.6, 5.6, 0.6)       # left hand to the ribs
        knee = bump(t, 1.8, 3.4, 0.7)       # the left knee drawn up
        look = bump(t, 4.2, 5.0, 0.4)       # the head lifts to look down at himself
        P = {}
        torso(P, lean=-0.06 * look, look=0.15 + 0.45 * look - 0.05 * br, hp=1.62, hroll=math.pi + 0.08,
              head_yaw=0.35 * math.sin(t * 0.9) * (1 - look), head_roll=0.08 * math.sin(t * 0.7), breath=0.09 * br)
        leg(P, "L", hip=0.12 + 0.75 * knee, knee=0.25 + 1.35 * knee, ankle=0.05 - 0.3 * knee, out=0.1 + 0.05 * knee)
        leg(P, "R", hip=0.05 + 0.06 * math.sin(t * 0.6), knee=0.15 + 0.08 * max(0.0, math.sin(t * 0.6)), ankle=0.2, out=0.12)
        # (the arm out along the stone, not behind his back: there the elbow propped him ~15 cm off it)
        arm(P, "L", fwd=0.25 - 0.1 * ribs, elbow=0.4 + 1.5 * ribs, out=0.95 - 0.7 * ribs, twist=-1.1 * ribs, curl=0.4 + 0.3 * ribs)
        arm(P, "R", fwd=0.15 + 1.95 * head, elbow=0.45 + 1.65 * head, out=0.65 - 0.3 * head, curl=0.4 + 0.2 * head,
            wrist=-0.3 * head)
        # On his back: the root from the body lying flat (the limbs move over the stone; propped on a heel
        # or an elbow he hovered ~15 cm off it).
        B = dict(P)
        torso(B, lean=0.0, look=0.15, hp=1.62, hroll=math.pi + 0.08)
        leg(B, "L", hip=0.0, knee=0.0, ankle=0.0)
        leg(B, "R", hip=0.0, knee=0.0, ankle=0.0)
        arm(B, "L", fwd=0.3, elbow=0.2, out=0.9)
        arm(B, "R", fwd=0.3, elbow=0.2, out=0.9)
        key(fr, P, z=floor_z(B, 0.0, 2.92) - DROP, y=2.92)


# ------------------------------------------------------------------ look-dev previews
def _ground():
    if "ground" in bpy.data.objects:
        return
    bpy.ops.mesh.primitive_plane_add(size=8, location=(0, 0, 0))
    g = bpy.context.active_object
    g.name = "ground"
    m = bpy.data.materials.new("ground")
    m.use_nodes = True
    m.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = hexcol("#8c7a64")
    g.data.materials.append(m)


def shot(rig, action, frame, cam, target=(0, 0, 0.9), tag=None, lens=40, res=(480, 540)):
    rig.animation_data.action = bpy.data.actions[action]
    bpy.context.scene.frame_set(frame)
    path = f"{CACHE}/runner_{tag or action}_{frame}.png"
    preview(path, cam, target, lens=lens, res=res, samples=10, sun=(40, 0, 130))
    return path


def previews(rig, which):
    _ground()
    side = (3.6, 0.35, 1.0)
    if which in ("model", "all"):
        shot(rig, "idle", 1, (0.9, 3.0, 1.5), (0, 0, 1.05), tag="front", lens=45)
        shot(rig, "idle", 1, (0.5, -3.2, 1.6), (0, 0, 1.1), tag="back", lens=45)
        shot(rig, "idle", 1, (0.35, 0.9, 1.68), (0, 0.02, 1.6), tag="face", lens=60, res=(480, 480))
        shot(rig, "idle", 1, (-0.9, 0.7, 1.75), (0, 0.0, 1.55), tag="face34", lens=50, res=(480, 480))
        shot(rig, "idle", 1, (0.9, 0.5, 0.35), (0.1, 0.05, 0.25), tag="boots", lens=50, res=(480, 480))
        shot(rig, "idle", 1, (0.75, 0.55, 1.0), (0.26, 0.0, 0.88), tag="hand", lens=60, res=(480, 480))
    if which in ("run", "all"):
        for f in (1, 4, 8, 12, 15, 19):
            shot(rig, "run", f, side)
        for f in (1, 4, 7, 10, 13, 16):
            shot(rig, "sprint", f, side)
        for f in (1, 5, 9):
            shot(rig, "sprint", f, (0.4, -3.6, 1.8), tag="sprintback")
        for f in (1, 4, 7, 9, 13, 16, 19, 23):
            shot(rig, "start", f, side)
    if which in ("react", "all"):
        for f in (9, 19, 29, 46, 78):
            shot(rig, "fall_chasm", f, (2.6, 2.4, 1.3))
        for f in (9, 19, 32, 62):
            shot(rig, "fall_gate", f, (2.6, 2.4, 1.3))
        for f in (8, 22, 72):
            shot(rig, "fall_rock", f, (2.6, 2.4, 1.3))
        for f in (13, 30, 55, 84, 98):
            shot(rig, "win", f, (1.4, 3.2, 1.4))
        for f in (1, 50, 90):
            shot(rig, "idle", f, (1.4, 3.2, 1.4))
    if which == "obst":
        for name, frames in (("jump_log", (6, 12, 19, 21)), ("leap_gap", (7, 12, 18, 22, 27)), ("slide", (7, 12, 18, 26)),
                             ("vault", (6, 10, 13, 16)), ("turn_cut_L", (9, 13)), ("stumble_land", (3, 6, 9))):
            for f in frames:
                shot(rig, name, f, (2.6, 2.4, 1.3))
        for f in (9, 13):
            shot(rig, "turn_cut_L", f, (0.3, -3.6, 1.2), tag="tcback")
    if which == "cel":
        for name, frames in (("win_cheer", (16, 21, 33, 63, 120)), ("win_cheer_big", (21, 39, 66, 74, 90, 130))):
            for f in frames:
                shot(rig, name, f, (1.4, 3.2, 1.4) if False else (2.6, 2.4, 1.3))
    if which in ("react2", "all"):
        for name, frames in (("fall_start", (6, 12, 26, 70)), ("fall_gate_b", (10, 16, 24, 80)), ("fall_rock_b", (9, 16, 60)),
                             ("fall_chasm_b", (10, 16, 26, 72)), ("win_cheer", (11, 26, 33, 110)),
                             ("win_salute", (34, 46, 54, 68, 100)), ("win_leap", (9, 14, 20, 27, 60)), ("dash", (1, 5, 9))):
            for f in frames:
                cam = (3.6, 0.35, 1.0) if name == "dash" else (2.6, 2.4, 1.3)
                shot(rig, name, f, cam)
