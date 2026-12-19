> 仓库历史黄金图需先显式执行 `nova fetch --test-data golden`。测试项目自选基线，不能通过更新黄金图掩盖失败。

# 截图、黄金图与 FLIP 比较

## 目标

拿到确定的画面截图；给项目加一张黄金图（回归基线），让 `nova test --golden` 用 FLIP 自动判断画面有没有被改坏；在画面是"有意改变"时正确地重新生成基线。

## 前置

- 引擎已构建，含 `build/dev/bin/nova_flip.exe`（`nova build` 生成；缺失时 `nova test --golden` 报 `nova_flip.exe is missing`）。
- 只用引擎内部截图，绝不截桌面（AGENTS 规则 7）。
- 黄金图是**同一台机器、同一驱动**上的比较（ADR 0006）；换显卡或升级驱动后基线可能整体漂移。

## 步骤

最短配方（项目目录 `P`）：

```
nova run P headless=1 seed=1 autoshot=30        # 截第 30 个模拟帧 → P/.nova/shots/f0030.png
# nova.json 加：  "golden": { "frame": 30, "flip_max": 0.01 }
nova test P --update-golden                     # 生成基线 P/golden/default.png
nova test P --golden                            # 以后每次回归检查
```

1. **各种截图**（都是 PNG；`hdr=on` 时额外写同名 EXR，RGBA16F；`hdr=pq` 时额外写 `<名>.pq.png`，16 位 HDR10 PNG，带 `cICP` 块；黄金图只比 SDR 的 PNG）：
   - `autoshot=N`：第 N 帧截图并退出 → `.nova/shots/fNNNN.png`，路径在摘要的 `shots` 数组里。
   - `shots=起始:结束:间隔`（模拟帧，含两端，间隔 ≥ 1）：每隔 `间隔` 帧一张 `.nova/shots/contact-NNNN.png`，并生成带 `F<帧号>` 标注的拼图 `.nova/shots/contact.png`。看动画/运动时先看拼图。
   - 运行中遥控：`nova ctl screenshot`（→ `.nova/shots/ctl-NNNN.png`）、`nova ctl capture frames=N every=M`（拼图）。
   - 要可复现一律加 `seed=1`（固定 1/60 s 步长，`Math.random` 被替换）。
2. **声明黄金图**：在 `nova.json` 写 `"golden": {"frame": 30, "flip_max": 0.01}`。可选字段（见 `tools/nova_tools/cmd_test.py`）：`args`（附加引擎参数，如 `["res=1280x720","view=autoplay"]`，见 `demos/hero-combat/nova.json`）、`variants`（同一场景的多张图，各有 `args` 和 `flip_max`，基线是 `golden/<变体名>.png`，如 `demos/open-world` 的 raster/hybrid/pt）。`nova new` 的 `third-person`/`fps`/`2d`/`sim` 模板已带 `golden` 段。
3. **比较的做法**：`nova test <项目> --golden` 用 `headless=1 hot=0 ctl=0 seed=1 autoshot=<frame>` 运行，取该帧截图，与 `golden/default.png`（及各变体）做 NVIDIA LDR-FLIP，取**整幅平均误差** `flip_mean`，`≤ flip_max` 为通过。不带项目名则检查 `examples/` 里所有声明了 `golden` 的示例。
4. **阈值取多少**：静态确定的画面用 0.01（示例默认）。有时间累积/降噪的要放宽：第三人称模板 0.03，混合光追 0.04–0.09（ReSTIR 不逐像素确定，坑 58）。别为了让测试变绿而放大阈值，先查画面哪里变了。
5. **失败后的诊断**：
   ```
   FAIL golden g3d: FLIP 0.02469 > 0.01; heat map <项目>/.nova/golden/diff.png
   ```
   摘要 JSON（退出码 2）含 `flip_mean`、`flip_max_pixel`（最差像素）、`limit`、`screenshot`（本次画面）、`reference`、`heatmap`。依次打开 `screenshot`、`reference`、`diff.png`：热图亮的地方就是差异位置。`flip_mean` 小但 `flip_max_pixel` 大 = 局部小改动；两者都大 = 整体变了（曝光、天空、相机、材质）。
6. **有意改画面后重新生成**：先 `nova test <项目> --golden` 确认失败且热图只在你改动的区域，再 `nova test <项目> --update-golden`（重写 `default.png` 和所有变体，不做比较），然后**再跑一次 `--golden`**确认 `FLIP 0.00000`，并打开新基线看一眼。黄金图是仓库里唯一允许提交的截图。
7. **什么时候可以重新生成**：改了材质/光照/后处理/场景内容，且画面变化正是你想要的；换了显卡或驱动（PLAN §8.5：每种硬件一套基线）；示例的时间驱动内容改了。**不可以**：画面坏了（黑屏、缺物体、闪烁）、失败原因你没看懂、只是想让 CI 变绿。

## 怎么确认成功

- 首次：`nova test P --update-golden` 打印 `ok   golden P: updated .../golden/default.png`，文件存在。
- 之后：`nova test P --golden` 打印 `ok   golden P: FLIP 0.00000 <= 0.01`，最后一行 JSON `"result":"ok","exit":0`（本文流程在 3d 模板的临时副本上实测过：无改动 FLIP 0.00000；把方块颜色从橙改蓝后 FLIP 0.02469，失败、退出码 2、生成 `diff.png`）。
- 连续跑两次 `--golden` 结果应相同；不同说明画面里有未固定的随机/时间项。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| `no reference image ...; create it with --update-golden` | 还没有基线 | 确认画面正确后 `--update-golden` |
| `nova.json has no "golden" section` | 缺 `golden` 段 | 按步骤 2 添加 |
| `FLIP x > limit`，热图在整个画面 | 曝光/天空/相机/渲染模式变了，或换了机器/驱动 | 看截图判断是 bug 还是有意；换机器则重新生成 |
| 本机每次结果不同 | 画面依赖墙钟时间、`Math.random`、未固定的动画 | 用 `random`、`time.delta`、`onFixedUpdate`；golden 的 `frame` 取动画稳定之后 |
| `run` 里看到的画面与黄金图不一样 | `nova run` 无头用真实 `time.delta`，`test` 用固定 60 Hz（坑 74） | 调画面时用 `nova test P --update-golden` 再看 `golden/default.png`，或 `run` 加 `seed=1` |
| 混合/路径追踪模式偶发超限 | 降噪/ReSTIR 不逐像素确定（坑 58、44） | 单独设该模式的 `variants` 阈值；累积类要等收敛帧 |
| 抖动噪声导致静态画面 FLIP 0.01 | 着色器里逐帧变化的抖动（坑 28） | 不要在着色器里加逐帧不同的噪声 |
| `engine run failed (exit N)` | 脚本异常/着色器错误，根本没出图 | 先 `nova check`，再 `nova run P headless=1 frames=30` 看 stderr 和 `.nova/logs/latest.jsonl` |
| `nova_flip.exe is missing` | 工具没构建 | `nova build` |

## 相关文档

- [docs/architecture/ctl.md](../architecture/ctl.md)（截图与拼图、黄金图小节）、[test.md](../architecture/test.md)、[app.md](../architecture/app.md)、[pitfalls.md](../architecture/pitfalls.md)
- [docs/decisions/0006-ctl-time-and-golden-design.md](../decisions/0006-ctl-time-and-golden-design.md)（FLIP 的取舍、阈值 0.01）
- 示例：`examples/*/golden/default.png`、`demos/open-world/nova.json`（变体）、`demos/hero-combat/nova.json`（`args`）
- 同目录：[new-project-and-iterate.md](new-project-and-iterate.md)、[record-video-mp4.md](record-video-mp4.md)
- 第三方：[nrd](../third-party/nrd.md)（降噪为何不逐像素确定）、[sdl3](../third-party/sdl3.md)
