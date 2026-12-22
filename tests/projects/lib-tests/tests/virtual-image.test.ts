import { fs, VirtualTextureSet } from "nova";
import { expect, it } from "nova/test";

it("project texture > one project image per entry, preserving usage and order", () => {
    const file = ".nova/vt/input.tga";
    const image = new Uint8Array(18 + 128 * 128 * 3);
    image.set([0, 0, 2]); image.set([128, 0, 128, 0, 24, 32], 12);
    image.fill(128, 18);
    fs.writeFile(file, image);
    const set = VirtualTextureSet.bake(".nova/vt/stream.nvt", [{file, usage: "normal"}, {file, usage: "data", wrap: false}], {quality: 0});
    try {
        expect(set.textures.length).toBe(2);
        expect(set.texture(0).pageFormat).toBe("bc5");
        expect(set.texture(1).pageFormat).toBe("bc7");
        expect(set.texture(0).width).toBe(128);
        expect(() => set.texture(2)).toThrow("2 textures");
    } finally { set.dispose(); }
});
