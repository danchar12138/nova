"""Read glTF structure and declared static extents without decoding mesh buffers."""
import math

from .asset_validate import Gltf, mat_mul, node_matrix

IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]


def item(items, index, kind):
    if type(index) is not int or not 0 <= index < len(items):
        raise ValueError(f"invalid {kind} index {index}")
    return items[index]


def limits(accessor, dimensions):
    if accessor.get("normalized") or "min" not in accessor or "max" not in accessor:
        return None
    low, high = accessor["min"], accessor["max"]
    if (len(low) != dimensions or len(high) != dimensions or
            any(type(n) not in (int, float) or not math.isfinite(n) for n in low + high)
            or any(a > b for a, b in zip(low, high))):
        raise ValueError("invalid accessor bounds")
    return low, high


def merge(boxes):
    if not boxes or None in boxes:
        return None
    return [[op(b[k][axis] for b in boxes) for axis in range(3)] for k, op in enumerate((min, max))]


def transform(box, matrix):
    if box is None:
        return None
    return [[matrix[12 + r] + sum(op(matrix[4 * c + r] * point[c] for point in box) for c in range(3))
             for r in range(3)] for op in (min, max)]


def gaps(boxes):
    """Largest open interval in the union of projected boxes on each axis, in meters."""
    result = []
    for axis in range(3):
        intervals = sorted((low[axis], high[axis]) for low, high in boxes)
        end = intervals[0][1]
        largest = 0
        for lo, hi in intervals[1:]:
            largest = max(largest, lo - end)
            end = max(end, hi)
        result.append(largest)
    return result


def describe(path):
    doc = Gltf(path).doc
    nodes, scenes = doc.get("nodes", []), doc.get("scenes", [])
    materials = [m.get("name") for m in doc.get("materials", [])]
    skins = doc.get("skins", [])
    accessors = doc.get("accessors", [])
    default = doc.get("scene")
    if default is not None:
        item(scenes, default, "scene")
    for skin in skins:
        for joint in skin["joints"]:
            item(nodes, joint, "joint")
    meshes = []
    for mesh in doc.get("meshes", []):
        boxes, slots = [], []
        triangles = 0
        for prim in mesh["primitives"]:
            material = prim.get("material")
            if material is not None:
                item(materials, material, "material")
            slots.append(material)
            pos = item(accessors, prim["attributes"]["POSITION"], "position")
            boxes.append(limits(pos, 3))
            count = (item(accessors, prim["indices"], "indices") if "indices" in prim else pos)["count"]
            mode = prim.get("mode", 4)
            triangles += count // 3 if mode == 4 else max(0, count - 2) if mode in (5, 6) else 0
        meshes.append(dict(name=mesh.get("name"), materials=slots, triangles=triangles, localBounds=merge(boxes)))
    clips = []
    for clip in doc.get("animations", []):
        ranges = [limits(item(accessors, s["input"], "animation time"), 1) for s in clip["samplers"]]
        span = None
        if ranges and None not in ranges:
            span = [min(a[0] for a, b in ranges), max(b[0] for a, b in ranges)]
        clips.append(dict(name=clip.get("name"), timeRangeSeconds=span, channels=len(clip["channels"])))
    graph = []
    for node in nodes:
        for key, entries in (("mesh", meshes), ("skin", skins)):
            if key in node:
                item(entries, node[key], key)
        for child in node.get("children", []):
            item(nodes, child, "node")
        graph.append({k: node[k] for k in ("name", "children", "mesh", "skin") if k in node})
    layouts = []
    for scene in scenes:
        roots = scene.get("nodes", [])
        pending = [(i, IDENTITY) for i in reversed(roots)]
        visited, instances = set(), []
        while pending:
            index, parent = pending.pop()
            node = item(nodes, index, "node")
            if index in visited:
                raise ValueError(f"cycle or repeated node {index} in one scene")
            visited.add(index)
            matrix = mat_mul(parent, node_matrix(node))
            pending.extend((i, matrix) for i in reversed(node.get("children", [])))
            if "mesh" in node:
                mesh = meshes[node["mesh"]]
                box = transform(mesh["localBounds"], matrix)
                instances.append(dict(node=index, mesh=node["mesh"], worldBounds=box))
        boxes = [row["worldBounds"] for row in instances]
        bounds = merge(boxes)
        layouts.append(dict(name=scene.get("name"), roots=roots, rootCount=len(roots), meshNodes=len(instances),
                            trianglesByNode=sum(meshes[r["mesh"]]["triangles"] for r in instances),
                            worldBounds=bounds, largestAxisGapMeters=gaps(boxes) if bounds else None, instances=instances))
    return dict(basis="declared accessor bounds and static node transforms; no vertex, animation, skin, morph or extension evaluation",
                defaultScene=default, scenes=layouts, nodes=graph, meshes=meshes, materials=materials, animations=clips,
                skins=[dict(name=s.get("name"), joints=s["joints"]) for s in skins], extensions=doc.get("extensionsUsed", []))
