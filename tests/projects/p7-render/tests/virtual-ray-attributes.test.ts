import { BufferAttribute, BufferGeometry, Color, DataTexture, DirectionalLight, DoubleSide, InstancedMesh, Mesh, MeshBasicMaterial, Material, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, VirtualGeometry, VirtualMesh } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

function input(): BufferGeometry {
    const geometry = new PlaneGeometry(4, 4, 12, 12), count = geometry.vertexCount;
    const uv0 = new Float32Array(count * 2), uv1 = new Float32Array(count * 2), color = new Float32Array(count * 4);
    const existing = geometry.getAttribute("uv")!.array;
    for (let i = 0; i < count; i++) {
        uv0[i * 2] = 0.35 + existing[i * 2]! * 0.1; uv0[i * 2 + 1] = 0.2 + existing[i * 2 + 1]! * 0.1;
        uv1[i * 2] = 0.85 + existing[i * 2 + 1]! * 0.1; uv1[i * 2 + 1] = 0.2 + (1 - existing[i * 2]!) * 0.1;
        color.set([0.5, 0.25, 0.125, 1], i * 4);
    }
    geometry.setAttribute("uv", new BufferAttribute(uv0, 2)); geometry.setAttribute("uv1", new BufferAttribute(uv1, 2)); geometry.setAttribute("color", new BufferAttribute(color, 4)); geometry.computeTangents();
    return geometry;
}
function material(kind: string): MeshPhysicalMaterial {
    const result = new MeshPhysicalMaterial({ color: 0, emissive: 0xffffff, specularIntensity: 0, side: DoubleSide });
    const tex = new DataTexture(new Float32Array(kind === "alpha" ? [1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,0] : kind.includes("normal") ? [0.5,0.5,1,1,0.85,0.5,0.85,1,0.5,0.5,1,1,0.85,0.5,0.85,1] : [1,0,1,1,0.1,0.2,0.3,1,1,1,0,1,0.8,0.7,0.6,1]), 4, 1, "rgba32f");
    tex.channel = kind === "uv0" ? 0 : 1; tex.generateMipmaps = false; tex.minFilter = tex.magFilter = "nearest";
    if (kind === "uv0" || kind === "uv1") result.emissiveMap = tex;
    else if (kind === "alpha") { result.map = tex; result.alphaTest = 0.5; }
    else {
        result.color.setRGB(1,1,1); result.emissive.setRGB(0,0,0); result.roughness = 1;
        if (kind === "color") result.vertexColors = true;
        else { result.normalMap = tex; tex.channel = kind === "normal0" ? 0 : 1; }
    }
    return result;
}
function half(bits: number): number {
    const exponent = (bits >>> 10) & 31;
    return (bits & 32768 ? -1 : 1) * (exponent === 31 ? NaN : ((bits & 1023) + (exponent ? 1024 : 0)) * 2 ** (Math.max(1, exponent) - 25));
}
async function sample(mode: "reference" | "hybrid" | "pt", geometry: BufferGeometry, mat: Material, actual: boolean, reflection: boolean): Promise<number[]> {
    const renderer = new Renderer({ width: 8, height: 8, present: false, upscaler: "off" });
    renderer.mode = mode; renderer.autoExposure = false; renderer.antialiasing = "none"; renderer.gi.enabled = false; renderer.ao.enabled = false; renderer.caustics.enabled = false; renderer.radianceCache.enabled = false; renderer.rayTracedGi = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = reflection ? 2 : 0; renderer.reference.spp = renderer.reference.samplesPerFrame = 64;
    renderer.virtualGeometry.settings.backend = "cpu"; renderer.virtualGeometry.settings.blocking = true; renderer.virtualGeometry.settings.poolMB = 1;
    const scene = new Scene(); scene.background = new Color(0,0,0);
    const camera = new PerspectiveCamera(2,1,0.01,20); camera.position.z = reflection ? 1 : 2;
    let container: VirtualGeometry | null = null;
    try {
        let target: Mesh | VirtualMesh = actual ? new VirtualMesh(container = VirtualGeometry.bakeMeshes(".nova/vg/render-attributes113.nvg", [geometry], { threads: 1 }), 0, mat) : new InstancedMesh(geometry,mat,1);
        if (target instanceof VirtualMesh && mode !== "reference") target = target.rayProxy(16)!;
        // Both proxy comparisons exclude raster drawing. Unlit targets isolate texture sampling from cache and geometric shading approximations.
        if (reflection && target instanceof Mesh) { target.rayOnly = true; target.rayCullBack = false; }
        if (reflection) {
            target.position.z = 3; target.rotation.y = Math.PI;
            scene.add(new Mesh(new PlaneGeometry(4,4), new MeshPhysicalMaterial({color:0xffffff,metalness:1,roughness:0})));
        }
        scene.add(target);
        const sun = new DirectionalLight(0xffffff,Math.PI); sun.position.set(1,0,2); sun.angularSize = 0; if (!reflection) scene.add(sun);
        renderer.render(scene,camera);
        if (mode === "reference") {
            const image = await renderer.reference.readRadiance(); return Array.from(image.pixels);
        }
        const image = await renderer.sceneColor.read(), data = new DataView(image.data), values: number[] = [];
        for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) for (let c = 0; c < 3; c++) values.push(half(data.getUint16(y*image.rowPitch+x*8+c*2,true)));
        return values;
    } finally { renderer.dispose(); container?.dispose(); }
}
it("virtual ray attributes > preserves source materials on reference primary rays", async () => {
    const rows: object[] = [], failures: string[] = [];
    for (const kind of ["uv0","uv1","color","alpha","normal0","normal1"]) {
        const geometry = input(), mat = material(kind);
        const expected = await sample("reference",geometry,mat,false,false), actual = await sample("reference",geometry,mat,true,false);
        const worst = Math.max(...actual.map((v,i) => Math.abs(v-expected[i]!)));
        const numeric = kind === "uv0" ? [0.1,0.2,0.3] : kind === "uv1" ? [0.8,0.7,0.6] : kind === "alpha" ? [0,0,0] : null;
        const absolute = numeric ? Math.max(...actual.map((v,i) => Math.abs(v-numeric[i%3]!))) : 0;
        if (!Number.isFinite(worst) || worst > 0.0005 || absolute > 0.000002) failures.push(kind);
        rows.push({kind,worst,absolute,sample:actual.slice(0,3)});
        writeFile(".nova/virtual-ray-primary.json",JSON.stringify({rows,failures}));
    }
    expect(failures).toEqual([]);
});
it("virtual ray attributes > preserves texture coordinates on reflected proxy hits", async () => {
    const rows: object[] = [], failures: string[] = [];
    for (const mode of ["hybrid","pt","reference"] as const) for (const kind of ["uv0","uv1","alpha"]) {
        const geometry = input(), physical = material(kind);
        const mat = new MeshBasicMaterial({color:0xffffff,map:kind === "alpha" ? physical.map : physical.emissiveMap,alphaTest:kind === "alpha" ? 0.5 : 0,side:DoubleSide});
        const expected = await sample(mode,geometry,mat,false,true), actual = await sample(mode,geometry,mat,true,true);
        const worst = Math.max(...actual.map((v,i) => Math.abs(v-expected[i]!)));
        const numeric = kind === "uv0" ? [0.1,0.2,0.3] : kind === "uv1" ? [0.8,0.7,0.6] : [0,0,0];
        // Realtime mirror reflectance uses the DFG lookup. Check color ratios separately from its magnitude.
        const scale = kind === "alpha" || mode === "reference" ? 1 : actual.reduce((a,b)=>a+b,0) / (actual.length/3 * numeric.reduce((a,b)=>a+b,0));
        const absolute = Math.max(...actual.map((v,i) => {
            const first = i - i%3;
            const pixelScale = kind === "alpha" || mode === "reference" ? 1 : (actual[first]!+actual[first+1]!+actual[first+2]!) / numeric.reduce((a,b)=>a+b,0);
            return Math.abs(v-pixelScale*numeric[i%3]!);
        }));
        if (!Number.isFinite(worst) || worst > 0.002 || absolute > (mode === "reference" ? 0.000002 : 0.0005) || (kind !== "alpha" && !(scale > 0.98 && scale < 1.02))) failures.push(`${mode}:${kind}`);
        rows.push({mode,kind,worst,absolute,scale,sample:actual.slice(0,3),expected:expected.slice(0,3)});
        writeFile(".nova/virtual-ray-reflections.json",JSON.stringify({rows,failures}));
    }
    expect(failures).toEqual([]);
});