<!-- nova-third-party: row="Slang" version="v2026.23.1" -->
# Slang（着色器语言和编译器：`.slang` 在运行时编成 DXIL，并给出参数块反射）

| 项 | 内容 |
|---|---|
| 版本 | v2026.23.1（`include/slang-tag-version.h`：`SLANG_TAG_VERSION "2026.23.1"`），GitHub 发布包 `slang-2026.23.1-windows-x86_64.zip` |
| 锁定位置 | `third_party/downloads.json` 条目 `slang`（url、sha256、`vendor_sha256`）；压缩包 `third_party/vendor/slang.zip`；解压到 `third_party/_downloads/slang/`；`third_party/VERSIONS.md` 的 Slang 行。DXIL 后端是另一个条目 `dxc`（v1.10.2611，`dxcompiler.dll`/`dxil.dll`） |
| 本文依据 | `third_party/_downloads/slang/include/{slang.h,slang-tag-version.h}`、`.../share/doc/slang/user-guide/{03-convenience-features,04-modules-and-access-control,08-compiling,09-reflection}.md`、`.../share/doc/slang/{command-line-slangc-reference,target-compatibility}.md`；`engine/gpu/src/{shader_compiler.cpp,gpu.cpp,shader_cache.cpp}`、`engine/gpu/include/nova/gpu/{shader_compiler.h,gpu.h}`、`third_party/CMakeLists.txt`、`lib/nova/gpu.ts`、`lib/shaders/**/*.slang`、`examples/{01-compute-pattern,02-mesh-shader-triangle}/shaders/` |
| 许可 | Apache-2.0 WITH LLVM-exception（包内 `LICENSE`、`LICENSES/`、`third-party-notices/`） |
| 引擎里的位置 | `engine/gpu/src/shader_compiler.cpp`（`ShaderCompiler`）、`engine/gpu/src/gpu.cpp`（`buildPipeline`、`shadersChanged`、`reloadAllShaders`）、`engine/gpu/src/shader_cache.cpp`；TS 侧参数打包 `lib/nova/gpu.ts`；引擎自带着色器 `lib/shaders/`（`blit.slang`、`debugdraw.slang`、`nova/*.slang`） |

## 它在 nova 里做什么

脚本调用 `new ComputePipeline({ file })`/`GraphicsPipeline` 时，C++ 的 `ShaderCompiler` 用 Slang 的 COM API 把 `.slang` 编成 **SM 6.6 的 DXIL**（Slang 经 DXC 的 `dxcompiler.dll`/`dxil.dll` 出 DXIL 并签名），同时用反射把参数块（`ConstantBuffer<Params> p : register(b0)`）描述成 JSON，TS 侧据此打包。资源通过 SM 6.6 的 `DescriptorHandle<T>` 以堆下标访问（bindless，见 [ADR 0005](../decisions/0005-v8-prebuilt-and-bindless-model.md) 第 3 条、[gpu.md](../architecture/gpu.md)）。打包版本（`data/game.pak`）**不加载 Slang**：直接读档案里预编译的 DXIL（pitfalls 88、[package.md](../architecture/package.md)）。

## 引擎怎么接它（调用链）

1. `Gpu::create`（`gpu.cpp`）：搜索路径 = `[engineShaderDir (=<引擎>/lib/shaders), shaderDir (=<项目>/shaders)]`；非打包时 `ShaderCompiler::create(search)` → `slang::createGlobalSession`（失败报 `NV-SHADER-0001`，提示 `slang-compiler.dll` 不在 exe 旁）。
2. `Impl::buildPipeline`：`resolveShader(file)` → 组装 `EntryPointRequest{name, stage}`（图形管线要求 `vertexEntry` 与 `meshEntry` 恰好给一个，可选 `amplificationEntry`、`pixelEntry`）→ 缓存键 `portableShaderId|entry:stage,…|defines` → `ShaderCache::load`，未命中才 `ShaderCompiler::compile` 并 `ShaderCache::store`。
3. `ShaderCompiler::compile`（每次都重新读文件）：`SessionDesc`（目标 `SLANG_DXIL`、profile `sm_6_6`、`defaultMatrixLayoutMode = SLANG_MATRIX_LAYOUT_COLUMN_MAJOR`、`searchPaths` = 引擎库目录 + 项目 shaders + 该文件所在目录、`preprocessorMacros` = 管线的 `defines`）→ `loadModuleFromSourceString(模块名=文件名去扩展名, 路径, 源码)` → 每个入口 `findAndCheckEntryPoint` → `createCompositeComponentType` → `link` → `getEntryPointCode(i, 0)` → `getLayout(0)`。
4. 反射 `describeParameters`：先找 `ConstantBuffer<…>` 全局参数，否则取隐式 `$Globals`；`describeType` 递归输出 `struct/array/vector/matrix/scalar/handle` 的 size、offset、stride、`columnMajor`。`getComputeThreadGroupSize` 给 `threadGroupSize`。依赖集合 = 文件本身 + `module->getDependencyFilePath(i)`（所有 import 过的文件），热重载靠它判断哪些管线受影响。
5. `Gpu::shadersChanged(files)`（宿主在 `.slang/.slangh/.hlsl` 变化 15 ms 静默后调用）：只重建依赖命中的管线，成功才替换，失败写 `NV-SHADER-0001`（`src` 从 `--> 文件:行:列` 提取，`diagnosticSource`），旧管线继续跑。`ctl reload what=shaders` 走 `reloadAllShaders`。
6. TS：`lib/nova/gpu.ts` 按 `PipelineInfo.layoutJson` 写参数块；`uint2` 字段接受资源对象（`DescriptorHandle<T>` 在反射里就是 `uint2`，pitfalls 11）；读写视图要传 `.uav`（pitfalls 19）。

## 开关与参数（nova.json / 命令行 / CMake 选项 / 宏）

| 名称 | 默认 | 效果 |
|---|---|---|
| `ComputePipelineDesc.defines`（TS，字符串数组） | `[]` | 作为预处理宏传给 Slang；`"A=3"` 给值，不带 `=` 的值为 `"1"`。渲染器在 `SceneAccel.supported`（DXR 1.1）时定义 `NOVA_RT`。**只对计算管线生效**，图形管线的 `defines` 恒为空（`buildPipeline`） |
| 目标 profile | 固定 `sm_6_6` | 改它要同时看 `DescriptorHandle` 的 `_sm_6_6` 能力门槛（见版本相关事实） |
| 矩阵布局 | 固定列主序 | `SessionDesc.defaultMatrixLayoutMode`；TS 侧打包按反射的 `columnMajor` 决定摆放，`Matrix4.elements` 直接可传 |
| 参数块上限 | `kMaxParamBytes = 128` | root constants；超过要把数据放进缓冲再用句柄访问（EnvData 的做法，pitfalls 43）；push constants 大小必须与着色器声明一致（pitfalls 10） |
| 着色器目录 | 项目 `shaders/` + 引擎 `lib/shaders/` | `import nova.common;` 从 `lib/shaders/nova/common.slang` 找 |
| `nova run ... validation=gbv` | 关 | 排查描述符类型和状态错误（pitfalls 19 的做法） |
| 运行库 | `NOVA_RUNTIME_DLLS_LIST` | `slang-compiler.dll slang-rt.dll slang.dll slang-glsl-module.dll slang-glslang.dll dxcompiler.dll dxil.dll`，加整个目录 `slang-standard-module-2026.23.1/` 都要在 `nova.exe` 旁（`nova_copy_runtime_dlls`） |
| 开发缓存 | `<项目>/.nova/shadercache` | 按依赖文件内容哈希校验，编辑后自动失效；打包缓存**不会**自动失效，改了着色器要重新 `nova package`（pitfalls 87） |

## 关键 API 速查

- `slang::createGlobalSession` / `IGlobalSession::createSession(SessionDesc)` / `findProfile("sm_6_6")`：`slang.h`；`shader_compiler.cpp`。
- `ISession::loadModuleFromSourceString(name, path, source, &diag)`、`IModule::findAndCheckEntryPoint(name, SlangStage, &entry, &diag)`、`createCompositeComponentType`、`IComponentType::link`、`getEntryPointCode`、`getLayout`：编译主链。
- 反射：`ProgramLayout::getParameterByIndex/getGlobalParamsVarLayout/getEntryPointByIndex`、`TypeLayoutReflection::getKind/getFieldByIndex/getSize(SLANG_PARAMETER_CATEGORY_UNIFORM)/getMatrixLayoutMode`；`DescriptorHandle<T>` 的 kind 落到 `default` 分支，当作 8 字节 `{堆下标, 0}`。
- 着色器写法（样例）：计算 `examples/01-compute-pattern/shaders/pattern.slang`（`DescriptorHandle<RWTexture2D<float4>> output` + `[numthreads]`）；图形 `lib/shaders/blit.slang`（`[shader("vertex")]`/`[shader("pixel")]`）；mesh `examples/02-mesh-shader-triangle/shaders/triangle.slang`（`[outputtopology("triangle")]`、`SetMeshOutputCounts`）；NonUniform 的堆下标访问 `lib/shaders/nova/common.slang` 的 `rawBuffer/texture2D/samplerState`（`DescriptorHandle<T>(uint2(NonUniformResourceIndex(i), 0))`）。
- 入口属性：`[shader("compute"|"vertex"|"pixel"|"mesh"|"amplification")]`；`stageName`/`ShaderStage` 在 `shader_compiler.h`。
- 命令行（排查用，不需要经过引擎）：`third_party/_downloads/slang/bin/slangc.exe <文件> -target dxil -profile sm_6_6 -entry <名> -stage compute -I lib/shaders`；选项见 `share/doc/slang/command-line-slangc-reference.md`（`-D`、`-I`、`-entry`、`-profile`、`-stage`、`-target`、`-matrix-layout-column-major`、`-reflection-json`、`-dump-ir` 均存在）。该命令本文没有实际运行过，未验证。

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 办法 |
|---|---|---|
| 日志 `NV-SHADER-0001`，文本形如 `error[E30015]: … --> 文件:行:列` | Slang 报语法/类型错（E30015 是 gpu.md 记录的未定义标识符例子） | 按 `--> 文件:行:列` 改；热重载失败会保留旧管线，改好保存即可 |
| `NV-SHADER-0002` | 文件或入口点找不到（路径相对 `shaders/`，入口名要与 `[shader(...)]` 函数同名） | 查路径和 `entry`，入口名区分大小写 |
| `NV-GPU-0007` "graphics pipeline needs exactly one of vertexEntry or meshEntry" | 图形管线 `vertexEntry` 与 `meshEntry` 同时给或都没给（`buildPipeline`） | 二选一；mesh 管线再配 `pixelEntry`，可选 `amplificationEntry` |
| 缓冲写了但下一次 dispatch 读不到，或偶发 `DXGI_ERROR_DEVICE_HUNG` | 读写缓冲参数传了普通 `GpuBuffer`，拿到 SRV 下标，图没有放 UAV 屏障（pitfalls 19） | 参数里传 `.uav`；`validation=gbv` 会报 "Descriptor type doesn't match shader register type" |
| 调试层报资源状态错误，白图/黑图 | 资源只经堆下标被读（如 `texture2D(i)`），GPU 层不知道它被用（pitfalls 46） | 把它作为一个不使用的参数绑定一次（touch 技巧；`touch.slang`、`hybrid_touch.slang`） |
| `NV-GPU-0007` "parameter … is a resource handle" 或字段长度/类型错误 | `DescriptorHandle<T>` 反射为 `uint2`，TS 按字段路径校验 | 传 `GpuTexture/GpuBuffer/GpuSampler`（读写用 `.uav`）；字段名要与 Slang 结构一致 |
| mesh shader 管线 "Failed to create a meshlet pipeline state object" | 像素着色器读 `SV_PrimitiveID`，mesh 着色器没把它当图元属性输出（pitfalls 48） | `out primitives PrimOut prims[]`，`prims[t].id = t`；`SetMeshOutputCounts` 只调用一次 |
| 打包版运行时报 "is not in the packaged shader cache" | 记录运行没有创建过这条管线；包里没有 Slang（pitfalls 85、88） | 用 `package.record` 参数组或更长 `package.frames` 覆盖；新功能要看 `buildPipeline` 的 `packagedShaders` 分支 |
| 改了 `.slang` 但打包版画面没变 | 打包缓存不随源码失效（pitfalls 87） | 重新 `nova package`（默认重新记录） |
| 新 `.slang` 文件 `import nova.xxx` 找不到 | 引擎库文件放在 `lib/shaders/nova/`，模块名 = 目录.文件名 | 与现有文件一致：`import nova.post_common;` 对应 `post_common.slang`（官方文档称标识符语法会把 `_` 译成 `-`，但仓库里下划线写法实测可用，原因未验证） |
| CPU 与 GPU 噪声不一致 | 32 位整数运算语义不同（pitfalls 81） | JS 用 `Math.imul`/`>>> 0`；同时改 `noise.ts` 和 `noise.slang`，跑 `compareNoise` |

## 版本相关事实

- `DescriptorHandle<T>`：官方文档（`user-guide/03-convenience-features.md`）说在 HLSL/GLSL/SPIR-V 目标上降级成 `uint2`，下标索引全局描述符堆；HLSL 目标上能力门槛是 `_sm_6_6`（`generated/design/target-pipelines/hlsl.md`），所以 profile 不能低于 `sm_6_6`。也接受 `ResourceDescriptorHeap[i]` 作为输入语法，nova 没用。
- 没有 `module` 声明、没有 `__include`、没有可见性修饰符的文件按“旧式模块”处理，所有符号 public（`04-modules-and-access-control.md` 的 Legacy Modules）；nova 的 `lib/shaders` 全是这种写法（`grep` 不到 `^module`/`^__include`）。一旦在文件里加 `module`、`__include` 或 `public/private/internal`，该文件就脱离旧式规则，只能 `import` 主文件，且要显式 `public`。
- 官方默认矩阵布局文档写“默认行主序”（`a1-01-matrix-layout.md`），nova 在 `SessionDesc` 上显式设为列主序；不要在着色器里依赖默认值。
- `user-guide/09-targets.md` 里有一句 “Slang does not currently support mesh shaders”，是过时文字：本版本能编 mesh/amplification 到 DXIL（`vg_raster.slang`、示例 02 在用）。
- `-dump-*`、`experimental.workgraph` 等是实验功能，nova 不使用。
- `slang-llvm.dll`、`slangd.exe`、`gfx.dll` 在包里但不随引擎复制。
- 包内文档在 `third_party/_downloads/slang/share/doc/slang/`（深入问题先查这里）：`user-guide/03-convenience-features.md`（`DescriptorHandle`、指针、泛型便利特性）、`04-modules-and-access-control.md`（module/import/__include）、`05-capabilities.md`（能力与 `[require]`）、`08-compiling.md`（编译 API、slangc）、`09-reflection.md`（反射 API）、`a1-01-matrix-layout.md`、`target-compatibility.md`（各目标支持矩阵，含 SM 要求）、`wave-intrinsics.md`、`command-line-slangc-reference.md`、`faq.md`、`generated/design/`（编译器内部设计，含 `target-pipelines/hlsl.md`）；语言规范已搬到外部仓库（`language-reference/README.md` 只有指针，本机无法查阅，未验证）。

## 升级检查清单

1. `third_party/downloads.json` 的 `slang`：`url`（版本号出现在路径和文件名里）、`sha256`、`license` 字符串；同时确认 `dxc` 条目是否要随之升级（Slang 的 DXIL 后端依赖它）；`nova fetch --vendor` 重写 `third_party/vendor/slang.zip` 并更新 `vendor_sha256`。
2. `third_party/CMakeLists.txt` 第 214 行 `NOVA_SLANG_STD_MODULE_DIR` 写死了目录名 `slang-standard-module-2026.23.1`（随版本变），以及 `NOVA_RUNTIME_DLLS_LIST` 里的 DLL 清单；用新包 `bin/` 核对。
3. 同步 `third_party/VERSIONS.md` 的 Slang 行、本文 marker 与版本行、`docs/decisions/0005` 引用处、`docs/architecture/gpu.md`。
4. API 回归点：`shader_compiler.cpp` 里的 `SessionDesc` 字段、`TypeReflection::Kind`（`DescriptorHandle` 是否仍落在 default 分支）、`findAndCheckEntryPoint`、诊断文本格式 `--> 文件:行:列`（`diagnosticSource` 的正则依赖它）。
5. 重新验收：`nova test`（含黄金图）、`nova accept P2`（Slang 编译/热重载）、`examples/01`、`02`（mesh）、`16-custom-pass`、`09-slang-material`；`compareNoise`（CPU/GPU 噪声）；`nova package --verify` 一个带光追的演示以重建着色器缓存；`nova lint`。
6. 用 `validation=gbv` 跑一遍光追与 bindless 的场景，确认新版本没有改变 `DescriptorHandle` 的降级（尤其 NonUniform 访问）。
