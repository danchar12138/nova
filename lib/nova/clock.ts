// The game clock, shared by the app loop, the debug tools and deterministic mode.

/** The game clock. Updated by the engine before the callbacks of a frame run. */
export const time = {
    /** Seconds the previous frame took (simulated seconds: scaled by `time.scale` over ctl, fixed 1/60 when deterministic). */
    delta: 0,
    /** Seconds since the script started (restarts at 0 after a hot reload). */
    elapsed: 0,
    /** Simulation frames since the engine started (1 in the first frame; continues across hot reloads, stops while paused). */
    frame: 0,
    /** Step of onFixedUpdate callbacks in seconds. */
    fixedDelta: 1 / 60,
};
