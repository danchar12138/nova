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

    it("prompt sources follow rebinding and cannot change the active controls", () => {
        const hint = () => input.actions.sources("use").join(" / ");
        expect(hint()).toBe("");
        input.actions.bind("use", ["E", "mouse:1"]);
        expect(hint()).toBe("E / mouse:1");
        input.actions.bind("use", ["B", "pad0:x"]);
        input.actions.sources("use")[0] = "E";
        expect(hint()).toBe("B / pad0:x");
        frame([{ type: "key", key: "E", down: true }]);
        expect(input.actions.pressed("use")).toBe(false);
        frame([{ type: "key", key: "E", down: false }, { type: "key", key: "B", down: true }]);
        expect(input.actions.pressed("use")).toBe(true);
        frame([{ type: "key", key: "B", down: false }]);
        input.actions.bind("use", []);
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


describe("keyboard aliases and modifier groups", () => {
    it("maps Enter and Esc without rewriting listener events", () => {
        const names: string[] = [];
        const stop = input.onEvent(event => { if (event.type === "key") names.push(event.key); });
        for (const [canonical, alias] of [["Return", "Enter"], ["Escape", "Esc"]]) {
            frame([{ type: "key", key: canonical, down: true }]);
            expect(input.isDown(alias!)).toBe(true);
            expect(input.wasPressed(alias!)).toBe(true);
            frame([]);
            expect(input.isDown(alias!)).toBe(true);
            expect(input.wasPressed(alias!)).toBe(false);
            frame([{ type: "key", key: alias, down: false }]);
            expect(input.isDown(canonical!)).toBe(false);
            expect(input.wasReleased(canonical!)).toBe(true);
        }
        stop();
        expect(names.join(",")).toBe("Return,Enter,Escape,Esc");
    });

    for (const [group, left, right] of [["Shift", "Left Shift", "Right Shift"], ["Control", "Left Ctrl", "Right Ctrl"], ["Alt", "Left Alt", "Right Alt"]]) {
        it(`aggregates ${group} edges across overlapping sides`, () => {
            input.actions.bind("test.modifier", [group!]);
            frame([{ type: "key", key: left, down: true }]);
            expect(input.isDown(group!)).toBe(true);
            expect(input.wasPressed(group!)).toBe(true);
            expect(input.actions.pressed("test.modifier")).toBe(true);
            expect(input.isDown(right!)).toBe(false);
            frame([{ type: "key", key: right, down: true }, { type: "key", key: left, down: true }]);
            expect(input.wasPressed(group!)).toBe(false);
            expect(input.wasPressed(right!)).toBe(true);
            expect(input.actions.pressed("test.modifier")).toBe(false);
            frame([{ type: "key", key: left, down: false }]);
            expect(input.isDown(group!)).toBe(true);
            expect(input.wasReleased(group!)).toBe(false);
            expect(input.wasReleased(left!)).toBe(true);
            frame([{ type: "key", key: right, down: false }]);
            expect(input.isDown(group!)).toBe(false);
            expect(input.wasReleased(group!)).toBe(true);
            frame([]);
            expect(input.wasReleased(group!)).toBe(false);
            input.actions.bind("test.modifier", []);
        });
    }

    it("supports synthetic group events, axis aliases and same-frame taps", () => {
        input.actions.bindAxis("test.alias-axis", { negative: ["Esc"], positive: ["Enter"] });
        frame([{ type: "key", key: "Return", down: true }]);
        expect(input.actions.axis("test.alias-axis")).toBe(1);
        frame([{ type: "key", key: "Return", down: false }, { type: "key", key: "Shift", down: true }, { type: "key", key: "Shift", down: false }]);
        expect(input.isDown("Shift")).toBe(false);
        expect(input.wasPressed("Shift")).toBe(true);
        expect(input.wasReleased("Shift")).toBe(true);
        expect(input.isDown("toString")).toBe(false);
        expect(input.isDown("constructor")).toBe(false);
        expect(input.isDown("unknown key")).toBe(false);
        frame([]);
        expect(input.wasPressed("Shift")).toBe(false);
        expect(input.wasReleased("Shift")).toBe(false);
    });
});

it("actions track the first press and final release across devices without fabricated edges", () => {
    const a = input.actions, sources = ["Enter", "mouse:2", "pad:x"];
    a.bind("hold", sources);
    sources.length = 0;
    beginInputFrame([{type:"key", key:"Return", down:true}]);
    expect(a.pressed("hold")).toBe(true);
    beginInputFrame([{type:"mouse_button", button:2, down:true}, {type:"gamepad_button", pad:2, button:"x", down:true},
        {type:"key", key:"Enter", down:false}]);
    expect(a.pressed("hold")).toBe(false);
    expect(a.released("hold")).toBe(false);
    beginInputFrame([{type:"mouse_button", button:2, down:false}]);
    expect(a.down("hold")).toBe(true);
    beginInputFrame([{type:"gamepad_button", pad:2, button:"x", down:false}]);
    expect(a.released("hold")).toBe(true);
    beginInputFrame([{type:"gamepad_button", pad:2, button:"x", down:false}, {type:"key", key:"Enter", down:false}]);
    expect(a.released("hold")).toBe(false);
    expect(input.wasReleased("Enter")).toBe(false);
    expect(input.gamepad(2).wasReleased("x")).toBe(false);
    a.bind("hold", "Space");
    a.bindAxis("tap", {positive:"Space"});
    beginInputFrame([{type:"key", key:"Space", down:true}, {type:"key", key:"Space", down:false}]);
    expect(a.pressed("hold") && a.released("hold")).toBe(true);
    expect(a.axis("tap")).toBe(0);
    a.bind("hold", []);
});
