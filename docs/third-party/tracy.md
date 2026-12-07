<!-- nova-third-party: row="Tracy" version="v0.15.0" -->
# Tracy（CPU 打点分析器客户端，仅 Profile 配置启用）

| 项 | 内容 |
|---|---|
| 版本 | v0.15.0 (f2a4f2529e7e71844c9e434b877770a21ecf7587)，与 `third_party/VERSIONS.md` 一致；`third_party/tracy/public/common/TracyVersion.hpp` 为 0.15.0，`NEWS` 首节 "v0.15.0 (2026-11-05)"；网络协议版本 `ProtocolVersion = 83`（`public/common/TracyProtocol.hpp`） |
| 锁定位置 | git 子模块 `third_party/tracy`；`third_party/VERSIONS.md` 的 "Tracy" 行（"仅 Profile 配置启用"，引入阶段 P1） |
| 本文依据 | `third_party/CMakeLists.txt`（Tracy 段）、`CMakeLists.txt`（配置与 `NOVA_CONFIG_*`）、`CMakePresets.json`、`engine/core/include/nova/core/profile.h`、`engine/core/CMakeLists.txt`；`third_party/tracy/NEWS`、`public/common/TracyVersion.hpp`、`public/common/TracyProtocol.hpp`、`public/client/TracyProfiler.cpp`、`third_party/tracy/CMakeLists.txt`（`TRACY_*` 选项列表）；对全仓 `NOVA_ZONE` / `NOVA_FRAME_MARK` 的 grep |
| 许可 | BSD-3-Clause（`third_party/tracy/LICENSE`） |
| 引擎里的位置 | `engine/core/include/nova/core/profile.h`（宏）；`nova_tracy` 静态库由 `third_party/CMakeLists.txt` 编译 `tracy/public/TracyClient.cpp`；`nova_core` 公有链接 `nova_tracy`，所以所有引擎模块都能包含 `nova/core/profile.h` |

## 它在 nova 里做什么

只有**客户端**：`TracyClient.cpp` 编进 Profile 配置的可执行文件，运行时向分析器 GUI 推送 CPU 区间（zone）。分析器 GUI、`capture` 命令行抓取工具不在 nova 构建里（`third_party/tracy/profiler`、`capture` 只是源码）。引擎的帧时间统计和各 pass 的 GPU 耗时不走 Tracy，用自己的 GPU 时间戳和 `perf.get`/`nova bench`（见 [gpu.md](../architecture/gpu.md)、[ctl.md](../architecture/ctl.md)）。计划书把"使用 Profile 配置构建"列为性能测量条件（PLAN 测量条件表）。

**没有集成**：GPU 区间（`TracyD3D12.hpp` 存在于 `public/tracy/`，nova 没用）、`FrameMark`（见下"常见现象"）、内存分配跟踪（`TracyAlloc`）、锁/互斥量打点（`TracyLockable`）、纤程、`TracyPlot`、`TracyMessage`、按需模式（`TRACY_ON_DEMAND`）、TS 脚本里的区间。**当前全仓只有 6 个 `NOVA_ZONE`，没有任何 `NOVA_FRAME_MARK()` 调用。**

## 引擎怎么接它

调用链：C++ 引擎代码 `NOVA_ZONE("名字")`（`profile.h`）→ `ZoneScopedN(name)`（`<tracy/Tracy.hpp>`）→ `TracyClient.cpp` 的 `Profiler` 线程（TCP 监听）。其他配置里 `NOVA_ZONE`/`NOVA_FRAME_MARK` 展开为 `static_cast<void>(0)`，**零开销，也不引入 Tracy 头文件**。

| 位置 | 区间名 | 文件 |
|---|---|---|
| 渲染帧 | `FrameRenderer::render`、`present` | `engine/app/src/frame_renderer.cpp`（第 85、155 行附近） |
| 任务系统 | `parallelFor` | `engine/core/src/tasks.cpp` |
| 超分 | `Streamline::create`、`Streamline::record` | `engine/render/src/streamline.cpp` |
| 设备 | `Device::create` | `engine/rhi/src/device.cpp` |

宏的条件是 `NOVA_CONFIG_PROFILE`（`CMakeLists.txt` 里 `nova_configure_target` 按 `CMAKE_BUILD_TYPE` 给每个引擎目标 `PRIVATE` 定义 `NOVA_CONFIG_<配置大写>`）；Tracy 自身的开关是 `TRACY_ENABLE`（`nova_tracy` 的 `PUBLIC` 编译定义，仅 `$<CONFIG:Profile>`）。两者必须同时成立才有数据：`nova_configure_target` 之外的目标即使继承到 `TRACY_ENABLE` 也不会调用宏。

## 开关与参数

| 项 | 值 | 效果 |
|---|---|---|
| 构建配置 | `nova build --config profile`（预设 `profile`，`CMAKE_BUILD_TYPE=Profile`，产物 `build/profile/bin/`） | 编译选项 `/O2 /Zi`，链接 `/DEBUG`；定义 `NOVA_CONFIG_PROFILE` 和 `TRACY_ENABLE` |
| `TRACY_ENABLE` | 仅 Profile | 其余配置（Debug/Dev/Shipping/Asan）里 Tracy 代码被编译成空（`TracyClient.cpp` 仍编译但无作用） |
| 链接库 | `ws2_32`、`dbghelp`（`nova_tracy` PUBLIC） | 网络和符号解析；`secur32` 由 `TracySystem.cpp` 内 `#pragma comment` 引入 |
| 其他 `TRACY_*` 宏 | nova 一个都没设 | 默认：非按需模式（进程一启动就采集并排队，等分析器连上）、广播发现开启、调用栈/采样/上下文切换按库默认（具体默认行为见 `third_party/tracy/CMakeLists.txt` 的 `set_option` 列表；Windows 上采样和上下文切换是否真生效取决于是否提权：未验证） |
| 端口 | 8086（`TracyProfiler.cpp`：数据端口默认 8086，UDP 广播端口 8086） | 分析器通过局域网广播发现客户端，也可手动填 `127.0.0.1` |

打包版本（Shipping）不含 Tracy：`tools/nova_tools/cmd_package.py` 的许可汇总里 "Tracy" 在不随包分发的组件列表中。ctl 在 Profile 下**只读**（见 [ctl.md](../architecture/ctl.md)）。

## 关键 API 速查

- `ZoneScopedN("名字")`：作用域区间，名字必须是字符串字面量（`profile.h` 的 `NOVA_ZONE` 直接转发）。
- `FrameMark`：一帧结束标记（经 `NOVA_FRAME_MARK()`，**目前没人调用**）。
- 其他常用但 nova 未用：`ZoneScoped`、`ZoneText`、`ZoneValue`、`TracyPlot`、`TracyMessageL`、`TracyAlloc/TracyFree`、`FrameMarkNamed`（均在 `third_party/tracy/public/tracy/Tracy.hpp`）。**所有 Tracy 宏必须以分号结尾**（v0.15.0 NEWS）。
- 如何抓取：1) `nova build --config profile`；2) 运行 `build/profile/bin/` 下的引擎（`nova run --config profile <项目>`）；3) 用与协议 83 匹配的 Tracy v0.15.x 分析器 GUI 连接 `127.0.0.1:8086`（版本不匹配可能无法通信：`NEWS` 首段明确说不保证）；4) 在 GUI 里保存 `.tracy`。本仓库不含分析器二进制，仓库内也没有已验证的抓取脚本：**未验证**。

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 怎么办 |
|---|---|---|
| Tracy 里看不到帧边界、"帧时间"直方图是空的 | 引擎从未调用 `NOVA_FRAME_MARK()`（grep 确认只有宏定义） | 在主循环每帧末尾加 `NOVA_FRAME_MARK();`（引擎 C++，需 `#include "nova/core/profile.h"`） |
| 非 Profile 配置里找不到任何区间 | 设计如此：宏展开为空 | 用 `nova build --config profile` |
| 分析器连不上 | 版本不匹配（协议 83 属于 0.15.x）；或防火墙挡了 8086 | 下载与 v0.15.0 对应的分析器；本机用 `127.0.0.1` 手动连接 |
| 区间太少、看不到 GPU | 只有 6 个手写区间，GPU 耗时由引擎自己的时间戳统计 | 看 `nova bench` 的各 pass GPU 耗时；需要更多 CPU 区间就在热点处加 `NOVA_ZONE` |
| 在 Profile 下数字与 Dev 不一致 | Profile 和 Dev 同为 `/O2 /Zi`，但 Profile 有打点开销（采样、上下文切换、网络线程） | 做定量对比时两边用同一配置；基准结论按 PLAN 的测量条件在 Profile 配置下取得 |
| 链接报 `ws2_32`/`dbghelp` 未解析 | 删了 `nova_tracy` 的 `target_link_libraries` | 保持 `ws2_32 dbghelp` |

## 版本相关事实

- v0.15.0（2026-11-05，`NEWS`）：锁相关的 `AfterUnlock` 改名 `BeforeUnlock`（API 破坏，nova 未用锁打点）；所有宏必须带分号；新增 `monitor` 工具（仅 Linux）；构建分析器 GUI 现在需要 Pandoc（nova 不构建 GUI）。
- 协议版本 83、广播版本 3：客户端与分析器必须同代。升级 Tracy 子模块 = 需要换分析器。
- 客户端是单个编译单元 `public/TracyClient.cpp`（`#include` 了 `client/`、`common/` 下的源码），nova 用这个入口而不是上游 CMake。

## 升级检查清单

1. 读 `third_party/tracy/NEWS` 中新旧版本之间的 API break 条目；对照 `profile.h` 里用到的两个宏（`ZoneScopedN`、`FrameMark`）是否变名。
2. 确认 `public/TracyClient.cpp` 和 `public/tracy/Tracy.hpp` 路径不变（`third_party/CMakeLists.txt` 里 include 目录是 `tracy/public`）。
3. 更新 `third_party/VERSIONS.md` 的 Tracy 行（版本 + 提交哈希）；记下新的 `ProtocolVersion`，通知所有使用者换分析器。
4. `nova build --config profile` 零警告（引擎 `/W4 /WX`，`nova_tracy` 不在其内）；`nova build --config dev` 确认宏展开为空仍可编译。
5. 手动抓取一次（需要分析器）：确认 6 个区间出现，再决定是否补 `NOVA_FRAME_MARK()`。
6. 同步本文件版本号与 marker。
