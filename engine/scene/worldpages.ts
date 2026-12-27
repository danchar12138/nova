import { BufferAttribute, BufferGeometry } from "./geometry";
import { Mesh, InstancedMesh } from "./mesh";
import type { Material } from "./material";
import { WorldPartition } from "./worldpartition";
import type { WorldCell, WorldPartitionOptions } from "./worldpartition";

/** A static batch in cell-local coordinates: contiguous column-major matrices (16 floats per instance). */
export interface WorldPageBatch { geometry: BufferGeometry; material: Material; matrices: Float32Array; }

/** Grid and data suppliers for `WorldPages`. Height samples use world metres; tile quads is the samples-per-edge minus one. */
export interface WorldPagesOptions extends Omit<WorldPartitionOptions, "load" | "unload"> {
    tileQuads?: number;
    heightAt(x: number, z: number): number;
    terrainMaterial: Material;
    batches?(cell: Pick<WorldCell, "x" | "z" | "centerX" | "centerZ">): Iterable<WorldPageBatch>;
}

/** A budgeted page cache of edge-matched terrain and contiguous static instance payloads.
 * @example
 * const world = new WorldPages({ cellSize: 128, loadRadius: 600, terrainMaterial: soil, heightAt: (x,z) => heights.sample(x,z) });
 * scene.add(world);
 * onFrame(() => world.updateAhead(camera.position, velocity, 0.2)); // seconds of lookahead
 */
export class WorldPages extends WorldPartition {
    constructor(options: WorldPagesOptions) {
        const n = options.tileQuads ?? 16, size = options.cellSize;
        if (!Number.isInteger(n) || n < 1 || n > 128 || !Number.isFinite(size) || size <= 0) throw new Error("invalid terrain page dimensions");
        const step = size / n;
        const indices: number[] = [];
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const a = j * (n + 1) + i, b = a + n + 1;
            indices.push(a, b, a + 1, a + 1, b, b + 1);
        }
        super({ ...options,
            *load(cell) {
                const count = (n + 1) ** 2;
                const pos = new Float32Array(3 * count), normal = new Float32Array(3 * count), uv = new Float32Array(2 * count);
                for (let j = 0; j <= n; j++) {
                    for (let i = 0; i <= n; i++) {
                        const k = j * (n + 1) + i, x = (cell.x * n + i) * step, z = (cell.z * n + j) * step;
                        const y = options.heightAt(x, z);
                        const dx = options.heightAt(x - step, z) - options.heightAt(x + step, z);
                        const dz = options.heightAt(x, z - step) - options.heightAt(x, z + step);
                        const l = Math.hypot(dx, 2 * step, dz);
                        if (!Number.isFinite(y) || !Number.isFinite(l)) throw new Error("terrain page supplied a non-finite height");
                        pos.set([i * step - size / 2, y, j * step - size / 2], k * 3);
                        normal.set([dx / l, 2 * step / l, dz / l], k * 3);
                        uv.set([x / size, z / size], k * 2);
                    }
                    if ((j & 3) === 3) yield;
                }
                cell.group.position.set(cell.centerX, 0, cell.centerZ);
                const props = [];
                for (const batch of options.batches?.(cell) ?? []) {
                    if (batch.matrices.length % 16 || !batch.matrices.every(Number.isFinite)) throw new Error("invalid world page instance payload");
                    if (!batch.matrices.length) continue;
                    const mesh = new InstancedMesh(batch.geometry, batch.material, batch.matrices.length / 16);
                    mesh.instanceMatrix.set(batch.matrices);
                    mesh.instanceMatrixNeedsUpdate = true;
                    mesh.castShadow = mesh.receiveShadow = true;
                    props.push(mesh);
                    yield;
                }
                const ground = new BufferGeometry().setAttribute("position", new BufferAttribute(pos, 3))
                    .setAttribute("normal", new BufferAttribute(normal, 3)).setAttribute("uv", new BufferAttribute(uv, 2)).setIndex(indices);
                const mesh = new Mesh(ground, options.terrainMaterial);
                mesh.castShadow = mesh.receiveShadow = true;
                cell.group.add(mesh, ...props);
            },
            unload(cell) { (cell.group.children[0] as Mesh).geometry.dispose(); },
        });
    }

    /** Keep the current view resident while prefetching along XZ velocity in m/s. Lookahead is capped at one third of loadRadius. */
    updateAhead(position: { x: number; z: number }, velocity: { x: number; z: number }, seconds: number, deltaSeconds?: number): void {
        if (![position.x, position.z, velocity.x, velocity.z, seconds].every(Number.isFinite) || seconds < 0) throw new Error("invalid streaming prediction");
        const speed = Math.hypot(velocity.x, velocity.z);
        const t = speed > 0 ? Math.min(seconds, this.options.loadRadius / (3 * speed)) : 0;
        this.update(position, deltaSeconds, t > 0 ? { x: position.x + velocity.x * t, z: position.z + velocity.z * t } : undefined);
    }
}
