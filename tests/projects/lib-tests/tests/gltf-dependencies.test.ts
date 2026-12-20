import { GLTFLoader, Mesh, reloadAsset } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

function model(url: string, uri: string): void {
    const text = JSON.stringify({ asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        buffers: [{ uri, byteLength: 36 }], bufferViews: [{ buffer: 0, byteLength: 36 }],
        accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }] });
    if (url.endsWith(".gltf")) { writeFile(url, text); return; }
    const json = new TextEncoder().encode(text.padEnd((text.length + 3) & ~3));
    const file = new Uint8Array(20 + json.length);
    new Uint32Array(file.buffer, 0, 5).set([0x46546c67, 2, file.length, json.length, 0x4e4f534a]);
    file.set(json, 20); writeFile(url, file);
}

function triangle(path: string, extent: number): void {
    writeFile(path, new Float32Array([0,0,0, extent,0,0, 0,extent,0]));
}

for (const ext of ["gltf", "glb"]) {
    it(`glTF dependency changes > ${ext} updates external paths only after a successful reload`, async () => {
        const dir = `.nova/asset126-${ext}`, url = `${dir}/sub/mesh.${ext}`, a = `${dir}/first data.bin`, b = `${dir}/new.bin`;
        model(url, "../first%20data.bin"); triangle(a, 1); triangle(b, 3);
        const loaded = await new GLTFLoader().loadAsync(url), meshes: Mesh[] = [];
        loaded.scene.traverse(o => { if (o instanceof Mesh) meshes.push(o); });
        const width = () => meshes[0]!.geometry.computeBoundingBox().max.x;
        const reload = (path: string) => reloadAsset(path).filter(e => e.path === url).map(e => e.ok);
        expect(width()).toBe(1);
        triangle(a, 2); expect(reload(a)).toEqual([true]); expect(width()).toBe(2);
        writeFile(url, "invalid"); expect(reload(url)).toEqual([false]); expect(width()).toBe(2);
        model(url, "../new.bin"); expect(reload(a)).toEqual([true]); expect(width()).toBe(3);
        expect(reload(a)).toEqual([]);
        triangle(b, 4); expect(reload(b)).toEqual([true]); expect(width()).toBe(4);
    });
}
