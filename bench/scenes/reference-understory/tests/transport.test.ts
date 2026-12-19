import { fs } from "nova";
import { expect, it } from "nova/test";
import { makeRig, setView } from "../src/rig";

function half(bits: number): number {
    const e = (bits >> 10) & 31, f = (bits & 1023) / 1024;
    return e === 31 ? Number.NaN : (bits & 32768 ? -1 : 1) * (e ? (1 + f) * 2 ** (e - 15) : f * 2 ** -14);
}

it("reference understory > exports converged whole images of terrain, curved leaves and wavy closed water", async () => {
    const size = 64, rig = makeRig(size), captures: unknown[] = [];
    const { renderer, scene, camera } = rig;
    const capture = async (view: string, state: string, spp: number, offset: number) => {
        renderer.reference.spp = renderer.reference.samplesPerFrame = spp;
        renderer.reference.sampleOffset = offset;
        renderer.render(scene, camera);
        expect(renderer.reference.samples).toBe(spp);
        const shot = await renderer.sceneColor.read();
        expect(shot.format).toBe("RGBA16_FLOAT");
        const data = new DataView(shot.data), pixels: number[] = [];
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) for (let c = 0; c < 3; c++) {
            const v = half(data.getUint16(y * shot.rowPitch + x * 8 + c * 2, true));
            if (!Number.isFinite(v) || v < 0) throw new Error(JSON.stringify({ view, state, x, y, c, v }));
            pixels.push(v);
        }
        captures.push({ view, state, width: size, height: size, spp, offset, pixels });
        fs.writeFile(".nova/outdoor-captures.json", JSON.stringify(captures));
        console.log(JSON.stringify({ name: "understory linear capture", view, state, spp, offset, min: Math.min(...pixels), max: Math.max(...pixels) }));
        return pixels;
    };
    try {
        for (const view of ["hero", "shore", "underleaf"]) {
            setView(rig, view);
            await capture(view, "coarse", 8192, 2228224);
            const first = await capture(view, "full", 131072, 2236416);
            const second = await capture(view, "independent", 131072, 2367488);
            const worst = Math.max(...first.map((v, i) => Math.abs(v - second[i]!)));
            console.log(JSON.stringify({ name: "understory convergence", view, worst, limit: 0.006 }));
            expect(worst).toBeLessThan(0.006);
        }
    } finally {
        renderer.dispose();
    }
});
