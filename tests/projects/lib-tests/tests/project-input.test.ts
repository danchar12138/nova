import { fs, ParticleSystem, Color, Texture, HairMaterial, SkinMaterial, EyeMaterial, AnimationClip, Animator, Cloth, Hair, len, MeshBasicMaterial, MotionDatabase, PhysicalAnimation, Skeleton, type V3, Vector3 } from "nova";
import { expect, it } from "nova/test";

it("project input > skin weights, winding and LOD use only supplied polylines", () => {
    const strands = Array.from({length: 17}, (_, i): V3[] => [[i, 0, 0], [i, 1, 0], [i, 2, 0]]);
    const options = {strands, guideCount: 4, radius: 0.01, material: new MeshBasicMaterial()};
    expect(() => new Hair({...options, guideCount: 0})).toThrow("guide");
    expect(() => new Hair({...options, guideCount: 1, strands: [[[0,0,0], [0,0,0]]]})).toThrow("invalid strand");
    const hair = new Hair(options);
    try {
        expect(hair.strandCounts).toEqual([17, 5, 2]);
        hair.update(1 / 60);
        for (const [level, mesh] of hair.meshes.entries()) {
            hair.setLod(level);
            expect(mesh.visible).toBe(true);
            expect(hair.meshes.filter(m => m.visible).length).toBe(1);
            const {bakedVertices: v, bakedIndices: indices} = mesh.deformedGeometry.source;
            const { offsets, weights } = mesh.deformedGeometry.source.bakedSkin!;
            for (let i = 0; i < v.length/16; i++)
                expect(weights.subarray(offsets[i], offsets[i+1]).reduce((a,b) => a+b, 0)).toBeCloseTo(1,6);
            const point = (i: number) => new Vector3().fromArray(v, 16 * indices[i]!);
            const cross = point(1).sub(point(0)).cross(point(2).sub(point(0)));
            expect(cross.dot(new Vector3().fromArray(v, 3))).toBeGreaterThan(0);
        }
    } finally { hair.dispose(); }
});

it("project input > guide indices above 255 reach the shared deformation stream", () => {
    const strands = Array.from({length: 90}, (_, i): V3[] => [[i,0,0],[i,1,0],[i,2,0]]);
    const hair = new Hair({strands, guideCount: 90, radius: 0.01, material: new MeshBasicMaterial()});
    try {
        const data = hair.meshes[0]!.deformedGeometry.source.bakedSkin!;
        expect(data.requiredJoints).toBe(271);
        expect(data.joints[data.joints.length-1]).toBe(270);
    } finally { hair.dispose(); }
});

it("project input > cloth pins, joint reactions and contact predicates", () => {
    const material = new MeshBasicMaterial();
    const grid = new Cloth({width: 1, height: 1, rows: 3, columns: 3, material});
    grid.pin(0, [0,0,0]); grid.update(1 / 60);
    expect(len([grid.positions[0]!, grid.positions[1]!, grid.positions[2]!])).toBe(0);
    expect(grid.mesh.material === material).toBe(true);
    const rig = new Skeleton(["a", "b"], [-1, 0], [0,0,0,0,0,0,1,1,1,1, 0,1,0,0,0,0,1,1,1,1]);
    const animator = new Animator(rig);
    try {
        const clip = new AnimationClip(rig, "x", 1, [{ node: 0, path: "translation", times: [0, 1], values: [0,0,0, 1,0,0] }]);
        const db = new MotionDatabase(rig, [{clip, loop: false, speed: () => 0}], {feet: ["a", "b"], contact: y => y < 0.5});
        expect(db.frames[0]!.contact).toEqual([true, false]);
        animator.update(0);
        const spring = {name: "a", stiffness: 10, inertia: 1, limit: 0.5};
        expect(() => new PhysicalAnimation(animator, [spring, spring])).toThrow("repeated");
        const response = new PhysicalAnimation(animator, [spring]);
        response.hit("a", [1,0,0], 2); response.update(1 / 60);
        expect(Math.abs(animator.boneMatrix(1).elements[12]!)).toBeGreaterThan(0.001);
    } finally { animator.dispose(); rig.dispose(); }
});

it("project input > material constructors and clones preserve authored inputs", () => {
    const baseColor = new Color(0.1, 0.2, 0.3);
    const baseColorMap = new Texture();
    const hair = new HairMaterial({ baseColor });
    const skin = new SkinMaterial({ baseColor, subsurfaceColor: baseColor });
    const eye = new EyeMaterial({ baseColorMap, irisDepth: 0.2, irisRadius: 0.4 });
    expect(() => new HairMaterial({} as never)).toThrow("baseColor");
    expect(() => new SkinMaterial({baseColor} as never)).toThrow("subsurfaceColor");
    expect(() => new EyeMaterial({} as never)).toThrow("baseColorMap");
    expect(hair.clone().baseColor.g).toBe(0.2);
    expect(skin.clone().subsurfaceColor.r).toBe(0.1);
    const clone = eye.clone();
    expect(clone.baseColorMap === baseColorMap).toBe(true);
    expect(clone.modelParams[1]).toBe(0.4);
    clone.modelParams[1] = 0.5;
    expect(eye.modelParams[1]).toBe(0.4);
});

it("project input > no implicit emission or engine content path", () => {
    const empty = new ParticleSystem();
    const explicit = new ParticleSystem({rate: 17});
    try {
        expect(empty.rate).toBe(0);
        expect(explicit.rate).toBe(17);
        expect(fs.exists("nova.json")).toBe(true);
        expect(fs.exists("../../../VERSION")).toBe(false);
        expect(fs.exists("engine:VERSION")).toBe(false);
    } finally { empty.dispose(); explicit.dispose(); }
});
