# 怎么开超分、帧生成、Reflex 和动态分辨率

## 目标

让游戏用 DLSS / DLAA / FSR / 自研 TAA 之一渲染，按需开启 DLSS 帧生成（2x 到 4x）和 Reflex，用 `renderer.frameBudget` 让分辨率自动跟随帧时间预算，用 `renderer.ui` 让界面不被帧生成糊掉，并能确认哪一项真的生效。

## 前置

- 默认是自研 TAA，不加载 Streamline（ADR 0008 第 1 条）。只有显式要求 `upscaler=dlss|auto`、`framegen=2x..4x`、`reflex=on` 才加载。
- DLSS、帧生成、Reflex：只在**窗口模式**（不能 `headless=1`）+ NVIDIA 显卡。帧生成还要 RTX 40 以上（2 倍），RTX 50 才有 3x/4x，并要求硬件加速 GPU 调度（`NV-UPSCALE-0001` 的修复建议）。FSR 3.1 在任何满足引擎要求的 D3D12 显卡上，无头也可。
- 先跑 `python tools/nova.py doctor`，看最后几行的 Streamline 和 FSR 报告。
- 不要同时开 `frameBudget` 和显存预算降分辨率：`frameBudget > 0` 时显存预算不再降分辨率（`renderer.ts` 的 `updateVideoMemory`）。

## 步骤

1. 命令行选择（也可以写进 nova.json 的 `render` 段，键名见第 2 步）：

   ```
   python tools/nova.py run examples/17-upscaling-hud upscaler=dlss quality=balanced framegen=2x reflex=on
   ```

   取值（`engine/app/src/options.cpp`）：`upscaler=auto|dlss|fsr|taa|off`，`quality=dlaa|quality|balanced|performance|ultra`，`framegen=off|2x|3x|4x`（也接受 `1x`），`reflex=on|off`。`auto` = NVIDIA RTX 用 DLSS，其他用 FSR，都不行才用 TAA。`quality=dlaa` 以原生分辨率做 DLAA；FSR 的渲染比例是 1/1.5、1/1.7、1/2、1/3（quality 到 ultra）。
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
   renderer.frameGeneration = 3;           // 运行时改倍数；超过硬件支持会被降低
   ```

4. 动态分辨率（示例 18）：

   ```ts
   renderer.frameBudget = 1000 / 60;   // GPU 毫秒；0 = 关
   renderer.minRenderScale = 0.5;      // 下限，默认 0.5，范围 0.25 到 1
   ```

   渲染器每隔一帧读 GPU 计时，以 1/64 步长把 `renderScale` 移向预算的 97.5%（死区 3%）。手动固定比例用 `nova ctl set render.scale=0.7`。
5. 界面层（示例 17）：自己画一张 `rgba8unorm`、输出尺寸、sRGB、直通 alpha 的纹理，每帧在 `renderer.render` 之前画好，然后 `renderer.ui = hud`。有 UI 层时场景先写入 HUD-less 目标（`renderer.hudlessTexture`），再合成，帧生成才能把界面和场景分开处理。

## 怎么确认成功

- 日志（`<项目>/.nova/logs/latest.jsonl`，stderr 只显示 warn 以上）有一行 info：
  `upscaler=dlss (requested dlss), quality=balanced, frame generation 2x, reflex on`（`cat: "app"`）。这一行写的是**实际生效**值，请求值在括号里。
- `python tools/nova.py ctl eval code="__novaRenderer.upscaler + '/' + __novaRenderer.renderScale.toFixed(3) + '/' + __novaRenderer.frameGeneration"`：例如 `dlss/0.667/2`；DLSS 质量档的比例以 `dlss/0.6` 开头（`accept_p5.py` 就是这样校验的），其余档位的比例由驱动给出，未逐档验证。
- `nova run` 的最后一行 JSON 有 `upscaling`（`requested`、`streamline`、`fsr`、`features`）和 `display`。
- `python tools/nova.py bench <项目> runs=1 frames=600 windowed=1 upscaler=dlss framegen=2x reflex=on`：结果里 `display.render_fps`、`display.display_fps`、`display.os_present_fps`；帧生成真的在出帧时 `display_fps` ≈ 倍数 × `render_fps`，且与 `os_present_fps`（DXGI PresentCount）一致（pitfalls 27）。`latency_ms` 给 Reflex 延迟。
- `nova doctor` 末尾：`Streamline <版本>: DLSS yes, frame generation yes, Reflex yes` 和 `FSR 3.1 super resolution: yes`。
- 动态分辨率：`renderScale` 在 `minRenderScale` 和 1 之间变化，约十几帧内稳定（示例 18 每 10 帧打印一行 `DYN`）。

**允许出现的 Streamline 信息**（ADR 0008 第 11 条，验收白名单 `tools/nova_tools/accept_p5.py` 的 `BENIGN_STREAMLINE`）：`cat: "streamline"` 且消息含 `Seems like some DX/VK APIs were invoked before slInit()`、`Invalid backbuffer resource extent`、`unsupported alignment ... dlfg-output`。验收里 d3d12 类的 `CheckFeatureSupport is superseded` 也被忽略。另有 ADR 0019 第 4 条的 `nv.sl.*` 屏障警告（见 gpu-device-removed-and-validation.md）。除此以外的 warn/error 都应该当问题。Streamline 的警告和错误统一带 `NV-UPSCALE-0002`。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| 日志 `NV-UPSCALE-0003`：`upscaler=dlss is not available (...)` | 无头运行、不是 NVIDIA、DLSS 不支持；括号里是原因（无头时是 `Streamline is off`） | 退回自研 TAA，运行不停。去掉 `headless=1`，或改 `upscaler=auto`/`fsr` |
| `NV-UPSCALE-0003`：`framegen=2x is not available` | 显卡不支持帧生成或没开硬件加速 GPU 调度 | 帧生成关闭；`nova doctor` 看原因 |
| `NV-UPSCALE-0003`：`reflex=on is not available` | Streamline 不可用 | Reflex 和帧生成都关闭 |
| `NV-UPSCALE-0001` | Streamline 初始化失败 | 回退 TAA；日志带 Streamline 结果码 |
| `NV-UPSCALE-0002` 反复出现 | 某个 Streamline 调用失败（缺资源标记、状态错、常量非法） | 同类错误只记前 5 次再每 300 次一次；看 `.nova/logs/` 里 Streamline 自己的日志 |
| 画面有 "do not distribute" 水印 | 用了开发版 `nvngx_dlss.dll` | 必须是生产版（pitfalls 25），构建会复制生产版 |
| `framegen=4x` 只有 2 倍 | 显卡不是 RTX 50，或值被降低 | 读 `renderer.frameGeneration` 看实际值 |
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
