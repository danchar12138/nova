import { auditGeometry, BoxGeometry, BufferAttribute, BufferGeometry, CapsuleGeometry, CircleGeometry, ConeGeometry, CylinderGeometry,
    extrude, fs, GLTFLoader, Mesh, PlaneGeometry, RingGeometry, SphereGeometry, TorusGeometry, TorusKnotGeometry } from "nova";
import { expect, it } from "nova/test";

it("geometry audit > built-in shapes agree with their normals", () => {
    const shapes = [new BoxGeometry(), new PlaneGeometry(), new SphereGeometry(), new CylinderGeometry(), new ConeGeometry(),
        new TorusGeometry(), new TorusKnotGeometry(), new CapsuleGeometry(), new CircleGeometry(), new RingGeometry()];
    const reports = shapes.map(g => ({ type: g.type, ...auditGeometry(g) }));
    fs.writeFile(".nova/shapes.json", JSON.stringify(reports));
    for (const report of reports) {
        expect(report.normalsCompared).toBeGreaterThan(0);
        expect(report.issues).toEqual({});
    }
});

it("geometry audit > catches partial flips, malformed indices, bad vertices and missing attributes without repair", () => {
    const g = new PlaneGeometry().setIndex([0,2,1, 2,1,3, 1,1,3, 2,3,99]);
    const r = auditGeometry(g);
    expect(r.normalsCompared).toBe(2);
    expect(r.issues.opposedNormals).toEqual({ count: 1, unit: "triangle", first: 1 });
    expect(r.issues.degenerate?.first).toBe(2);
    expect(r.issues.invalidIndex?.first).toBe(3);
    expect(g.index!.getX(11)).toBe(99);
    const flat = new BoxGeometry().toNonIndexed().scale(-0.00001, 0.00001, 0.00001);
    expect(auditGeometry(flat).issues.opposedNormals?.count).toBe(12);
    flat.attributes.position.setXYZ(0, NaN, 0, 0);
    flat.attributes.normal.setXYZ(4, 0, 0, 0);
    flat.attributes.uv.array.fill(0);
    flat.attributes.tangent.array[3] = 0;
    const faults = auditGeometry(flat);
    expect(faults.issues.invalidPosition?.first).toBe(0);
    expect(faults.issues.invalidNormal?.first).toBe(4);
    expect(faults.issues.invalidTangent?.first).toBe(0);
    expect(faults.issues.collapsedUv?.count).toBe(11);
    flat.deleteAttribute("normal");
    expect(auditGeometry(flat).normalsCompared).toBe(0);
    flat.setAttribute("normal", new BufferAttribute(new Float32Array(3), 3));
    expect(auditGeometry(flat).layoutErrors.length).toBe(1);
    expect(auditGeometry(new BufferGeometry()).layoutErrors.length).toBeGreaterThan(0);
});

it("geometry audit > collapsed UVs do not yield zero tangents on X-facing surfaces", () => {
    const g = new BoxGeometry();
    g.attributes.uv.array.fill(0);
    g.computeTangents();
    expect(auditGeometry(g).issues).toEqual({ collapsedUv: { count: 12, unit: "triangle", first: 0 } });
});

it("geometry audit > glTF interleaved data is not split or rewritten", async () => {
    const model = await new GLTFLoader().loadAsync("assets/transmission.gltf");
    let seen = 0;
    model.scene.traverse(o => {
        if (!(o instanceof Mesh)) return;
        const g = o.geometry, version = g.version;
        expect(Object.keys(g.attributes)).toEqual([]);
        const report = auditGeometry(g);
        expect(report.source).toBe("baked");
        expect(report.normalsCompared).toBeGreaterThan(0);
        expect(g.version).toBe(version);
        expect(Object.keys(g.attributes)).toEqual([]);
        seen++;
    });
    expect(seen).toBeGreaterThan(0);
});

it("geometry audit > reflected extrusions retain the UV frame and authored tangent signs", () => {
    for (const [x,y,z] of [[1,1,1],[-1,1,1],[-1,-1,1],[-1,-1,-1]] as const) {
        const g = extrude([[0,0],[1,0],[0,1]],1).computeTangents();
        const before = g.attributes.tangent.array.slice();
        g.scale(x,y,z);
        const transformed = g.attributes.tangent.array.slice();
        g.computeTangents();
        expect(Array.from(transformed)).toEqual(Array.from(g.attributes.tangent.array));
        g.scale(x,y,z);
        expect(Array.from(g.attributes.tangent.array)).toEqual(Array.from(before));
    }
    const plane = new PlaneGeometry().computeTangents();
    plane.attributes.tangent.array[3] = -1;
    plane.scale(-2,3,1);
    expect(plane.attributes.tangent.array[3]).toBe(1);
});
