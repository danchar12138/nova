// The physics scene of example 19, shared by the picture (main.ts) and the tests: a floor, a pyramid of boxes and a ball that
// is thrown at it at frame 60.
import { BoxGeometry, Mesh, MeshStandardMaterial, Physics, SphereGeometry, type RigidBody, type Scene } from "nova";

export interface PhysicsDemo {
    physics: Physics;
    boxes: RigidBody[];
    ball: RigidBody;
    floor: RigidBody;
}

/** Builds the demo. `scene` is optional: without it only the physics bodies exist (tests). */
export function buildDemo(scene?: Scene, options: { autoStep?: boolean; threads?: number } = {}): PhysicsDemo {
    const physics = new Physics({ autoStep: options.autoStep ?? true, threads: options.threads ?? 0 });
    const floor = physics.addBody({ shape: "box", halfExtents: [20, 0.5, 20], position: [0, -0.5, 0], motion: "static", friction: 0.8 });
    if (scene) {
        const m = new Mesh(new BoxGeometry(40, 1, 40), new MeshStandardMaterial({ color: 0x889988, roughness: 0.9 }));
        m.position.set(0, -0.5, 0);
        m.receiveShadow = true;
        scene.add(m);
    }
    const boxGeometry = scene ? new BoxGeometry(1, 1, 1) : undefined;
    const boxes: RigidBody[] = [];
    const levels = 6;
    for (let level = 0; level < levels; level++) {
        const count = levels - level;
        for (let i = 0; i < count; i++) {
            const x = (i - (count - 1) / 2) * 1.05;
            const y = 0.5 + level * 1.02;
            let object: Mesh | undefined;
            if (scene && boxGeometry) {
                object = new Mesh(boxGeometry, new MeshStandardMaterial({ color: [0xe0b060, 0x60b0e0, 0xb060e0, 0x60e0a0, 0xe06080, 0xa0e060][level % 6]!, roughness: 0.5 }));
                object.castShadow = true;
                object.receiveShadow = true;
                scene.add(object);
            }
            boxes.push(physics.addBody({ shape: "box", halfExtents: [0.5, 0.5, 0.5], position: [x, y, 0], friction: 0.6, restitution: 0.1, object, contactEvents: true, userData: boxes.length + 1 }));
        }
    }
    let ballObject: Mesh | undefined;
    if (scene) {
        ballObject = new Mesh(new SphereGeometry(0.8, 32, 16), new MeshStandardMaterial({ color: 0xd04030, metalness: 0.3, roughness: 0.3 }));
        ballObject.castShadow = true;
        scene.add(ballObject);
    }
    const ball = physics.addBody({ shape: "sphere", radius: 0.8, position: [-14, 3, 0.2], density: 2500, object: ballObject, friction: 0.5, restitution: 0.2 });
    return { physics, boxes, ball, floor };
}
