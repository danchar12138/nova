"""P2 acceptance checks (PLAN section 12.5): script host and the L1 GPU API.

Every check runs the engine built from the clean clone. Scenarios that edit files (hot reload, error recovery) work on
copies of the fixture project in the clone's scratch directory, never on the committed files.
"""
import json
import re
import shutil
import statistics
import subprocess
import sys
import time
from pathlib import Path

from . import cmd_accept as A
from .accept_p1 import decode_png, need_build, pixel

PASS, FAIL = A.PASS, A.FAIL
TIMEOUT = 120


def exe(ctx, config="dev"):
    return ctx.clone / "build" / config / "bin" / "nova.exe"


def example_run(ctx, name, args, config="dev", timeout=TIMEOUT):
    project = ctx.clone / "examples" / name
    try:
        proc = subprocess.run([str(exe(ctx, config)), "run", str(project), *args], capture_output=True, encoding="utf-8",
                              errors="replace", timeout=timeout)
        rc, out = proc.returncode, proc.stdout
    except subprocess.TimeoutExpired as exc:
        rc, out = 124, f"timeout after {timeout}s {exc.stdout or ''}"
    return rc, out, A._last_json(out), project


def scratch_project(ctx, name, source="tests/projects/p2-probe"):
    """A fresh copy of a fixture project; its tsconfig is rewritten to find the clone's lib."""
    dest = ctx.clone / "build" / "_scratch" / name
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(ctx.clone / source, dest, ignore=shutil.ignore_patterns(".nova"))
    tsconfig = dest / "tsconfig.json"
    if tsconfig.exists():
        text = tsconfig.read_text(encoding="utf-8")
        text = re.sub(r'"extends":\s*"[^"]*"', '"extends": "%s"' % (ctx.clone / "lib" / "tsconfig.base.json").as_posix(), text)
        tsconfig.write_text(text, encoding="utf-8", newline="\n")
    return dest


def read_log(project):
    runs = sorted((project / ".nova" / "logs").glob("run-*.jsonl"), key=lambda p: p.stat().st_mtime)
    if not runs:
        return []
    records = []
    for line in runs[-1].read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("{"):
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return records


class Live:
    """A running engine process whose log can be polled while files change underneath it."""

    def __init__(self, ctx, project, args, config="dev"):
        self.project = project
        logs = project / ".nova" / "logs"
        self.before = set(logs.glob("run-*.jsonl")) if logs.exists() else set()
        self.proc = subprocess.Popen([str(exe(ctx, config)), "run", str(project), *args], stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, encoding="utf-8", errors="replace")

    def records(self):
        logs = self.project / ".nova" / "logs"
        runs = [p for p in logs.glob("run-*.jsonl") if p not in self.before] if logs.exists() else []
        if not runs:
            return []
        out = []
        for line in runs[0].read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("{"):
                try:
                    out.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
        return out

    def wait_for(self, predicate, timeout=20.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            for record in self.records():
                if predicate(record):
                    return record
            if self.proc.poll() is not None:
                for record in self.records():
                    if predicate(record):
                        return record
                return None
            time.sleep(0.02)
        return None

    def finish(self, timeout=60):
        try:
            out, _ = self.proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            out, _ = self.proc.communicate()
            return 124, None
        return self.proc.returncode, A._last_json(out)

    def stop(self):
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.communicate()


def probe(record):
    """Parses `probe r g b unix_ms scale` script log lines."""
    m = re.match(r"probe (\d+) (\d+) (\d+) (\d+) ([\d.]+)$", record.get("msg", "")) if record.get("cat") == "script" else None
    return None if not m else (int(m[1]), int(m[2]), int(m[3]), int(m[4]), float(m[5]))


def edit(path, pattern, replacement):
    text = path.read_text(encoding="utf-8")
    new, count = re.subn(pattern, replacement, text, count=1)
    assert count == 1, f"{pattern!r} not found in {path}"
    path.write_text(new, encoding="utf-8", newline="\n")
    return time.time() * 1000.0


# ---------------------------------------------------------------- P2-1, P2-2: examples

def check_compute(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, out, data, project = example_run(ctx, "01-compute-pattern", ["headless=1", "autoshot=30"])
    if rc != 0 or not data or not data.get("shots"):
        return FAIL, f"退出码 {rc}", out[-500:]
    png = decode_png(data["shots"][0])
    w, h = png[0], png[1]
    problems = []
    # red = x / width, green = y / height, blue = 0.25 + 0.5 * rings (64..191)
    for (x, y) in ((10, 10), (w - 11, 10), (10, h - 11), (w - 11, h - 11), (w // 2, h // 2), (w // 4, h * 3 // 4)):
        r, g, b, a = pixel(png, x, y)
        er, eg = (x + 0.5) / w * 255, (y + 0.5) / h * 255
        if abs(r - er) > 4 or abs(g - eg) > 4 or not (60 <= b <= 196) or a != 255:
            problems.append(f"({x},{y}) 得到 {(r, g, b, a)}，期望 r≈{er:.0f} g≈{eg:.0f} b∈[64,191]")
    if problems:
        return FAIL, "；".join(problems[:3]), ""
    return PASS, f"{w}x{h} 第 {data['frames']} 帧：6 个采样点的红/绿通道与计算着色器公式一致（±4），蓝通道在 [64,191]", \
        "计算着色器经 TS、V8、Slang、bindless 描述符写入存储纹理，再由内置 blit 呈现"


def check_mesh(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, out, data, project = example_run(ctx, "02-mesh-shader-triangle", ["headless=1", "autoshot=20"])
    if rc != 0 or not data or not data.get("shots"):
        return FAIL, f"退出码 {rc}", out[-500:]
    png = decode_png(data["shots"][0])
    w, h, channels, rows = png
    background = (13, 13, 20)
    if any(abs(pixel(png, x, y)[i] - background[i]) > 2 for (x, y) in ((3, 3), (w - 4, 3), (3, h - 4), (w - 4, h - 4)) for i in range(3)):
        return FAIL, f"背景色不是清除色 {background}", ""
    covered, red, green, blue = 0, 0, 0, 0
    for y in range(0, h, 2):
        row = rows[y]
        for x in range(0, w, 2):
            r, g, b = row[x * channels], row[x * channels + 1], row[x * channels + 2]
            if abs(r - 13) > 6 or abs(g - 13) > 6 or abs(b - 20) > 6:
                covered += 1
                red += r > 200 and g < 70 and b < 70
                green += g > 200 and r < 70 and b < 70
                blue += b > 200 and r < 70 and g < 70
    area = covered * 4  # sampled every second pixel in both directions
    # equilateral triangle of circumradius 0.6 in a 16:9 viewport covers about 6.6 % of the picture
    expected = 0.0659 * w * h
    if not (0.9 * expected <= area <= 1.1 * expected):
        return FAIL, f"三角形面积 {area} 像素，期望约 {expected:.0f}", ""
    if not (red and green and blue):
        return FAIL, f"三个顶点颜色缺失（红 {red}、绿 {green}、蓝 {blue}）", ""
    return PASS, f"三角形覆盖 {area} 像素（期望约 {expected:.0f}），三个顶点的红、绿、蓝区域都存在，背景为清除色", \
        "网格着色器管线（无顶点缓冲）；GBV 下零错误见 P2-11"


# ---------------------------------------------------------------- P2-3, P2-4: hot reload

def check_ts_reload(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = scratch_project(ctx, "hot-ts")
    live = Live(ctx, project, ["headless=1", "fps=60", "frames=1500", "validation=0"])
    try:
        first = live.wait_for(lambda r: probe(r) is not None, 30)
        if not first:
            return FAIL, "引擎没有输出 probe 行", str(live.records()[-3:])
        log_latencies, e2e, source = [], [], project / "src" / "main.ts"
        scales = [0.5, 1.0, 0.25, 1.0, 0.75, 1.0, 0.5, 1.0, 0.25, 0.75]
        for scale in scales:
            t0 = edit(source, r"const SCALE = [\d.]+;", f"const SCALE = {scale};")
            done = live.wait_for(lambda r: "hot reload complete" in r.get("msg", "") and r.get("data", {}).get("unix_ms", 0) >= t0, 15)
            hit = live.wait_for(lambda r: probe(r) and probe(r)[4] == scale and probe(r)[3] >= t0, 15)
            if not done or not hit:
                return FAIL, f"修改 SCALE={scale} 后没有完成热重载或没有出现新画面", str(log_latencies)
            log_latencies.append(done["data"]["unix_ms"] - t0)
            e2e.append(probe(hit)[3] - t0)
            time.sleep(0.5)
        median = statistics.median(e2e)
        status = PASS if median <= 1000 else FAIL
        return status, f"从保存到画面中出现新结果（脚本回读 GPU 像素的时间戳）：中位数 {median:.0f} ms（10 次，最大 {max(e2e):.0f} ms）",             f"其中到新脚本开始运行（热重载日志时间戳）中位数 {statistics.median(log_latencies):.0f} ms、最大 {max(log_latencies):.0f} ms；重新打包用 esbuild 子进程"
    finally:
        live.stop()


def check_shader_reload(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = scratch_project(ctx, "hot-shader")
    shader = project / "shaders" / "probe.slang"
    live = Live(ctx, project, ["headless=1", "fps=60", "frames=1500", "validation=0"])
    try:
        if not live.wait_for(lambda r: probe(r) is not None, 30):
            return FAIL, "引擎没有输出 probe 行", ""
        latencies, e2e = [], []
        colors = [(0.9, 0.1, 0.2), (0.1, 0.8, 0.3), (0.5, 0.5, 0.9), (0.9, 0.9, 0.1), (0.3, 0.2, 0.7)] * 2
        expected_last = None
        for (cr, cg, cb) in colors:
            t0 = edit(shader, r"kColor = float3\([^)]*\);", f"kColor = float3({cr}, {cg}, {cb});")
            want = tuple(round(v * 255) for v in (cr, cg, cb))
            expected_last = want
            done = live.wait_for(lambda r: r.get("cat") == "shader" and "reloaded" in r.get("msg", "") and r.get("data", {}).get("unix_ms", 0) >= t0, 15)
            hit = live.wait_for(lambda r: probe(r) and all(abs(probe(r)[i] - want[i]) <= 1 for i in range(3)) and probe(r)[3] >= t0, 15)
            if not done or not hit:
                return FAIL, f"修改着色器颜色为 {want} 后没有完成重新编译或没有出现新画面", str(latencies)
            latencies.append(done["data"]["unix_ms"] - t0)
            e2e.append(probe(hit)[3] - t0)
            time.sleep(0.4)
        median = statistics.median(e2e)
        # compile error: the old shader keeps running and the log names file and line
        t_err = edit(shader, r"kColor = float3\([^)]*\);", "kColor = float3(0.2, 0.4, undefinedName);")
        record = live.wait_for(lambda r: r.get("code") == "NV-SHADER-0001", 10)
        time.sleep(0.6)
        after = [probe(r) for r in live.records() if probe(r) and probe(r)[3] > t_err + 300]
        if not record:
            return FAIL, "故意写入编译错误后日志没有 NV-SHADER-0001", ""
        located = re.search(r"probe\.slang:2:", record.get("msg", "") + record.get("src", ""))
        kept = bool(after) and all(all(abs(p[i] - expected_last[i]) <= 1 for i in range(3)) for p in after)
        if not located or not kept:
            return FAIL, f"日志含文件和行号={bool(located)}；旧着色器继续工作={kept}（错误后 {len(after)} 次回读）", record.get("msg", "")[:300]
        # and the fix is picked up again
        edit(shader, r"kColor = float3\([^)]*\);", "kColor = float3(0.2, 0.4, 0.6);")
        fixed = live.wait_for(lambda r: probe(r) and (probe(r)[0], probe(r)[1], probe(r)[2]) == (51, 102, 153), 10)
        status = PASS if median <= 1000 and fixed else FAIL
        return status, f"着色器保存到画面中出现新结果中位数 {median:.0f} ms（10 次，最大 {max(e2e):.0f} ms）；编译错误后旧着色器继续 {len(after)} 次回读不变，日志含 probe.slang 第 2 行；修复后恢复", \
            f"其中重新编译并替换流水线（日志时间戳）中位数 {statistics.median(latencies):.0f} ms、最大 {max(latencies):.0f} ms；Slang 重新编译 + DXIL 流水线重建（Gpu::shadersChanged）"
    finally:
        live.stop()


# ---------------------------------------------------------------- P2-5: nova check

def check_type_error(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    good = scratch_project(ctx, "check-good", "examples/01-compute-pattern")
    rc, out, data = A._nova(ctx.clone, "check", str(good))
    if rc != 0:
        return FAIL, f"正常项目 nova check 退出码 {rc}", out[-500:]
    bad = scratch_project(ctx, "check-bad", "examples/01-compute-pattern")
    edit(bad / "src" / "main.ts", r"width: 1280,", 'width: "wide",')
    rc, out, data = A._nova(ctx.clone, "check", str(bad))
    diags = (data or {}).get("diagnostics", [])
    hit = next((d for d in diags if d["file"].endswith("src/main.ts") and d["line"] == 6), None)
    if rc != 1 or not hit:
        return FAIL, f"退出码 {rc}，诊断 {diags[:2]}", out[-400:]
    return PASS, f"退出码 1，输出 {Path(hit['file']).name}:{hit['line']}:{hit['column']} {hit['code']}", "tsc 来自便携 TypeScript（nova fetch 下载）"


# ---------------------------------------------------------------- P2-6, P2-7: errors

THROWING_MAIN = """import { onFrame, time } from "nova";

let value = 0;
onFrame(() => {
    value += 1;
    if (time.frame === 5) {
        throw new Error("deliberate failure");
    }
    if (time.frame % 10 === 0) console.info(`alive ${value}`);
});
"""


def check_error_src(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = scratch_project(ctx, "err-src")
    (project / "src" / "main.ts").write_text(THROWING_MAIN, encoding="utf-8", newline="\n")
    rc, out, data, = (lambda p: (p.returncode, p.stdout, A._last_json(p.stdout)))(
        subprocess.run([str(exe(ctx)), "run", str(project), "headless=1", "frames=20", "validation=0"], capture_output=True,
                       encoding="utf-8", errors="replace", timeout=TIMEOUT))
    record = next((r for r in read_log(project) if r.get("lvl") == "error" and "deliberate failure" in r.get("msg", "")), None)
    if not record:
        return FAIL, f"日志中没有该异常（退出码 {rc}）", out[-300:]
    src = record.get("src", "")
    if not re.search(r"src/main\.ts:7:\d+$", src):
        return FAIL, f"src 字段为 {src!r}，期望 src/main.ts 第 7 行", ""
    return PASS, f"src = {Path(src).name if '/' not in src else src.split('/')[-2] + '/' + src.split('/')[-1]}（throw 在第 7 行）", "经 source map 从打包后的 JS 位置映射回 TS"


def check_error_recovery(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = scratch_project(ctx, "err-recover")
    main_ts = project / "src" / "main.ts"
    main_ts.write_text(THROWING_MAIN, encoding="utf-8", newline="\n")
    live = Live(ctx, project, ["headless=1", "fps=30", "frames=150", "validation=0"])
    try:
        failed = live.wait_for(lambda r: r.get("lvl") == "error" and "deliberate failure" in r.get("msg", ""), 20)
        if not failed:
            return FAIL, "没有观察到脚本异常", ""
        time.sleep(0.5)
        alive_before = len([r for r in live.records() if r.get("msg", "").startswith("alive")])
        main_ts.write_text(THROWING_MAIN.replace("throw new Error", "console.info"), encoding="utf-8", newline="\n")
        recovered = live.wait_for(lambda r: "hot reload complete" in r.get("msg", ""), 20)
        later = live.wait_for(lambda r: r.get("msg", "").startswith("alive") and r.get("t", 0) > recovered.get("t", 0), 20) if recovered else None
        rc, data = live.finish()
    finally:
        live.stop()
    faulted = (data or {}).get("script", {}).get("faulted")
    if not recovered or not later or rc != 0 or faulted:
        return FAIL, f"恢复={bool(recovered)}，恢复后回调继续={bool(later)}，退出码 {rc}，faulted={faulted}", ""
    return PASS, f"异常后引擎继续运行（150 帧正常退出，退出码 0）；保存修复后自动热重载并恢复回调（异常前 {alive_before} 次，之后继续输出）", \
        "回调在异常后暂停，直到下一次成功重载"


# ---------------------------------------------------------------- P2-8: handles

HANDLE_MAIN = """import { TextureUsage, createTexture, onFrame, time } from "nova";

function leak() {
    createTexture({ width: 4, height: 4, usage: TextureUsage.Sampled, name: "leaky" });
}
leak();
const gone = createTexture({ width: 4, height: 4, usage: TextureUsage.Sampled, name: "gone" });
gone.dispose();
onFrame(() => {
    if (time.frame === 2) gc();
    if (time.frame === 5) gone.clear([0, 0, 0, 1]);
});
"""


def check_handles(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = scratch_project(ctx, "handles")
    (project / "src" / "main.ts").write_text(HANDLE_MAIN, encoding="utf-8", newline="\n")
    subprocess.run([str(exe(ctx)), "run", str(project), "headless=1", "frames=20", "validation=0"], capture_output=True,
                   encoding="utf-8", errors="replace", timeout=TIMEOUT)
    records = read_log(project)
    handle = next((r for r in records if r.get("code") == "NV-HANDLE-0001"), None)
    leak = next((r for r in records if r.get("code") == "NV-LEAK-0001"), None)
    problems = []
    if not handle:
        problems.append("没有 NV-HANDLE-0001")
    elif not re.search(r"created at .*src/main\.ts:7:", handle.get("msg", "")):
        problems.append(f"NV-HANDLE-0001 没有创建位置：{handle.get('msg', '')[:160]}")
    if not leak:
        problems.append("没有 NV-LEAK-0001")
    elif not re.search(r"src/main\.ts:4:", leak.get("src", "")) or "leaky" not in leak.get("msg", ""):
        problems.append(f"NV-LEAK-0001 内容不对：{leak.get('msg', '')} / {leak.get('src', '')}")
    if problems:
        return FAIL, "；".join(problems), ""
    return PASS, "dispose() 后使用 → NV-HANDLE-0001，消息含创建位置 src/main.ts:7；丢弃未 dispose 的纹理并 GC → NV-LEAK-0001（src 为创建位置 main.ts:4）", \
        "泄漏检测依赖 FinalizationRegistry，由宿主每帧泵送 V8 平台任务触发"


# ---------------------------------------------------------------- P2-9: bindings

def check_bindings_lint(ctx):
    if not ctx.ensure_clone():
        return FAIL, "git clone 失败", ""
    header = ctx.clone / "engine" / "script" / "api" / "gpu_api.h"
    original = header.read_text(encoding="utf-8")
    try:
        rc0, out0, data0 = A._nova(ctx.clone, "lint")
        header.write_text(original.replace("bool gpuValid(uint64_t id);", "bool gpuValid(uint64_t handleId);"), encoding="utf-8", newline="\n")
        rc, out, data = A._nova(ctx.clone, "lint")
    finally:
        header.write_text(original, encoding="utf-8", newline="\n")
    rules = [f["rule"] for f in (data or {}).get("findings", [])]
    if rc0 != 0:
        return FAIL, f"未改动时 lint 就失败了（退出码 {rc0}）", out0[-400:]
    if rc != 2 or "bindings" not in rules:
        return FAIL, f"改动注解后 lint 退出码 {rc}，规则 {rules}", out[-400:]
    return PASS, "修改 C++ 声明（参数名）但不重新生成绑定 → `nova lint` 退出码 2，规则 bindings；还原后恢复通过", "tools/bindgen/bindgen.py --check"


# ---------------------------------------------------------------- P2-10: debugger

DEBUG_MAIN = """import { onFrame } from "nova";

let counter = 0;
onFrame(() => {
    counter += 1;
    const doubled = counter * 2; // breakpoint target
    if (counter % 60 === 0) console.info("tick", doubled);
});
"""


def check_inspector(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from . import cdp
    project = scratch_project(ctx, "inspector")
    (project / "src" / "main.ts").write_text(DEBUG_MAIN, encoding="utf-8", newline="\n")
    live = Live(ctx, project, ["headless=1", "fps=30", "frames=200", "inspect=9229", "validation=0"])
    session = None
    try:
        session = cdp.Session(9229, timeout=30)
        session.call("Runtime.enable")
        session.call("Debugger.enable")
        source_map = cdp.read_map(project / ".nova" / "cache")
        position = source_map.generated_for("src/main.ts", 5)  # 0-based: the `const doubled` line is line 6
        if not position:
            return FAIL, "source map 中找不到 src/main.ts 第 6 行", ""
        session.call("Debugger.setBreakpointByUrl", {"lineNumber": position[0], "columnNumber": 0, "urlRegex": r".*main\.js$"})
        paused = session.wait_event("Debugger.paused", 20)
        frame = paused["params"]["callFrames"][0]
        original = source_map.original_for(frame["location"]["lineNumber"], frame["location"]["columnNumber"])
        value = session.call("Debugger.evaluateOnCallFrame", {"callFrameId": frame["callFrameId"], "expression": "counter"})
        session.call("Debugger.resume")
        session.call("Debugger.disable")
        session.close()
        session = None
        rc, data = live.finish()
    except (ConnectionError, TimeoutError, RuntimeError, OSError) as exc:
        return FAIL, f"调试会话失败：{exc}", ""
    finally:
        if session:
            session.close()
        live.stop()
    if not original or not original[0].endswith("src/main.ts") or original[1] != 5:
        return FAIL, f"断点暂停位置映射为 {original}，期望 src/main.ts 第 6 行", ""
    if rc != 0:
        return FAIL, f"继续运行后引擎退出码 {rc}", ""
    return PASS, f"CDP 客户端附加 127.0.0.1:9229，在 src/main.ts 第 6 行设置断点并命中（暂停时 counter = {value['result'].get('value')}），继续后引擎正常退出", \
        "已用 Chrome DevTools 协议完整验证（source map 解析、断点、求值、继续）；未用 VS Code 界面实测，配置见 docs/architecture/script.md"


# ---------------------------------------------------------------- P2-11 / P2-12: validation and unit tests

def check_validation(ctx):
    ok, err = need_build(ctx, "debug")
    if err:
        return err
    notes = []
    for name in ("01-compute-pattern", "02-mesh-shader-triangle", "03-hot-reload"):
        rc, out, data, project = example_run(ctx, name, ["headless=1", "frames=60", "validation=gbv"], config="debug")
        v = (data or {}).get("validation", {})
        if rc != 0 or not v.get("enabled") or v.get("errors") != 0 or v.get("live_objects") != 0 or (data or {}).get("script", {}).get("faulted"):
            return FAIL, f"{name}: 退出码 {rc}，validation={v}", out[-400:]
        notes.append(name)
    return PASS, "三个示例在 Debug + GPU-based validation 下各运行 60 帧：0 条验证错误、0 个存活对象、脚本无异常", "、".join(notes)


def check_unit_tests(ctx):
    ok, err = need_build(ctx, "debug")
    if err:
        return err
    rc, out = A.run([str(ctx.clone / "build" / "debug" / "bin" / "nova_tests.exe")], cwd=ctx.clone, timeout=600)
    tail = [l for l in out.splitlines() if "test cases" in l or "assertions" in l]
    if rc != 0:
        return FAIL, f"退出码 {rc}", out[-600:]
    return PASS, "；".join(t.replace("[doctest] ", "") for t in tail), "含 V8 宿主、source map、Slang 编译、GPU 层、选项解析"


# ---------------------------------------------------------------- G5: public API documentation

EXPORT_RE = re.compile(r"^export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|const|interface|type|enum)\s+(\w+)", re.MULTILINE)


def check_api_docs(ctx):
    """Every exported declaration of lib/nova has a JSDoc comment; every example has a README line in its header."""
    missing = []
    total = 0
    for path in sorted((Path(ctx.clone) / "lib" / "nova").glob("*.ts")):
        if path.name.endswith(".d.ts"):
            continue
        text = path.read_text(encoding="utf-8")
        for m in EXPORT_RE.finditer(text):
            total += 1
            before = text[:m.start()].rstrip()
            if not before.endswith("*/"):
                missing.append(f"{path.name}: {m[2]}")
    examples = [p for p in (Path(ctx.clone) / "examples").iterdir() if p.is_dir() and (p / "src" / "main.ts").exists()]
    undocumented = [p.name for p in examples if not (p / "src" / "main.ts").read_text(encoding="utf-8").lstrip().startswith("//")]
    if missing or undocumented:
        return FAIL, f"{len(missing)} 个导出缺 JSDoc、{len(undocumented)} 个示例缺说明", "；".join((missing + undocumented)[:8])
    return PASS, f"lib/nova 的 {total} 个导出声明全部有 JSDoc；{len(examples)} 个示例都有开头说明，且作为验收项（P2-1/2/3）运行", ""


def p2_checks(ctx):
    yield ("P2-1", "compute 示例", "`01-compute-pattern` 的截图与预期图案一致（像素检查）", lambda: check_compute(ctx))
    yield ("P2-2", "网格着色器", "`02-mesh-shader-triangle` 截图正确", lambda: check_mesh(ctx))
    yield ("P2-3", "TS 热重载", "修改 TS 后，从文件保存到新画面 ≤ 1 秒（10 次取中位数）", lambda: check_ts_reload(ctx))
    yield ("P2-4", "Slang 热重载", "修改着色器后 ≤ 1 秒；编译错误时旧着色器继续工作，日志含 Slang 文件和行号", lambda: check_shader_reload(ctx))
    yield ("P2-5", "类型检查", "故意写错类型，`nova check` 退出码为 1，输出 TS 文件和行号", lambda: check_type_error(ctx))
    yield ("P2-6", "错误栈", "运行时异常的日志中，`src` 字段指向正确的 TS 行", lambda: check_error_src(ctx))
    yield ("P2-7", "脚本出错不退出", "未捕获异常后引擎继续运行；修复代码后自动恢复", lambda: check_error_recovery(ctx))
    yield ("P2-8", "句柄安全", "`dispose()` 后使用抛 `NV-HANDLE-0001` 并带创建位置；丢弃未 `dispose()` 的对象出现 `NV-LEAK-0001`", lambda: check_handles(ctx))
    yield ("P2-9", "绑定一致性", "修改 C++ 注解但不重新生成绑定时 `nova lint` 失败", lambda: check_bindings_lint(ctx))
    yield ("P2-10", "调试器", "`inspect=9229` 时调试器能附加并命中 TS 断点", lambda: check_inspector(ctx))
    yield ("P2-11", "示例零验证错误", "三个示例在 Debug + GPU-based validation 下零错误、零存活对象", lambda: check_validation(ctx))
    yield ("P2-12", "单元测试", "nova_tests 全部通过（含脚本宿主与 GPU 层测试）", lambda: check_unit_tests(ctx))
