"""Generates the small skinned test character used by examples/21-animation and the P6 demo: a three-segment "worm" figure
(hips -> spine -> head, plus an arm chain off the spine) as a binary glTF with a skin, the clips idle / walk / wave and one
morph target ("puff"). Deterministic output; run `python tools/gen_test_character.py <out.glb>`."""
import json
import math
import struct
import sys


def box(cx, cy, cz, hx, hy, hz):
    """Returns (positions, normals, indices) of an axis-aligned box."""
    faces = [
        ((1, 0, 0), [(1, -1, -1), (1, 1, -1), (1, 1, 1), (1, -1, 1)]),
        ((-1, 0, 0), [(-1, -1, 1), (-1, 1, 1), (-1, 1, -1), (-1, -1, -1)]),
        ((0, 1, 0), [(-1, 1, -1), (-1, 1, 1), (1, 1, 1), (1, 1, -1)]),
        ((0, -1, 0), [(-1, -1, 1), (-1, -1, -1), (1, -1, -1), (1, -1, 1)]),
        ((0, 0, 1), [(-1, -1, 1), (1, -1, 1), (1, 1, 1), (-1, 1, 1)]),
        ((0, 0, -1), [(1, -1, -1), (-1, -1, -1), (-1, 1, -1), (1, 1, -1)]),
    ]
    pos, nrm, idx = [], [], []
    for n, corners in faces:
        base = len(pos)
        for c in corners:
            pos.append((cx + c[0] * hx, cy + c[1] * hy, cz + c[2] * hz))
            nrm.append(n)
        idx += [base, base + 1, base + 2, base, base + 2, base + 3]
    return pos, nrm, idx


def subdivided_column(cx, y0, y1, hx, hz, rings):
    """A box column from y0 to y1 with `rings` horizontal subdivisions (so that bending looks smooth)."""
    pos, nrm, idx = [], [], []
    ring_ys = [y0 + (y1 - y0) * i / rings for i in range(rings + 1)]
    sides = [((0, 0, 1), [(-1, 0, 1), (1, 0, 1)]), ((0, 0, -1), [(1, 0, -1), (-1, 0, -1)]),
             ((1, 0, 0), [(1, 0, 1), (1, 0, -1)]), ((-1, 0, 0), [(-1, 0, -1), (-1, 0, 1)])]
    for n, (a, b) in sides:
        for r in range(rings):
            base = len(pos)
            for (px, _, pz), y in ((a, ring_ys[r]), (b, ring_ys[r]), (b, ring_ys[r + 1]), (a, ring_ys[r + 1])):
                pos.append((cx + px * hx, y, pz * hz))
                nrm.append(n)
            idx += [base, base + 1, base + 2, base, base + 2, base + 3]
    base = len(pos)
    for px, pz in ((-1, 1), (1, 1), (1, -1), (-1, -1)):
        pos.append((cx + px * hx, y1, pz * hz)); nrm.append((0, 1, 0))
    idx += [base, base + 1, base + 2, base, base + 2, base + 3]
    base = len(pos)
    for px, pz in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
        pos.append((cx + px * hx, y0, pz * hz)); nrm.append((0, -1, 0))
    idx += [base, base + 1, base + 2, base, base + 2, base + 3]
    return pos, nrm, idx


def quat_axis(axis, angle):
    s = math.sin(angle / 2)
    return [axis[0] * s, axis[1] * s, axis[2] * s, math.cos(angle / 2)]


def main(out_path):
    # Nodes (7 hand: IK end of the arm): 0 root, 1 hips (y=0.9), 2 spine (+0.4), 3 head (+0.45), 4 upperArm (x=+0.25 from spine), 5 forearm (+0.3), 6 mesh node.
    names = ["root", "hips", "spine", "head", "upperArm", "foreArm", "body", "hand"]
    translations = [(0, 0, 0), (0, 0.9, 0), (0, 0.4, 0), (0, 0.45, 0), (0.25, 0.3, 0), (0.3, 0, 0), (0, 0, 0), (0.3, 0, 0)]
    parents = [-1, 0, 1, 2, 2, 4, -1, 5]
    world_y = [0, 0.9, 1.3, 1.75]
    joints = [1, 2, 3, 4, 5]
    # Geometry: legs-less trunk (hips..spine, 0.9..1.3), neck/head (1.3..1.75) and an arm along +x.
    parts = []   # (positions, normals, indices, jointA, jointB, blendStart, blendEnd on y)
    pos, nrm, idx = [], [], []
    jidx, jw = [], []

    def add(p, n, i, assign):
        base = len(pos)
        pos.extend(p); nrm.extend(n); idx.extend([base + k for k in i])
        for v in p:
            a, w = assign(v)
            jidx.append(a); jw.append(w)

    p, n, i = subdivided_column(0, 0.0, 1.3, 0.18, 0.12, 8)
    # Lower body is rigid to the hips joint, upper trunk blends hips -> spine.
    def lower_assign(v):
        y = v[1]
        if y <= 0.9:
            return (0, 0, 0, 0), (1, 0, 0, 0)
        t = max(0.0, min(1.0, (y - 0.9) / 0.4))
        return (0, 1, 0, 0), (1 - t, t, 0, 0)
    add(p, n, i, lower_assign)

    p, n, i = subdivided_column(0, 1.3, 1.75, 0.1, 0.1, 4)
    def head_assign(v):
        t = max(0.0, min(1.0, (v[1] - 1.3) / 0.15))
        return (1, 2, 0, 0), (1 - t, t, 0, 0)
    add(p, n, i, head_assign)

    # Arm: a box along +x from x=0.25 to 0.85 at height 1.6 (spine 1.3 + 0.3 = 1.6), blended upperArm -> foreArm.
    arm_pos, arm_nrm, arm_idx = [], [], []
    rings = 6
    xs = [0.25 + 0.6 * k / rings for k in range(rings + 1)]
    sides = [((0, 1, 0), [(0, 1, 1), (0, 1, -1)]), ((0, -1, 0), [(0, -1, -1), (0, -1, 1)]),
             ((0, 0, 1), [(0, -1, 1), (0, 1, 1)]), ((0, 0, -1), [(0, 1, -1), (0, -1, -1)])]
    for nrm_dir, (a, b) in sides:
        for r in range(rings):
            base = len(arm_pos)
            for (px, py, pz), x in ((a, xs[r]), (b, xs[r]), (b, xs[r + 1]), (a, xs[r + 1])):
                arm_pos.append((x, 1.6 + py * 0.05, pz * 0.05)); arm_nrm.append(nrm_dir)
            arm_idx += [base, base + 2, base + 1, base, base + 3, base + 2]
    base = len(arm_pos)
    for py, pz in ((-1, 1), (1, 1), (1, -1), (-1, -1)):
        arm_pos.append((0.85, 1.6 + py * 0.05, pz * 0.05)); arm_nrm.append((1, 0, 0))
    arm_idx += [base, base + 2, base + 1, base, base + 3, base + 2]
    def arm_assign(v):
        t = max(0.0, min(1.0, (v[0] - 0.45) / 0.2))
        return (3, 4, 0, 0), (1 - t, t, 0, 0)
    add(arm_pos, arm_nrm, arm_idx, arm_assign)

    # Morph target "puff": every vertex moves along its normal by 0.06 m.
    puff = [tuple(0.06 * c for c in nv) for nv in nrm]

    # Inverse bind matrices (translation only rest pose): inverse of the joint's world translation.
    joint_world = {1: (0, 0.9, 0), 2: (0, 1.3, 0), 3: (0, 1.75, 0), 4: (0.25, 1.6, 0), 5: (0.55, 1.6, 0)}
    ibm = []
    for j in joints:
        w = joint_world[j]
        ibm += [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -w[0], -w[1], -w[2], 1]

    # Animations.
    def track(node, path, times, values):
        return (node, path, times, values)
    idle_t = [0.0, 1.0, 2.0]
    idle = [track(2, "rotation", idle_t, [quat_axis((0, 0, 1), a) for a in (0.0, 0.05, 0.0)]),
            track(3, "rotation", idle_t, [quat_axis((1, 0, 0), a) for a in (0.0, -0.04, 0.0)])]
    walk_t = [0.0, 0.25, 0.5, 0.75, 1.0]
    walk = [track(1, "translation", walk_t, [(0, 0.9 + d, 0) for d in (0, 0.04, 0, 0.04, 0)]),
            track(2, "rotation", walk_t, [quat_axis((0, 1, 0), a) for a in (0.0, 0.18, 0.0, -0.18, 0.0)]),
            track(4, "rotation", walk_t, [quat_axis((0, 0, 1), a) for a in (0.0, 0.3, 0.0, -0.3, 0.0)])]
    wave_t = [0.0, 0.25, 0.5, 0.75, 1.0]
    wave = [track(4, "rotation", wave_t, [quat_axis((0, 0, 1), 1.2)] * 5),
            track(5, "rotation", wave_t, [quat_axis((0, 0, 1), a) for a in (0.0, 0.7, 0.0, -0.7, 0.0)])]
    puff_anim = [track(6, "weights", [0.0, 1.0, 2.0], [0.0, 1.0, 0.0])]

    # Binary buffer.
    blob = bytearray()
    views, accessors = [], []

    def add_view(data, target=None):
        while len(blob) % 4:
            blob.append(0)
        views.append({"buffer": 0, "byteOffset": len(blob), "byteLength": len(data), **({"target": target} if target else {})})
        blob.extend(data)
        return len(views) - 1

    def add_acc(view, ctype, count, atype, mn=None, mx=None):
        a = {"bufferView": view, "componentType": ctype, "count": count, "type": atype}
        if mn is not None:
            a["min"], a["max"] = mn, mx
        accessors.append(a)
        return len(accessors) - 1

    flat = lambda rows: [c for r in rows for c in r]
    pmin = [min(p[k] for p in pos) for k in range(3)]
    pmax = [max(p[k] for p in pos) for k in range(3)]
    a_pos = add_acc(add_view(struct.pack(f"<{len(pos) * 3}f", *flat(pos)), 34962), 5126, len(pos), "VEC3", pmin, pmax)
    a_nrm = add_acc(add_view(struct.pack(f"<{len(nrm) * 3}f", *flat(nrm)), 34962), 5126, len(nrm), "VEC3")
    a_jnt = add_acc(add_view(struct.pack(f"<{len(jidx) * 4}B", *flat(jidx)), 34962), 5121, len(jidx), "VEC4")
    a_wgt = add_acc(add_view(struct.pack(f"<{len(jw) * 4}f", *flat(jw)), 34962), 5126, len(jw), "VEC4")
    a_idx = add_acc(add_view(struct.pack(f"<{len(idx)}H", *idx), 34963), 5123, len(idx), "SCALAR")
    a_puff = add_acc(add_view(struct.pack(f"<{len(puff) * 3}f", *flat(puff)), 34962), 5126, len(puff), "VEC3",
                     [min(p[k] for p in puff) for k in range(3)], [max(p[k] for p in puff) for k in range(3)])
    a_ibm = add_acc(add_view(struct.pack(f"<{len(ibm)}f", *ibm)), 5126, len(joints), "MAT4")

    samplers, channels, anims = [], [], []

    def add_clip(name, tracks):
        smp, chn = [], []
        for node, path, times, values in tracks:
            t_acc = add_acc(add_view(struct.pack(f"<{len(times)}f", *times)), 5126, len(times), "SCALAR", [min(times)], [max(times)])
            comps = 4 if path == "rotation" else 3 if path == "translation" else 1
            vals = [c for v in values for c in (v if isinstance(v, (list, tuple)) else (v,))]
            v_acc = add_acc(add_view(struct.pack(f"<{len(vals)}f", *vals)), 5126, len(values), {1: "SCALAR", 3: "VEC3", 4: "VEC4"}[comps])
            smp.append({"input": t_acc, "output": v_acc, "interpolation": "LINEAR"})
            chn.append({"sampler": len(smp) - 1, "target": {"node": node, "path": path}})
        anims.append({"name": name, "samplers": smp, "channels": chn})

    add_clip("idle", idle)
    add_clip("walk", walk)
    add_clip("wave", wave)
    add_clip("puff", puff_anim)

    nodes = []
    for i, name in enumerate(names):
        n = {"name": name}
        if translations[i] != (0, 0, 0):
            n["translation"] = list(translations[i])
        kids = [k for k in range(len(names)) if parents[k] == i]
        if kids:
            n["children"] = kids
        nodes.append(n)
    nodes[6]["mesh"] = 0
    nodes[6]["skin"] = 0
    doc = {
        "asset": {"version": "2.0", "generator": "nova gen_test_character"},
        "scene": 0, "scenes": [{"nodes": [0, 6]}],
        "nodes": nodes,
        "skins": [{"joints": joints, "inverseBindMatrices": a_ibm, "skeleton": 1}],
        "meshes": [{"name": "body", "weights": [0.0],
                    "primitives": [{"attributes": {"POSITION": a_pos, "NORMAL": a_nrm, "JOINTS_0": a_jnt, "WEIGHTS_0": a_wgt},
                                    "indices": a_idx, "material": 0, "targets": [{"POSITION": a_puff}]}],
                    "extras": {"targetNames": ["puff"]}}],
        "materials": [{"name": "skin", "pbrMetallicRoughness": {"baseColorFactor": [0.85, 0.55, 0.35, 1], "metallicFactor": 0.0, "roughnessFactor": 0.6}}],
        "animations": anims,
        "buffers": [{"byteLength": len(blob)}], "bufferViews": views, "accessors": accessors,
    }
    js = json.dumps(doc, separators=(",", ":")).encode()
    while len(js) % 4:
        js += b" "
    while len(blob) % 4:
        blob.append(0)
    total = 12 + 8 + len(js) + 8 + len(blob)
    with open(out_path, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total))
        f.write(struct.pack("<II", len(js), 0x4E4F534A) + js)
        f.write(struct.pack("<II", len(blob), 0x004E4942) + bytes(blob))
    print(f"wrote {out_path}: {len(pos)} vertices, {len(idx) // 3} triangles, {len(joints)} joints, {len(anims)} clips")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "character.glb")
