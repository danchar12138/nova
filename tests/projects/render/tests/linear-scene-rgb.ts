import type { Renderer } from "nova";

/** Read linear RGB before display conversion, preserving all rows and rejecting nonfinite output. */
export async function linearSceneRgb(renderer: Renderer): Promise<number[]> {
    if (renderer.mode === "reference") return Array.from((await renderer.reference.readRadiance()).pixels);
    const image = await renderer.sceneColor.read(), data = new DataView(image.data), values: number[] = [];
    for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) for (let c = 0; c < 3; c++) {
        const bits = data.getUint16(y * image.rowPitch + x * 8 + c * 2, true), exponent = (bits >>> 10) & 31;
        if (exponent === 31) throw new Error(`nonfinite scene color at (${x}, ${y}) channel ${c}`);
        values.push((bits & 32768 ? -1 : 1) * ((bits & 1023) + (exponent ? 1024 : 0)) * 2 ** (Math.max(1, exponent) - 25));
    }
    return values;
}
