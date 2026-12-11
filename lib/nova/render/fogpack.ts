import type { FogVolume } from "./fog";

export const FOG_VOLUME_FLOATS = 20;

// Shared by the froxel grid and the offline integrator. Rows transform the world to the unit box/ellipsoid.
export function packFogVolume(v: FogVolume, s: Float32Array, o: number): void {
    const c = Math.cos(v.rotationY), sn = Math.sin(v.rotationY);
    const hx = Math.max(v.size[0] / 2, 1e-3), hy = Math.max(v.size[1] / 2, 1e-3), hz = Math.max(v.size[2] / 2, 1e-3);
    const [px, py, pz] = v.position;
    // local = R^T (p - center) / half extent, with R the rotation around +Y.
    s.set([c / hx, 0, -sn / hx, -(c * px - sn * pz) / hx], o);
    s.set([0, 1 / hy, 0, -py / hy], o + 4);
    s.set([sn / hz, 0, c / hz, -(sn * px + c * pz) / hz], o + 8);
    s.set([v.color[0], v.color[1], v.color[2], v.density], o + 12);
    s.set([v.shape === "ellipsoid" ? 1 : 0, Math.min(1, Math.max(0, v.edge)), 0, 0], o + 16);
}
