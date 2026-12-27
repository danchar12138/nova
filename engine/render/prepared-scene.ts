import { VirtualMesh } from "../scene/virtualmesh";
import { LightCloud } from "../scene/lightcloud";
import { Decal } from "../scene/decal";
import { Mesh } from "../scene/mesh";
import { Light } from "../scene/light";
import type { Scene } from "../scene/object3d";

/** Visible inputs in traversal order. Lists belong to this submission; objects remain project-owned. */
interface PreparedSceneFrame {
    meshes: Mesh[];
    lights: Light[];
    decals: Decal[];
    lightClouds: LightCloud[];
    virtualMeshes: VirtualMesh[];
}

/** @internal Collect visible inputs, excluding ray proxies in reference mode. */
export function collectVisible(scene: Scene, reference: boolean): PreparedSceneFrame {
    const meshes: Mesh[] = [];
    const lights: Light[] = [];
    const decals: Decal[] = [];
    const lightClouds: LightCloud[] = [];
    const virtualMeshes: VirtualMesh[] = [];
    scene.traverseVisible((o) => {
        if (o instanceof Mesh) { if (!(reference && o.rayProxy)) meshes.push(o); }   // the reference traces the real thing, not the stand-ins
        else if (o instanceof VirtualMesh) { if (o.material.visible && o.count > 0) virtualMeshes.push(o); }
        else if (o instanceof Light) lights.push(o);
        else if (o instanceof Decal) decals.push(o);
        else if (o instanceof LightCloud) lightClouds.push(o);
    });
    return { meshes, lights, decals, lightClouds, virtualMeshes };
}
