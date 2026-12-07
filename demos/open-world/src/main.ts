// Open world demo (flagship A): a procedural 16 km^2 island with day and night, weather, water and vegetation, in raster, hybrid ray traced and path
// traced modes (keys 1 2 3). F toggles the free camera and the automatic tour; see README.md for all keys.
import { Renderer, onDispose, renderConfig, time } from "nova";
import { Demo } from "./demo";
import { WEATHERS } from "./state";
import type { WeatherName } from "nova";

const renderer = new Renderer();
const demo = new Demo(renderer);
(globalThis as any).renderer = renderer;
(globalThis as any).demo = demo;

// `view=cycle` (used when the package records its shaders): visits every weather, the night and the three render modes within a few hundred frames,
// so that every pipeline of the demo is built once.
// `view=golden` starts above the valley lake at 08:12 (the golden images use it).
if (renderConfig.view === "golden") {
    demo.clock.set(8.2);
    demo.placeOnTour(demo.tour.nearest(190, 900) - 330);
}
const cycle = renderConfig.view === "cycle";
const cycleModes = ["raster", "hybrid", "pt"] as const;

renderer.setAnimationLoop(() => {
    if (cycle) {
        const f = time.frame;
        if (f % 60 === 5) demo.setWeather(WEATHERS[Math.floor(f / 60) % WEATHERS.length]!.name as WeatherName, 1);
        if (f % 90 === 1) demo.setMode(cycleModes[Math.floor(f / 90) % 3]!);
        if (f === 300) demo.clock.set(23);
        if (f === 420) demo.clock.set(18.3);
    }
    demo.frame();
});
onDispose(() => demo.dispose());
