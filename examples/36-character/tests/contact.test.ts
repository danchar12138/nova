import { auditGeometry, createHumanoid, fs, FullBodyIK, Group, Hair, Quaternion, qfromTo, qrot, Vector3 } from "nova";
import { expect, it } from "nova/test";

it("contact > looking aside does not dislodge a reachable hand", () => {
    const hero = createHumanoid({ eyes: false }), ik = new FullBodyIK(hero);
    hero.animator.play("idle"); hero.animator.update(0);
    ik.reach("hand.R", [-0.22, 1.35, 0.31]).look([1.2, 1.6, 0.5]).solve();
    const error = hero.animator.bonePosition("hand.R").distanceTo(new Vector3(-0.22, 1.35, 0.31));
    hero.dispose();
    expect(error).toBeLessThan(0.001);
});

it("contact > opposing limb directions turn about a perpendicular axis", () => {
    const direction = qrot(qfromTo([1, 0, 0], [-1, 0, 0]), [1, 0, 0]);
    expect(direction[0]).toBeCloseTo(-1, 6);
});

it("contact > four moving sockets follow separate pivots through pause, release, reversal and reset", () => {
    const hero = createHumanoid({ eyes: false }), ik = new FullBodyIK(hero);
    const rig = new Group(), grips = new Group(), rotor = new Group();
    rig.add(hero.root, grips, rotor);
    rig.scale.set(1.1, 0.95, 1.15);
    grips.position.set(0, 1.32, 0.32); rotor.position.set(0, 0.24, 0.08);
    const sole = new Vector3(0, -0.03, 0.05), palm = new Vector3(0, -0.02, 0.03);
    const attachLeft = () => ik.contact("foot.L", rotor, { point: new Vector3(0.12, 0.08, 0), socket: sole });
    attachLeft();
    ik.contact("foot.R", rotor, { point: new Vector3(-0.12, -0.08, 0), socket: sole });
    ik.contact("hand.L", grips, { point: new Vector3(0.23, 0, 0), socket: palm });
    ik.contact("hand.R", grips, { point: new Vector3(-0.23, 0, 0), socket: palm });
    hero.animator.play("idle");
    let phase = 0, worst = 0, trajectory = 0, samples = 0, released = 0, reverseError = 0;
    try {
        for (let i = 0; i < 120; i++) {
            const paused = i >= 30 && i < 40, free = i >= 60 && i < 75;
            if (i === 60) ik.contact("foot.L", null);
            if (i === 75) attachLeft();
            if (i === 100) phase = 0;
            else if (!paused) phase += (i < 80 ? 1 : -1) * Math.PI / 24;
            rig.position.set(2 + phase, 0.2, -1);
            rig.rotation.y = phase * 0.15;
            hero.root.position.y = Math.sin(phase * 2) * 0.025;
            grips.rotation.y = Math.sin(phase) * 0.23;
            rotor.rotation.x = phase;
            hero.animator.update(paused ? 0 : 1 / 60);
            ik.look([1, 1.6, 1]).solve();
            for (const name of ["foot.L", "foot.R", "hand.L", "hand.R"] as const) {
                const error = ik.contactError(name);
                if (free && name === "foot.L") { expect(error).toBe(null); released++; continue; }
                if (error === null) throw new Error(`missing ${name} at frame ${i}`);
                samples++; worst = Math.max(worst, error);
                if (!name.startsWith("foot")) continue;
                // Independently evaluate the signed orbit, not just two points driven by the same transform.
                const side = name === "foot.L" ? 1 : -1;
                const socket = new Vector3(...hero.animator.socketPosition(name, hero.root.matrixWorld, sole));
                const local = rig.worldToLocal(socket);
                const y = 0.24 + side * 0.08 * Math.cos(phase), dz = side * 0.08 * Math.sin(phase);
                trajectory = Math.max(trajectory, local.distanceTo(new Vector3(side * 0.12, y, 0.08 + dz)));
                reverseError = Math.max(reverseError, Math.abs(local.z - (0.08 - dz)));
            }
        }
        fs.writeFile(".nova/contact.json", JSON.stringify({ samples, released, worst, trajectory, reverseError }));
        expect(samples).toBe(465); expect(released).toBe(15);
        expect(worst).toBeLessThan(0.001); expect(trajectory).toBeLessThan(0.001);
        expect(reverseError).toBeGreaterThan(0.15);
    } finally { hero.dispose(); }
});

it("contact > reports missed targets, fades pelvis shift, rejects singular roots and releases cleanly", () => {
    const hero = createHumanoid({ eyes: false }), ik = new FullBodyIK(hero), target = new Group();
    try {
        target.position.set(0, 1.3, 4);
        hero.animator.play("idle"); hero.animator.update(0);
        const hip = hero.animator.bonePosition("hips");
        ik.contact("hand.R", target, { weight: 0.01 }).solve();
        expect(hero.animator.bonePosition("hips").distanceTo(hip)).toBeLessThan(0.004);
        expect(ik.contactError("hand.R")!).toBeGreaterThan(2);
        ik.contact("hand.R", target, { weight: 0 });
        expect(ik.contactError("hand.R")).toBe(null);
        ik.contact("hand.R", target).reach("hand.R", [0, 1.3, 0.4]);
        expect(ik.contactError("hand.R")).toBe(null);
        expect(() => ik.contact("hand.R", target, { weight: NaN })).toThrow("weight");
        const rotation = new Quaternion();
        target.position.set(-0.22, 1.35, 0.31);
        ik.contact("hand.R", target, { rotation });
        rotation.set(0, 0, 0, 0); // options are snapshots; the scene transform is live
        target.scale.x = -1;
        expect(() => ik.solve()).toThrow("non-mirrored");
        target.scale.x = 1;
        const parent = new Group(); parent.add(target); parent.scale.x = 2;
        target.rotation.y = 0.4;
        expect(() => ik.solve()).toThrow("unsheared");
        parent.scale.x = 1;
        hero.animator.update(0); ik.solve();
        expect(ik.contactError("hand.R")!).toBeLessThan(0.001);
        hero.animator.update(0);
        expect(ik.contactError("hand.R")!).toBeGreaterThan(0.05);
        ik.contact("hand.R", target);
        hero.root.scale.y = 0;
        expect(() => ik.solve()).toThrow("invertible");
        ik.clear(); expect(ik.contactError("hand.R")).toBe(null);
    } finally { hero.dispose(); }
});

it("character mesh > outward face winding agrees with skin normals on both detail levels", () => {
    const audits = [];
    const counts: { crowd: boolean; triangles: number; inward: number }[] = [];
    for (const crowd of [false, true]) {
        const hero = createHumanoid({ crowd, eyes: false, clips: false });
        let triangles = 0, inward = 0;
        try {
            for (const mesh of hero.meshes) {
                const audit = auditGeometry(mesh.deformedGeometry);
                audits.push({ crowd, name: mesh.name, ...audit });
                const { bakedVertices: vertices, bakedIndices: indices } = mesh.deformedGeometry.source;
                const read = (i: number, offset: number) => new Vector3().fromArray(vertices, indices[i]! * 16 + offset);
                for (let i = 0; i < indices.length; i += 3) {
                    const a = read(i, 0), cross = read(i+1, 0).sub(a).cross(read(i+2, 0).sub(a));
                    if (cross.lengthSq() < 1e-18) continue;
                    triangles++;
                    if (cross.dot(read(i, 3).add(read(i+1, 3)).add(read(i+2, 3))) <= 0) inward++;
                }
            }
            counts.push({ crowd, triangles, inward });
        } finally { hero.dispose(); }
    }
    fs.writeFile(".nova/skin-audits.json", JSON.stringify(audits));
    for (const audit of audits) {
        expect(audit.source).toBe("bindPose");
        expect(audit.normalsCompared).toBe(audit.triangles);
        expect(audit.issues).toEqual({});
    }
    fs.writeFile(".nova/winding.json", JSON.stringify(counts));
    for (const row of counts) {
        expect(row.triangles).toBeGreaterThan(1000);
        expect(row.inward).toBe(0);
    }
});

it("character mesh > strand tubes point out on all LODs and reject overflowing joint ids", () => {
    const hero = createHumanoid({ eyes: false, clips: false });
    try {
        const hair = new Hair(hero, { strands: 128, guides: 12, segments: 1 });
        try {
            for (const mesh of hair.meshes) {
                const audit = auditGeometry(mesh.deformedGeometry);
                expect(audit.normalsCompared).toBe(audit.triangles);
                expect(audit.issues).toEqual({});
            }
        } finally { hair.dispose(); }
        expect(() => new Hair(hero, { strands: 16, guides: 40, segments: 6 })).toThrow("255");
    } finally { hero.dispose(); }
});
