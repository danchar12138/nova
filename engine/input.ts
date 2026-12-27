// Keyboard and mouse state, fed by the engine once per frame (live events, an input replay or ctl `input.send`).
//
//   import { input, onFrame } from "nova";
//   onFrame(() => { if (input.isDown("W")) player.z -= 1; if (input.wasPressed("Space")) jump(); });
//
// Key names are SDL key names: "A".."Z", "0".."9", "Space", "Return", "Escape", "Left Shift", "Up", "Down", "F1", ...
// Enter/Esc alias Return/Escape. Shift/Ctrl/Control/Alt aggregate both sides, with group transition edges.
// Names are compared case-insensitively. Mouse buttons are 1 (left), 2 (middle), 3 (right).
//
// Game controllers (SDL gamepad names): `input.gamepad(0).isDown("a")`, `.axis("leftx")` (sticks -1..1 with a dead zone, triggers 0..1), `.wasPressed("start")`.
// Input actions bind names to keys, mouse buttons and controller buttons or axes, so a game reads "jump" and "move" and the player's device does not matter:
//   input.actions.bind("jump", ["Space", "pad:a"]);  input.actions.bindAxis("move.x", { negative: ["A", "Left"], positive: ["D", "Right"], pad: "leftx" });
//   if (input.actions.pressed("jump")) jump();   const x = input.actions.axis("move.x");
// A captured mouse (`input.lockMouse(true)`) hides the cursor, keeps it in the window and reports the movement as `input.mouse.dx/dy`.

import { native } from "nova-native";

/** One input event, as recorded in replay files and sent with ctl `input.send`.
 * Mouse positions are source client pixels from the top left (+y down), not render pixels or dp.
 * Runtime adds the source clientWidth/clientHeight when absent, so recordings retain their coordinates.
 * A button without x/y uses the last cursor position. Explicit (0,0) moves to the origin. */
export type InputEvent =
    | { type: "key"; key: string; down: boolean }
    | { type: "mouse_move"; x: number; y: number; dx?: number; dy?: number; clientWidth?: number; clientHeight?: number }
    | { type: "mouse_button"; button: number; down: boolean; x?: number; y?: number; clientWidth?: number; clientHeight?: number }
    | { type: "wheel"; x: number; y: number }
    | { type: "text"; text: string }
    | { type: "gamepad_button"; pad?: number; button: string; down: boolean }
    | { type: "gamepad_axis"; pad?: number; axis: string; value: number };

const modifierKeys: Record<string, readonly string[]> = {
    shift: ["shift", "left shift", "right shift"],
    ctrl: ["ctrl", "left ctrl", "right ctrl"],
    alt: ["alt", "left alt", "right alt"],
};
const aliases: Record<string, string> = { enter: "return", esc: "escape", control: "ctrl" };
const modifierPressed = new Set<string>();
const modifierReleased = new Set<string>();
function keyName(key: string): string {
    const lower = key.toLowerCase();
    return Object.hasOwn(aliases, lower) ? aliases[lower]! : lower;
}
function keyState(state: Set<string>, key: string): boolean {
    const name = keyName(key);
    if (!Object.hasOwn(modifierKeys, name)) return state.has(name);
    if (state === pressed) return modifierPressed.has(name);
    if (state === released) return modifierReleased.has(name);
    return modifierKeys[name]!.some(side => state.has(side));
}

const down = new Set<string>();
const pressed = new Set<string>();
const released = new Set<string>();
const buttonsDown = new Set<number>();
const listeners = new Set<(event: InputEvent) => void>();

const mouseState = { x: 0, y: 0, clientWidth: 0, clientHeight: 0, dx: 0, dy: 0, wheelX: 0, wheelY: 0 };

/** Sticks inside this radius read as zero; the rest is rescaled so the output still reaches 1. */
const STICK_DEAD_ZONE = 0.15;

/**
 * State of one game controller (see `input.gamepad`).
 *
 * @example
 * const pad = input.gamepad(0);
 * if (pad.wasPressed("a")) jump();
 * const move = pad.axis("leftx");   // -1..1, dead zone applied
 */
export class Gamepad {
    private readonly buttons = new Set<string>();
    private readonly justPressed = new Set<string>();
    private readonly justReleased = new Set<string>();
    private readonly axes = new Map<string, number>();
    /** True once the controller has sent an event. */
    connected = false;
    /** True while the button is held. Names are SDL's: a, b, x, y, back, guide, start, leftstick, rightstick, leftshoulder, rightshoulder, dpad_up, dpad_down, dpad_left, dpad_right. */
    isDown(button: string): boolean { return this.buttons.has(button.toLowerCase()); }
    /** True in the frame in which the button went down. */
    wasPressed(button: string): boolean { return this.justPressed.has(button.toLowerCase()); }
    /** True in the frame in which the button went up. */
    wasReleased(button: string): boolean { return this.justReleased.has(button.toLowerCase()); }
    /** Controller stick axes (摇杆死区): leftx, lefty, rightx, righty (-1..1, dead zone applied; up is negative like SDL reports it) and lefttrigger, righttrigger (0..1). */
    axis(name: string): number {
        const raw = this.axes.get(name.toLowerCase()) ?? 0;
        if (name.toLowerCase().endsWith("trigger")) return raw;
        const magnitude = Math.abs(raw);
        return magnitude < STICK_DEAD_ZONE ? 0 : Math.sign(raw) * Math.min(1, (magnitude - STICK_DEAD_ZONE) / (1 - STICK_DEAD_ZONE));
    }
    /** Engine internal: starts a new frame. */
    _frame(): void { this.justPressed.clear(); this.justReleased.clear(); }
    /** Engine internal: a button event. */
    _button(name: string, isDown: boolean): void {
        this.connected = true;
        if (isDown) { if (!this.buttons.has(name)) this.justPressed.add(name); this.buttons.add(name); }
        else { this.buttons.delete(name); this.justReleased.add(name); }
    }
    /** Engine internal: an axis event. */
    _axis(name: string, value: number): void { this.connected = true; this.axes.set(name, value); }
}

const pads: Gamepad[] = [];
const padOf = (index: number): Gamepad => (pads[index] ??= new Gamepad());
const pressedButtons = new Set<number>();

interface AxisBinding { negative: string[]; positive: string[]; pad?: string }

const actionSources = new Map<string, string[]>();
const axisBindings = new Map<string, AxisBinding>();

/** A source: a key name, "mouse:1".."mouse:3", or "pad:<button>" (any controller) / "pad0:<button>". */
function sourceHeld(source: string, edge: boolean): boolean {
    const lower = source.toLowerCase();
    if (lower.startsWith("mouse:")) return (edge ? pressedButtons : buttonsDown).has(Number(lower.slice(6)));
    if (lower.startsWith("pad")) {
        const colon = lower.indexOf(":");
        const which = lower.slice(3, colon);
        const button = lower.slice(colon + 1);
        const test = (p: Gamepad | undefined): boolean => (p ? (edge ? p.wasPressed(button) : p.isDown(button)) : false);
        return which === "" ? pads.some(test) : test(pads[Number(which)]);
    }
    return keyState(edge ? pressed : down, source);
}
const isHeld = (source: string): boolean => sourceHeld(source, false);
const isPressed = (source: string): boolean => sourceHeld(source, true);

// Text input of the window (SDL delivers typed text and IME composition only while it is on): on while the script asked for it (`input.textInput`) or a UI text field has the focus.
let manualText = false;
let uiText = false;
let appliedText = false;
function applyTextInput(): void {
    const on = manualText || uiText;
    if (on === appliedText) return;
    appliedText = on;
    native.windowSetTextInput(on);
}

/**
 * Engine internal: `UI` reports whether one of its text fields has the focus; text input of the window follows (together with `input.textInput`).
 *
 * @example
 * setUiTextFocus(true);   // the window now delivers typed text as "text" events
 * setUiTextFocus(false);
 */
export function setUiTextFocus(focused: boolean): void {
    uiText = focused;
    applyTextInput();
}

/** Current frame input state, including keyboard (键盘), mouse and gamepad. */
export const input = {
    /** True while the key is held (按键持续按住). Enter/Esc alias Return/Escape; Shift/Ctrl/Control/Alt match either side.
     * @effect 键盘键按住期间每帧为真，松手后为假。Holding a key down keeps it active until release.
     */
    isDown(key: string): boolean {
        return keyState(down, key);
    },
    /** True on the key-down edge (键盘按键刚按下时，持续按住不会再次触发). For Shift/Ctrl/Control/Alt, true only when the group first becomes held.
     *
     * @effect 按下按键的那一帧才触发响应，持续按住不会重复触发。A key press registers only on the frame it begins, even if the key stays down.
     */
    wasPressed(key: string): boolean {
        return keyState(pressed, key);
    },
    /** True on the key release edge (按键抬起、按键松开). For Shift/Ctrl/Control/Alt, true only when the last held side is released.
     * @effect 只在键盘按键刚松开的一帧响应。Detect the frame a key is released.
     */
    wasReleased(key: string): boolean {
        return keyState(released, key);
    },
    /** True while the mouse button (1 left, 2 middle, 3 right) is held.
     * @effect 按住鼠标按钮拖动时，每帧可检查是否仍在按住。Test whether a mouse button is still held during a drag.
     */
    isMouseDown(button: number): boolean {
        return buttonsDown.has(button);
    },
    /** Last position in source client pixels, source dimensions (zero if unknown), frame movement and scroll.
     * Buttons with coordinates update position without synthesizing motion.
     * @effect 读取鼠标光标在窗口里的横纵坐标、移动量和滚动量。Read the current cursor position in window pixels, movement and wheel delta.
     */
    mouse: mouseState as Readonly<typeof mouseState>,
    /**
     * Lock the mouse for continuous relative movement (第一人称视角、鼠标锁定). The hidden cursor stays in the window while `input.mouse.dx/dy` keep reporting deltas.
     * `lockMouse(false)` gives the cursor back. Ignored without a window (headless runs).
     *
     * @effect 锁定鼠标后光标隐藏，移动鼠标时不会在窗口边缘停住。Locking the mouse hides the cursor and lets movement continue without stopping at the window edge.
     */
    lockMouse(locked: boolean): void {
        native.windowSetMouse(locked, !locked);
    },
    /** Shows or hides the cursor without capturing it.
     *
     * @effect 隐藏光标后鼠标仍可自由移出窗口。Hiding the cursor still lets the mouse move freely outside the window.
     */
    showCursor(visible: boolean): void {
        native.windowSetMouse(false, visible);
    },
    /**
     * Turns typed text on or off for your own text entry (a chat line, a name prompt): while on, the window delivers `{ type: "text", text }` events to `onEvent`.
     * `UI` text fields (`<input>`, `<textarea>`) switch it on by themselves while they have the focus, so a UI-only game never needs this.
     * Key events arrive either way; with an input method (Chinese, Japanese...) the keys of a composition are taken by the method. Off by default; ignored without a window.
     *
     * @example
     * input.textInput(true);
     * const off = input.onEvent((e) => { if (e.type === "text") console.log("typed", e.text); });
     * input.textInput(false);
     * off();
     */
    textInput(on: boolean): void {
        manualText = on;
        applyTextInput();
    },
    /** The game controller with this index (in the order they were connected); `connected` is false until it sent its first event. */
    gamepad(index = 0): Gamepad {
        return padOf(index);
    },
    /** Input actions: names bound to keys, mouse buttons and controller buttons, and axes bound to key pairs or controller sticks. */
    actions: {
        /** Rebind an action to a key, mouse or gamepad button at runtime (修改按键绑定). Replace all sources with key names ("Space"), "mouse:1", "pad:a" (any controller) or "pad0:a".
         *
         * @effect 重新绑定后，按下新指定的键盘键、鼠标键或手柄按钮都能触发同一动作。After rebinding, any of the chosen keys, mouse buttons or gamepad buttons can trigger the same action.
         */
        bind(action: string, sources: string[]): void {
            actionSources.set(action, sources);
        },
        /** A snapshot of the current button sources, in binding order, or [] when unbound.
         * Format device labels in the project; read again after rebinding.
         * @example const hint = input.actions.sources("jump").join(" / ");
         */
        sources(action: string): string[] {
            return actionSources.get(action)?.slice() ?? [];
        },
        /** Binds an axis: `negative` and `positive` are sources that read -1 and +1; `pad` is a controller axis name ("leftx") that is added. */
        bindAxis(axis: string, binding: AxisBinding): void {
            axisBindings.set(axis, binding);
        },
        /** True while any source of the action is held. */
        down(action: string): boolean {
            return (actionSources.get(action) ?? []).some(isHeld);
        },
        /** True in the frame in which a source of the action went down.
         * @effect 绑定鼠标按钮后，只在按下瞬间触发动作，按住不连发。A bound mouse button triggers the action on the down edge only.
         */
        pressed(action: string): boolean {
            return (actionSources.get(action) ?? []).some(isPressed);
        },
        /** The value of a bound axis in -1..1: key pairs read -1, 0 or +1; the controller stick value is added; the sum is clamped. */
        axis(axis: string): number {
            const b = axisBindings.get(axis);
            if (!b) return 0;
            let value = (b.positive.some(isHeld) ? 1 : 0) - (b.negative.some(isHeld) ? 1 : 0);
            if (b.pad) for (const p of pads) if (p) value += p.axis(b.pad);
            return Math.max(-1, Math.min(1, value));
        },
    },
    /** Calls `callback` for every event, in order, at the start of the frame. @returns a function that unsubscribes. */
    onEvent(callback: (event: InputEvent) => void): () => void {
        listeners.add(callback);
        return () => void listeners.delete(callback);
    },
};

function setPointer(event: Extract<InputEvent, { type: "mouse_move" | "mouse_button" }>): void {
    mouseState.x = event.x!;
    mouseState.y = event.y!;
    mouseState.clientWidth = event.clientWidth ?? 0;
    mouseState.clientHeight = event.clientHeight ?? 0;
}

/**
 * Engine internal: applies the events of a new frame (JSON array text) and resets the per-frame state.
 *
 * @example
 * beginInputFrame(JSON.stringify([{ type: "key", key: "w", down: true }]));   // a test feeds the events of one frame
 * console.log(input.isDown("w"));   // true
 */
export function beginInputFrame(eventsJson: string): void {
    pressed.clear();
    released.clear();
    modifierPressed.clear();
    modifierReleased.clear();
    pressedButtons.clear();
    for (const p of pads) p?._frame();
    mouseState.dx = 0;
    mouseState.dy = 0;
    mouseState.wheelX = 0;
    mouseState.wheelY = 0;
    if (!eventsJson || eventsJson === "[]") return;
    const events = JSON.parse(eventsJson) as InputEvent[];
    for (const event of events) {
        switch (event.type) {
            case "key": {
                const key = keyName(event.key);
                const group = Object.keys(modifierKeys).find(name => modifierKeys[name]!.includes(key));
                const wasHeld = group ? keyState(down, group) : false;
                if (event.down) {
                    if (!down.has(key)) pressed.add(key);
                    down.add(key);
                } else {
                    down.delete(key);
                    released.add(key);
                }
                if (group) {
                    const held = keyState(down, group);
                    if (held && !wasHeld) modifierPressed.add(group);
                    if (!held && wasHeld) modifierReleased.add(group);
                }
                break;
            }
            case "mouse_move":
                // A captured mouse reports its movement itself (the position does not change), otherwise it is the difference of positions.
                mouseState.dx += event.dx ?? event.x - mouseState.x;
                mouseState.dy += event.dy ?? event.y - mouseState.y;
                setPointer(event);
                break;
            case "mouse_button":
                if (event.x !== undefined && event.y !== undefined) setPointer(event);
                if (event.down) { if (!buttonsDown.has(event.button)) pressedButtons.add(event.button); buttonsDown.add(event.button); }
                else buttonsDown.delete(event.button);
                break;
            case "gamepad_button":
                padOf(event.pad ?? 0)._button(event.button.toLowerCase(), event.down);
                break;
            case "gamepad_axis":
                padOf(event.pad ?? 0)._axis(event.axis.toLowerCase(), event.value);
                break;
            case "wheel":
                mouseState.wheelX += event.x;
                mouseState.wheelY += event.y;
                break;
        }
        for (const listener of [...listeners]) listener(event);
    }
}
