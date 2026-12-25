import { BufferAttribute, BufferGeometry, Color, DoubleSide, encodePng, fs, InstancedMesh, Matrix4, Mesh, MeshPhysicalMaterial,
    PerspectiveCamera, PlaneGeometry, Raycaster, Renderer, Scene, Vector3 } from "nova";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("local edits > raster, CPU picking and hybrid ray visibility follow local position and index writes", async () => {
    const width = 64, height = 64;
    const r = new Renderer({ width, height, present: false, upscaler: "off" });
    r.antialiasing = "none"; r.autoExposure = false;
    r.rayTracedGi = r.rayTracedReflections = r.gi.enabled = r.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(36, 1, 0.01, 20);
    camera.position.z = 3; scene.background = new Color(0, 0, 0);
    const p = new BufferAttribute(new Float32Array(3*131), 3);
    p.array.set([-8,-8,0, 8,-8,0, 0,8,0, 0,-6,0]);
    const uv = new BufferAttribute(new Float32Array(2*p.count), 2);
    const g = new BufferGeometry().setAttribute("position",p).setAttribute("uv",uv).setIndex([0,1,2]);
    g.computeVertexNormals();
    const material = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, side: DoubleSide });
    const blocker = new Mesh(g, material), plane = new Mesh(new PlaneGeometry(4, 4), material);
    blocker.position.z = 0.5; blocker.castShadow = true;
    scene.add(plane, blocker);
    const ray = new Raycaster(new Vector3(0,0,3));
    const frames: { mode: string; visible: boolean; value: number; upload: unknown; builds: number; refits: number }[] = [];
    const data = new Uint8Array(width * height * 4 * 12);
    try {
        for (const mode of ["raster", "hybrid"] as const) {
            const hybrid = mode === "hybrid";
            r.mode = mode; r.debugView = hybrid ? "ao" : "albedo";
            r.ao.enabled = hybrid; r.ao.radius = 1.5;
            plane.visible = blocker.rayOnly = hybrid;
            async function sample(visible: boolean, bytes?: number, builds?: number, refits = 0) {
                r.render(scene,camera);
                const rgb = await linearSceneRgb(r);
                const value = rgb.reduce((a,b) => a+b) / rgb.length;
                const upload = r.graphicsSnapshot()?.geometryUploadBytes;
                const frame = frames.length;
                frames.push({ mode, visible, value, upload, builds: r.accelStats.blasBuilds, refits: r.accelStats.blasRefits });
                for (let j=0; j<width*height; j++) {
                    const i = 4 * ((Math.floor(frame/6)*height + Math.floor(j/width))*width*6 + (frame%6)*width + j%width);
                    data.fill(Math.round(255*rgb[j*3]!), i, i+3); data[i+3] = 255;
                }
                expect(ray.intersectObject(blocker).length > 0).toBe(visible);
                if (bytes !== undefined) expect(upload).toBe(bytes);
                if (hybrid && builds !== undefined) expect(r.accelStats.blasBuilds).toBe(builds);
                if (hybrid && builds !== undefined) expect(r.accelStats.blasRefits).toBe(refits);
                if (hybrid && builds === 0) expect(r.accelStats.tlas).toBe(refits ? "update" : "none");
                if (hybrid === visible) expect(value).toBeLessThan(0.18);
                else expect(value).toBeGreaterThan(0.98);
            }
            await sample(true);
            p.setXYZ(2,0,-6,0).markUpdated(2); await sample(false,64,1);
            for (let i=130; i>=2; i-=2) p.setXYZ(i,0,8,0).markUpdated(i);
            await sample(true,65*64,0,1);
            expect(r.graphicsSnapshot()?.geometryRangeUploadBytes).toBe(hybrid ? 0 : 65*8);
            g.index!.array[2]=3; g.index!.markUpdated(2); await sample(false,4,1);
            g.index!.array[2]=2; g.index!.markUpdated(2); await sample(true,4,1);
            uv.array[2]=1; uv.markUpdated(1); await sample(true,64,0);
        }
    } finally {
        r.dispose();
        fs.writeFile(".nova/local-edits.json",JSON.stringify(frames));
        fs.writeFile(".nova/local-edits.png",encodePng({ width: width*6, height: height*2, data }));
    }
});

it("local edits > CPU vertex motion agrees with transforms, stops on idle and resets across gaps", async () => {
    const width = 96, height = 64, dx = 0.015;
    const r = new Renderer({ width, height, present: false, upscaler: "off" });
    r.mode = "raster"; r.ao.enabled = r.gi.enabled = r.caustics.enabled = false;
    r.debugView = "motion"; r.autoExposure = false; r.antialiasing = "none";
    const scene = new Scene(), camera = new PerspectiveCamera(55, width / height, 0.1, 10);
    camera.position.z = 3;
    const g = new PlaneGeometry(4, 4), p = g.getAttribute("position")!;
    const mesh = new Mesh(g, new MeshPhysicalMaterial()); scene.add(mesh);
    const rows: { label: string; expected: number; measured: number; history: unknown }[] = [];
    const shift = 0.5 * 60 * dx * camera.projectionMatrix.elements[0]! / camera.position.z;
    function move(full = false) {
        for (let i = 0; i < p.count; i++) p.array[i * 3] += dx;
        if (full) p.needsUpdate = true;
        else p.markUpdated(0, p.count);
    }
    async function sample(label: string, steps: number, records: number, z = 0) {
        r.render(scene, camera);
        const rgb = await linearSceneRgb(r), center = (width * (height / 2) + width / 2) * 3;
        const measured = rgb[center]! * 0.5 / rgb[center+2]!;
        const expected = 0.5 - steps * shift * camera.position.z / (camera.position.z - z), history = r.graphicsSnapshot()?.positionHistoryVertices;
        rows.push({ label, expected, measured, history });
        expect(history).toBe(records);
        expect(Math.abs(measured - expected)).toBeLessThan(0.001);
    }
    try {
        await sample("initial",0,0);
        mesh.position.x += dx; await sample("transform",1,0);
        await sample("idle",0,0);
        move(); await sample("vertices",1,8);
        move(); await sample("consecutive",1,4);
        await sample("stopped",0,0);
        move(true); mesh.position.x += dx; await sample("combined",2,4);
        await sample("stopped after rebuild",0,0);
        mesh.visible = false; r.render(scene, camera);
        move(); mesh.visible = true; mesh.position.x += dx; await sample("returned",0,0);
        const added = new Mesh(g, mesh.material);
        added.position.z = 0.2; scene.add(added);
        move(); await sample("new visible owner",0,8);
        move(); await sample("new owner now continuous",1,4,added.position.z);
        scene.remove(added); move(); await sample("original owner",1,4);
        r.trackVertexMotion = false;
        await sample("discard",0,0);
        move(); await sample("disabled",0,0);
        mesh.position.x += dx; await sample("independent transform",1,0);
        r.trackVertexMotion = true;
        move(); await sample("restarted",1,8);
    } finally { r.dispose(); fs.writeFile(".nova/local-motion.json", JSON.stringify(rows)); }
});

it("local edits > two renderers preserve instance positions and motion across sparse, delayed and reordered draws", async () => {
    const width = 96, height = 64, dx = 0.015;
    const create = () => {
        const r = new Renderer({ width, height, present: false, upscaler: "off" });
        r.mode = "raster"; r.ao.enabled = r.gi.enabled = r.caustics.enabled = false;
        r.debugView = "motion"; r.autoExposure = false; r.antialiasing = "none";
        return r;
    };
    const a = create(), b = create(), scene = new Scene(), camera = new PerspectiveCamera(55, width/height, 0.1, 10);
    camera.position.z = 3;
    const mesh = new InstancedMesh(new PlaneGeometry(0.6,0.6),new MeshPhysicalMaterial(),2);
    const other = new Mesh(mesh.geometry, mesh.material); other.position.x = -1;
    mesh.setMatrixAt(1, new Matrix4().makeTranslation(1,0,0)); scene.add(other,mesh);
    const rows: { view: string; label: string; value: number; kind: unknown }[] = [];
    const shift = 0.5 * 60 * dx * camera.projectionMatrix.elements[0]! / camera.position.z;
    async function sample(label: string, r: Renderer, steps: number | null) {
        r.render(scene, camera);
        const hit = await r.inspectPixel(width/2,height/2);
        if (label === "local" || label === "outside") expect(r.graphicsSnapshot()?.packedInstances).toBe(1);
        if (label === "idle" || label === "still outside") expect(r.graphicsSnapshot()?.packedInstances).toBe(0);
        const rgb = await linearSceneRgb(r), center = (width * (height/2) + width/2) * 3;
        const value = rgb[center]!;
        rows.push({ view: r === a ? "a" : "b", label, value, kind: hit.kind });
        expect(hit.kind).toBe(steps === null ? "empty" : "mesh");
        if (steps !== null) expect(Math.abs(value - (0.5 - shift*steps))).toBeLessThan(0.001);
    }
    try {
        expect(() => mesh.setMatrixAt(-1,new Matrix4())).toThrow("range");
        expect(() => mesh.addUpdateRange(1,2)).toThrow("range");
        await sample("initial",a,0); await sample("initial",b,0);
        mesh.setMatrixAt(0,new Matrix4().makeTranslation(dx,0,0));
        await sample("local",a,1); await sample("local",b,1);
        await sample("idle",b,0); await sample("idle",a,0);
        mesh.instanceMatrix[12] = 2*dx; mesh.addUpdateRange(0); mesh.instanceMatrixNeedsUpdate = true;
        await sample("skip b",a,1);
        mesh.setMatrixAt(1,new Matrix4().makeTranslation(1.1,0,0));
        await sample("other index pending",b,1); await sample("caught up",a,0);
        mesh.setMatrixAt(0,new Matrix4().makeTranslation(3*dx,0,0));
        await sample("first of two",a,1);
        mesh.setMatrixAt(0,new Matrix4().makeTranslation(4*dx,0,0));
        await sample("same index twice",b,2);
        expect(b.graphicsSnapshot()?.packedInstances).toBe(1);
        await sample("second of two",a,1);
        mesh.position.x += dx; scene.remove(other); scene.add(other);
        await sample("parent and reorder",b,1); await sample("parent and reorder",a,1);
        mesh.setMatrixAt(0,new Matrix4().makeTranslation(1,0,0));
        await sample("outside",a,null); await sample("outside",b,null);
        await sample("still outside",b,null);
        mesh.count = 1; mesh.setMatrixAt(0,new Matrix4().makeTranslation(1.1,0,0));
        await sample("shrink",a,null);
        mesh.count = 2; mesh.setMatrixAt(1,new Matrix4());
        await sample("new index",a,0);
    } finally { a.dispose(); b.dispose(); fs.writeFile(".nova/instance-motion.json", JSON.stringify(rows)); }
});

it("local edits > shared streams update only their owners, recover after failure and refresh topology", async () => {
    const r = new Renderer({ width: 96, height: 64, present: false, upscaler: "off" });
    r.mode = "raster"; r.ao.enabled = r.gi.enabled = r.caustics.enabled = r.rayTracedReflections = false;
    r.antialiasing = "none"; r.autoExposure = false; r.debugView = "albedo";
    const camera = new PerspectiveCamera(55, 1.5, 0.1, 10), scene = new Scene();
    camera.position.z = 3;
    const material = new MeshPhysicalMaterial(), g = new PlaneGeometry(1, 1);
    const staticBatch = new InstancedMesh(new PlaneGeometry(1,1), material, 4096);
    staticBatch.position.x = 100;
    const single = new Mesh(g, material), batch = new InstancedMesh(g, material, 2);
    const p = g.getAttribute("position")!, uv = g.getAttribute("uv")!;
    single.position.x = -3;
    batch.setMatrixAt(1, new Matrix4().makeTranslation(2,0,0));
    scene.add(staticBatch, single, batch);
    async function sample(packed: number, visible: boolean, bytes?: number) {
        r.render(scene, camera);
        const hit = await r.inspectPixel(48,32);
        expect(hit.kind === "mesh" && hit.objectId === batch.id).toBe(visible);
        expect(r.graphicsSnapshot()?.packedInstances).toBe(packed);
        if (bytes !== undefined) expect(r.graphicsSnapshot()?.geometryUploadBytes).toBe(bytes);
    }
    function shift(dx: number) {
        for (let i=0; i<p.count; i++) p.array[i*3] += dx;
        p.markUpdated(0,p.count);
    }
    try {
        await sample(4099,true);
        uv.array[0] = 0.5; uv.markUpdated(0); await sample(0,true,64);
        shift(12); batch.setMatrixAt(0,new Matrix4().makeTranslation(0.1,0,0));
        await sample(3,false,256);
        shift(-12); batch.position.x = -0.1; await sample(3,true,256);
        await sample(0,true,0);
        const idx = g.index!, first = idx.array[0]!;
        staticBatch.position.x = 101;
        idx.array[0] = 99; idx.markUpdated(0);
        expect(() => r.render(scene,camera)).toThrow("invalid vertex");
        idx.array[0] = first; idx.markUpdated(0); await sample(4099,true,4);
        const triangles = r.info.triangles;
        idx.array = idx.array.slice(0,3); idx.needsUpdate = true;
        r.render(scene,camera); expect(r.info.triangles).toBe(triangles-3);
        batch.geometry = new PlaneGeometry(1,1); await sample(4099,true);
        shift(12); await sample(1,true,256);
    } finally { r.dispose(); }
});

it("local edits > shared ray geometry refits once after skipped views and resets on index edits", async () => {
    const r = new Renderer({width:64, height:64, present:false, upscaler:"off"});
    r.mode = "hybrid"; r.ao.enabled = true; r.ao.radius = 1.5; r.debugView = "ao";
    r.gi.enabled = r.caustics.enabled = r.rayTracedGi = r.rayTracedReflections = false;
    r.trackVertexMotion = false; r.autoExposure = false; r.antialiasing = "none";
    const camera = new PerspectiveCamera(36, 1, 0.1, 10), scene = new Scene();
    camera.position.z = 3;
    const p = new BufferAttribute(Float32Array.of(-8,-8,0, 8,-8,0, 0,8,0, 0,-6,0), 3);
    const g = new BufferGeometry().setAttribute("position",p).setIndex([0,1,2]);
    const material = new MeshPhysicalMaterial({side:DoubleSide}), near = new Mesh(g,material), far = new Mesh(g,material);
    near.castShadow = far.castShadow = true;
    near.rayOnly = far.rayOnly = true; near.position.z = 0.5; far.position.x = 100;
    scene.add(new Mesh(new PlaneGeometry(4,4),material),far,near);
    async function sample(blocked: boolean, builds: number, refits: number) {
        r.render(scene,camera);
        const rgb = await linearSceneRgb(r), mean = rgb.reduce((a,b) => a+b) / rgb.length;
        if (blocked) expect(mean).toBeLessThan(0.18);
        else expect(mean).toBeGreaterThan(0.98);
        expect(r.accelStats.blasBuilds).toBe(builds);
        expect(r.accelStats.blasRefits).toBe(refits);
    }
    try {
        await sample(true,2,0);
        p.setXYZ(2,0,-6,0).markUpdated(2); await sample(false,1,0);
        p.setXYZ(2,0,8,0).markUpdated(2); await sample(true,0,1);
        r.mode = "raster"; p.setXYZ(2,0,-6,0).markUpdated(2); r.render(scene,camera);
        r.mode = "hybrid"; await sample(false,0,1);
        scene.remove(far); scene.add(far);
        p.setXYZ(2,0,8,0).markUpdated(2); await sample(true,0,1);
        g.index!.array[2] = 3; g.index!.markUpdated(2); await sample(false,1,0);
        await sample(false,0,0);
    } finally { r.dispose(); }
});
