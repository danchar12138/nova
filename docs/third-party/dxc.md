<!-- nova-third-party: row="DirectX Shader Compiler" version="v1.10.2611" -->
# DirectX Shader Compiler（DXC：给 Slang 产出的 DXIL 签名，并编译 NRD 的 HLSL；不是 Slang 的前端）

| 项 | 内容 |
|---|---|
| 版本 | v1.10.2611（发布包 `dxc_2026_11_26.zip`） |
| 锁定位置 | `third_party/downloads.json` 条目 `dxc`（URL、sha256 `c3a3a2ae…`、`vendor_sha256`）；压缩包 `third_party/vendor/dxc.zip`；`third_party/VERSIONS.md` 的 "DirectX Shader Compiler" 行（引入阶段 P2，ADR 0005 第 2 条） |
| 本文依据 | `third_party/_downloads/dxc/` 的文件清单（`bin/x64/{dxc.exe,dxcompiler.dll,dxil.dll,dxv.exe}`、`inc/dxcapi.h`、`lib/x64/{dxcompiler.lib,dxil.lib}`、三份许可文件）；`third_party/_downloads/slang/bin/` 里 Slang 自带的 `dxcompiler.dll`/`dxil.dll`（与本包逐字节比较）；`third_party/CMakeLists.txt`（DXC、NRD 段）；`engine/gpu/src/shader_compiler.cpp`；`docs/architecture/gpu.md`；`tools/nova_tools/cmd_package.py`、`cmd_audit.py` |
| 许可 | University of Illinois/NCSA（LLVM；`LICENSE-LLVM.txt`），另有 `LICENSE-MS.txt`、`LICENCE-MIT.txt`（`downloads.json` 的 `license` 只写了 NCSA） |
| 引擎里的位置 | 没有直接的 C++ 调用点：`dxcompiler.dll`、`dxil.dll` 由 CMake 复制到 exe 旁（`third_party/CMakeLists.txt` 的 `NOVA_RUNTIME_DLLS_LIST`、`nova_copy_runtime_dlls`），Slang 在 `engine/gpu/src/shader_compiler.cpp` 的 `SLANG_DXIL` 目标里使用；`dxc.exe` 供 ShaderMake 编译 NRD 着色器（`third_party/CMakeLists.txt` 的 NRD 段 `DXC_PATH`） |

## 它在 nova 里做什么

- **运行时（开发机）**：着色器前端是 **Slang**（`slang.dll`/`slang-compiler.dll`，见 `slang.md`），nova 代码里**没有** `#include <dxcapi.h>`，也不调用 DXC 的 API。选 `SLANG_DXIL` 目标、`sm_6_6` 时，Slang 在运行时按名字加载 `dxcompiler.dll` 把它产出的 HLSL/DXIL 做后端编译，并用 `dxil.dll` 给 DXIL 容器**签名**（未签名的 DXIL 在 D3D12 上创建管线会被拒绝）。所以这两个 DLL 必须和 `nova.exe` 在同一目录（`docs/architecture/gpu.md`）。
- **构建期**：`dxc.exe`（`third_party/_downloads/dxc/bin/x64/dxc.exe`）被 ShaderMake 调用，把 NRD 的 HLSL 编成内嵌的 DXIL（见 `nrd.md`）；`dxil.dll` 必须与 `dxc.exe` 同目录。
- **不进发行包**：`nova package` 把 `dxcompiler`、`dxil` 列入 `RUNTIME_EXCLUDE`（`cmd_package.py`），`accept_p14.py` 检查包里没有它们；打包版用预编译的着色器（PSO 缓存，ADR 0017 第 6 条），不加载 Slang 也不加载 DXC。
- Slang v2026.23.1 的发布包 `bin/` 里自带一对 `dxcompiler.dll`/`dxil.dll`，**与本包 v1.10.2611 的逐字节相同**（`cmp` 验证）；nova 只复制 `third_party/_downloads/dxc` 的那一对。

## 引擎怎么接它

调用链：TS `createComputePipeline({file, entry})` / 材质着色器 → `gpu::ShaderCompiler::compile`（`shader_compiler.cpp`）→ Slang API（`createGlobalSession`、`createSession` 用 `TargetDesc{format=SLANG_DXIL, profile=findProfile("sm_6_6")}`、`loadModuleFromSourceString`、`findAndCheckEntryPoint`、`link`、`getEntryPointCode`）→ 在 Slang 内部调用 DXC → 返回已签名 DXIL 字节 → `CompiledEntryPoint::dxil` → `createShader`（NVRHI）。错误码：Slang 失败 `NV-SHADER-0001`，入口点找不到 `NV-SHADER-0002`；缺 `slang-compiler.dll` 的提示在 `ShaderCompiler::create`。

| 环节 | 位置 | 细节 |
|---|---|---|
| 复制 DLL | `NOVA_RUNTIME_DLLS_LIST` | `${NOVA_DXC_DIR}/dxcompiler.dll`、`dxil.dll`，`NOVA_DXC_DIR = third_party/_downloads/dxc/bin/x64`；缺 `dxcompiler.dll` 时 CMake 配置期 `FATAL_ERROR`（"Slang or DXC not found…run `nova fetch`"） |
| 着色器模型 | `shader_compiler.cpp` | 固定 `sm_6_6`（bindless `DescriptorHandle<T>` 依赖，ADR 0005 第 3 条）；`adapter.cpp` 要求设备 SM ≥ 6.6 |
| 签名 | Slang + `dxil.dll` | 没有任何 nova 代码参与；缺 `dxil.dll` 的后果：**未验证**（通用 DXC 行为是产出未签名容器） |
| NRD 着色器 | `third_party/CMakeLists.txt` | `DXC_PATH` 与 `SHADERMAKE_DXC_PATH` 都指向 `_downloads/dxc/bin/x64/dxc.exe`；`SHADERMAKE_FIND_DXC/DXC_VK/FXC/COMPILERS` 全 OFF，不让 ShaderMake 自找 |
| 发行 | `cmd_package.py`、`cmd_audit.py` | `RUNTIME_EXCLUDE` 含 "dxcompiler"、"dxil"；`DEV_ONLY` 清单含 `dxcompiler.dll`、`dxil.dll` |

## 开关与参数

| 位置 | 项 | 值 | 效果 |
|---|---|---|---|
| nova 代码 | 目标/模型 | `SLANG_DXIL` / `sm_6_6` | 固定，没有命令行或 nova.json 入口 |
| CMake | `NOVA_DXC_DIR` | `third_party/_downloads/dxc/bin/x64` | 同时是 DLL 复制源 |
| CMake | `DXC_PATH`、`SHADERMAKE_DXC_PATH` | `…/dxc.exe` | NRD 着色器编译器 |
| 环境 | DLL 查找 | exe 同目录 | 开发机必须有；发行包不带 |
| 命令 | `nova fetch` | 校验 `dxc.zip` | 缺文件时按 `vendor_sha256` 解压或下载 |

## 关键 API 速查

nova 没有直接使用 DXC 的 API，以下只是它对外提供的东西，供排查时对照（头文件 `third_party/_downloads/dxc/inc/dxcapi.h`）：

| 符号 | 说明 |
|---|---|
| `DxcCreateInstance(CLSID_DxcCompiler, …)` / `IDxcCompiler3::Compile` | DXC 的编译入口（`dxcompiler.dll` 导出）；nova 不调，由 Slang 调 |
| `IDxcValidator`（`DxcCreateInstance(CLSID_DxcValidator, …)`）、`DxcValidatorFlags_Default/InPlaceEdit/RootSignatureOnly/ModuleOnly`（`dxcapi.h` 第 868–879 行） | 验证并签名 DXIL；验证器实现在 `dxil.dll`；nova 不调，Slang 调 |
| `DXC_PART_DXIL`（`DXC_FOURCC('D','X','I','L')`） | DXIL 容器里的部件，`dxcapi.h` 第 118 行 |
| `dxc.exe -T cs_6_6 -E main …`、`dxv.exe` | 命令行编译 / 验证；手工调试 NRD 或检查 DXIL 签名时可用（`dxv.exe` 校验一个 DXIL 容器） |
| `dxcompiler.lib`、`dxil.lib` | 导入库；nova **不链接** |

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 办法 |
|---|---|---|
| `NV-SHADER-0001`，诊断 `error[E30015]: …` | Slang 前端语法/类型错误，与 DXC 无关（`errors.md`） | 看日志里的文件:行:列；旧的可运行着色器继续运行，直到文件再次可编译（热重载） |
| 启动时 "cannot create the Slang global session (slang-compiler.dll missing next to nova.exe?)" | Slang DLL 不在 exe 旁 | `nova build` 会复制；检查 `third_party/_downloads/slang/bin/` |
| 创建管线报着色器无效/未签名 | `dxil.dll` 不在 exe 旁（或与 `dxcompiler.dll` 版本不配对） | 保证两个 DLL 是同一个包里的一对；不要混用别处的 `dxil.dll`（**未验证**具体报错文本） |
| CMake 配置失败 "Slang or DXC not found" | `third_party/_downloads/dxc` 没取 | `nova fetch` |
| NRD 着色器编译报 DXC/签名错 | `dxc.exe` 旁缺 `dxil.dll`，或 `DXC_PATH` 错 | 用 `_downloads/dxc/bin/x64` 里的三件套（`dxc.exe`、`dxcompiler.dll`、`dxil.dll`），见 `nrd.md` |
| 发行包里出现 `dxcompiler.dll` | `RUNTIME_EXCLUDE` 被改 | `nova package --verify` / `accept_p14` 的检查会失败 |
| 打包版着色器编译失败 | 打包版根本不编译（预编译 + PSO 缓存，ADR 0017 第 6 条） | 查包内的着色器缓存是否完整，而不是找 DXC |
| 想用 `dxcapi.h` 直接编译 HLSL | 引擎的着色器语言是 Slang | 不要新增 DXC 直接调用；需要时先写 ADR（`AGENTS.md` 规则 1） |

## 版本相关事实

- v1.10.2611 的日期标识是 `dxc_2026_11_26`；Slang 2026.23.1 自带的 DXC 与它逐字节一致，说明二者配对发布；升级任一方后要重新比较（见清单）。
- DXC 在本项目里**只有两个角色**：给 Slang 的 DXIL 签名/后端，以及 NRD 的构建期编译器。着色器语言、反射、绑定布局全部来自 Slang。
- 没有允许的警告白名单；`dxc.exe` 只在构建 NRD 时运行（`--WX`，NRD 的 ShaderMake 参数里带）。
- SM 6.6 之上的新模型（如 6.10，Agility 1.621 已转正式）：nova 未使用，未验证。

## 升级检查清单

1. 取新发布包：改 `downloads.json` 的 `dxc`（URL、`sha256`、`vendor_sha256`，`nova fetch --vendor`）；改 `VERSIONS.md`；写 ADR。
2. 同时看 Slang 版本：`cmp third_party/_downloads/slang/bin/dxcompiler.dll third_party/_downloads/dxc/bin/x64/dxcompiler.dll` 不再相同时，确认 Slang 与新 DXC 兼容（Slang 的发布说明或实际编译全部着色器）。
3. 全量编译所有着色器：`nova test`（含着色器编译测试）、`nova accept P2`、`nova accept P5`、`nova accept P9`、`nova package --verify`（预编译着色器与 PSO 缓存重新生成）。
4. 重建 NRD 着色器（清掉 `nrd_shaders` 后 `nova build`），确认 `dxil.dll` 与 `dxc.exe` 同目录。
5. `nova lint`：`third-party-docs` 检查要求 `downloads.json` 的 `dxc` 条目含新版本号。
6. 同步本文的 `version=`、"版本"、"本文依据"、"版本相关事实"；检查 `cmd_package.py`/`cmd_audit.py` 的排除清单是否仍匹配 DLL 名。
