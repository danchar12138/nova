"""Checker of task t24: a synthesized knock (no audio files), heard in a small room and a hall through ray traced impulse responses."""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.engine_run import RunningEngine  # noqa: E402

ASSET_EXT = {".wav", ".mp3", ".ogg", ".flac", ".aiff"}
READY = "typeof globalThis.knock === 'object' && globalThis.knock !== null && typeof globalThis.rooms === 'object' && globalThis.rooms !== null"
STATE = """(() => { const k = globalThis.knock, r = globalThis.rooms;
  const stats = (x) => { let peak = 0, bad = 0, e0 = 0, e1 = 0; const n = x.length, a = Math.floor(n * 0.2);
    for (let i = 0; i < n; i++) { const v = x[i]; if (!Number.isFinite(v)) { bad++; continue; } peak = Math.max(peak, Math.abs(v)); if (i < a) e0 += v * v; if (i >= n - a) e1 += v * v; }
    return { length: n, peak, bad, head: Math.sqrt(e0 / a), tail: Math.sqrt(e1 / a) }; };
  const wet = (w) => w && w.wet ? stats(w.wet) : null;
  return { knock: stats(k), start: Array.from(k.slice(0, 9600)), small: r.small ? { rt60: r.small.rt60, wet: wet(r.small) } : null, hall: r.hall ? { rt60: r.hall.rt60, wet: wet(r.hall) } : null,
           rate: (globalThis.__rate || 48000) }; })()"""


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    for p in work.rglob("*"):
        if p.is_file() and ".nova" not in p.parts and p.suffix.lower() in ASSET_EXT:
            return False, f"the project contains an audio file: {p.relative_to(work)}"
    src = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in (work / "src").rglob("*.ts"))
    for needle in ("Synth", "roomImpulse", "rt60", "convolve", "dispose"):
        if needle not in src:
            return False, f"the sources do not use {needle}"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    try:
        c = engine.ctl
        deadline = time.time() + 90
        ready = False
        while time.time() < deadline:
            time.sleep(0.3)
            if c.call("eval", {"code": READY}):
                ready = True
                break
        if not ready:
            return False, "globalThis.knock / globalThis.rooms are not set (the script may have thrown: see the log)"
        s = c.call("eval", {"code": STATE})
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    k = s["knock"]
    seconds = k["length"] / 48000
    if k["bad"]:
        return False, f"the knock has {k['bad']} samples that are not finite"
    if not (0.3 <= k["peak"] <= 1.0001):
        return False, f"knock peak {k['peak']:.2f}, must be between 0.3 and 1.0"
    if not (0.4 <= seconds <= 1.0):
        return False, f"the knock is {seconds:.2f} s long, must be 0.4 to 1.0 s"
    import numpy as np
    x = np.array(s["start"][:9600], dtype=np.float64)
    spectrum = np.abs(np.fft.rfft(x * np.hanning(len(x))))
    freqs = np.fft.rfftfreq(len(x), 1 / 48000)
    band = freqs > 30
    freq = float(freqs[band][np.argmax(spectrum[band])])
    if not (60 <= freq <= 260):
        return False, f"the knock's strongest frequency is {freq:.0f} Hz, expected a low thump (80-200 Hz)"
    if k["tail"] > 0.2 * k["head"]:
        return False, "the knock does not decay (the last fifth is as loud as the first)"
    if not s["small"] or not s["hall"]:
        return False, "globalThis.rooms needs both 'small' and 'hall'"
    for name in ("small", "hall"):
        r = s[name]
        if not isinstance(r["rt60"], (int, float)) or r["rt60"] <= 0:
            return False, f"{name}: rt60 must be a positive number of seconds, got {r['rt60']}"
        if not r["wet"] or r["wet"]["bad"] or r["wet"]["peak"] <= 0:
            return False, f"{name}: the convolved sound is missing, silent or not finite"
        if r["wet"]["length"] <= k["length"]:
            return False, f"{name}: the convolved sound must be longer than the dry knock (the reverb tail)"
    if s["hall"]["rt60"] < 1.3 * s["small"]["rt60"]:
        return False, f"hall rt60 {s['hall']['rt60']:.2f} s is not clearly longer than the small room's {s['small']['rt60']:.2f} s"
    return True, f"knock {seconds:.2f} s at {freq:.0f} Hz, peak {k['peak']:.2f}; rt60 small {s['small']['rt60']:.2f} s, hall {s['hall']['rt60']:.2f} s"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
