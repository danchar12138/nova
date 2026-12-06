// Keyboard and mouse state, fed by the engine once per frame (live events, an input replay or ctl `input.send`).
//
//   import { input, onFrame } from "nova";
//   onFrame(() => { if (input.isDown("W")) player.z -= 1; if (input.wasPressed("Space")) jump(); });
//
// Key names are SDL key names: "A".."Z", "0".."9", "Space", "Return", "Escape", "Left Shift", "Up", "Down", "F1", ...
// Names are compared case-insensitively. Mouse buttons are 1 (left), 2 (middle), 3 (right).

/** One input event, as recorded in replay files and sent with ctl `input.send`. */
export type InputEvent =
    | { type: "key"; key: string; down: boolean }
    | { type: "mouse_move"; x: number; y: number }
    | { type: "mouse_button"; button: number; down: boolean; x?: number; y?: number }
    | { type: "wheel"; x: number; y: number }
    | { type: "text"; text: string };

const down = new Set<string>();
const pressed = new Set<string>();
const released = new Set<string>();
const buttonsDown = new Set<number>();
const listeners = new Set<(event: InputEvent) => void>();

const mouseState = { x: 0, y: 0, dx: 0, dy: 0, wheelX: 0, wheelY: 0 };

/** Input state of the current frame. */
export const input = {
    /** True while the key is held. */
    isDown(key: string): boolean {
        return down.has(key.toLowerCase());
    },
    /** True in the frame in which the key went down. */
    wasPressed(key: string): boolean {
        return pressed.has(key.toLowerCase());
    },
    /** True in the frame in which the key went up. */
    wasReleased(key: string): boolean {
        return released.has(key.toLowerCase());
    },
    /** True while the mouse button (1 left, 2 middle, 3 right) is held. */
    isMouseDown(button: number): boolean {
        return buttonsDown.has(button);
    },
    /** Mouse position in pixels, movement since the last frame and wheel scroll of this frame. */
    mouse: mouseState as Readonly<typeof mouseState>,
    /** Calls `callback` for every event, in order, at the start of the frame. @returns a function that unsubscribes. */
    onEvent(callback: (event: InputEvent) => void): () => void {
        listeners.add(callback);
        return () => void listeners.delete(callback);
    },
};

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
    mouseState.dx = 0;
    mouseState.dy = 0;
    mouseState.wheelX = 0;
    mouseState.wheelY = 0;
    if (!eventsJson || eventsJson === "[]") return;
    const events = JSON.parse(eventsJson) as InputEvent[];
    for (const event of events) {
        switch (event.type) {
            case "key": {
                const key = event.key.toLowerCase();
                if (event.down) {
                    if (!down.has(key)) pressed.add(key);
                    down.add(key);
                } else {
                    down.delete(key);
                    released.add(key);
                }
                break;
            }
            case "mouse_move":
                mouseState.dx += event.x - mouseState.x;
                mouseState.dy += event.y - mouseState.y;
                mouseState.x = event.x;
                mouseState.y = event.y;
                break;
            case "mouse_button":
                if (event.down) buttonsDown.add(event.button);
                else buttonsDown.delete(event.button);
                break;
            case "wheel":
                mouseState.wheelX += event.x;
                mouseState.wheelY += event.y;
                break;
        }
        for (const listener of [...listeners]) listener(event);
    }
}
