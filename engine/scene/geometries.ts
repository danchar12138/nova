// Procedural geometries with the Three.js constructors and UV conventions. Units are meters; counter-clockwise front faces.
import { BufferAttribute, BufferGeometry } from "./geometry";

class Builder {
    positions: number[] = [];
    normals: number[] = [];
    uvs: number[] = [];
    private indices: number[] = [];
    private faces: number[] = [];
    face(...indices: number[]): void {
        this.indices.push(...indices);
        this.faces.push(indices.length/3);
    }
    cell(a: number, b: number, c: number, d: number, first = true, second = true): void {
        if (first && second) this.face(a,b,d,b,c,d);
        else if (first) this.face(a,b,d);
        else if (second) this.face(b,c,d);
    }
    private ids: number[] = [];
    // Share only the corners declared by the parameterization. Reuse exact coordinates
    // at periodic endpoints despite sin(2π) and retain separate UVs and hard normals.
    share(i: number, other: number, smooth = true): void {
        this.ids[i] = this.ids[other];
        for (let k = 0; k < 3; k++) {
            this.positions[3*i+k] = this.positions[3*other+k];
            if (smooth) this.normals[3*i+k] = this.normals[3*other+k];
        }
    }
    vertex(px: number, py: number, pz: number, nx: number, ny: number, nz: number, u: number, v: number): number {
        this.ids.push(this.ids.length);
        this.positions.push(px, py, pz);
        this.normals.push(nx, ny, nz);
        this.uvs.push(u, v);
        return this.positions.length / 3 - 1;
    }
    apply(g: BufferGeometry): void {
        g.setAttribute("position", new BufferAttribute(new Float32Array(this.positions), 3));
        g.setAttribute("normal", new BufferAttribute(new Float32Array(this.normals), 3));
        g.setAttribute("uv", new BufferAttribute(new Float32Array(this.uvs), 2));
        g.setAttribute("vertexId", new BufferAttribute(new Uint32Array(this.ids), 1));
        g.setIndex(this.indices);
        g.polygonTriangles = Uint32Array.from(this.faces);
        g.computeTangents();
    }
}

/** An axis-aligned box centered at the origin.
 * @effect 按长宽高生成六面的长方体。Create a rectangular solid with six faces.
 */
export class BoxGeometry extends BufferGeometry {
    constructor(public width = 1, public height = 1, public depth = 1, public widthSegments = 1, public heightSegments = 1, public depthSegments = 1) {
        super();
        this.type = "BoxGeometry";
        const b = new Builder();
        const lattice = new Map<string,number>(), steps = [widthSegments,heightSegments,depthSegments];
        const plane = (u: 0 | 1 | 2, v: 0 | 1 | 2, w: 0 | 1 | 2, udir: number, vdir: number, w_: number, h_: number, d_: number, gx: number, gy: number) => {
            const segW = w_ / gx, segH = h_ / gy, hw = w_ / 2, hh = h_ / 2, hd = d_ / 2;
            const start = b.positions.length / 3;
            for (let iy = 0; iy <= gy; iy++) {
                const y = iy * segH - hh;
                for (let ix = 0; ix <= gx; ix++) {
                    const x = ix * segW - hw;
                    const p = [0, 0, 0], n = [0, 0, 0];
                    p[u] = x * udir; p[v] = y * vdir; p[w] = hd; n[w] = d_ > 0 ? 1 : -1;
                    const id = b.vertex(p[0], p[1], p[2], n[0], n[1], n[2], ix / gx, 1 - iy / gy);
                    if (ix === 0 || ix === gx || iy === 0 || iy === gy) {
                        const cell = [0,0,0];
                        cell[u] = udir > 0 ? ix : gx-ix;
                        cell[v] = vdir > 0 ? iy : gy-iy;
                        cell[w] = d_ > 0 ? steps[w] : 0;
                        const key = cell.join(","), previous = lattice.get(key);
                        if (previous === undefined) lattice.set(key,id);
                        else b.share(id,previous,false);
                    }
                }
            }
            for (let iy = 0; iy < gy; iy++) {
                for (let ix = 0; ix < gx; ix++) {
                    const a = start + ix + (gx + 1) * iy, bb = start + ix + (gx + 1) * (iy + 1), c = start + ix + 1 + (gx + 1) * (iy + 1), d = start + ix + 1 + (gx + 1) * iy;
                    b.cell(a,bb,c,d);
                }
            }
        };
        plane(2, 1, 0, -1, -1, depth, height, width, depthSegments, heightSegments); // +X
        plane(2, 1, 0, 1, -1, depth, height, -width, depthSegments, heightSegments); // -X
        plane(0, 2, 1, 1, 1, width, depth, height, widthSegments, depthSegments); // +Y
        plane(0, 2, 1, 1, -1, width, depth, -height, widthSegments, depthSegments); // -Y
        plane(0, 1, 2, 1, -1, width, height, depth, widthSegments, heightSegments); // +Z
        plane(0, 1, 2, -1, -1, width, height, -depth, widthSegments, heightSegments); // -Z
        b.apply(this);
    }
}

/** An XY rectangle facing +Z, top edge V=1. For top-row-first images use `PlaneGeometry.image`.
 * @effect 按宽度和高度生成扁平长方形，用作平面网格。Create a flat rectangle with the specified width and height.
 */
export class PlaneGeometry extends BufferGeometry {
    /** A +Z-facing rectangle in metres with (0,0) at the top left as viewed from +Z.
     * Use with an unflipped TextureLoader image or top-row-first DataTexture. The back still reads mirrored.
     * @effect 将图片贴在矩形正面，左上角为原点，避免上下颠倒。Display an upright image on a rectangle using top-left texture coordinates.
     * @example const panel = new Mesh(PlaneGeometry.image(2, 1), new MeshBasicMaterial({ map }));
     */
    static image(width = 1, height = 1): PlaneGeometry {
        const plane = new PlaneGeometry(width, height);
        plane.setAttribute("uv", new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), 2));
        return plane.computeTangents();
    }
    constructor(public width = 1, public height = 1, public widthSegments = 1, public heightSegments = 1) {
        super();
        this.type = "PlaneGeometry";
        const b = new Builder();
        const gx = widthSegments, gy = heightSegments;
        for (let iy = 0; iy <= gy; iy++) {
            for (let ix = 0; ix <= gx; ix++) b.vertex((ix / gx - 0.5) * width, (0.5 - iy / gy) * height, 0, 0, 0, 1, ix / gx, 1 - iy / gy);
        }
        for (let iy = 0; iy < gy; iy++) {
            for (let ix = 0; ix < gx; ix++) {
                const a = ix + (gx + 1) * iy, bb = ix + (gx + 1) * (iy + 1), c = ix + 1 + (gx + 1) * (iy + 1), d = ix + 1 + (gx + 1) * iy;
                b.cell(a,bb,c,d);
            }
        }
        b.apply(this);
    }
}

/** A UV sphere (poles on the Y axis).
 * @effect 按半径与经纬分段生成球面。Build a sphere with adjustable latitude and longitude divisions.
 */
export class SphereGeometry extends BufferGeometry {
    constructor(public radius = 1, public widthSegments = 32, public heightSegments = 16, phiStart = 0, phiLength = Math.PI * 2, thetaStart = 0, thetaLength = Math.PI) {
        super();
        this.type = "SphereGeometry";
        const b = new Builder();
        const w = Math.max(3, Math.floor(widthSegments)), h = Math.max(2, Math.floor(heightSegments));
        const grid: number[][] = [];
        for (let iy = 0; iy <= h; iy++) {
            const row: number[] = [], v = iy / h;
            for (let ix = 0; ix <= w; ix++) {
                const u = ix / w;
                const x = -radius * Math.cos(phiStart + u * phiLength) * Math.sin(thetaStart + v * thetaLength);
                const y = radius * Math.cos(thetaStart + v * thetaLength);
                const z = radius * Math.sin(phiStart + u * phiLength) * Math.sin(thetaStart + v * thetaLength);
                const l = Math.hypot(x, y, z) || 1;
                row.push(b.vertex(x, y, z, x / l, y / l, z / l, u, 1 - v));
                if ((iy === 0 && thetaStart === 0) || (iy === h && thetaStart+thetaLength === Math.PI) ||
                    (ix === w && phiLength === 2*Math.PI)) b.share(row[ix],row[0]);
            }
            grid.push(row);
        }
        for (let iy = 0; iy < h; iy++) {
            for (let ix = 0; ix < w; ix++) {
                const a = grid[iy][ix + 1], bb = grid[iy][ix], c = grid[iy + 1][ix], d = grid[iy + 1][ix + 1];
                b.cell(a,bb,c,d, iy !== 0 || thetaStart > 0, iy !== h - 1 || thetaStart + thetaLength < Math.PI);
            }
        }
        b.apply(this);
    }
}

/** A cylinder along the Y axis (different top and bottom radii give a cone frustum).
 * @effect 两端半径不同会得到渐缩的圆柱。Unequal radii taper the cylinder along its axis.
 */
export class CylinderGeometry extends BufferGeometry {
    constructor(public radiusTop = 1, public radiusBottom = 1, public height = 1, public radialSegments = 32, public heightSegments = 1, public openEnded = false, thetaStart = 0, thetaLength = Math.PI * 2) {
        super();
        this.type = "CylinderGeometry";
        const b = new Builder();
        const slope = (radiusBottom - radiusTop) / height;
        const grid: number[][] = [];
        for (let iy = 0; iy <= heightSegments; iy++) {
            const v = iy / heightSegments, r = v * (radiusBottom - radiusTop) + radiusTop, row: number[] = [];
            for (let ix = 0; ix <= radialSegments; ix++) {
                const u = ix / radialSegments, theta = u * thetaLength + thetaStart, s = Math.sin(theta), c = Math.cos(theta);
                const nl = Math.hypot(s, slope, c);
                row.push(b.vertex(r * s, -v * height + height / 2, r * c, s / nl, slope / nl, c / nl, u, 1 - v));
                if (ix === radialSegments && thetaLength === 2*Math.PI) b.share(row[ix],row[0]);
                else if (r === 0) b.share(row[ix],row[0],false);
            }
            grid.push(row);
        }
        for (let ix = 0; ix < radialSegments; ix++) {
            for (let iy = 0; iy < heightSegments; iy++) {
                const a = grid[iy][ix], bb = grid[iy + 1][ix], c = grid[iy + 1][ix + 1], d = grid[iy][ix + 1];
                b.cell(a,bb,c,d, radiusTop > 0 || iy !== 0, radiusBottom > 0 || iy !== heightSegments - 1);
            }
        }
        if (!openEnded) {
            for (const top of [true, false]) {
                const radius = top ? radiusTop : radiusBottom;
                if (radius <= 0) continue;
                const sign = top ? 1 : -1, y = (sign * height) / 2;
                const center = b.vertex(0, y, 0, 0, sign, 0, 0.5, 0.5);
                const ring: number[] = [];
                for (let ix = 0; ix <= radialSegments; ix++) {
                    const theta = (ix / radialSegments) * thetaLength + thetaStart, s = Math.sin(theta), c = Math.cos(theta);
                    ring.push(b.vertex(radius * s, y, radius * c, 0, sign, 0, c * 0.5 + 0.5, s * 0.5 * sign + 0.5));
                    b.share(ring[ix],grid[top ? 0 : heightSegments][ix],false);
                }
                for (let ix = 0; ix < radialSegments; ix++) {
                    if (top) b.face(ring[ix], ring[ix + 1], center);
                    else b.face(ring[ix + 1], ring[ix], center);
                }
            }
        }
        b.apply(this);
    }
}

/** A cone along the Y axis (apex up). */
export class ConeGeometry extends CylinderGeometry {
    constructor(radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false) {
        super(0, radius, height, radialSegments, heightSegments, openEnded);
        this.type = "ConeGeometry";
    }
}

/** A torus in the XY plane. */
export class TorusGeometry extends BufferGeometry {
    constructor(public radius = 1, public tube = 0.4, public radialSegments = 12, public tubularSegments = 48, arc = Math.PI * 2) {
        super();
        this.type = "TorusGeometry";
        const b = new Builder();
        for (let j = 0; j <= radialSegments; j++) {
            for (let i = 0; i <= tubularSegments; i++) {
                const u = (i / tubularSegments) * arc, v = (j / radialSegments) * Math.PI * 2;
                const x = (radius + tube * Math.cos(v)) * Math.cos(u), y = (radius + tube * Math.cos(v)) * Math.sin(u), z = tube * Math.sin(v);
                const cx = radius * Math.cos(u), cy = radius * Math.sin(u);
                const nx = x - cx, ny = y - cy, nz = z, l = Math.hypot(nx, ny, nz) || 1;
                const id = b.vertex(x, y, z, nx / l, ny / l, nz / l, i / tubularSegments, j / radialSegments);
                if (j === radialSegments) b.share(id,i);
                else if (i === tubularSegments && arc === 2*Math.PI) b.share(id,id-i);
            }
        }
        for (let j = 1; j <= radialSegments; j++) {
            for (let i = 1; i <= tubularSegments; i++) {
                const a = (tubularSegments + 1) * j + i - 1, bb = (tubularSegments + 1) * (j - 1) + i - 1, c = (tubularSegments + 1) * (j - 1) + i, d = (tubularSegments + 1) * j + i;
                b.cell(a,bb,c,d);
            }
        }
        b.apply(this);
    }
}

/** A capsule along the Y axis: a cylinder of `length` with hemispherical caps of `radius`. */
export class CapsuleGeometry extends BufferGeometry {
    constructor(public radius = 1, public length = 1, public capSegments = 8, public radialSegments = 16) {
        super();
        this.type = "CapsuleGeometry";
        const b = new Builder();
        const rows = capSegments * 2 + 2;
        const total = length + Math.PI * radius;
        const grid: number[][] = [];
        for (let iy = 0; iy < rows; iy++) {
            const top = iy < rows / 2;
            const t = top ? (iy / (rows / 2 - 1)) * (Math.PI / 2) : Math.PI / 2 + ((iy - rows / 2) / (rows / 2 - 1)) * (Math.PI / 2);
            const y = top ? length / 2 + radius * Math.cos(t) : -length / 2 + radius * Math.cos(t);
            const ring = radius * Math.sin(t);
            const row: number[] = [];
            const arc = top ? radius * t : radius * Math.PI / 2 + length + radius * (t - Math.PI / 2);
            for (let ix = 0; ix <= radialSegments; ix++) {
                const phi = (ix / radialSegments) * Math.PI * 2, s = Math.sin(phi), c = Math.cos(phi);
                row.push(b.vertex(ring * s, y, ring * c, Math.sin(t) * s, Math.cos(t), Math.sin(t) * c, ix / radialSegments, 1 - arc / total));
                if (iy === 0 || iy === rows-1 || ix === radialSegments) b.share(row[ix],row[0]);
            }
            grid.push(row);
        }
        for (let iy = 0; iy < rows - 1; iy++) {
            for (let ix = 0; ix < radialSegments; ix++) {
                const a = grid[iy][ix], bb = grid[iy + 1][ix], c = grid[iy + 1][ix + 1], d = grid[iy][ix + 1];
                b.cell(a,bb,c,d, iy > 0, iy < rows - 2);
            }
        }
        b.apply(this);
    }
}

/** A flat disc in the XY plane facing +Z.
 * @effect 生成填满内部的圆盘，增加分段让轮廓更平滑。Create a filled disc with a polygonal outline.
 */
export class CircleGeometry extends BufferGeometry {
    constructor(public radius = 1, public segments = 32, thetaStart = 0, thetaLength = Math.PI * 2) {
        super();
        this.type = "CircleGeometry";
        const b = new Builder();
        b.vertex(0, 0, 0, 0, 0, 1, 0.5, 0.5);
        const n = Math.max(3, segments);
        for (let i = 0; i <= n; i++) {
            const a = thetaStart + (i / n) * thetaLength, x = radius * Math.cos(a), y = radius * Math.sin(a);
            b.vertex(x, y, 0, 0, 0, 1, (x / radius + 1) / 2, (y / radius + 1) / 2);
        }
        if (thetaLength === 2*Math.PI) b.share(n+1,1);
        for (let i = 1; i <= n; i++) b.face(i, i + 1, 0);
        b.apply(this);
    }
}

/** A flat ring (annulus) in the XY plane facing +Z.
 * @effect 从内半径到外半径生成中间留空的圆环。Form a flat ring with an open center.
 */
export class RingGeometry extends BufferGeometry {
    constructor(public innerRadius = 0.5, public outerRadius = 1, public thetaSegments = 32, public phiSegments = 1, thetaStart = 0, thetaLength = Math.PI * 2) {
        super();
        this.type = "RingGeometry";
        const b = new Builder();
        const step = (outerRadius - innerRadius) / phiSegments;
        for (let j = 0; j <= phiSegments; j++) {
            const r = innerRadius + j * step;
            for (let i = 0; i <= thetaSegments; i++) {
                const a = thetaStart + (i / thetaSegments) * thetaLength, x = r * Math.cos(a), y = r * Math.sin(a);
                const id = b.vertex(x, y, 0, 0, 0, 1, (x / outerRadius + 1) / 2, (y / outerRadius + 1) / 2);
                if (i === thetaSegments && thetaLength === 2*Math.PI) b.share(id,id-i);
            }
        }
        for (let j = 0; j < phiSegments; j++) {
            const base = j * (thetaSegments + 1);
            for (let i = 0; i < thetaSegments; i++) {
                const a = base + i, bb = a + thetaSegments + 1, c = bb + 1, d = a + 1;
                b.cell(a,bb,c,d);
            }
        }
        b.apply(this);
    }
}

/** A (p, q) torus knot: the tube follows a curve that winds `p` times around its axis and `q` times through the hole (Three.js constructor). */
export class TorusKnotGeometry extends BufferGeometry {
    constructor(public radius = 1, public tube = 0.4, public tubularSegments = 64, public radialSegments = 8, public p = 2, public q = 3) {
        super();
        this.type = "TorusKnotGeometry";
        const b = new Builder();
        const curve = (u: number, out: number[]): void => {
            const qu = (q / p) * u, cs = Math.cos(qu);
            out[0] = radius * (2 + cs) * 0.5 * Math.cos(u);
            out[1] = radius * (2 + cs) * 0.5 * Math.sin(u);
            out[2] = radius * Math.sin(qu) * 0.5;
        };
        const p1 = [0, 0, 0], p2 = [0, 0, 0];
        for (let i = 0; i <= tubularSegments; i++) {
            const u = (i / tubularSegments) * p * Math.PI * 2;
            curve(u, p1);
            curve(u + 0.01, p2);
            const t = [p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]];
            let n = [p2[0] + p1[0], p2[1] + p1[1], p2[2] + p1[2]];
            const cross = (a: number[], c: number[]): number[] => [a[1] * c[2] - a[2] * c[1], a[2] * c[0] - a[0] * c[2], a[0] * c[1] - a[1] * c[0]];
            const norm = (a: number[]): number[] => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
            let bi = cross(t, n);
            n = cross(bi, t);
            bi = norm(bi);
            n = norm(n);
            for (let j = 0; j <= radialSegments; j++) {
                const v = (j / radialSegments) * Math.PI * 2;
                const cx = -tube * Math.cos(v), cy = tube * Math.sin(v);
                const x = p1[0] + cx * n[0] + cy * bi[0], y = p1[1] + cx * n[1] + cy * bi[1], z = p1[2] + cx * n[2] + cy * bi[2];
                const nn = norm([x - p1[0], y - p1[1], z - p1[2]]);
                const id = b.vertex(x, y, z, nn[0], nn[1], nn[2], i / tubularSegments, j / radialSegments);
                if (i === tubularSegments && Number.isInteger(p) && Number.isInteger(q)) b.share(id,j);
                else if (j === radialSegments) b.share(id,id-j);
            }
        }
        for (let j = 1; j <= tubularSegments; j++) {
            for (let i = 1; i <= radialSegments; i++) {
                const a = (radialSegments + 1) * (j - 1) + (i - 1), bb = (radialSegments + 1) * j + (i - 1), c = (radialSegments + 1) * j + i, d = (radialSegments + 1) * (j - 1) + i;
                b.cell(a,bb,c,d);
            }
        }
        b.apply(this);
    }
}
