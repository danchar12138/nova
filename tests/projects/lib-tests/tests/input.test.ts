// Input state: keys, mouse capture deltas, game controllers and input actions.
import { beginInputFrame, input } from "nova";
import { describe, expect, it } from "nova/test";

const frame = (events: unknown[]): void => beginInputFrame(JSON.stringify(events));

describe("controllers and actions", () => {
    it("reads buttons, edges and dead-zoned axes of a controller", () => {
        frame([{ type: "gamepad_button", pad: 0, button: "a", down: true }, { type: "gamepad_axis", pad: 0, axis: "leftx", value: 0.05 }]);
        const pad = input.gamepad(0);
        expect(pad.connected).toBe(true);
        expect(pad.isDown("a")).toBe(true);
        expect(pad.wasPressed("a")).toBe(true);
        expect(pad.axis("leftx")).toBe(0);   // inside the dead zone
        frame([{ type: "gamepad_axis", pad: 0, axis: "leftx", value: 1 }]);
        expect(pad.wasPressed("a")).toBe(false);
        expect(pad.isDown("a")).toBe(true);
        expect(pad.axis("leftx")).toBeCloseTo(1, 5);
        frame([{ type: "gamepad_button", pad: 0, button: "a", down: false }, { type: "gamepad_axis", pad: 0, axis: "leftx", value: 0 }]);
        expect(pad.isDown("a")).toBe(false);
        expect(pad.wasReleased("a")).toBe(true);
    });

    it("an action fires from a key, a mouse button or a controller button", () => {
        input.actions.bind("jump", ["Space", "mouse:3", "pad:b"]);
        frame([{ type: "key", key: "Space", down: true }]);
        expect(input.actions.pressed("jump")).toBe(true);
        expect(input.actions.down("jump")).toBe(true);
        frame([{ type: "key", key: "Space", down: false }]);
        expect(input.actions.down("jump")).toBe(false);
        frame([{ type: "gamepad_button", pad: 1, button: "b", down: true }]);
        expect(input.actions.pressed("jump")).toBe(true);
        frame([{ type: "gamepad_button", pad: 1, button: "b", down: false }, { type: "mouse_button", button: 3, down: true }]);
        expect(input.actions.pressed("jump")).toBe(true);
        frame([{ type: "mouse_button", button: 3, down: false }]);
        expect(input.actions.down("jump")).toBe(false);
    });

    it("an axis combines key pairs and a stick and is clamped", () => {
        input.actions.bindAxis("move.x", { negative: ["A"], positive: ["D"], pad: "leftx" });
        frame([{ type: "key", key: "D", down: true }]);
        expect(input.actions.axis("move.x")).toBe(1);
        frame([{ type: "key", key: "A", down: true }]);
        expect(input.actions.axis("move.x")).toBe(0);   // both held
        frame([{ type: "key", key: "A", down: false }, { type: "key", key: "D", down: false }, { type: "gamepad_axis", pad: 0, axis: "leftx", value: -0.6 }]);
        expect(input.actions.axis("move.x")).toBeCloseTo(-(0.6 - 0.15) / 0.85, 4);
        frame([{ type: "gamepad_axis", pad: 0, axis: "leftx", value: 0 }]);
        expect(input.actions.axis("move.x")).toBe(0);
        expect(input.actions.axis("nothing bound")).toBe(0);
    });

    it("a captured mouse reports its own movement", () => {
        frame([{ type: "mouse_move", x: 100, y: 100, dx: 0, dy: 0 }]);
        frame([{ type: "mouse_move", x: 100, y: 100, dx: 7, dy: -3 }, { type: "mouse_move", x: 100, y: 100, dx: 1, dy: 1 }]);
        expect(input.mouse.dx).toBe(8);
        expect(input.mouse.dy).toBe(-2);
        frame([{ type: "mouse_move", x: 110, y: 90 }]);
        expect(input.mouse.dx).toBe(10);   // without dx the difference of positions
        expect(input.mouse.dy).toBe(-10);
    });
});
