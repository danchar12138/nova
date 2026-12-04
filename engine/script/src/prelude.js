// nova script prelude: standard globals that V8 does not provide (PLAN section 5.1).
// Evaluated as the body of `function (native, globalThis)` in every fresh context. Plain JavaScript, no TS.
"use strict";

const g = globalThis;

// ---- inspect: compact value formatting for console output ---------------------------------------------------------
function inspect(value, depth = 3, seen = new Set()) {
  const t = typeof value;
  if (value === null) return "null";
  if (t === "undefined") return "undefined";
  if (t === "string") return depth === 3 ? value : JSON.stringify(value);
  if (t === "number" || t === "boolean" || t === "bigint") return String(value) + (t === "bigint" ? "n" : "");
  if (t === "symbol") return value.toString();
  if (t === "function") return `[Function ${value.name || "(anonymous)"}]`;
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
  if (seen.has(value)) return "[Circular]";
  if (depth <= 0) return Array.isArray(value) ? "[Array]" : "[Object]";
  seen.add(value);
  let out;
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const n = value.length;
    const head = Array.prototype.slice.call(value, 0, 16).join(", ");
    out = `${value.constructor.name}(${n}) [${head}${n > 16 ? ", ..." : ""}]`;
  } else if (Array.isArray(value)) {
    out = "[" + value.slice(0, 100).map((v) => inspect(v, depth - 1, seen)).join(", ") + (value.length > 100 ? ", ..." : "") + "]";
  } else if (value instanceof Map) {
    out = "Map {" + [...value].map(([k, v]) => `${inspect(k, depth - 1, seen)} => ${inspect(v, depth - 1, seen)}`).join(", ") + "}";
  } else if (value instanceof Set) {
    out = "Set {" + [...value].map((v) => inspect(v, depth - 1, seen)).join(", ") + "}";
  } else {
    const ctor = value.constructor && value.constructor.name && value.constructor.name !== "Object" ? value.constructor.name + " " : "";
    const keys = Object.keys(value);
    out = ctor + "{" + keys.slice(0, 100).map((k) => `${k}: ${inspect(value[k], depth - 1, seen)}`).join(", ") + (keys.length > 100 ? ", ..." : "") + "}";
  }
  seen.delete(value);
  return out;
}

function format(args) {
  if (args.length === 0) return "";
  let first = args[0];
  let i = 1;
  let text;
  if (typeof first === "string" && first.includes("%") && args.length > 1) {
    text = first.replace(/%([sdifjoO%])/g, (m, c) => {
      if (c === "%") return "%";
      if (i >= args.length) return m;
      const a = args[i++];
      switch (c) {
        case "s": return typeof a === "string" ? a : inspect(a, 1);
        case "d": case "i": return String(Math.trunc(Number(a)));
        case "f": return String(Number(a));
        case "j": try { return JSON.stringify(a); } catch { return "[Circular]"; }
        default: return inspect(a, 3);
      }
    });
  } else {
    text = inspect(first);
  }
  for (; i < args.length; i++) text += " " + inspect(args[i]);
  return text;
}

// ---- console -----------------------------------------------------------------------------------------------------
const counters = new Map();
const timersMap = new Map();
g.console = {
  log: (...a) => native.log(2, format(a)),
  info: (...a) => native.log(2, format(a)),
  debug: (...a) => native.log(1, format(a)),
  trace: (...a) => native.log(1, "Trace: " + format(a) + "\n" + (new Error().stack || "").split("\n").slice(2).join("\n")),
  warn: (...a) => native.log(3, format(a)),
  error: (...a) => native.log(4, format(a)),
  assert: (cond, ...a) => { if (!cond) native.log(4, "Assertion failed: " + format(a)); },
  count: (label = "default") => { const n = (counters.get(label) || 0) + 1; counters.set(label, n); native.log(2, `${label}: ${n}`); },
  time: (label = "default") => { timersMap.set(label, native.nowMs()); },
  timeEnd: (label = "default") => {
    const start = timersMap.get(label);
    if (start !== undefined) { timersMap.delete(label); native.log(2, `${label}: ${(native.nowMs() - start).toFixed(3)} ms`); }
  },
  dir: (v) => native.log(2, inspect(v)),
  table: (v) => native.log(2, inspect(v)),
  group: () => {}, groupEnd: () => {},
};

// ---- stack traces point at the original TS source ---------------------------------------------------------------
Error.stackTraceLimit = 30;
Error.prepareStackTrace = (error, sites) => {
  let out = `${error.name || "Error"}: ${error.message ?? ""}`;
  for (const site of sites) {
    const file = site.getFileName();
    const line = site.getLineNumber();
    const col = site.getColumnNumber();
    let fn = site.getFunctionName() || site.getMethodName();
    let where = file ? `${file}:${line}:${col}` : "<anonymous>";
    if (file && line) {
      const mapped = native.mapPosition(file, line, col);
      if (mapped) { where = `${mapped[0]}:${mapped[1]}:${mapped[2]}`; if (mapped[3] && !fn) fn = mapped[3]; }
    }
    // Errors the engine library raises on behalf of the caller (error.userFrames = true) start at the caller's line.
    if (error.userFrames && where.replace(/\\/g, "/").includes("/lib/nova/")) continue;
    out += fn ? `\n    at ${fn} (${where})` : `\n    at ${where}`;
  }
  return out;
};

// ---- timers (driven by game time, advanced from native tick) -----------------------------------------------------
let timeNowMs = 0;
let nextTimerId = 1;
const timerList = new Map();
function addTimer(fn, ms, repeat, args) {
  const id = nextTimerId++;
  const delay = Math.max(0, Number(ms) || 0);
  timerList.set(id, { fn, due: timeNowMs + delay, delay, repeat, args });
  return id;
}
g.setTimeout = (fn, ms, ...args) => addTimer(fn, ms, false, args);
g.setInterval = (fn, ms, ...args) => addTimer(fn, Math.max(1, Number(ms) || 1), true, args);
g.clearTimeout = g.clearInterval = (id) => { timerList.delete(id); };
g.queueMicrotask = (fn) => { Promise.resolve().then(fn); };
g.performance = { now: () => native.nowMs(), timeOrigin: native.unixMs() - native.nowMs() };

// ---- text encoding ---------------------------------------------------------------------------------------------
g.TextEncoder = class TextEncoder {
  get encoding() { return "utf-8"; }
  encode(text = "") { return native.utf8Encode(String(text)); }
};
g.TextDecoder = class TextDecoder {
  constructor(label = "utf-8") {
    if (!/^utf-?8$/i.test(label)) throw new RangeError(`TextDecoder: only utf-8 is supported, got '${label}'`);
  }
  get encoding() { return "utf-8"; }
  decode(buf) {
    if (buf === undefined) return "";
    const view = ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
    return native.utf8Decode(view);
  }
};

// ---- structuredClone ---------------------------------------------------------------------------------------------
g.structuredClone = function structuredClone(value, seen = new Map()) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol") throw new Error("structuredClone: value cannot be cloned");
    return value;
  }
  if (seen.has(value)) return seen.get(value);
  let out;
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) return new value.constructor(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  if (value instanceof Map) { out = new Map(); seen.set(value, out); for (const [k, v] of value) out.set(structuredClone(k, seen), structuredClone(v, seen)); return out; }
  if (value instanceof Set) { out = new Set(); seen.set(value, out); for (const v of value) out.add(structuredClone(v, seen)); return out; }
  out = Array.isArray(value) ? [] : {};
  seen.set(value, out);
  for (const k of Object.keys(value)) out[k] = structuredClone(value[k], seen);
  return out;
};

// ---- hot reload: import.meta.hot ----------------------------------------------------------------------------------
const disposers = [];
const acceptors = [];
g.__novaCreateHot = () => ({
  data: g.__novaHotData,
  accept(cb) { acceptors.push(typeof cb === "function" ? cb : () => {}); },
  dispose(cb) { disposers.push(cb); },
});
g.__novaRunDispose = () => {
  const data = g.__novaHotData;
  for (const cb of disposers.splice(0)) { try { cb(data); } catch (e) { native.log(4, "hot dispose callback threw: " + (e && e.stack || e)); } }
};

// ---- native entry points -----------------------------------------------------------------------------------------
g.__novaTick = (dtSeconds) => {
  timeNowMs += dtSeconds * 1000;
  for (const [id, t] of [...timerList]) {
    if (!timerList.has(id) || t.due > timeNowMs) continue;
    if (t.repeat) t.due += t.delay; else timerList.delete(id);
    t.fn(...t.args);
  }
};

g.nova = g.nova || {};
