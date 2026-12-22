# ADR 0008：P5 超分、帧生成与低延迟的实现选择

> 历史版本记录。作品、旧工具和资源入口已撤销；现行边界见 [ADR 0165](0165-creation-boundary.md)。

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。

## 背景

PLAN §12.8 的 P5 要求 Streamline（DLSS 超分、DLAA、Reflex、帧生成、HUD-less 与 UI 标记）、FSR 3.1、超分自动选择、动态分辨率，以及 `nova bench` / `nova doctor` 的报告。本机是 RTX 5070 Ti Laptop（支持 DLSS、帧生成、4 倍多帧生成），没有可用的非 NVIDIA 显卡（PLAN 附录 B 勘误，2026-12-04）。

## 决定

1. **默认不开超分**：`upscaler=taa`、`quality=quality`、`framegen=off`、`reflex=off`。只有显式要求（`upscaler=dlss|fsr|auto`、`framegen=2x..4x`、`reflex=on`，或 nova.json 的 `render` 段）才会加载 Streamline。这样默认路径的行为和 P4 的黄金图完全不变，没有 NVIDIA DLL 的机器也能运行。显式要求但不可用时记录 `NV-UPSCALE-0003` 并退回下一个选项，不弹窗、不停止（PLAN D9）。`auto`：NVIDIA RTX 选 DLSS，其他适配器选 FSR，都不行才用自研 TAA。
2. **Streamline 2.14.16 作为"手动"依赖**：GitHub 上的官方仓库没有这个版本的标签，无法按 URL 下载。`third_party/_downloads/streamline` 是 SDK 包的子集（`include/` 加 `bin/x64` 的开发版和生产版 DLL，约 135 MB），`third_party/downloads.json` 里用 `"manual": true` 记录每个文件的 sha256，`nova fetch` 校验并在缺失时指出缺哪些文件。构建时 CMake 在缺少头文件时给出明确的错误。DLSS 的开发版 NGX 模型会在画面上画水印，所以 `nvngx_dlss.dll` 和 `nvngx_dlssg.dll` 总是复制生产版（任何构建配置）。
3. **FidelityFX 用 ffx-api 的 DLL 形式**，不编译 SDK 源码：`amd_fidelityfx_loader_dx12.dll`（加载器）加上 `amd_fidelityfx_upscaler_dx12.dll`，由 AMD 签名，运行时按名字加载；头文件 6 个。`downloads.json` 固定到 FidelityFX-SDK 的一个提交，逐文件记录 URL 和 sha256（MIT 许可）。这比从源码构建整套 SDK 省下几百 MB 下载和一个庞大的依赖。
4. **FSR 帧生成不做**。PLAN 写了"FSR 3.1 超分与帧生成"，但帧生成在 N 卡上由 DLSS-G 负责；FSR 帧生成需要自己的交换链代理和 UI 回调，而验证它需要一块非 NVIDIA 显卡（本机没有）。验收项 P5-3 只要求 DLSS 的 2 倍/4 倍，所以推迟到有设备时（记录在 P05-notes）。`nova doctor` 里 FSR 只报告超分。
5. **没有 `INPUT_SAMPLE` 之类的 PCL 标记**：Reflex 打点只用 PLAN §3.5 列出的模拟开始/结束、渲染提交开始/结束、呈现开始/结束；Streamline 日志对它们没有警告（P5-4）。
6. **超分与渲染分辨率解耦**：渲染目标按 `renderScale` 分配（可见性、深度、HDR、运动矢量），输出目标和 TAA 历史在显示分辨率。自研 TAA 同时是升采样器（TAAU，`taa.slang`）；`resolve.slang` 按渲染比例给纹理采样加 mip 偏移。所有升采样器都以此为输入：DLSS 通过 Streamline 的 `slEvaluateFeature`，FSR 通过 `ffxDispatch`，原生命令是 `streamline.frame` 和 `fsr.frame`（`engine/app/src/upscaling.cpp`）。TS 渲染器通过公共的 `nativePass` / `nativeService`（`lib/nova/gpu.ts`）调用，`lib/nova/render` 不引用 `nova-native`（lint 规则）。
7. **UI 层**：`renderer.ui = texture` 把应用自己绘制的界面（rgba8unorm，sRGB，直通 alpha）在色调映射之后合成到最终画面；有 UI 层时场景先写入独立的 HUD-less 目标，再合成。HUD-less 图像和 UI 颜色+透明度在同一帧交给 DLSS-G（`enableUserInterfaceRecomposition`）。
8. **动态分辨率**：`renderer.frameBudget = ms`。渲染器每隔一帧读取引擎的逐帧 GPU 计时（`gpu.timing` 服务），平滑后把 `renderScale` 以 1/64 为步长移向预算的 97.5%（死区 3%，下限 `minRenderScale`），重新分配渲染分辨率目标而不重置时间累积（历史在显示分辨率）。为此 GPU 层把"已释放但命令已录制"的缓冲和纹理在退役窗口内保持可解析（否则已排队的帧会报 `NV-HANDLE-0001`）。
9. **色调映射的抖动噪声固定在屏幕上**（不随帧变化）。逐帧变化的噪声会让静态相机下相邻帧的 FLIP 就有 0.01（P5-2 的上限），而且会干扰帧生成。所有黄金图因此重新生成（只差噪声）。
10. **P5-6 按 PLAN 附录 B 的勘误处理**：两条回退路径（自研 TAA、FSR 3.1）在 NVIDIA 上用黄金图验证（旧用例 05-pbr-spheres 的 `golden/default.png` 和 `golden/fsr.png`），真实的非 NVIDIA 硬件部分标为"待设备"，不用 WARP 替代。
11. **允许的 Streamline 提示**（验收时的白名单，都是 Streamline 自己的信息、不受引擎控制）：`Seems like some DX/VK APIs were invoked before slInit()`（接口代理在设备之前加载，是 Streamline 要求的顺序）、`Invalid backbuffer resource extent`（DLSS-G 对自己持有的后缓冲区的范围提示）、`unsupported alignment ... dlfg-output`（帧生成输出克隆的对齐，只记录一次）。其他任何警告都会使 P5-4 / P5-5 失败。

## 后果

- 帧生成只在窗口模式有（无头没有交换链），验收中的 DLSS、帧生成、Reflex 检查都会打开一个真实窗口几秒钟。
- P5-5 的"相机快速移动时 UI 没有拖影"只能肉眼在显示器上看：生成帧由驱动合成，引擎看不到，也不截取桌面。验收报告据实写成"未验证"。
- 本机显示器的 HDR 是关闭的：DLSS 帧生成在 HDR（scRGB）交换链上的行为没有验证。
