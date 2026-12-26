import { NovaError } from "../errors";

/** @internal A publication is immutable so delayed views can keep the order they actually drew. */
export class InstanceOrder {
    readonly keys: Uint32Array;
    private readonly dense?: Uint32Array;
    private readonly sparse?: Map<number,number>;
    constructor(keys: ArrayLike<number>, capacity: number) {
        checkCount(keys.length, capacity);
        this.keys = new Uint32Array(keys.length);
        let max = 0;
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (!Number.isInteger(key) || key < 0 || key > 0xffffffff)
                throw new NovaError("NV-GEOMETRY-0001", `expected a uint32 instance key at slot ${i}, got ${key}`);
            this.keys[i] = key;
            max = Math.max(max,key);
        }
        // Compact IDs are common in particle pools. Never size a table by an arbitrary project key.
        if (max < 2*keys.length) this.dense = new Uint32Array(max+1);
        else this.sparse = new Map();
        for (let i = 0; i < this.keys.length; i++) {
            const key = this.keys[i], slot = this.lookup(key);
            if (slot >= 0) throw new NovaError("NV-GEOMETRY-0001", `duplicate instance key ${key} at slots ${slot} and ${i}`);
            if (this.dense) this.dense[key] = i+1;
            else this.sparse!.set(key,i);
        }
    }
    private lookup(key: number): number {
        return this.dense ? (this.dense[key] ?? 0)-1 : this.sparse!.get(key) ?? -1;
    }
    static at(order: InstanceOrder | undefined, count: number, index: number): number {
        if (!Number.isInteger(index) || index < 0 || index >= count)
            throw new NovaError("NV-GEOMETRY-0001", `instance slot ${index} outside active count ${count}`);
        return order?.keys[index] ?? index;
    }
    /** Look up the same identity in an earlier submission. Missing keys and mode changes reset history. */
    static previous(old: InstanceOrder | undefined, count: number, next: InstanceOrder | undefined, i: number): number {
        const slot = old === next ? i : old && next ? old.lookup(next.keys[i]) : -1;
        return slot < count ? slot : -1;
    }
}

/** @internal Reject invalid active ranges before publishing an order. */
export function checkCount(count: number, capacity: number): void {
    if (!Number.isSafeInteger(count) || count < 0 || count > capacity)
        throw new NovaError("NV-GEOMETRY-0001", `instance count ${count} exceeds range 0..${capacity}, publish matching keys and matrices`);
}
