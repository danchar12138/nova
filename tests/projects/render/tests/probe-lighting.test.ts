import { AmbientLight, BoxGeometry, DoubleSide, Mesh, MeshBasicMaterial, MeshPhysicalMaterial,
    OrthographicCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("ambient visibility > DDGI sky visibility fades once in raster and hybrid lighting", async () => {
    const width = 401, height = 51;
    const r = new Renderer({width, height, present:false, upscaler:"off"});
    const failures: string[] = [];
    try {
        r.antialiasing = "none";
        r.autoExposure = r.ao.enabled = r.caustics.enabled = r.ssr.enabled = false;
        r.rayTracedGi = r.rayTracedReflections = r.rayTracedShadows = false;
        r.gi.counts = [8, 12, 12];
        r.gi.cascades = 1;
        r.gi.spacing = 1;
        r.gi.hysteresis = 0;
        const camera = new OrthographicCamera(-4.01,4.01,.51,-.51,.01,100);
        camera.position.set(.01,0,2);
        const scene = new Scene();
        const room = new Mesh(new BoxGeometry(40,40,40), new MeshBasicMaterial({color:0, side:DoubleSide}));
        room.rayOnly = true;
        const metal = new Mesh(new PlaneGeometry(12,4), new MeshPhysicalMaterial({color:0xffffff, metalness:1, roughness:0}));
        scene.add(room, metal, new AmbientLight(0xffffff, Math.PI));
        // ddgi.ts base.x = -4, ddgidata.slang offset.x = .31. Last probe x = 3.31.
        // At .02 m/pixel, x = 3.31 - 2*C falls exactly on column 365 - 100*C.
        const coverage = [0,.25,.5,.75,1];
        for (const mode of ["raster","hybrid"] as const) {
            r.mode = mode;
            const sample = async (enabled:boolean) => {
                r.gi.enabled = enabled;
                r.resetTemporal();
                for (let i=0; i<4; i++) r.render(scene,camera);
                const rgb = await linearSceneRgb(r);
                return coverage.map(c => {
                    let sum = 0;
                    for(let y=20; y<=30; y++) sum += rgb[3*(y*width + 365 - 100*c)]!;
                    return sum / 11;
                });
            };
            const open = await sample(false), closed = await sample(true);
            const ratios = closed.map((v,i) => v/open[i]!);
            coverage.forEach((c,i) => {
                if (!(open[i]! > .01 && Math.abs(ratios[i]! - (1-c)) < .025))
                    failures.push(`${mode} C=${c} expected ${1-c} measured ${ratios[i]!.toFixed(4)}`);
            });
        }
        if (failures.length) throw new Error(failures.join(" | "));
    } finally { r.dispose(); }
});