# third_party 版本锁定

每个依赖在引入它的阶段开始时锁定到当时的最新稳定版本，并记录在这里（PLAN §10.2）。
升级依赖必须写 ADR，并通过全部已验收阶段的测试。选型理由见 `docs/decisions/0003-p1-dependency-choices.md`。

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
