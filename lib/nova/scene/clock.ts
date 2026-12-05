import { time } from "../clock";

/** Three.js `Clock` on nova's game clock (deterministic runs and `time.scale` apply). */
export class Clock {
    autoStart: boolean;
    startTime = 0;
    oldTime = 0;
    elapsedTime = 0;
    running = false;
    constructor(autoStart = true) { this.autoStart = autoStart; }
    start(): void { this.startTime = time.elapsed; this.oldTime = this.startTime; this.elapsedTime = 0; this.running = true; }
    stop(): void { this.getElapsedTime(); this.running = false; this.autoStart = false; }
    getElapsedTime(): number { this.getDelta(); return this.elapsedTime; }
    getDelta(): number {
        let diff = 0;
        if (this.autoStart && !this.running) { this.start(); return 0; }
        if (this.running) {
            const now = time.elapsed;
            diff = now - this.oldTime;
            this.oldTime = now;
            this.elapsedTime += diff;
        }
        return diff;
    }
}
