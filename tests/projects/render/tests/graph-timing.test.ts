import { RenderGraph, nativeService } from "nova";
import { expect, it } from "nova/test";

interface Description { timing_id: string; passes: Array<{ name: string; timing_key: string }> }

it("graph timing > separates duplicate display names and preserves stable pass identities", () => {
    const a = new RenderGraph().custom("same", () => {}).custom("same", () => {});
    const b = new RenderGraph().custom("same", () => {});
    const before = a.describe() as Description;
    const other = b.describe() as Description;
    expect(typeof before.timing_id).toBe("string");
    expect(before.timing_id === other.timing_id).toBe(false);
    expect(new Set([...before.passes, ...other.passes].map(p => p.timing_key)).size).toBe(3);
    expect(before.passes.map(p => p.name)).toEqual(["same", "same"]);
    a.custom("later", () => {});
    const after = a.describe() as Description;
    expect(after.passes[0]!.timing_key).toBe(before.passes[0]!.timing_key);
    expect(after.passes[1]!.timing_key).toBe(before.passes[1]!.timing_key);
});

it("graph timing > exposes process allocator through the public service", () => {
    const ids = Array.from({ length: 32 }, () => nativeService("gpu.timing.allocate", {}).id);
    expect(ids.every(id => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(32);
});
