// Harness for the Three.js-style scripts: reads the rendered image back and summarises it.
import type { Renderer } from "nova";
import { waitFrames } from "nova/test";

export interface ImageStats {
    width: number;
    height: number;
    /** Number of distinct colors after quantizing each channel to 4 bits. */
    colors: number;
    /** Mean of the three color channels, 0..255. */
    mean: number;
}

/** Lets a few frames run (so animation loops execute), then reads the renderer's output image. */
export async function snapshot(renderer: Renderer, frames = 4): Promise<ImageStats> {
    await waitFrames(frames);
    const shot = await renderer.outputTexture.read();
    const bytes = new Uint8Array(shot.data);
    const seen = new Set<number>();
    let sum = 0;
    for (let y = 0; y < shot.height; y++) {
        for (let x = 0; x < shot.width; x++) {
            const o = y * shot.rowPitch + x * 4;
            seen.add(((bytes[o] >> 4) << 8) | ((bytes[o + 1] >> 4) << 4) | (bytes[o + 2] >> 4));
            sum += bytes[o] + bytes[o + 1] + bytes[o + 2];
        }
    }
    return { width: shot.width, height: shot.height, colors: seen.size, mean: sum / (shot.width * shot.height * 3) };
}
