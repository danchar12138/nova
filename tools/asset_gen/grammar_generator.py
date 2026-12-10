"""Seeded starter grammars for trees, rocks, surface samples and small buildings."""
import json
import math
import random
import sys
from pathlib import Path

import numpy as np

import glbwriter as glb
from mock_generator import smooth_noise
from nova_tools.pngio import write_png


def material(name, color, roughness):
    return {"name": name, "pbrMetallicRoughness": {"baseColorFactor": [*color, 1], "roughnessFactor": roughness, "metallicFactor": 0}}


def clean_mesh(mesh):
    points = np.array(mesh["positions"])
    normals = np.array(mesh["normals"])
    faces = np.array(mesh["indices"]).reshape(-1,3)
    a, b, c = (points[faces[:,i]] for i in range(3))
    cross = np.cross(b-a, c-a)
    faces = faces[np.linalg.norm(cross,axis=1) > 1e-7]
    cross = np.cross(points[faces[:,1]]-points[faces[:,0]], points[faces[:,2]]-points[faces[:,0]])
    reverse = np.einsum("ij,ij->i",cross,normals[faces].sum(axis=1)) < 0
    faces[reverse] = faces[reverse][:,[0,2,1]]
    mesh["indices"] = faces.ravel().tolist()


def tree(seed, coarse):
    rng = random.Random(seed)
    h = rng.uniform(7.1, 8.4)
    meshes = [glb.cylinder(.23, h*.92, 6 if coarse else 12)]
    for order in range(6 if coarse else 16):
        t = order / (6 if coarse else 16)
        angle = order * 2.39996 + rng.uniform(-.2,.2)
        reach = 1.65*(1-.63*t)
        x, z = math.cos(angle)*reach, math.sin(angle)*reach
        y = h*(.32+.62*t)
        canopy = glb.sphere(.7, 4 if coarse else 7, 6 if coarse else 11, (x,y,z), 1)
        canopy["positions"] = [(x+(a-x)*1.35, y+(b-y)*.55, z+(c-z)*1.35) for a,b,c in canopy["positions"]]
        meshes.append(canopy)
        if not coarse:
            # Preserve an outward branch frame for the cylinder's cap and sides.
            branch = glb.cylinder(.055, reach, 6)
            co, si = math.cos(angle), math.sin(angle)
            branch["positions"] = [(co*b-si*a, y-.26-c, si*b+co*a) for a,b,c in branch["positions"]]
            branch["normals"] = [(co*b-si*a,-c,si*b+co*a) for a,b,c in branch["normals"]]
            meshes.append(branch)
    return meshes, [material("bark", (.23,.124,.067), .88), material("foliage", (.12,.245,.066), .64)], [], [6.5, 9.5]


def rock(seed, coarse, strata):
    m = glb.sphere(1, 5 if coarse else 11, 8 if coarse else 19, (0,0,0))
    phase = (seed % 911) * .051
    positions = []
    for x,y,z in m["positions"]:
        fracture = (math.sin(x*9+y*6+z*3+phase)+.45*math.sin(x*22-z*17+phase))*.11
        shelf = .10*math.sin(y*37+x*8) if strata else 0
        positions.append((x*(1.28+fracture+shelf)+y*.15, y*(.74+fracture)+shelf*.19, z*(.91+fracture)))
    bottom = min(y for _,y,_ in positions)
    m["positions"] = [(x,y-bottom,z) for x,y,z in positions]
    return [m], [material("sandstone" if strata else "granite", (.36,.265,.168) if strata else (.28,.29,.30), .87)], [], [1.15, 1.9]


def building(seed, coarse):
    hue = random.Random(seed).uniform(.28,.45)
    parts = [glb.box((5.5,.30,4.4),(0,.15,0),0)]
    for x in (-2.48,2.48):
        parts.append(glb.box((.24,2.6,4.0),(x,1.60,0),1))
    parts.append(glb.box((5,2.6,.22),(0,1.60,-2),1))
    for x in (-1.52,1.52):
        parts.append(glb.box((1.88,2.6,.22),(x,1.60,2),1))
    parts.append(glb.box((1.13,.48,.22),(0,2.66,2),1))
    for sign in (-1,1):
        roof = glb.box((5.6,.18,2.58),(0,0,0),2)
        a = sign*-.38
        ca, sa = math.cos(a), math.sin(a)
        roof["positions"] = [(x,3.54+ca*y+sa*z,sign*1.19-sa*y+ca*z) for x,y,z in roof["positions"]]
        roof["normals"] = [(x,ca*y+sa*z,-sa*y+ca*z) for x,y,z in roof["normals"]]
        parts.append(roof)
    if not coarse:
        for x in (-2.23, -.61, .61, 2.23):
            parts.append(glb.box((.13,2.55,.19),(x,1.56,2.16),2))
        for z in (-1.8, -1.0, -.2, .6, 1.4):
            parts.append(glb.box((5.58,.09,.085),(0,3.93-.37*abs(z),z),2))
    return parts, [material("foundation", (.21,.20,.18), .8), material("plaster", (hue,.32,.23), .87),
                   material("roof timber", (.17,.082,.045), .72)], [], [3.5,4.45]


def surface(seed, out, ident):
    rng = np.random.default_rng(seed)
    size = 256
    a = smooth_noise(size, 7, rng)
    b = smooth_noise(size, 29, rng)
    c = smooth_noise(size, 87, rng)
    wet = np.clip((a-.57)*2, 0, 1)
    relief = (.45*a+.25*b+.12*c)
    dx, dy = (np.roll(relief,-1,axis=i)-np.roll(relief,1,axis=i) for i in (1,0))
    normal = np.stack((-dx*2,-dy*2,np.ones_like(a)), axis=-1)
    normal /= np.linalg.norm(normal,axis=-1,keepdims=True)
    color = np.array([.46,.39,.28]) * (1 + .48*(relief-.4) - .32*wet)[...,None]
    rough = .83 + .10*(b-.5) - .31*wet
    packed = np.stack((np.ones_like(a),rough,np.zeros_like(a)),axis=-1)
    names = [f"{ident}-{s}.png" for s in ("albedo", "normal", "rough")]
    for name, pixels in zip(names, (color, normal*.5+.5, packed)):
        write_png(out / name, np.clip(pixels,0,1))
    mats = [material("weathered earth", (.82,.82,.82), 1)]
    mats[0]["pbrMetallicRoughness"].update(baseColorTexture={"index":0}, metallicRoughnessTexture={"index":2})
    mats[0]["normalTexture"] = {"index":1}
    return [glb.box((2,.14,2),(0,.07,0),0,tangents=True)], mats, names, [.13,.15]


def main():
    request = json.load(sys.stdin)
    out, ident, seed = Path(request["output_dir"]), request["id"], int(request.get("seed", 1))
    params = request.get("params", {})
    kind = params.get("grammar")
    recipes = {"tree": lambda low: tree(seed, low), "rock": lambda low: rock(seed, low, params.get("rock") == "sandstone"),
               "building": lambda low: building(seed, low), "surface": lambda _: surface(seed, out, ident)}
    if kind not in recipes or request["type"] != "model":
        print(json.dumps({"ok": False, "error": "use type=model and params.grammar=tree|rock|surface|building"}))
        return 1
    parts, mats, textures, height = recipes[kind](False)
    for mesh in parts:
        clean_mesh(mesh)
    name = f"{ident}.glb"
    glb.write_glb(out/name, parts, mats, [{"uri": t} for t in textures], name=ident)
    lods = []
    if kind != "surface":
        lod = f"{ident}-lod1.glb"
        lod_parts, lod_materials, _, _ = recipes[kind](True)
        for mesh in lod_parts:
            clean_mesh(mesh)
        glb.write_glb(out/lod, lod_parts, lod_materials, name=ident+"-lod1")
        lods.append(lod)
    for model in [name, *lods]:
        sidecar = {"schema":"nova.asset-doctor/1", "source": f"nova grammar/{kind}, seed {seed}", "license": "CC0-1.0 (original procedural fixture)",
                   "use": kind, "heightMeters": height, "triangleBudget": sum(len(m["indices"])//3 for m in parts),
                   "lods": lods if model == name else [], "lodExemption": "Lowest geometric LOD or fixed material sample",
                   "rayTracing": "full"}
        (out/f"{model}.asset.json").write_text(json.dumps(sidecar,indent=2)+"\n",encoding="utf-8",newline="\n")
    files = [{"path": model, "kind": "model"} for model in [name, *lods]]
    files += [{"path": f"{model}.asset.json", "kind": "metadata"} for model in [name, *lods]]
    files += [{"path": t, "kind": "texture"} for t in textures]
    print(json.dumps({"ok": True, "generator": "grammar", "files": files, "meta": {"grammar":kind,"seed":seed}}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
