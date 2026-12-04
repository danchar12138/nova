// Acceptance fixture for hot reload (P2-3, P2-4): renders a constant color and logs what the GPU produced.
// The log line `probe <r> <g> <b> <unix_ms> <scale>` lets the test measure save-to-picture latency end to end.
import { TextureUsage, createComputePipeline, createTexture, onFrame, time } from "nova";

const SCALE = 1.0;

const pipeline = createComputePipeline({ file: "probe.slang" });
const target = createTexture({ width: 4, height: 4, usage: TextureUsage.Storage | TextureUsage.CopySrc, name: "probe target" });
console.info(`probe script loaded scale=${SCALE}`);

let pending = false;
onFrame(() => {
    pipeline.dispatch({ output: target.uav, scale: SCALE }, [1, 1, 1]);
    if (time.frame % 3 === 0 && !pending) {
        pending = true;
        void target.read().then((result) => {
            const v = new Uint8Array(result.data);
            console.info(`probe ${v[0]} ${v[1]} ${v[2]} ${Math.round(performance.timeOrigin + performance.now())} ${SCALE}`);
            pending = false;
        });
    }
});
