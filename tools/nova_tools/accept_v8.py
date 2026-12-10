"""Flight replay, camera-sequence output and same-camera reference for V8."""
import json
from pathlib import Path
import statistics
import tempfile

from .common import REPO
from .engine_run import flip_compare, run_engine
from .look_acceptance import LookAcceptance, nova


def main():
    suite = LookAcceptance("V8", "电影模式和流送")
    if not suite.revision:
        return suite.dirty()
    flight = REPO / "bench/scenes/v8-flight"
    cinema = REPO / "bench/scenes/v8-cinema"
    flight_args = ["headless=1", "hot=0", "ctl=0", "seed=1", "res=640x360", "frames=241"]
    flight_ms = {"no-lookahead": [], "fly": []}
    clean = {view: True for view in flight_ms}
    for repetition in range(3):
        for view in (tuple(flight_ms) if repetition % 2 == 0 else tuple(reversed(flight_ms))):
            code, result, _ = run_engine(flight, [*flight_args, f"view={view}"])
            ok = (code == 0 and result and result.get("script", {}).get("faulted") is False and result.get("frames") == 241)
            clean[view] = clean[view] and bool(ok)
            if ok:
                flight_ms[view].append(result["perf"]["frame_ms_p99"])
    suite.check("18 km 快速穿越分页覆盖", clean["fly"], "每次 241 帧，三次路径逐帧断言视域走廊所需页已加载。")
    old = statistics.median(flight_ms["no-lookahead"]) if clean["no-lookahead"] else None
    new = statistics.median(flight_ms["fly"]) if clean["fly"] else None
    suite.check("穿越帧时间 p99", new is not None and old is not None and new <= old,
                f"预测有/无的 p99 中位数 {new}/{old} ms；预测样本 {flight_ms['fly']}，关闭预测样本 {flight_ms['no-lookahead']}。")
    code, capture, _ = run_engine(flight, [*flight_args, "view=fly", "shots=1:241:24"])
    contact = Path(capture["contact"]) if capture and capture.get("contact") else None
    suite.check("穿越回看素材", code == 0 and contact is not None and contact.is_file() and capture["script"]["faulted"] is False,
                "固定轨迹输出 11 个等间隔机位的接触表；分页覆盖与抽样不替代完整可见弹出审查。")
    suite.check("无可见弹出", False, "未取得逐帧独立审查；走廊覆盖不排除 GPU cull、材质和边界闪动。")

    output = cinema / ".nova"
    output.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="accept-v8-", dir=output) as tmp:
        photo = Path(tmp) / "photo"
        movie = Path(tmp) / "movie"
        code, still = nova("cinema", cinema, "--out", photo, "--start", ".5", "--spp", "256", "--spf", "8", "--res", "320x180")
        code_m, sequence = nova("cinema", cinema, "--out", movie, "--start", ".45", "--frames", "4", "--fps", "24", "--video",
                                "--spp", "128", "--spf", "8", "--res", "320x180")
        manifest = json.loads((movie / "cinema.json").read_text(encoding="utf-8")) if code_m == 0 else {"frames": []}
        frames = manifest["frames"]
        distinct = len({frame["sha256"] for frame in frames})
        suite.check("照片与固定时间成片", code == 0 and still.get("frames") == 1 and code_m == 0 and distinct == 4 and (movie / "video.mp4").is_file(),
                    f"照片/视频退出 {code}/{code_m}，四个固定时刻的不同 PNG 哈希数 {distinct}。照片 256 spp，视频 128 spp。")
        if code == 0:
            (output / "accept-photo.png").write_bytes((photo / "frame-0001.png").read_bytes())
        if code_m == 0:
            (output / "accept-sequence.mp4").write_bytes((movie / "video.mp4").read_bytes())
        pair = {}
        for view in ("reference", "pinhole"):
            rc, snap, _ = run_engine(cinema, ["headless=1", "hot=0", "ctl=0", "seed=1", "mode=reference", "autoshot=2",
                                             "res=320x180", "spp=256", "spf=8", f"view={view}"])
            if rc == 0 and snap and snap["script"]["faulted"] is False and snap["shots"]:
                target = output / f"accept-{view}.png"
                target.write_bytes(Path(snap["shots"][0]).read_bytes())
                pair[view] = target
        flip = flip_compare(pair["reference"], pair["pinhole"]) if len(pair) == 2 else {}
        film_flip = flip_compare(pair["reference"], photo / "frame-0001.png") if len(pair) == 2 and code == 0 else {}
        suite.check("同机位针孔参考一致性", flip.get("mean") == 0,
                    f"相同相机、曝光、种子和 256 spp：关闭电影光学 FLIP {flip.get('mean')}，打开景深与快门 FLIP {film_flip.get('mean')}。指标只作技术诊断。")
    suite.check("电影与参考一致性盲评", False, "尚无独立匿名评审的电影光学与参考图配对评分。")
    return suite.finish()
