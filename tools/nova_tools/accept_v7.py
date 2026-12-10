"""Run the imported character and pre/post B6 performance gates."""
from .look_acceptance import LookAcceptance, nova


def main():
    suite = LookAcceptance("V7", "角色和动画")
    if not suite.revision:
        return suite.dirty()
    code, result = nova("test", "examples/21-animation")
    tests = result.get("ts", {})
    suite.check("导入角色动画链路", code == 0 and tests.get("passed", 0) >= 6,
                f"glTF cook/绑定、混合、重定向及修正的引擎测试 {tests.get('passed', 0)} 通过，退出 {code}。")
    code, shot = nova("run", "examples/21-animation", "headless=1", "seed=1", "autoshot=30", "res=640x360")
    suite.check("导入角色渲染", code == 0 and bool(shot.get("shots")) and shot.get("script", {}).get("faulted") is False,
                f"退出 {code}，截图 {len(shot.get('shots', []))}。")
    code, bench = nova("bench", "bench/scenes/b6-characters", "runs=3", "frames=600", "windowed=1",
                       "mode=hybrid", "upscaler=dlss", "quality=quality", timeout=3600)
    frame_p99 = bench.get("frame_ms", {}).get("p99", float("inf"))
    fps = bench.get("display", {}).get("render_fps", 0)
    same_adapter = bench.get("adapter") == "NVIDIA GeForce RTX 5070 Ti Laptop GPU"
    suite.check("B6 1440p DLSS 质量档", code == 0 and same_adapter and fps >= 60 and frame_p99 <= 15.241,
                f"{bench.get('adapter', '无设备结果')}，退出 {code}，渲染 {fps:.2f} fps（基线 71.18，原门槛 60）；"
                f"帧时间 p99 {frame_p99:.3f} ms（基线 15.241），最大 {bench.get('frame_ms', {}).get('max')} ms（基线 30.802）；"
                f"游戏线程 p50 {bench.get('game_ms', {}).get('p50')} ms（基线 6.176），"
                f"GPU p95 {bench.get('gpu_ms', {}).get('p95')} ms（基线 14.393），显存 {bench.get('vram_mb')} MB（基线 1137）。"
                "基线提交 `8cd332a`，两次均为 3 次 × 600 帧。")
    suite.check("角色场景盲评", False, "未取得独立匿名评审的角色质量评分。")
    return suite.finish()
