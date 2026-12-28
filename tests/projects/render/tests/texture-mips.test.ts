import { BufferUsage, Color, DataTexture, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene,
    buildMipChainRgba8, buildNormalFootprint, compressTexture, copyTexture, createBuffer, createComputePipeline, createTexture, TextureUsage } from "nova";
import { linearSceneRgb } from "./linear-scene-rgb";
import { GpuSceneResources } from "nova/render/gpuscene";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("texture mip energy > normal covariance survives odd reductions and mirrored axes without changing RMS or source", () => {
    for (const [x,y,u,v] of [[32,0,255,128],[0,32,1,128],[32,32,128,255],[32,-32,128,1],[0,0,128,128]] as const) {
        const pixels = new Uint8Array(5*3*4);
        for (let i=0;i<pixels.length;i+=4) {
            const sign = i & 4 ? 1 : -1;
            pixels.set([128+x*sign,128+y*sign,247,i],i);
        }
        const copy = pixels.slice();
        for (const normalize of [false,true]) {
            const {rgba,directions} = buildNormalFootprint(pixels,5,3,normalize);
            expect(directions.length).toBe(6);
            for (let i=0;i<6;i+=2) {
                expect(directions[i]).toBe(u);
                expect(directions[i+1]).toBe(v);
            }
            const reference = buildMipChainRgba8(copy,5,3,normalize ? "normal-rms" : "linear-rms");
            expect(rgba.join()).toBe(reference.join());
            expect(pixels.join()).toBe(copy.join());
        }
    }
    expect(buildNormalFootprint(new Uint8Array(4),1,1).directions.length).toBe(0);
});

it("texture mip energy > preserves linear light, normal directions, odd edges and supplied levels on the GPU", async () => {
    const resources = new GpuSceneResources();
    const output = createBuffer({ size: 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    const pipeline = createComputePipeline({ file: "mip-probe.slang", entry: "main" });
    const rows: object[] = [], failures: string[] = [];
    async function check(name: string, tex: DataTexture, level: number, expected: number[]) {
        const source = resources.getTexture(tex)!;
        pipeline.dispatchThreads({ source, output: output.uav, level }, [1]);
        const actual = Array.from(new Float32Array(await output.read()));
        rows.push({ name, actual, expected });
        // One 8-bit sRGB re-encoding step near half intensity is about 0.006 in linear light.
        if (!actual.every((v, i) => Math.abs(v - expected[i]!) < 0.005)) failures.push(name);
    }
    try {
        const pair = new DataTexture(new Uint8Array([0, 255, 0, 0, 255, 0, 0, 255]), 2, 1);
        await check("linear pair", pair, 1, [0.5, 0.5, 0, 0.5]);
        pair.colorSpace = "srgb"; pair.needsUpdate = true;
        await check("sRGB pair", pair, 1, [0.5, 0.5, 0, 0.5]);
        await check("base unchanged", pair, 0, [0, 1, 0, 0]);
        for (const [w, h] of [[3, 1], [1, 3], [3, 3], [5, 3], [7, 5]] as const) {
            const bytes = new Uint8Array(w * h * 4 + 12).subarray(8, 8 + w * h * 4);
            for (let y = 0; y < h; ++y) for (let x = 0; x < w; ++x) {
                bytes.set([x === w - 1 ? 255 : 0, y === h - 1 ? 255 : 0, x + y === w + h - 2 ? 255 : 0, 255], (y * w + x) * 4);
            }
            const tex = new DataTexture(bytes, w, h);
            const level = Math.floor(Math.log2(Math.max(w, h)));
            const target = [1 / w, 1 / h, 1 / (w * h), 1];
            await check(`linear ${w}x${h}`, tex, level, target);
            tex.colorSpace = "srgb"; tex.needsUpdate = true;
            await check(`sRGB ${w}x${h}`, tex, level, target);
        }
        // Two unit normals (+X and +Y) average to a diagonal, not a vector of length 0.707.
        const normals = new DataTexture(new Uint8Array([255, 128, 128, 255, 128, 255, 128, 255]), 2, 1);
        await check("independent channels", normals, 1, [0.75, 0.75, 0.5, 1]);
        normals.mipContent = "normal";
        await check("unit diagonal", normals, 1, [0.5 + Math.SQRT1_2 / 2, 0.5 + Math.SQRT1_2 / 2, 0.5, 1]);
        await check("unchanged normal base", normals, 0, [1, 128 / 255, 128 / 255, 1]);
        expect(normals.clone().mipContent).toBe("normal");
        const version = normals.version;
        normals.mipContent = "normal";
        expect(() => { normals.mipContent = "other" as "normal"; }).toThrow("NV-ASSET-0001");
        expect(normals.version).toBe(version);
        const live = resources.getTexture(normals)!;
        normals.colorSpace = "srgb"; normals.needsUpdate = true;
        expect(() => resources.getTexture(normals)).toThrow("NV-ASSET-0001");
        expect(live.disposed).toBe(false);
        normals.generateMipmaps = false;
        await check("disabled mip generation: width, height, levels", normals, 0xffffffff, [2, 1, 1, 0]);
        normals.colorSpace = "linear"; normals.generateMipmaps = true; normals.mipContent = "channels";
        await check("restored independent channels", normals, 1, [0.75, 0.75, 0.5, 1]);
        const supplied = new DataTexture(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 255, 0, 255, 255]), 2, 1);
        supplied.mipLevels = 2; supplied.mipContent = "normal";
        await check("supplied level", supplied, 1, [1, 0, 1, 1]);
        writeFile(".nova/texture-mips.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { resources.dispose(); pipeline.dispose(); output.dispose(); }
});

it("texture mip energy > public generation supports nonzero offsets, normals and invalid inputs", () => {
    const pixels = new Uint8Array([0, 1, 2, 3, 0, 255, 0, 0, 255, 0, 0, 255, 17]).subarray(4, 12);
    const chain = buildMipChainRgba8(pixels, 2, 1, "srgb");
    expect(Array.from(chain)).toEqual([0, 255, 0, 0, 255, 0, 0, 255, 188, 188, 0, 128]);
    expect(Array.from(pixels)).toEqual([0, 255, 0, 0, 255, 0, 0, 255]);
    const normals = new Uint8Array([255, 128, 128, 255, 255, 128, 128, 255, 128, 255, 128, 255]);
    const last = buildMipChainRgba8(normals, 3, 1, "normal").slice(-4);
    expect(Array.from(last)).toEqual([241, 185, 128, 255]);
    const rms = buildMipChainRgba8(normals, 3, 1, "normal-rms");
    expect(Array.from(rms.slice(-4))).toEqual([241, 185, 128, 169]);
    expect(rms[3]).toBe(0); expect(normals[3]).toBe(255);
    const stripes = new Uint8Array([0,128,128,77,255,128,128,77,0,128,128,77,255,128,128,77]);
    expect(buildMipChainRgba8(stripes, 4, 1, "linear-rms").slice(-1)[0]).toBe(255);
    for (const width of [0, 1.5, 3]) {
        let code = "";
        try { buildMipChainRgba8(pixels, width, 1, "linear"); } catch (e) { code = (e as { code: string }).code; }
        expect(code).toBe("NV-ASSET-0001");
    }
});

it("texture mip energy > rejects a truncated refresh, then accepts a corrected upload", () => {
    const resources = new GpuSceneResources();
    try {
        for (const [format, size] of [["rgba8", 84], ["bc7", 48], ["bc5", 48], ["bc4", 24]] as const) {
            const tex = new DataTexture(new Uint8Array(size), 4, 4, format);
            tex.mipLevels = 3;
            const first = resources.getTexture(tex)!;
            tex.data = new Uint8Array(size - 1); tex.needsUpdate = true;
            let code = "";
            try { resources.getTexture(tex); } catch (e) { code = (e as { code: string }).code; }
            expect(code).toBe("NV-ASSET-0001");
            expect(first.disposed).toBe(false);
            tex.data = new Uint8Array(size); tex.needsUpdate = true;
            const replacement = resources.getTexture(tex)!;
            expect(first.disposed).toBe(true);
            expect(resources.getTexture(tex) === replacement).toBe(true);
        }
    } finally { resources.dispose(); }
});

it("texture mip energy > cutout levels follow sampled area across seams, odd dimensions and point filters", () => {
    // Independent quadrature in normalized UV, including the two half-texel border regions.
    for (const [w, h] of [[33, 17], [25, 1], [1, 21]] as const) {
        const pixels = new Uint8Array(w*h*4+5).subarray(5);
        for (let y=0; y<h; y++) for (let x=0; x<w; x++)
            pixels.set([x, y, 217, (x*17+y*29+x*y*3)%13 < 4 ? 255 : 0], 4*(y*w+x));
        const plain = buildMipChainRgba8(pixels, w, h, "srgb");
        for (const wrapS of ["clamp", "repeat"] as const) for (const wrapT of ["mirror", "repeat"] as const) {
            const options = { alphaTest: .57, wrapS, wrapT };
            const chain = buildMipChainRgba8(pixels, w, h, "srgb", options);
            expect(Array.from(chain.slice(0,pixels.length))).toEqual(Array.from(pixels));
            expect(chain.every((v,i) => i%4===3 || v===plain[i])).toBe(true);
            const measure = (data: Uint8Array, offset: number, width: number, height: number) => {
                const index = (i: number, n: number, repeat: boolean) => repeat ? (i+n)%n : Math.max(0,Math.min(n-1,i));
                const texel = (x: number, y: number) => data[offset+4*(index(y,height,wrapT==="repeat")*width+index(x,width,wrapS==="repeat"))+3]!;
                let hits=0;
                const nx=width===1?1:509, ny=height===1?1:503;
                for (let j=0;j<ny;j++) for (let i=0;i<nx;i++) {
                    const u=(i+.5)*width/nx-.5, v=(j+.5)*height/ny-.5, x=Math.floor(u), y=Math.floor(v);
                    const a=u-x, b=v-y;
                    const alpha=(1-b)*((1-a)*texel(x,y)+a*texel(x+1,y))+b*((1-a)*texel(x,y+1)+a*texel(x+1,y+1));
                    if (alpha>=255*options.alphaTest) hits++;
                }
                return hits/(nx*ny);
            };
            const ref=measure(pixels,0,w,h);
            let width: number=w, height: number=h, offset=0;
            while (width>1 || height>1) {
                offset+=4*width*height; width=Math.max(1,width>>1); height=Math.max(1,height>>1);
                const error=Math.abs(measure(chain,offset,width,height)-ref);
                expect(error).toBeLessThan(Math.abs(measure(plain,offset,width,height)-ref)+.005);
                if (width*height>80) expect(error).toBeLessThan(.015);
            }
        }
    }
    const tiny = new Uint8Array([0,0,0,255, 0,0,0,0, 0,0,0,255, 0,0,0,64]);
    const fitted = buildMipChainRgba8(tiny,4,1,"linear",{alphaTest:.7,minFilter:"nearest"});
    expect([fitted[19]!>=179,fitted[23]!>=179]).toEqual([false,true]);
    for (const alphaTest of [0,-1,1.1,NaN,1e-80]) {
        expect(()=>buildMipChainRgba8(tiny,4,1,"linear",{alphaTest})).toThrow("NV-ASSET-0001");
    }
    expect(()=>buildMipChainRgba8(tiny,4,1,"normal",{alphaTest:.5})).toThrow("NV-ASSET-0001");
});

it("texture mip energy > distant moving cutout strips retain analytic area on GPU before and after BC7", async () => {
    const r=new Renderer({width:32,height:32,present:false,upscaler:"off"});
    r.mode="raster"; r.gi.enabled=r.ao.enabled=r.caustics.enabled=false;
    const scene=new Scene(), camera=new PerspectiveCamera(90,1,.01,100);
    scene.background=new Color(0);
    const material=new MeshBasicMaterial({alphaTest:.5}), panel=new Mesh(new PlaneGeometry(64,64),material);
    panel.position.z=-16; scene.add(panel);
    const results: number[]=[];
    try {
        for (const mode of ["plain","fitted","bc7"]) {
            const pixels=new Uint8Array(256*256*4).fill(255);
            for (let i=0;i<256*256;i++) pixels[4*i+3]=i%8===1?255:0;
            const texture=new DataTexture(pixels,256,256); texture.anisotropy=1;
            if (mode!=="plain") {
                const options={alphaTest:material.alphaTest}; texture.mipContent=options; options.alphaTest=1;
                const version=texture.version;
                texture.mipContent={alphaTest:.5}; expect(texture.version).toBe(version);
                expect(texture.clone().mipContent).toEqual({alphaTest:.5});
                expect(()=>compressTexture(texture,{format:"bc4"})).toThrow("NV-ASSET-0001");
                if (mode==="bc7") {compressTexture(texture); expect(texture.format).toBe("bc7");}
            }
            material.map=texture; material.needsUpdate=true;
            let sum=0;
            for (let i=0;i<32;i++) {
                panel.position.x=(i+.5)/32;
                r.render(scene,camera);
                const rgb=await linearSceneRgb(r);
                for (let x=4;x<28;x++) sum+=rgb[3*(32*16+x)]!;
            }
            results.push(sum/(32*24));
        }
        writeFile(".nova/cutout-coverage.json",JSON.stringify(results));
        expect(results[0]).toBe(0);
        for (const area of results.slice(1)) expect(Math.abs(area-1/8)).toBeLessThan(.02);
    } finally {r.dispose();}
});

it("texture copy > restores every mip, array layer and volume slice in recording order", async () => {
    const output = createBuffer({ size: 16 * 9, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    const usage = TextureUsage.Sampled | TextureUsage.CopySrc | TextureUsage.CopyDst;
    const failures: string[] = [];
    try {
        for (const shape of ["array", "volume", "plane"]) {
            const desc = { width: 5, height: 3, mipLevels: 3, arrayLayers: shape === "array" ? 3 : 1, depth: shape === "volume" ? 4 : 1, usage };
            const src = createTexture(desc), dst = createTexture(desc);
            const pass = createComputePipeline({ file: "copy-probe.slang", defines: [shape.toUpperCase()] });
            const expected: number[] = [];
            try {
                for (let mip = 0; mip < 3; mip++) {
                    const width = desc.width >> mip, height = Math.max(1, desc.height >> mip), depth = Math.max(1, desc.depth >> mip);
                    for (let layer = 0; layer < desc.arrayLayers; layer++) {
                        const data = new Uint8Array(width * height * depth * 4);
                        dst.write(data, { mip, layer });
                        for (let z = 0; z < depth; z++) {
                            for (let i = 0; i < width * height; i++) {
                                const rgba = [mip + 10, layer + 20, z + 30, i + 40];
                                data.set(rgba, 4 * (z * width * height + i));
                                if (i === width * height - 1) expected.push(...rgba);
                            }
                        }
                        src.write(data, { mip, layer });
                    }
                }
                copyTexture(src, dst);
                src.write(new Uint8Array(5 * 3 * desc.depth * 4));
                pass.dispatchThreads({ source: dst, output: output.uav }, [1]);
                const actual = new Float32Array(await output.read());
                for (let i = 0; i < expected.length; i += 4) {
                    const texel = Array.from(actual.slice(i, i + 4), v => Math.round(v * 255));
                    if (texel.join() !== expected.slice(i, i + 4).join()) failures.push(`${shape}/${i / 4}: ${texel}`);
                }
            } finally { pass.dispose(); src.dispose(); dst.dispose(); }
        }
        expect(failures).toEqual([]);
    } finally { output.dispose(); }
});

it("texture copy > rejects aliasing and mismatched layouts before recording", async () => {
    const desc = { width: 4, height: 4, usage: TextureUsage.Sampled | TextureUsage.CopyDst | TextureUsage.CopySrc };
    const dst = createTexture(desc);
    try {
        dst.write(new Uint8Array(64).fill(47));
        expect(() => copyTexture(dst, dst)).toThrow("NV-GPU-0007");
        expect(() => createTexture({ ...desc, depth: 2, arrayLayers: 2 })).toThrow("NV-GPU-0007");
        for (const different of [{ width: 2 }, { height: 2 }, { mipLevels: 2 }, { depth: 2 }, { arrayLayers: 2 }, { format: "rgba16float" }]) {
            const src = createTexture({ ...desc, ...different });
            try { expect(() => copyTexture(src, dst)).toThrow("matching layouts"); }
            finally { src.dispose(); }
        }
        const { data, rowPitch } = await dst.read();
        const bytes = new Uint8Array(data);
        for (let y = 0; y < 4; y++) expect(bytes.slice(y * rowPitch, y * rowPitch + 16).every(v => v === 47)).toBe(true);
    } finally { dst.dispose(); }
});
