<!-- nova-third-party: row="AMD FidelityFX" version="7539ae8b6568ad29ed78a753404351daf3b5cca7" -->
# AMD FidelityFX ffx-api（FSR 3.1 超分，没有 DLSS 的显卡上的升采样器）

| 项 | 内容 |
|---|---|
| 版本 | FidelityFX-SDK 提交 `7539ae8b6568ad29ed78a753404351daf3b5cca7`（`third_party/_downloads/fidelityfx/COMMIT` 同值）；`ffx_upscale.h` 里 `FFX_UPSCALER_VERSION_MAJOR/MINOR/PATCH` = 4/1/2，引擎把它当作 `Fsr::version()` 报告（"4.1.2"，是 ffx-api 升采样器接口版本，不是 "FSR 3.1" 这个营销名） |
| 锁定位置 | `third_party/downloads.json` 条目 `fidelityfx`（8 个文件，逐文件 URL + sha256，`vendor_sha256` 在同一条目）；压缩包 `third_party/vendor/fidelityfx.zip`；`third_party/VERSIONS.md` "AMD FidelityFX ffx-api" 行 |
| 本文依据 | `third_party/_downloads/fidelityfx/Kits/FidelityFX/api/include/`：`ffx_api.h`、`ffx_api_types.h`、`dx12/ffx_api_dx12.h`；`Kits/FidelityFX/upscalers/include/ffx_upscale.h`；`COMMIT`；`bin/` 下两个 DLL 的文件名（二进制内容没有反汇编） |
| 许可 | MIT（头文件）；两个 DLL 是 AMD 签名的预编译件（`downloads.json` 条目写 MIT） |
| 引擎里的位置 | `engine/render/include/nova/render/fsr.h`、`engine/render/src/fsr.cpp`（封装 `render::Fsr`）；`engine/app/src/upscaling.cpp`（选择与原生命令 `fsr.frame`）；`lib/nova/render/renderer.ts`（`FSR_SCALE`、`runUpscale`）；`third_party/CMakeLists.txt`（`nova_fidelityfx`、`nova_copy_fidelityfx`） |

## 它在 nova 里做什么

只做 **FSR 3.1 超分**（同分辨率的 `quality=dlaa` 也走这里，比例 1.0）。**不做 FSR 帧生成**（ADR 0008 第 4 条，需要自己的交换链代理和一块非 NVIDIA 显卡来验证）。用途：`upscaler=fsr`，或 `upscaler=auto` 在非 RTX 适配器上（以及 DLSS 不可用时）的选择。FSR 路径不需要 Streamline；在 NVIDIA 卡上它也能跑，黄金图 `examples/05-pbr-spheres/golden/fsr.png` 就是在 N 卡上生成的。真实的非 NVIDIA 硬件上的运行验证是"待设备"（`docs/acceptance/P05-notes.md`，P5-6），所以 AMD/Intel 显卡上的行为**未验证**。

## 引擎怎么接它

调用链：TS `renderer.upscaler === "fsr"` → `runUpscale()` → `nativePass("fsr.frame", [hdr, depth, motion, out, hudless, ui], values[120])`（布局与 `streamline.frame` 相同，见 `engine/app/include/nova/app/upscaling.h` 的 `frame_values`/`frame_textures`）→ `Upscaling::registerWith` 里的 `fsr.frame` 处理器 → `render::Fsr::dispatch`（`fsr.cpp`）→ ffx-api。

| 步骤 | 真实函数 | ffx-api |
|---|---|---|
| 选择 | `Upscaling::attach`：`wantsFsr = upscaler ∈ {auto, fsr}` 且 `effective_ != "dlss"` 时 `Fsr::create(exeDir, device)`，成功则 `effective_="fsr"`；显式 `upscaler=fsr` 失败时记 `NV-UPSCALE-0003` 并退回 TAA | — |
| 加载 | `Fsr::create`：`LoadLibraryExW(amd_fidelityfx_loader_dx12.dll, LOAD_WITH_ALTERED_SEARCH_PATH)`，缺失返回 `NV-UPSCALE-0001` | `GetProcAddress` 取 `ffxCreateContext`、`ffxDestroyContext`、`ffxDispatch`（类型 `PfnFfxCreateContext/DestroyContext/Dispatch`，`ffx_api.h`）。**不链接**；`ffx_api_loader.h` 没被使用 |
| 建上下文 | 第一次 `dispatch` 时惰性创建；输出尺寸变化则 `destroy()`（先 `device->waitIdle()`）再建 | `ffxCreateContextDescUpscale`（`header.type = FFX_API_CREATE_CONTEXT_DESC_TYPE_UPSCALE`）经 `header.pNext` 链上 `ffxCreateBackendDX12Desc{device}`；`maxRenderSize = maxUpscaleSize = 输出尺寸`；`fpMessage`：error 级转 `NV-UPSCALE-0002` warn，其余 debug |
| 每帧 | `cmd->setTextureState(color/depth/motion → ShaderResource, output → UnorderedAccess)`+`commitBarriers()`，再 dispatch；之后 GPU 层 `clearState()` | `ffxDispatchDescUpscale`（`FFX_API_DISPATCH_DESC_TYPE_UPSCALE`）→ `ffxDispatch`；资源用 `ffxApiGetResourceDX12(res, FFX_API_RESOURCE_STATE_COMPUTE_READ)`，输出 `FFX_API_RESOURCE_STATE_UNORDERED_ACCESS` + `FFX_API_RESOURCE_USAGE_UAV` |
| 销毁 | `~Fsr`：`destroy()` + `FreeLibrary` | `ffxDestroyContext` |

固定的创建标志（`ffx_upscale.h` 的 `FfxApiCreateContextUpscaleFlags`）：`FFX_UPSCALE_ENABLE_HIGH_DYNAMIC_RANGE | DEPTH_INVERTED | DEPTH_INFINITE | AUTO_EXPOSURE | DYNAMIC_RESOLUTION`。固定的 dispatch 参数：`motionVectorScale = (renderW, renderH)`（运动矢量是 uv 空间，要乘到渲染像素）、`enableSharpening=false`、`frameTimeDelta` = 两次 dispatch 的间隔毫秒夹在 [0.1, 250]（首帧 16.6）、`preExposure`（>0 否则 1）、`cameraNear = FLT_MAX`、`cameraFar = 近平面距离`（反向无限深度的约定）、`cameraFovAngleVertical = fovY`（弧度）、`viewSpaceToMetersFactor = 1`、`flags = 0`；不传 exposure/reactive/transparencyAndComposition 资源。抖动偏移 `jitterOffset` 与 DLSS 共用（TS 里的 Halton(2,3)，相位数 `max(16, ceil(8·r²))`，r 为显示/渲染宽度比）。

## 开关与参数

| 位置 | 键 | 默认 | 效果 |
|---|---|---|---|
| `nova run` / nova.json `render.upscaler` | `upscaler=fsr` 或 `auto` | `taa` | 见上；`auto` 在 NVIDIA RTX 上选 DLSS，其余选 FSR |
| 同上 | `quality=dlaa\|quality\|balanced\|performance\|ultra` | `quality` | 每维缩放比：dlaa 1.0、quality 1.5、balanced 1.7、performance 2.0、ultra 3.0。比例写了两处，必须同步：C++ `Fsr::ratio`（另有 `UltraQuality` 1.3，`quality=` 不暴露）和 TS `FSR_SCALE`（`renderer.ts`） |
| `nova run` | `framegen=` | `off` | FSR 路径下只有 NVIDIA 卡上的 DLSS-G 能帧生成：`fsr.frame` 处理器在 `frameGeneration_ > 1` 时再调 `Streamline::record`（`upscale=false`）给 DLSS-G 提供常量和标记 |
| TS | `renderer.quality`、`renderer.frameBudget`、`minRenderScale` | — | 改质量/动态分辨率会改渲染尺寸；FSR 上下文以输出尺寸为最大渲染尺寸，所以动态分辨率不重建上下文，只有输出尺寸变才重建 |
| 工具 | `nova doctor` | — | 只报告 FSR 超分可用，不报帧生成 |

## 关键 API 速查

| 符号 | 头文件 | 说明 |
|---|---|---|
| `ffxCreateContext / ffxDestroyContext / ffxDispatch / ffxQuery / ffxConfigure`（`PfnFfx*`） | `ffx_api.h` | nova 只用前三个；返回 `ffxReturnCode_t`，`FFX_API_RETURN_OK = 0`，其余 1 错误、2 未知结构类型、3 运行时错误、4 无提供者、5 内存、6 参数、7 新结构类型不被旧 DLL 支持 |
| `ffxCreateContextDescUpscale`（`flags`、`maxRenderSize`、`maxUpscaleSize`、`fpMessage`） | `ffx_upscale.h` | `header.pNext` 链 `ffxCreateBackendDX12Desc`（`ffx_api_dx12.h`，字段 `device`） |
| `ffxDispatchDescUpscale` | `ffx_upscale.h` | `commandList`、`color/depth/motionVectors/output`、`jitterOffset`、`motionVectorScale`、`renderSize/upscaleSize`、`frameTimeDelta`、`preExposure`、`reset`、`cameraNear/Far/FovAngleVertical`、`viewSpaceToMetersFactor`、`flags` |
| `ffxQueryDescUpscaleGetUpscaleRatioFromQualityMode`、`...GetRenderResolutionFromQualityMode`、`...GetJitterPhaseCount`、`...GetJitterOffset` | `ffx_upscale.h` | nova **没用**（比例和抖动自己算）；升级时可核对比例是否仍一致 |
| `ffxConfigureDescUpscaleKeyValue` + `FFX_API_CONFIGURE_UPSCALE_KEY_*`（`FVELOCITYFACTOR`、`FREACTIVENESSSCALE`、`FSHADINGCHANGESCALE`、`FACCUMULATIONADDEDPERFRAME`、`FMINDISOCCLUSIONACCUMULATION`） | `ffx_upscale.h` | 调鬼影/闪烁的旋钮，nova 未用 |
| `ffxCreateContextDescUpscaleVersion`（`version` 必须是 `FFX_UPSCALER_VERSION`） | `ffx_upscale.h` | nova 没传；DLL 对"未声明版本"的行为：未验证 |
| `ffxApiGetResourceDX12(ID3D12Resource*, state, usage)` | `dx12/ffx_api_dx12.h` | 把 D3D12 资源包成 `FfxApiResource` |

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 办法 |
|---|---|---|
| `NV-UPSCALE-0001`："cannot load ...amd_fidelityfx_loader_dx12.dll: FSR is not available" | 两个 DLL 不在 exe 旁 | `nova build` 的 `nova_copy_fidelityfx` 会复制；检查 `third_party/_downloads/fidelityfx/bin/`，缺则 `nova fetch` |
| `NV-UPSCALE-0001`："does not export the ffx-api entry points" | loader DLL 版本太旧或不是 ffx-api 版本 | 用 `downloads.json` 锁定的那一对 DLL，不要换成驱动/游戏自带的 |
| `NV-UPSCALE-0002`："FidelityFX context creation failed (ffx return code N)" | N 对照 `FFX_API_RETURN_*`：4（无提供者）通常是 `amd_fidelityfx_upscaler_dx12.dll` 没找到 | 两个 DLL 必须同目录；6 检查尺寸是否为 0 |
| `NV-UPSCALE-0002`："dispatch failed" 每帧重复 | 资源缺失（color/depth/motion/output 任一为空）或状态不对（pitfalls #24：FFX 写原生命令，之后 NVRHI 状态缓存失效） | 日志只报前 5 次再每 300 次一条；确认调用前 `setTextureState`+`commitBarriers`，调用后 `clearState()` |
| 画面发糊/拖影 | 运动矢量尺度错（引擎是 uv 空间，所以 `motionVectorScale = 渲染尺寸`）、`reset` 没在镜头切换时置位、反向深度标志与 near/far 约定不一致 | 对照上面固定参数；镜头瞬移后调用 `renderer.resetTemporal()` |
| 改了 `quality` 的缩放比但渲染尺寸没变 | 比例分别写在 C++ `Fsr::ratio` 与 TS `FSR_SCALE`，只改了一处 | 两处同时改；FSR 渲染尺寸由 TS 的 `computeScale` 用 `FSR_SCALE` 算，不问 DLL |
| 非 NVIDIA 机器上 FSR 结果"不对" | 没有真实非 NVIDIA 设备验证过（P5-6 待设备） | 报告时写"未验证"，不要用 WARP 代替（ADR 0008 第 10 条） |

## 版本相关事实

- 引擎针对的是 ffx-api 上这个提交的结构体布局（`ffxDispatchDescUpscale` 含 `exposure/reactive/transparencyAndComposition/sharpness`）。字段顺序属于二进制接口：头文件和 DLL 必须来自同一个提交，换其中之一都不安全。
- `ffxCreateContextDescUpscale` 在此提交没有 `fpMessage` 之外的回调字段，`FFX_UPSCALE_ENABLE_DEBUG_CHECKING` 存在但 nova 不开（要诊断参数时可临时加进 `create.flags`）。
- FSR 帧生成相关头文件（`ffx_framegeneration.h` 等）**没有**入库，`downloads.json` 只有 6 个头加 2 个 DLL。
- 没有允许的警告白名单：`fpMessage` 的 error 级消息一律记为 `NV-UPSCALE-0002` 警告。

## 升级检查清单

1. 换提交：改 `downloads.json` 的 `fidelityfx` 条目（每个文件 URL 里的提交哈希、sha256、`vendor_sha256`），`nova fetch --vendor` 重打 `fidelityfx.zip`；`COMMIT` 文件应与新提交一致；改 `VERSIONS.md` 该行的版本列（写成 `提交 <40 位哈希>`，lint 取其中的哈希去 `downloads.json` 里找）；写 ADR。
2. 对比 `ffx_upscale.h` 中 `ffxCreateContextDescUpscale`/`ffxDispatchDescUpscale` 的字段、`FfxApiCreateContextUpscaleFlags` 位、`FFX_UPSCALER_VERSION_*`；对比 `ffx_api.h` 的返回码；`fsr.cpp` 必须零警告编译（`/W4 /WX`）。
3. 对比 `ffxQueryDescUpscaleGetUpscaleRatioFromQualityMode` 的比例与 `Fsr::ratio`/`FSR_SCALE` 是否仍一致（AMD 改过比例才需要动）。
4. 跑 `nova accept P5`（`upscaler=fsr` 黄金图 `examples/05-pbr-spheres/golden/fsr.png`，FLIP 阈值内）；如果画面有意变化，用 `nova test --update-golden` 更新并在 ADR 里说明。
5. 同步本文：开头的 `version=`、"版本"、"本文依据"；有了非 NVIDIA 设备就把"未验证"改成事实。
