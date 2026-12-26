import { BufferUsage, CinemaSequence, Color, DoubleSide, Group, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, OrthographicCamera,
    PerspectiveCamera, PlaneGeometry, Renderer, Scene, createBuffer, createComputePipeline, type ReferenceCameraKey } from "nova";
import { packReferenceCameraMotion } from "nova/render/camera-motion";
import { expect, it } from "nova/test";
import { writeFile } from "nova/fs";

const key = (seconds: number, x: number, targetX = x, fov = 0.01): ReferenceCameraKey => ({
    seconds, position: [x, 0, 1], target: [targetX, 0, 0], up: [0, 1, 0], fov,
});
const base = { keys: [key(0, -1), key(1, 1)], shutterOpen: 0, shutterClose: 1, aspect: 1 };

it("reference camera motion > normalize the shutter clock, clip endpoints and preserve interpolation keys", () => {
    const normal = packReferenceCameraMotion({ ...base, shutterOpen: 0.25, shutterClose: 0.75 });
    const shifted = packReferenceCameraMotion({ ...base, shutterOpen: 1e9 + 0.25, shutterClose: 1e9 + 0.75,
        keys: base.keys.map((row) => ({ ...row, seconds: row.seconds + 1e9 })) });
    expect(normal.key).toBe(shifted.key);
    const upScale = packReferenceCameraMotion({ ...base, keys: base.keys.map((row, index) => ({ ...row,
        up: row.up.map((value) => value * (index ? 1e-200 : 2)) as [number, number, number] })) });
    expect(upScale.key).toBe(packReferenceCameraMotion(base).key);
    expect(normal.exposure.keyCount).toBe(2);
    expect(normal.data[4]).toBe(-0.5);
    expect(normal.data[16]).toBe(0.5);
    expect(normal.data[7]).toBe(0);
    expect(normal.data[19]).toBe(1);
    const clamped = packReferenceCameraMotion({ ...base, keys: [key(0, 0), key(1, 2)], shutterOpen: -0.5, shutterClose: 0.5 });
    expect(clamped.exposure.keyCount).toBe(3);
    expect(clamped.data[4]).toBe(0);
    expect(clamped.data[16]).toBe(0);
    expect(clamped.data[19]).toBe(0.5);
    const fixed = packReferenceCameraMotion({ ...base, shutterOpen: 0.5, shutterClose: 0.5 });
    expect(fixed.exposure.keyCount).toBe(1);
    expect(fixed.data[4]).toBe(0);
    const hugeTimeline = packReferenceCameraMotion({ ...base, keys: [key(-1e308, -1), key(1e308, 1)],
        shutterOpen: 0, shutterClose: 0 });
    expect(hugeTimeline.data[4]).toBe(0);
});

it("reference camera motion > reject ambiguous or unrepresentable trajectories", () => {
    for (const motion of [
        { ...base, keys: [] }, { ...base, aspect: 0 }, { ...base, aspect: Infinity },
        { ...base, shutterClose: -1 }, { ...base, shutterOpen: NaN },
        { ...base, keys: [key(1, 0), key(0, 1)] }, { ...base, keys: [key(0, 0), key(0, 1)] },
        { ...base, keys: [{ ...key(0, 0), fov: 180 }] }, { ...base, keys: [{ ...key(0, 0), fov: 179.999999 }] },
        { ...base, keys: [{ ...key(0, 0), position: [Infinity, 0, 1] as const }] },
        { ...base, keys: [{ ...key(0, 0), target: [0, 0, 1] as const }] },
        { ...base, keys: [{ ...key(0, 0), up: [0, 0, 0] as const }] },
        { ...base, keys: [key(0, 0), { ...key(1, 0), target: [0, 0, 2] as const }] },
        { ...base, keys: [key(0, 0), { ...key(1, 0), up: [0, -1, 0] as const }] },
        { ...base, keys: [key(0, 0), key(0.5, 1), key(0.5 + 1e-10, 0), key(1, 1)] },
    ]) expect(() => packReferenceCameraMotion(motion)).toThrow();
});

it("reference camera motion > GPU rays match analytic translation, roll and vertical FOV", async () => {
    for (const [open, close] of [[0, 1], [0.125, 0.75]]) {
        const encoded = packReferenceCameraMotion({ ...base, shutterOpen: open!, shutterClose: close!, keys: [
            { ...key(0, 0, 0, 40), up: [0, 2, 0] }, { ...key(1, 2, 2, 80), up: [1e-200, 0, 0] },
        ] });
        const keys = createBuffer({ size: encoded.data.byteLength, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst });
        const output = createBuffer({ size: 3 * 5 * 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
        const pipeline = createComputePipeline({ file: "camera-motion-probe.slang", entry: "main" });
        try {
            keys.write(encoded.data);
            pipeline.dispatchThreads({ keys, output: output.uav }, [3]);
            const values = new Float32Array(await output.read());
            for (let index = 0; index < 3; index++) {
                const t = open! + (close! - open!) * index / 2, fov = (40 + 40 * t) * Math.PI / 180;
                const angle = Math.atan2(t, 1 - t), right = [Math.cos(angle), -Math.sin(angle), 0];
                const up = [Math.sin(angle), Math.cos(angle), 0];
                const rows = [[2 * t, 0, 1], [right[0]! * Math.sin(fov / 2), right[1]! * Math.sin(fov / 2), -Math.cos(fov / 2)], right, up, [0, 0, -1]];
                for (let row = 0; row < 5; row++) for (let channel = 0; channel < 3; channel++) {
                    expect(Math.abs(values[index * 20 + row * 4 + channel]! - rows[row]![channel]!) < 1e-5).toBe(true);
                }
            }
        } finally { keys.dispose(); output.dispose(); pipeline.dispose(); }
    }
});

it("reference camera motion > expose translation, pan, piecewise timing, held endpoints and focused thin lenses", async () => {
    const scene = new Scene();
    scene.background = new Color(0, 0, 0);
    scene.add(new Mesh(new PlaneGeometry(1, 10), new MeshBasicMaterial({ color: new Color(1, 1, 1), side: DoubleSide })));
    const camera = new PerspectiveCamera(0.01, 1, 0.001, 10);
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference";
    renderer.caustics.enabled = false;
    renderer.reference.maxBounces = 0;
    renderer.reference.spp = 16384;
    renderer.reference.samplesPerFrame = 4096;
    renderer.physicalCamera.shutter = 1;
    renderer.physicalCamera.focusDistance = 1;
    renderer.physicalCamera.focalLength = 50;
    renderer.physicalCamera.aperture = 2;
    const cases: { name: string; keys: ReferenceCameraKey[]; time: number; expected: number; lens: boolean;
        fog?: boolean; medium?: boolean }[] = [
        { name: "translation", keys: [key(0, -1), key(1, 1)], time: 0.5, expected: 0.5, lens: false },
        { name: "pan", keys: [key(0, 0, -1), key(1, 0, 1)], time: 0.5, expected: 0.5, lens: false },
        { name: "piecewise timing", keys: [key(0, -1), key(0.25, -1), key(0.75, 1), key(1, 1)], time: 0.5, expected: 0.25, lens: false },
        { name: "held endpoint", keys: [key(0, 0), key(1, 2)], time: 0, expected: 0.75, lens: false },
        { name: "focused moving lens", keys: [key(0, -1), key(1, 1)], time: 0.5, expected: 0.5, lens: true },
        { name: "moving camera fog absorption", keys: [key(0, -1), key(1, 1)], time: 0.5, expected: 0.5 * Math.exp(-0.2), lens: false, fog: true },
        { name: "moving camera enclosing absorption", keys: [key(0, -1), key(1, 1)], time: 0.5, expected: 0.25, lens: false, medium: true },
    ];
    const captures: { name: string; width: number; height: number; samples: number; sampleOffset: number;
        maxBounces: number; maxRadiance: number; pixels: number[]; cameraMotion: unknown }[] = [];
    try {
        for (const [index, test] of cases.entries()) {
            renderer.fog.enabled = !!test.fog;
            renderer.fog.density = 0.2;
            renderer.fog.heightFalloff = 0;
            renderer.fog.albedo = [0, 0, 0];
            renderer.reference.fog = test.fog ? renderer.fog : null;
            renderer.reference.cameraMedium = test.medium ? new MeshPhysicalMaterial({ transmission: 1,
                attenuationColor: new Color(0.5, 0.5, 0.5), attenuationDistance: 1 }) : null;
            const sequence = new CinemaSequence(test.keys);
            sequence.apply(camera, test.time);
            sequence.lens(renderer, camera, test.time, { depthOfField: test.lens });
            renderer.reference.sampleOffset = index * 16384;
            for (let frame = 0; frame < 4; frame++) renderer.render(scene, camera);
            const image = await renderer.reference.readRadiance();
            expect(image.samples).toBe(16384);
            expect(image.cameraMotion?.shutterOpen).toBe(test.time - 0.5);
            expect(image.cameraMotion?.shutterClose).toBe(test.time + 0.5);
            const limit = 6 * Math.sqrt(test.expected * (1 - test.expected) / image.samples) + 0.001;
            let worst = 0, sum = 0;
            for (const value of image.pixels) { worst = Math.max(worst, Math.abs(value - test.expected)); sum += value; }
            console.log(JSON.stringify({ name: test.name, samples: image.samples, expected: test.expected, mean: sum / image.pixels.length,
                worst, limit, cameraMotion: image.cameraMotion }));
            captures.push({ name: test.name, width: image.width, height: image.height, samples: image.samples,
                sampleOffset: image.sampleOffset, maxBounces: image.maxBounces, maxRadiance: image.maxRadiance,
                pixels: Array.from(image.pixels), cameraMotion: image.cameraMotion });
            writeFile(".nova/camera-motion-captures.json", JSON.stringify({ version: 1,
                fixture: { widthMetres: 1, heightMetres: 10, cameraDistanceMetres: 1, fovDegrees: 0.01 }, cases: captures }));
            expect(worst <= limit).toBe(true);
        }
        renderer.fog.enabled = false;
        renderer.reference.fog = null;
        renderer.reference.cameraMedium = null;
        const sequence = new CinemaSequence(base.keys);
        sequence.apply(camera, 0.5);
        sequence.lens(renderer, camera, 0.5, { motionBlur: false, depthOfField: false });
        expect(renderer.reference.cameraMotion).toBe(null);
        renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
        renderer.render(scene, camera);
        const fixed = await renderer.reference.readRadiance();
        expect(fixed.cameraMotion).toBe(null);
        for (const value of fixed.pixels) expect(value).toBe(1);
    } finally { renderer.dispose(); }
});

it("reference camera motion > reject orthographic requests without silently substituting another projection", () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference";
    renderer.reference.cameraMotion = base;
    try { expect(() => renderer.render(new Scene(), new OrthographicCamera(-1, 1, 1, -1))).toThrow(); }
    finally { renderer.dispose(); }
});

it("reference camera motion > sequence options clear stale motion and enforce world-space camera ownership", () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    const camera = new PerspectiveCamera();
    const sequence = new CinemaSequence(base.keys);
    try {
        sequence.apply(camera, 0.5);
        sequence.lens(renderer, camera, 0.5, { depthOfField: false });
        expect(renderer.reference.cameraMotion !== null).toBe(true);
        sequence.lens(renderer, camera, 0.5, { depthOfField: false, motionBlur: false });
        expect(renderer.reference.cameraMotion).toBe(null);
        expect(renderer.reference.cinemaLens).toBe(null);
        new Group().add(camera);
        expect(() => sequence.apply(camera, 0.5)).toThrow();
        expect(() => sequence.lens(renderer, camera, 0.5)).toThrow();
    } finally { renderer.dispose(); }
});


it("reference camera motion > a new exposure interval resets accumulated settings and readback metadata", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference";
    renderer.caustics.enabled = false;
    renderer.reference.spp = 8;
    renderer.reference.samplesPerFrame = 4;
    const scene = new Scene(), camera = new PerspectiveCamera(45, 1, 0.01, 10);
    scene.background = new Color(0.25, 0.5, 1);
    try {
        renderer.reference.cameraMotion = { ...base, keys: [key(0, 0), key(1, 0)] };
        renderer.render(scene, camera);
        renderer.render(scene, camera);
        expect(renderer.reference.samples).toBe(8);
        renderer.reference.cameraMotion = { ...base, shutterOpen: 10, shutterClose: 11,
            keys: [key(10, 0), key(11, 0)] };
        renderer.render(scene, camera);
        const image = await renderer.reference.readRadiance();
        expect(image.samples).toBe(4);
        expect(image.cameraMotion?.shutterOpen).toBe(10);
        expect(image.cameraMotion?.shutterClose).toBe(11);
        for (let i = 0; i < image.pixels.length; i++) expect(image.pixels[i]).toBe([0.25, 0.5, 1][i % 3]);
    } finally { renderer.dispose(); }
});
