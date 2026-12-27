import { NovaError } from "../errors";
import { nativeService, videoMemory } from "../gpu";

/** @internal Only explicit frame-time targets may request a change of resolution. */
export class DynamicResolution {
    private budgetMs = 0;
    get frameBudget(): number { return this.budgetMs; }
    set frameBudget(milliseconds: number) {
        if (!Number.isFinite(milliseconds) || milliseconds < 0) {
            throw new NovaError("NV-UPSCALE-0003", "frameBudget must be finite and non-negative (0 disables dynamic resolution)");
        }
        this.budgetMs = milliseconds;
        this.reset();
    }

    get minRenderScale(): number { return this.minScale; }
    set minRenderScale(value: number) {
        if (!Number.isFinite(value) || value < 0.25 || value > 1) {
            throw new NovaError("NV-UPSCALE-0003", "minRenderScale must be finite and in 0.25..1");
        }
        this.minScale = value;
    }

    private minScale = 0.5;
    private dynEma = 0;
    private dynSkip = 0;
    private dynLastFrame = 0;

    request(frameIndex: number, scale: number): number | undefined {
        if (this.budgetMs <= 0 || (frameIndex & 1) !== 0) return;
        const timing = nativeService("gpu.timing", {});
        const frame = timing.frame as number, ms = timing.gpuMs as number;
        if (!Number.isFinite(ms) || ms <= 0 || !Number.isFinite(frame) || frame <= this.dynLastFrame) return;
        this.dynLastFrame = frame;
        if (this.dynSkip > 0) { this.dynSkip--; return; }   // frames rendered at the old size are still draining
        this.dynEma = this.dynEma === 0 ? ms : this.dynEma * 0.6 + ms * 0.4;
        const target = this.budgetMs * 0.975;
        const error = this.dynEma / target - 1;
        if (Math.abs(error) < 0.03) return;
        // Pixel cost grows with the square of the scale; the gain below 1 keeps the loop stable when part of the frame does not depend on resolution.
        const desired = scale * Math.pow(target / this.dynEma, 0.4);
        let steps = Math.round(Math.min(1, Math.max(this.minScale, desired)) * 64);
        const current = Math.round(scale * 64);
        if (steps === current) steps += error > 0 ? -1 : 1;
        const next = Math.min(1, Math.max(this.minScale, steps / 64));
        if (Math.abs(next - scale) < 1e-6) return;
        return next;
    }

    reset(): void {
        this.dynEma = 0;
        this.dynSkip = 2;
    }
}

/** @internal Only a fresh device reading updates the virtual geometry budget. */
export class VideoMemoryMonitor {
    private vramBudgetMb = 0;
    private vramChecked = -1;
    readonly videoMemory = { usageMB: 0, budgetMB: 0, degraded: false };

    get vramBudget(): number { return this.vramBudgetMb; }
    set vramBudget(megabytes: number) {
        if (!Number.isFinite(megabytes) || megabytes < 0)
            throw new NovaError("NV-RENDER-0001", "vramBudget expects a non-negative finite number of MB, 0 for automatic");
        if (this.vramBudgetMb === megabytes) return;
        this.vramBudgetMb = megabytes;
        this.vramChecked = -1;
    }

    sample(frame: number): number | undefined {
        if (this.vramChecked >= 0 && frame - this.vramChecked < 16) return;
        let info;
        try { info = videoMemory(); } catch { return; }
        if (!Number.isFinite(info.usageMB) || info.usageMB < 0 ||
            (!this.vramBudgetMb && (!Number.isFinite(info.budgetMB) || info.budgetMB < 0))) return;
        this.vramChecked = frame;
        const budget = this.vramBudgetMb > 0 ? this.vramBudgetMb : info.budgetMB * 0.8;
        const vm = this.videoMemory;
        vm.usageMB = info.usageMB;
        vm.budgetMB = budget;
        const exceeded = budget > 0 && vm.usageMB > budget;
        if (exceeded && !vm.degraded) console.warn(`NV-RENDER-0005: video memory budget exceeded (${vm.usageMB.toFixed(0)} MB used, ${budget.toFixed(0)} MB budget); quality settings unchanged`);
        vm.degraded = exceeded;
        return budget;
    }

    snapshot(frame: number) {
        return this.vramChecked < 0 ? null : Object.freeze({ ...this.videoMemory, ageFrames: frame - this.vramChecked });
    }
}
