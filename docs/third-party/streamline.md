<!-- nova-third-party: row="NVIDIA Streamline" version="2.14.16" -->
<!-- nova-third-party: row="Streamline DLSS-RR" version="2.14.16" -->
# NVIDIA Streamline（DLSS 超分/DLAA、光线重建、帧生成、Reflex 的统一入口）

| 项 | 内容 |
|---|---|
| 版本 | 2.14.16（`sl_version.h`：`SL_VERSION_MAJOR/MINOR/PATCH` = 2/14/16）；DLSS-RR 文件同为 2.14.16，与 `third_party/VERSIONS.md` 的 "NVIDIA Streamline" 和 "Streamline DLSS-RR 文件" 两行一致 |
| 锁定位置 | `third_party/downloads.json` 条目 `streamline`（`"manual": true`，逐文件 sha256，含 RR 的 4 个文件）；压缩包 `third_party/vendor/streamline.zip.part000/.part001`（`vendor_sha256` 在同一条目）；`third_party/VERSIONS.md`；RR 文件的取法 `tools/fetch_streamline_rr.py`（只从官方 zip 按范围取 22 MB） |
| 本文依据 | `third_party/_downloads/streamline/include/`：`sl_version.h`、`sl_core_types.h`（Feature/BufferType/PreferenceFlags）、`sl_core_api.h`、`sl_dlss.h`、`sl_dlss_d.h`、`sl_dlss_g.h`、`sl_pcl.h`、`sl_reflex.h`、`sl_consts.h`；`bin/{development,production}/` 的 DLL 清单；`license.txt` |
| 许可 | SDK 头文件 MIT；`sl.*.dll`、`nvngx_*.dll` 是 NVIDIA 许可的闭源再分发件（`license.txt`、`nvngx_dlss.license.txt`、`reflex.license.txt`），公开仓库前须核对（ADR 0019 第 1 条） |
| 引擎里的位置 | `engine/render/include/nova/render/streamline.h`、`engine/render/src/streamline.cpp`（封装）；`engine/app/include/nova/app/upscaling.h`、`engine/app/src/upscaling.cpp`（选择、原生命令、服务）；`engine/app/src/run.cpp`（创建顺序、Reflex 打点、退出）；`engine/rhi/src/device.cpp`（`onDeviceCreated`、`nv.sl.` 屏障过滤）；`lib/nova/render/renderer.ts`（TS 侧）；`third_party/CMakeLists.txt`（`nova_copy_streamline`） |

## 它在 nova 里做什么

- **DLSS 超分 / DLAA**（`sl_dlss.h`，特性 `kFeatureDLSS`）：把渲染分辨率的 HDR 颜色放大到显示分辨率，替换自研 TAA 的 pass。
- **DLSS 光线重建 RR**（`sl_dlss_d.h`，`kFeatureDLSS_RR`）：混合/路径追踪模式下直接吃带噪合成结果 + 引导（漫反射/镜面反照率、法线+粗糙度），同时降噪和放大；`denoiser=auto` 在窗口 + DLSS + RTX 时的默认路径（ADR 0012 第 5 条）。
- **DLSS 帧生成（多帧）**（`sl_dlss_g.h`，`kFeatureDLSS_G`）：2x 到 4x，RTX 50 才有 3x/4x；需要 HUD-less + UI 标记才能让界面不拖影。
- **Reflex / PCL**（`sl_reflex.h`、`sl_pcl.h`）：低延迟睡眠和 6 种打点；帧生成强制要求。
- 只在**窗口模式**、**NVIDIA 适配器**、且请求了 `upscaler=dlss|auto`、`framegen>1` 或 `reflex=on` 时才加载（`Upscaling::create`）。无头没有交换链，没有 Streamline，混合渲染退回 NRD。默认不加载（ADR 0008 第 1 条）。

## 引擎怎么接它

调用链：TS `new Renderer({upscaler,quality})` / `renderer.quality` / `renderer.frameGeneration` / `renderer.ui` → `nativePass("streamline.frame", textures, 120 个 values)` 与 `nativeService("upscaler", {...})`（`lib/nova/render/renderer.ts` 的 `runUpscale`/`runTaa`/`packUpscalerConstants`）→ `Upscaling::registerWith` 注册的原生命令 `streamline.frame` 与服务 `upscaler`（`upscaling.cpp`，布局常量 `frame_values::*`/`frame_textures::*` 在 `upscaling.h`）→ `render::Streamline::record`（`streamline.cpp`）→ Streamline API。

| 步骤（顺序是硬性的） | 真实函数 | Streamline API |
|---|---|---|
| 1 设备之前加载 | `Streamline::create`（`run.cpp` 在 `rhi::Device::create` 之前调 `Upscaling::create(..., platform::exeDir())`） | `LoadLibraryW(sl.interposer.dll)`，`GetProcAddress` 取 `slInit/slShutdown/slIsFeatureSupported/slEvaluateFeature/slSetTagForFrame/slSetConstants/slGetFeatureFunction/slGetNewFrameToken/slSetD3DDevice/slFreeResources/slGetFeatureVersion`，再 `slInit(pref, sl::kSDKVersion)` |
| 2 用代理创建设备 | `Upscaling::configureDevice` 把 `createFactory()/createDevice()` 填进 `rhi::DeviceDesc` | 导出的 `CreateDXGIFactory2`、`D3D12CreateDevice`（interposer 代理） |
| 3 设备到手第一件事 | `desc.onDeviceCreated → Streamline::setDevice` | `slSetD3DDevice` |
| 4 查特性 | `Streamline::attach` | `slIsFeatureSupported`（DLSS、DLSS_RR、DLSS_G、Reflex、PCL 都按适配器 LUID 查）；`slGetFeatureFunction` 取 `slDLSSSetOptions/slDLSSGetOptimalSettings/slDLSSDSetOptions/slDLSSGSetOptions/slDLSSGGetState/slReflexSetOptions/slReflexSleep/slReflexGetState/slPCLSetMarker` |
| 5 每帧 | `Streamline::record`（渲染线程） | `slGetNewFrameToken` → `slDLSS(D/G)SetOptions`（参数变了才设）→ `slSetConstants`（每帧一次）→ `setTextureState`+`commitBarriers` → `slSetTagForFrame` → `slEvaluateFeature(kFeatureDLSS_RR` 或 `kFeatureDLSS)` |
| 6 Reflex | 游戏线程 `sleep(frame)`、`marker(...)`（`run.cpp` 里打 `SimulationStart/End`，渲染线程打提交与呈现） | `slReflexSleep`、`slPCLSetMarker` |
| 7 退出 | `beginShutdown` → 再呈现 4 个空帧 → `~Streamline` | `slDLSSGSetOptions(mode=eOff)`、`slFreeResources(kFeatureDLSS)`、`slShutdown` |

固定的初始化选择（`create`）：`PreferenceFlags::eDisableCLStateTracking | eUseFrameBasedResourceTagging`（不设 `eAllowOTA`，不联网）；加载特性 `kFeatureDLSS, DLSS_RR, Reflex, PCL, DLSS_G`；`pathsToPlugins` = exe 目录；日志放 `.nova/logs`，回调 `SLLog` 把 warn/error 转成 `NV-UPSCALE-0002`；`pref.engine = eCustom`，`projectId` 为固定 GUID。常量：反向 Z（`depthInverted=eTrue`）、uv 空间运动矢量（`mvecScale=(1,1)`）、`cameraMotionIncluded=eTrue`、`motionVectorsJittered=eFalse`、矩阵按行向量布局（Three.js 列主序数组直接当 `sl::float4x4`）。DLSS 选项：`colorBuffersHDR=eTrue`、`useAutoExposure=eFalse`、`preExposure` 来自 TS（目前恒为 1，辐射量已曝光）。

## 开关与参数

| 位置 | 键 | 默认 | 效果 |
|---|---|---|---|
| 命令行 `nova run` / nova.json `render` | `upscaler=auto\|dlss\|fsr\|taa\|off` | `taa` | `dlss` 要 NVIDIA RTX；不可用时记 `NV-UPSCALE-0003` 并退回（`auto`：RTX→DLSS，否则 FSR，否则 TAA） |
| 同上 | `quality=dlaa\|quality\|balanced\|performance\|ultra` | `quality` | 映射 `eDLAA/eMaxQuality/eBalanced/eMaxPerformance/eUltraPerformance`；`eUltraQuality` 引擎没暴露；改它会改渲染分辨率（`optimalRenderSize`→`slDLSSGetOptimalSettings`） |
| 同上 | `framegen=off\|2x\|3x\|4x`（nova.json `frameGeneration`） | `off` | 要 DLSS-G；GPU 上限 `numFramesToGenerateMax` 在首个呈现后才知道，超出时降档并记 `NV-UPSCALE-0003`；`>1` 自动打开 Reflex。引擎夹在 1–4（头文件允许更高） |
| 同上 | `reflex=on\|off` | `off` | `ReflexMode::eLowLatency`，`useMarkersToOptimize=true` |
| 同上 | `denoiser=auto\|rr\|nrd` | `auto` | 混合/pt：`rr` 要 DLSS 在 RTX 上，否则记 `NV-RENDER-0004` 并改用 NRD；`ctl set render.denoiser=...` 同效 |
| TS | `renderer.quality` / `renderer.frameGeneration` / `renderer.ui` / `renderer.frameBudget` + `minRenderScale`（0.25–1，默认 0.5） | — | 运行时改质量/帧生成走 `nativeService("upscaler",{op:"set"})`；`renderer.ui = texture` 启用 HUD-less + UI 标记（rgba8unorm，sRGB，直通 alpha） |
| 工具 | `nova.exe streamline [adapter=]`、`nova doctor` | — | JSON 列出 DLSS/帧生成/Reflex 是否支持及原因，和 4K 下各档渲染尺寸 |
| 生成的 `nova bench windowed=1` | — | — | 报告 `render_fps`、`display_fps`（Streamline 的 `numFramesActuallyPresented`）、`os_present_fps`（DXGI PresentCount 复核） |

标记（`slSetTagForFrame`，生命周期在括号）：深度 `kBufferTypeDepth`、运动 `kBufferTypeMotionVectors`（直到呈现）；DLSS：`kBufferTypeScalingInputColor`/`ScalingOutputColor`（直到 evaluate）；RR 另加 `kBufferTypeAlbedo`、`kBufferTypeSpecularAlbedo`、`kBufferTypeNormalRoughness`；帧生成且有 UI 层：`kBufferTypeHUDLessColor`、`kBufferTypeUIColorAndAlpha`（直到呈现）。

## 关键 API 速查

| 符号 | 头文件 | 说明 |
|---|---|---|
| `slInit(Preferences, kSDKVersion)` / `slShutdown` | `sl_core_api.h` | 必须先于任何 D3D12/DXGI 对象；`Preferences::flags` 默认含 `eAllowOTA`，nova 显式覆盖 |
| `slSetD3DDevice` | `sl_core_api.h` | 设备创建后第一个调用 |
| `slIsFeatureSupported(feature, AdapterInfo{deviceLUID})` | `sl_core_api.h` | 返回 `Result`，非 `eOk` 的名字写进 `*Reason` |
| `slGetFeatureFunction(feature, "slDLSSSetOptions", p)` | `sl_core_api.h` | 各特性函数都这样取，不链接 |
| `slGetNewFrameToken` / `slSetConstants` / `slSetTagForFrame` / `slEvaluateFeature` | `sl_core_api.h` | 帧令牌；`ResourceTag(&res, kBufferType*, ResourceLifecycle, &extent)` |
| `DLSSMode`（`eOff/eMaxPerformance/eBalanced/eMaxQuality/eUltraPerformance/eUltraQuality/eDLAA`） | `sl_dlss.h` | 与 nova 的 `UpscaleQuality` 数值对齐 |
| `DLSSOptions` / `slDLSSGetOptimalSettings` → `optimalRenderWidth/Height` | `sl_dlss.h` | 渲染尺寸来源 |
| `DLSSDOptions`（`normalRoughnessMode=ePacked`、`worldToCameraView`、`cameraViewToWorld`） | `sl_dlss_d.h` | RR 把相机矩阵放进选项，每帧设 |
| `DLSSGOptions`（`mode eOn/eOff`、`numFramesToGenerate`、`numBackBuffers=3`、各缓冲格式与尺寸、`enableUserInterfaceRecomposition`）/ `DLSSGState`（`status`、`numFramesActuallyPresented`、`numFramesToGenerateMax`） | `sl_dlss_g.h` | `DLSSGStatus` 位：1 分辨率太低、2 Reflex 未检测到、4 HDR 格式、8 常量无效、16 未调 `GetCurrentBackBufferIndex` |
| `ReflexOptions`（`mode`、`useMarkersToOptimize`）/ `slReflexSleep` / `slReflexGetState` | `sl_reflex.h` | `latencyReportAvailable` 后读 `frameReport[kReflexFrameReportCount]` |
| `PCLMarker`（`eSimulationStart=0` … `ePresentEnd=5`）/ `slPCLSetMarker` | `sl_pcl.h` | nova 只用这 6 个，没有 `eInputSample`（已弃用） |

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 办法 |
|---|---|---|
| 日志 "D3D or VK API hook activated without device" | 设备创建后第一个调用不是 `slSetD3DDevice`（pitfalls #23） | 检查 `DeviceDesc::onDeviceCreated` 是否被设置；不要在它之前对设备做任何调用 |
| `NV-UPSCALE-0001` | `sl.interposer.dll` 不在 exe 旁、`slInit` 失败、或特性不被 GPU/驱动支持 | `nova.exe streamline` / `nova doctor` 看原因；帧生成需要硬件加速 GPU 调度（HWS，对应 `eErrorOSDisabledHWS`）；引擎退回自研 TAA |
| `NV-UPSCALE-0002`（`slEvaluateFeature failed` / `slSetTagForFrame failed`） | 标记缺失、资源状态错、常量无效（`eErrorMissingConstants`、`eErrorMissingResourceState`） | 先看 `.nova/logs` 里 Streamline 自己的日志；确认 `record` 里 `setTextureState` 在 `slSetTagForFrame` 之前 |
| 画面带 "do not distribute" 水印 | 用了 development 的 `nvngx_dlss*.dll`（pitfalls #25） | CMake `nova_copy_streamline` 总是把 `bin/production` 的 `nvngx_dlss/dlssg/dlssd.dll` 覆盖复制；手动拷贝时别用 development 的 NGX |
| RR 输出黑图 | 法线+粗糙度打包时用了 `kBufferTypeNormals`（pitfalls #56） | 打包模式 `ePacked` 对应 `kBufferTypeNormalRoughness`；反照率分别是 `kBufferTypeAlbedo`/`kBufferTypeSpecularAlbedo` |
| RR + `frameBudget > 0` 时调试层 `RESOURCE_BARRIER_BEFORE_AFTER_MISMATCH`，资源名 `nv.sl.tex2d.resource.dlssd.resource` | Streamline 2.14 在渲染尺寸变化后首次使用内部缓冲区的状态记录问题，画面不受影响（ADR 0018 已知问题 1、ADR 0019 第 4 条） | `device.cpp` 已把名字含 `'nv.sl.` 的这一类降级为警告；这是过滤不是修复，升级后要重测 |
| `slDLSSGGetState` 警告、`numFramesActuallyPresented` 不对 | 必须在呈现线程、呈现之后调用（pitfalls #23）；显示帧率要用 DXGI PresentCount 核对（#27） | `frameGenerationState()` 只在呈现线程调用 |
| 退出时存活对象审计失败 / 卡住 | Streamline 持有 `eValidUntilPresent` 资源引用；没先关帧生成（pitfalls #26） | 保持 `beginShutdown` → 多呈现 4 帧 → `slShutdown` → 再释放交换链和设备的顺序 |
| `framegen=4x` 实际只有 2x | GPU 的 `numFramesToGenerateMax` 更低（RTX 40 为 1） | 正常行为，日志有 "lowered to Nx"；`features.maxGeneratedFrames` 记录上限 |
| 偶发设备移除，DRED 里同时有 DLSS-G pacer 等栅栏超时 | 与 DirectStorage GDeflate 元命令挂起同场景出现，根因未定（ADR 0018、0019 第 3 条） | 见 `docs/third-party/directstorage.md`，先试 `render.vgBackend=cpu` |

## 版本相关事实

- **允许的 Streamline 日志提示**（`accept_p5.py` 的 `BENIGN_STREAMLINE`，ADR 0008 第 11 条）：`Seems like some DX/VK APIs were invoked before slInit()`、`Invalid backbuffer resource extent`、`unsupported alignment ... dlfg-output`（只记一次）。除此之外任何 streamline 类 warn/error 都使 P5-4/P5-5 失败。
- 2.14.16 没有 GitHub 标签，不能按 URL 下载；`nova fetch` 只校验并说明缺哪些文件。RR 文件（`sl.dlss_d.dll`、`nvngx_dlssd.dll`、`sl_dlss_d.h`）单独由 `tools/fetch_streamline_rr.py` 取，`nvngx_dlssd.dll` 在 development 与 production 目录里是同一个文件。
- 头文件允许 `numFramesToGenerateMax` 到更高倍数（`sl_dlss_g.h` 注释到 6x），引擎在 `setFrameGeneration` 夹到 4、读取上限时夹到 3 个生成帧。
- 帧生成在 HDR（scRGB）交换链上的行为：未验证（ADR 0008 后果）。非 NVIDIA 硬件：未验证。"相机快速移动时 UI 无拖影"只能目测，验收据实写"未验证"。
- `PreferenceFlags` 的默认值含 `eAllowOTA | eLoadDownloadedPlugins`；nova 显式覆盖，升级后检查默认是否又变。
- `streamlineResultName` 的名字表按 2.14.16 的 `sl_result.h` 枚举顺序手写（到 `eWarnOutOfVRAM`）；升级后结果码增减会让日志名错位。

## 升级检查清单

1. 取新 SDK 的 `include/` 与 `bin/x64`（development、production）、RR 的 4 个文件；更新 `third_party/downloads.json` 的逐文件 sha256 和 `vendor_sha256`，`nova fetch --vendor` 重打压缩包；改 `tools/fetch_streamline_rr.py` 的 `URL`；改 `VERSIONS.md` 两行；写 ADR。
2. 对比 `sl_result.h`，同步 `streamlineResultName` 的名字表；检查 `sl.h`/`sl_core_types.h` 里 `Preferences`、`PreferenceFlags`、`Constants`、`ResourceTag` 的新字段与默认值；`sl::kSDKVersion` 不再匹配旧 DLL 时 `slInit` 会失败，所有 DLL 必须同版本。
3. 对比 `sl_dlss.h`、`sl_dlss_d.h`、`sl_dlss_g.h`、`sl_reflex.h`、`sl_pcl.h` 的 Options/State 与枚举（`DLSSMode`、`DLSSGMode`、`DLSSGStatus`、`PCLMarker`）；`UpscaleQuality` 的数值必须仍与 `DLSSMode` 对齐。
4. `nova build` 零警告（`/W4 /WX`）；`nova.exe streamline`；重跑 `nova accept P5`（DLSS、帧生成 2x/4x、Reflex、UI 标记，窗口模式，须独占 GPU）和 `nova accept P9`（RR 路径）。
5. 重新检查 `nv.sl.` 屏障过滤是否仍需要（去掉过滤后用 RR + `frameBudget` 跑一遍调试层）；检查 `BENIGN_STREAMLINE` 白名单是否有新增或可删的提示。
6. 同步改本文：开头的 `version=`、"版本"、"本文依据"、"版本相关事实"；检查 `docs/architecture/pitfalls.md` #23–#27、#56 是否仍成立。
