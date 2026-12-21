# third_party 版本锁定

每个依赖在引入它的阶段开始时锁定到当时的最新稳定版本，并记录在这里（PLAN §10.2）。
升级依赖必须写 ADR，并通过全部已验收阶段的测试。选型理由见 `docs/decisions/0003-p1-dependency-choices.md`。

**预编译二进制的压缩包放在仓库里**：`third_party/vendor/*.zip`（超过 90 MB 的拆成 `.partNNN`），由 `third_party/downloads.json` 的 `vendor_sha256` 锁定；`python tools/nova.py fetch` 优先用它们，没有网络也能从零构建（`nova fetch --vendor` 把 `_downloads` 里已下载的压缩包收进来）。其中 DLSS 模型、D3D12 Agility SDK、DirectStorage 是闭源再分发件（PLAN §10.3），**仓库公开发布前必须先核对这些许可**。
- STB 的 `stb_vorbis.c`（OGG Vorbis 解码，公有领域/MIT）随 `third_party/stb` 提供，由 `third_party/glue/stb_vorbis_impl.cpp` 编译。

| 名称 | 版本 | 提交哈希 | 许可 | 来源 | 引入阶段 |
|---|---|---|---|---|---|
| SDL3 | release-3.4.22 | 4efb4a0d95e8187a77f2574d197e6843e483c5bf | zlib | submodule `third_party/sdl` | P1 |
| NVRHI | main（无发布标签） | 648f745142a929a1a61c91799a3be1f6969bbcf8 | MIT | submodule `third_party/nvrhi` | P1 |
| enkiTS | v1.12 | 0289cf6ffce86697e1f46cb4eeca1c946bffec71 | zlib | submodule `third_party/enkits` | P1 |
| efsw | 1.7.3 | fe4253e421bdcbd3d468fae80eb4191f5222cbd2 | MIT | submodule `third_party/efsw` | P1 |
| Tracy | v0.15.0 | f2a4f2529e7e71844c9e434b877770a21ecf7587 | BSD-3-Clause | submodule `third_party/tracy`（仅 Profile 配置启用） | P1 |
| nlohmann/json | v3.12.0 | 55f93686c01528224f448c19128836e7df245f72 | MIT | submodule `third_party/json` | P1 |
| doctest | v2.5.3 | 2d0a9359a60c51affe2a9bebb1be1dca47868151 | MIT | submodule `third_party/doctest` | P1 |
| stb | master | 6b5799bae8a1fe3792691ef4b72ae26434c3e799 | MIT / 公有领域 | submodule `third_party/stb` | P1 |
| DirectX-Headers | v1.717.0-preview | d873b344dc540898868697245f100c2a67fe68d9 | MIT | submodule `third_party/directx-headers` | P1 |
| D3D12 Agility SDK | 1.621.0（SDKVersion 621） | nupkg sha256 560fb6b1904812529fb505a71840674ec1f34bbe48fba47729170370cdaf0141 | Microsoft 可再分发条款 | `nova fetch` 从 NuGet 下载到 `third_party/_downloads/agility` | P1 |
| V8 | 13.0.245.25 | NuGet 包 sha256 见 `third_party/downloads.json` | BSD-3-Clause | `nova fetch` 从 NuGet 下载 `v8-v143-x64` + `v8.redist-v143-x64`（ADR 0005） | P2 |
| Slang | v2026.23.1 | 发布包 sha256 见 `third_party/downloads.json` | Apache-2.0 WITH LLVM-exception | `nova fetch` 下载 GitHub 发布包 | P2 |
| DirectX Shader Compiler | v1.10.2611 | 发布包 sha256 见 `third_party/downloads.json` | LLVM/NCSA | `nova fetch` 下载；`dxcompiler.dll`、`dxil.dll` 放在 exe 旁 | P2 |
| esbuild | 0.28.2 | sha256 见 `third_party/downloads.json` | MIT | `nova fetch` 下载（打包 TypeScript 的子进程） | P2 |
| Node.js（便携） | 24.15.0 | sha256 见 `third_party/downloads.json` | MIT | `nova fetch` 下载，仅供 `nova check`/`nova lint` 运行 tsc | P2 |
| TypeScript | 6.0.3 | sha256 见 `third_party/downloads.json` | Apache-2.0 | `nova fetch` 下载 npm 包 | P2 |
| NVIDIA FLIP | 提交 d3ab02a4425eb167d8a4021b382a2bafc6e6c838 | 单头文件 FLIP.h（约 127 KB） | BSD-3-Clause | 复制到 `third_party/flip/FLIP.h`，由 `tools/flip` 编成 `nova_flip.exe`（ADR 0006） | P3 |
| Jolt Physics | v5.7.0 (cf16769bb0ede9c45d57d06068ff0689e9702f5c) | git 子模块 `third_party/jolt` | MIT | 静态库；开启 CROSS_PLATFORM_DETERMINISTIC（`engine/physics`） | P6 |
| Recast & Detour | v1.6.0 (6dc1667f580357e8a2154c28b7867bea7e8ad3a7) | git 子模块 `third_party/recast` | zlib | 静态库；Recast（烘焙）、Detour（查询）、DetourCrowd（群体）（`engine/nav`） | P6 |
| FreeType | VER-2-14-3 (0a0221a1347e2f1e07c395263540026e9a0aa7c7) | git 子模块 `third_party/freetype` | FTL（可选 GPL） | 静态库，只用它栅格化字形（`engine/ui`） | P6 |
| RmlUi | 6.3 (ba95ffe8bfb6370efb2cdcca927eaad4710c5413) | git 子模块 `third_party/rmlui` | MIT | 静态库，只做版面和命令合并，没有 GPU 代码（`engine/ui`） | P6 |
| miniaudio | 0.11.26 (877ea4a7c2601c7b0f2a44e83dfac42e6470fea6) | git 子模块 `third_party/miniaudio` | 公有领域 / MIT-0 | 单头文件，解码和设备输出（`engine/audio`） | P6 |
| meshoptimizer | v1.3 (a225a577) | git 子模块 `third_party/meshoptimizer` | MIT | 静态库；簇划分（`meshopt_buildMeshletsSpatial`）、簇分组、简化（`engine/asset` 的 `vgeo_*`） | P8 |
| DirectStorage | 1.4.0 | `third_party/downloads.json`（nupkg，sha256 校验）| 微软可再分发许可 | 运行时加载 `dstorage.dll`（exe 旁），GDeflate 烘焙与流送（`engine/script` 的 `vg_directstorage`，`engine/asset` 的 `vgeo_codec`） | P8 |
| NRD | v4.18.0 | git 子模块 `third_party/nrd` | NVIDIA RTX SDK 许可（源码可见） | 静态库，DXIL 着色器内嵌；集成层自己写（`engine/render/src/nrd.cpp`），不用 NRI | P9 |
| ShaderMake | 3f01623a (NRD 4.18 所用) | git 子模块 `third_party/shadermake` | MIT | 只用来编译 NRD 的着色器（用引擎自带的 DXC，不下载） | P9 |
| MathLib | v11 | git 子模块 `third_party/mathlib` | MIT | NRD 着色器的依赖 | P9 |
| NVIDIA Streamline | 2.14.16 | 清单与 sha256 见 `third_party/downloads.json`（`streamline`，手动条目；压缩包在 `third_party/vendor/`） | MIT（SDK）/ NVIDIA 许可（DLL） | 头文件和 `sl.*.dll`、`nvngx_dlss*.dll`；DLSS 超分、帧生成、Reflex（ADR 0008） | P5 |
| AMD FidelityFX ffx-api | 提交 7539ae8b6568ad29ed78a753404351daf3b5cca7 | 逐文件 sha256 见 `third_party/downloads.json`（`fidelityfx`） | MIT | 头文件加 `amd_fidelityfx_loader_dx12.dll`、`amd_fidelityfx_upscaler_dx12.dll`；FSR 3.1 超分（ADR 0008） | P5 |
| Streamline DLSS-RR 文件 | 2.14.16 | `tools/fetch_streamline_rr.py`（从 SDK zip 中按范围取 22 MB） | NVIDIA 许可 | sl.dlss_d.dll、nvngx_dlssd.dll | P9 |
| Manifold | v3.5.5 (32271a1a999ce721ffaf5ab10e9746ceeb696547) | git 子模块 `third_party/manifold` | MIT | 稳健封闭三角网格布尔运算（`engine/script`） | v3.40 |
