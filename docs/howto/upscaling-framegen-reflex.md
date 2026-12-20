# 怎么开超分、帧生成、Reflex 和动态分辨率

## 目标

让游戏用 DLSS / DLAA / FSR / 自研 TAA 之一渲染，按需开启 DLSS 帧生成（2x 到 4x）和 Reflex，用 `renderer.frameBudget` 让分辨率自动跟随帧时间预算，用 `renderer.ui` 让界面不被帧生成糊掉，并能确认哪一项真的生效。

## 前置

- 默认是自研 TAA，不加载 Streamline（ADR 0008 第 1 条）。只有显式要求 `upscaler=dlss`、`framegen=2x..4x`、`reflex=on` 才加载。
- DLSS、帧生成、Reflex：只在**窗口模式**（不能 `headless=1`）+ NVIDIA 显卡。帧生成还要 RTX 40 以上（2 倍），RTX 50 才有 3x/4x，并要求硬件加速 GPU 调度（`NV-UPSCALE-0001` 的修复建议）。FSR 3.1 在任何满足引擎要求的 D3D12 显卡上，无头也可。
- 先跑 `python tools/nova.py doctor`，看最后几行的 Streamline 和 FSR 报告。
- 显存预算不再触发自动降分辨率；超预算会独立报告。`frameBudget` 仅在项目/用户显式开启时调分辨率，不能作为画质档的自动策略。

[ADR 0097](../decisions/0097-exact-graphics-requests.md) 自 v3.0.0 起替代按设备选择后端的旧行为。`denoiser=auto` 固定 NRD；要光线重建，请显式指定 `upscaler=dlss denoiser=rr`。帧生成要求 Reflex，显式关闭 Reflex 与开启帧生成冲突。`reference` 固定原生比例，不执行可玩超分与动态缩放。DLSS 质量是进程级设置，多个渲染器应同步选择。

## 步骤

1. 命令行选择（也可以写进 nova.json 的 `render` 段，键名见第 2 步）：

   ```
   python tools/nova.py run examples/17-upscaling-hud upscaler=dlss quality=balanced framegen=2x reflex=on
   ```

   取值（`engine/app/src/options.cpp`）：`upscaler=auto|dlss|fsr|taa|off`，`quality=dlaa|quality|balanced|performance|ultra`，`framegen=off|2x|3x|4x`（也接受 `1x`），`reflex=on|off`。`auto` 固定为 TAA，不按设备选后端。`quality=dlaa` 以原生分辨率做 DLAA；FSR 的渲染比例是 1/1.5、1/1.7、1/2、1/3（quality 到 ultra）。
2. 写进 nova.json（项目长期配置，值是字符串；注意键名和命令行不同）：

   ```json
   "render": { "upscaler": "dlss", "quality": "quality", "frameGeneration": "2x", "reflex": true }
   ```

   `reflex` 可以是布尔或 `"on"`；`frameGeneration` 只接受字符串 `off|2x|3x|4x`。非法值报 `NV-APP-0002`。
3. 脚本里读结果和运行时调整：

   ```ts
   import { renderConfig } from "nova";
   console.log(renderConfig.upscaler, renderConfig.quality, renderConfig.frameGeneration, renderConfig.reflex);
   renderer.quality = "performance";      // 改 DLSS/FSR 档位，会改渲染分辨率
   renderer.frameGeneration = 3;           // 运行时改倍数；已知不可用会抛错，迟到的上限会使运行失败
   ```

4. 动态分辨率（示例 18）：

   ```ts
   renderer.frameBudget = 1000 / 60;   // GPU 毫秒；0 = 关
   renderer.minRenderScale = 0.5;      // 下限，默认 0.5，范围 0.25 到 1
   ```

   只有项目显式设置正预算时才启用按 GPU 时间调整。预算必须是有限非负毫秒值，最小比例必须是有限的 0.25..1，非法值以 `NV-UPSCALE-0003` 拒绝且不改旧值。四档画质预设都使用预算 0 和内部比例 1，因此不会因设备速度自动降分辨率。显式预算会改变比例，需作为单独性能折衷记录。渲染器每隔一帧读 GPU 计时，以 1/64 步长把 `renderScale` 移向预算的 97.5%（死区 3%）。手动固定比例用 `nova ctl set render.scale=0.7`。
5. 界面层（示例 17）：自己画一张 `rgba8unorm`、输出尺寸、sRGB、直通 alpha 的纹理，每帧在 `renderer.render` 之前画好，然后 `renderer.ui = hud`。有 UI 层时场景先写入 HUD-less 目标（`renderer.hudlessTexture`），再合成，帧生成才能把界面和场景分开处理。

## 怎么确认成功

- 日志（`<项目>/.nova/logs/latest.jsonl`，stderr 只显示 warn 以上）有一行 info：
  `upscaler=dlss (requested dlss), quality=balanced, frame generation 2x, reflex on`（`cat: "app"`）。这一行是**启动配置**，不是每帧都完成的证明；还要检查退出码、实际呈现数与脚本错误。
- `python tools/nova.py ctl eval code="__novaRenderer.upscaler + '/' + __novaRenderer.renderScale.toFixed(3) + '/' + __novaRenderer.frameGeneration"`：例如 `dlss/0.667/2`；DLSS 质量档的比例以 `dlss/0.6` 开头（`accept_p5.py` 就是这样校验的），其余档位的比例由驱动给出，未逐档验证。
- `nova run` 的最后一行 JSON 有 `upscaling`（`requested`、`streamline`、`fsr`、`features`）和 `display`。
- `python tools/nova.py bench <项目> runs=1 frames=600 windowed=1 upscaler=dlss framegen=2x reflex=on`：结果里 `display.render_fps`、`display.display_fps`、`display.os_present_fps`；帧生成真的在出帧时 `display_fps` ≈ 倍数 × `render_fps`，且与 `os_present_fps`（DXGI PresentCount）一致（pitfalls 27）。`latency_ms` 给 Reflex 延迟。
- `nova doctor` 末尾：`Streamline <版本>: DLSS yes, frame generation yes, Reflex yes` 和 `FSR 3.1 super resolution: yes`。
- 动态分辨率：`renderScale` 在 `minRenderScale` 和 1 之间变化，约十几帧内稳定（示例 18 每 10 帧打印一行 `DYN`）。

**允许出现的 Streamline 信息**（ADR 0008 第 11 条，验收白名单 `tools/nova_tools/accept_p5.py` 的 `BENIGN_STREAMLINE`）：`cat: "streamline"` 且消息含 `Seems like some DX/VK APIs were invoked before slInit()`、`Invalid backbuffer resource extent`、`unsupported alignment ... dlfg-output`。验收里 d3d12 类的 `CheckFeatureSupport is superseded` 也被忽略。另有 ADR 0019 第 4 条的 `nv.sl.*` 屏障警告（见 gpu-device-removed-and-validation.md）。除此以外的 warn/error 都应该当问题。Streamline 的警告和错误统一带 `NV-UPSCALE-0002`。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| `NV-UPSCALE-0003`：`upscaler=dlss is not available` | 无头、非 NVIDIA 或驱动/插件条件不足 | 启动失败，退出 4；查 `nova doctor`，由项目显式选择可用路径 |
| `NV-UPSCALE-0003`：`framegen=2x is not available` | 无帧生成支持或未开硬件加速 GPU 调度 | 启动失败；查 `nova doctor` |
| `NV-UPSCALE-0003`：`reflex=on is not available` | Streamline 不可用 | 启动失败，不会忽略 Reflex |
| `NV-UPSCALE-0001` | Streamline 初始化失败 | 查看结果码；明确要求该功能时不回退 |
| `NV-UPSCALE-0002` | SDK 诊断或调用失败 | 看 `.nova/logs/` 和最终 JSON；原生渲染调用返回失败时退出 1 |
| 画面有 "do not distribute" 水印 | 用了开发版 `nvngx_dlss.dll` | 必须是生产版（pitfalls 25），构建会复制生产版 |
| `framegen=4x` 请求与显示速率不符 | 设备上限、呈现或计时条件 | `renderer.frameGeneration` 是请求值，查 `features.max_generated_frames`（额外帧数，0 为未知）和 `display`，不以帧率反推倍数 |
| 帧生成时界面重影 | 没有设置 `renderer.ui` | 按第 5 步分离界面层；肉眼验证是 ADR 0008 记录的"未验证"项 |
| `nova run ... windowed=1` 无效 | 只有 `nova bench` 认这个参数（pitfalls 57） | `nova run` 想开窗口就不要写 `headless=1` |
| 动态分辨率不动 | `frameBudget` 为 0，或 GPU 时间已在预算死区内 | 先 `nova ctl perf.get` 看 `gpu_ms` |

FSR 帧生成没有做（ADR 0008 第 4 条）；DLSS-G 在 HDR 交换链（scRGB，或 `hdr=pq` 的 HDR10）上的行为未验证（本机显示器 HDR 关闭）。HDR 输出的配置（`hdr=on|pq`、`paperWhiteNits`、`peakNits`）见 `docs/architecture/post.md` 的“HDR 输出”。

## 相关文档

- `docs/architecture/render.md`（"超分、帧生成与低延迟"一节）、`docs/architecture/post.md`
- `docs/decisions/0008-p5-upscaling.md`、`docs/decisions/0019-post-1.0-fixes.md`
- `docs/errors.md`（`NV-UPSCALE-0001..0003`、`NV-APP-0002`）、`docs/architecture/pitfalls.md`（23 到 27、29、57）
- `docs/third-party/streamline.md`、`docs/third-party/fidelityfx.md`
- 示例 `examples/17-upscaling-hud`、`examples/18-dynamic-resolution`
