import { BufferAttribute, BufferGeometry, Color, DoubleSide, encodePng, fs, Mesh, MeshPhysicalMaterial,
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
    const p = new BufferAttribute(Float32Array.of(-8,-8,0, 8,-8,0, 0,8,0, 0,-6,0), 3);
    const uv = new BufferAttribute(new Float32Array(8), 2);
    const g = new BufferGeometry().setAttribute("position",p).setAttribute("uv",uv).setIndex([0,1,2]);
    g.computeVertexNormals();
    const material = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, side: DoubleSide });
    const blocker = new Mesh(g, material), plane = new Mesh(new PlaneGeometry(4, 4), material);
    blocker.position.z = 0.5; blocker.castShadow = true;
    scene.add(plane, blocker);
    const ray = new Raycaster(new Vector3(0,0,3));
    const frames: { mode: string; visible: boolean; value: number; upload: unknown; builds: number }[] = [];
    const data = new Uint8Array(width * height * 4 * 12);
    try {
        for (const mode of ["raster", "hybrid"] as const) {
            const hybrid = mode === "hybrid";
            r.mode = mode; r.debugView = hybrid ? "ao" : "albedo";
            r.ao.enabled = hybrid; r.ao.radius = 1.5;
            plane.visible = blocker.rayOnly = hybrid;
            async function sample(visible: boolean, bytes?: number, builds?: number) {
                r.render(scene,camera);
                const rgb = await linearSceneRgb(r);
                const value = rgb.reduce((a,b) => a+b) / rgb.length;
                const upload = r.graphicsSnapshot()?.geometryUploadBytes;
                const frame = frames.length;
                frames.push({ mode, visible, value, upload, builds: r.accelStats.blasBuilds });
                for (let j=0; j<width*height; j++) {
                    const i = 4 * ((Math.floor(frame/6)*height + Math.floor(j/width))*width*6 + (frame%6)*width + j%width);
                    data.fill(Math.round(255*rgb[j*3]!), i, i+3); data[i+3] = 255;
                }
                expect(ray.intersectObject(blocker).length > 0).toBe(visible);
                if (bytes !== undefined) expect(upload).toBe(bytes);
                if (hybrid && builds !== undefined) expect(r.accelStats.blasBuilds).toBe(builds);
                if (hybrid === visible) expect(value).toBeLessThan(0.18);
                else expect(value).toBeGreaterThan(0.98);
            }
            await sample(true);
            p.setXYZ(2,0,-6,0).markUpdated(2); await sample(false,64,1);
            p.setXYZ(2,0,8,0).markUpdated(2); await sample(true,64,1);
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
