// The heads-up display: render mode, time of day, weather, frame rate, camera and the key list. An RML document drawn into the renderer's UI
// layer (`renderer.ui`), so the upscaler and frame generation keep the text sharp. H hides it.
import { UI, type UIDocument, type Renderer } from "nova";
import { MODES, type DemoMode } from "./state";

const RML = `<rml>
<head>
<style>
body { font-family: "Segoe UI"; font-size: 15dp; color: #eef3f8; }
#panel { position: absolute; left: 24dp; top: 22dp; width: 330dp; padding: 14dp 16dp 12dp 16dp; background-color: #0b141ccc; border-radius: 8dp; }
#title { font-size: 21dp; font-weight: bold; color: #ffffff; letter-spacing: 1dp; }
#subtitle { font-size: 12dp; color: #8fb4c9; margin-bottom: 8dp; }
.row { margin-top: 5dp; height: 20dp; }
.k { display: inline-block; width: 72dp; color: #8fa6b6; }
.v { display: inline-block; color: #ffffff; font-weight: bold; }
.dim { margin-left: 10dp; color: #a9bccb; font-weight: normal; }
#modes { margin-top: 9dp; height: 28dp; }
.chip { display: inline-block; width: 96dp; height: 24dp; margin-right: 6dp; padding-top: 3dp; text-align: center; font-size: 13dp; color: #9fb2c0; background-color: #22323ecc; border-radius: 5dp; }
.chip.on { color: #06121a; background-color: #6fd6ff; font-weight: bold; }
#daybar { position: relative; margin-top: 10dp; height: 8dp; background-color: #22323e; border-radius: 4dp; }
#daymark { position: absolute; top: -3dp; width: 6dp; height: 14dp; background-color: #ffd36b; border-radius: 3dp; }
#daylabels { margin-top: 4dp; font-size: 11dp; color: #6f8798; height: 14dp; }
#daylabels span { display: inline-block; width: 25%; }
#help { position: absolute; left: 24dp; bottom: 20dp; padding: 9dp 14dp; background-color: #0b141caa; border-radius: 6dp; font-size: 13dp; color: #b9c9d5; }
#help b { color: #ffffff; }
#flash { position: absolute; right: 24dp; top: 22dp; padding: 8dp 14dp; background-color: #0b141ccc; border-radius: 6dp; font-size: 14dp; color: #ffe08a; }
</style>
</head>
<body>
<div id="panel">
  <div id="title">OPEN WORLD</div>
  <div id="subtitle">程序化开放世界 · 16 km² 岛屿 · 全部由代码生成</div>
  <div id="modes"><span class="chip" id="m-raster">1 光栅</span><span class="chip" id="m-hybrid">2 混合光追</span><span class="chip" id="m-pt">3 路径追踪</span></div>
  <div class="row"><span class="k">时间</span><span class="v" id="clock">07:12</span> <span class="dim" id="phase">日出</span> <span class="dim" id="speed"></span></div>
  <div class="row"><span class="k">天气</span><span class="v" id="weather">多云</span> <span class="dim" id="wind"></span></div>
  <div class="row"><span class="k">相机</span><span class="v" id="camera">自动导览</span> <span class="dim" id="alt"></span></div>
  <div class="row"><span class="k">性能</span><span class="v" id="fps">60 fps</span> <span class="dim" id="ms"></span></div>
  <div id="daybar"><div id="daymark"></div></div>
  <div id="daylabels"><span>0</span><span>6</span><span>12</span><span>18 时</span></div>
</div>
<div id="flash"></div>
<div id="help"><b>WASD</b> 移动 · <b>右键拖动/方向键</b> 视角 · <b>Shift</b> 加速 · <b>Space/C</b> 升降 · <b>F</b> 导览/自由 · <b>1 2 3</b> 渲染模式 · <b>Q E</b> 天气 · <b>T</b> 时间速度 · <b>[ ]</b> 调时刻 · <b>H</b> 隐藏</div>
</body>
</rml>`;

/** The values the HUD shows. */
export interface HudValues {
    mode: DemoMode;
    clock: string;
    phase: string;
    speed: string;
    weather: string;
    wind: string;
    camera: string;
    altitude: string;
    fps: number;
    ms: number;
    /** Time of the day, 0..24. */
    hours: number;
}

export class Hud {
    readonly ui: UI;
    private readonly doc: UIDocument;
    private visible = true;
    private cache = new Map<string, string>();
    private lastMode: DemoMode | null = null;
    private noticeLeft = 0;

    constructor(private readonly renderer: Renderer, scale = renderer.height / 720) {
        this.ui = new UI(renderer, { scale, forwardInput: false });
        this.ui.loadDefaultFonts();
        this.doc = this.ui.load(RML);
        this.doc.element("flash").style("display", "none");
    }

    get shown(): boolean { return this.visible; }

    toggle(): boolean {
        this.visible = !this.visible;
        if (!this.visible) this.renderer.ui = null;
        return this.visible;
    }

    /** A short message in the top right corner (for example "RT 不可用"). */
    notice(text: string, seconds = 3): void {
        this.set("flash", text);
        this.doc.element("flash").style("display", "block");
        this.noticeLeft = seconds;
    }

    private set(id: string, text: string): void {
        if (this.cache.get(id) === text) return;
        this.cache.set(id, text);
        this.doc.element(id).text = text;
    }

    update(dt: number, v: HudValues): void {
        if (!this.visible) return;
        if (this.noticeLeft > 0) {
            this.noticeLeft -= dt;
            if (this.noticeLeft <= 0) this.doc.element("flash").style("display", "none");
        }
        if (v.mode !== this.lastMode) {
            for (const m of MODES) this.doc.element(`m-${m.mode}`).class("on", m.mode === v.mode);
            this.lastMode = v.mode;
        }
        this.set("clock", v.clock);
        this.set("phase", v.phase);
        this.set("speed", v.speed);
        this.set("weather", v.weather);
        this.set("wind", v.wind);
        this.set("camera", v.camera);
        this.set("alt", v.altitude);
        this.set("fps", `${Math.round(v.fps)} fps`);
        this.set("ms", `${v.ms.toFixed(1)} ms`);
        const left = `${(v.hours / 24) * 100 - 0.9}%`;
        if (this.cache.get("mark") !== left) { this.cache.set("mark", left); this.doc.element("daymark").style("left", left); }
        this.ui.frame(dt);
    }

    dispose(): void {
        this.renderer.ui = null;
        this.ui.dispose();
    }
}
