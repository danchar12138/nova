// The demo: the world, the cameras (free flight and the automatic tour), the keys, the HUD and the sound. `update(dt)` moves everything,
// `frame()` also renders. Tests drive `update` directly with a small renderer.
import { AudioSystem, PerspectiveCamera, Vector3, input, time, type Renderer, type WeatherName } from "nova";
import { Ambience } from "./ambience";
import { Hud } from "./hud";
import { DayClock, MODES, WEATHERS, WeatherCycle, formatClock, phaseName, type DemoMode } from "./state";
import { Tour } from "./tour";
import { World, type WorldOptions } from "./world";

export interface DemoOptions extends WorldOptions {
    /** Start with the automatic tour (default) or the free camera. */
    tour?: boolean;
    hud?: boolean;
    audio?: boolean;
}

const WEATHER_BLEND_SECONDS = 7;
const hypot2 = (a: number, b: number): number => Math.hypot(a, b);

export class Demo {
    readonly renderer: Renderer;
    readonly world: World;
    readonly camera: PerspectiveCamera;
    readonly clock: DayClock;
    readonly weatherCycle: WeatherCycle;
    readonly tour: Tour;
    readonly hud: Hud | null;
    readonly ambience: Ambience | null = null;
    /** Automatic tour (true) or free flight (false). */
    touring: boolean;
    /** Frames per second shown in the HUD (smoothed). */
    fps = 60;
    /** Number of mode changes asked for and the last error text (for tests and the HUD). */
    modeChanges = 0;
    lastModeError = "";

    private tourDistance = 0;
    private blend = 1;
    private blendFrom: { pos: [number, number, number]; target: [number, number, number] } | null = null;
    private yaw = 0;
    private pitch = -0.1;
    private readonly velocity: [number, number, number] = [0, 0, 0];
    private flySpeed = 45;
    private held = 0;
    private seaProbe = 0;
    private seaValue = 0;
    private seaTimer = 0;
    private hudTimer = 0;
    private elapsed = 0;
    private speed = 0;
    private lastPos: [number, number, number] = [0, 0, 0];

    constructor(renderer: Renderer, options: DemoOptions = {}) {
        this.renderer = renderer;
        this.world = new World(renderer, options);
        this.clock = new DayClock(options.hour ?? 7.2);
        this.weatherCycle = new WeatherCycle(options.weather ?? "partly");
        this.camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.5, 80000);
        this.tour = new Tour((x, z) => this.world.groundAt(x, z));
        this.touring = options.tour ?? true;
        const pose = this.tour.poseAt(0);
        this.camera.position.set(...pose.position);
        this.camera.lookAt(...pose.target);
        this.syncAnglesFromCamera(pose.position, pose.target);
        this.hud = options.hud === false ? null : new Hud(renderer);
        if (options.audio !== false) {
            try {
                this.ambience = new Ambience(new AudioSystem());
                this.world.onThunder = (delay) => this.ambience?.thunder(delay);
            } catch (error) {
                console.warn(`audio is not available: ${String(error)}`);
            }
        }
    }

    /** The render mode the renderer runs in, when it is one of the three of the demo. */
    get mode(): DemoMode {
        const m = this.renderer.mode;
        return m === "raster" || m === "pt" ? m : "hybrid";
    }

    get hours(): number { return this.clock.hours; }
    get weatherName(): WeatherName { return this.weatherCycle.name; }

    // ---- actions (the keys call these; so can tests) -------------------------------------------------------------------------------

    /** Keys 1, 2, 3. Switching is a property assignment; a GPU without ray tracing keeps the old mode and the HUD says so. */
    setMode(mode: DemoMode): boolean {
        this.modeChanges++;
        try {
            this.renderer.mode = mode;
        } catch (error) {
            this.lastModeError = String(error);
            this.hud?.notice(`${mode} 不可用`, 4);
            return false;
        }
        return this.renderer.mode === mode;
    }

    /** Keys Q and E: the previous or next weather; the blend takes a few seconds. */
    cycleWeather(direction: 1 | -1): WeatherName {
        const name = direction > 0 ? this.weatherCycle.next() : this.weatherCycle.previous();
        this.world.weather.transitionTo(name, WEATHER_BLEND_SECONDS);
        return name;
    }

    setWeather(name: WeatherName, seconds = WEATHER_BLEND_SECONDS): void {
        const i = WEATHERS.findIndex((w) => w.name === name);
        if (i < 0) return;
        this.weatherCycle.index = i;
        this.world.weather.transitionTo(name, seconds);
    }

    /** Puts the tour camera `distance` meters along the loop (also used to start at a chosen view). */
    placeOnTour(distance: number): void {
        this.tourDistance = ((distance % this.tour.length) + this.tour.length) % this.tour.length;
        this.blend = 1;
    }

    /** Key F. */
    toggleTour(): boolean {
        this.touring = !this.touring;
        if (this.touring) {
            // Join the loop at its nearest point and glide there.
            const p = this.camera.position;
            this.tourDistance = this.tour.nearest(p.x, p.z);
            const d = this.camera.getWorldDirection(new Vector3());
            this.blendFrom = { pos: [p.x, p.y, p.z], target: [p.x + d.x * 100, p.y + d.y * 100, p.z + d.z * 100] };
            this.blend = 0;
        } else {
            const p = this.camera.position;
            const d = this.camera.getWorldDirection(new Vector3());
            this.syncAnglesFromCamera([p.x, p.y, p.z], [p.x + d.x, p.y + d.y, p.z + d.z]);
            this.velocity[0] = this.velocity[1] = this.velocity[2] = 0;
        }
        return this.touring;
    }

    private syncAnglesFromCamera(pos: readonly number[], target: readonly number[]): void {
        const dx = target[0]! - pos[0]!, dy = target[1]! - pos[1]!, dz = target[2]! - pos[2]!;
        this.yaw = Math.atan2(dx, -dz);
        this.pitch = Math.atan2(dy, hypot2(dx, dz));
    }

    // ---- per frame ----------------------------------------------------------------------------------------------------------------

    private handleKeys(dt: number): void {
        for (const m of MODES) if (input.wasPressed(m.key)) this.setMode(m.mode);
        if (input.wasPressed("Q")) this.cycleWeather(-1);
        if (input.wasPressed("E")) this.cycleWeather(1);
        if (input.wasPressed("T")) this.clock.cycleSpeed();
        if (input.wasPressed("F")) this.toggleTour();
        if (input.wasPressed("H") && this.hud) this.hud.toggle();
        // [ and ]: a step on the press, then a steady run while the key stays down.
        const back = input.isDown("["), forward = input.isDown("]");
        if (input.wasPressed("[")) this.clock.nudge(-0.25);
        if (input.wasPressed("]")) this.clock.nudge(0.25);
        if (back || forward) {
            this.held += dt;
            if (this.held > 0.35) this.clock.nudge((forward ? 1 : -1) * 3 * dt);
        } else this.held = 0;
    }

    private moveFree(dt: number): void {
        const cam = this.camera;
        const turn = 1.5 * dt;
        if (input.isDown("Left")) this.yaw -= turn;
        if (input.isDown("Right")) this.yaw += turn;
        if (input.isDown("Up")) this.pitch += turn;
        if (input.isDown("Down")) this.pitch -= turn;
        if (input.isMouseDown(3) || input.isMouseDown(1)) {
            this.yaw += input.mouse.dx * 0.0022;
            this.pitch -= input.mouse.dy * 0.0022;
        }
        this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch));
        if (input.mouse.wheelY !== 0) this.flySpeed = Math.max(5, Math.min(600, this.flySpeed * Math.pow(1.15, input.mouse.wheelY)));
        const sprint = input.isDown("Left Shift") || input.isDown("Right Shift") ? 4 : 1;
        const fx = Math.sin(this.yaw), fz = -Math.cos(this.yaw);
        const rx = Math.cos(this.yaw), rz = Math.sin(this.yaw);
        let ax = 0, ay = 0, az = 0;
        if (input.isDown("W")) { ax += fx; az += fz; }
        if (input.isDown("S")) { ax -= fx; az -= fz; }
        if (input.isDown("D")) { ax += rx; az += rz; }
        if (input.isDown("A")) { ax -= rx; az -= rz; }
        if (input.isDown("Space")) ay += 1;
        if (input.isDown("C") || input.isDown("Left Ctrl")) ay -= 1;
        const l = Math.hypot(ax, ay, az) || 1;
        const k = 1 - Math.exp(-dt * 5);
        const want = [ax / l * this.flySpeed * sprint, ay / l * this.flySpeed * sprint, az / l * this.flySpeed * sprint];
        for (let i = 0; i < 3; i++) this.velocity[i] = this.velocity[i]! + (want[i]! - this.velocity[i]!) * k;
        const p = cam.position;
        p.set(p.x + this.velocity[0]! * dt, p.y + this.velocity[1]! * dt, p.z + this.velocity[2]! * dt);
        const half = this.world.terrain.height.size / 2 - 20;
        p.x = Math.max(-half, Math.min(half, p.x));
        p.z = Math.max(-half, Math.min(half, p.z));
        const cp = Math.cos(this.pitch);
        cam.lookAt(p.x + Math.sin(this.yaw) * cp, p.y + Math.sin(this.pitch), p.z - Math.cos(this.yaw) * cp);
    }

    private moveTour(dt: number): void {
        const boost = input.isDown("Left Shift") || input.isDown("Right Shift") ? 3 : 1;
        this.tourDistance = (this.tourDistance + this.tour.speed * boost * dt) % this.tour.length;
        const pose = this.tour.poseAt(this.tourDistance);
        let pos = pose.position, target = pose.target;
        if (this.blend < 1 && this.blendFrom) {
            this.blend = Math.min(1, this.blend + dt / 2.5);
            const s = this.blend * this.blend * (3 - 2 * this.blend);
            const f = this.blendFrom;
            pos = [f.pos[0] + (pos[0] - f.pos[0]) * s, f.pos[1] + (pos[1] - f.pos[1]) * s, f.pos[2] + (pos[2] - f.pos[2]) * s];
            target = [f.target[0] + (target[0] - f.target[0]) * s, f.target[1] + (target[1] - f.target[1]) * s, f.target[2] + (target[2] - f.target[2]) * s];
        }
        this.camera.position.set(pos[0], pos[1], pos[2]);
        this.camera.lookAt(target[0], target[1], target[2]);
    }

    /** Distance to the sea: 0 inland, 1 over water or at the beach (probes of the terrain height in rings around the camera). */
    private seaProximity(x: number, z: number): number {
        const t = this.world.terrain;
        if (t.heightAt(x, z) < 1) return 1;
        let best = 0;
        const rings: Array<[number, number]> = [[90, 1], [250, 0.7], [600, 0.4], [1200, 0.2]];
        for (const [r, w] of rings) {
            for (let i = 0; i < 12; i++) {
                const a = (i / 12) * Math.PI * 2 + this.seaProbe;
                if (t.heightAt(x + Math.cos(a) * r, z + Math.sin(a) * r) < 0.5) { best = Math.max(best, w); break; }
            }
        }
        return best;
    }

    /** Moves the whole demo by `dt` seconds. */
    update(dt: number): void {
        dt = Math.min(Math.max(dt, 0), 0.1);
        this.elapsed += dt;
        this.handleKeys(dt);
        this.clock.advance(dt);
        if (this.touring) this.moveTour(dt); else this.moveFree(dt);
        // Never into the ground (or the lake): 2 m above whatever is below.
        const p = this.camera.position;
        const min = this.world.groundAt(p.x, p.z) + 2;
        if (p.y < min) {
            p.y = min;
            if (!this.touring) this.velocity[1] = Math.max(0, this.velocity[1]!);
        }
        this.camera.updateMatrixWorld(true);
        this.world.update(dt, this.camera, this.clock.hours, this.elapsed);
        this.speed = Math.hypot(p.x - this.lastPos[0], p.y - this.lastPos[1], p.z - this.lastPos[2]) / Math.max(dt, 1e-4);
        this.lastPos = [p.x, p.y, p.z];

        if (dt > 0) this.fps += (1 / dt - this.fps) * Math.min(1, dt * 2);
        this.seaTimer -= dt;
        if (this.seaTimer <= 0) { this.seaTimer = 0.4; this.seaProbe += 0.37; this.seaValue = this.seaProximity(p.x, p.z); }
        const state = this.world.weather.state;
        this.ambience?.update(dt, { wind: state.wind, rain: state.rain, snow: state.snow, sea: this.seaValue, height: p.y - this.world.groundAt(p.x, p.z) });
        this.updateHud(dt);
    }

    private updateHud(dt: number): void {
        if (!this.hud) return;
        this.hudTimer -= dt;
        const state = this.world.weather.state;
        const elevation = this.world.atmosphere.sunElevation;
        const ground = this.world.groundAt(this.camera.position.x, this.camera.position.z);
        const text = this.hudTimer <= 0;
        if (text) this.hudTimer = 0.1;
        this.hud.update(dt, {
            mode: this.mode,
            clock: formatClock(this.clock.hours),
            phase: phaseName(elevation, this.clock.hours < 12),
            speed: this.clock.speedLabel,
            weather: this.weatherCycle.label + (this.world.weather.transitioning ? " …" : ""),
            wind: `风 ${state.wind.toFixed(0)} m/s`,
            camera: this.touring ? "自动导览" : "自由飞行",
            altitude: `高度 ${Math.round(this.camera.position.y - ground)} m  ${Math.round(this.speed)} m/s`,
            fps: this.fps,
            ms: 1000 / Math.max(this.fps, 1),
            hours: this.clock.hours,
        });
    }

    /** One frame of the demo: update with the frame time and render. */
    frame(): void {
        this.update(time.delta);
        this.renderer.render(this.world.scene, this.camera);
    }

    /** Plain numbers for ctl `eval`, replays and tests. */
    summary(): Record<string, unknown> {
        const s = this.world.weather.state;
        return {
            mode: this.renderer.mode, hours: +this.clock.hours.toFixed(3), speed: this.clock.speed, weather: this.weatherName, touring: this.touring,
            hud: this.hud?.shown ?? false, coverage: +s.coverage.toFixed(3), rain: +s.rain.toFixed(3), wetness: +this.renderer.surfaceWeather.wetness.toFixed(3),
            snow: +this.renderer.surfaceWeather.snow.toFixed(3), sunElevation: +this.world.atmosphere.sunElevation.toFixed(2),
            exposure: +this.renderer.toneMappingExposure.toFixed(3), x: Math.round(this.camera.position.x), y: Math.round(this.camera.position.y), z: Math.round(this.camera.position.z),
        };
    }

    dispose(): void {
        this.hud?.dispose();
        this.world.dispose();
    }
}
