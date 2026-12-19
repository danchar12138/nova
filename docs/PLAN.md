> 历史冻结设计，适用范围为原 P0–P15。2026-12-19 起当前目标、开发范围与顺序由 [唯一现行计划](roadmap-look.md) 和 ADR 0074 接替。以下原始正文保留，里面的全仓库适用范围不再支配新路线。

# nova 引擎定版计划书

| 项 | 内容 |
|---|---|
| 文档版本 | 1.0（定版） |
| 定版日期 | 2026-12-04 |
| 状态 | **冻结**：正文不再修改，变更规则见 §1.6 |
| 适用范围 | 本仓库的全部开发工作 |
| 引擎名称 | nova |
| 许可 | 引擎自有代码 MIT；第三方依赖按 §10 |

---

## 目录

1. 总则
2. 平台、硬件与工具链
3. 总体架构
4. 渲染架构
5. 脚本与 API
6. 模拟与玩法系统
7. 资源管线
8. 工具链：CLI、控制协议、测试
9. 项目结构与数据格式
10. 第三方依赖与透明度
11. 质量、性能与 AI 易用性指标
12. 开发阶段与验收
13. 工程规范
14. 风险与对策
- 附录 A：已知坑（来自以往项目的经验）
- 附录 B：勘误与追加记录

---

## 1. 总则

### 1.1 愿景

nova 是一个只面向 Windows PC 的高性能游戏引擎，要求同时做到三件事：

1. **行业顶级的画质和性能**：实时路径追踪、虚拟化几何、DLSS 4 全家桶，画质对标当代一线商业引擎。
2. **最高的 AI 易用性**：AI 只靠阅读本仓库的明文源码、类型定义和示例，就能独立开发游戏，并且能自己运行、观察、验证结果，不依赖外部 skill 或训练语料。
3. **最大的透明度和自由度**：除厂商闭源组件外全部明文；框架做浅，不替游戏做决定，引擎能做到的事，游戏代码同样能做到。

### 1.2 核心形态

- **纯 CLI**：没有 GUI 编辑器。所有操作都通过命令行完成，所有状态都是文本。
- **C++ 核心 + TypeScript 主体**：C++ 只负责硬件、性能关键和多线程部分；渲染管线、场景 API、游戏框架和游戏逻辑都用 TS 和 Slang 编写，都是明文、可热重载。
- **Three.js 风格 API**：对象名称、构造方式和属性语义与 Three.js 保持一致，让 AI 已有的知识可以直接迁移。

### 1.3 设计原则

后文用 D 编号引用这些原则（D 表示设计原则，与开发阶段的 P 编号区分）。

| 编号 | 原则 | 含义 |
|---|---|---|
| **D1** | 文本即真相 | 项目配置、场景、材质、输入映射、存档、测试和回放全部是文本文件。没有只存在于编辑器或二进制文件里的状态 |
| **D2** | 全部明文 | 引擎自有代码和开源依赖以源码形式存在于仓库（子模块），闭源部分单独列清单（§10.3） |
| **D3** | 浅框架 | 高层 API 是可选的便利层，并且是用公开的低层 API 写成的 TS 源码。不强制 ECS，不强制游戏框架，不硬编码上限 |
| **D4** | 无特权接口 | 引擎内置功能（渲染管线、材质、后处理）和游戏代码使用同一套公开 API，不存在游戏代码用不到的内部接口 |
| **D5** | 可观测 | AI 能看到运行结果：截图、连续帧拼图、录像、调试可视化、结构化日志、性能数据 |
| **D6** | 可操作 | AI 能在游戏运行时操作它：执行代码、注入输入、暂停和逐帧推进、读写参数 |
| **D7** | 可验证 | 所有结论都能用命令验证：单元测试、黄金图、输入回放、确定性模拟、性能基准、画质度量 |
| **D8** | 快速迭代 | TS、Slang、资源和配置都能热重载；启动到第一帧截图不超过 3 秒 |
| **D9** | 永不阻塞 | 任何情况都不弹模态对话框。错误写进日志并以可程序处理的方式返回，脚本出错时引擎继续运行 |
| **D10** | 画质有真值 | 路径追踪参考渲染器是画质真值，各渲染模式的画质都用客观指标对比真值 |

### 1.4 范围

1.0 版本包含：

- Windows 10 22H2 及以上、Windows 11，x64，D3D12。
- 三种渲染模式：实时路径追踪、混合光追、光栅（§4.1），加上一个参考路径追踪器。
- §4.6 列出的全部渲染功能。
- 物理、寻路、动画、音频、UI、输入、存档、确定性模拟。
- 资源管线、程序化生成、外部 AI 素材生成接口。
- 完整的 CLI、实时控制协议、测试与验收工具。
- 打包发布。

### 1.5 非目标

以下内容在 1.0 中**明确不做**：

| 不做 | 原因 |
|---|---|
| Web、移动端、主机、macOS、Linux | 专注 Windows PC 的性能和画质 |
| Vulkan 后端 | 1.0 只做 D3D12。NVRHI 保留了以后扩展的可能，但不在本计划内 |
| GUI 场景编辑器 | 违反 D1：编辑器状态对 AI 不透明 |
| 可视化脚本 | 对 AI 不透明 |
| 烘焙光照贴图 | 全部使用实时 GI；最低硬件要求（§2.2）保证所有支持的显卡都有光追能力 |
| VR / XR | 不在范围内 |
| 内置多人游戏框架 | 只提供可选的底层网络库封装（P14） |
| 模组系统 | 不在范围内 |

### 1.6 计划书的使用方法与变更控制

1. **本计划书是最终目标和验收依据。** 开发按 §12 的阶段顺序推进，每个阶段按该节的验收标准验收。
2. **正文冻结。** 目标、原则、架构、阶段划分和验收标准都不修改。
3. **实现细节写进 ADR。** 计划书没有规定的具体选择（内部数据结构、库的具体版本、算法细节）记录在 `docs/decisions/NNNN-标题.md`，格式见 `docs/decisions/0000-template.md`。
4. **外部条件变化时用 ADR 替代。** 如果某个依赖停止维护、许可变更或驱动不支持，在 ADR 中记录替代方案。**替代方案必须满足原有的验收标准。**
5. **勘误只追加。** 发现事实错误时，在附录 B 中追加勘误条目，不修改正文。
6. **验收记录。** 每个阶段的验收报告由 `nova accept` 生成到 `docs/acceptance/PNN.md`，你签字确认后打 tag（§13.4）。

### 1.7 术语表

| 术语 | 含义 |
|---|---|
| L0 到 L4 | 引擎分层，见 §3.1 |
| 参考路径追踪器 | 累积式离线质量路径追踪，作为画质真值（§4.9） |
| PT / 混合 / 光栅 | 三种实时渲染模式（§4.1） |
| Render Graph | 渲染图：用 TS 声明 pass 和资源依赖，由 C++ 编译和执行（§4.2） |
| ctl | 实时控制协议及其命令行客户端（§8.3） |
| 黄金图 | 已确认正确的参考截图，用于回归测试 |
| FLIP | NVIDIA 开源的图像差异感知度量（ꟻLIP），值域 0 到 1，越小越接近 |
| 基准场景 B1 到 B8 | 用于性能和画质验收的固定场景（§11.1） |
| 参考机 | 用于性能验收的开发机（§2.3） |
| ADR | 架构决策记录（Architecture Decision Record） |
| 句柄 | 64 位代际 ID，TS 通过它引用原生对象（§3.6） |

---

## 2. 平台、硬件与工具链

### 2.1 目标平台

- Windows 10 22H2 及以上、Windows 11（推荐 23H2 及以上）。
- 只支持 x64。
- 图形 API：D3D12，使用 Agility SDK 获取最新特性。

### 2.2 GPU 能力分级

**必需能力**（不满足则 `nova doctor` 报错并拒绝启动）：

| 能力 | 要求 | 典型显卡 |
|---|---|---|
| Feature Level | 12_2（DirectX 12 Ultimate） | NVIDIA RTX 20 系及以上、AMD RX 6000 系及以上、Intel Arc，以及 RDNA2 及以上的核显 |
| Shader Model | 6.6 及以上 | 同上 |
| 资源绑定 | Tier 3，支持 ResourceDescriptorHeap（全 bindless） | 同上 |
| 网格着色器 | Tier 1 | 同上 |
| 光线追踪 | DXR 1.1 | 同上 |
| VRS | Tier 2 | 同上 |
| Sampler Feedback | Tier 0.9 及以上 | 同上 |

**可选能力**（有则启用，无则自动走回退路径，回退路径同样要验收）：

| 能力 | 用途 | 回退方案 |
|---|---|---|
| Work Graphs（SM 6.8） | GPU-driven 生成工作 | ExecuteIndirect |
| DXR 1.2：OMM、SER | 透明贴图光追加速、着色重排 | 普通 any-hit / 不重排 |
| Cooperative Vectors（SM 6.9） | 神经材质、神经纹理 | 不启用相关实验功能 |
| Enhanced Barriers | 低开销资源屏障 | 传统资源屏障 |
| DLSS SR / DLAA / RR（RTX） | 超分、抗锯齿、光追降噪 | FSR 3.1 / 自研 TAA / NRD |
| DLSS 帧生成（RTX 40 及以上）、多帧生成（RTX 50） | 帧生成 | FSR 3.1 帧生成 / 关闭 |
| Reflex（NVIDIA） | 低延迟 | 自研帧节奏控制 |
| NRC（NVIDIA） | 神经辐射缓存 | SHaRC |
| RTX Mega Geometry（NVIDIA，NVAPI） | 虚拟化几何的光追加速结构 | 代理 LOD 的 BLAS |
| HDR 显示器 | HDR10 / scRGB 输出 | SDR sRGB |

### 2.3 参考机

| 项 | 规格 |
|---|---|
| 设备 | 开发笔记本 |
| 独显 | NVIDIA RTX 5070 Ti Laptop，12 GB 显存（Blackwell，支持多帧生成） |
| 核显 | AMD 核显（用于验证非 NVIDIA 回退路径，§12 P5） |
| 测量条件 | 接通电源、高性能模式、窗口独占前台、关闭垂直同步、使用 Profile 配置构建（§3.11） |

所有性能指标（§11.2）都在参考机上测量。12 GB 显存是一项明确的约束，因此纹理流送、几何流送和显存预算管理是必需功能，不是可选项。

### 2.4 开发工具链

| 工具 | 版本要求 | 用途 |
|---|---|---|
| MSVC | 14.4x 及以上（C++20） | 编译 C++。当前机器使用便携版 MSVC |
| Windows SDK | 10.0.26100 及以上 | D3D12 头文件 |
| CMake | 3.28 及以上 | 构建系统 |
| Ninja | 1.11 及以上 | 构建执行 |
| Python | 3.11 及以上 | 引擎开发脚本（构建、绑定生成、下载依赖） |
| Node.js | 20 及以上（只在开发期使用） | 运行 tsc 做类型检查 |
| Git | 2.40 及以上 | 版本管理、子模块 |
| ffmpeg | 可选 | 把截图序列编码成 mp4 |

**原则**：引擎开发者需要以上工具；只写 TS 的游戏开发者只需要编译好的引擎（`nova.exe`）加上由 `nova fetch` 下载的便携工具（esbuild、便携 Node + TypeScript），不需要安装任何东西。玩家只需要显卡驱动。

---

## 3. 总体架构

### 3.1 分层

```
L4  游戏代码（TS + Slang）            玩法、关卡、UI 逻辑、自定义材质与 pass
──────────────────────────────────────────────────────────────────────
L3  Three 风格场景 API（TS 源码）      Scene / Object3D / Mesh / Material / Camera / Light / Renderer
L2  渲染管线与框架（TS + Slang 源码）  渲染模式、内置 pass、后处理链、动画控制、补间、输入映射、
                                      可选的游戏框架模块
L1  底层 API（TS 绑定）                GPU：Buffer / Texture / Pipeline / Compute / RayTracing / WorkGraph /
                                      Render Graph 节点；系统：物理、音频、文件、输入设备
──────────────────────────────────────────────────────────────────────  ← 原生边界（nova.d.ts）
L0  C++ 核心                           设备、Render Graph 执行器、资源与显存、Streamline、降噪与光追 SDK、
                                      物理、音频、资源流送、任务调度、V8 宿主、控制协议
```

- **L0** 是 C++ 写的，编译成二进制，但源码完整地保存在仓库里。
- **L1** 是 L0 通过绑定开放给 TS 的能力，粒度接近 WebGPU 加上光追和 Work Graphs。
- **L2 和 L3** 全部是 TS 和 Slang 源码，只调用 L1。依据 D4，引擎内置的渲染管线也只用 L1 实现。
- **L4** 可以使用任意一层，也可以完全绕过 L3，直接在 L1 上构建自己的渲染方式。

### 3.2 C++ 模块划分

`engine/` 下的模块，依赖只能自上而下，禁止循环依赖。依赖规则由 CMake 目标的链接关系强制，并由 `nova lint` 检查。

| 顺序 | 模块 | 职责 |
|---|---|---|
| 1 | `core` | 日志（JSONL）、`Result`、句柄、容器、数学、内存分配器、任务调度（enkiTS）、Tracy 打点、错误码表 |
| 2 | `platform` | SDL3 窗口与输入设备、文件系统、文件监听（efsw）、时间、显卡适配器选择、禁止对话框的全局设置 |
| 3 | `rhi` | NVRHI 设备与交换链、Agility SDK、调试层与 GPU 验证、Aftermath、HDR 输出、显存预算查询 |
| 4 | `gpu` | L1 GPU 对象的实现：资源、管线、bindless 堆、Slang 编译服务、PSO 缓存、上传与回读 |
| 5 | `graph` | Render Graph 编译器与执行器：资源别名、屏障、异步计算调度、图缓存 |
| 6 | `render` | 只能用原生代码实现的渲染节点：Streamline、NRD、RTXDI、SHaRC/NRC、Mega Geometry、加速结构管理、GPU 场景数据 |
| 7 | `scene` | 原生场景存储（EnTT）、变换层级批量更新、渲染快照生成 |
| 8 | `asset` | 导入、烘焙、缓存、`.pak`、DirectStorage、流送调度 |
| 9 | `physics` / `nav` / `anim` / `audio` / `ui` / `input` | Jolt、Recast/Detour、ozz-animation、miniaudio + Steam Audio、RmlUi、输入映射 |
| 10 | `script` | V8 宿主、ES 模块加载、source map、绑定运行时、热重载、Inspector |
| 11 | `ctl` / `test` | 控制协议服务端；测试运行器、黄金图、FLIP、基准测试运行时 |
| 12 | `app` | 主循环、命令行解析、项目配置加载、构建配置开关 |

### 3.3 C++ 与 TS 的边界规则

一个功能满足**任意一条**就放在 C++（L0），否则放在 TS（L2 及以上）：

1. 每帧要处理大量对象（大约上千个以上）。
2. 需要直接调用 GPU 驱动、操作系统或闭源 SDK。
3. 需要多线程。
4. 对延迟敏感（输入采样、Reflex 打点、帧节奏）。
5. 所有游戏都要用，属于底层机制而不是策略，而且几乎不会改。

**C++ 提供机制，TS 决定策略。** 例如：C++ 提供"执行一个 compute pass"和"批量更新 1 万个变换"的能力；TS 决定用哪些 pass、按什么顺序、参数是多少、每个物体怎么动。

### 3.4 线程模型

| 线程 | 数量 | 职责 |
|---|---|---|
| 游戏线程 | 1 | V8（单个 isolate）、TS 脚本、输入映射、物理步进的调度、生成渲染快照 |
| 渲染线程 | 1 | 编译和执行 Render Graph、提交命令列表、Present、Streamline 调用 |
| 工作线程 | 逻辑核数 − 2 | 任务系统：剔除、蒙皮、动画采样、物理（Jolt 任务）、命令列表并行录制、资源解码 |
| IO 线程 | 1 到 2 | DirectStorage 队列、文件读取、烘焙 |
| 音频线程 | 1 | miniaudio 回调、Steam Audio 处理 |

规则：

- JS 只在游戏线程上运行，不跨线程访问 V8。
- 游戏线程和渲染线程之间只通过**渲染快照**交换数据。快照是只读的、三缓冲的。
- 游戏线程最多领先渲染线程 1 帧，GPU 队列最多积压 2 帧，由 Reflex 或自研帧节奏控制。

### 3.5 帧流程

```
游戏线程 (帧 N)
  Reflex INPUT_SAMPLE → 输入采样与动作映射
  Reflex SIMULATION_START
    固定步长循环（默认 60 Hz）：onFixedUpdate → Jolt 步进 → 物理结果回写
    可变步长：动画循环回调（setAnimationLoop）→ 动画、补间、UI 逻辑
    变换层级批量更新（C++，工作线程并行）
  Reflex SIMULATION_END
  生成渲染快照 N → 交给渲染线程

渲染线程 (帧 N，与游戏线程的帧 N+1 并行)
  Reflex RENDERSUBMIT_START
    Render Graph：命中缓存则只更新参数，否则重新编译
    并行录制命令列表 → 提交到图形队列和异步计算队列
    Streamline：DLSS SR / RR 评估
  Reflex RENDERSUBMIT_END
  Reflex PRESENT_START → Present → 帧生成插帧 → Reflex PRESENT_END
```

### 3.6 对象与资源生命周期

- **句柄**：64 位，由 32 位索引和 32 位代际组成。TS 对象只持有句柄，不持有原生指针。
- **校验**：每次跨边界调用都校验句柄。失效时抛出 `NovaError`，错误码 `NV-HANDLE-0001`，并附带对象类型、名称，以及 Debug 和 Dev 配置下记录的创建位置（TS 文件和行号）。
- **释放语义与 Three.js 一致**：从场景移除对象不会释放 GPU 资源；`Geometry`、`Material`、`Texture` 等需要显式调用 `dispose()`。
- **泄漏兜底**：通过 `FinalizationRegistry` 发现被 GC 回收但未 `dispose()` 的对象时，记录 `NV-LEAK-0001` 警告（附创建位置），并在帧边界自动释放。
- **原生侧**：GPU 资源延迟到 GPU 用完之后才真正释放（帧围栏）。

### 3.7 内存与显存预算

- 显存预算默认是 `DXGI_QUERY_VIDEO_MEMORY_INFO.Budget` 的 80%，可在 `nova.json` 中配置。
- 流送系统（纹理、几何、世界分区）必须保证常驻显存不超过预算。超出时按优先级降级，不允许崩溃或卡顿。
- `nova ctl perf` 实时报告：显存占用（按类别分）、内存占用、句柄数量、PSO 数量。

### 3.8 错误处理与日志

**C++**：

- 引擎代码不使用异常，统一返回 `nova::Result<T>`。第三方库的错误和断言回调全部重定向到日志。
- 断言失败（Debug / Dev）：写入 fatal 日志 + 崩溃报告，**不弹窗**。
- 进程启动时全局关闭对话框：`SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX)`、`_set_abort_behavior`、`_CrtSetReportMode` 重定向到文件，SDL 和 D3D 的消息框路径全部禁用。

**TS**：

- 异常正常抛出。未捕获的异常写入日志（通过 source map 映射到 TS 文件和行号），**脚本暂停，引擎继续运行**：画面停在最后一帧并显示错误叠加层，ctl 依然可用，热重载修复后自动恢复。

**错误码**：格式为 `NV-<类别>-<四位数字>`，例如 `NV-GPU-0012`。所有错误码在代码中集中定义，由工具生成 `docs/errors.md`，每条包含说明和修复建议。

**日志**：格式见 §8.2。

### 3.9 热重载

| 类型 | 机制 | 目标耗时 |
|---|---|---|
| TS | esbuild 增量重建。模块调用了 `import.meta.hot.accept()` 的就原地替换；否则重启脚本会话：释放该会话创建的对象，保留引擎资源缓存，重新执行入口。`import.meta.hot.data` 跨重载保留状态（与 Vite HMR 语义一致） | ≤ 1 秒 |
| Slang | 重新编译变更的模块及其依赖者，在帧边界原子替换 PSO。编译失败时保留旧版本，在日志和屏幕叠加层显示错误 | 单个材质 ≤ 1 秒 |
| 资源 | 重新烘焙变更的源文件，通过句柄间接引用原地替换 | 单张贴图 ≤ 2 秒 |
| 配置 JSON | 重新读取并应用（输入映射、渲染设置、场景） | ≤ 0.5 秒 |

### 3.10 确定性

- 模拟使用固定步长（默认 60 Hz）。
- Jolt 以跨平台确定性模式编译（`JPH_CROSS_PLATFORM_DETERMINISTIC`）。
- TS 中的随机数统一使用 `nova.random`（带种子）。确定性模式下，`Math.random` 和 `Date.now` 会被替换为确定性实现。
- **保证范围**：同一构建、同一台机器、同一种子、同一输入回放，模拟状态逐帧完全一致（状态哈希相同）。渲染结果不在保证范围内（GPU 时序可能引起细微差异），但黄金图测试在同一机器上要求 FLIP ≤ 0.01。

### 3.11 构建配置

| 配置 | 优化 | 断言 | 调试层 | ctl / 热重载 / Inspector | Tracy | 用途 |
|---|---|---|---|---|---|---|
| Debug | /Od | ✅ | D3D12 调试层（GPU 验证用参数开启） | ✅ | — | 引擎调试 |
| **Dev** | /O2 | ✅ | 可选 | ✅ | — | **日常开发默认** |
| Profile | /O2 | — | — | ctl 只读 | ✅ | 性能验收 |
| Shipping | /O2 + LTCG | — | — | ❌ | — | 发布 |

---

## 4. 渲染架构

### 4.1 渲染模式

| 模式 | 组成 | 目标硬件 |
|---|---|---|
| **PT（实时路径追踪）** | ReSTIR PT / ReSTIR GI + ReSTIR DI、NRC（或 SHaRC）、DLSS RR（或 NRD）、多帧生成 | RTX 40 / 50 |
| **混合** | 光栅主体 + RT 阴影、RT 反射、RTAO、ReSTIR DI、SHaRC 或 DDGI 全局光照 + 降噪 | 任何满足 §2.2 的显卡 |
| **光栅** | 可见性缓冲 + 虚拟阴影贴图 + XeGTAO + SSR + DDGI（低光线数） | 任何满足 §2.2 的显卡，性能优先 |
| **参考** | 累积式路径追踪，用来生成画质真值 | 任何满足 §2.2 的显卡（离线速度） |

- 四种模式共用同一套场景数据、材质和 BSDF 代码（Slang 模块）。
- 模式本身是 TS 中的 Render Graph 组合，AI 可以混用，例如"光栅主体 + RT 反射 + PT 的 GI"。
- 运行时可以随时切换：`renderer.mode = "pt"`，或 `nova ctl set render.mode=pt`。

### 4.2 Render Graph

- **由 TS 描述，由 C++ 编译和执行。** pass、资源声明和依赖关系写在 `lib/render/` 的 TS 中；C++ 负责拓扑排序、资源生命周期与别名复用、屏障（优先使用 Enhanced Barriers）、异步计算调度和命令列表并行录制。
- **图缓存**：图结构只在发生变化时重新编译；每帧 TS 只更新参数。TS 侧每帧的图开销目标 ≤ 0.2 ms。
- **pass 类型**：`compute`、`raster`（顶点或网格着色器）、`raytrace`、`workgraph`、`copy`、`native`（原生节点：Streamline、NRD、RTXDI、NRC、Mega Geometry、加速结构构建）。
- **原生节点同样可组合**：它们以普通 pass 的身份出现在图里，TS 决定是否使用以及放在哪个位置。
- **调试**：`nova ctl graph` 输出当前图的 JSON（pass、资源、依赖、每个 pass 的 GPU 耗时），并可导出为 Graphviz 文本。

```ts
import { pipeline } from "nova/render";

pipeline.mode = "hybrid";
pipeline.addPass("outline", {
  type: "compute",
  shader: "shaders/outline.slang",
  reads: ["depth", "normal"],
  writes: ["color"],
  after: "lighting",
});
pipeline.replace("gi", { shader: "shaders/my_probe_gi.slang" });
```

### 4.3 着色器体系

- **语言**：Slang。语法兼容 HLSL，AI 的 HLSL 知识可以直接使用；同时提供模块、泛型、接口和自动微分。
- **编译**：开发期由 Slang 运行时编译成 DXIL（DXC 后端），并带模块缓存；发布时离线预编译。
- **目录**：
  - `shaders/nova/`：公共模块（数学、色彩、BSDF、采样、随机数、bindless 访问、场景数据布局）。
  - `shaders/passes/`：内置 pass。
  - `shaders/materials/`：内置材质。
  - `shaders/rt/`：光追与路径追踪。
  - `shaders/post/`：后处理。
  - `shaders/procgen/`：程序化生成函数。
- **材质接口**：材质实现 `IMaterial`（输入表面上下文，输出 OpenPBR 参数）；需要完全自定义光照的材质实现 `IBSDF`。四种渲染模式都调用同一个接口，所以自定义材质自动适用于所有模式。
- **可覆盖**：游戏项目的 `shaders/` 可以覆盖引擎同名模块（显式声明于 `nova.json`）。
- **排列控制**：禁止排列组合爆炸。功能开关优先使用运行时分支和 bindless 数据；排列只用于有实测性能收益的场景，并由 PSO 缓存覆盖。
- **PSO 缓存**：运行和测试时记录用到的 PSO，打包时附带缓存，启动时在后台预编译。目标：预热后没有超过 4 ms 的着色器编译卡顿。

### 4.4 GPU 资源模型

- **全 bindless**：所有纹理、缓冲、采样器都通过描述符堆索引访问（SM 6.6 `ResourceDescriptorHeap`）。材质数据和实例数据都存放在 GPU 缓冲里。
- **GPU 场景**：实例缓冲、材质缓冲、网格（簇）缓冲、灯光缓冲常驻 GPU，增量更新。
- **显存分配**：D3D12MA 负责放置资源与堆管理；Render Graph 的临时资源别名复用。
- **上传与回读**：环形上传缓冲 + 拷贝队列；回读通过异步回读请求，不阻塞帧。

### 4.5 坐标、单位与色彩约定

| 项 | 约定 |
|---|---|
| 坐标系 | 右手系，+Y 向上，+X 向右，相机朝向 −Z（与 Three.js 一致） |
| 长度 / 质量 / 时间 / 角度 | 米 / 千克 / 秒 / 弧度 |
| 矩阵 | 列向量；存储为列主序（与 Three.js `Matrix4.elements` 一致）；Slang 中用 `column_major` 和 `mul(M, v)` |
| 深度 | 反向 Z（近平面 1，远平面 0）；透视投影使用无限远平面 |
| 光照单位 | 平行光：照度（lux）；点光源和聚光灯：发光强度（坎德拉），同时提供 `power`（流明）属性；面光源和自发光：亮度（nit，cd/m²）；曝光：EV100 |
| 颜色输入 | `Color(0xff8800)` 和 CSS 颜色字符串按 sRGB 解释，内部转换为线性（与 Three.js ColorManagement 一致） |
| 纹理色彩空间 | baseColor 和 emissive 为 sRGB，其余为线性（与 glTF 一致） |
| 工作色彩空间 | 场景参考的线性 Rec.709 原色 |
| 输出 | SDR sRGB、HDR10（PQ，Rec.2020）、scRGB |
| 默认色调映射 | ACES 2.0（SDR 和 HDR 输出一致）；可选 AgX、Khronos PBR Neutral、自定义 LUT |

### 4.6 渲染功能规格

"阶段"列对应 §12 中首次交付该功能的阶段。

#### 4.6.1 几何

| 功能 | 实现 / 参考 | 阶段 |
|---|---|---|
| 可见性缓冲（顶点着色器路径） | 自研 | P4 |
| GPU 视锥剔除 + 两遍 HZB 遮挡剔除 | 自研 | P4 |
| 网格着色器路径 | 自研 | P4 |
| 虚拟化几何：簇 LOD DAG（烘焙时构建）、簇流送、无缝 LOD 过渡 | meshoptimizer + nv_cluster_lod_builder | P8 |
| 小三角形 compute 软光栅 | 自研 | P8 |
| Work Graphs 驱动的 GPU 剔除与派发（可选能力） | 自研 | P8 |
| 可变速率着色（按对比度和运动） | 自研 | P8 |
| RTX Mega Geometry：簇级加速结构（可选能力） | NVAPI | P10 |
| DXR 1.2 OMM（透明裁切几何）、SER（可选能力） | Agility SDK | P10 |

#### 4.6.2 光照与全局光照

| 功能 | 实现 / 参考 | 阶段 |
|---|---|---|
| 平行光、点光源、聚光灯，分簇光源列表 | 自研 | P4 |
| 基于图像的光照（预过滤环境图 + 多次散射补偿） | 自研 | P4 |
| 面光源（矩形、圆盘，LTC）、IES 光度分布、光照函数 | 自研 | P7 |
| DDGI 探针全局光照 | 自研（参考 RTXGI） | P7 |
| 参考路径追踪器 v1（累积式，作为画质真值） | 自研（参考 RTXPT） | P7 |
| ReSTIR DI：海量动态光源与自发光网格光源 | RTXDI | P9 |
| SHaRC 空间哈希辐射缓存 | RTXGI 2 | P9 |
| 实时路径追踪：ReSTIR PT / ReSTIR GI | 移植自 RTXPT | P10 |
| NRC 神经辐射缓存（可选能力） | RTXGI 2 | P10 |
| 光源 BVH | 自研 | P10 |

#### 4.6.3 阴影、反射与环境光遮蔽

| 功能 | 实现 / 参考 | 阶段 |
|---|---|---|
| 级联阴影（P4 基线，P7 被虚拟阴影贴图取代） | 自研 | P4 |
| 虚拟阴影贴图（16K 虚拟分辨率，分页缓存，平行光和局部光源） | 自研 | P7 |
| 接触阴影、软阴影滤波（PCSS） | 自研 | P7 |
| XeGTAO + 弯曲法线 | XeGTAO | P7 |
| 分层屏幕空间反射（SSR） | 自研 | P7 |
| RT 阴影（所有光源类型，软阴影） | 自研 | P9 |
| RT 反射（光泽反射）、RTAO | 自研 | P9 |
| 降噪：NRD（ReBLUR / ReLAX / SIGMA）；N 卡用 DLSS RR | NRD / Streamline | P9 |

#### 4.6.4 材质与着色

| 功能 | 实现 / 参考 | 阶段 |
|---|---|---|
| OpenPBR 子集：基础层、镜面、金属度、粗糙度、法线、自发光、清漆、alpha 裁切和混合 | 按开放标准自研 | P4 |
| `MeshStandardMaterial` / `MeshPhysicalMaterial` 兼容层（Three.js 参数名） | 自研 | P4 |
| `SlangMaterial`：自定义材质与自定义 BSDF | 自研 | P4 |
| 多次散射能量补偿 | 自研 | P4 |
| 贴花（分簇） | 自研 | P7 |
| 屏幕空间折射 | 自研 | P7 |
| 虚拟纹理 + Sampler Feedback 流送 | 自研 | P8 |
| 完整 OpenPBR：绒面、薄膜干涉、次表面、透射、各向异性、色散 | 自研 | P11 |
| MaterialX 导入（子集，生成 Slang 代码） | MaterialX | P11 |
| 分层材质与材质混合 | 自研 | P11 |
| 视差遮蔽、细节法线 | 自研 | P11 |
| 神经纹理压缩（可选） | RTX NTC | P11 |
| 神经材质实验（可选能力，Cooperative Vectors） | 自研 | P11 |

#### 4.6.5 角色

| 功能 | 实现 / 参考 | 阶段 |
|---|---|---|
| GPU 蒙皮、变形目标 | 自研 | P6 |
| 皮肤：可分离次表面散射（光栅）、路径追踪次表面散射（PT） | 自研 | P11 |
| 发丝级头发：渲染（Marschner / Chiang）、模拟、远处 LOD 到发片 | 自研 | P11 |
| 眼睛：角膜折射、焦散、湿润层 | 自研 | P11 |
| 布料模拟 | Jolt 软体 / GPU PBD | P11 |

#### 4.6.6 环境

| 功能 | 实现 / 参考 | 阶段 |
|---|---|---|
| 物理大气与天空（Hillaire 2020）、太阳和月亮、空气透视 | 自研 | P7 |
| 视锥体素体积雾、局部雾体积、体积光 | 自研 | P7 |
| 体积云（天气图、昼夜循环） | 自研 | P12 |
| FFT 海洋、岸线、浅水模拟、焦散、水下效果 | 自研 | P12 |
| 地形：裁剪图、运行时虚拟纹理混合 | 自研 | P12 |
| 植被：GPU 实例化、风场、程序化摆放、八面体 impostor | 自研 | P12 |
| 天气：雨、雪、表面湿润 | 自研 | P12 |

#### 4.6.7 特效与 GPU 模拟

| 功能 | 实现 / 参考 | 阶段 |
|---|---|---|
| GPU 粒子系统：发射、更新、渲染都是 Slang 模块；条带、网格粒子、深度/SDF 碰撞、粒子光源 | 自研 | P12 |
| 体积渲染（烟、火、爆炸） | NanoVDB | P12 |
| 欧拉网格烟雾 / 流体模拟（GPU） | 自研 | P12 |
| 破坏：预计算 Voronoi 碎裂 + Jolt | 自研 | P12 |

#### 4.6.8 相机、后处理与色彩

| 功能 | 实现 / 参考 | 阶段 |
|---|---|---|
| HDR 管线、基础自动曝光、色调映射（ACES 2.0 / AgX / Neutral） | 自研 | P4 |
| HDR10 / scRGB 输出 | DXGI | P4 |
| 自研 TAA、运动矢量、子像素抖动 | 自研 | P4 |
| 物理相机（EV100、ISO / 快门 / 光圈）、直方图自动曝光 | 自研 | P7 |
| 散景景深（scatter-as-gather） | 自研 | P7 |
| 逐物体运动模糊 | 自研 | P7 |
| 物理 Bloom（FFT 卷积）、镜头光晕、色差、暗角、胶片颗粒 | 自研 | P7 |
| 调色：LUT、OpenColorIO 配置 | OpenColorIO | P7 |
| HDR 输出调校（纸白亮度、峰值亮度） | 自研 | P7 |

#### 4.6.9 超分、帧生成与延迟

| 功能 | 实现 / 参考 | 阶段 |
|---|---|---|
| DLSS SR（全部预设）、DLAA | Streamline | P5 |
| DLSS 帧生成、多帧生成（RTX 50） | Streamline | P5 |
| Reflex 低延迟 | Streamline | P5 |
| FSR 3.1 超分与帧生成（非 NVIDIA 回退） | FidelityFX SDK | P5 |
| 动态分辨率（按帧预算调整） | 自研 | P5 |
| DLSS RR（光追降噪） | Streamline | P9 |
| XeSS（可选插件） | Intel XeSS SDK | P14 |

### 4.7 超分与帧生成的集成规则

- **运动矢量**：屏幕 UV 空间，不含抖动；覆盖所有运动来源：相机、刚体、蒙皮、顶点动画、粒子、UI 以外的全部内容。
- **抖动**：Halton(2,3) 序列，按超分比例调整周期。
- **深度**：反向 Z，和运动矢量一起按 Streamline 的约定标记。
- **UI**：UI 渲染在独立图层上，提交 HUD-less 颜色缓冲和 UI 颜色 + alpha 缓冲，防止帧生成把 UI 弄模糊。
- **Reflex 打点**：按 §3.5 的位置打点。
- **Streamline 调用后**：使引擎缓存的命令列表状态失效（附录 A）。
- **关闭流程**：先 `BeginShutdown()`，再额外 Present 几帧，然后释放（附录 A）。
- **自动选择**：`upscaler: "auto"` 时，NVIDIA RTX 显卡用 DLSS，其他显卡用 FSR 3.1，都不可用时用自研 TAA。

### 4.8 HDR 与色彩管线

```
场景参考的线性 Rec.709 → 曝光（EV100） → 后处理（Bloom、景深等，在线性空间）
  → 输出变换：ACES 2.0 / AgX / Neutral / 自定义 LUT（OpenColorIO）
     ├─ SDR：sRGB
     ├─ HDR10：Rec.2020 + PQ，按显示器元数据设定纸白和峰值亮度
     └─ scRGB：FP16 线性
  → UI 合成（UI 有独立的亮度设置）
```

截图格式：SDR 截图为 PNG；HDR 截图同时输出 EXR（场景参考或显示参考可选），供 AI 分析数值。

### 4.9 画质真值与度量

- **参考路径追踪器**：P7 交付 v1（累积式，支持 P4 的材质子集）。P10 起与实时 PT 共用代码，并支持全部材质。通过 `renderer.mode = "reference"` 和 `spp=N` 参数产出收敛图像。
- **度量工具**：
  - FLIP（均值和热力图），由 `nova test` 和 `nova accept` 调用。
  - 白炉测试（white furnace）：检验 BSDF 能量守恒。
  - 时间稳定性：静态相机下相邻帧之间的 FLIP 均值。
- **用法**：每个渲染功能都必须能在参考模式下得到对应的真值图像，验收时用 FLIP 对比（指标见 §11.3）。AI 调画面时也用同样的方法判断方向对不对。

### 4.10 调试视图

所有调试视图都可以通过 `nova ctl set render.debug=<视图名>` 打开，并且会出现在截图中：

albedo、normal、roughness、metalness、emission、depth、motion vectors、overdraw、三角形 / 簇 / LOD 可视化、遮挡剔除结果、阴影页、光源簇、GI 探针、BVH 热力图、降噪前后对比、路径追踪采样数、着色器开销热力图、流送状态、显存页。

另外提供调试绘制 API（线、包围盒、球、文字，3D 空间和屏幕空间都可以），绘制内容会出现在截图中。

---

## 5. 脚本与 API

### 5.1 TS 运行时

- **引擎**：V8（预编译库，静态链接），ES2023 及以上，原生 ES 模块。
- **语言**：TypeScript，强制 `strict`。esbuild 转译，tsc（`nova check`）做类型检查。
- **可用的全局能力**：ECMAScript 标准库、`console`（输出到 JSONL 日志）、`setTimeout` / `setInterval`（基于游戏时间）、`queueMicrotask`、`TextEncoder` / `TextDecoder`、`structuredClone`、`performance.now`、`FinalizationRegistry`、`WeakRef`。
- **不提供**：DOM、`window`、`document`、Node API（`fs`、`process` 等）、`fetch`。文件访问使用沙盒化的 `nova/fs`，只能访问项目目录和用户数据目录。
- **npm 包**：纯逻辑的包可以使用，esbuild 打包时一起带入；依赖 DOM 或 Node API 的包不能使用。
- **调试**：`nova run <project> inspect=9229` 开启 V8 Inspector，VS Code 可以直接附加并设置断点。

### 5.2 模块命名空间

| 模块 | 层 | 内容 |
|---|---|---|
| `nova` | 汇总 | 重新导出所有常用 API，支持 `import * as NOVA from "nova"` |
| `nova/app` | L1 | 应用生命周期、`onFixedUpdate`、时间、帧信息、退出 |
| `nova/gpu` | L1 | 设备能力、Buffer、Texture、Sampler、Shader、各类 Pipeline、AccelerationStructure、WorkGraph、回读 |
| `nova/graph` | L1 | Render Graph 节点和资源声明 |
| `nova/render` | L2 | 渲染模式、内置 pass、后处理栈、调试视图、`pipeline` |
| `nova/scene` | L3 | Scene、Object3D、Group、Mesh、InstancedMesh、SkinnedMesh、各类相机、各类灯光、BufferGeometry、程序化几何体、各类材质、Texture、Renderer |
| `nova/math` | L3 | Vector2/3/4、Quaternion、Euler、Matrix3/4、Color、Box3、Sphere、Plane、Ray、Raycaster、MathUtils |
| `nova/assets` | L1 / L3 | `load`、`GLTFLoader` 兼容层、资源句柄、流送提示 |
| `nova/physics` | L1 / L2 | 刚体、形状、约束、角色控制器、射线和形状查询、触发器、软体 |
| `nova/nav` | L1 / L2 | 导航网格、寻路、群体代理 |
| `nova/anim` | L1 / L2 | 动画剪辑、混合、分层、根运动、IK、运动匹配 |
| `nova/audio` | L1 / L2 | 声源、监听者、混音总线、空间化、混响区域、程序化合成节点 |
| `nova/ui` | L2 | RmlUi 文档、数据绑定、UI 事件 |
| `nova/input` | L1 / L2 | 设备状态、动作和轴映射、改键 |
| `nova/fs` | L1 | 沙盒化文件读写、存档 |
| `nova/procgen` | L2 | SDF、程序化网格、噪声、散布规则 |
| `nova/debug` | L1 | 调试绘制、参数注册、性能标记 |
| `nova/test` | L2 | `describe` / `it` / `expect`、截图断言、回放 |
| `nova/net` | L1（可选） | 底层可靠/不可靠消息传输 |

### 5.3 Three.js 风格兼容策略

**目标**：Three.js 的使用者（包括 AI）不看文档也能写出基本正确的代码。

**保持一致的部分**：

- 类名和构造方式：`new Mesh(geometry, material)`、`new PerspectiveCamera(fov, aspect, near, far)`、`new Color(0xffffff)`。
- `Object3D` 的属性和方法：`position`、`rotation`、`quaternion`、`scale`、`add`、`remove`、`traverse`、`getObjectByName`、`lookAt`、`userData`、`visible`、`castShadow`、`receiveShadow`。
- 数学类的方法名：`set`、`copy`、`clone`、`add`、`multiplyScalar`、`applyQuaternion`、`lerp` 等。
- 几何体：`BufferGeometry`、`BoxGeometry`、`SphereGeometry`、`PlaneGeometry`、`CylinderGeometry`、`TorusGeometry`、`CapsuleGeometry` 等。
- 材质：`MeshStandardMaterial` 和 `MeshPhysicalMaterial` 的参数名（`color`、`roughness`、`metalness`、`map`、`normalMap`、`clearcoat`、`sheen`、`transmission`、`ior`、`iridescence`、`anisotropy`……），内部映射到 OpenPBR。
- 渲染循环：`renderer.setAnimationLoop((time) => { ...; renderer.render(scene, camera); })`。
- 加载器：`new GLTFLoader().loadAsync(url)`。

**有意不同的部分**（完整列表维护在 `docs/api/three-differences.md`）：

| Three.js | nova | 原因 |
|---|---|---|
| `WebGLRenderer` / `WebGPURenderer` | `Renderer` | 没有浏览器 |
| `ShaderMaterial`（GLSL）、TSL | `SlangMaterial`（Slang） | 避免 AI 误写 GLSL |
| `EffectComposer` | `pipeline`（Render Graph） | 能力更强，后处理只是普通 pass |
| 灯光阴影参数（shadow map 尺寸等） | 由渲染模式统一管理 | 虚拟阴影贴图和光追阴影不需要这些参数 |
| DOM 事件（如 OrbitControls） | `nova/input` + 引擎自带的 `OrbitControls`（基于 nova 输入） | 没有 DOM |

### 5.4 API 设计规则

1. **单位写在文档里**：每个数值参数的 JSDoc 必须写明单位和取值范围。
2. **异步只用于加载**：资源加载返回 Promise；其他 API 都是同步的。
3. **没有隐藏的全局状态**：所有依赖显式传入或显式获取。
4. **一件事一种主要做法**：多种写法时，文档指定其中一种为推荐写法。
5. **错误必须可操作**：错误信息说明发生了什么、为什么、怎么修。
6. **公共 API 必须有 JSDoc 和示例**：`.d.ts` 中每个公开成员都有 JSDoc，`examples/` 中至少有一个可运行的示例覆盖它，且示例本身就是测试。
7. **高层是低层的组合**：L3 的每个功能都能用 L1 和 L2 重新实现（D4）。
8. **默认值合理**：最少的代码就能得到好看的结果，比如新建场景默认就有物理天空和 ACES 2.0。

### 5.5 L1 GPU API 规格

| 对象 | 能力 |
|---|---|
| `gpu.caps` | 查询所有能力（§2.2 中的必需与可选能力）、显存预算 |
| `Buffer` | 结构化 / 原始 / 常量 / 间接参数缓冲；CPU 写入；bindless 索引 |
| `Texture` | 1D / 2D / 3D / Cube / 数组；全部 DXGI 格式；mip；UAV；bindless 索引 |
| `Sampler` | 全部滤波和寻址模式；bindless 索引 |
| `Shader` | 从 Slang 文件或源码字符串编译；入口点；特化常量；热重载事件 |
| `ComputePipeline` | 派发、间接派发 |
| `GraphicsPipeline` | 顶点或网格 / 放大着色器路径；全部光栅化、深度、混合状态；VRS |
| `RayTracingPipeline` | raygen、miss、hit group（closest-hit / any-hit / intersection）、callable；着色器表 |
| `AccelerationStructure` | BLAS / TLAS 的构建、更新、压缩；实例；OMM（可选能力） |
| `WorkGraph` | 节点定义、派发（可选能力，回退时报告不可用） |
| `graph.*` | 在 Render Graph 中声明 pass、资源读写、异步计算 |
| 回读 | `readbackAsync(buffer | texture)` 返回 Promise，不阻塞帧 |

### 5.6 绑定生成

- C++ 头文件中用注解宏标记要导出的类型、函数、属性和枚举（例如 `NOVA_EXPORT`、`NOVA_PROPERTY`），JSDoc 写在 C++ 注释里。
- `tools/bindgen` 读取这些注解，生成：
  - V8 绑定代码（`engine/script/generated/`）
  - `types/nova-native.d.ts`（L1 的类型定义，附带 JSDoc）
- L2 和 L3 是 TS 源码，它们的类型定义由 tsc 从 `lib/` 生成 `types/nova.d.ts`。
- **一致性检查**：`nova lint` 校验生成的代码和源码注解是否同步，不同步就失败。

### 5.7 示例：一个最小的游戏

```ts
// src/main.ts
import {
  Scene, PerspectiveCamera, Renderer, Mesh, BoxGeometry,
  MeshStandardMaterial, DirectionalLight, Color,
} from "nova/scene";
import { onFixedUpdate } from "nova/app";
import { input } from "nova/input";

const scene = new Scene();                       // 默认带物理天空
const camera = new PerspectiveCamera(60, 16 / 9, 0.1, Infinity);
camera.position.set(0, 2, 6);

const renderer = new Renderer({ mode: "hybrid", upscaler: "auto" });

const box = new Mesh(
  new BoxGeometry(1, 1, 1),
  new MeshStandardMaterial({ color: new Color(0xff8800), roughness: 0.4 }),
);
scene.add(box);
scene.add(new DirectionalLight(0xffffff, 100_000)); // 100,000 lux（晴天正午的阳光）

onFixedUpdate((dt) => {
  if (input.action("jump").pressed) box.position.y += 1;
});

renderer.setAnimationLoop((time) => {
  box.rotation.y = time * 0.5;
  renderer.render(scene, camera);
});

if (import.meta.hot) import.meta.hot.accept();
```

---

## 6. 模拟与玩法系统

| 系统 | 实现 | 规格 |
|---|---|---|
| 输入 | SDL3 + 自研映射 | 键盘、鼠标、手柄；动作和轴映射存放在 `config/input.json`；运行时改键；输入录制与回放；统一使用帧号时间戳以保证确定性 |
| 时间 | 自研 | 固定步长（默认 60 Hz，可配置）+ 渲染插值；时间缩放；暂停；逐帧推进 |
| 物理 | Jolt | 刚体、全部形状类型、约束、虚拟角色控制器、射线和形状查询、触发器、碰撞层与过滤、布娃娃、软体（P11 用于布料）、确定性模式 |
| 寻路 | Recast / Detour | 烘焙时生成导航网格；运行时动态切片更新；DetourCrowd 群体代理；离网连接 |
| 动画 | ozz-animation + 自研上层 | 采样、混合树、分层、叠加、根运动、双骨骼 IK、注视；GPU 蒙皮；变形目标；P11 增加运动匹配、全身 IK、物理动画混合 |
| 音频 | miniaudio + Steam Audio | 3D 空间化（HRTF）、距离衰减、遮挡、混响区域、混音总线、流式音乐、程序化合成节点；P13 增加光线追踪声学 |
| UI | RmlUi + FreeType + HarfBuzz + msdfgen | HTML/CSS 风格的文档与样式表；与 TS 的数据绑定；中文和复杂文字排版；任意缩放清晰；UI 作为独立图层渲染（支持 HUD-less） |
| 存档 | 自研 | JSON 存档，保存到用户数据目录；版本号与迁移钩子 |
| 随机数 | 自研 | 带种子的 `nova.random`，可创建多个独立流 |
| 网络（可选） | GameNetworkingSockets | P14 交付，只提供底层消息传输 |

---

## 7. 资源管线

### 7.1 支持的源格式

| 类别 | 格式 |
|---|---|
| 模型与场景 | glTF 2.0（`.gltf` / `.glb`，主格式）；OpenUSD（可选，P14） |
| 材质 | glTF 材质；MaterialX（P11） |
| 图像 | PNG、JPG、TGA、EXR、HDR、KTX2 |
| 音频 | WAV、OGG、FLAC、MP3 |
| 字体 | TTF、OTF |
| 体积 | NanoVDB（`.nvdb`），OpenVDB 由离线工具转换 |
| 着色器 | Slang（`.slang`）、HLSL（`.hlsl`，经由 Slang 编译） |
| 视频（可选） | AV1（IVF / WebM），P14 |

### 7.2 导入与烘焙

```
assets/ship.glb (+ ship.glb.meta.json 可选的导入设置)
   │  导入：fastgltf 解析 → 规范化（单位、坐标系、切线）
   │  烘焙：meshoptimizer 优化 → 簇 LOD DAG → 纹理压缩（BC7 / BC5 / BC6H）→ mip
   ▼
<project>/.nova/cache/<内容哈希>.*        增量缓存，只处理变更的文件
   │  打包
   ▼
dist/<游戏名>/game.pak                      DirectStorage + GDeflate
```

- **只在工具链中导入**：运行时只加载烘焙后的格式；开发期 `assets.load("x.glb")` 会自动触发烘焙并缓存。
- **导入设置是文本**：`*.meta.json` 是可选的旁车文件（缩放、碰撞体生成、LOD 参数、纹理压缩格式等）。
- **资源校验**：导入时检查尺度、轴向、三角形数量、PBR 数值范围（例如 baseColor 过暗或过亮、金属度不是 0 或 1）、缺失贴图，并生成校验报告（JSON）。

### 7.3 流送

- 纹理：虚拟纹理 + Sampler Feedback 决定常驻哪些页（P8）。
- 几何：簇页按屏幕误差流送（P8）。
- 世界：按单元格划分，异步加载和卸载，受显存和内存预算约束（P8）。
- 所有流送都在 IO 线程和拷贝队列上进行，**不允许在游戏线程或渲染线程上同步等待 IO**。

### 7.4 程序化生成（P13）

SDF 建模（CSG、平滑并集、在烘焙或运行时提取网格）、程序化网格构建器（挤出、放样、车削、L 系统）、CPU 和 GPU 结果一致的噪声库、程序化材质函数（三平面映射、噪声分层、磨损遮罩）、散布与摆放规则、程序化动画辅助（弹簧、程序化行走）。

### 7.5 外部 AI 素材生成接口（P13）

- `nova asset gen <生成器> <请求.json>`：调用外部生成器插件。
- **插件协议**：插件是任意可执行程序，从 stdin 读取 JSON 请求（类型、提示词、参考图、尺寸、风格），把结果文件写入指定目录，并在 stdout 输出 JSON 结果清单。
- 生成结果自动经过导入和校验（§7.2）。
- 引擎附带一个模拟生成器用于测试；ComfyUI（贴图）和图生 3D（模型）的适配器作为示例提供，属于可选内容。

---

## 8. 工具链：CLI、控制协议、测试

### 8.1 CLI 命令全集

入口是 `nova.cmd`：引擎开发类命令由 `tools/nova.py` 执行，运行时类命令由 `nova.exe` 执行。所有命令都支持 `--json` 输出。

**引擎开发**

| 命令 | 作用 |
|---|---|
| `nova fetch` | 下载预编译依赖（V8、便携 Node + TypeScript、esbuild、Streamline / DLSS 运行时、Agility SDK、DirectStorage）到 `third_party/_downloads/`（不入库） |
| `nova build [--config debug\|dev\|profile\|shipping] [--target <名>]` | 编译引擎和工具 |
| `nova lint` | 模块依赖规则、绑定一致性、clang-format、tsc、错误码表一致性 |
| `nova doctor` | 环境与硬件自检（操作系统、显卡、驱动、§2.2 全部能力、Streamline 功能可用性、HDR 显示器、NVMe、工具链版本） |
| `nova docs` | 生成 `docs/errors.md`、API 文档、示例索引 |

**项目**

| 命令 | 作用 |
|---|---|
| `nova new <目录> [--template blank\|3d\|2d\|fps\|third-person\|sim]` | 新建游戏项目（自动生成 AGENTS.md） |
| `nova check <项目>` | tsc 类型检查 + JSON schema 校验（`nova.json`、场景、输入映射、回放） |
| `nova cook <项目>` | 增量烘焙资源 |
| `nova asset gen <生成器> <请求>` | 外部素材生成（§7.5） |

**运行与观测**

| 命令 | 作用 |
|---|---|
| `nova run <项目> [参数...]` | 运行，参数见下表 |
| `nova record <项目> frames=N [fps=60]` | 录制截图序列，生成 mp4（需要 ffmpeg）和连续帧拼图 |
| `nova ctl <方法> [参数]` | 实时控制正在运行的游戏（§8.3） |

`nova run` 参数：

| 参数 | 作用 |
|---|---|
| `mode=pt\|hybrid\|raster\|reference` | 渲染模式 |
| `upscaler=auto\|dlss\|fsr\|taa\|off`，`quality=dlaa\|quality\|balanced\|performance\|ultra` | 超分 |
| `framegen=off\|2x\|3x\|4x`，`reflex=on\|off` | 帧生成、低延迟 |
| `res=WxH`，`window=windowed\|borderless\|fullscreen`，`hdr=auto\|on\|off` | 显示 |
| `adapter=auto\|discrete\|integrated\|<索引>` | 显卡选择（可以强制使用核显测试回退路径） |
| `autoshot=N` | 第 N 帧截图后退出 |
| `shots=起始:结束:间隔` | 按间隔截图并生成连续帧拼图 `contact.png` |
| `frames=N` | 运行 N 帧后退出 |
| `headless=1` | 无窗口离屏渲染 |
| `speed=N\|max` | 模拟加速（配合 headless） |
| `seed=N`，`deterministic=1` | 确定性模式 |
| `input=<回放.json>`，`record-input=<输出.json>` | 输入回放、录制 |
| `scene=<场景>`，`spp=N` | 指定场景；参考模式的采样数 |
| `inspect=<端口>` | 开启 V8 Inspector |
| `debug=<视图>` | 启动时打开调试视图 |
| `validation=1\|gbv` | D3D12 调试层 / GPU 验证 |

**验证**

| 命令 | 作用 |
|---|---|
| `nova test [<项目>] [--filter <模式>] [--golden] [--update-golden]` | C++ 单元测试、TS 测试、黄金图测试、回放测试 |
| `nova sim <项目> --runs=N [--speed=max] [--seed-range=a:b]` | 确定性批量模拟，输出统计 JSON |
| `nova bench <场景> [mode=...] [runs=3]` | 性能基准：固定相机路径，输出帧时间分布、各 pass 耗时、显存、延迟 |
| `nova accept <阶段>` | 运行该阶段的验收套件，生成 `docs/acceptance/PNN.md` |
| `nova package <项目> [--verify]` | 打包发布；`--verify` 把包复制到临时目录并在不依赖开发工具的环境下运行验证 |

**退出码**

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 1 | 运行时或引擎错误 |
| 2 | 测试或断言失败（包括黄金图） |
| 3 | 性能或画质指标未达标 |
| 4 | 环境或硬件不满足要求 |
| 5 | 命令用法错误 |

### 8.2 输出与日志规范

**运行目录**：每个项目的运行产物放在 `<项目>/.nova/`（被 gitignore 忽略）：

```
.nova/
├─ logs/run-<时间戳>.jsonl     每次运行一个日志文件
├─ logs/latest.jsonl            最近一次运行（副本）
├─ shots/                       截图、连续帧拼图、录像
├─ cache/                       烘焙缓存
├─ bench/                       基准测试结果历史
├─ crash/                       崩溃转储与文字报告
└─ ctl.json                     正在运行的实例的控制管道名
```

**JSONL 日志记录格式**（每行一条）：

```json
{"t":12.345,"f":740,"lvl":"error","cat":"script","code":"NV-SCRIPT-0003",
 "msg":"Cannot read property 'position' of undefined",
 "hint":"getObjectByName('player') 返回了 undefined：检查对象名称或加载是否完成",
 "src":"src/player.ts:42:13","data":{}}
```

| 字段 | 含义 |
|---|---|
| `t` | 启动后经过的秒数 |
| `f` | 帧号 |
| `lvl` | trace / debug / info / warn / error / fatal |
| `cat` | 模块类别 |
| `code` | 错误码（只有 warn 及以上必须有） |
| `msg` / `hint` | 描述 / 修复建议 |
| `src` | 来源位置（TS 位置经过 source map 映射） |
| `data` | 结构化附加数据 |

**stdout 结果摘要**：每个命令结束时，在 stdout 最后一行输出一个 JSON 摘要，例如：

```json
{"nova":"run","result":"ok","exit":0,"frames":120,
 "shots":["C:/.../.nova/shots/f0120.png"],"log":"C:/.../.nova/logs/run-20261204-101500.jsonl",
 "perf":{"cpu_ms_p50":6.1,"gpu_ms_p50":9.8,"vram_mb":5210}}
```

所有路径都是绝对路径。

### 8.3 实时控制协议（ctl）

- **传输**：JSON-RPC 2.0，Windows 命名管道 `\\.\pipe\nova-<pid>`；管道名写入 `.nova/ctl.json`。只接受本机连接。
- **可用范围**：Debug 和 Dev 配置完整可用；Profile 配置只读；Shipping 配置禁用（除非打包时显式开启）。
- **客户端**：`nova ctl` 是官方客户端；AI 或其他工具也可以直接连接管道。

| 方法 | 作用 |
|---|---|
| `eval {code}` | 在游戏线程执行一段 TS/JS，返回 JSON 序列化后的结果 |
| `screenshot {debug?, hdr?, path?}` | 截图，可同时打开调试视图或输出 EXR |
| `capture {frames, every}` | 连续截图并生成连续帧拼图 |
| `input.send {events}` | 注入输入事件（按键、鼠标、手柄、动作） |
| `input.replay {file}` | 播放输入回放 |
| `time.pause` / `time.resume` / `time.step {frames}` / `time.scale {value}` | 时间控制 |
| `scene.dump {root?, depth?}` | 导出场景树与组件状态（JSON） |
| `scene.query {name? \| type? \| tag?}` | 查找对象 |
| `param.list` / `param.get {key}` / `param.set {key, value}` | 读写已注册参数（渲染设置、调试参数、游戏自定义参数） |
| `perf.get` | CPU 分段耗时、每个 pass 的 GPU 耗时、显存、内存、句柄数、PSO 数 |
| `graph.get` | 当前 Render Graph（JSON） |
| `log.tail {n, level?}` | 读取最近的日志 |
| `reload {what: ts\|shaders\|assets\|all}` | 手动触发热重载 |
| `state.hash` | 当前模拟状态哈希（用于检验确定性） |
| `quit` | 正常退出 |

### 8.4 截图、连续帧与录像

- 截图默认输出窗口分辨率的 PNG；`hdr=1` 时同时输出 EXR。
- 连续帧拼图：把 N 帧排成网格，每格标注帧号和时间，帮助 AI 理解运动。
- 录像：PNG 序列 + 可选的 ffmpeg 编码 mp4。
- 截图来自引擎内部的渲染结果，**绝不截取桌面**。
- 帧生成产生的插值帧不在截图范围内；截图只包含渲染帧。

### 8.5 测试体系

| 类型 | 工具 | 内容 |
|---|---|---|
| C++ 单元测试 | doctest | core、graph、asset 等模块的单元测试；另有 ASan 构建跑全部单元测试 |
| TS 单元测试 | `nova/test`（`describe` / `it` / `expect`，与 Vitest 风格一致） | 运行在引擎内部，可以访问全部 API |
| 黄金图测试 | FLIP | 每个示例和每个渲染功能都有黄金图；每种显卡厂商一套黄金图 |
| 回放测试 | 输入回放 + 断言 | 玩法回归，例如"这串输入一定能跳上平台" |
| 确定性测试 | `state.hash` | 同种子同回放的多次运行状态哈希一致 |
| 模拟测试 | `nova sim` | 批量统计（胜率、通关时间等） |
| 性能基准 | `nova bench` | §11.2 的全部指标 |
| 画质度量 | 参考模式 + FLIP + 白炉测试 + 时间稳定性 | §11.3 的全部指标 |
| 验证运行 | D3D12 调试层 + GPU 验证 | 全部测试在 Debug 配置下零错误 |
| 浸泡测试 | 长时间运行 | 内存和显存增长、崩溃 |

### 8.6 验收工具

`nova accept <阶段>`：

1. 运行通用验收标准（§12.1）和该阶段的验收项（§12.3 起）。
2. 每项记录：命令、结果、关键数值、截图链接、是否通过。
3. 生成 `docs/acceptance/PNN.md`（格式见 `docs/acceptance/TEMPLATE.md`）。
4. 全部通过时退出码为 0；任何一项失败都非零。

你审阅报告并在报告末尾签字后，该阶段才算验收通过（§13.4）。

---

## 9. 项目结构与数据格式

### 9.1 引擎仓库

```
nova/
├─ AGENTS.md                AI 总指南（CLAUDE.md 引用它）
├─ CLAUDE.md
├─ README.md
├─ CMakeLists.txt  CMakePresets.json  nova.cmd
├─ docs/
│  ├─ PLAN.md               本计划书（冻结）
│  ├─ decisions/            ADR
│  ├─ acceptance/           阶段验收报告
│  ├─ architecture/         每个模块的设计说明
│  ├─ api/                  生成的 API 文档、three-differences.md
│  └─ errors.md             生成的错误码表
├─ engine/                  C++ 核心（§3.2 的模块，每个模块一个子目录和 README）
├─ lib/                     L2 + L3 的 TS 源码
│  ├─ app/ math/ scene/ render/ materials/ anim/ physics/ audio/ ui/ input/ procgen/ test/ compat/
├─ shaders/                 Slang 源码（§4.3）
├─ types/                   生成的 nova-native.d.ts、nova.d.ts
├─ examples/                可运行示例，每个示例一个目录，同时作为黄金图测试
├─ templates/               nova new 使用的项目模板
├─ bench/
│  ├─ scenes/               基准场景定义（相机路径、设置；不含第三方资源文件）
│  └─ ai-tasks/             AI 易用性任务基准（§11.5）
├─ tests/                   C++ 单元测试、引擎级 TS 测试、黄金图
├─ tools/                   nova.py、bindgen、FLIP 封装、打包器、lint
├─ schemas/                 JSON Schema（nova.json、场景、预制体、输入、回放、meta）
└─ third_party/             源码子模块 + VERSIONS.md；_downloads/ 不入库
```

### 9.2 游戏项目

游戏项目独立于引擎仓库，有自己的 git 仓库。

```
my-game/
├─ AGENTS.md                由 nova new 生成：引擎路径、API 入口、示例位置、验证命令
├─ nova.json                项目配置
├─ tsconfig.json            引用引擎的 types/
├─ style.md                 美术方向：色板、氛围、参考作品、禁忌
├─ refs/                    参考图
├─ src/                     TS 源码（入口 src/main.ts）
├─ shaders/                 自定义 Slang
├─ scenes/                  *.scene.json、*.prefab.json
├─ config/                  input.json 等
├─ assets/                  源资源（+ 可选的 *.meta.json）
├─ tests/                   *.test.ts
├─ replays/                 输入回放
└─ .nova/                   运行产物（gitignore）
```

### 9.3 `nova.json`

```json
{
  "$schema": "nova://schemas/project-1.json",
  "name": "my-game",
  "version": "0.1.0",
  "engine": ">=0.5.0",
  "entry": "src/main.ts",
  "scene": "scenes/main.scene.json",
  "window": { "title": "My Game", "width": 1920, "height": 1080, "mode": "windowed" },
  "render": {
    "mode": "hybrid", "upscaler": "auto", "quality": "quality",
    "frameGeneration": "off", "reflex": "on", "hdr": "auto", "vsync": false,
    "vramBudget": 0.8
  },
  "sim": { "fixedHz": 60, "seed": 1 },
  "input": "config/input.json",
  "shaderOverrides": {},
  "package": { "exeName": "MyGame", "icon": "assets/icon.ico", "encrypt": false }
}
```

### 9.4 场景与预制体

```json
{
  "$schema": "nova://schemas/scene-1.json",
  "version": 1,
  "environment": { "sky": "physical", "sun": { "elevation": 35, "azimuth": 120, "illuminance": 100000 } },
  "objects": [
    { "id": "ship", "type": "Model", "src": "assets/ship.glb",
      "position": [0, 0, 0], "rotation": [0, 1.57, 0], "scale": [1, 1, 1],
      "physics": { "body": "dynamic", "shape": "convexHull", "mass": 1200 } },
    { "id": "lamp", "type": "PointLight", "color": "#ffd9a0", "intensity": 800, "position": [2, 3, 0] },
    { "id": "crate-1", "prefab": "scenes/crate.prefab.json", "position": [4, 0, 1] }
  ]
}
```

场景可以完全由 TS 代码创建；JSON 场景是可选的数据形式。TS 可以加载和保存 JSON 场景（`scene.toJSON()` / `loadScene()`）。

### 9.5 输入回放

```json
{
  "$schema": "nova://schemas/replay-1.json",
  "version": 1, "seed": 42, "fixedHz": 60,
  "events": [
    { "frame": 0,  "action": "move", "value": [0, 1] },
    { "frame": 30, "key": "Space", "down": true },
    { "frame": 33, "key": "Space", "down": false }
  ],
  "checks": [ { "frame": 90, "expect": "scene.getObjectByName('player').position.y > 1.5" } ]
}
```

### 9.6 AGENTS.md 规范

**引擎仓库的 AGENTS.md** 必须包含：计划书位置与当前阶段、目录导航、构建与验证命令、代码规范要点、提交规范、禁止事项（弹窗、二进制状态、跳过测试、修改计划书正文）、已知坑。

**游戏项目的 AGENTS.md**（由模板生成）必须包含：引擎路径、API 查阅顺序（`types/nova.d.ts` → `examples/` → `lib/` → `engine/`）、`style.md` 和 `refs/` 的用途、开发闭环命令（`check` → `run` 与 `ctl` → `test`）、项目约定。

---

## 10. 第三方依赖与透明度

### 10.1 依赖清单

形式：**S** 源码子模块；**B** 预编译二进制（由 `nova fetch` 下载）；**R** 运行时可再分发 DLL；**T** 开发工具（不进入游戏包）。

| 组件 | 用途 | 许可 | 形式 | 引入阶段 |
|---|---|---|---|---|
| NVRHI | RHI | MIT | S | P1 |
| D3D12 Agility SDK | D3D12 运行时 | 微软可再分发许可 | R | P1 |
| SDL3 | 窗口、输入 | zlib | S | P1 |
| enkiTS | 任务调度 | zlib | S | P1 |
| efsw | 文件监听 | MIT | S | P1 |
| Tracy | 性能分析 | BSD-3 | S | P1 |
| nlohmann/json | JSON | MIT | S | P1 |
| stb（image / image_write） | 图像读写 | 公有领域 / MIT | S | P1 |
| doctest | C++ 测试 | MIT | S | P1 |
| Nsight Aftermath | GPU 崩溃转储 | NVIDIA 专有 | B | P1 |
| V8 | JS 引擎 | BSD-3 | B（源码公开） | P2 |
| esbuild | TS 转译 | MIT | B / T | P2 |
| TypeScript | 类型检查 | Apache-2.0 | T | P2 |
| Slang | 着色语言编译器 | Apache-2.0（LLVM 例外） | S 或 B | P2 |
| DXC | DXIL 后端 | LLVM / NCSA | B | P2 |
| FLIP | 图像差异度量 | BSD-3 | S | P3 |
| ffmpeg | 录像编码 | LGPL / GPL | T（可选） | P3 |
| fastgltf | glTF 解析 | MIT | S | P4 |
| meshoptimizer | 网格优化、簇 | MIT | S | P4 |
| bc7enc_rdo | BC7 压缩 | MIT / 公有领域 | S | P4 |
| Compressonator | BC6H 等压缩 | MIT | S | P4 |
| KTX-Software | KTX2 | Apache-2.0 | S | P4 |
| OpenEXR | EXR | BSD-3 | S | P4 |
| D3D12MA | 显存分配 | MIT | S | P4 |
| Streamline | DLSS / 帧生成 / Reflex 框架 | MIT | S | P5 |
| DLSS 运行时 DLL | DLSS 模型 | NVIDIA 专有 | R | P5 |
| FidelityFX SDK | FSR 3.1 | MIT | S | P5 |
| Jolt Physics | 物理 | MIT | S | P6 |
| Recast / Detour | 寻路 | zlib | S | P6 |
| ozz-animation | 动画 | MIT | S | P6 |
| miniaudio | 音频 | 公有领域 / MIT-0 | S | P6 |
| Steam Audio | 空间音频 | Apache-2.0 | S | P6 |
| RmlUi | UI | MIT | S | P6 |
| FreeType | 字体光栅化 | FTL | S | P6 |
| HarfBuzz | 文字排版 | MIT 类 | S | P6 |
| msdfgen / msdf-atlas-gen | 距离场字体 | MIT | S | P6 |
| XeGTAO | 环境光遮蔽 | MIT | S | P7 |
| OpenColorIO | 色彩管理 | BSD-3 | S | P7 |
| DirectStorage | 资源流送 | 微软可再分发许可 | R | P8 |
| nv_cluster_lod_builder | 簇 LOD | Apache-2.0 | S | P8 |
| RTXDI | ReSTIR DI | NVIDIA RTX SDK 许可（源码可见） | S | P9 |
| NRD | 降噪 | NVIDIA RTX SDK 许可（源码可见） | S | P9 |
| RTXGI 2（SHaRC） | 辐射缓存 | NVIDIA RTX SDK 许可（源码可见） | S | P9 |
| RTXGI 2（NRC） | 神经辐射缓存 | NVIDIA 专有库 | B | P10 |
| NVAPI | Mega Geometry 等 NVIDIA 扩展 | NVIDIA 专有 | B | P10 |
| RTXPT | 路径追踪参考实现（移植参考） | NVIDIA RTX SDK 许可（源码可见） | 参考 | P7 / P10 |
| MaterialX | 材质交换 | Apache-2.0 | S | P11 |
| RTX NTC | 神经纹理压缩（可选） | NVIDIA RTX SDK 许可 | S / B | P11 |
| NanoVDB（OpenVDB） | 体积 | Apache-2.0 | S | P12 |
| XeSS | 超分（可选） | Intel 专有运行时 | R | P14 |
| dav1d | AV1 解码（可选） | BSD-2 | S | P14 |
| GameNetworkingSockets | 网络（可选） | BSD-3 | S | P14 |
| OpenUSD | 场景导入（可选） | TOST（修改版 Apache） | S | P14 |

### 10.2 版本锁定与许可管理

- 每个依赖在**引入它的阶段开始时**锁定到当时最新的稳定版本，记录在 `third_party/VERSIONS.md`（名称、版本、提交哈希、许可、来源地址、引入阶段）。
- 升级依赖必须写 ADR，并且通过全部已验收阶段的测试。
- 引入每个依赖时都要核实其许可证原文，"源码可见"类许可要在 ADR 中记录约束条件。
- `nova package` 自动生成 `THIRD_PARTY_NOTICES.txt` 放入游戏包。

### 10.3 透明度清单：无法开源的部分

| 闭源组件 | 性质 | 开源回退 |
|---|---|---|
| DLSS 模型（SR、RR、帧生成） | 厂商专有 | 自研 TAA、FSR 3.1、NRD |
| NRC 库 | 厂商专有 | SHaRC |
| XeSS 运行时 | 厂商专有（可选） | FSR 3.1 |
| NVAPI | 厂商专有 | 代理 LOD 的 BLAS |
| Nsight Aftermath | 厂商专有（调试用） | D3D12 DRED |
| D3D12 / Agility SDK / DirectStorage 运行时 | 平台层 | — |
| 显卡驱动 | 平台层 | — |
| MSVC、PIX、Nsight Graphics | 开发工具，不进入游戏包 | — |

**除上表外，引擎的所有代码都是可读的源码。** 每个闭源组件都有开源回退路径，回退路径同样要通过验收。

---

## 11. 质量、性能与 AI 易用性指标

### 11.1 基准场景

第三方资源不入库，由 `nova fetch --bench` 下载到不受版本管理的缓存目录；场景定义（相机路径、设置）入库。

| 编号 | 名称 | 内容 | 用途 |
|---|---|---|---|
| B1 | Sponza | Intel Sponza（CC-BY） | 基础渲染、材质、GI |
| B2 | Bistro | Amazon Lumberyard Bistro 外景 + 内景（CC-BY 4.0） | 综合画质与性能（主基准） |
| B3 | 几何压力 | 程序化生成：≥ 10 亿实例化三角形，其中 ≥ 1 亿个唯一三角形 | 虚拟化几何、流送 |
| B4 | 光源压力 | 程序化生成：10 万个动态光源 + 自发光网格 | ReSTIR DI、分簇光照 |
| B5 | 对象压力 | 1 万个 TS 驱动的对象 + 5 万个物理刚体 | 游戏线程、物理、TS 边界开销 |
| B6 | 角色 | 5 个英雄级角色（发丝级头发、皮肤、眼睛）+ 50 个群众角色 | 角色渲染与动画 |
| B7 | 开放世界 | 程序化生成：16 km² 地形 + 植被 + 水体 + 云 + 昼夜循环 | 环境、流送 |
| B8 | 材质 | OpenPBR 材质球阵列 + 白炉场景 | 材质正确性 |

### 11.2 性能目标（参考机）

除特别说明外，均为 `nova bench` 固定相机路径、3 次运行的中位数，Profile 配置。

| 场景 | 模式 | 输出分辨率与超分 | 目标 | 阶段 |
|---|---|---|---|---|
| B1 | 光栅 | 1440p 原生 + TAA | ≥ 120 fps | P4 |
| B2 | 光栅 | 1440p 原生 + TAA | ≥ 60 fps | P4 |
| B2 | 光栅（P7 全功能） | 1440p DLSS 质量 | ≥ 90 fps | P7 |
| B3 | 光栅 | 1440p DLSS 质量 | ≥ 60 fps，显存 ≤ 预算 | P8 |
| B2 | 混合 | 1440p DLSS 质量 | ≥ 60 fps | P9 |
| B4 | 混合 | 1440p DLSS 质量 | ≥ 60 fps | P9 |
| B2 | PT | 1440p DLSS 性能 + RR | ≥ 30 fps 渲染帧率 | P10 |
| B2 | PT + 4 倍多帧生成 | 1440p DLSS 性能 + RR | ≥ 100 fps 显示帧率 | P10 |
| B3 | PT（Mega Geometry） | 1440p DLSS 性能 + RR | ≥ 20 fps 渲染帧率 | P10 |
| B5 | 光栅 | 1440p | 游戏线程 ≤ 8 ms | P6 |
| B6 | 混合 | 1440p DLSS 质量 | ≥ 60 fps | P11 |
| B7 | 混合 | 1440p DLSS 质量 | ≥ 60 fps，飞行穿越无卡顿 | P12 |

**通用性能指标**（从引入相关功能的阶段起持续有效）：

| 指标 | 目标 |
|---|---|
| 帧时间稳定性 | p99 ≤ 1.5 × 中位数 |
| 卡顿 | PSO 预热后，5 分钟飞行穿越中超过 33 ms 的帧数为 0 |
| 着色器编译卡顿 | 预热后没有超过 4 ms 的编译卡顿 |
| 启动 | 缓存命中时，从 `nova run` 到第一帧截图 ≤ 3 秒（B1） |
| TS 热重载 | ≤ 1 秒 |
| Slang 热重载 | 单个材质 ≤ 1 秒 |
| 显存 | 始终 ≤ 配置的预算 |
| 帧生成倍率 | 2 倍模式显示帧率 ≥ 1.8 倍渲染帧率；4 倍模式 ≥ 3.2 倍 |
| DirectStorage 吞吐 | NVMe 上有效吞吐 ≥ 2 GB/s |

### 11.3 画质目标

FLIP 均值在固定的 3 个机位上测量（每个基准场景在 `bench/scenes/` 中定义），参考图像为参考模式 16384 spp 的收敛结果。

| 指标 | 目标 | 阶段 |
|---|---|---|
| BSDF 白炉测试（所有模式共用的 BSDF 代码） | 能量误差 ≤ 1% | P4 起 |
| 参考路径追踪器 vs OpenPBR / MaterialX 参考渲染（B8） | FLIP ≤ 0.05 | P11 |
| 光栅模式 vs 参考（B2） | FLIP ≤ 0.15 | P7 |
| 混合模式 vs 参考（B2） | FLIP ≤ 0.10 | P9 |
| 实时 PT（静止后累积） vs 参考（B2） | FLIP ≤ 0.08 | P10 |
| DLSS 质量模式 vs 16 倍超采样原生渲染（静态场景收敛后） | FLIP ≤ 0.05 | P5 |
| 时间稳定性：静态相机下第 32 帧以后相邻帧之间 | FLIP ≤ 0.01 | P5 起 |
| LOD 过渡：虚拟化几何飞行穿越中相邻帧之间 | FLIP ≤ 0.02 | P8 |
| 黄金图回归（同一机器、同一驱动） | FLIP ≤ 0.01 | P3 起 |

### 11.4 稳定性目标

| 指标 | 目标 |
|---|---|
| D3D12 调试层 + GPU 验证 | 全部测试零错误（Debug 配置） |
| 退出时存活的 D3D12 对象 | 0 |
| C++ ASan 构建 | 单元测试全部通过 |
| 浸泡测试（B2 和 B7 交替运行 2 小时） | 无崩溃；内存和显存增长 < 2% |
| 编译警告 | 引擎自有代码 `/W4 /WX` 零警告 |
| 脚本错误 | 不导致引擎退出（D9） |

### 11.5 AI 易用性目标

- **AI 任务基准**：`bench/ai-tasks/` 下的每个任务包含 `task.md`（任务描述，和普通用户提需求的方式一样）和 `verify.ts` 或 `verify.json`（自动判定）。
- 从 P3 起，每个阶段至少新增 2 个任务，覆盖该阶段的新能力。P15 时任务总数 ≥ 20。
- **执行方式**：新开一个 AI 会话（没有任何先前上下文），只给出仓库路径和 `task.md`，不进行人工干预。
- **通过标准**：P6 时通过率 ≥ 70%；P15 时 ≥ 85%。

任务示例：

| 任务 | 验证方式 |
|---|---|
| 做一个第三人称角色，跳跃高度 2 米，滞空 0.8 秒 | 回放 + 数值断言 |
| 加一个可拾取物品系统，并写测试 | `nova test` 通过 + 回放断言 |
| 照着 `refs/rain-night.png` 做一个雨夜街道 | 截图与参考图的相似度 + 人工复核 |
| 写一个描边后处理 pass | 黄金图 |
| 实现一个卡通风格的 BSDF，并在三种模式下都能使用 | 三种模式的黄金图 |
| 用 compute shader 实现 1 万个 boid 群聚 | 性能 + 截图 |
| 修复一个故意注入的引擎 bug（只给症状描述） | 原有测试恢复通过 |
| 把给定场景的帧时间优化到 8 ms 以下 | `nova bench` |

---

## 12. 开发阶段与验收

### 12.1 通用验收标准

每个阶段除了自身的验收项，还必须满足以下全部条件：

1. 从干净克隆开始执行 `nova fetch && nova build` 成功，引擎自有代码零警告。
2. 之前所有阶段的测试全部通过（不允许回退）。
3. `nova lint` 通过（模块依赖、绑定一致性、格式、tsc、错误码表）。
4. Debug 配置下全部测试零 D3D12 调试层错误，退出时零存活对象。
5. 本阶段新增的每个公共 API 都有 JSDoc 和至少一个示例；示例都纳入黄金图测试。
6. 本阶段涉及的模块都有 `docs/architecture/<模块>.md`；AGENTS.md 已更新。
7. 本阶段的设计决策都有 ADR。
8. 从 P3 起：本阶段新增至少 2 个 AI 任务，且全部任务的通过率满足 §11.5。
9. `nova accept PNN` 生成报告且全部通过，你签字确认。

### 12.2 阶段总览

| 大阶段 | 阶段 | 名称 | 版本里程碑 |
|---|---|---|---|
| A 地基 | P0 | 仓库与工具链 | |
| | P1 | 运行时核心与图形设备 | |
| | P2 | 脚本宿主与 L1 GPU API | |
| | P3 | AI 观测与控制闭环 | **v0.1：AI 闭环可用** |
| B 可用引擎 | P4 | 渲染基线与场景 API | |
| | P5 | 超分、帧生成与低延迟 | |
| | P6 | 玩法系统 | **v0.5：可以开发游戏** |
| C 顶级画质 | P7 | 高端光栅与参考路径追踪器 | |
| | P8 | 虚拟化几何与流送 | |
| | P9 | 混合光追 | |
| | P10 | 实时路径追踪 | **v0.9：全部渲染模式** |
| | P11 | 材质与角色 | |
| | P12 | 环境与特效 | |
| D 完成 | P13 | 程序化与 AI 素材管线 | |
| | P14 | 发布与工程化 | |
| | P15 | 1.0 总验收 | **v1.0** |

依赖关系：

```
P0 → P1 → P2 → P3 → P4 ─┬→ P5 ─┬→ P7 → P8 → P9 → P10 ─┬→ P11 ─┬→ P13 → P14 → P15
                        └→ P6 ─┘                        └→ P12 ─┘
```

P5 和 P6 可以并行；P11 和 P12 可以并行。P7 依赖 P5（超分和运动矢量）和 P6（动画驱动的运动矢量测试）。

---

### 12.3 P0：仓库与工具链

**目标**：任何人（包括 AI）从干净克隆开始，用一条命令就能构建和自检。

**交付物**：

- §9.1 的目录骨架；每个 `engine/` 模块的空目录和 README。
- 顶层 `CMakeLists.txt` 和 `CMakePresets.json`（Ninja；debug / dev / profile / shipping 四种预设）。
- `nova.cmd` 分发器 + `tools/nova.py`：`fetch`、`build`、`lint`、`doctor`、`accept` 的骨架。
- `third_party/` 子模块机制和 `VERSIONS.md`。
- `.clang-format`、`.editorconfig`、根目录和 `lib/` 的 `tsconfig.json`。
- `nova doctor`：检查操作系统、显卡、驱动、§2.2 的全部能力、工具链版本，输出 JSON。
- `nova accept` 能生成符合模板的报告。
- AGENTS.md 包含 P0 交付的命令。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P0-1 | 干净克隆构建 | `nova fetch && nova build` 在参考机上成功，零警告 |
| P0-2 | 环境自检 | `nova doctor --json` 列出 §2.2 的全部能力，参考机上必需能力全部通过；在核显上运行时正确报告各项能力 |
| P0-3 | 构建配置 | 四种预设都能构建一个占位可执行文件 |
| P0-4 | 验收报告 | `nova accept P0` 生成 `docs/acceptance/P00.md` |
| P0-5 | lint | `nova lint` 能检测出一个故意违反模块依赖规则的改动 |

---

### 12.4 P1：运行时核心与图形设备

**目标**：引擎能可靠地打开窗口、用独显渲染、截图、记录日志并干净退出，而且在任何情况下都不弹窗。

**交付物**：

- `core`：JSONL 日志、`Result`、句柄表、enkiTS 任务系统、Tracy 打点、错误码注册。
- `platform`：SDL3 窗口（窗口 / 无边框 / 全屏）、文件系统、efsw 文件监听、全局禁止对话框、显卡适配器选择（默认独显，并导出 `NvOptimusEnablement` 和 `AmdPowerXpressRequestHighPerformance`）。
- `rhi`：NVRHI D3D12 设备、Agility SDK、调试层与 GPU 验证开关、Aftermath 崩溃转储、翻转模型交换链、可撕裂支持、HDR 能力检测。
- `app`：主循环，游戏线程与渲染线程分离（此时还是空帧）、帧节奏控制。
- `nova run` 参数：`autoshot`、`frames`、`headless`、`adapter`、`res`、`window`、`validation`。
- PNG 截图（HDR 时同时输出 EXR）。
- stdout 结果摘要（§8.2）。
- `examples/00-clear`。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P1-1 | 截图 | `nova run examples/00-clear autoshot=10` 生成 PNG，像素颜色与预期一致 |
| P1-2 | 无头模式 | `headless=1` 在没有窗口的情况下完成同样的截图 |
| P1-3 | 独显选择 | 日志中记录的适配器是 RTX 5070 Ti；`adapter=integrated` 时切换到 AMD 核显且正常截图 |
| P1-4 | 不弹窗 | 故意触发断言、D3D 错误、SDL 错误，均写入日志，进程以非零码退出，没有任何对话框 |
| P1-5 | 设备丢失 | 故意触发 TDR / 设备移除，生成 Aftermath 或 DRED 的文字报告 |
| P1-6 | 干净退出 | Debug 配置下调试层零错误，退出时零存活对象 |
| P1-7 | 启动速度 | 从启动到第一帧 ≤ 1 秒 |
| P1-8 | 日志格式 | 日志的每一行都能通过 JSON 解析，并符合 §8.2 的字段规范 |

---

### 12.5 P2：脚本宿主与 L1 GPU API

**目标**：AI 可以用 TS 和 Slang 直接操作 GPU，修改后 1 秒内看到效果，出错时能看到准确的 TS 位置。

**交付物**：

- `script`：V8 嵌入（游戏线程上单个 isolate）、ES 模块加载器、source map（错误栈映射到 TS 行号）、`console` 输出到 JSONL、V8 Inspector。
- esbuild 集成、`nova check`（tsc）、`nova fetch` 下载 V8、esbuild、便携 Node + TypeScript。
- `tools/bindgen`：从 C++ 注解生成 V8 绑定和 `types/nova-native.d.ts`。
- `gpu`：Slang 运行时编译服务与模块缓存、bindless 描述符堆、Buffer / Texture / Sampler / Shader / ComputePipeline / GraphicsPipeline（顶点路径 + 网格着色器路径）、异步回读。
- `graph` 最小版本：compute、raster、present 三种 pass。
- `nova/app`：生命周期、`onFixedUpdate`、时间。
- TS 热重载（`import.meta.hot`）、Slang 热重载。
- 句柄校验与泄漏警告（§3.6）。
- 示例：`01-compute-pattern`（TS 中的 compute shader 写入纹理并显示）、`02-mesh-shader-triangle`、`03-hot-reload`。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P2-1 | compute 示例 | `01-compute-pattern` 的截图与预期图案一致（像素检查） |
| P2-2 | 网格着色器 | `02-mesh-shader-triangle` 截图正确 |
| P2-3 | TS 热重载 | 修改 TS 后，从文件保存到新画面 ≤ 1 秒（以日志时间戳测量，10 次取中位数） |
| P2-4 | Slang 热重载 | 修改着色器后 ≤ 1 秒；故意写入编译错误时，旧着色器继续工作，日志包含 Slang 文件和行号 |
| P2-5 | 类型检查 | 故意写错类型，`nova check` 退出码为 1，输出 TS 文件和行号 |
| P2-6 | 错误栈 | 运行时异常的日志中，`src` 字段指向正确的 TS 行 |
| P2-7 | 脚本出错不退出 | 抛出未捕获异常后，引擎继续运行；修复代码后自动恢复 |
| P2-8 | 句柄安全 | `dispose()` 后继续使用对象，抛出 `NV-HANDLE-0001` 并带有创建位置；不 `dispose()` 而丢弃引用，出现 `NV-LEAK-0001` 警告 |
| P2-9 | 绑定一致性 | 修改 C++ 注解但不重新生成绑定时，`nova lint` 失败 |
| P2-10 | 调试器 | `inspect=9229` 时 VS Code 能附加并命中 TS 断点 |

---

### 12.6 P3：AI 观测与控制闭环（v0.1）

**目标**：AI 能在游戏运行时观察、操作和验证，完整的开发闭环跑通。

**交付物**：

- `ctl`：JSON-RPC 服务端（命名管道）+ `nova ctl` 客户端，实现 §8.3 的全部方法（`scene.*` 在此阶段基于 L1 对象实现，P4 后扩展到场景 API）。
- 参数注册系统（`nova/debug`）：引擎和游戏都能注册可读写的参数。
- 性能数据：CPU 分段计时 + 每个 pass 的 GPU 时间戳。
- `shots=` 连续帧拼图、`nova record`。
- 输入录制与回放（`record-input` / `input`），回放中的断言（`checks`）。
- 确定性模式（§3.10）与 `state.hash`。
- `nova/test`（`describe` / `it` / `expect`）与 `nova test`；FLIP 黄金图框架（失败时输出差异热力图）。
- `nova bench` 框架；`nova accept` 完整实现。
- 调试绘制 API。
- `bench/ai-tasks/` 框架与前 2 个任务。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P3-1 | 闭环演示 | 脚本化流程：启动游戏 → `ctl eval` 移动一个对象 → `ctl screenshot` 的截图中对象位于新位置 |
| P3-2 | 回放可复现 | 同一回放运行 3 次，最后一帧的状态哈希完全相同，截图 FLIP ≤ 0.01 |
| P3-3 | 时间控制 | `time.pause` 后画面停止；`time.step 10` 后帧号正好增加 10 |
| P3-4 | 连续帧拼图 | `shots=0:120:10` 生成包含 13 格的拼图，每格标注帧号 |
| P3-5 | 黄金图失败 | 故意改变渲染结果，`nova test --golden` 退出码为 2，并输出差异热力图 |
| P3-6 | 性能数据 | `ctl perf` 返回每个 pass 的 GPU 耗时，总和与帧 GPU 时间的偏差 ≤ 10% |
| P3-7 | 参数读写 | `ctl param.set` 修改游戏注册的参数后立刻生效，`param.get` 读回一致 |
| P3-8 | AI 任务 | 新会话中的 AI 仅依靠仓库完成前 2 个 AI 任务 |

---

### 12.7 P4：渲染基线与场景 API

**目标**：用 Three 风格的 API 加载 glTF 并得到正确的 PBR 画面；渲染管线全部由 TS 和 Slang 描述。

**交付物**：

- `graph` 完整版：临时资源别名、异步计算队列、Enhanced Barriers（不支持时回退）、图缓存、`native` 节点类型。
- `render` / `scene`：GPU 场景（实例、材质、网格缓冲）、变换层级批量更新、渲染快照。
- `lib/render`：可见性缓冲光栅（顶点路径 + 网格着色器路径）、GPU 视锥剔除 + 两遍 HZB 遮挡剔除、分簇光照、级联阴影（基线）、IBL、透明物体（排序前向渲染）、HDR 管线、基础自动曝光、色调映射（ACES 2.0 / AgX / Neutral）、SDR / HDR10 / scRGB 输出、自研 TAA + 运动矢量 + 抖动。
- `shaders/nova`：OpenPBR 子集 BSDF（多次散射补偿）、`IMaterial` / `IBSDF` 接口。
- `lib/scene` + `lib/math`：§5.2 中 L3 的类，包括程序化几何体、`MeshStandardMaterial` / `MeshPhysicalMaterial`（子集）/ `OpenPBRMaterial` / `SlangMaterial`、`Renderer.setAnimationLoop`、`OrbitControls`。
- `asset` v1：glTF 导入与烘焙、纹理压缩、增量缓存、`*.meta.json`、`nova cook`、资源校验报告。
- 场景 JSON 的加载与保存；`docs/api/three-differences.md`。
- 示例 ≥ 15 个（几何体、材质、灯光、glTF、自定义材质、自定义 pass、后处理等）。
- 基准场景 B1、B2、B8 的定义与 `nova fetch --bench`。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P4-1 | 基准场景渲染 | B1、B2 渲染正确（黄金图，人工复核首次黄金图） |
| P4-2 | 性能 | 达到 §11.2 中 P4 的目标 |
| P4-3 | 白炉测试 | BSDF 能量误差 ≤ 1% |
| P4-4 | Three 兼容 | 一组用 Three.js 写法编写的测试脚本（≥ 20 个常见用法）不加修改即可运行，结果正确 |
| P4-5 | 自定义能力 | 示例中的 `SlangMaterial` 和自定义 pass 只使用公共 API，并且能在光栅模式下正确显示 |
| P4-6 | 管线开放 | 内置渲染管线全部位于 `lib/render` 和 `shaders/`，不存在游戏代码无法访问的内部 pass（以代码审查加 lint 规则检查） |
| P4-7 | HDR 输出 | HDR10 模式下日志记录色彩空间和元数据正确；EXR 截图数值范围合理 |
| P4-8 | 增量烘焙 | 第二次 `nova cook` 在没有修改时 ≤ 1 秒 |
| P4-9 | 资源校验 | 故意放入尺度错误和 PBR 数值异常的模型，校验报告能指出问题 |
| P4-10 | 透明度 | `nova ctl graph` 输出完整的渲染图 JSON，包含每个 pass 的耗时 |

---

### 12.8 P5：超分、帧生成与低延迟

**目标**：DLSS 全家桶在 N 卡上正确工作，非 N 卡有完整的回退路径。

**交付物**：

- Streamline 集成：DLSS SR（全部预设）、DLAA、Reflex（§3.5 的全部打点）、帧生成与多帧生成、HUD-less 与 UI 标记、正确的关闭流程。
- FidelityFX SDK：FSR 3.1 超分与帧生成。
- 超分自动选择（§4.7）、动态分辨率。
- `nova bench` 报告渲染帧率、显示帧率和延迟数据（Reflex 统计）。
- `nova doctor` 报告 Streamline 各功能的可用性。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P5-1 | DLSS 画质 | DLSS 质量模式 vs 16 倍超采样原生渲染，FLIP ≤ 0.05（静态收敛后） |
| P5-2 | 时间稳定性 | 静态相机下相邻帧 FLIP ≤ 0.01 |
| P5-3 | 帧生成 | 2 倍模式显示帧率 ≥ 1.8 倍渲染帧率；4 倍多帧生成 ≥ 3.2 倍（窗口在前台且关闭垂直同步） |
| P5-4 | Reflex | Streamline 日志中没有关于打点的警告；bench 报告延迟数据 |
| P5-5 | UI 标记 | Streamline 日志中 HUD-less 和 UI 资源标记有效、没有警告；录像中 UI 在相机快速移动时没有拖影 |
| P5-6 | 非 N 卡回退 | `adapter=integrated`（AMD 核显）下 FSR 3.1 和自研 TAA 两条路径都能正确运行（黄金图） |
| P5-7 | 干净关闭 | 开启帧生成时退出，调试层零错误，零存活对象 |
| P5-8 | 动态分辨率 | 设置帧预算后，在负载变化时帧时间保持在预算的 ±10% 以内 |

---

### 12.9 P6：玩法系统（v0.5）

**目标**：只用 TS 就能做出一个完整的可玩游戏。

**交付物**：

- §6 中的输入、时间、物理（Jolt）、寻路（Recast / Detour）、动画（ozz + GPU 蒙皮 + 变形目标）、音频（miniaudio + Steam Audio）、UI（RmlUi + FreeType + HarfBuzz + msdfgen）、存档、随机数。
- 物理、寻路、骨骼、声源的调试可视化。
- `nova sim`。
- 模板：`third-person`、`fps`、`2d`、`sim`。
- 基准场景 B5。
- 演示项目：第三人称动作小场景（角色控制器、寻路敌人、动画混合、HUD、音效、存档）。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P6-1 | 演示项目 | 演示项目可玩；完全由 TS（和可选的 Slang）编写；有回放测试覆盖核心玩法 |
| P6-2 | 确定性 | 同种子同回放运行 10,000 帧，3 次运行的状态哈希逐帧一致 |
| P6-3 | 批量模拟 | `nova sim --runs=100 --speed=max` 完成并输出统计 JSON |
| P6-4 | 游戏线程性能 | 达到 §11.2 中 B5 的目标 |
| P6-5 | 中文 UI | 包含中文、英文、数字混排的 UI 黄金图正确；缩放 4 倍仍然清晰 |
| P6-6 | 空间音频 | 日志中声源相对监听者的方位、衰减、遮挡数值与几何关系一致 |
| P6-7 | 模板 | 四个模板都能 `nova new` 后直接运行并通过自带测试 |
| P6-8 | AI 任务 | AI 任务通过率 ≥ 70% |

---

### 12.10 P7：高端光栅与参考路径追踪器

**目标**：光栅模式达到当代一线引擎的光栅画质，并建立画质真值。

**交付物**：

- 参考路径追踪器 v1（累积式，支持 P4 的材质子集，`mode=reference`、`spp=N`）。
- 虚拟阴影贴图、接触阴影、PCSS；XeGTAO + 弯曲法线；分层 SSR；DDGI。
- 面光源（LTC）、IES、光照函数；分簇贴花；屏幕空间折射。
- 物理大气与天空、空气透视；视锥体素体积雾、局部雾体积、体积光。
- 物理相机、直方图自动曝光、散景景深、逐物体运动模糊、物理 Bloom、镜头光晕、色差、暗角、胶片颗粒、LUT 与 OpenColorIO、HDR 输出调校。
- 调试视图（§4.10 中与本阶段相关的部分）。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P7-1 | 性能 | 达到 §11.2 中 P7 的目标 |
| P7-2 | 画质 | 光栅模式 vs 参考，FLIP ≤ 0.15（B2，3 个机位） |
| P7-3 | 参考收敛 | 参考模式在 16384 spp 时，与 8192 spp 结果的 FLIP ≤ 0.01（证明已收敛） |
| P7-4 | 昼夜 | 日出到日落的连续帧拼图中天空、空气透视和曝光过渡平滑，无跳变（相邻帧 FLIP ≤ 0.02） |
| P7-5 | 体积稳定 | 静态相机下体积雾的相邻帧 FLIP ≤ 0.01 |
| P7-6 | 后处理开放 | 每个后处理效果都是 `lib/render` 中的独立 pass，可以单独替换或移除 |

---

### 12.11 P8：虚拟化几何与流送

**目标**：在 12 GB 显存内流畅渲染电影级几何复杂度的场景。

**交付物**：

- 烘焙时构建簇 LOD DAG（meshoptimizer + nv_cluster_lod_builder）。
- 簇流送与页池；网格着色器光栅 + compute 软光栅；簇级两遍 HZB 遮挡剔除。
- Work Graphs 路径（可选能力）与 ExecuteIndirect 回退。
- 虚拟纹理 + Sampler Feedback 流送；可变速率着色。
- DirectStorage + GDeflate；`.pak` 格式。
- 世界分区流送；显存预算管理器。
- 基准场景 B3。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P8-1 | 性能 | 达到 §11.2 中 B3 的目标，显存始终 ≤ 预算 |
| P8-2 | LOD 过渡 | 飞行穿越中相邻帧 FLIP ≤ 0.02，无可见跳变 |
| P8-3 | 卡顿 | 世界流送飞行穿越中没有超过 33 ms 的帧 |
| P8-4 | 吞吐 | DirectStorage 有效吞吐 ≥ 2 GB/s |
| P8-5 | 回退 | 关闭 Work Graphs 后结果一致（FLIP ≤ 0.01），性能差异记录在报告中 |
| P8-6 | 显存压力 | 把预算设为 6 GB 后依然稳定运行，只出现分辨率降级，不崩溃、不卡顿 |

---

### 12.12 P9：混合光追

**目标**：混合模式在主流 RTX 显卡上以 60 fps 运行，画质明显超越纯光栅。

**交付物**：

- 加速结构管理：增量构建、压缩、实例化、蒙皮模型的 refit。
- RT 阴影、RT 反射、RTAO。
- ReSTIR DI（RTXDI），包括自发光网格光源。
- SHaRC（DDGI 作为回退）。
- NRD 集成；N 卡上的 DLSS RR 路径。
- 基准场景 B4。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P9-1 | 性能 | 达到 §11.2 中 P9 的目标（B2、B4） |
| P9-2 | 画质 | 混合模式 vs 参考，FLIP ≤ 0.10（B2） |
| P9-3 | 降噪稳定 | 静态相机下相邻帧 FLIP ≤ 0.01（RR 和 NRD 两条路径分别测量） |
| P9-4 | 非 N 卡 | AMD 核显上以低分辨率运行混合模式（NRD 路径），结果正确（黄金图），不要求性能 |
| P9-5 | 可组合 | 在光栅模式上只开启 RT 反射的组合能正常工作（示例 + 黄金图） |

---

### 12.13 P10：实时路径追踪（v0.9）

**目标**：实时路径追踪达到行业顶级水平，并与参考渲染器共用代码。

**交付物**：

- 实时 PT 模式：ReSTIR PT / ReSTIR GI + ReSTIR DI。
- NRC（可选能力，SHaRC 回退）；DLSS RR；多帧生成。
- RTX Mega Geometry（可选能力，代理 LOD BLAS 回退）。
- DXR 1.2 OMM 与 SER（可选能力）。
- 光源 BVH。
- 参考路径追踪器升级为与实时 PT 共用 BSDF 和采样代码。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P10-1 | 性能 | 达到 §11.2 中 P10 的目标 |
| P10-2 | 画质 | 实时 PT 静止累积后 vs 参考，FLIP ≤ 0.08（B2） |
| P10-3 | 共用代码 | 实时 PT 和参考渲染器调用同一套 BSDF 模块（代码审查 + 白炉测试结果一致） |
| P10-4 | 回退 | 关闭 NRC、Mega Geometry、OMM、SER 后，PT 依然正确运行（黄金图），性能差异记录在报告中 |
| P10-5 | 模式切换 | 运行中在四种模式之间切换 20 次，无错误、无泄漏 |

---

### 12.14 P11：材质与角色

**目标**：材质和角色的表现达到 AAA 水准。

**交付物**：

- 完整 OpenPBR；MaterialX 导入；分层材质；视差遮蔽、细节法线。
- 皮肤（光栅可分离 SSS / PT 次表面散射）、发丝级头发（渲染 + 模拟 + LOD）、眼睛、布料。
- 运动匹配、全身 IK、物理动画混合、面部变形目标。
- RTX NTC（可选）、神经材质实验（可选能力）。
- 基准场景 B6。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P11-1 | 材质正确性 | 参考渲染器 vs OpenPBR / MaterialX 参考渲染，每种材质分层 FLIP ≤ 0.05（B8） |
| P11-2 | 性能 | 达到 §11.2 中 B6 的目标 |
| P11-3 | 跨模式一致 | 同一材质在四种模式下的结果与参考的差异满足各模式的画质指标 |
| P11-4 | 运动匹配 | 演示中角色的移动、转向、急停流畅；回放测试中脚步滑动 ≤ 2 cm |
| P11-5 | AI 任务 | AI 能用运动匹配 API 做出一个角色控制器（AI 任务） |

---

### 12.15 P12：环境与特效

**目标**：开放世界环境和特效达到 AAA 水准。

**交付物**：

- 体积云、昼夜与天气系统（雨、雪、湿润）。
- FFT 海洋、岸线、浅水、焦散、水下效果。
- 地形（裁剪图 + 运行时虚拟纹理）、植被（风场、程序化摆放、impostor、OMM）。
- NanoVDB 体积、GPU 欧拉烟雾模拟。
- GPU 粒子系统（Slang 模块）、破坏。
- 基准场景 B7。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P12-1 | 性能 | 达到 §11.2 中 B7 的目标，飞行穿越无卡顿 |
| P12-2 | 粒子规模 | 100 万个 GPU 粒子在混合模式下 ≥ 60 fps |
| P12-3 | 特效黄金图 | 特效示例集的黄金图全部通过 |
| P12-4 | 天气过渡 | 晴到雨的过渡连续帧拼图中，湿润、云量、光照平滑变化 |
| P12-5 | 粒子开放 | 粒子发射器、更新、渲染模块都能由游戏用自定义 Slang 模块替换（示例） |

---

### 12.16 P13：程序化与 AI 素材管线

**目标**：AI 在没有外部素材的情况下也能做出好看的内容；有外部生成器时能自动接入。

**交付物**：

- `nova/procgen`：§7.4 的全部能力。
- 程序化音频合成节点；Steam Audio 光线追踪声学。
- `nova asset gen` 与插件协议（§7.5）、模拟生成器、ComfyUI 和图生 3D 适配器示例。
- 资源校验报告的完整规则。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P13-1 | 纯程序化 | AI 任务：不使用任何外部素材，用 TS 做出一个风格化村庄场景（截图人工复核 + 性能达标） |
| P13-2 | 一致性 | 同一噪声函数的 CPU 结果和 GPU 结果在容差内一致 |
| P13-3 | 插件协议 | 模拟生成器走完 请求 → 生成 → 导入 → 校验 的完整流程 |
| P13-4 | 校验 | 一组故意有问题的素材，校验报告都能指出具体问题 |

---

### 12.17 P14：发布与工程化

**目标**：游戏可以打包发布，在没有开发工具的电脑上稳定运行。

**交付物**：

- `nova package`：可执行文件改名、图标与版本信息、`.pak`（DirectStorage + GDeflate，可选加密）、脚本压缩混淆 + V8 代码缓存或快照、Shipping 配置（关闭 ctl 和 Inspector）、第三方许可声明、Streamline 正式版 DLL、Agility SDK 目录。
- PSO 缓存流程：测试时记录 → 打包附带 → 启动时后台预编译。
- 崩溃报告：minidump + 离线符号化的文字报告。
- 画质预设与按显卡自动检测。
- 可选模块：XeSS、dav1d 视频播放、GameNetworkingSockets、OpenUSD 导入。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P14-1 | 独立运行 | `nova package --verify`：包复制到临时目录，在开发工具不在 PATH 中的环境下运行 B2 演示并通过截图验证 |
| P14-2 | 无编译卡顿 | 打包版本预热后，飞行穿越中没有超过 4 ms 的着色器编译卡顿 |
| P14-3 | 浸泡测试 | 满足 §11.4 的浸泡测试标准 |
| P14-4 | 崩溃报告 | 故意触发崩溃，生成可读的、带符号的文字报告 |
| P14-5 | 包内容 | 包中没有 `.ts`、`.slang` 源码和 `.pdb`；第三方许可声明完整 |

---

### 12.18 P15：1.0 总验收

**目标**：所有指标同时达成，并用三个旗舰演示证明引擎的能力。

**交付物**：

1. **开放世界环境演示**：基于 B7，包括昼夜、天气、水体、植被，三种实时渲染模式都可切换。
2. **角色动作演示**：第三人称战斗，包括英雄级角色（头发、皮肤）、运动匹配、特效、破坏、空间音频。
3. **AI 全程序化游戏**：由一个新开的 AI 会话，只依靠本仓库，从零完成一个可玩的小游戏（时间预算 1 天，人只提供需求描述和反馈）。
4. 完整文档：每个公共 API 都有 JSDoc 和示例；每个模块都有架构文档；AGENTS.md 完整。

**验收项**：

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| P15-1 | 全部性能指标 | §11.2 的全部指标在同一个构建上同时达成 |
| P15-2 | 全部画质指标 | §11.3 的全部指标同时达成 |
| P15-3 | 全部稳定性指标 | §11.4 的全部指标同时达成 |
| P15-4 | AI 易用性 | ≥ 20 个 AI 任务，通过率 ≥ 85% |
| P15-5 | 旗舰演示 | 三个演示全部可运行、可打包，有录像和验收报告 |
| P15-6 | 透明度 | 除 §10.3 的闭源组件外，所有运行的代码在仓库中都有源码（依赖审计报告） |

通过后打 tag `v1.0.0`。

---

## 13. 工程规范

### 13.1 代码规范

**C++**：

- C++20；引擎代码不使用异常（§3.8）。
- 命名：类型和枚举用 PascalCase，函数和变量用 camelCase，宏用 `NOVA_` 前缀的全大写，文件名用 snake_case。
- 格式由 `.clang-format` 强制。
- 每个模块对外只暴露 `engine/<模块>/include/nova/<模块>/` 下的头文件。
- 第三方代码不受 `/W4 /WX` 约束（只对引擎自有目标开启）。

**TS**：

- `strict: true`、`noUncheckedIndexedAccess: true`。
- 命名遵循 Three.js 的习惯：类用 PascalCase，方法和属性用 camelCase，常量用 UPPER_SNAKE_CASE。
- 公共 API 必须有 JSDoc（含单位、取值范围、示例）。

**Slang**：

- 遵循 HLSL 习惯；公共模块放在 `shaders/nova/`；每个文件开头注释说明用途和输入输出。

**通用**：

- 文件编码 UTF-8（无 BOM）。
- 换行：`.cmd` / `.bat` 用 CRLF，其余用 LF（由 `.gitattributes` 规定）。
- 注释和文档使用中文或英文均可；API 名称和错误码使用英文。

### 13.2 文档规范

- 计划书正文冻结（§1.6）。
- 每个重要设计决策写一个 ADR。
- 每个模块有 `docs/architecture/<模块>.md`，说明职责、数据流、线程、公共接口、已知限制。
- 错误码表和 API 文档由工具生成，不手写。

### 13.3 Git 工作流

- 主分支 `main` 始终可构建且全部测试通过。
- 每个阶段在分支 `pNN-<名称>` 上开发（例如 `p04-render-baseline`），验收通过后合并进 `main`。
- 提交信息格式：`[PNN] <模块>: <简述>`，例如 `[P04] render: add visibility buffer pass`。
- 本仓库的提交身份使用 GitHub noreply 邮箱（已在本地 git 配置中设置），不使用真实邮箱。
- 仓库中不提交日志、截图（黄金图除外）、构建产物、下载的依赖、测试用的临时游戏项目。
- 黄金图使用较低分辨率（例如 960×540）的 PNG，以控制仓库体积。

### 13.4 阶段验收流程

1. 开发完成后运行 `nova accept PNN`，生成 `docs/acceptance/PNN.md`。
2. 你审阅报告（数值、截图、AI 任务结果），在报告末尾的签字栏填写"通过"和日期。
3. 合并阶段分支，打 tag `pNN-accepted`。
4. 未通过的项写明原因，修复后重新运行 `nova accept`。

---

## 14. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 范围巨大（相当于一线商业引擎的渲染器） | 进度 | 严格按阶段推进，每个阶段都产出可用版本；大量移植已有的开源参考实现（RTXPT、RTXDI、NRD、XeGTAO、meshoptimizer 等）；AI 闭环（P3）最先完成 |
| 预编译 V8 的版本或可用性变化 | P2 | 锁定版本并在仓库外缓存安装包；ADR 中记录自行编译 V8 的备用流程 |
| NVIDIA SDK 的许可或分发方式变化 | P5、P9、P10 | 每个 NVIDIA 功能都有开源回退路径，回退路径同样验收 |
| 驱动对 Work Graphs、DXR 1.2、Cooperative Vectors 的支持不稳定 | P8、P10、P11 | 全部作为可选能力，有回退路径 |
| 参考机只有 12 GB 显存 | P8 起 | 显存预算管理和流送是必需功能；P8 验收包含 6 GB 预算的压力测试 |
| TS 与原生之间的调用开销 | 性能 | 批量接口（TypedArray 共享内存）、变换的脏标记批量同步；B5 基准持续监控 |
| Slang 编译速度影响热重载 | 迭代速度 | 模块缓存；只重新编译受影响的部分；P2 验收中有耗时指标 |
| 笔记本双显卡（Optimus）选错适配器 | 全部 | 导出独显偏好符号 + DXGI 按性能偏好枚举；`nova doctor` 和日志记录实际使用的适配器 |
| 帧生成在窗口失去焦点或开启垂直同步时不生效 | P5 验收 | 验收时窗口保持前台，关闭垂直同步；在报告中记录测量条件 |
| AI 任务基准的结果有波动 | 验收 | 每个任务运行 3 次取多数结果；任务描述和判定标准在加入时就固定 |

---

## 附录 A：已知坑（来自以往项目的经验）

这些经验来自本机上的 stream-engine（Wicked + Streamline）和 Lucent（基于 RTXPT 的构建）项目：

1. **Streamline 调用会改动命令列表状态**：每次调用 Streamline 之后都要使引擎缓存的命令列表状态失效。
2. **Streamline 关闭流程**：退出前先 `BeginShutdown()`，再额外 Present 几帧，然后释放；否则会出错或泄漏。
3. **`slSetD3DDevice` 必须在设备创建之后调用。**
4. **帧生成**：只在窗口位于前台且关闭垂直同步时才有明显的帧率提升。
5. **模态错误框会让后台运行的进程看起来像卡死**：AI 看不到对话框，所以必须全局禁止对话框（D9）。
6. **脚本层持有原生指针会导致随机崩溃**：stream-engine 的 Lua 层跨帧持有变换指针，导致约 10% 的随机段错误。nova 用代际句柄从设计上避免（§3.6）。
7. **着色器路径依赖当前目录**：运行时要把着色器和资源路径解析为相对可执行文件或项目目录的绝对路径，不依赖 cwd。
8. **较新的 MSVC 会让第三方代码的 `/WX` 编译失败**：只对引擎自有目标开启 `/WX`。
9. **Git Bash 中通过 `cmd /c` 传递路径**：需要 `MSYS_NO_PATHCONV=1` 并注意斜杠方向，否则会在仓库里生成错误的目录。
10. **autocrlf 导致补丁应用失败**：本仓库关闭 autocrlf，换行由 `.gitattributes` 统一管理；应用第三方补丁时用 `git apply --ignore-whitespace`。
11. **不要中途终止 git 子模块克隆**：会留下空的子模块工作区，需要在子模块里 `git reset --hard` 修复。
12. **生成代码中的反斜杠转义**：通过脚本生成或修改 C++ / Python 代码后，用 grep 检查 `'\\'`、`"\n"` 之类的转义是否被破坏。
13. **首次启动编译着色器很慢，可能失败**：PSO 缓存与预编译流程（§4.3、P14）就是为了解决这个问题。
14. **截图只用引擎内部截图**：绝不截取用户桌面。

---

## 附录 B：勘误与追加记录

按 §1.6，正文冻结后发现的事实错误或必要的追加说明，只在本附录中按时间顺序追加，不修改正文。

| 日期 | 涉及章节 | 内容 |
|---|---|---|
| 2026-12-04 | §2.2、§2.3、§12.4 P1-3、§12.8 P5-6、§12.12 P9-4 | **参考机核显不满足 §2.2 的必需能力。** P0 的 `nova doctor` 实测：参考机的 AMD Radeon 610M 只支持 Feature Level 12_1，Mesh Shader Tier 0，因此按 §2.2 引擎不会在它上面运行。§2.3 把它当作验证非 NVIDIA 回退路径的设备，这一假设不成立。受影响的验收项：P1-3 的 `adapter=integrated` 部分、P5-6、P9-4。这些验收项的"非 NVIDIA 路径必须有真实验证"的目的不变，需要一块满足 §2.2 的非 NVIDIA 显卡（AMD RX 6000 及以上、Intel Arc 或 RDNA2 及以上核显）。在拿到这类设备之前，这三项在验收报告中标为"待设备"，不以软件适配器（WARP）替代：实测 WARP 的 VRS 只有 Tier 1，同样不满足 §2.2。 |
