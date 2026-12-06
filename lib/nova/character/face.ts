// Face rig (PLAN P11): the morph targets of the humanoid's head (jaw, smile, brows, ...) driven by expressions and visemes, blinking and eye saccades.
//
//   const face = new FaceRig(hero);
//   face.setExpression("happy", 0.8);
//   face.say("aa");                       // a viseme: the mouth shape of a speech sound
//   onFrame(() => { face.update(time.delta); });
import type { FaceShape, Humanoid } from "./humanoid";
import { FACE_SHAPES } from "./humanoid";

/** Named facial expressions for `FaceRig.setExpression`. */
export type Expression = "neutral" | "happy" | "sad" | "angry" | "surprised";
/** Mouth shapes of speech sounds for `FaceRig.say`; `rest` is the closed neutral mouth. */
export type Viseme = "rest" | "aa" | "ee" | "oh" | "mm";

type Weights = Partial<Record<FaceShape, number>>;
const EXPRESSIONS: Record<Expression, Weights> = {
    neutral: {},
    happy: { smile: 1, cheekPuff: 0.25, eyeSquint: 0.35, browUp: 0.2 },
    sad: { frown: 1, browUp: 0.5, eyeSquint: 0.1 },
    angry: { frown: 0.6, browDown: 1, eyeSquint: 0.4 },
    surprised: { jawOpen: 0.5, browUp: 1 },
};
const VISEMES: Record<Viseme, Weights> = {
    rest: {},
    aa: { jawOpen: 0.9 },
    ee: { jawOpen: 0.25, smile: 0.8 },
    oh: { jawOpen: 0.45, lipPucker: 0.9 },
    mm: { lipPucker: 0.3 },
};

/** Weights of the face morph targets of a humanoid, with expression blending, visemes, blinks and eye movement. */
export class FaceRig {
    /** Current weight of each morph target (0..1), written to the mesh by `update`. */
    readonly weights: Record<FaceShape, number> = Object.fromEntries(FACE_SHAPES.map((s) => [s, 0])) as Record<FaceShape, number>;
    private expression: Weights = {};
    private expressionAmount = 0;
    private viseme: Weights = {};
    private visemeAmount = 0;
    private blinkT = 2;
    private blinkPhase = -1;
    private saccadeT = 1;
    private gaze: [number, number] = [0, 0];
    /** Blink by itself at random intervals (default true). */
    autoBlink = true;
    /** Small eye movements while idle (default true). */
    autoSaccade = true;
    /** Seconds the weights take to follow a change (default 0.12). */
    smoothing = 0.12;
    private seed = 12345;

    constructor(private readonly h: Humanoid) {}

    private rnd(): number { this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0; return this.seed / 4294967296; }

    /** Fades the face toward an expression at `amount` 0..1. */
    setExpression(name: Expression, amount = 1): this { this.expression = EXPRESSIONS[name]; this.expressionAmount = amount; return this; }
    /** Sets the mouth shape of a speech sound; `amount` 0..1. `say("rest")` closes the mouth. */
    say(viseme: Viseme, amount = 1): this { this.viseme = VISEMES[viseme]; this.visemeAmount = amount; return this; }
    /** Starts a blink now. */
    blink(): this { if (this.blinkPhase < 0) this.blinkPhase = 0; return this; }
    /** Where the eyes look relative to the head: yaw and pitch in radians. */
    lookAt(yaw: number, pitch: number): this { this.gaze = [yaw, pitch]; return this; }

    update(dt: number): void {
        if (this.autoBlink) {
            this.blinkT -= dt;
            if (this.blinkT <= 0) { this.blink(); this.blinkT = 2 + this.rnd() * 4; }
        }
        let blinkAmount = 0;
        if (this.blinkPhase >= 0) {
            this.blinkPhase += dt / 0.18;
            blinkAmount = this.blinkPhase < 0.4 ? this.blinkPhase / 0.4 : Math.max(0, 1 - (this.blinkPhase - 0.4) / 0.6);
            if (this.blinkPhase >= 1) this.blinkPhase = -1;
        }
        const k = 1 - Math.exp(-dt / Math.max(1e-3, this.smoothing));
        for (const s of FACE_SHAPES) {
            let target = (this.expression[s] ?? 0) * this.expressionAmount;
            target = Math.max(target, (this.viseme[s] ?? 0) * this.visemeAmount);
            this.weights[s] += (target - this.weights[s]) * k;
            if (s === "eyeSquint") this.weights[s] = Math.max(this.weights[s], blinkAmount);   // a blink is too fast to smooth
        }
        const mesh = this.h.faceMesh;
        const morph = mesh?.deformedGeometry.morph;
        if (morph) FACE_SHAPES.forEach((s, i) => { morph.weights[i] = this.weights[s]; });
        if (this.autoSaccade) {
            this.saccadeT -= dt;
            if (this.saccadeT <= 0) { this.saccadeT = 0.4 + this.rnd() * 1.6; this.gaze = [(this.rnd() - 0.5) * 0.25, (this.rnd() - 0.5) * 0.15]; }
        }
        const look = this.h.look;
        look[0] += (this.gaze[0] - look[0]) * Math.min(1, dt * 30);
        look[1] += (this.gaze[1] - look[1]) * Math.min(1, dt * 30);
    }
}
