import { BufferAttribute, BufferGeometry, Color, DoubleSide, FogVolume, LeafMaterial, Mesh, MeshPhysicalMaterial, PerspectiveCamera, Renderer, Scene, Texture, fs } from "nova";

type Kind = "diffuse" | "leaf" | "water";
type Shape = { id: string; kind: Kind; color: number[]; positions: number[]; normals: number[]; indices: number[] };
const sky = [0.65, 0.78, 0.92] as const;
const views = {
    hero: { eye: [1.5, 1.0, 1.9], target: [0, 0.18, -0.3], fov: 43 },
    shore: { eye: [0.75, 0.5, 0.9], target: [0.12, 0.08, -0.25], fov: 48 },
    underleaf: { eye: [-0.55, 0.14, 0.8], target: [-0.2, 0.27, -0.3], fov: 45 },
};

function height(x: number, z: number): number {
    const r = ((x - 0.3) / 0.5) ** 2 + ((z + 0.3) / 0.36) ** 2;
    return 0.035 + 0.02 * Math.sin(x * 5.1) * Math.cos(z * 4.3) - 0.19 * Math.exp(-r * r * 0.8);
}

/** A metre-scale, deterministic transport rig. Geometry and optical inputs are exported using public file APIs. */
export function makeRig(size?: number) {
    const renderer = new Renderer(size ? { width: size, height: size, present: false } : {});
    renderer.mode = "reference";
    renderer.caustics.enabled = false;
    renderer.surfaceDetail = false;
    renderer.reference.maxRadiance = 0;
    renderer.reference.maxBounces = 8;
    const scene = new Scene();
    scene.background = new Color(...sky);
    const environment = new Texture(new Float32Array([...sky, 1, ...sky, 1, ...sky, 1, ...sky, 1]), 2, 2, "rgba32f");
    environment.mapping = "equirectangular";
    environment.generateMipmaps = false;
    scene.environment = environment;
    scene.environmentIntensity = 1;
    const shapes: Shape[] = [];
    const leaves = new LeafMaterial({ color: new Color(0.12, 0.32, 0.16), diffuseTransmittance: new Color(0.03, 0.24, 0.10) });
    let water!: Mesh;
    const add = (id: string, kind: Kind, positions: number[], indices: number[], color: number[]) => {
        const geometry = new BufferGeometry();
        geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
        geometry.setIndex(indices);
        geometry.computeVertexNormals();
        const material = kind === "leaf" ? leaves : kind === "water" ? new MeshPhysicalMaterial({ color: 0xffffff,
            side: DoubleSide, roughness: 0, transmission: 1, ior: 1.333,
            attenuationColor: new Color(0.25, 0.65, 0.80), attenuationDistance: 1 }) : new MeshPhysicalMaterial({
            color: new Color(color[0]!, color[1]!, color[2]!), roughness: 1, specularIntensity: 0 });
        const mesh = new Mesh(geometry, material);
        mesh.castShadow = mesh.receiveShadow = true;
        scene.add(mesh);
        shapes.push({ id, kind, color, positions: Array.from(geometry.attributes.position!.array), normals: Array.from(geometry.attributes.normal!.array), indices: Array.from(geometry.index!.array) });
        return mesh;
    };
    {
        const positions: number[] = [], indices: number[] = [], n = 32;
        for (let z = 0; z <= n; z++) for (let x = 0; x <= n; x++) {
            const px = -1.6 + 3.2 * x / n, pz = -1.6 + 3.2 * z / n;
            positions.push(px, height(px, pz), pz);
        }
        for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
            const a = z * (n + 1) + x, b = a + 1, c = a + n + 1, d = c + 1;
            indices.push(a, c, b, b, c, d);
        }
        add("terrain", "diffuse", positions, indices, [0.18, 0.12, 0.07]);
    }
    {
        const positions: number[] = [], indices: number[] = [], nx = 24, nz = 16;
        const top = (x: number, z: number) => 0.024 + 0.005 * Math.sin(x * 14 + z * 7) * Math.cos(z * 11);
        const point = (x: number, z: number, upper: boolean) => [0.3 + x, upper ? top(x, z) : -0.15, -0.3 + z];
        for (const upper of [true, false]) for (let z = 0; z <= nz; z++) for (let x = 0; x <= nx; x++) positions.push(...point(-0.4 + 0.8 * x / nx, -0.28 + 0.56 * z / nz, upper));
        const layer = (nx + 1) * (nz + 1);
        for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) {
            const a = z * (nx + 1) + x, b = a + 1, c = a + nx + 1, d = c + 1;
            indices.push(a, c, b, b, c, d, a + layer, b + layer, c + layer, b + layer, d + layer, c + layer);
        }
        const side = (ax: number, az: number, bx: number, bz: number) => {
            const a = positions.length / 3;
            positions.push(...point(ax, az, true), ...point(bx, bz, true), ...point(ax, az, false), ...point(bx, bz, false));
            indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
        };
        for (let x = 0; x < nx; x++) {
            const a = -0.4 + 0.8 * x / nx, b = -0.4 + 0.8 * (x + 1) / nx;
            side(a, -0.28, b, -0.28); side(b, 0.28, a, 0.28);
        }
        for (let z = 0; z < nz; z++) {
            const a = -0.28 + 0.56 * z / nz, b = -0.28 + 0.56 * (z + 1) / nz;
            side(-0.4, b, -0.4, a); side(0.4, a, 0.4, b);
        }
        water = add("water", "water", positions, indices, [1, 1, 1]);
    }
    const plants = [[-0.35, -0.05, 0.46], [-0.65, -0.75, 0.56], [0.78, -0.75, 0.52], [0.55, 0.34, 0.38]];
    for (let p = 0; p < plants.length; p++) {
        const [x, z, h] = plants[p]! as [number, number, number];
        const base = height(x, z);
        const stemP: number[] = [], stemI: number[] = [];
        for (let j = 0; j < 2; j++) for (let i = 0; i < 8; i++) {
            const a = i * Math.PI / 4;
            stemP.push(x + 0.004 * Math.cos(a), base + j * h, z + 0.004 * Math.sin(a));
        }
        for (let i = 0; i < 8; i++) { const n = (i + 1) % 8; stemI.push(i, i + 8, n, n, i + 8, n + 8); }
        add(`stem-${p}`, "diffuse", stemP, stemI, [0.12, 0.17, 0.035]);
        for (let j = 0; j < 8; j++) {
            const angle = j * 2.4 + p * 1.7, cs = Math.cos(angle), sn = Math.sin(angle);
            const length = 0.16 + 0.035 * Math.sin(j * 1.3 + p), width = 0.055 + 0.012 * Math.cos(j);
            const positions: number[] = [], indices: number[] = [], nu = 10, nv = 4;
            for (let u = 0; u <= nu; u++) for (let v = 0; v <= nv; v++) {
                const t = u / nu, across = 2 * v / nv - 1, side = 0.5 * width * Math.sin(Math.PI * t) ** 0.8 * across;
                positions.push(x + cs * t * length - sn * side, base + h * (0.2 + j * 0.09) + 0.035 * Math.sin(Math.PI * t) + 0.012 * across * across * Math.sin(Math.PI * t) - 0.03 * t,
                    z + sn * t * length + cs * side);
            }
            for (let u = 0; u < nu; u++) for (let v = 0; v < nv; v++) {
                const a = u * (nv + 1) + v, b = a + 1, c = a + nv + 1, d = c + 1;
                indices.push(a, b, c, b, d, c);
            }
            add(`leaf-${p}-${j}`, "leaf", positions, indices, [0.12, 0.32, 0.16]);
        }
    }
    renderer.fog.enabled = true;
    renderer.fog.density = 0;
    renderer.fog.anisotropy = 0.2;
    renderer.fog.add(new FogVolume({ position: [0, 0.95, -0.25], size: [4, 0.4, 4], edge: 0, density: 0.15, color: [0.7, 0.8, 0.9] }));
    renderer.reference.fog = renderer.fog;
    const camera = new PerspectiveCamera(43, renderer.width / renderer.height, 0.001, 20);
    fs.writeFile(".nova/outdoor-rig.json", JSON.stringify({ version: 1, metresPerUnit: 1, sky, views, shapes,
        fog: { position: [0, 0.95, -0.25], size: [4, 0.4, 4], density: 0.15, albedo: [0.7, 0.8, 0.9], g: 0.2 } }));
    return { renderer, scene, camera, water, environment, views };
}

/** Select a fixed camera in metres, without changing any rendering quality setting. */
export function setView(rig: ReturnType<typeof makeRig>, name: string): void {
    const view = rig.views[name as keyof typeof rig.views];
    if (!view) throw new Error(`Unknown reference view ${name}`);
    rig.camera.position.set(view.eye[0]!, view.eye[1]!, view.eye[2]!);
    rig.camera.lookAt(view.target[0]!, view.target[1]!, view.target[2]!);
    rig.camera.fov = view.fov;
    rig.camera.updateProjectionMatrix();
}
