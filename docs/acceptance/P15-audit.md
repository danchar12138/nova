# 依赖审计报告（P15-6）

审计对象：`C:\Users\60459\Desktop\Sudio-Project\nova\build\_accept\clone\demos\open-world\.nova\package\open-world`（26 个文件）。分类见 `tools/nova_tools/cmd_audit.py`；偏离见 `docs/decisions/0018-p15-release.md`。

## 汇总

| 类别 | 含义 | 文件数 |
|---|---|---|
| built | 由本仓库源码编译（engine/） | 1 |
| prebuilt | 开源上游的预编译二进制，版本与哈希锁定，上游源码公开，二进制压缩包放在仓库的 third_party/vendor（见 ADR 0019） | 17 |
| closed | 闭源，且正好是 PLAN §10.3 列出的（DLSS 模型、D3D12 Agility SDK、DirectStorage） | 6 |
| data | 游戏数据与许可声明 | 2 |

## 逐文件

| 文件 | 大小 | 类别 | 组件 | 许可/依据 |
|---|---|---|---|---|
| `amd_fidelityfx_loader_dx12.dll` | 0.04 MB | prebuilt | AMD FidelityFX ffx-api (FSR 3.1) | MIT; pinned by commit and sha256 (ADR 0008) |
| `amd_fidelityfx_upscaler_dx12.dll` | 57.66 MB | prebuilt | AMD FidelityFX ffx-api (FSR 3.1) | MIT; pinned by commit and sha256 (ADR 0008) |
| `D3D12/D3D12Core.dll` | 4.95 MB | closed | D3D12 Agility SDK 1.621.0 | Microsoft redistributable terms; PLAN 10.3 platform layer |
| `data/game.pak` | 1.14 MB | data | the game's archive (project data, baked models, shader cache, bundled script) | the project's own |
| `dstorage.dll` | 0.21 MB | closed | DirectStorage 1.4.0 | Microsoft redistributable terms; PLAN 10.3 platform layer |
| `dstoragecore.dll` | 2.84 MB | closed | DirectStorage 1.4.0 | Microsoft redistributable terms; PLAN 10.3 platform layer |
| `icudtl.dat` | 10.47 MB | prebuilt | ICU data (V8 redistributable) | Unicode license; part of the V8 package |
| `icuuc.dll` | 1.69 MB | prebuilt | ICU (V8 redistributable) | Unicode license; part of the V8 package |
| `licenses/THIRD_PARTY.txt` | 0.09 MB | data | license notice | - |
| `nvngx_dlss.dll` | 58.96 MB | closed | NVIDIA DLSS models (super resolution, ray reconstruction, frame generation) | NVIDIA license; PLAN 10.3 closed list; fallback: own TAA, FSR 3.1, NRD |
| `nvngx_dlssd.dll` | 48.34 MB | closed | NVIDIA DLSS models (super resolution, ray reconstruction, frame generation) | NVIDIA license; PLAN 10.3 closed list; fallback: own TAA, FSR 3.1, NRD |
| `nvngx_dlssg.dll` | 7.51 MB | closed | NVIDIA DLSS models (super resolution, ray reconstruction, frame generation) | NVIDIA license; PLAN 10.3 closed list; fallback: own TAA, FSR 3.1, NRD |
| `open-world.exe` | 15.13 MB | built | the engine executable (engine/, this repository) | this repository |
| `sl.common.dll` | 0.84 MB | prebuilt | NVIDIA Streamline 2.14.16 | MIT (source public); pinned by sha256 (ADR 0008) |
| `sl.dlss.dll` | 0.42 MB | prebuilt | NVIDIA Streamline 2.14.16 | MIT (source public); pinned by sha256 (ADR 0008) |
| `sl.dlss_d.dll` | 0.44 MB | prebuilt | NVIDIA Streamline 2.14.16 | MIT (source public); pinned by sha256 (ADR 0008) |
| `sl.dlss_g.dll` | 0.64 MB | prebuilt | NVIDIA Streamline 2.14.16 | MIT (source public); pinned by sha256 (ADR 0008) |
| `sl.interposer.dll` | 0.65 MB | prebuilt | NVIDIA Streamline 2.14.16 | MIT (source public); pinned by sha256 (ADR 0008) |
| `sl.pcl.dll` | 0.36 MB | prebuilt | NVIDIA Streamline 2.14.16 | MIT (source public); pinned by sha256 (ADR 0008) |
| `sl.reflex.dll` | 0.39 MB | prebuilt | NVIDIA Streamline 2.14.16 | MIT (source public); pinned by sha256 (ADR 0008) |
| `third_party_abseil-cpp_absl.dll` | 1.65 MB | prebuilt | Abseil (V8 redistributable) | Apache-2.0; part of the V8 package |
| `third_party_icu_icui18n.dll` | 2.71 MB | prebuilt | ICU (V8 redistributable) | Unicode license; part of the V8 package |
| `third_party_zlib.dll` | 0.12 MB | prebuilt | zlib (V8 redistributable) | zlib license; part of the V8 package |
| `v8.dll` | 33.17 MB | prebuilt | V8 13.0.245.25 | BSD-3-Clause; NuGet package sha256 in third_party/downloads.json |
| `v8_libbase.dll` | 0.32 MB | prebuilt | V8 13.0.245.25 | BSD-3-Clause; NuGet package sha256 in third_party/downloads.json |
| `v8_libplatform.dll` | 0.11 MB | prebuilt | V8 13.0.245.25 | BSD-3-Clause; NuGet package sha256 in third_party/downloads.json |

## 静态链接的开源依赖（源码在本仓库的 git 子模块里）

| 子模块 | 上游 | 已检出文件数 |
|---|---|---|
| `third_party/sdl` | https://github.com/libsdl-org/SDL.git | 2194 |
| `third_party/nvrhi` | https://github.com/NVIDIA-RTX/nvrhi.git | 76 |
| `third_party/enkits` | https://github.com/dougbinks/enkiTS.git | 35 |
| `third_party/efsw` | https://github.com/SpartanJ/efsw.git | 99 |
| `third_party/tracy` | https://github.com/wolfpld/tracy.git | 612 |
| `third_party/json` | https://github.com/nlohmann/json.git | 1163 |
| `third_party/doctest` | https://github.com/doctest/doctest.git | 406 |
| `third_party/stb` | https://github.com/nothings/stb.git | 480 |
| `third_party/directx-headers` | https://github.com/microsoft/DirectX-Headers.git | 74 |
| `third_party/jolt` | https://github.com/jrouwe/JoltPhysics.git | 1279 |
| `third_party/recast` | https://github.com/recastnavigation/recastnavigation.git | 156 |
| `third_party/freetype` | https://github.com/freetype/freetype.git | 744 |
| `third_party/rmlui` | https://github.com/mikke89/RmlUi.git | 1183 |
| `third_party/miniaudio` | https://github.com/mackron/miniaudio.git | 198 |
| `third_party/meshoptimizer` | https://github.com/zeux/meshoptimizer.git | 117 |
| `third_party/nrd` | https://github.com/NVIDIA-RTX/NRD.git | 133 |
| `third_party/mathlib` | https://github.com/NVIDIA-RTX/MathLib.git | 20 |
| `third_party/shadermake` | https://github.com/NVIDIA-RTX/ShaderMake.git | 15 |

## 不在包里的开发工具

Slang、DXC、esbuild、Node（便携）、TypeScript、MSVC：只在开发和打包时使用，`nova package` 不复制它们（P14-5 检查）。

## §10.3 闭源清单对照

| §10.3 条目 | 本构建 |
|---|---|
| DLSS 模型 | 在包里（nvngx_dlss*.dll），有开源回退：自研 TAA、FSR 3.1、NRD（P5/P9 验收） |
| NRC 库 | 没有使用（SHaRC 推迟，ADR 0013） |
| XeSS 运行时 | 没有使用（可选模块未交付，ADR 0017） |
| NVAPI | 没有使用 |
| Nsight Aftermath | 没有使用（崩溃报告用 minidump + 自己的符号化） |
| D3D12 / Agility SDK / DirectStorage | 平台层，在包里 |
| MSVC、PIX、Nsight | 开发工具，不进包 |
