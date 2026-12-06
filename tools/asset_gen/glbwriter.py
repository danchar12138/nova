"""A tiny glTF 2.0 binary writer for the generators and the sample sets: positions, normals, UVs, tangents and indices of several meshes, plus materials.

    write_glb("crate.glb", [{"positions": [...], "normals": [...], "uvs": [...], "indices": [...], "material": 0}], [{"name": "wood", ...}])

A mesh dict has `positions` (list of xyz), optional `normals`, `uvs`, `tangents` (xyzw), `indices` (flat list) and `material` (index or None).
Materials are plain glTF material objects; `images` is a list of glTF image objects (usually {"uri": "wood.png"}) and `textures` maps
texture index -> image index (default: texture i uses image i).
"""
import json
import math
import struct


def _pad(data, fill=b"\x00"):
    return data + fill * ((4 - len(data) % 4) % 4)


def write_glb(path, meshes, materials=None, images=None, textures=None, name="asset"):
    blob = bytearray()
    views, accessors, prims = [], [], []

    def add(data, target, count, ctype, atype, mn=None, mx=None):
        views.append({"buffer": 0, "byteOffset": len(blob), "byteLength": len(data), **({"target": target} if target else {})})
        blob.extend(_pad(bytes(data)))
        acc = {"bufferView": len(views) - 1, "componentType": ctype, "count": count, "type": atype}
        if mn is not None:
            acc["min"], acc["max"] = mn, mx
        accessors.append(acc)
        return len(accessors) - 1

    gltf_meshes = []
    for mi, m in enumerate(meshes):
        pos = m["positions"]
        flat = [c for p in pos for c in p]
        finite = [p for p in pos if all(math.isfinite(c) for c in p)]
        mn = [min(p[k] for p in finite) for k in range(3)] if finite else [0, 0, 0]
        mx = [max(p[k] for p in finite) for k in range(3)] if finite else [0, 0, 0]
        attrs = {"POSITION": add(struct.pack(f"<{len(flat)}f", *flat), 34962, len(pos), 5126, "VEC3", mn, mx)}
        for key, semantic, n, atype in (("normals", "NORMAL", 3, "VEC3"), ("uvs", "TEXCOORD_0", 2, "VEC2"), ("tangents", "TANGENT", 4, "VEC4")):
            if m.get(key):
                f = [c for v in m[key] for c in v]
                attrs[semantic] = add(struct.pack(f"<{len(f)}f", *f), 34962, len(m[key]), 5126, atype)
        idx = m["indices"]
        prim = {"attributes": attrs, "indices": add(struct.pack(f"<{len(idx)}I", *idx), 34963, len(idx), 5125, "SCALAR"), "mode": 4}
        if m.get("material") is not None:
            prim["material"] = m["material"]
        gltf_meshes.append({"name": m.get("name", f"mesh{mi}"), "primitives": [prim]})
    doc = {
        "asset": {"version": "2.0", "generator": "nova asset"},
        "scene": 0, "scenes": [{"nodes": list(range(len(meshes)))}],
        "nodes": [{"mesh": i, "name": gltf_meshes[i]["name"]} for i in range(len(meshes))],
        "meshes": gltf_meshes, "accessors": accessors, "bufferViews": views,
        "buffers": [{"byteLength": len(blob)}],
    }
    if materials:
        doc["materials"] = materials
    if images:
        doc["images"] = images
        doc["textures"] = [{"source": s} for s in (textures if textures is not None else range(len(images)))]
        doc["samplers"] = [{}]
    text = _pad(json.dumps(doc, separators=(",", ":")).encode("utf-8"), b" ")
    binary = _pad(bytes(blob))
    total = 12 + 8 + len(text) + 8 + len(binary)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total))
        f.write(struct.pack("<II", len(text), 0x4E4F534A) + text)
        f.write(struct.pack("<II", len(binary), 0x004E4942) + binary)


def box(size=(1.0, 1.0, 1.0), center=(0.0, 0.5, 0.0), material=0, uv=True, normals=True, tangents=False):
    """An axis aligned box as a mesh dict (24 vertices, outward normals, counter clockwise triangles)."""
    sx, sy, sz = (s / 2 for s in size)
    cx, cy, cz = center
    faces = [((1, 0, 0), (0, 0, -1), (0, 1, 0)), ((-1, 0, 0), (0, 0, 1), (0, 1, 0)), ((0, 1, 0), (1, 0, 0), (0, 0, -1)),
             ((0, -1, 0), (1, 0, 0), (0, 0, 1)), ((0, 0, 1), (1, 0, 0), (0, 1, 0)), ((0, 0, -1), (-1, 0, 0), (0, 1, 0))]
    pos, nor, uvs, tan, idx = [], [], [], [], []
    for n, u, v in faces:
        base = len(pos)
        for a, b in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            pos.append((cx + sx * (n[0] + a * u[0] + b * v[0]), cy + sy * (n[1] + a * u[1] + b * v[1]), cz + sz * (n[2] + a * u[2] + b * v[2])))
            nor.append(n)
            uvs.append(((a + 1) / 2, 1 - (b + 1) / 2))
            tan.append((u[0], u[1], u[2], 1.0))
        idx += [base, base + 1, base + 2, base, base + 2, base + 3]
    m = {"positions": pos, "indices": idx, "material": material}
    if normals:
        m["normals"] = nor
    if uv:
        m["uvs"] = uvs
    if tangents:
        m["tangents"] = tan
    return m


def cylinder(radius=0.5, height=1.0, segments=24, base=0.0, material=0):
    """A closed cylinder standing on y = base."""
    pos, nor, uvs, idx = [], [], [], []
    for i in range(segments + 1):
        a = 2 * math.pi * i / segments
        c, s = math.cos(a), math.sin(a)
        pos += [(c * radius, base, s * radius), (c * radius, base + height, s * radius)]
        nor += [(c, 0, s)] * 2
        uvs += [(i / segments, 1), (i / segments, 0)]
    for i in range(segments):
        a = 2 * i
        idx += [a, a + 1, a + 2, a + 1, a + 3, a + 2]
    for top in (False, True):
        y = base + height if top else base
        centre = len(pos)
        pos.append((0, y, 0))
        nor.append((0, 1 if top else -1, 0))
        uvs.append((0.5, 0.5))
        for i in range(segments + 1):
            a = 2 * math.pi * i / segments
            pos.append((math.cos(a) * radius, y, math.sin(a) * radius))
            nor.append((0, 1 if top else -1, 0))
            uvs.append((0.5 + 0.5 * math.cos(a), 0.5 + 0.5 * math.sin(a)))
        for i in range(segments):
            idx += [centre, centre + 2 + i, centre + 1 + i] if top else [centre, centre + 1 + i, centre + 2 + i]
    return {"positions": pos, "normals": nor, "uvs": uvs, "indices": idx, "material": material}


def sphere(radius=0.5, rings=12, segments=24, center=(0.0, 0.5, 0.0), material=0):
    pos, nor, uvs, idx = [], [], [], []
    for r in range(rings + 1):
        phi = math.pi * r / rings
        for s in range(segments + 1):
            th = 2 * math.pi * s / segments
            n = (math.sin(phi) * math.cos(th), math.cos(phi), math.sin(phi) * math.sin(th))
            pos.append((center[0] + n[0] * radius, center[1] + n[1] * radius, center[2] + n[2] * radius))
            nor.append(n)
            uvs.append((s / segments, r / rings))
    for r in range(rings):
        for s in range(segments):
            a = r * (segments + 1) + s
            b = a + segments + 1
            idx += [a, a + 1, b, a + 1, b + 1, b]
    return {"positions": pos, "normals": nor, "uvs": uvs, "indices": idx, "material": material}
