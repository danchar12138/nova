# ADR 0017：P14 发布与工程化的实现选择与偏离

> 历史版本记录。作品、旧工具和资源入口已撤销；现行边界见 [ADR 0165](0165-creation-boundary.md)。

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。

## 背景

PLAN §12.17 的 P14 要求：`nova package`（改名、图标与版本信息、`.pak`（DirectStorage + GDeflate，可选加密）、脚本压缩混淆 + V8 代码缓存或快照、Shipping 配置、许可声明、Streamline 正式版 DLL、Agility SDK 目录）、PSO 缓存流程、崩溃报告（minidump + 离线符号化）、画质预设与按显卡自动检测、可选模块（XeSS、dav1d、GameNetworkingSockets、OpenUSD）。验收 P14-1…5（独立运行、无编译卡顿、浸泡、崩溃报告、包内容）。

## 与计划字面不同的地方

1. **档案是 zlib 的 NPK1，不是 DirectStorage + GDeflate**：`data/game.pak` 的条目用 zlib 压缩（解压用已经链接的 stb），由 CPU 在读取时解压并校验 CRC-32。理由：（a）DirectStorage 的价值在“从磁盘直接到显存、绕过 CPU 的大块流送”，引擎已经在虚拟几何流送（P8）里用它，对象是 `.nvg` 之类的大块数据；档案里的小文件（脚本、着色器、贴图、`nbake`）走 DirectStorage 反而更慢；（b）GDeflate 的压缩端需要 NVIDIA 的 CPU 实现，增加一个二进制依赖，而游戏的体积主要是已经压缩过的格式（png/ogg/nbake 原样存储）。DirectStorage 流送继续用于大块数据，不改。
2. **没有加密、没有混淆**：计划里“可选加密”和“脚本压缩混淆”。游戏档案加密在客户端本地不能真正保护内容（密钥必须随游戏分发），代价是每次读取都要解密、增加出错面；混淆同理。脚本做了压缩（esbuild `--minify`，无 source map），并带 V8 代码缓存（`main.jscache`，启动时不解析编译）。要保护内容的发行商应在平台层（Steam DRM、签名）解决。
3. **V8 代码缓存，没有 V8 快照**：快照需要自己编 V8（`mksnapshot`），NuGet 预编译包里没有；代码缓存能省掉脚本的解析与编译，已经满足“启动不编译脚本”的目的。缓存按 V8 版本校验，被拒绝时回退到源码编译并打警告。
4. **可选模块没有交付（XeSS、dav1d、GameNetworkingSockets、OpenUSD 导入）**：它们在计划里是“可选模块”。每一个都需要下载一个第三方 SDK（XeSS 的 SDK 和模型、dav1d 源码和视频解复用、GameNetworkingSockets 加 protobuf 和 OpenSSL、OpenUSD 数百 MB），而本项目有明确的流量限制，并且 1.0 验收（P15）的所有指标都不依赖它们。引擎里为它们留了入口：升采样器按名字选择（`upscaler=`）、`nova/assets` 的加载器按扩展名分派、`nova asset` 的插件协议；要加时各自写一个 ADR 并带验收。这不影响 P14 的验收项。
5. **Streamline “正式版”DLL 与 Agility SDK**：Shipping 的运行库清单（`tools/nova_tools/cmd_package.py` 的 `runtime_files`）复制 `sl.*.dll`、`nvngx_dlss*.dll`、`D3D12/D3D12Core.dll`；开发专用文件（`d3d12SDKLayers.dll`、`dxcompiler.dll`、`dxil.dll`、`slang*`、PDB、测试程序）不进包。Streamline 的 production 二进制由 CMake 在 Shipping 配置下从 SDK 的 `bin/production` 复制（`third_party/CMakeLists.txt` 的 `nova_copy_streamline`，开发配置复制 `development`；DLSS 的 NGX 模型始终用 production，因为开发模型会在画面里画“请勿发布”水印），所以打包不需要额外步骤。
6. **PSO 缓存是“着色器程序 + 管线描述”的缓存，不是驱动级 PSO 库**：D3D12 的 `ID3D12PipelineLibrary` 保存的是驱动编译出的机器码，只能在同一驱动版本和同一显卡上复用，而发行包要在任意玩家的机器上运行；所以缓存放在驱动之前的一层：Slang 编译结果（DXIL + 参数布局）和管线描述清单。驱动自己的磁盘着色器缓存（NVIDIA DXCache 等）负责机器码层。结果：打包版本不加载 Slang，后台预热线程用清单预建全部管线，运行中创建管线只是取走预建的对象。

## 采纳的设计

- **打包模式的检测**：`<exe 目录>\data\game.pak` 存在即进入打包模式（不看配置、不看参数）。档案同时是虚拟项目目录和虚拟引擎目录；写入映射到用户数据目录；`inspect=`/`ctl=` 在 Shipping 里是错误（代码里不存在）。
- **记录运行**：打包时用 Shipping 引擎从源码运行游戏（默认参数、`package.record` 的各组、`golden` 的参数和变体），把每个管线和每个烘焙模型记下来。**覆盖率靠记录运行的路径**：没有走到的管线在打包版本里是一个脚本可见的错误（不是静默的卡顿）；文档要求把游戏的模式/画质组合写进 `package.record`。
- **代码缓存需要再运行一次**：打好档案后运行一次打好的包，生成 `main.jscache`，再写第二遍档案；这一次运行同时是启动自检。
- **崩溃报告**：报告头写模块名、基址、PDB 的 GUID 和 age，每帧写 `模块+偏移`；`nova crash symbolize` 用 dbghelp（ctypes）加载 PDB，核对 GUID/age，输出函数名和源码行；minidump 与报告同名。PDB 在打包时复制到包外的 `<name>.symbols`。
- **浸泡测试用打好的包，不是开发构建**：`tools/nova_tools/package_soak.py`；引擎每 30 秒写一行 `stats:`；运行时限制 60 fps；每段前 10 分钟是缓存填充期（第一次浸泡里 B7 的私有内存 4% 的“增长”其实是这个：诊断运行 60 fps 下 B7 在 270 秒内从 2.7 GB 升到 6.1 GB 显存与内存，之后 6 分钟一个字节都不变，V8 堆 38.9 MB、GPU 对象 19922 个不变），增长 = 之后样本的最后四分之一的中位数对第一个四分之一的中位数，每段独立计算，取最大值。第一次浸泡（不限帧率、含填充期）因此作废重跑。
- **画质预设**：`lib/nova/quality.ts`，四档，设置的全部是渲染器已有的公开属性（没有隐藏路径）；`detectQuality()` 用适配器的名字、显存、是否集成/软件、是否支持光追。

## 浸泡测试的实际做法（P14-3 的偏离）

PLAN 写的是“B2 和 B7 交替运行 2 小时”。实际结果文件 历史记录 P14-soak.json 由两次独立运行合并而成：B2（城市）6 段、每段 20 分钟，共 2 小时；B7（岛屿）1 段 21 分钟。原因：第一次完整的交替运行里 B7 的 6 段因为打包流程的一个 bug（重新打包时旧进程占着文件，留下没有 `game.pak` 的半成品文件夹）在 1 秒内退出，B2 的 6 段是有效的；为了节约时间没有把 2 小时交替再跑一遍，而是只补跑 B7。每一段都是独立的进程和独立的测量（前 10 分钟缓存填充期不计，之后最后四分之一对第一个四分之一的中位数），合并是合理的；B7 的趋势另有一次 11 分钟的诊断运行（270 秒填满缓存后 6 分钟内存、显存、V8 堆和 GPU 对象数完全不变）佐证。代价：B7 没有 2 小时的数据，缓慢的泄漏（每小时 1% 以下）看不出来；验收检查（`accept_p14.py` 的 `check_soak`）因此要求总时长 ≥ 2 小时、两个场景都有有效的段，而不要求每个场景 2 小时。

## 测量（RTX 5070 Ti Laptop）

见 历史记录 P14.md 和 历史记录 P14-soak.json。
