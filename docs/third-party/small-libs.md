<!-- nova-third-party: row="enkiTS" version="v1.12" -->
# enkiTS（任务调度器，`TaskSystem::parallelFor` 的底层）

| 项 | 内容 |
|---|---|
| 版本 | v1.12 (0289cf6ffce86697e1f46cb4eeca1c946bffec71) |
| 锁定位置 | 子模块 `third_party/enkits`；VERSIONS.md "enkiTS" 行 |
| 本文依据 | `third_party/enkits/src/TaskScheduler.h`、`third_party/CMakeLists.txt`、`engine/core/include/nova/core/tasks.h`、`engine/core/src/tasks.cpp`、`engine/core/CMakeLists.txt`、`engine/app/src/run.cpp` |
| 许可 | zlib（`third_party/enkits/License.txt`） |
| 引擎里的位置 | `engine/core/src/tasks.cpp`（头文件私有，不向依赖者暴露）；`TaskSystem` 在 `engine/app/src/run.cpp` 创建 |

**做什么**：工作线程池；nova 只用 `enki::TaskScheduler` 与 `enki::TaskSet`。**接法**：`TaskSystem::init(threadCount=0)` → `scheduler.Initialize(n)`（0 = 硬件线程 − 2，至少 1；enkiTS 的 n 含调用线程）；`parallelFor(count, minGrain, body)` → `TaskSet.m_MinRange = max(1, minGrain)` → `AddTaskSetToPipe` + `WaitforTask`；`count <= minGrain` 或未启动时在调用线程直接执行；`shutdown` → `WaitforAllAndShutdown`。
**参数**：CMake `ENKITS_BUILD_EXAMPLES/C_INTERFACE/SHARED/INSTALL` 全 OFF（静态库，目标名 `enkiTS`）；`ENKITS_TASK_PRIORITIES_NUM` 取库默认 3；任务带 `NOVA_ZONE("parallelFor")`（仅 Profile）。**API**：`Initialize(uint32_t)`、`GetNumTaskThreads()`、`AddTaskSetToPipe`、`WaitforTask`、`WaitforAllAndShutdown`、`TaskSetPartition{start,end}`（`TaskScheduler.h`）。
**常见现象**：
- `parallelFor` 没有加速：`count <= minGrain` 走串行路径，调大 `count` 或减小 `minGrain`。
- 当前全仓只有 `run.cpp` 创建 `TaskSystem` 并 `shutdown`，没有其他模块调用 `parallelFor`（grep 确认）：不要假设已有并行热点；物理用 Jolt 自己的线程池，导航烘焙用 `std::thread`。
- 重复 `init` 是空操作（`running` 为真时直接返回）；`shutdown` 之后 `threadCount()` 为 0。
- 在任务体内再调用 `parallelFor` 的行为：未验证（enkiTS 支持嵌套等待，但 nova 未测试）。
**版本事实**：`Initialize(n)` 创建 n−1 个线程，线程 0 是调用线程（头文件注释）。**升级**：核对 `Initialize`/`TaskSet`/`WaitforTask` 签名；跑 `nova_tests` 与任一示例，看日志 "task system started with N threads"；更新 VERSIONS.md 与本节 marker。

<!-- nova-third-party: row="efsw" version="1.7.3" -->
# efsw（目录变化监视，热重载的底层）

| 项 | 内容 |
|---|---|
| 版本 | 1.7.3 (fe4253e421bdcbd3d468fae80eb4191f5222cbd2)；`third_party/efsw/CMakeLists.txt` 为 `project(efsw VERSION 1.7.3)` |
| 锁定位置 | 子模块 `third_party/efsw`；VERSIONS.md "efsw" 行 |
| 本文依据 | `third_party/efsw/include/efsw/efsw.hpp`、`third_party/CMakeLists.txt`、`engine/platform/include/nova/platform/file_watch.h`、`engine/platform/src/file_watch.cpp`、`engine/script/src/host.cpp` |
| 许可 | MIT（`third_party/efsw/LICENSE`） |
| 引擎里的位置 | `engine/platform/src/file_watch.cpp`（`nova::platform::FileWatcher`，链接 `efsw-static`）；使用者 `engine/script/src/host.cpp` |

**做什么**：监视项目目录和 `lib/`，驱动脚本与着色器热重载（[script.md](../architecture/script.md)）。**接法**：`FileWatcher::watch(dir, recursive=true)` → `efsw::FileWatcher::addWatch(dir, listener, recursive)`（失败返回 false）→ 首次成功时 `watch()` 在 efsw 自己的线程里启动；`handleFileAction` 在 efsw 线程里把 Add/Delete/Modified/Moved 转成 `FileChange` 入队（加锁）；主线程 `drain()` 取走。
**参数**：CMake `BUILD_SHARED_LIBS` OFF、`BUILD_STATIC_LIBS` ON、`BUILD_AGENT` OFF、`EFSW_INSTALL` OFF。`host.cpp` 的 `config.watch`（运行选项 `hot=0|1`，默认开）决定是否监视；忽略路径含 `/.nova/`、`/.git/`、`/node_modules/`；`.ts/.tsx/.js/.mjs/.json` 触发脚本重载，`.slang/.slangh/.hlsl` 触发着色器重载；15 ms 静默后才处理（编辑器常写两次）。
**API**：`addWatch(directory, listener, recursive[, options])`、`removeWatch`、`watch()`、`FileWatchListener::handleFileAction(watchid, dir, filename, action, oldFilename)`、`Actions::{Add=1,Delete=2,Modified=3,Moved=4}`（`efsw.hpp`）。nova 没传 `WatcherOption`，`followSymlinks` 保持默认关闭。
**常见现象**：
- 游戏每次存档都重新加载脚本：存档写进了被监视的项目目录里的 `.json`（pitfalls 第 91 条）；用 `.nova/saves/…` 或 `hot=0`。
- 保存一次文件触发多次事件：编辑器常写两次（`host.cpp` 注释），所以有 15 ms 去抖。
- `watch()` 返回 false：目录不存在或不可监视，宿主不报错、只是没有热重载；未验证网络盘/映射盘的行为。
- 打包版本没有热重载：`run.cpp` 里 `hc.watch = options.hotReload && !options.packaged`，打包运行不监视。
**版本事实**：1.7.3 的 `efsw.hpp` 带 `ReportCrossDirectoryMoves` 等选项，nova 未用。**升级**：核对 `addWatch`/`handleFileAction` 签名和 `Actions` 取值；改文件后观察一次脚本热重载与一次着色器热重载；更新 VERSIONS.md 与 marker。

<!-- nova-third-party: row="nlohmann/json" version="v3.12.0" -->
# nlohmann/json（C++ 里的 JSON，仅头文件）

| 项 | 内容 |
|---|---|
| 版本 | v3.12.0 (55f93686c01528224f448c19128836e7df245f72)；`include/nlohmann/detail/abi_macros.hpp` 为 3.12.0 |
| 锁定位置 | 子模块 `third_party/json`；VERSIONS.md "nlohmann/json" 行 |
| 本文依据 | `third_party/json/include/nlohmann/detail/abi_macros.hpp`、`macro_scope.hpp`、`third_party/CMakeLists.txt`、`engine/app/src/options.cpp`、`engine/app/src/run.cpp`、`engine/asset/src/cook_gltf.cpp` |
| 许可 | MIT（`third_party/json/LICENSE.MIT`） |
| 引擎里的位置 | 目标 `nova_json`（INTERFACE，include `json/include`）；用于 `engine/app`（nova.json、摘要）、`asset`（glTF）、`ctl`、`gpu`、`input`（回放）、`script`（host、sourcemap） |

**做什么**：解析和生成 nova.json、运行摘要 JSON、ctl 请求、回放文件、glTF JSON、着色器编译日志（`gpu.cpp`）。**接法**：`#include <nlohmann/json.hpp>`，`nlohmann::json::parse(text, nullptr, /*allow_exceptions=*/false)` 后用 `is_discarded()`/`is_object()` 判断（`options.cpp::loadProjectFile`）；类型不符会抛异常，所以该文件把取值放进 `try { … } catch (const nlohmann::json::exception&)` 并转成 `NV-APP-0002`。
**参数**：未定义任何 `JSON_*` 宏，全部库默认（`JSON_USE_IMPLICIT_CONVERSIONS` 默认 1，`macro_scope.hpp`）。**API**：`json::parse`、`value(key, default)`（键缺失给默认，类型错抛 `type_error`）、`dump()`、`is_discarded()`、`json::array()/object()`、`get<float>()`。
**常见现象**：
- nova.json 里字段类型写错（如 `clearColor` 不是数组）：`options.cpp` 报 `NV-APP-0002` 并带 `e.what()`，不是崩溃。
- 解析失败得到的是 discarded 值而不是异常：`allow_exceptions=false` 路径必须自己检查，否则后续 `[]` 访问会抛。
- 字段顺序：`json` 默认按键排序输出；需要保持插入顺序要用 `ordered_json`（nova 的摘要不依赖顺序；本节未逐处验证）。
- 编译变慢：`json.hpp` 很大，只在 `.cpp` 里包含，不要放进公共头文件。
**版本事实**：3.12.0 的 `abi_macros.hpp` 对版本不一致的混用会报错（#if 检查）。**升级**：替换子模块后全量编译；跑 `nova test` 与 `nova cook`（glTF 路径）；更新 VERSIONS.md 与 marker。

<!-- nova-third-party: row="doctest" version="v2.5.3" -->
# doctest（C++ 单元测试框架，仅用于 `nova_tests`）

| 项 | 内容 |
|---|---|
| 版本 | v2.5.3 (2d0a9359a60c51affe2a9bebb1be1dca47868151)；`doctest/doctest.h` 里 `DOCTEST_VERSION_MAJOR/MINOR/PATCH` = 2/5/3 |
| 锁定位置 | 子模块 `third_party/doctest`；VERSIONS.md "doctest" 行 |
| 本文依据 | `third_party/doctest/doctest/doctest.h`、`tests/CMakeLists.txt`、`tests/unit/main.cpp`、`tests/unit/*.cpp`、`tools/nova_tools/cmd_test.py` |
| 许可 | MIT（`third_party/doctest/LICENSE.txt`） |
| 引擎里的位置 | `tests/unit/*.cpp`（22 个 `TEST_CASE`，分布在 core/asset/vgeo/image/app/script/gpu 七个文件）；目标 `nova_tests`；不随包发布 |

**做什么**：C++ 单元测试。**接法**：`tests/unit/main.cpp` 定义 `DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN` 后包含 `<doctest/doctest.h>`（include 目录 `third_party/doctest`）；各 `*_tests.cpp` 写 `TEST_CASE`/`CHECK`；`nova test` 会运行 `build/<配置>/bin/nova_tests.exe`（存在时），也可直接运行并传 doctest 命令行。
**参数**：`nova_tests` 链接 `nova_core nova_asset nova_platform nova_app_lib nova_script nova_gpu nova_json`，定义 `NOVA_TEST_DATA_DIR`；`nova_copy_runtime_dlls`；Asan 配置额外复制 `clang_rt.asan_dynamic-x86_64.dll`。**API**：`TEST_CASE("名")`、`CHECK`/`REQUIRE`、命令行 `-tc=<名>`/`--test-case=`、`--list-test-cases`（`doctest.h`）。
**常见现象**：
- 想只跑一个用例：`nova_tests.exe -tc=<名字片段>`；`nova test --filter` 是给 TS 测试用的，不传给 doctest。
- GPU 相关测试在 `gpu_tests.cpp`（链接 `nova_gpu`）；并发使用 GPU 曾导致运行崩溃，别与别的 GPU 任务同时跑；没有 GPU 的机器上的结果：未验证。
- ASan 下泄漏检测不可用（`ASAN_OPTIONS=detect_leaks=0`，pitfalls 第 93 条）。
- 新测试文件没被编译：要把它加进 `tests/CMakeLists.txt` 的 `add_executable` 列表。
**版本事实**：`CHANGELOG.md` 首条是 v2.5.0（2026-03-26），而头文件版本宏是 2.5.3：以头文件宏为准。**升级**：重编 `nova_tests` 并全部通过（含 Asan 构建）；更新 VERSIONS.md 与 marker。

<!-- nova-third-party: row="NVIDIA FLIP" version="d3ab02a4425eb167d8a4021b382a2bafc6e6c838" -->
# NVIDIA FLIP（黄金图的感知差异度量，单头文件）

| 项 | 内容 |
|---|---|
| 版本 | 提交 d3ab02a4425eb167d8a4021b382a2bafc6e6c838（`FLIP.h`，LDR-FLIP） |
| 锁定位置 | 复制进 `third_party/flip/FLIP.h`（不是子模块，ADR 0006）；VERSIONS.md "NVIDIA FLIP" 行 |
| 本文依据 | `third_party/flip/FLIP.h` 文件头、`tools/flip/main.cpp`、`tools/flip/CMakeLists.txt`、`tools/nova_tools/cmd_test.py`、`tools/nova_tools/engine_run.py`、`docs/decisions/0006-ctl-time-and-golden-design.md` |
| 许可 | BSD-3-Clause（`third_party/flip/LICENSE`） |
| 引擎里的位置 | `tools/flip/main.cpp` → `nova_flip.exe`（`build/<配置>/bin/`）；`nova test <项目> --golden` 经 `flip_compare` 调用；不随包发布 |

**做什么**：比较渲染结果和参考 PNG，平均 FLIP 超限则 `nova test <项目> --golden` 退出码 2。**接法**：`nova_flip <reference.png> <test.png> [heatmap.png] [--ref-scale N]`，两图都是 sRGB，转线性后做 LDR-FLIP，最后一行 JSON：`{"result":"ok","mean":…,"max":…,"width":…,"height":…}`；尺寸不同报错；`--ref-scale N` 把 N 倍超采样的参考图在线性光下盒式降采样后再比较。
**参数**：项目 `nova.json` 的 `golden: {"frame": 30, "flip_max": 0.01}`，参考图 `<项目>/golden/default.png`；`variants`（如 `fsr`）有各自的 `args` 和 `flip_max`；`--update-golden` 重写参考图。观看条件用 FLIP 默认值（0.7 m、3840 px、0.7 m 宽，约 67 PPD，ADR 0006）。**API**：`FLIP::image<color3>`、`color3::sRGBToLinearRGB`（`FLIP.h`）。
**常见现象**：
- 静态画面相邻帧就有 FLIP 0.01：着色器里的逐帧抖动噪声（pitfalls 第 28 条），噪声必须固定。
- 混合模式黄金图要留容差（FLIP 0.09）：ReSTIR 的结果不逐像素确定（pitfalls 第 58 条）。
- 换驱动或显卡后黄金图失败：参考图只在同一台机器和驱动上比较（ADR 0006 第 6 条）；非 NVIDIA 硬件验证未做。
- 报 "image sizes differ"：窗口/渲染分辨率与参考图不一致；`--ref-scale` 只用于超采样参考。
**版本事实**：单头文件，没有发布标签，靠提交哈希锁定；只用 LDR 路径，HDR-FLIP 未接入。**升级**：替换 `FLIP.h` 后所有黄金图的 FLIP 数值可能变化，要用旧参考图重跑 `nova test <项目> --golden` 并复核阈值；更新 VERSIONS.md 与 marker。
