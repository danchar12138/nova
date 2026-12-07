<!-- nova-third-party: row="NRD" version="v4.18.0" -->
<!-- nova-third-party: row="ShaderMake" version="3f01623a" -->
<!-- nova-third-party: row="MathLib" version="v11" -->
# NVIDIA NRD（REBLUR 降噪器；ShaderMake 与 MathLib 只在编译它的着色器时用）

| 项 | 内容 |
|---|---|
| 版本 | NRD v4.18.0（`third_party/nrd/Include/NRD.h`：`NRD_VERSION_MAJOR/MINOR/BUILD` = 4/18/0，`NRD_VERSION_DATE "9 October 2026"`）；ShaderMake `3f01623a`（子模块当前 `3f01623`，与 `third_party/nrd/CMakeLists.txt` 里 NRD 4.18 自带的下载地址 `3f01623a76b092ac127d2debd79a672f55d77665` 一致）；MathLib v11（`third_party/mathlib/ml.h`：`ML_VERSION 11`，日期 "21 May 2026"） |
| 锁定位置 | 三个都是 git 子模块（`.gitmodules`：`third_party/nrd`、`third_party/shadermake`、`third_party/mathlib`），不在 `downloads.json`；`third_party/VERSIONS.md` 的 "NRD"、"ShaderMake"、"MathLib" 三行（引入阶段 P9，ADR 0012） |
| 本文依据 | `third_party/nrd/Include/NRD.h`、`NRDDescs.h`、`NRDSettings.h`、`third_party/nrd/CMakeLists.txt`、`third_party/nrd/README.md`、`third_party/nrd/UPDATE.md`；`third_party/CMakeLists.txt` 的 NRD 段；`third_party/shadermake/ShaderMake/`（目录）；`third_party/mathlib/ml.h`；引擎侧 `engine/render/src/nrd.cpp` |
| 许可 | NRD：NVIDIA RTX SDK 许可（源码可见，`third_party/nrd/LICENSE.txt`）；ShaderMake、MathLib：MIT |
| 引擎里的位置 | `engine/render/include/nova/render/nrd.h`、`engine/render/src/nrd.cpp`（`render::Nrd`）；`engine/app/src/upscaling.cpp`（原生命令 `nrd.denoise`）；`lib/nova/render/hybrid.ts`（`HybridTargets.denoise`）；`lib/shaders/nova/hybrid.slang`（前端打包函数 `nrd*`）；`engine/render/CMakeLists.txt`（链接 `NRD` 静态库）；`third_party/CMakeLists.txt`（NRD 段） |

## 它在 nova 里做什么

混合渲染器（`render.mode=hybrid|pt`）把光追得到的漫反射和镜面信号降噪。**只集成了 `REBLUR_DIFFUSE_SPECULAR`**（ADR 0012 第 4 条）；RELAX 没用，**SIGMA（阴影）没集成**，所以 NRD 路径里太阳/局部灯阴影的半影比 DLSS-RR 路径软（已知限制，pitfalls #55，AGENTS.md）。NRD 在 N 卡窗口模式不是默认路径（那里 `denoiser=auto` 走 DLSS-RR，见 `streamline.md`）；它是无头运行、非 RTX、以及 `denoiser=nrd` 时的路径，且不依赖 Streamline，只用标准 D3D12 计算，没有厂商专用路径。NRD 之后由 `hybrid_composite.slang` 把降噪后的漫反射/镜面乘回反照率因子并加自发光写回 HDR。引擎**不用 NRI**，也不用 `Integration/NRDIntegration.*`：自己用 NVRHI 建管线、绑资源、录制 dispatch。

## 引擎怎么接它

调用链：TS `HybridTargets.denoise()`（`hybrid.ts`）→ `nativePass("nrd.denoise", [motion, normalRoughness, viewZ, diffuseSignal, specularSignal, diffuseOut, specularOut], values[73])` → `Upscaling::registerWith` 的 `nrd.denoise` 处理器（`upscaling.cpp`，第一次调用时才 `Nrd::create`）→ `render::Nrd::denoise`（`nrd.cpp`）→ NRD C++ API。

| 阶段 | 函数 | NRD API |
|---|---|---|
| 创建 | `Nrd::Impl::init` | `nrd::CreateInstance`（`DenoiserDesc{ id=1, REBLUR_DIFFUSE_SPECULAR }`）、`nrd::GetInstanceDesc` |
| 管线 | 每个 `desc->pipelines[i]`：`createShader(pd.computeShaderDXIL)`，绑定布局 0 = 资源（SRV/UAV，空间 `resourcesSpaceIndex`，基址 `resourcesBaseRegisterIndex`），布局 1 = 常量缓冲 + 采样器（`constantBufferAndSamplersSpaceIndex`、`constantBufferRegisterIndex`、`samplersBaseRegisterIndex`） | `InstanceDesc::pipelines/pipelinesNum/shaderEntryPoint/samplersNum`；`PipelineDesc::resourceRanges/hasConstantData` |
| 池 | `createPools(w,h)`：尺寸变化时 `waitIdle` 后重建，并强制 `reset` | `InstanceDesc::permanentPool/transientPool`（`TextureDesc{format, downsampleFactor}`），格式经 `toNvrhi(nrd::Format)` 转换 |
| 每帧设置 | `denoise` | `nrd::SetCommonSettings`（`CommonSettings`：`viewToClipMatrix(+Prev)`、`worldToViewMatrix(+Prev)`、`motionVectorScale={1,1,0}`、`cameraJitter(+Prev)`、`resourceSize/rectSize(+Prev)`、`timeDeltaBetweenFrames`、`denoisingRange=1e6`、`frameIndex`、`accumulationMode = RESTART 或 CONTINUE`、`isMotionVectorInWorldSpace=false`）、`nrd::SetDenoiserSettings(kReblur, &ReblurSettings{})`（**全部默认值**，没有调参） |
| 录制 | 逐个 `DispatchDesc` | `nrd::GetComputeDispatches`；按 `ResourceDesc::type` 绑 `IN_MV/IN_NORMAL_ROUGHNESS/IN_VIEWZ/IN_DIFF_RADIANCE_HITDIST/IN_SPEC_RADIANCE_HITDIST/OUT_DIFF_RADIANCE_HITDIST/OUT_SPEC_RADIANCE_HITDIST`，其余取 `TRANSIENT_POOL/PERMANENT_POOL`；常量用 `constantBufferData` 写进 256 版本的 volatile 缓冲；`cmd->dispatch(gridWidth, gridHeight, 1)` |

`values[73]` 布局（`upscaling.cpp` 与 `hybrid.ts` 同步）：0 宽、1 高、2 帧号、3 reset、4 帧时间 ms、5–6 抖动、7–8 上一帧抖动、9–24 worldToView、25–40 上一帧 worldToView、41–56 viewToClip、57–72 上一帧 viewToClip（均无抖动）。纹理 7 个：motion(rg16f)、normalRoughness、viewZ(r32f)、diffuseIn、specularIn、diffuseOut、specularOut(rgba16f)。

**信号约定（pitfalls #55）**：viewZ 向前为负、天空 1e30；`pixelUvPrev = pixelUv + mv`；漫反射/镜面辐射先除以材质因子再 `nrdLinearToYCoCg`，w = `nrdNormHitDist`（按默认 `ReblurHitDistanceParameters` A=3、B=0.1、C=20 手写在 `hybrid.slang`）；法线+粗糙度按 `NRD_NORMAL_ENCODING 2`（`R10_G10_B10_A2_UNORM` 八面体）打包，`nrdPackNormalRoughness`；漫反射命中距离在没有 GI 样本时固定 0.05。

## 开关与参数

| 位置 | 键 | 默认 | 效果 |
|---|---|---|---|
| CMake（`third_party/CMakeLists.txt`，全部 FORCE） | `NRD_STATIC_LIBRARY` | ON | 静态库 |
| 同上 | `NRD_NORMAL_ENCODING` / `NRD_ROUGHNESS_ENCODING` | 2 / 1 | 对应 `nrd::NormalEncoding::R10_G10_B10_A2_UNORM`、`nrd::RoughnessEncoding::LINEAR`；**改了必须同步 `hybrid.slang` 的打包函数**，因为编码在 NRD 着色器编译时写死 |
| 同上 | `NRD_EMBEDS_DXIL_SHADERS` / `_SPIRV_` / `_DXBC_` | ON / OFF / OFF | 只内嵌 DXIL（`nrd.cpp` 只读 `computeShaderDXIL`） |
| 同上 | `NRD_SHADERS_PATH` | `<build>/nrd_shaders` | ShaderMake 输出目录 |
| 同上 | `DXC_PATH` / `SHADERMAKE_DXC_PATH` | `third_party/_downloads/dxc/bin/x64/dxc.exe` | 用引擎自己下载的 DXC，不用系统/下载别的；`dxil.dll` 必须与 `dxc.exe` 同目录，否则 DXIL 不被签名 |
| 同上 | `SHADERMAKE_FIND_*` | OFF | 不让 ShaderMake 自己找编译器 |
| 同上 | `NRD_NRI`（NRD 默认） | OFF | 不拉 NRI |
| 其余 NRD 选项 | `NRD_SUPPORTS_CHECKERBOARD/HISTORY_CONFIDENCE/DISOCCLUSION_THRESHOLD_MIX/ANTIFIREFLY/QUAD_INTRINSICS`、`REBLUR_PERFORMANCE_MODE` | ON…/OFF | 保持库默认 |
| `nova run` / nova.json `render.denoiser` | `auto\|rr\|nrd` | `auto` | `nrd` 强制走 NRD；`ctl set render.denoiser=nrd` 运行时切换 |
| 运行时 | NRD 的 `ReblurSettings` | 全默认 | 没有 TS/命令行入口；要调参只能改 `nrd.cpp` |

## 关键 API 速查

| 符号 | 头文件 | 说明 |
|---|---|---|
| `nrd::CreateInstance(InstanceCreationDesc, Instance*&)` / `DestroyInstance` | `NRD.h` | 返回 `nrd::Result`，`SUCCESS` 外为失败 |
| `nrd::GetInstanceDesc` → `InstanceDesc` | `NRD.h` / `NRDDescs.h` | 管线、池、各 space/register 索引、`constantBufferMaxDataSize` |
| `nrd::SetCommonSettings` / `SetDenoiserSettings(id, &ReblurSettings)` | `NRD.h` / `NRDSettings.h` | 每帧调用；`CommonSettings::viewZScale`、`denoisingRange`、`motionVectorScale/Bias` 等 |
| `nrd::GetComputeDispatches(instance, ids, n, dispatches, count)` | `NRD.h` | 返回本帧要录制的 `DispatchDesc` 数组 |
| `nrd::ResourceType`、`nrd::GetResourceTypeString` | `NRDDescs.h` | 错误信息里用 |
| `nrd::Denoiser::REBLUR_DIFFUSE_SPECULAR`（另有 `_OCCLUSION`、`_SH`、`RELAX_*`、`SIGMA_SHADOW*`，nova 未用） | `NRDDescs.h` | 一个实例一个 id（nova 固定 `kReblur=1`） |
| `ReblurHitDistanceParameters{A=3,B=0.1,C=20}` | `NRDSettings.h` | 前端归一化必须与它一致 |
| `NRD.hlsli` 的 `REBLUR_FrontEnd_Pack*`、`NRD_FrontEnd_*` | `third_party/nrd/Shaders/` | 引擎没有直接 include，用 Slang 重写了等价函数（`nrd*`） |

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 办法 |
|---|---|---|
| `NV-RENDER-0004`："NRD asked for a resource (...) that the renderer does not provide" | 升级后 REBLUR 需要新的外部输入类型（如 `IN_DIFF_CONFIDENCE`），`external()` 没映射 | 看 `nrd::GetResourceTypeString` 的名字，在 `nrd.cpp` 的 `external` 里加，并在 TS 侧提供纹理（`nativePass` 纹理列表） |
| `NV-RENDER-0004`："nrd::CreateInstance failed"/"NRD shader ... could not be created" | 着色器没有以 DXIL 内嵌（`NRD_EMBEDS_DXIL_SHADERS` 被改）或 NRD 与头文件版本不一致 | 清掉 `nrd_shaders` 重新配置；确认 `NRD_STATIC_LIBRARY=ON` |
| 混合模式显示未降噪的噪声图 | 降噪调用失败后渲染器退回带噪图（errors.md `NV-RENDER-0004`） | 日志里有失败的 NRD 调用名和结果；检查法线/深度/运动引导是否有效 |
| 阴影半影比 DLSS-RR 路径软 | 没有 SIGMA，阴影进了漫反射通道（ADR 0012 第 4 条） | 已知限制；要消除需集成 `SIGMA_SHADOW` 并给它单独的阴影信号 |
| 画面发黑/过暗或高光漂移 | 法线/粗糙度编码与 `NRD_NORMAL_ENCODING` 不一致，或 viewZ 符号反了（NRD 要负的向前 z、天空 1e30） | 对照 `hybrid.slang` 的 `nrdPackNormalRoughness` 与 `NRD.hlsli`；pitfalls #55 |
| 阴影被糊开 | 漫反射命中距离在无 GI 样本时必须固定 0.05，否则降噪核太大 | pitfalls #55 |
| 同一场景两次运行不逐像素一致 | 光源格网用 `InterlockedAdd` 填充，顺序随线程变化（ADR 0012 第 9 条） | 正常；示例 32 的黄金图容差 0.09 |
| 构建 NRD 时 ShaderMake 报找不到编译器/签名失败 | `DXC_PATH` 指向的 `dxc.exe` 旁没有 `dxil.dll`，或 `third_party/_downloads/dxc` 缺失 | `nova fetch`；见 `docs/third-party/dxc.md` |
| 非 NVIDIA 显卡上混合模式不能运行 | 参考机 AMD Radeon 610M 没有 Mesh Shader，不满足 PLAN §2.2（P9-4 待设备） | 未验证；NRD 路径只在 NVIDIA 卡上有黄金图 |

## 版本相关事实

- `NRD_VERSION_DATE` 是 "9 October 2026"，v4.18.0 的 `README.md` 写到 REBLUR/RELAX/SIGMA 三族；`UPDATE.md` 是各版本的迁移说明（升级时先读最后几节）。
- 默认 `NRD_NORMAL_ENCODING=2`、`NRD_ROUGHNESS_ENCODING=1` 与 nova 的取值相同，所以 CMake 里的 FORCE 是显式声明而不是改动；若上游改默认值，这两行仍然保持不变。
- `CommonSettings::denoisingRange` 的库默认是 500000，nova 设 1e6（天空 viewZ 为 1e30，仍被排除）。
- `isMotionVectorInWorldSpace=false`、`motionVectorScale={1,1,0}`：运动矢量是 uv 空间的 2D 位移。
- NRD 的 `CMakeLists.txt` 在没有 `ShaderMake`/`MathLib` 目标时会 `FetchContent` 下载（固定在 `3f01623a…` 和 `v11` 标签）；nova 在 `third_party/CMakeLists.txt` 里先 `add_subdirectory(shadermake)`、`add_subdirectory(mathlib)` 提供目标，所以**配置时不联网**。升级 NRD 时这两个子模块必须同步到新 NRD 的 `CMakeLists.txt` 里写的提交/标签，否则着色器编译可能不兼容。
- 没有已知的允许警告白名单；`NRD_EMBEDS_DXBC_SHADERS=OFF` 避免了 FXC 依赖。

## 升级检查清单

1. 更新子模块：`third_party/nrd`（新标签）、`third_party/shadermake`（取新 NRD `CMakeLists.txt` 中 `ShaderMake/archive/<提交>.zip` 的提交）、`third_party/mathlib`（取其 `MathLib/archive/refs/tags/<标签>.zip` 的标签）；改 `VERSIONS.md` 的三行（NRD 的"版本"、ShaderMake 的"提交 (NRD x.y 所用)"、MathLib 的标签）并写 ADR。
2. 读 `third_party/nrd/UPDATE.md` 里新版本的小节：设置结构体字段改名、`ResourceType` 增减、`CommonSettings` 新字段（默认值是否仍合适）、`InstanceDesc` 的 space/register 规则。
3. 同步 `engine/render/src/nrd.cpp`：`toNvrhi(nrd::Format)` 是否覆盖了新格式；`external()` 是否覆盖新的输入类型；`CommonSettings` 字段是否改名；`/W4 /WX` 零警告。
4. 若 `NormalEncoding`/`RoughnessEncoding`/`ReblurHitDistanceParameters` 默认值变了：同步 `hybrid.slang` 的 `nrdPackNormalRoughness`、`nrdNormHitDist` 与 `third_party/CMakeLists.txt`。
5. 跑：`nova build`（NRD 着色器重编）、`nova accept P9`（P9-3 降噪稳定 FLIP ≤ 0.01、P9-8 零验证错误）、示例 32 的黄金图（`denoiser=nrd`，容差 0.09）、`nova test --golden`。
6. 同步本文：三个 `version=`、"版本"、"本文依据"，确认 `values[73]` 布局和"信号约定"仍成立。
