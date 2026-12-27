import { auditGeometry, BufferGeometry, extrude, lathe, loft, Mesh, MeshBasicMaterial, OrthographicCamera, Raycaster, Renderer, Scene, sweep, triangulate, tube, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

const concave = [[0,0],[3,0],[3,3],[2,3],[2,1],[1,1],[1,3],[0,3]] as const;
const square = [[-1,-1],[1,-1],[1,1],[-1,1]] as const;
const vertical = [[0,0,0],[0,0,2]] as const;

function read(g: BufferGeometry, channel: string, i: number): Vector3 {
    return new Vector3().fromArray(g.getAttribute(channel)!.array, i * 3);
}

// Exact coordinates join only the intended seam copies in these non-self-intersecting probes.
function closed(g: BufferGeometry): number {
    const report = auditGeometry(g);
    expect(report.layoutErrors.length).toBe(0);
    expect(JSON.stringify(report.issues)).toBe("{}");
    const ids = g.index!.array, edges = new Set<string>();
    const points = Array.from({length:g.vertexCount}, (_, i) => read(g, "position", i));
    const key = points.map(p => `${p.x},${p.y},${p.z}`);
    let volume = 0;
    for (let i = 0; i < ids.length; i += 3) {
        const a = points[ids[i]], b = points[ids[i+1]], c = points[ids[i+2]];
        volume += a.dot(b.clone().cross(c));
        for (let j = 0; j < 3; j++) edges.add(`${key[ids[i+j]]}:${key[ids[i+(j+1)%3]]}`);
    }
    expect(edges.size).toBe(ids.length);
    for (const edge of edges) expect(edges.has(edge.split(":").reverse().join(":"))).toBe(true);
    expect(volume > 0).toBe(true);
    return volume / 6;
}

function hit(g: BufferGeometry, x: number, y: number): number {
    return new Raycaster(new Vector3(x, y, 4)).intersectObject(new Mesh(g)).length;
}

describe("profile surfaces", () => {
    it("custom path > changing cross sections keep volume, seam normals and cap topology", () => {
        const g = sweep(square, [[0,0,0],[0,0,1],[0,0,2]], {section:(t,base) => base.map(([x,y]) => [x*(1+t),y])});
        expect(closed(g)).toBeCloseTo(12,5);
        expect(read(g,"normal",0).dot(read(g,"normal",4))).toBeCloseTo(1,5);
        expect(() => sweep(square,vertical,{section:() => [...square].reverse()})).toThrow("winding");
        expect(() => sweep(square,vertical,{section:() => square.slice(1)})).toThrow("corner count");
        expect(() => sweep(square,[[0,0,0],[0,0,5],[0,5,0]],{loop:true,section:(t,p) => p.map(([x,y])=>[x+t,y])})).toThrow("loop endpoints");
    });
    it("keeps the concave opening clear through either winding and tilted cap planes", () => {
        for (const shape of [concave, [...concave].reverse()]) {
            const rings = [0,2].map(z => shape.map(([x,y]) => [x,y,z] as const));
            const g = loft(rings, {caps:true});
            expect(closed(g)).toBeCloseTo(14, 5);
            expect(hit(g, 1.4, 2.5)).toBe(0);
            expect(hit(g, 0.4, 2.5) > 0).toBe(true);
            const tilted = rings.map(ring => ring.map(([x,y,z]) => [x + 3, (y-z)/Math.SQRT2, (y+z)/Math.SQRT2] as const));
            expect(closed(loft(tilted, {caps:true}))).toBeCloseTo(14, 4);
            expect(closed(sweep(shape, vertical))).toBeCloseTo(14, 5);
        }
    });

    it("renders the entire concave silhouette without filling the notch", async () => {
        const renderer = new Renderer({width:256, height:256, present:false, upscaler:"off"});
        try {
            const scene = new Scene(), camera = new OrthographicCamera(-2,2,2,-2,0.01,20);
            camera.position.set(1.5,1.5,6);
            const rings = [0,2].map(z => concave.map(([x,y]) => [x,y,z] as const));
            scene.add(new Mesh(loft(rings, {caps:true}), new MeshBasicMaterial({color:0xffffff})));
            renderer.render(scene, camera);
            const shot = await renderer.outputTexture.read(), pixels = new Uint8Array(shot.data);
            let mismatch = 0;
            for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
                const expected = x >= 32 && x < 224 && y >= 32 && y < 224 && (x < 96 || x >= 160 || y >= 160);
                if ((pixels[y * shot.rowPitch + 4*x] > 64) !== expected) mismatch++;
            }
            expect(mismatch).toBe(0);
        } finally { renderer.dispose(); }
    });

    it("preserves through holes, original indices and metric scale", () => {
        const outer = [[0,0],[0,5],[6,5],[6,0]] as const;
        const holes = [[[1,1],[2,1],[2,2],[1,2]], [[3,1],[3,3],[5,3],[5,1]]] as const;
        const g = extrude(outer, 2, {holes});
        expect(closed(g)).toBeCloseTo(50, 5);
        expect(hit(g, 1.5, 1.5)).toBe(0);
        expect(hit(g, 4, 2)).toBe(0);
        const ids = triangulate(outer, holes), p = [outer, ...holes].flat();
        let area = 0;
        for (let i = 0; i < ids.length; i += 3) {
            const [a,b,c] = ids.slice(i,i+3).map(j => p[j]);
            const twice = (b[0]-a[0])*(c[1]-a[1]) - (c[0]-a[0])*(b[1]-a[1]);
            expect(twice > 0).toBe(true);
            area += twice/2;
        }
        expect(area).toBe(25);
        for (const s of [1e-7, 1, 1e6]) {
            const tiny = square.map(([x,y]) => [x*s, y*s] as const);
            expect(triangulate(tiny).length).toBe(6);
            expect(closed(extrude(tiny, s)) / s**3).toBeCloseTo(4, 5);
        }
    });

    it("closes real zero-radius poles and separates requested hard corners", () => {
        const g = lathe([[0,0],[1,0],[1,2],[0,2]], 32, {sharp:[1,2]});
        expect(g.indexCount / 3).toBe(128);
        expect(closed(g)).toBeCloseTo(32*Math.sin(Math.PI/16), 5);
        expect(read(g, "normal", 0).dot(read(g, "normal", 1))).toBeCloseTo(0, 5);
        const partial = lathe([[0,0],[1,1]], 3, {phiLength:Math.PI});
        expect(partial.indexCount).toBe(9);
        expect(JSON.stringify(auditGeometry(partial).issues)).toBe("{}");
    });

    it("uses arc length for taper and twist and smooths across the UV seam", () => {
        const path = [[0,0,0],[0,0,1],[0,0,10]] as const;
        const g = tube(path, t => 1+t, 16);
        expect(closed(g)).toBeCloseTo(8*Math.sin(Math.PI/8)*10*7/3, 4);
        expect(read(g, "position", 17).x).toBeCloseTo(1.1, 5);
        expect(g.getAttribute("uv")!.getY(17)).toBeCloseTo(0.1, 5);
        for (const i of [0,17,34]) expect(read(g, "normal", i).distanceTo(read(g, "normal", i+16))).toBe(0);
        const turned = sweep(square, path, {twist:t => Math.PI*t/2, sharp:[0,1,2,3]});
        expect(read(turned, "position", 16).distanceTo(new Vector3(1,-1,10))).toBeCloseTo(0, 5);
        expect(read(turned, "normal", 0).distanceTo(read(turned, "normal", 7)) > 0.5).toBe(true);
    });

    it("closes a nonplanar loop with matching seam normals and periodic twist", () => {
        const path = Array.from({length:64}, (_, i) => {
            const t = Math.PI*i/32;
            return [4*Math.cos(t), 3*Math.sin(t), Math.cos(2*t)+0.4*Math.sin(3*t)] as const;
        });
        const g = sweep(square, path, {loop:true, scale:() => 0.1, twist:t => 2*Math.PI*t});
        closed(g);
        for (let i = 0; i < 5; i++) {
            for (const key of ["position", "normal"]) expect(read(g, key, i).distanceTo(read(g, key, i+320))).toBe(0);
            expect(g.getAttribute("uv")!.getY(i+320)).toBe(1);
        }
        expect(() => sweep(square, path, {loop:true, twist:t => t})).toThrow("loop endpoints");
    });

    it("preserves indices across the 16-bit boundary", () => {
        const path = Array.from({length:1024}, (_,i) => [Math.sin(i*0.015),0,i*0.1] as const);
        const g = tube(path, 1, 64), ids = g.index!.array;
        expect(ids instanceof Uint32Array).toBe(true);
        expect(g.indexCount).toBe(3 * (2 * 64 * 1023 + 2 * 62));
        expect(ids.some(i => i === g.vertexCount - 1)).toBe(true);
        expect(ids.every(i => i < g.vertexCount)).toBe(true);
    });

    it("rejects incomplete and unrepresentable surfaces", () => {
        expect(() => extrude([[0,0],[2,2],[0,2],[2,0]], 1)).toThrow("NV-GEOMETRY-0001");
        expect(() => extrude(square, 1, {holes:[square]})).toThrow("NV-GEOMETRY-0001");
        expect(() => loft([vertical, [[0,0,1]]], {closed:false})).toThrow("row 1");
        expect(() => loft([[[0,0,0],[1,0,0],[1,1,1],[0,1,0]],square.map(([x,y]) => [x,y,2])], {caps:true})).toThrow("non-planar");
        expect(() => tube([[0,0,0],[0,0,1],[0,0,0]], 1)).toThrow("reverses");
        expect(() => tube(vertical, 0)).toThrow("scale");
        expect(() => sweep(square, vertical, {axis:[0,0,1]})).toThrow("parallel");
        expect(() => tube([[1e9,0,0],[1e9,0,2]], 1)).toThrow("float32");
        const offset = 2**23;
        expect(() => extrude([[0,offset],[2,offset+1.1],[3,offset+1.6]], 1)).toThrow("orientation");
        expect(() => tube(vertical, 1, 2**32)).toThrow("capacity");
        expect(() => lathe([[0,0],[0,1]], 8)).toThrow("axis");
    });
});
