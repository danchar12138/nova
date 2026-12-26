// Asset hot reload: a texture, a glTF model (with its external buffer) and a sound are loaded from files, the files are rewritten, and `reloadAsset` swaps the
// new content into the objects the game already holds. (The file watcher calls the same function.)
import { AudioSystem, BufferGeometry, GLTFLoader, Mesh, MeshStandardMaterial, TextureLoader, fs, reloadAsset } from "nova";
import { describe, expect, it } from "nova/test";

const DIR = ".nova/test/reload";

/** A 24-bit BMP of one flat color. */
function bmp(size: number, r: number, g: number, b: number): Uint8Array {
    const row = Math.ceil((size * 3) / 4) * 4;
    const out = new Uint8Array(54 + row * size);
    const v = new DataView(out.buffer);
    out[0] = 0x42; out[1] = 0x4d;
    v.setUint32(2, out.length, true); v.setUint32(10, 54, true); v.setUint32(14, 40, true);
    v.setInt32(18, size, true); v.setInt32(22, size, true); v.setUint16(26, 1, true); v.setUint16(28, 24, true);
    v.setUint32(34, row * size, true);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) out.set([b, g, r], 54 + y * row + x * 3);
    return out;
}

/** A 16-bit mono 48 kHz wav of a constant tone. */
function wav(seconds: number): Uint8Array {
    const n = Math.round(seconds * 48000);
    const out = new Uint8Array(44 + n * 2);
    const v = new DataView(out.buffer);
    out.set([0x52, 0x49, 0x46, 0x46], 0); v.setUint32(4, 36 + n * 2, true); out.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 48000, true); v.setUint32(28, 96000, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); out.set([0x64, 0x61, 0x74, 0x61], 36); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 48000)), true);
    return out;
}

/** A glTF with one mesh that has `quads` quads (4 vertices, 6 indices each), the geometry in a separate .bin, and a red or green material. */
function writeModel(quads: number, green: boolean | null, stem = "quads"): void {
    const positions: number[] = [], indices: number[] = [];
    for (let q = 0; q < quads; q++) {
        positions.push(q, 0, 0, q + 1, 0, 0, q + 1, 1, 0, q, 1, 0);
        indices.push(q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3);
    }
    const pos = new Float32Array(positions), idx = new Uint16Array(indices);
    const bin = new Uint8Array(pos.byteLength + Math.ceil(idx.byteLength / 4) * 4);
    bin.set(new Uint8Array(pos.buffer), 0);
    bin.set(new Uint8Array(idx.buffer), pos.byteLength);
    fs.writeFile(`${DIR}/${stem}.bin`, bin);
    const gltf = {
        asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: "Quads", mesh: 0 }],
        meshes: [{ name: "Quads", primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: green === null ? undefined : 0 }] }],
        materials: [{ name: "Paint", pbrMetallicRoughness: { baseColorFactor: green ? [0, 1, 0, 1] : [1, 0, 0, 1], metallicFactor: 0, roughnessFactor: 0.5 } }],
        buffers: [{ uri: `${stem}.bin`, byteLength: bin.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.byteLength }, { buffer: 0, byteOffset: pos.byteLength, byteLength: idx.byteLength }],
        accessors: [
            { bufferView: 0, componentType: 5126, count: positions.length / 3, type: "VEC3", min: [0, 0, 0], max: [quads, 1, 0] },
            { bufferView: 1, componentType: 5123, count: indices.length, type: "SCALAR" },
        ],
    };
    fs.writeFile(`${DIR}/${stem}.gltf`, JSON.stringify(gltf));
}

describe("asset hot reload", () => {
    it("uses glTF defaults when the primitive omits material, even if another material exists", async () => {
        writeModel(1, null, "no-material");
        const model = await new GLTFLoader().loadAsync(`${DIR}/no-material.gltf`);
        const found: MeshStandardMaterial[] = [];
        model.scene.traverse(o => { if (o instanceof Mesh) found.push(o.material as MeshStandardMaterial); });
        expect(found.length).toBe(1);
        const { color, metalness, roughness } = found[0]!;
        expect([color.r, color.g, color.b, metalness, roughness]).toEqual([1, 1, 1, 1, 1]);
    });
    it("a texture keeps its object and gets the new pixels and size; materials that use it are refreshed", () => {
        fs.writeFile(`${DIR}/paint.bmp`, bmp(2, 255, 0, 0));
        const tex = new TextureLoader().load(`${DIR}/paint.bmp`);
        const material = new MeshStandardMaterial({ map: tex });
        const version = material.version;
        expect(tex.width).toBe(2);
        expect((tex.data as Uint8Array)[0]).toBe(255);
        fs.writeFile(`${DIR}/paint.bmp`, bmp(4, 0, 0, 255));
        const events = reloadAsset(`${DIR}/paint.bmp`);
        expect(events.length).toBe(1);
        expect(events[0]!.ok).toBe(true);
        expect(tex.width).toBe(4);
        expect((tex.data as Uint8Array)[0]).toBe(0);
        expect((tex.data as Uint8Array)[2]).toBe(255);
        expect(material.version).toBeGreaterThan(version);
        // A broken file (half written) keeps the old content and reports the failure.
        fs.writeFile(`${DIR}/paint.bmp`, new Uint8Array([1, 2, 3]));
        const failed = reloadAsset(`${DIR}/paint.bmp`);
        expect(failed[0]!.ok).toBe(false);
        expect(tex.width).toBe(4);
    });

    it("a model keeps its scene, meshes, geometry and material objects; their content follows the files (also an external .bin)", async () => {
        writeModel(1, false);
        const gltf = await new GLTFLoader().loadAsync(`${DIR}/quads.gltf`);
        let mesh: Mesh | null = null;
        gltf.scene.traverse((o) => { if (o instanceof Mesh) mesh = o; });
        const m = mesh as unknown as Mesh;
        const geometry: BufferGeometry = m.geometry, material = m.material as MeshStandardMaterial, scene = gltf.scene;
        const geometryVersion = geometry.version;
        expect(geometry.vertexCount).toBe(4);
        expect(material.color.r).toBe(1);
        writeModel(3, true);
        const events = reloadAsset(`${DIR}/quads.bin`);   // only the buffer changed on disk? both did; the buffer alone triggers the reload
        expect(events.length).toBe(1);
        expect(events[0]!.ok).toBe(true);
        let after: Mesh | null = null;
        gltf.scene.traverse((o) => { if (o instanceof Mesh) after = o; });
        expect(gltf.scene === scene).toBe(true);
        expect((after as unknown as Mesh) === m).toBe(true);
        expect(m.geometry === geometry).toBe(true);
        expect(m.material === material).toBe(true);
        expect(geometry.vertexCount).toBe(12);
        expect(geometry.version).toBeGreaterThan(geometryVersion);
        expect(material.color.g).toBe(1);
        expect(material.color.r).toBe(0);
    });

    it("a sound keeps its handle and gets the new samples; a source that is playing finishes with the old ones", () => {
        fs.writeFile(`${DIR}/beep.wav`, wav(0.25));
        const audio = new AudioSystem({ device: false });
        const sound = audio.load(`${DIR}/beep.wav`);
        const id = sound.id;
        expect(Math.abs(sound.duration - 0.25)).toBeLessThan(0.01);
        const playing = audio.play(sound);
        fs.writeFile(`${DIR}/beep.wav`, wav(1));
        expect(reloadAsset(`${DIR}/beep.wav`)[0]!.ok).toBe(true);
        expect(sound.id).toBe(id);
        expect(Math.abs(sound.duration - 1)).toBeLessThan(0.01);
        expect(playing.playing).toBe(true);
        const next = audio.play(sound);   // the same Sound plays the new samples
        audio.update();
        audio.render(48000 / 2);
        expect(next.playing).toBe(true);
        expect(playing.playing).toBe(false);   // 0.25 s of old samples are over
    });
});
