"""P1 acceptance checks (PLAN section 12.4): runtime core and graphics device.

Every check runs the engine built from the clean clone, never the working tree.
"""
import json
import struct
import subprocess
import time
import zlib
from pathlib import Path

from . import cmd_accept as A

PASS, FAIL = A.PASS, A.FAIL
EXPECTED_CLEAR = (51, 102, 204, 255)  # examples/00-clear: debug.clearColor [0.2, 0.4, 0.8, 1] in 8-bit sRGB-agnostic UNORM
TIMEOUT = 90  # seconds; a modal dialog would block forever and trip this


def decode_png(path):
    """Minimal 8-bit RGBA/RGB non-interlaced PNG decoder. Returns (width, height, channels, rows)."""
    data = Path(path).read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    pos, idat, header = 8, b"", None
    while pos < len(data):
        length, kind = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + length]
        if kind == b"IHDR":
            header = struct.unpack(">IIBBBBB", body)
        elif kind == b"IDAT":
            idat += body
        pos += 12 + length
    width, height, depth, color, _, _, interlace = header
    assert depth == 8 and interlace == 0 and color in (2, 6), f"unsupported PNG layout {header}"
    channels = 4 if color == 6 else 3
    raw = zlib.decompress(idat)
    stride = width * channels
    rows, prev = [], bytearray(stride)
    for y in range(height):
        ft = raw[y * (stride + 1)]
        line = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = line[i - channels] if i >= channels else 0
            b = prev[i]
            c = prev[i - channels] if i >= channels else 0
            if ft == 1:
                line[i] = (line[i] + a) & 255
            elif ft == 2:
                line[i] = (line[i] + b) & 255
            elif ft == 3:
                line[i] = (line[i] + ((a + b) >> 1)) & 255
            elif ft == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pred = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                line[i] = (line[i] + pred) & 255
        rows.append(line)
        prev = line
    return width, height, channels, rows


def pixel(png, x, y):
    width, height, channels, rows = png
    px = tuple(rows[y][x * channels:(x + 1) * channels])
    return px + (255,) if channels == 3 else px


def engine(ctx, config, project_args, timeout=TIMEOUT):
    """Run the cloned engine. Returns (exit code, stdout, last-JSON, project dir)."""
    exe = ctx.clone / "build" / config / "bin" / "nova.exe"
    project = ctx.clone / "examples" / "00-clear"
    started = time.time()
    try:
        proc = subprocess.run([str(exe), "run", str(project), *project_args], capture_output=True, encoding="utf-8",
                              errors="replace", timeout=timeout)
        rc, out = proc.returncode, proc.stdout
    except subprocess.TimeoutExpired as exc:
        rc, out = 124, f"timeout after {timeout}s (a dialog or a hang?) {exc.stdout or ''}"
    return rc, out, A._last_json(out), project, time.time() - started


def log_lines(project):
    path = project / ".nova" / "logs" / "latest.jsonl"
    if not path.exists():
        return None
    return path.read_text(encoding="utf-8", errors="replace").splitlines()


def need_build(ctx, config):
    if not ctx.ensure_clone():
        return None, (FAIL, "git clone 失败", "")
    rc, _, out = A.build_config(ctx, config)
    if rc != 0:
        return None, (FAIL, f"{config} 构建失败", out[-600:])
    return True, None


def check_screenshot(ctx, headless):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    args = ["autoshot=10"] + (["headless=1"] if headless else [])
    rc, out, data, project, _ = engine(ctx, "dev", args)
    if rc != 0 or not data or not data.get("shots"):
        return FAIL, f"退出码 {rc}", out[-500:]
    png = decode_png(data["shots"][0])
    w, h = png[0], png[1]
    corners = [pixel(png, 0, 0), pixel(png, w // 2, h // 2), pixel(png, w - 1, h - 1)]
    if any(c != EXPECTED_CLEAR for c in corners):
        return FAIL, f"像素 {corners}，期望 {EXPECTED_CLEAR}", ""
    mode = "无头" if headless else "窗口"
    return PASS, f"{mode}，{w}x{h}，第 {data['frames']} 帧截图，三点像素均为 {EXPECTED_CLEAR}", f"adapter={data['adapter']}"


def check_adapter(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, out, data, project, _ = engine(ctx, "dev", ["autoshot=2", "headless=1"])
    if rc != 0 or "5070 Ti" not in (data or {}).get("adapter", ""):
        return FAIL, f"默认适配器 {(data or {}).get('adapter')}（退出码 {rc}）", out[-400:]
    lines = log_lines(project) or []
    logged = any("5070 Ti" in json.loads(l).get("msg", "") for l in lines if l.startswith("{"))
    rc2, out2, data2, _, _ = engine(ctx, "dev", ["autoshot=2", "headless=1", "adapter=integrated"])
    refused = rc2 == 4 and (data2 or {}).get("error") == "NV-ENV-0001"
    listing = A.run([str(ctx.clone / "build" / "dev" / "bin" / "nova_gpu_probe.exe")])[1]
    if not logged or not refused:
        return FAIL, f"日志记录独显={logged}；核显被拒绝（退出码 4 + NV-ENV-0001）={refused}", out2[-400:]
    return PASS, "默认选中 RTX 5070 Ti 并写入日志；adapter=integrated 以退出码 4 + NV-ENV-0001 拒绝（核显不满足 §2.2，见 ADR 0002）", \
        "非 NVIDIA 硬件上的真实渲染待设备（ADR 0002）"


INJECTIONS = [("assert", "断言"), ("d3d-error", "D3D 错误"), ("sdl-error", "SDL 错误"),
              ("access-violation", "访问违例"), ("abort", "abort"), ("terminate", "未捕获异常/terminate"),
              ("fatal", "fatal")]


def check_no_dialog(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    problems, notes = [], []
    for kind, label in INJECTIONS:
        rc, out, data, project, secs = engine(ctx, "dev", ["autoshot=5", "headless=1", f"inject={kind}", "validation=0"])
        lines = log_lines(project) or []
        errors = [json.loads(l) for l in lines if l.startswith("{") and json.loads(l).get("lvl") in ("error", "fatal")]
        crash_dir = project / ".nova" / "crash"
        reports = list(crash_dir.glob("crash-*.txt")) if crash_dir.exists() else []
        if rc in (0, 124) or not errors:
            problems.append(f"{label}: 退出码 {rc}，日志错误条数 {len(errors)}")
        elif kind in ("access-violation", "abort", "terminate", "assert", "fatal") and not reports:
            problems.append(f"{label}: 没有崩溃报告")
        notes.append(f"{label}→{rc}")
    if problems:
        return FAIL, "；".join(problems), ""
    return PASS, f"{len(INJECTIONS)} 种注入均写入日志并以非零码退出，90 秒超时内全部结束（无对话框）", "退出码：" + "，".join(notes)


def check_device_lost(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    crash = ctx.clone / "examples" / "00-clear" / ".nova" / "crash"
    for old in crash.glob("dred-*.txt") if crash.exists() else []:
        old.unlink()
    rc, out, data, project, _ = engine(ctx, "dev", ["frames=30", "headless=1", "inject=device-removed", "validation=0"])
    reports = sorted(crash.glob("dred-*.txt")) if crash.exists() else []
    if rc == 0 or rc == 124 or not reports:
        return FAIL, f"退出码 {rc}，DRED 报告 {len(reports)} 份", out[-400:]
    text = reports[-1].read_text(encoding="utf-8", errors="replace")
    if "DRED" not in text and "removed" not in text.lower():
        return FAIL, "报告内容不含设备移除信息", text[:300]
    return PASS, f"退出码 {rc}，生成文字报告 {reports[-1].name}（{len(text)} 字节）", "使用 DRED（ADR 0003）"


def check_clean_exit(ctx):
    ok, err = need_build(ctx, "debug")
    if err:
        return err
    results = []
    for label, args in (("无头", ["frames=30", "headless=1", "validation=1"]), ("窗口", ["frames=30", "validation=1"])):
        rc, out, data, project, _ = engine(ctx, "debug", args)
        results.append((label, rc, data, out))
    for label, rc, data, out in results:
        if rc == 4:
            return FAIL, "Debug 调试层不可用，无法验证", ((data or {}).get("message", "") + " 环境需要安装 Windows 可选功能 Graphics Tools。")
        v = (data or {}).get("validation", {})
        if rc != 0 or not v.get("enabled") or not v.get("audited") or v.get("errors") != 0 or v.get("live_objects") != 0:
            return FAIL, f"{label}: 退出码 {rc}，validation={v}", out[-400:]
    return PASS, "Debug 配置、调试层启用：无头与窗口运行均为 0 条错误、0 个存活对象（退出审计已执行）", ""


def check_gbv(ctx):
    ok, err = need_build(ctx, "debug")
    if err:
        return err
    rc, out, data, project, _ = engine(ctx, "debug", ["frames=10", "headless=1", "validation=gbv"])
    if rc == 4:
        return FAIL, "调试层不可用，无法验证 GPU 验证", (data or {}).get("message", "")
    v = (data or {}).get("validation", {})
    if rc != 0 or v.get("errors") != 0:
        return FAIL, f"退出码 {rc}，validation={v}", out[-400:]
    return PASS, "GPU-based validation 下 10 帧 0 条错误", ""


def check_startup(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    values = []
    for _ in range(5):
        rc, out, data, project, _ = engine(ctx, "dev", ["autoshot=1", "headless=1"])
        if rc != 0 or not data:
            return FAIL, f"退出码 {rc}", out[-300:]
        values.append(data["startup_ms"])
    values.sort()
    median = values[len(values) // 2]
    status = PASS if median <= 1000 else FAIL
    return status, f"启动到第一帧中位数 {median:.0f} ms（5 次：{values}）", "Dev 配置，含适配器探测与 D3D12 设备创建"


def check_log_format(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    total, problems = 0, []
    for label, args in (("正常运行", ["autoshot=3", "headless=1"]), ("错误注入", ["autoshot=3", "headless=1", "inject=d3d-error", "validation=0"]),
                        ("核显拒绝", ["autoshot=3", "headless=1", "adapter=integrated"])):
        rc, out, data, project, _ = engine(ctx, "dev", args)
        lines = log_lines(project)
        if not lines:
            problems.append(f"{label}: 没有日志")
            continue
        for n, line in enumerate(lines, 1):
            total += 1
            try:
                j = json.loads(line)
            except json.JSONDecodeError:
                problems.append(f"{label} 第 {n} 行不是 JSON")
                continue
            for key in ("t", "f", "lvl", "cat", "msg"):
                if key not in j:
                    problems.append(f"{label} 第 {n} 行缺少 {key}")
            if j.get("lvl") in ("warn", "error", "fatal") and not (j.get("code", "").startswith("NV-") and j.get("hint")):
                problems.append(f"{label} 第 {n} 行 {j.get('lvl')} 缺少 code/hint")
    if problems:
        return FAIL, f"{len(problems)} 个问题", "；".join(problems[:6])
    return PASS, f"3 次运行共 {total} 行日志，全部是合法 JSON 且字段符合 §8.2", ""


def check_unit_tests(ctx):
    ok, err = need_build(ctx, "debug")
    if err:
        return err
    exe = ctx.clone / "build" / "debug" / "bin" / "nova_tests.exe"
    rc, out = A.run([str(exe)], cwd=ctx.clone, timeout=300)
    tail = [l for l in out.splitlines() if "test cases" in l or "assertions" in l]
    if rc != 0:
        return FAIL, f"退出码 {rc}", out[-600:]
    return PASS, "；".join(t.replace("[doctest] ", "") for t in tail), ""


def check_prior_phases(ctx):
    """G2: the suites of every earlier phase must still pass."""
    failures = []
    suites = [("P0", lambda: A.p0_checks(ctx))]
    if ctx.number >= 2:
        suites.append(("P1", lambda: p1_checks(ctx)))
    if ctx.number >= 3:
        from . import accept_p2
        suites.append(("P2", lambda: accept_p2.p2_checks(ctx)))
    if ctx.number >= 4:
        from . import accept_p3
        suites.append(("P3", lambda: accept_p3.p3_checks(ctx)))
    for label, checks in suites:
        for check in checks():
            status, measured, detail = check[-1]()
            if status == FAIL:
                failures.append(f"{check[0]}: {measured}")
    if failures:
        return FAIL, "；".join(failures), ""
    return PASS, "、".join(label for label, _ in suites) + " 的全部验收项重新运行通过", ""


def p1_checks(ctx):
    yield ("P1-1", "截图", "`nova run examples/00-clear autoshot=10` 生成 PNG，像素颜色与预期一致", lambda: check_screenshot(ctx, False))
    yield ("P1-2", "无头模式", "`headless=1` 在没有窗口的情况下完成同样的截图", lambda: check_screenshot(ctx, True))
    yield ("P1-3", "独显选择", "日志记录适配器是 RTX 5070 Ti；adapter=integrated 按 ADR 0002 拒绝", lambda: check_adapter(ctx))
    yield ("P1-4", "不弹窗", "断言、D3D 错误、SDL 错误等均写入日志，非零退出，无对话框", lambda: check_no_dialog(ctx))
    yield ("P1-5", "设备丢失", "设备移除生成 DRED 文字报告", lambda: check_device_lost(ctx))
    yield ("P1-6", "干净退出", "Debug 配置下调试层零错误，退出时零存活对象", lambda: check_clean_exit(ctx))
    yield ("P1-6b", "GPU 验证", "validation=gbv 下零错误", lambda: check_gbv(ctx))
    yield ("P1-7", "启动速度", "从启动到第一帧 ≤ 1 秒", lambda: check_startup(ctx))
    yield ("P1-8", "日志格式", "每一行都是合法 JSON 并符合 §8.2", lambda: check_log_format(ctx))
    yield ("P1-9", "单元测试", "nova_tests（日志、Result、句柄、图像输出、选项、适配器选择）全部通过", lambda: check_unit_tests(ctx))
