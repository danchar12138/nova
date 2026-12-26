import { BufferUsage, createBuffer, createComputePipeline, BufferAttribute, Color, DirectionalLight, DataTexture, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene } from "nova";
import { BUILTIN_MATERIAL_DEFINES } from "nova/render/material-defines";
import { GpuSceneResources, MATERIAL_FLOATS } from "nova/render/gpuscene";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

function half(bits: number): number {
    const sign = bits & 32768 ? -1 : 1, e = (bits >>> 10) & 31, f = bits & 1023;
    return sign * (e === 0 ? f * 2 ** -24 : e === 31 ? f ? NaN : Infinity : (1 + f / 1024) * 2 ** (e - 15));
}
function texture(channel: number, normal = false): DataTexture {
    const tex = new DataTexture(new Float32Array(normal ? [0.5, 0.5, 1, 1, 0.8, 0.5, 0.9, 1] : [0.1, 0.2, 0.3, 1, 0.8, 0.7, 0.6, 1]), 2, 1, "rgba32f");
    tex.channel = channel; tex.minFilter = tex.magFilter = "nearest"; tex.generateMipmaps = false;
    return tex;
}
async function capture(mode: "raster" | "hybrid" | "pt" | "reference", slot: string, selected: boolean, forward: boolean): Promise<number[]> {
    const renderer = new Renderer({ width: 8, height: 8, present: false }); renderer.mode = mode; renderer.autoExposure = false; renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0; renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const camera = new PerspectiveCamera(0.001, 1, 0.0001, 100); camera.position.z = 0.25;
    const material = new MeshPhysicalMaterial({ color: new Color(0.7, 0.5, 0.3), roughness: 0.6, metalness: 0.4 }); material.transparent = forward;
    const map = texture(selected ? 1 : 0, slot.startsWith("normal") || slot.startsWith("coatNormal") || slot.startsWith("detail"));
    if (slot === "base") material.map = map;
    else if (slot === "alpha") {
        map.data = new Float32Array([0.1, 0.2, 0.3, 0, 0.8, 0.7, 0.6, 1]);
        material.map = map; material.alphaTest = 0.5;
    }
    else if (slot === "minified") {
        map.data = new Float32Array([1,0,0,1,1,0,0,1,0,0,1,1]); map.mipLevels = 2;
        material.color.setRGB(0,0,0); material.specularIntensity = 0; material.metalness = 0;
        material.emissive.setRGB(1,1,1); material.emissiveMap = map;
        camera.fov = 40; camera.updateProjectionMatrix();
    }
    else if (slot === "anisotropy") { material.anisotropy = 0.9; material.anisotropyMap = map; }
    else if (slot === "rough") material.roughnessMap = map;
    else if (slot === "metal") material.metalnessMap = map;
    else if (slot === "emission") { material.emissive.setRGB(1, 1, 1); material.emissiveMap = map; }
    else if (slot === "coat") { material.clearcoat = 1; material.clearcoatRoughness = 0.4; material.clearcoatMap = map; }
    else if (slot === "sheen") { material.sheen = 1; material.sheenColor.setRGB(1, 1, 1); material.sheenColorMap = map; }
    else if (slot.startsWith("detail")) material.detailNormalMap = map;
    else if (slot.startsWith("normal")) material.normalMap = map;
    else if (slot.startsWith("coatNormal")) { material.clearcoat = 1; material.clearcoatRoughness = 0.4; material.clearcoatNormalMap = map; }
    const geometry = new PlaneGeometry(2, 2);
    const coords = geometry.getAttribute("uv")!.array;
    const uv0 = new Float32Array(coords.length), uv1 = new Float32Array(coords.length);
    for (let i = 0; i < coords.length; i += 2) {
        uv0[i] = (selected ? 0.2 : 0.7) + coords[i]! * 0.1; uv0[i + 1] = 0.2 + coords[i + 1]! * 0.1;
        uv1[i] = 0.7 + (slot.endsWith("rotated") ? coords[i + 1]! : coords[i]!) * 0.1;
        uv1[i + 1] = 0.2 + (slot.endsWith("rotated") ? 1 - coords[i]! : coords[i + 1]!) * 0.1;
        if (slot === "minified") { uv1[i] = coords[i]! * 100000; uv1[i + 1] = coords[i + 1]! * 100000; }
        if (!selected) { uv0[i] = uv1[i]!; uv0[i + 1] = uv1[i + 1]!; }
    }
    geometry.setAttribute("uv", new BufferAttribute(uv0, 2)); geometry.setAttribute("uv1", new BufferAttribute(uv1, 2)); geometry.computeTangents();
    const lamp = new PointLight(0xffffff, 4 * Math.PI, 0); lamp.position.set(1, 0.5, 2);
    scene.add(new Mesh(geometry, material), lamp);
    try {
        renderer.render(scene, camera); const image = await renderer.sceneColor.read(); const data = new DataView(image.data), result: number[] = [];
        for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) for (let c = 0; c < 3; c++) result.push(half(data.getUint16(y * image.rowPitch + x * 8 + c * 2, true)));
        return result;
    } finally { renderer.dispose(); }
}
it("texture UV > selects independent UV1 in four modes and the forward pass", async () => {
    const rows: object[] = [], failed: string[] = [];
    for (const mode of ["raster", "hybrid", "pt", "reference"] as const) for (const forward of mode === "raster" ? [false, true] : [false]) {
        for (const slot of ["base", "rough", "anisotropy", "metal", "emission", "coat", "sheen", "normal", "coatNormal", "normal-rotated", "coatNormal-rotated", "alpha", "minified", "detail", "detail-rotated"]) {
            if (forward && slot.startsWith("detail")) continue;
            const actual = await capture(mode, slot, true, forward), expected = await capture(mode, slot, false, forward);
            const worst = Math.max(...actual.map((value, i) => Math.abs(value - expected[i]!)));
            const name = `${mode}/${forward ? "forward" : "opaque"}/${slot}`;
            if (slot === "minified" && mode !== "reference") {
                for (let i = 0; i < actual.length; i++) if (Math.abs(actual[i]! - (i % 3 === 2 ? 1 : 0)) > 0.002) failed.push(`${name}/LOD`);
            }
            if (!Number.isFinite(worst) || worst > 0.002 || Math.max(...expected) < 0.0001) failed.push(name);
            rows.push({ name, actual, expected, worst });
            writeFile(".nova/texture-uv.json", JSON.stringify({ rows, failed }));
        }
    }
    expect(failed).toEqual([]);
});


it("texture UV > uses UV1 alpha for sun shadow maps and traced shadows", async () => {
    const rows: object[] = [], failed: string[] = [];
    for (const mode of ["raster", "hybrid", "pt", "reference"] as const) {
        const values: number[] = [];
        for (const kind of ["selected", "canonical", "clear"]) {
            const renderer = new Renderer({ width: 8, height: 8, present: false }); renderer.mode = mode; renderer.autoExposure = false;
            renderer.caustics.enabled = false; renderer.gi.enabled = false; renderer.ao.enabled = false;
            renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0; renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
            const scene = new Scene(); scene.background = new Color(0,0,0);
            const camera = new PerspectiveCamera(0.001,1,0.001,10); camera.position.z = 1;
            const target = new Mesh(new PlaneGeometry(2,2), new MeshPhysicalMaterial({color:0xffffff,specularIntensity:0})); target.receiveShadow = true;
            const map = new DataTexture(new Float32Array([1,1,1,0,1,1,1,1]),2,1,"rgba32f"); map.generateMipmaps = false; map.minFilter = map.magFilter = "nearest"; map.channel = kind === "selected" ? 1 : 0;
            const geometry = new PlaneGeometry(0.4,0.4), count = geometry.getAttribute("position")!.count;
            const uv0 = new Float32Array(count * 2), uv1 = new Float32Array(count * 2);
            for (let i = 0; i < count; i++) { uv0[i*2] = kind === "canonical" ? 0.75 : 0.25; uv1[i*2] = 0.75; }
            geometry.setAttribute("uv", new BufferAttribute(uv0,2)); geometry.setAttribute("uv1", new BufferAttribute(uv1,2));
            const caster = new Mesh(geometry,new MeshPhysicalMaterial({map,alphaTest:0.5,color:0,specularIntensity:0})); caster.position.set(0.5,0,0.5); caster.castShadow = true;
            const sun = new DirectionalLight(0xffffff,4*Math.PI); sun.position.set(1,0,1); sun.angularSize = 0; sun.castShadow = true; sun.shadow.mapSize.set(512,512); sun.shadow.contactLength = 0; sun.shadow.distance = 8;
            scene.add(target,caster,sun);
            try {
                renderer.render(scene,camera); const image = await renderer.sceneColor.read();
                values.push(half(new DataView(image.data).getUint16(4*image.rowPitch+4*8,true)));
            } finally { renderer.dispose(); }
        }
        if (Math.abs(values[0]!-values[1]!) > 0.002 || values[0]! > 0.01 || values[2]! < 0.1) failed.push(mode);
        rows.push({ mode, values });
        writeFile(".nova/texture-uv-shadows.json",JSON.stringify({rows,failed}));
    }
    expect(failed).toEqual([]);
});


it("texture UV > rejects unsupported channels in main and independent texture views with repair", () => {
    const resources = new GpuSceneResources(), buffer = new Float32Array(MATERIAL_FLOATS), words = new Uint32Array(buffer.buffer);
    const tex = texture(0), material = new MeshPhysicalMaterial({map:tex});
    try {
        for (const value of [-1,2,0.5,NaN,Infinity]) {
            tex.channel = value;
            expect(() => resources.packMaterial(material,buffer,words,0)).toThrow("texture.channel");
        }
        material.map = null; material.roughnessMap = texture(0); material.metalnessMap = tex;
        expect(() => resources.packMaterial(material,buffer,words,0)).toThrow("texture.channel");
        material.metalnessMap = null; material.clearcoat = 1; material.clearcoatNormalMap = tex;
        expect(() => resources.packMaterial(material,buffer,words,0)).toThrow("texture.channel");
        tex.channel = 1;
        resources.packMaterial(material,buffer,words,0);
        expect(tex.clone().channel).toBe(1);
    } finally { resources.dispose(); }
});


it("texture UV > preserves each slot and independent layer views in packed GPU records", async () => {
    const resources = new GpuSceneResources(), packed = new Float32Array(32*MATERIAL_FLOATS), words = new Uint32Array(packed.buffer);
    const materials = createBuffer({size:packed.byteLength,stride:MATERIAL_FLOATS*4,usage:BufferUsage.Storage|BufferUsage.CopyDst});
    const output = createBuffer({size:32*16,stride:16,usage:BufferUsage.Storage|BufferUsage.CopySrc});
    const pipeline = createComputePipeline({file:"texture-uv-probe.slang",defines:[...BUILTIN_MATERIAL_DEFINES]});
    const rows: object[] = [], failed: number[] = [];
    try {
        for(let i=0;i<32;i++) {
            const material = new MeshPhysicalMaterial(), tex = texture(i%2);
            if(i<2)material.map=tex;
            else if(i<4)material.roughnessMap=material.metalnessMap=tex;
            else if(i<6)material.normalMap=tex;
            else if(i<8)material.aoMap=tex;
            else if(i<10)material.emissiveMap=tex;
            else if(i<12)material.clearcoatMap=tex;
            else if(i<14)material.heightMap=tex;
            else if(i<16)material.detailNormalMap=tex;
            else if(i<18)material.transmissionMap=tex;
            else if(i<20)material.sheenColorMap=tex;
            else if(i<22){material.roughnessMap=texture(0);material.metalnessMap=tex;}
            else if(i<24){material.clearcoat=1;material.clearcoatNormalMap=tex;}
            else if(i<26)material.clearcoatRoughnessMap=tex;
            else if(i<28)material.iridescenceMap=tex;
            else if(i<30)material.specularIntensityMap=tex;
            else material.sheenRoughnessMap=tex;
            resources.packMaterial(material,packed,words,i);
        }
        materials.write(packed);pipeline.dispatchThreads({materials,output:output.uav},[32]);
        const actual = new Float32Array(await output.read());
        for(let i=0;i<32;i++) {
            const expected = i%2 ? [0.8,0.7,0.6,1] : [0.1,0.2,0.3,1], value = Array.from(actual.slice(i*4,i*4+4));
            if(value.some((v,k)=>!Number.isFinite(v)||Math.abs(v-expected[k]!)>0.000002))failed.push(i);
            rows.push({i,value,expected});
        }
        writeFile(".nova/texture-uv-slots.json",JSON.stringify({rows,failed}));
        expect(failed).toEqual([]);
    } finally { resources.dispose();materials.dispose();output.dispose();pipeline.dispose(); }
});

it("texture UV > repeated authored albedo is unchanged unless stochastic sampling is explicit", () => {
    const resources = new GpuSceneResources(), buffer = new Float32Array(MATERIAL_FLOATS), words = new Uint32Array(buffer.buffer);
    const map = texture(0), material = new MeshPhysicalMaterial({map, roughness: 0.6, metalness: 0});
    map.repeat = [8, 8];
    const flags = () => { resources.packMaterial(material, buffer, words, 0); return words[16]! & 48; };
    try {
        expect(flags()).toBe(0);
        material.stochasticAlbedo = true;
        expect(flags()).toBe(32);
        material.normalMap = texture(0, true);
        expect(flags()).toBe(0);
    } finally { resources.dispose(); }
});


it("texture UV > samples independent layer channels in one GPU material without repacking", async () => {
    const resources = new GpuSceneResources(), packed = new Float32Array(MATERIAL_FLOATS);
    const materials = createBuffer({size: packed.byteLength, stride: packed.byteLength, usage: BufferUsage.Storage | BufferUsage.CopyDst});
    const output = createBuffer({size: 64, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc});
    const pipeline = createComputePipeline({file: "texture-uv-probe.slang", entry: "layers", defines: [...BUILTIN_MATERIAL_DEFINES]});
    try {
        const a = texture(0), b = texture(1);
        a.data = b.data = new Float32Array([0.1,0.2,0.3,0.4, 0.8,0.7,0.6,0.5]);
        const material = new MeshPhysicalMaterial({ clearcoat: 1, clearcoatRoughness: 1, iridescence: 1,
            specularIntensity: 1, sheen: 1, sheenColor: 0xffffff, sheenRoughness: 1, transmission: 0.5,
            clearcoatMap: a, clearcoatRoughnessMap: b, iridescenceMap: b, specularIntensityMap: a,
            sheenColorMap: a, sheenRoughnessMap: b, transmissionMap: a, thickness: 2, thicknessMap: a,
            specularColorMap: b, iridescenceThicknessMap: a, iridescenceThicknessRange: [100, 400] });
        resources.packMaterial(material, packed, new Uint32Array(packed.buffer), 0);
        materials.write(packed); pipeline.dispatchThreads({materials, output: output.uav}, [1]);
        const result = new Float32Array(await output.read());
        const expected = [0.1,0.7,0.8,0.4, 0.1,0.2,0.3,0.5, 0.05,0,0,0, 0.4,0.8,160,0.8];
        expect(Array.from(result)).toEqual(Array.from(new Float32Array(expected)));
    } finally { resources.dispose(); materials.dispose(); output.dispose(); pipeline.dispose(); }
});
