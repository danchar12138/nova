import { BufferAttribute, PlaneGeometry, VirtualGeometry } from "nova";
import { readFile, writeFile } from "nova/fs";
import { native } from "nova-native";
import { expect, it } from "nova/test";

it("virtual material streams > preserves the base layout, keys every extension and checks version and bounds", () => {
    const g = new PlaneGeometry(2, 2), n = g.vertexCount;
    const path = ".nova/vg/layout120.nvg";
    const bake = (mask: number, value: number): string => {
        for (const [bit, key, size] of [[1, "uv1", 2], [2, "color", 4], [4, "tangent", 4]] as const) {
            if (bit & mask) g.setAttribute(key, new BufferAttribute(new Float32Array(n * size).fill(value), size));
            else g.deleteAttribute(key);
        }
        const geo = VirtualGeometry.bakeMeshes(path, [g], { threads: 1, compress: false });
        try {
            const header = new DataView(readFile(geo.path));
            expect(header.getUint32(4, true)).toBe(mask ? 2 : 1);
            expect(new DataView(geo.table("clusters")).getUint32(60, true)).toBe(mask);
            const extra = ((mask & 1) ? 8 : 0) + ((mask & 2) ? 16 : 0) + ((mask & 4) ? 16 : 0);
            expect(new DataView(geo.table("pages")).getUint32(12, true)).toBe(n * (20 + extra) + 8);
            return geo.path;
        } finally { geo.dispose(); }
    };
    const paths = Array.from({ length: 8 }, (_, mask) => bake(mask, 1));
    expect(new Set(paths).size).toBe(8);
    for (const mask of [1, 2, 4]) {
        expect(bake(mask, 0.75) !== paths[mask]).toBe(true);
        expect(bake(mask, 1)).toBe(paths[mask]);
    }
    for (const [index, field, value] of [[7, "version", 1], [7, "mask", 8], [1, "mask", 7]] as const) {
        const file = readFile(paths[index]!), view = new DataView(file);
        view.setUint32(field === "version" ? 4 : view.getUint32(24, true) + 80 + 60, value, true);
        writeFile(path, file);
        expect(() => VirtualGeometry.open(path).dispose()).toThrow("invalid NVG1 cluster range");
    }
    writeFile(path, readFile(paths[0]!));
});

it("virtual material streams > rejects incomplete streams and retains the old native bake contract", () => {
    const path = ".nova/vg/native120.nvg", pos = new Float32Array([0,0,0, 1,0,0, 0,1,0]), empty = new Float32Array(0);
    const args = [path, pos, empty, empty, new Uint32Array([0,1,2]), [3] as number[], [3] as number[], false, 1] as const;
    const legacy = native.vgBakeMeshes(...args);
    expect(native.vgBakeMeshStreams(...args, [0], empty).path).toBe(legacy.path);
    expect(() => native.vgBakeMeshStreams(...args, [8], empty)).toThrow("mask");
    expect(() => native.vgBakeMeshStreams(...args, [1, 2], empty)).toThrow("mask");
    expect(() => native.vgBakeMeshStreams(...args, [1], new Float32Array(4))).toThrow("attribute size");
    expect(() => native.vgBakeMeshStreams(...args, [1], new Float32Array(6).fill(Infinity))).toThrow("non-finite");
    const result = native.vgBakeMeshStreams(...args, [1], new Float32Array(6));
    expect(result.path !== legacy.path).toBe(true);
    for (const name of ["uv1", "color", "tangent"]) {
        const mesh = new PlaneGeometry(2, 2);
        mesh.setAttribute(name, new BufferAttribute(new Float32Array(mesh.vertexCount), 1));
        expect(() => VirtualGeometry.bakeMeshes(path, [mesh]).dispose()).toThrow("components");
    }
});
