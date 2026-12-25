import type { BufferGeometry } from "./geometry";
import { NovaError } from "../errors";

type Skin = NonNullable<BufferGeometry["bakedSkin"]>;

/** @internal Sparse joint field. Slot order is local to a vertex, only palette IDs are shared. */
export class JointWeights extends Map<number,number> {
    add(skin: Skin, vertex: number, factor = 1): this {
        if (!Number.isInteger(vertex) || vertex < 0 || vertex >= skin.offsets.length-1)
            throw new NovaError("NV-GEOMETRY-0001", `invalid skin vertex ${vertex}`);
        if (factor) for (let k = skin.offsets[vertex]; k < skin.offsets[vertex+1]; k++) {
            const joint = skin.joints[k], w = skin.weights[k];
            if (w) this.set(joint,(this.get(joint) ?? 0) + factor*w);
        }
        return this;
    }
    mix(other: JointWeights, factor: number): this {
        if (factor) for (const [joint,w] of other) this.set(joint,(this.get(joint) ?? 0) + factor*w);
        return this;
    }
    // Shared topology must move together. Allow for float32 interpolation and accumulation order.
    agrees(other: JointWeights): boolean {
        for (const [j,w] of this) {
            const v = other.get(j) ?? 0;
            if (Math.abs(w-v) > Math.max(1e-14,1e-6*Math.max(w,v))) return false;
        }
        for (const [j,w] of other) if (!this.has(j) && w > 1e-14) return false;
        return true;
    }
}

/** @internal Append variable-length vertex ranges, then validate and pack once into the GPU layout. */
export class SkinBuilder {
    private offsets = [0];
    private joints: number[] = [];
    private weights: number[] = [];
    copy(skin: Skin, i: number): void {
        for (let k = skin.offsets[i]; k < skin.offsets[i+1]; k++) {
            this.joints.push(skin.joints[k]); this.weights.push(skin.weights[k]);
        }
        this.offsets.push(this.joints.length);
    }
    append(row: JointWeights): void {
        for (const [joint,w] of row) {
            this.joints.push(joint); this.weights.push(w);
        }
        this.offsets.push(this.joints.length);
    }
    bind(g: BufferGeometry): void { g.setSkin(this.offsets,this.joints,this.weights); }
}
