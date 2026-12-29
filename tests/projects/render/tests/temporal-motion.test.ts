import { LightCloud, Color, createTexture, DataTexture, DirectionalLight, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry,
    Renderer, RenderSurface, Scene, SpatialResolve, TemporalResolve, TextureUsage } from "nova";
import { expect, it } from "nova/test";

function targets(width: number, height: number) {
    const texture = (format = "rgba16float") => createTexture({ width, height, format, usage: TextureUsage.Sampled | TextureUsage.Storage });
    const current = texture(), history = texture(), output = texture(), depth = texture("r32float"), motion = texture("rg32float");
    const pass = new TemporalResolve();
    motion.clear([0, 0, 0, 0]); depth.clear([.25, 0, 0, 0]);
    return { current, history, output, depth, motion, pass, dispose() {
        pass.dispose();
        for (const t of [current, history, output, depth, motion]) t.dispose();
    } };
}

it("standalone stages > temporal motion > revealed texture behind narrow solids and sky, isolated depth retains history", async () => {
    const width = 32, height = 16, n = width * height, x = 14, index = width * 8 + x;
    const set = targets(width, height), { current, history, output, depth, motion, pass } = set;
    const previous = createTexture({width, height, format: "r32float", usage: TextureUsage.Sampled});
    const color = new Uint16Array(n * 4), jitter = [0, 0] as const;
    for (let i = 0; i < n; i++) color.set(i % 2 ? [0x3c00, 0x3c00, 0x3c00, 0x3c00] : [0, 0, 0, 0x3c00], 4 * i);
    current.write(color); history.clear([.5, .5, .5, 1]);
    const samples: number[] = [];
    try {
        for (const [background, span, adjacent] of [[.25, 2, false], [0, 9, false], [.25, 8, true], [.25, 1, false], [.25, 0, false]] as const) {
            const old = new Float32Array(n).fill(background), now = new Float32Array(n).fill(background);
            for (let y = 0; y < height; y++) {
                old.fill(.75, y * width + x, y * width + x + span);
                if (adjacent) now.fill(.75, y * width + x + 1, (y + 1) * width);
            }
            previous.write(old); depth.write(now);
            pass.dispatch({ current, history, output, depth, motion, jitter, depthHistory: {depth: previous, jitter} });
            samples.push((await output.readFloats("rgb")).pixels[3 * index]);
        }
        // Previous UV is 1.25 pixels right. Only positive previous jitter reaches the blocker.
        const old = new Float32Array(n).fill(.25);
        for (let y = 0; y < height; y++) old.fill(.75, y * width + x + 2, y * width + x + 4);
        previous.write(old); motion.clear([1.25 / width, 0, 0, 0]);
        for (const shift of [.375, -.375]) {
            pass.dispatch({ current, history, output, depth, motion, jitter, depthHistory: {depth: previous, jitter: [shift, 0]} });
            samples.push((await output.readFloats("rgb")).pixels[3 * index]);
        }
        console.log(JSON.stringify({ temporalReveal: samples }));
        for (const v of samples.slice(0, 3)) expect(v).toBeLessThan(.001);
        for (const v of samples.slice(3, 5)) expect(v).toBeCloseTo(.45, 3);
        expect(samples[5]).toBe(0);
        expect(samples[6]).toBeCloseTo(.41875, 3);
    } finally { previous.dispose(); set.dispose(); }
});

it("standalone stages > temporal motion > projection jitter straddles a stationary silhouette without exposing a new surface", async () => {
    const size = 16, n = size*size, set = targets(size,size);
    const {current,history,output,depth,motion,pass} = set;
    const previous = createTexture({width:size,height:size,format:"r32float",usage:TextureUsage.Sampled});
    history.clear([.5,.5,.5,1]);
    try {
        for (const vertical of [false,true]) for (const direction of [-1,1]) {
            const axis = (v: number) => vertical ? [0,v*direction] as const : [v*direction,0] as const;
            const color = new Uint16Array(n*4), old = new Float32Array(n), now = new Float32Array(n);
            const velocity = new Float32Array(n*2);
            for (let i=0; i<n; i++) {
                const offset = direction*((vertical ? Math.floor(i/size) : i%size)-8);
                old[i] = offset >= 0 ? .75 : .25;
                now[i] = offset > 0 ? .75 : .25;
                if (offset>0) {
                    color.fill(0x3c00,4*i,4*i+3);
                    velocity.set(axis(-1/size),2*i);
                }
            }
            current.write(color); depth.write(now); previous.write(old);
            const center = async () => (await output.readFloats("rgb")).pixels[3*(8*size+8)]!;
            // A jittered current-only reconstruction can include neighboring colors.
            const fresh = async (shift: number) => {
                pass.dispatch({current,depth,motion,output,jitter:axis(shift)});
                return center();
            };
            for (const speed of [0,1/16,1]) for (const shift of [.125,0,-.125]) {
                motion.write(velocity.map(v => v*speed));
                pass.dispatch({current,history,depth,motion,output,jitter:axis(shift),depthHistory:{depth:previous,jitter:axis(-shift)}});
                const value = await center();
                // Only positive phase can explain the change. A moving blocker
                // or an incompatible displacement requires fresh background.
                if (!speed && shift>0) expect(value).toBeGreaterThan(.4);
                else expect(value).toBe(speed === 1 ? 0 : await fresh(shift));
            }
            motion.write(new Float32Array(n*2));
            // Removing the entire blocker or revealing a previously hidden background
            // cannot be explained by a change of sampling position.
            for (const removed of [true,false]) {
                depth.write(removed ? new Float32Array(n).fill(.25) : now);
                previous.write(removed ? old : new Float32Array(n).fill(.75));
                pass.dispatch({current,history,depth,motion,output,jitter:axis(.125),depthHistory:{depth:previous,jitter:axis(-.125)}});
                expect(await center()).toBe(await fresh(.125));
            }
        }
    } finally { previous.dispose(); set.dispose(); }
});

it("standalone stages > temporal motion > moving translucent lines and HDR glints without layer velocity preserve energy", async () => {
    const width = 32, height = 32, n = width * height;
    const set = targets(width, height), { current, depth, motion } = set, view = new RenderSurface();
    const data = new Uint16Array(n * 4), metrics = [];
    try {
        for (const jitter of [[0, 0], "integrated"] as const) for (const amplitude of [-.125, -.25, 15]) {
            view.resetHistory();
            // Black at 12.5% or 25% opacity over white, or a 16x specular peak. Both slide over an unchanged guide.
            const glint = amplitude > 0;
            let trail = 0, energy = 0, peak = 0;
            for (let f = 0; f <= 16; f++) {
                const pos = 8 + Math.min(f, 16 - f), step = f > 8 ? -1 : 1;
                const at = (u: number) => glint ? width * u + 16 : width * 16 + u;
                data.fill(0x3c00);
                if (glint) data.fill(0x4c00, at(pos) * 4, at(pos) * 4 + 3);
                else for (let y = 0; y < height; y++) data.fill(amplitude === -.125 ? 0x3b00 : 0x3a00, (width * y + pos) * 4, (width * y + pos) * 4 + 3);
                current.write(data);
                const rgb = (await view.reproject({current, depth, motion, jitter}, width, height).readFloats("rgb")).pixels;
                if (!f) continue;
                const signal = (u: number) => (rgb[3 * at(u)] - 1) / amplitude;
                trail += Math.abs(signal(pos - step)); peak += signal(pos);
                for (let u = 0; u < width; u++) energy += signal(u);
            }
            metrics.push({ jitter, amplitude, trail: trail / 16, peak: peak / 16, energy: energy / 16 });
        }
        console.log(JSON.stringify({ temporalLayers: metrics }));
        for (const m of metrics) {
            expect(m.trail).toBeLessThan(.03);
            expect(m.peak).toBeGreaterThan(.97);
            expect(Math.abs(m.energy - 1)).toBeLessThan(.03);
        }
    } finally { view.dispose(); set.dispose(); }
});

it("standalone stages > temporal motion > renderer tracks a transparent one-pixel sheet over a stationary wall", async () => {
    const width = 64, height = 32, r = new Renderer({ width, height, present: false, upscaler: "taa" });
    const camera = new PerspectiveCamera(90, 2, .01, 100), scene = new Scene();
    const wall = new Mesh(new PlaneGeometry(160, 96), new MeshBasicMaterial({ color: new Color(1, 1, 1) }));
    const sheet = new Mesh(new PlaneGeometry(1, 25), new MeshBasicMaterial({ color: 0, transparent: true, opacity: .125 }));
    wall.position.z = -32; scene.add(wall, sheet);
    r.mode = "raster"; r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    try {
        for (const aa of [{ jitter: [0, 0] }, { coverage: SpatialResolve.rotated4(), temporalBlend: .1 }] as const) {
            r.antialiasing = aa; r.resetTemporal();
            let energy = 0, ghost = 0, peak = 0;
            for (let f = 0; f <= 16; f++) {
                const pos = 20 + f;
                sheet.position.set(pos + .5 - width / 2, 0, -16);
                r.render(scene, camera);
                expect(r.graphicsSnapshot()!.taaHistoryBound).toBe(f > 0);
                const rgb = (await r.sceneColor.readFloats("rgb")).pixels;
                if (!f) continue;
                const opacity = (x: number) => 1 - rgb[3 * (16 * width + x)];
                for (let x = 8; x < 56; x++) energy += opacity(x);
                ghost += Math.abs(opacity(pos - 1)); peak += opacity(pos);
            }
            console.log(JSON.stringify({ temporalSheet: "jitter" in aa ? "point" : "coverage", energy, ghost, peak }));
            expect(Math.abs(energy - 2)).toBeLessThan(.05);
            expect(ghost).toBeLessThan(.05);
            expect(peak).toBeGreaterThan(1.95);
        }
    } finally { r.dispose(); }
});

it("standalone stages > temporal motion > stationary HDR amplitude noise still accumulates on a continuous guide", async () => {
    const width = 16, height = 16, set = targets(width, height);
    const { current, history, output, depth, motion, pass } = set;
    const data = new Uint16Array(width * height * 4);
    try {
        for (const [texture, value] of [[current, 0x4c00], [history, 0x4b00]] as const) {
            for (let y = 0; y < height; y++) data.fill(value, 4 * (width * y + 8), 4 * (width * y + 9));
            texture.write(data);
        }
        for (const jitter of [[0, 0], "integrated"] as const) {
            pass.dispatch({ current, history, output, depth, motion, jitter, blend: .25 });
            const measured = (await output.readFloats("rgb")).pixels[3 * (8 * width + 8)];
            expect(measured).toBe(14.5); // .25 * 16 + .75 * 14, no lateral transfer
        }
    } finally { set.dispose(); }
});

it("standalone stages > temporal motion > jitter distinguishes stationary slats from an untracked moving layer", async () => {
    const width = 96, height = 16, set = targets(width, height), view = new RenderSurface();
    const { current, depth, motion } = set, data = new Uint16Array(width * height * 4);
    try {
        // A quiet static fence can hide a loss of energy on a moving one-pixel
        // layer. Check both contrast polarities and fractional velocities.
        for (const dark of [false, true]) for (const speed of [0, .65, 1, 1.43, 1.95]) {
            const moving = speed !== 0;
            view.resetHistory();
            const previous = new Float32Array(width);
            let variation = 0, energy = 0, measured = 0;
            for (let frame = 0; frame < 64; frame++) {
                const jitter = TemporalResolve.jitter(frame);
                const center = 48 + (frame % 24 - 12) * speed;
                for (let x = 0; x < width; x++) {
                    const dx = x - center - jitter[0];
                    const inside = Math.abs(moving ? dx : dx - 3.7 * Math.round(dx / 3.7)) < .5;
                    const value = dark ? (inside ? 0x3b00 : 0x3c00) : (inside ? 0x3c00 : 0x3400);
                    for (let y = 0; y < height; y++) {
                        const i = 4 * (y * width + x);
                        data.fill(value, i, i + 3); data[i + 3] = 0x3c00;
                    }
                }
                current.write(data);
                const rgb = (await view.reproject({ current, depth, motion, jitter }, width, height).readFloats("rgb")).pixels;
                if (frame < 32) continue;
                for (let x = 16; x < 80; x++) {
                    const c = rgb[3 * (8 * width + x)]!;
                    const signal = dark ? (1 - c) / .125 : (c - .25) / .75;
                    if (frame > 32) variation += Math.abs(signal - previous[x]!);
                    previous[x] = signal;
                    energy += signal;
                    if (Math.abs(x - center) <= 1) measured += signal;
                }
            }
            if (moving) {
                expect(measured / 32).toBeGreaterThan(.6);
                expect(energy / 32).toBeLessThan(1.25);
                expect(energy / 32).toBeGreaterThan(.8);
            } else {
                expect(variation / (31 * 64)).toBeLessThan(.035);
                expect(Math.abs(energy * 3.7 / (32 * 64) - 1)).toBeLessThan(.18);
            }
        }
    } finally { view.dispose(); set.dispose(); }
});

it("standalone stages > temporal motion > stable point inputs follow camera, material, illumination and independent layers", () => {
    const r = new Renderer({width:64,height:48,present:false,upscaler:"taa"});
    const scene = new Scene(), camera = new PerspectiveCamera(60,4/3,.01,100);
    const surface = new Mesh(new PlaneGeometry(2,2),new MeshBasicMaterial());
    const sun = new DirectionalLight(0xffffff,2);
    surface.position.z = -2;
    scene.add(surface,sun);
    r.autoExposure = r.gi.enabled = r.caustics.enabled = r.ao.enabled = false;
    const draw = () => { r.render(scene,camera); return r.graphicsSnapshot()!.taaStableInputs; };
    try {
        for (const mode of ["raster","hybrid"] as const) {
            r.mode = mode;
            r.antialiasing = "taa";
            r.resetTemporal();
            expect(draw()).toBe(false);
            expect(draw()).toBe(true);
            for (const edit of [() => { camera.position.x += .00001; }, () => { surface.position.y += .01; },
                () => { sun.intensity += .5; }, () => { surface.material.needsUpdate = true; },
                () => { camera.fov += .5; camera.updateProjectionMatrix(); }, () => r.resetTemporal()]) {
                edit();
                expect(draw()).toBe(false);
                expect(draw()).toBe(true);
            }
            surface.material.transparent = true; surface.material.needsUpdate = true;
            expect(draw()).toBe(false);
            expect(draw()).toBe(false);
            surface.material.transparent = false; surface.material.needsUpdate = true;
            expect(draw()).toBe(false);
            expect(draw()).toBe(true);
            r.antialiasing = "none";
            expect(draw()).toBe(false);
        }
    } finally { r.dispose(); }
});

it("standalone stages > temporal motion > fixed hybrid coverage accumulates only across identical inputs", async () => {
    const r = new Renderer({width:64,height:48,present:false,upscaler:"taa"});
    const scene = new Scene(), camera = new PerspectiveCamera(60,4/3,.01,100);
    const material = new MeshBasicMaterial(), surface = new Mesh(new PlaneGeometry(2,2),material);
    const sun = new DirectionalLight(0xffffff,2), shifts = SpatialResolve.rotated4();
    surface.position.z = -2;
    scene.add(surface,sun);
    r.mode = "hybrid";
    r.autoExposure = r.gi.enabled = r.caustics.enabled = r.ao.enabled = false;
    r.antialiasing = {coverage:shifts,temporalBlend:.1};
    const draw = () => { r.render(scene,camera); return r.graphicsSnapshot()!.taaStableInputs; };
    try {
        expect(draw()).toBe(false);
        expect(draw()).toBe(true);
        for (const edit of [() => { shifts.reverse(); }, () => { camera.position.x += .00001; },
            () => { surface.position.y += .01; }, () => { sun.intensity += .5; }, () => r.resetTemporal()]) {
            edit();
            expect(draw()).toBe(false);
            expect(draw()).toBe(true);
        }
        material.color.setRGB(0,1,0); material.needsUpdate = true;
        expect(draw()).toBe(false);
        const {pixels} = await r.sceneColor.readFloats("rgb"), k = (24*64+32)*3;
        expect(pixels[k]!).toBeLessThan(.001);
        expect(pixels[k+1]!).toBeGreaterThan(.99);
        expect(draw()).toBe(true);
        r.antialiasing = {coverage:shifts,temporalBlend:.1,perSample:[surface.material]};
        expect(draw()).toBe(false);
        expect(draw()).toBe(false);
        r.antialiasing = {coverage:shifts,temporalBlend:.1};
        expect(draw()).toBe(false);
        expect(draw()).toBe(true);
        const cloud = new LightCloud(1).set(0,0,0,-1,1,1,1);
        for (const change of [() => scene.add(cloud), () => cloud.set(0,0,1,-1,1,0,0).markDirty(),
            () => r.restir.candidates++, () => scene.remove(cloud)]) {
            change();
            expect(draw()).toBe(false);
            expect(draw()).toBe(true);
        }
        const moving = new LightCloud(1,{range:.25}).set(0,-5,0,-10,3,0,0);
        scene.add(moving);
        expect(draw()).toBe(false);
        moving.markDirty();
        expect(draw()).toBe(true);
        moving.set(0,5,0,-10,0,3,0).markDirty();
        expect(draw()).toBe(false);
        const tiles = r.graphicsSnapshot()!.taaStableTiles!;
        // Both light positions intersect the middle rows. The top remains unchanged.
        expect(tiles[0] & 255).toBe(255);
        expect((tiles[1] & 66)).toBe(0);
        camera.position.y += .1;
        moving.set(0,6,0,-10,0,3,0).markDirty();
        expect(draw()).toBe(false);
        expect(r.graphicsSnapshot()!.taaStableTiles).toBe(null);
        moving.set(0,7,0,-10,0,3,0).markDirty();
        r.restir.candidates++;
        expect(draw()).toBe(false);
        expect(r.graphicsSnapshot()!.taaStableTiles).toBe(null);
        surface.visible = false;
        expect(draw()).toBe(false);
        expect((await r.sceneColor.readFloats("rgb")).pixels[k+1]!).toBeLessThan(.001);
    } finally { r.dispose(); }
});

it("standalone stages > temporal motion > stationary subpixel stripes retain energy across missed jitter phases", async () => {
    const r = new Renderer({width:64,height:32,present:false,upscaler:"taa"});
    const scene = new Scene(), camera = new PerspectiveCamera(90,2,.01,100);
    const wall = new Mesh(new PlaneGeometry(120,60),new MeshBasicMaterial({color:0}));
    const edge = new Mesh(new PlaneGeometry(60,.6),new MeshBasicMaterial({color:0xffffff}));
    wall.position.z = -16.01;
    scene.add(wall,edge);
    r.mode = "raster";
    r.gi.enabled = r.ao.enabled = r.caustics.enabled = r.autoExposure = false;
    try {
        for (const h of [.15,.4,.7]) {
            edge.position.set(0,h,-16);
            r.resetTemporal();
            let energy = 0, variation = 0, previous = 0;
            for (let i=0; i<64; i++) {
                r.render(scene,camera);
                if (i<32) continue;
                const pixels = (await r.sceneColor.readFloats("rgb")).pixels;
                for (let y=10; y<20; y++) energy += pixels[(y*64+32)*3]!;
                const center = pixels[(15*64+32)*3]!;
                if (i>32) variation += Math.abs(center-previous);
                previous = center;
            }
            expect(Math.abs(energy/32-.6)).toBeLessThan(.1);
            expect(variation/31).toBeLessThan(.06);
            edge.visible = false;
            r.render(scene,camera);
            expect(r.graphicsSnapshot()!.taaStableInputs).toBe(false);
            const rgb = (await r.sceneColor.readFloats("rgb")).pixels;
            expect(rgb[(15*64+32)*3]!).toBeLessThan(.001);
            edge.visible = true;
        }
    } finally { r.dispose(); }
});

it("standalone stages > temporal motion > sampled image revisions and AO settings invalidate static input", async () => {
    const r = new Renderer({width:64,height:48,present:false,upscaler:"taa"});
    const scene = new Scene(), camera = new PerspectiveCamera(60,4/3,.01,100);
    const bytes = new Uint8Array([255,0,0,255]), map = new DataTexture(bytes,1,1);
    const surface = new Mesh(new PlaneGeometry(4,4),new MeshBasicMaterial({map}));
    surface.position.z = -2;
    scene.add(surface);
    r.mode = "raster"; r.antialiasing = "taa";
    r.autoExposure = false; r.ao.enabled = true;
    const draw = () => { r.render(scene,camera); return r.graphicsSnapshot()!.taaStableInputs; };
    try {
        draw(); expect(draw()).toBe(true);
        const i = (24*64+32)*3;
        expect((await r.sceneColor.readFloats("rgb")).pixels[i]!).toBeGreaterThan(.9);
        bytes.set([0,255,0,255]); map.needsUpdate = true;
        expect(draw()).toBe(false);
        const rgb = (await r.sceneColor.readFloats("rgb")).pixels;
        expect(rgb[i]!).toBeLessThan(.01);
        expect(rgb[i+1]!).toBeGreaterThan(.9);
        expect(draw()).toBe(true);
        r.ao.intensity = .25; expect(draw()).toBe(false);
        expect(draw()).toBe(true);
        r.ao.enabled = false; expect(draw()).toBe(false);
    } finally { r.dispose(); }
});

it("standalone stages > temporal motion > moving edges preserve fractional coverage over a newly revealed background", async () => {
    const r = new Renderer({width:96,height:64,present:false,upscaler:"off"});
    const scene = new Scene(), camera = new PerspectiveCamera(90,1.5,.01,100);
    r.mode = "raster"; r.antialiasing = "taa"; r.taaDepthRejection = true;
    r.gi.enabled = r.ao.enabled = r.caustics.enabled = r.autoExposure = false;
    const bg = new MeshBasicMaterial(), fg = new MeshBasicMaterial();
    const back = new Mesh(new PlaneGeometry(160,160),bg);
    const panel = new Mesh(new PlaneGeometry(6,6),fg);
    back.position.z = -32; panel.position.z = -16; scene.add(back,panel);
    try {
        for (const vertical of [false,true]) for (const invert of [false,true]) {
            const value = invert ? 1 : 0;
            fg.color.setRGB(value,value,value); fg.needsUpdate = true;
            bg.color.setRGB(1-value,1-value,1-value); bg.needsUpdate = true;
            // The 12-pixel panel has an analytic box-filtered coverage. Average four
            // starting phases so a lucky alignment cannot conceal an unstable silhouette.
            let error = 0, variation = 0, runs = 0;
            for (const phase of [.07,.31,.56,.82]) for (const speed of [.1875,-.75]) {
                r.resetTemporal();
                let err = 0, change = 0, samples = 0;
                const prior = new Float32Array(64);
                for (let frame=0; frame<32; frame++) {
                    const offset = phase+(frame-16)*speed;
                    panel.position.set(vertical ? 0 : offset/2,vertical ? -offset/2 : 0,-16);
                    r.render(scene,camera);
                    const rgb = (await r.sceneColor.readFloats("rgb")).pixels;
                    for (let j=0; j<64; j++) {
                        const distance = j+.5-32-offset;
                        const coverage = Math.min(1,Math.max(0,6.5-Math.abs(distance)));
                        const actual = rgb[3*(vertical ? j*96+48 : 32*96+j+16)]!;
                        const residual = actual-(invert ? coverage : 1-coverage);
                        if (frame>=4 && Math.abs(distance+Math.sign(speed)*6)<1.5) {
                            err+=Math.abs(residual); change+=Math.abs(residual-prior[j]!); samples++;
                        }
                        prior[j]=residual;
                    }
                }
                expect(samples).toBeGreaterThan(60);
                error += err/samples; variation += change/samples; runs++;
            }
            expect(error/runs).toBeLessThan(.164);
            expect(variation/runs).toBeLessThan(.158);
        }
    } finally { r.dispose(); }
});

it("standalone stages > temporal motion > reconstruct slanted depth silhouettes at native jitter phases", async () => {
    const size = 48, set = targets(size,size);
    const { current, history, output, depth, motion, pass } = set;
    const previous = createTexture({width:size,height:size,format:"r32float",usage:TextureUsage.Sampled});
    const color = new Uint16Array(size*size*4), z = new Float32Array(size*size);
    history.clear([.5,.5,.5,1]);
    try {
        // At a real corner the depth step ends. It must match ordinary reconstruction.
        for (let i=0;i<z.length;i++) {
            const hit = i%size>=24 && Math.floor(i/size)>=24;
            z[i]=hit ? .5 : .125;
            color.fill(hit ? 0x3c00 : 0,4*i,4*i+3);
        }
        current.write(color); depth.write(z); previous.write(z);
        for (const jitter of [[.375,.25],[-.375,-.25]] as const) {
            const args = {current,history,output,depth,motion,jitter,blend:.99999};
            pass.dispatch(args);
            const ordinary = (await output.readFloats("rgb")).pixels;
            pass.dispatch({...args,depthHistory:{depth:previous,jitter}});
            const guided = (await output.readFloats("rgb")).pixels;
            for (let i=0;i<z.length;i++) expect(guided[3*i]!).toBe(ordinary[3*i]!);
        }
        for (const slope of [0,.125,-.2,.35,-.5,.75,1]) for (const vertical of [false,true]) {
            let error=0, count=0, bias=0;
            for (let frame=0;frame<16;frame++) {
                const jitter = TemporalResolve.jitter(frame);
                const edge = (x:number,y:number) => (vertical ? y : x)-24.31-slope*((vertical ? x : y)-24);
                for (let i=0;i<z.length;i++) {
                    const hit = edge(i%size+.5-jitter[0],Math.floor(i/size)+.5-jitter[1])>0;
                    z[i] = hit ? .5 : .125;
                    color.fill(hit ? 0x3c00 : 0,4*i,4*i+3);
                }
                current.write(color); depth.write(z); previous.write(z);
                pass.dispatch({current,history,output,depth,motion,jitter,blend:.99999,depthHistory:{depth:previous,jitter}});
                const rgb = (await output.readFloats("rgb")).pixels;
                for (let y=8;y<40;y++) for (let x=8;x<40;x++) {
                    const d=edge(x+.5,y+.5);
                    if (Math.abs(d)>1.5) continue;
                    let expected=0;
                    for (let i=0;i<32;i++) expected+=Math.min(1,Math.max(0,.5+d+slope*((i+.5)/32-.5)))/32;
                    const delta=rgb[3*(y*size+x)]!-expected;
                    error+=Math.abs(delta); bias+=delta; count++;
                }
            }
            // The area integral of a binary half plane is independent of motion history.
            // Keep almost all current weight to isolate the native reconstruction.
            const shallow = Math.abs(slope)>0 && Math.abs(slope)<1;
            expect(error/count).toBeLessThan(shallow ? .06 : .12);
            expect(Math.abs(bias/count)).toBeLessThan(shallow ? .02 : .05);
        }
    } finally { previous.dispose(); set.dispose(); }
});
