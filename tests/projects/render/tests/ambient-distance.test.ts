import { AmbientLight, DoubleSide, fs, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { linearSceneRgb } from "./linear-scene-rgb";
import { expect, it } from "nova/test";

it("ambient visibility > hybrid preserves fractional ray distances in meters", async () => {
    const renderer = new Renderer({ width: 64, height: 64, present: false, upscaler: "off" });
    renderer.mode = "hybrid"; renderer.antialiasing = "none"; renderer.autoExposure = false;
    renderer.rayTracedGi = renderer.rayTracedReflections = renderer.gi.enabled = renderer.caustics.enabled = false;
    renderer.ao.enabled = true; renderer.debugView = "ao";
    const scene = new Scene(), camera = new PerspectiveCamera(36, 1, 0.01, 20);
    camera.position.z = 3;
    const surface = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0, side: DoubleSide });
    const receiver = new Mesh(new PlaneGeometry(4, 4), surface);
    const blocker = new Mesh(new PlaneGeometry(8, 8).rotateY(Math.PI), surface);
    blocker.castShadow = true; blocker.rayOnly = true;
    scene.add(receiver, blocker, new AmbientLight(0xffffff, Math.PI));
    const rows: { distance: number; radius: number; blocked: number; expected: number }[] = [];
    try {
        for (const distance of [0.5, 0.05]) for (const radius of [distance * 0.5, distance * 2, distance * 3]) {
            blocker.position.z = distance;
            renderer.ao.radius = radius;
            renderer.render(scene, camera);
            expect(renderer.graphicsSnapshot()?.ao).toBe("ray");
            expect(renderer.graphicsSnapshot()?.aoRadiusMeters).toBe(Math.fround(radius));
            const image = await renderer.sceneColor.read(), view = new DataView(image.data);
            let dark = 0;
            for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
                const red = view.getUint16(y * image.rowPitch + x * 8, true);
                if (red >= 0x7c00) throw new Error("invalid scene radiance");
                if (red < 0x3000) dark++;
            }
            // A cosine-weighted hemisphere hits a parallel plane iff cos(theta) >= distance / radius.
            rows.push({ distance, radius, blocked: dark / 4096, expected: Math.max(0, 1 - (distance / radius) ** 2) });
        }
        renderer.debugView = "";
        blocker.position.z = 0.5;
        const radiance: number[] = [];
        for (const radius of [0.25, 1.5]) {
            renderer.ao.radius = radius;
            renderer.render(scene, camera);
            const rgb = await linearSceneRgb(renderer);
            radiance.push(rgb.reduce((a,b) => a + b, 0) / rgb.length);
        }
        fs.writeFile(".nova/ambient-distance.json", JSON.stringify({ rows, radiance }));
        expect(radiance[0]!).toBeGreaterThan(0.5);
        expect(radiance[1]!).toBeLessThan(radiance[0]! * 0.5);
        for (const row of rows) expect(Math.abs(row.expected - row.blocked)).toBeLessThan(0.04);
    } finally { renderer.dispose(); }
});

it("ambient visibility > a moving perspective camera keeps an open plane lit and detects a step", async () => {
    const width = 96, height = 64;
    const renderer = new Renderer({ width, height, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.antialiasing = "none"; renderer.autoExposure = false;
    renderer.gi.enabled = renderer.caustics.enabled = false;
    renderer.ao.enabled = true; renderer.debugView = "ao";
    const scene = new Scene(), camera = new PerspectiveCamera(55, width / height, 0.01, 100);
    const material = new MeshPhysicalMaterial({ side: DoubleSide });
    const plane = new Mesh(new PlaneGeometry(30, 30), material);
    scene.add(plane);
    const minima: number[] = [];
    try {
        for (const z of [0, 10000]) for (const x of [-1, -0.5, 0, 0.5, 1]) {
            plane.position.z = z;
            camera.position.set(x, 0.2 * x, z + 3); camera.lookAt(0, 0, z);
            renderer.render(scene, camera);
            const rgb = await linearSceneRgb(renderer);
            expect(renderer.graphicsSnapshot()?.ao).toBe("screen");
            minima.push(rgb.reduce((a,b) => Math.min(a,b), Infinity));
        }
        plane.position.z = 0;
        camera.position.set(0, 0, 3); camera.lookAt(0, 0, 0);
        const step = new Mesh(new PlaneGeometry(10, 10), material);
        step.position.set(5, 0, 0.5); scene.add(step);
        renderer.render(scene, camera);
        const rgb = await linearSceneRgb(renderer);
        function band(column: number): number {
            let sum = 0;
            for (let y = 0; y < height; y++) sum += rgb[3 * (y * width + column)]!;
            return sum / height;
        }
        const edge = band(47), front = band(48), far = band(0);
        fs.writeFile(".nova/ambient-motion.json", JSON.stringify({ minima, edge, front, far }));
        expect(Math.min(...minima)).toBeGreaterThan(0.995);
        expect(edge).toBeLessThan(0.9);
        expect(front).toBeGreaterThan(0.99);
        expect(far).toBeGreaterThan(0.995);
        renderer.ao.enabled = false;
        renderer.render(scene, camera);
        expect(renderer.graphicsSnapshot()?.ao).toBe(null);
        expect(renderer.graphicsSnapshot()?.aoRadiusMeters).toBe(null);
        expect(Math.min(...await linearSceneRgb(renderer))).toBeGreaterThan(0.995);
        renderer.ao.enabled = true;
        renderer.render(new Scene(), camera);
        expect(renderer.graphicsSnapshot()?.aoRequested).toBe(true);
        expect(renderer.graphicsSnapshot()?.ao).toBe(null);
    } finally { renderer.dispose(); }
});

it("ambient visibility > bent normals match the surface under lens shift and temporal jitter", async () => {
    const width = 96, height = 64, angle = 0.36;
    const renderer = new Renderer({ width, height, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.autoExposure = false;
    renderer.gi.enabled = renderer.caustics.enabled = false;
    renderer.ao.enabled = true;
    const camera = new PerspectiveCamera(50, width / height, 0.01, 100), scene = new Scene();
    camera.position.z = 3;
    const plane = new Mesh(new PlaneGeometry(40, 40).rotateY(angle), new MeshPhysicalMaterial({ side: DoubleSide }));
    scene.add(plane);
    const rows: number[] = [];
    try {
        for (const aa of ["none", "taa"] as const) for (const shift of [-0.55, 0, 0.55]) {
            renderer.antialiasing = aa;
            camera.projectionMatrix.elements[8] = shift;
            camera.projectionMatrix.elements[9] = -0.25 * shift;
            camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
            renderer.render(scene, camera);
            const image = await renderer.ao.texture!.read();
            const bits = new Uint16Array(image.data);
            let worst = 0;
            for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
                const v = bits[y * image.rowPitch / 2 + x * 4 + 1]!, e = (v >>> 10) & 31;
                if (v >= 0x7c00) throw new Error("invalid positive normal X");
                const nx = ((v & 1023) + (e ? 1024 : 0)) * 2 ** (Math.max(1,e)-25);
                worst = Math.max(worst, Math.abs(nx - Math.sin(angle)));
            }
            rows.push(worst);
        }
        fs.writeFile(".nova/ambient-shift.json", JSON.stringify(rows));
        expect(Math.max(...rows)).toBeLessThan(0.001);
    } finally { renderer.dispose(); }
});

it("ambient visibility > hybrid GI owns occlusion only while its cache is active", () => {
    const r = new Renderer({ width: 64, height: 64, present: false, upscaler: "off" });
    const scene = new Scene(), camera = new PerspectiveCamera(36, 1, .01, 20);
    camera.position.z = 3;
    scene.add(new Mesh(new PlaneGeometry(4, 4), new MeshPhysicalMaterial()));
    r.mode = "hybrid"; r.ao.enabled = true;
    try {
        for (const [gi, cache, path] of [[true,true,null], [true,false,"screen"], [false,true,"ray"], [true,true,null]] as const) {
            r.rayTracedGi = gi; r.radianceCache.enabled = cache;
            r.render(scene, camera);
            const frame = r.graphicsSnapshot()!;
            expect(frame.aoRequested).toBe(true);
            expect(frame.aoIntegrated).toBe(gi && cache);
            expect(frame.radianceCache).toEqual({route:cache ? "ready" : "disabled", submitted:cache});
            expect(frame.ao).toBe(path);
        }
    } finally { r.dispose(); }
});

for (const upscaler of ["off","taa"] as const)
it(`ambient visibility > indirect reuse breaks history across skipped frames (${upscaler})`, () => {
    const r = new Renderer({ width: 64, height: 64, present: false, upscaler });
    const scene = new Scene(), empty = new Scene(), camera = new PerspectiveCamera(36, 1, .01, 20);
    camera.position.z = 3;
    scene.add(new Mesh(new PlaneGeometry(4, 4), new MeshPhysicalMaterial()));
    r.mode = "hybrid"; r.rayTracedGi = r.restirGi.enabled = true;
    r.restirGi.hybrid = false;
    function draw(route: string, history: boolean | null, world = scene) {
        r.render(world, camera);
        const frame = r.graphicsSnapshot()!;
        expect(frame.restirGi).toEqual({route,submitted:history !== null,history});
        expect(r.restirGi.ran).toBe(history !== null);
        return frame;
    }
    try {
        draw("hybrid-disabled",null);
        r.restirGi.hybrid = true;
        draw("ready",false);
        const prior = draw("ready",true);
        r.resetTemporal();
        draw("ready",false);
        draw("ready",true);
        r.restirGi.enabled = false;
        draw("disabled",null);
        expect(prior.restirGi.history).toBe(true);
        r.restirGi.enabled = true;
        draw("ready",false);
        draw("empty",null,empty);
        draw("ready",false);
        r.rayTracedGi = false;
        draw("gi-disabled",null);
        r.mode = "pt";
        const pt = draw("ready",false);
        expect(pt.rayTracedGiRequested).toBe(false);
        expect(pt.rayTracedGi).toBe(true);
        r.mode = "raster";
        draw("outside-mode",null);
    } finally { r.dispose(); }
});

it("ambient visibility > radiance grid edits invalidate both accumulated paths and hybrid history", () => {
    const r = new Renderer({width:32,height:32,present:false,upscaler:"taa"});
    const scene = new Scene(), camera = new PerspectiveCamera(55,1,.01,20);
    camera.position.z=3;
    scene.add(new Mesh(new PlaneGeometry(4,4),new MeshPhysicalMaterial()));
    r.ao.enabled=r.gi.enabled=r.caustics.enabled=r.autoExposure=false;
    r.rayTracedGi=r.pt.accumulate=true;
    const cache=r.radianceCache;
    cache.warmup=0;
    cache.capacity=4096;
    try {
        for (const mode of ["hybrid","pt"] as const) {
            r.mode=mode;
            r.antialiasing=mode==="pt" ? "none" : {coverage:[[.25,.25],[-.25,-.25]],temporalBlend:.1};
            for (const edit of [()=>{cache.enabled=true;},()=>{cache.cellSize*=.5;},()=>{cache.lodDistance*=.5;},
                ()=>{cache.capacity*=2;},()=>{cache.enabled=false;},()=>{cache.enabled=true;}]) {
                edit();
                for (const frame of [1,2]) {
                    r.render(scene,camera);
                    const snap=r.graphicsSnapshot()!;
                    expect(snap.radianceCache.submitted).toBe(cache.enabled);
                    if (mode==="pt") expect(r.ptSamples).toBe(frame);
                    else {
                        expect(snap.taaHistoryBound).toBe(frame===2);
                        expect(snap.nrdReset).toBe(frame===1);
                    }
                }
            }
        }
    } finally { r.dispose(); }
});
