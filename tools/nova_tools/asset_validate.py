"""Asset validation report (PLAN 7.2 / P13): checks glTF/GLB models, PNG textures and WAV sounds for the mistakes authors (and generators) make.

    python tools/nova.py asset validate <file|dir> ... [--json] [--report out.json]

Every finding has a severity (error: the asset must not be used; warning: probably wrong; info), a rule code, the place it was found
(file, mesh, material, texture ...) and a message with the measured number. The glTF rule codes that the engine's baker already reports
(`nova cook`, docs/architecture/asset.md) keep their names; this validator adds the geometry, UV/tangent, texture and sound rules.
"""
import json
import math
import struct
import wave
from pathlib import Path

ERROR, WARNING, INFO = "error", "warning", "info"

# rule code -> (default severity, one line description); the table is also the documentation of the rules (docs/architecture/asset.md)
RULES = {
    "unreadable": (ERROR, "the file cannot be parsed"),
    "no-geometry": (ERROR, "a model without any triangle"),
    "scale-large": (WARNING, "larger than 2000 m (centimeter/millimeter export)"),
    "scale-huge": (ERROR, "larger than 100 km"),
    "scale-small": (WARNING, "smaller than 1 cm across"),
    "axis": (WARNING, "far taller than wide, or lying along Z: Y is up in glTF"),
    "pivot": (INFO, "the model does not stand on its origin (lowest point far below or above y = 0)"),
    "triangles": (WARNING, "very high triangle count (> 1M for one mesh)"),
    "triangles-excessive": (ERROR, "more than 20M triangles in the file"),
    "nan-position": (ERROR, "NaN or infinite vertex position"),
    "degenerate-triangles": (WARNING, "more than 1% of the triangles have zero area"),
    "index-out-of-range": (ERROR, "an index points past the vertex array"),
    "buffer-range": (ERROR, "an accessor reads outside its buffer"),
    "missing-normals": (WARNING, "a mesh without normals (flat shading cannot be recovered without knowing the intent)"),
    "missing-uv": (ERROR, "a textured material on a mesh without UV coordinates"),
    "missing-tangents": (INFO, "a normal-mapped mesh without tangents (the engine computes them)"),
    "missing-texture": (ERROR, "a texture file that does not exist"),
    "bad-texture": (ERROR, "a texture file that cannot be decoded"),
    "texture-format": (WARNING, "a texture format the engine does not import (use PNG or JPEG)"),
    "texture-npot": (INFO, "texture size is not a power of two (mip chains and block compression prefer it)"),
    "texture-large": (WARNING, "texture larger than 8192 pixels"),
    "texture-small": (INFO, "texture smaller than 4 pixels"),
    "texture-blank": (WARNING, "a texture with a single color (nothing painted)"),
    "texture-unused": (INFO, "a texture no material uses"),
    "normal-map-invalid": (WARNING, "a normal map whose average is not the flat normal (0.5, 0.5, 1)"),
    "base-color-dark": (WARNING, "base color almost black (< 2% reflectance)"),
    "base-color-bright": (WARNING, "base color almost white (> 95% reflectance)"),
    "metalness-intermediate": (WARNING, "metalness is neither 0 nor 1 and has no texture"),
    "roughness-zero": (WARNING, "roughness 0: a perfect mirror aliases"),
    "emissive-bright": (WARNING, "emissive strength above 50"),
    "material-count": (WARNING, "more than 64 materials in one file (draw call and bindless table cost)"),
    "joints": (ERROR, "a skin with more than 256 joints (GPU skinning limit)"),
    "audio-silent": (ERROR, "a sound without signal"),
    "audio-clipping": (WARNING, "more than 0.5% of the samples are at full scale"),
    "audio-dc-offset": (WARNING, "the mean of the signal is not zero"),
    "audio-rate": (INFO, "unusual sample rate"),
    "audio-short": (INFO, "shorter than 20 ms"),
}


class Report:
    def __init__(self, path):
        self.path = str(path)
        self.findings = []
        self.stats = {}

    def add(self, code, where, message, severity=None):
        self.findings.append({"severity": severity or RULES[code][0], "code": code, "where": where, "message": message})

    @property
    def errors(self):
        return [f for f in self.findings if f["severity"] == ERROR]

    def to_json(self):
        return {"file": self.path, "stats": self.stats, "findings": self.findings, "ok": not self.errors,
                "counts": {s: sum(1 for f in self.findings if f["severity"] == s) for s in (ERROR, WARNING, INFO)}}


PNG_SIGNATURE = bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
COMPONENT = {5120: ("b", 1), 5121: ("B", 1), 5122: ("h", 2), 5123: ("H", 2), 5125: ("I", 4), 5126: ("f", 4)}
TYPE_COUNT = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT2": 4, "MAT3": 9, "MAT4": 16}


class Gltf:
    def __init__(self, path):
        path = Path(path)
        raw = path.read_bytes()
        self.dir = path.parent
        self.glb = None
        if raw[:4] == b"glTF":
            version, total = struct.unpack_from("<II", raw, 4)
            offset = 12
            chunks = {}
            while offset + 8 <= len(raw):
                length, kind = struct.unpack_from("<II", raw, offset)
                chunks[kind] = raw[offset + 8:offset + 8 + length]
                offset += 8 + length
            self.doc = json.loads(chunks[0x4E4F534A].decode("utf-8"))
            self.glb = chunks.get(0x004E4942)
        else:
            self.doc = json.loads(raw.decode("utf-8"))
        self.buffers = {}

    def buffer(self, index):
        if index in self.buffers:
            return self.buffers[index]
        b = self.doc["buffers"][index]
        if "uri" not in b:
            data = self.glb or b""
        elif b["uri"].startswith("data:"):
            import base64
            data = base64.b64decode(b["uri"].split(",", 1)[1])
        else:
            from urllib.parse import unquote
            p = self.dir / unquote(b["uri"])
            data = p.read_bytes() if p.exists() else None
        self.buffers[index] = data
        return data

    def read(self, accessor_index, report, where):
        """The accessor's elements as a list of tuples (floats or ints), or None when the data is not readable."""
        a = self.doc["accessors"][accessor_index]
        if "bufferView" not in a:
            return [tuple([0] * TYPE_COUNT[a["type"]])] * a["count"]
        view = self.doc["bufferViews"][a["bufferView"]]
        data = self.buffer(view["buffer"])
        fmt, size = COMPONENT[a["componentType"]]
        n = TYPE_COUNT[a["type"]]
        stride = view.get("byteStride") or size * n
        start = view.get("byteOffset", 0) + a.get("byteOffset", 0)
        end = start + stride * (a["count"] - 1) + size * n if a["count"] else start
        if data is None or end > len(data):
            report.add("buffer-range", where, f"accessor {accessor_index} needs bytes up to {end} but the buffer has {0 if data is None else len(data)}")
            return None
        return [struct.unpack_from("<" + fmt * n, data, start + i * stride) for i in range(a["count"])]


def mat_mul(a, b):
    return [sum(a[k * 4 + r] * b[c * 4 + k] for k in range(4)) for c in range(4) for r in range(4)]


def node_matrix(node):
    if "matrix" in node:
        return list(node["matrix"])
    tx, ty, tz = node.get("translation", [0, 0, 0])
    qx, qy, qz, qw = node.get("rotation", [0, 0, 0, 1])
    sx, sy, sz = node.get("scale", [1, 1, 1])
    r = [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qz * qw), 2 * (qx * qz - qy * qw), 0,
         2 * (qx * qy - qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz + qx * qw), 0,
         2 * (qx * qz + qy * qw), 2 * (qy * qz - qx * qw), 1 - 2 * (qx * qx + qy * qy), 0, 0, 0, 0, 1]
    m = r[:]
    for c, s in enumerate((sx, sy, sz)):
        for k in range(3):
            m[c * 4 + k] *= s
    m[12], m[13], m[14] = tx, ty, tz
    return m


def validate_gltf(path, report, doctor_geometry=False):
    try:
        g = Gltf(path)
    except Exception as e:  # noqa: BLE001
        report.add("unreadable", Path(path).name, f"not a valid glTF/GLB: {e}")
        return
    doc = g.doc
    meshes = doc.get("meshes", [])
    materials = doc.get("materials", [])
    textures = doc.get("textures", [])
    images = doc.get("images", [])
    if not meshes:
        report.add("no-geometry", Path(path).name, "the file has no meshes")
        return
    # ---- textures first (missing, undecodable, sizes), remembering which image each texture uses
    used_images = set()
    for mi, m in enumerate(materials):
        name = m.get("name", f"material {mi}")
        for slot in ("baseColorTexture", "metallicRoughnessTexture"):
            t = (m.get("pbrMetallicRoughness") or {}).get(slot)
            if t is not None and t["index"] < len(textures):
                used_images.add(textures[t["index"]].get("source"))
        for slot in ("normalTexture", "occlusionTexture", "emissiveTexture"):
            t = m.get(slot)
            if t is not None and t["index"] < len(textures):
                used_images.add(textures[t["index"]].get("source"))
    image_info = {}
    for ii, im in enumerate(images):
        name = im.get("name") or im.get("uri") or f"image {ii}"
        if "uri" in im and not im["uri"].startswith("data:"):
            from urllib.parse import unquote
            p = g.dir / unquote(im["uri"])
            if not p.exists():
                report.add("missing-texture", name, f"texture file not found: {im['uri']}")
                continue
            info = validate_texture(p, report, where=name, normal_map=False)
            image_info[ii] = info
        if ii not in used_images:
            report.add("texture-unused", name, "no material uses this image")
    # ---- materials
    textured = set()
    normal_mapped = set()
    for mi, m in enumerate(materials):
        name = m.get("name", f"material {mi}")
        pbr = m.get("pbrMetallicRoughness") or {}
        has_base = "baseColorTexture" in pbr
        base = pbr.get("baseColorFactor", [1, 1, 1, 1])
        lum = 0.2126 * base[0] + 0.7152 * base[1] + 0.0722 * base[2]
        if not has_base and lum < 0.012:
            report.add("base-color-dark", name, f"base color is almost black ({lum:.3f}); real materials rarely reflect less than 2%")
        if not has_base and lum > 0.97:
            report.add("base-color-bright", name, f"base color is almost pure white ({lum:.3f}); real materials rarely reflect more than 95%")
        if has_base:
            info = image_info.get(textures[pbr["baseColorTexture"]["index"]].get("source")) if pbr["baseColorTexture"]["index"] < len(textures) else None
            if info and info.get("mean") is not None:
                if info["mean"] < 0.012:
                    report.add("base-color-dark", name, f"the base color texture averages {info['mean']:.3f}: almost black")
                if info["mean"] > 0.97:
                    report.add("base-color-bright", name, f"the base color texture averages {info['mean']:.3f}: almost white")
        metal = pbr.get("metallicFactor", 1.0)
        if "metallicRoughnessTexture" not in pbr and 0.15 < metal < 0.85:
            report.add("metalness-intermediate", name, f"metalness {metal:.2f} is neither 0 nor 1 and has no texture; physically a surface is metal or not")
        if "metallicRoughnessTexture" not in pbr and pbr.get("roughnessFactor", 1.0) < 0.02:
            report.add("roughness-zero", name, "roughness is 0: a perfect mirror produces aliasing; use at least 0.02")
        strength = (m.get("extensions") or {}).get("KHR_materials_emissive_strength", {}).get("emissiveStrength", 1.0)
        if strength > 50:
            report.add("emissive-bright", name, f"emissive strength {strength} is above 50; check the unit (nit)")
        if any(k in m for k in ("normalTexture",)):
            normal_mapped.add(mi)
        if has_base or "normalTexture" in m or "emissiveTexture" in m or "metallicRoughnessTexture" in pbr:
            textured.add(mi)
        if "normalTexture" in m:
            nt = textures[m["normalTexture"]["index"]] if m["normalTexture"]["index"] < len(textures) else None
            src = nt.get("source") if nt else None
            if src in image_info and image_info[src].get("normal_mean") is not None:
                nm = image_info[src]["normal_mean"]
                if abs(nm[0] - 0.5) > 0.12 or abs(nm[1] - 0.5) > 0.12 or nm[2] < 0.7:
                    report.add("normal-map-invalid", name, f"the normal map averages ({nm[0]:.2f}, {nm[1]:.2f}, {nm[2]:.2f}); a normal map averages (0.5, 0.5, 1): it is probably a color texture")
    if len(materials) > 64:
        report.add("material-count", Path(path).name, f"{len(materials)} materials in one file")
    # ---- geometry
    node_list = doc.get("nodes", [])
    scene_nodes = []
    scenes = doc.get("scenes", [])
    roots = scenes[doc.get("scene", 0)].get("nodes", []) if scenes else list(range(len(node_list)))
    lo = [math.inf] * 3
    hi = [-math.inf] * 3
    total_tris = 0

    def visit(index, parent):
        node = node_list[index]
        m = mat_mul(parent, node_matrix(node))
        scene_nodes.append((index, node, m))
        for c in node.get("children", []):
            visit(c, m)

    ident = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    if node_list:
        for r in roots:
            visit(r, ident)
    else:
        scene_nodes = [(None, {"mesh": i}, ident) for i in range(len(meshes))]
    seen_meshes = set()
    for index, node, m in scene_nodes:
        if "skin" in node:
            skin = doc["skins"][node["skin"]]
            if len(skin.get("joints", [])) > 256:
                report.add("joints", node.get("name", f"node {index}"), f"a skin with {len(skin['joints'])} joints; GPU skinning supports 256")
        if "mesh" not in node:
            continue
        mesh = meshes[node["mesh"]]
        mname = mesh.get("name", f"mesh {node['mesh']}")
        for pi, prim in enumerate(mesh.get("primitives", [])):
            where = f"{mname}/primitive {pi}"
            if prim.get("mode", 4) != 4:
                continue
            attrs = prim.get("attributes", {})
            if "POSITION" not in attrs:
                continue
            pos_acc = doc["accessors"][attrs["POSITION"]]
            # world bounding box from the accessor min/max (cheap) transformed by the node matrix
            if "min" in pos_acc and "max" in pos_acc:
                for cx in (0, 1):
                    for cy in (0, 1):
                        for cz in (0, 1):
                            p = (pos_acc["max"][0] if cx else pos_acc["min"][0], pos_acc["max"][1] if cy else pos_acc["min"][1], pos_acc["max"][2] if cz else pos_acc["min"][2])
                            w = [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]]
                            for k in range(3):
                                lo[k] = min(lo[k], w[k])
                                hi[k] = max(hi[k], w[k])
            key = (node["mesh"], pi)
            first = key not in seen_meshes
            seen_meshes.add(key)
            count = pos_acc["count"]
            tris = (doc["accessors"][prim["indices"]]["count"] if "indices" in prim else count) // 3
            if doctor_geometry:
                inspect_surface(g, report, prim, m, where, first, image_info)
            if first:
                total_tris += tris
                if tris > 1_000_000:
                    report.add("triangles", where, f"{tris} triangles in one primitive; consider simplifying (P8 virtualized geometry handles large counts)")
                if "NORMAL" not in attrs:
                    report.add("missing-normals", where, "no NORMAL attribute")
                mat = prim.get("material")
                if not doctor_geometry and mat is not None and mat in textured and "TEXCOORD_0" not in attrs:
                    report.add("missing-uv", where, f"material '{materials[mat].get('name', mat)}' uses textures but the mesh has no TEXCOORD_0")
                if mat is not None and mat in normal_mapped and "TANGENT" not in attrs and "TEXCOORD_0" in attrs:
                    report.add("missing-tangents", where, "normal mapped material without TANGENT: tangents are computed at import")
                # vertex data checks (bounded: at most 200k vertices are decoded)
                if count <= 200_000:
                    pos = g.read(attrs["POSITION"], report, where)
                    if pos:
                        bad = sum(1 for p in pos if not all(math.isfinite(v) for v in p))
                        if bad:
                            report.add("nan-position", where, f"{bad} of {count} vertices have NaN or infinite positions")
                        elif "indices" in prim:
                            idx = g.read(prim["indices"], report, where)
                            if idx:
                                flat = [i[0] for i in idx]
                                oob = sum(1 for i in flat if i >= count)
                                if oob:
                                    report.add("index-out-of-range", where, f"{oob} indices point past the {count} vertices")
                                else:
                                    degenerate = 0
                                    for t in range(0, len(flat) - 2, 3):
                                        a, b, c = pos[flat[t]], pos[flat[t + 1]], pos[flat[t + 2]]
                                        e1 = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
                                        e2 = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
                                        cr = (e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0])
                                        if cr[0] * cr[0] + cr[1] * cr[1] + cr[2] * cr[2] < 1e-18:
                                            degenerate += 1
                                    if tris and degenerate / tris > 0.01:
                                        report.add("degenerate-triangles", where, f"{degenerate} of {tris} triangles ({100 * degenerate / tris:.1f}%) have zero area")
    report.stats.update({"triangles": total_tris, "meshes": len(meshes), "materials": len(materials), "textures": len(images)})
    if total_tris == 0:
        report.add("no-geometry", Path(path).name, "the file contains no triangles")
        return
    if total_tris > 20_000_000:
        report.add("triangles-excessive", Path(path).name, f"{total_tris} triangles in the file")
    if lo[0] <= hi[0]:
        ex, ey, ez = hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]
        largest = max(ex, ey, ez)
        report.stats["size"] = [round(ex, 4), round(ey, 4), round(ez, 4)]
        if largest > 100_000:
            report.add("scale-huge", "scene", f"the model is {largest:.0f} m across")
        elif largest > 2000:
            report.add("scale-large", "scene", f"the model is {largest:.0f} m across; it is probably exported in centimeters or millimeters (use a scale override of 0.01 or 0.001)")
        if 0 < largest < 0.01:
            report.add("scale-small", "scene", f"the model is {largest:.4f} m across; it is probably exported in kilometers or has a wrong scale")
        if ey > 0 and ey / max(ex, ez, 1e-9) > 8.0:
            report.add("axis", "scene", f"the model is {ey / max(ex, ez):.1f} times taller than wide; check that Y is up (glTF is Y-up)")
        elif ez > 2.0 * ey and ez > ex and ey > 0:
            report.add("axis", "scene", f"the model extends {ez:.2f} m along Z but only {ey:.2f} m along Y; it looks like a Z-up export (glTF is Y-up)")
        if ey > 0 and (abs(lo[1]) > 0.25 * max(ey, 1e-9) and abs(lo[1]) > 0.5):
            report.add("pivot", "scene", f"the lowest point is at y = {lo[1]:.2f} m; the model does not stand on its origin")


def inspect_surface(g, report, primitive, matrix, where, first, image_info):
    """Check vertex orientation and measure base-map area density in transformed meters."""
    doc = g.doc
    attrs = primitive["attributes"]
    mat = doc["materials"][primitive["material"]] if "material" in primitive else {}
    pbr = mat.get("pbrMetallicRoughness", {})
    base = pbr.get("baseColorTexture")
    maps = [slot for slot in (base, pbr.get("metallicRoughnessTexture"), mat.get("normalTexture"),
                             mat.get("occlusionTexture"), mat.get("emissiveTexture")) if slot]
    normals = attrs.get("NORMAL")
    accessors = doc["accessors"]
    count = accessors[attrs["POSITION"]]["count"]
    indices = primitive.get("indices")
    if count > 200_000 or (indices is not None and accessors[indices]["count"] > 600_000):
        if first:
            report.add("doctor-surface-unmeasured", where, "mesh exceeds the CPU surface audit size", INFO)
        return

    def read(index):
        if accessors[index].get("sparse") or "bufferView" not in accessors[index]:
            return None
        return g.read(index, report, where)

    pos = read(attrs["POSITION"])
    if not pos or any(len(v) != 3 or not all(map(math.isfinite, v)) for v in pos):
        return
    idx_rows = read(indices) if indices is not None else None
    if indices is not None and idx_rows is None:
        return
    idx = [r[0] for r in idx_rows] if idx_rows is not None else range(count)
    if any(type(i) is not int or not 0 <= i < count for i in idx):
        return

    def uv_set(info):
        transform = info.get("extensions", {}).get("KHR_texture_transform", {})
        return f'TEXCOORD_{transform.get("texCoord", info.get("texCoord", 0))}'

    def cross(a, b, c):
        x, y, z = (v - u for u, v in zip(a, b))
        p, q, r = (v - u for u, v in zip(a, c))
        return (y * r - z * q, z * p - x * r, x * q - y * p)

    uv_data = {}
    for name in {uv_set(info) for info in maps}:
        if name not in attrs:
            if first:
                report.add("doctor-uv", where, f"texture uses absent {name}", ERROR)
            continue
        uv = read(attrs[name])
        acc = accessors[attrs[name]]
        if uv and acc.get("normalized") and acc["componentType"] in (5121, 5123):
            divisor = 255 if acc["componentType"] == 5121 else 65535
            uv = [(u / divisor, v / divisor) for u, v in uv]
        if not uv or len(uv) != count or any(len(v) != 2 or not all(map(math.isfinite, v)) for v in uv):
            if first:
                report.add("doctor-uv", where, f"unreadable or invalid {name}", ERROR)
            continue
        uv_data[name] = uv

    normal = read(normals) if first and normals is not None else None
    if first and normals is not None and (not normal or len(normal) != count or any(
            len(n) != 3 or not all(map(math.isfinite, n)) or abs(math.hypot(*n) - 1) > .02 for n in normal)):
        report.add("doctor-normals", where, "vertex normals must be finite near-unit vectors", ERROR)
        normal = None
    if not normal and not uv_data:
        return

    base_uv = uv_set(base) if base else None
    info = image_info.get(doc["textures"][base["index"]].get("source")) if base else None
    scale = base.get("extensions", {}).get("KHR_texture_transform", {}).get("scale", [1, 1]) if base else [1, 1]
    world = [tuple(matrix[k] * x + matrix[k+4] * y + matrix[k+8] * z for k in range(3)) for x, y, z in pos] if info else pos
    area, texels, opposing, triangles = 0.0, 0.0, 0, 0
    collapsed = dict.fromkeys(uv_data, 0)
    for i in range(0, len(idx) - 2, 3):
        a, b, c = idx[i], idx[i+1], idx[i+2]
        face = cross(pos[a], pos[b], pos[c])
        if math.hypot(*face) < 1e-12:
            continue
        triangles += 1
        if normal and all(sum(x * y for x, y in zip(normal[j], face)) < 0 for j in (a, b, c)):
            opposing += 1
        for name, uv in uv_data.items():
            u, v = uv[a]
            pixel_area = abs((uv[b][0]-u)*(uv[c][1]-v) - (uv[b][1]-v)*(uv[c][0]-u))
            if pixel_area <= 1e-12:
                collapsed[name] += 1
            if info and name == base_uv:
                area += math.hypot(*cross(world[a], world[b], world[c]))
                texels += pixel_area * abs(scale[0] * scale[1]) * info["width"] * info["height"]
    if opposing:
        report.add("doctor-normal-direction", where, f"all three normals oppose winding on {opposing}/{triangles} triangles", WARNING)
    if first:
        for name, flat in sorted(collapsed.items()):
            if flat:
                report.add("doctor-uv-collapse", where, f"{name} collapses {flat}/{triangles} triangles", WARNING)
    if area > 0 and texels > 0:
        report.stats.setdefault("texelsPerMeter", []).append({"primitive": where, "value": math.sqrt(texels / area)})
    elif first and base:
        report.add("doctor-density-unmeasured", where, "base map has no measured image dimensions or UV area", INFO)


def validate_texture(path, report, where=None, normal_map=None):
    """Decodes a PNG (JPEG: header only) and checks size and content. Returns {width, height, mean, normal_mean}."""
    path = Path(path)
    where = where or path.name
    info = {"mean": None, "normal_mean": None}
    ext = path.suffix.lower()
    if ext not in (".png", ".jpg", ".jpeg"):
        report.add("texture-format", where, f"{ext or 'no extension'}: the engine imports PNG and JPEG")
        return info
    try:
        if ext == ".png":
            import zlib
            raw = path.read_bytes()
            if raw[:8] != PNG_SIGNATURE:
                raise ValueError("missing PNG signature")
            pos, idat, header = 8, b"", None
            while pos + 8 <= len(raw):
                length, kind = struct.unpack(">I4s", raw[pos:pos + 8])
                if kind == b"IHDR":
                    header = struct.unpack(">IIBBBBB", raw[pos + 8:pos + 21])
                elif kind == b"IDAT":
                    idat += raw[pos + 8:pos + 8 + length]
                pos += 12 + length
            if header is None:
                raise ValueError("no IHDR chunk")
            width, height, depth, color, _, _, interlace = header
            zlib.decompress(idat)  # raises on a truncated or corrupt stream
            data = None
            if depth == 8 and interlace == 0 and color in (2, 6) and width * height <= 1024 * 1024:
                import numpy as np
                from .accept_p1 import decode_png
                width, height, channels, rows = decode_png(str(path))
                data = np.frombuffer(b"".join(bytes(r) for r in rows), dtype=np.uint8).reshape(height, width, channels).astype(np.float32) / 255.0
        else:
            raw = path.read_bytes()
            width = height = 0
            i = 2
            while i + 9 < len(raw):
                if raw[i] != 0xFF:
                    i += 1
                    continue
                marker = raw[i + 1]
                if marker in (0xC0, 0xC1, 0xC2):
                    height, width = struct.unpack(">HH", raw[i + 5:i + 9])
                    break
                i += 2 + struct.unpack(">H", raw[i + 2:i + 4])[0]
            if not width:
                raise ValueError("no JPEG frame header")
            data = None
    except Exception as e:  # noqa: BLE001
        report.add("bad-texture", where, f"cannot decode {path.name}: {e}")
        return info
    info.update({"width": width, "height": height})
    if max(width, height) > 8192:
        report.add("texture-large", where, f"{width}x{height}: larger than 8192 pixels")
    if min(width, height) < 4:
        report.add("texture-small", where, f"{width}x{height}: smaller than 4 pixels")
    if (width & (width - 1)) or (height & (height - 1)):
        report.add("texture-npot", where, f"{width}x{height} is not a power of two")
    if data is not None:
        rgb = data[:, :, :3]
        info["mean"] = float(0.2126 * rgb[:, :, 0].mean() + 0.7152 * rgb[:, :, 1].mean() + 0.0722 * rgb[:, :, 2].mean())
        info["normal_mean"] = [float(rgb[:, :, k].mean()) for k in range(3)]
        if float((rgb.max(axis=(0, 1)) - rgb.min(axis=(0, 1))).max()) < 1.5 / 255.0 and width * height > 16:
            report.add("texture-blank", where, f"every pixel is the same color ({rgb[0, 0, 0]:.2f}, {rgb[0, 0, 1]:.2f}, {rgb[0, 0, 2]:.2f})")
        name = path.stem.lower()
        if normal_map or (normal_map is None and ("normal" in name or name.endswith("_n"))):
            nm = info["normal_mean"]
            if abs(nm[0] - 0.5) > 0.12 or abs(nm[1] - 0.5) > 0.12 or nm[2] < 0.7:
                report.add("normal-map-invalid", where, f"the normal map averages ({nm[0]:.2f}, {nm[1]:.2f}, {nm[2]:.2f}); a normal map averages (0.5, 0.5, 1)")
    return info


def validate_wav(path, report):
    path = Path(path)
    try:
        with wave.open(str(path), "rb") as w:
            channels, width, rate, frames = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
            raw = w.readframes(frames)
    except Exception as e:  # noqa: BLE001
        report.add("unreadable", path.name, f"not a PCM wav file: {e}")
        return
    if width not in (1, 2, 4) or not frames:
        report.add("audio-silent", path.name, "no samples" if not frames else f"{width * 8}-bit samples are not supported by this check")
        return
    import numpy as np
    dtype = {1: np.uint8, 2: np.int16, 4: np.int32}[width]
    x = np.frombuffer(raw, dtype=dtype).astype(np.float64)
    full = {1: 128.0, 2: 32768.0, 4: 2147483648.0}[width]
    x = (x - 128.0) / full if width == 1 else x / full
    report.stats.update({"seconds": round(frames / rate, 3), "rate": rate, "channels": channels})
    if float(np.abs(x).max()) < 1e-4:
        report.add("audio-silent", path.name, f"the peak is {float(np.abs(x).max()):.6f}: the sound is silent")
        return
    clipped = float((np.abs(x) >= 0.999).mean())
    if clipped > 0.005:
        report.add("audio-clipping", path.name, f"{100 * clipped:.2f}% of the samples are at full scale")
    if abs(float(x.mean())) > 0.02:
        report.add("audio-dc-offset", path.name, f"the mean is {float(x.mean()):.3f}: a DC offset")
    if rate not in (22050, 32000, 44100, 48000, 96000):
        report.add("audio-rate", path.name, f"{rate} Hz")
    if frames / rate < 0.02:
        report.add("audio-short", path.name, f"{1000 * frames / rate:.1f} ms long")


def validate(path, *, doctor_geometry=False):
    """Validates one file; returns a Report."""
    path = Path(path)
    report = Report(path)
    ext = path.suffix.lower()
    if not path.exists():
        report.add("unreadable", path.name, "the file does not exist")
    elif ext in (".gltf", ".glb"):
        validate_gltf(path, report, doctor_geometry)
    elif ext in (".png", ".jpg", ".jpeg", ".tga", ".webp"):
        validate_texture(path, report)
    elif ext == ".wav":
        validate_wav(path, report)
    else:
        report.add("unreadable", path.name, f"unknown asset type {ext}", severity=INFO)
    return report


def collect(paths):
    files = []
    for p in paths:
        p = Path(p)
        if p.is_dir():
            files += sorted(f for f in p.rglob("*") if f.suffix.lower() in (".gltf", ".glb", ".png", ".jpg", ".jpeg", ".wav"))
        else:
            files.append(p)
    return files
