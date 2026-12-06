# ADR 0018：P15（1.0 总验收）的实现选择与偏离

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。

## 背景

PLAN §12.18 的 P15：三个旗舰演示（开放世界环境、第三人称战斗角色、AI 全程序化游戏）、完整文档；验收 P15-1…6：全部性能、画质、稳定性指标在同一个构建上同时达成，AI 任务 ≥ 20 个且通过率 ≥ 85%，三个演示可运行可打包并有录像和报告，透明度（依赖审计）。通过后打 tag `v1.0.0`。

## 与计划字面不同的地方

1. **开源上游的预编译二进制没有放进仓库（P15-6）。** 计划写“除 §10.3 的闭源组件外，所有运行的代码在仓库中都有源码”。实际：静态链接进引擎的 18 个开源依赖（SDL、NVRHI、Jolt、Recast、miniaudio、RmlUi、FreeType、meshoptimizer、Tracy、NRD、FLIP 等）都是 git 子模块，源码在仓库里。V8（含 ICU、Abseil、zlib 的 DLL）、AMD FidelityFX ffx-api、NVIDIA Streamline 是上游的预编译二进制，由 `nova fetch` 按 `third_party/downloads.json` 里锁定的版本和 sha256 下载（ADR 0005、0008），上游源码公开，但没有纳入仓库：V8 的源码树加构建需要数十 GB 和 depot_tools，Streamline 的运行库按 NVIDIA 的发布流程只以二进制分发。这些在审计报告里单独成类（`prebuilt`），并列出版本、许可证和哈希来源；闭源的只有 §10.3 列出的 DLSS 模型、D3D12 Agility SDK 和 DirectStorage，且 DLSS 有自研 TAA、FSR 3.1、NRD 的开源回退（P5/P9 已验收）。`nova audit` 把包里每个文件归类，出现不在清单里的文件就失败。
2. **ASan 构建（§11.4）：新增 `Asan` 配置，跑单元测试。** `cmake --preset asan` = Dev 的 `/O1 /Zi` 加 `/fsanitize=address`，引擎和全部静态链接的第三方库都被插桩；`nova_tests` 在这个配置下全部通过且 AddressSanitizer 零报告（`nova build --config asan --target nova_tests` 后运行 `build/asan/bin/nova_tests.exe`；验收 P15-3 在干净克隆里构建并运行）。运行时库 `clang_rt.asan_dynamic-x86_64.dll` 在 cl.exe 旁边，CMake 在构建后复制到测试程序旁。限制：Windows 上的 ASan 没有泄漏检测，泄漏由 D3D12 存活对象检查（零）和 `NV-LEAK` 句柄检查覆盖；预编译的 V8 等 DLL 没有插桩；整个引擎（带 GPU 的 `nova.exe`）不在 ASan 下运行，只运行单元测试，与 §11.4 的字面一致。
3. **`engine/graph`、`engine/scene`、`engine/test` 三个模块在 1.0 是保留的接缝，没有 C++ 实现。** PLAN 设想的 C++ Render Graph 编译器（资源别名、异步计算调度）、EnTT 场景存储、C++ 测试运行时都没有做：渲染图和场景是 TypeScript（`lib/nova/graph.ts`、`lib/nova/scene/`），因为每个 pass、每个对象都要对脚本可见、可替换（AI 友好是第一目标），而 P4–P12 的性能指标（B1…B7）在这样的结构下全部达成，没有出现需要搬到 C++ 的瓶颈；测试和基准用 Python 编排引擎进程更合适。三个模块的架构文档（`docs/architecture/{graph,scene,test}.md`）写明实际功能在哪里。依赖层级表不变；将来要做原生版本时在这些模块里实现，脚本接口不变。
4. **录像是 PNG 序列加拼图，没有 mp4。** 机器上没有 ffmpeg，下载它不值得（流量有限）。`nova record` 生成确定性的 PNG 序列和带帧号的拼图；验收报告附拼图（`docs/acceptance/P15-demos/`）。装了 ffmpeg 时 `nova record` 同时出 mp4。
5. **P15-1/2/3 是对 P1–P14 各项检查的重新运行。** 同一个干净克隆、同一个构建上依次重跑每个指标对应的验收函数，任何一项不通过则整项不通过（`accept_p15.composite`）。非 NVIDIA 硬件上的项（P5-6、P9-4、P10-4）仍是“不适用”，原因同 ADR 0002：参考机没有其他厂商的显卡。2 小时浸泡测试沿用 P14 的结果文件（ADR 0017：B2 6 段 + B7 1 段），验收不重跑（重跑要 2 小时以上，且打好的包与 P14 相同）。
6. **“每个公共 API 都有示例”的判定规则。** `tools/nova_tools/api_coverage.py`：`lib/nova` 下（含子目录）每个 `export` 要有 JSDoc；每个函数、类、常量、枚举要么在 `examples/`、`templates/`、`bench/`、`demos/`、`tests/` 或 `lib/**/tests/` 里被使用，要么它的 JSDoc 带 `@example`。类型和接口通过使用它们的函数展示。P15 的验收项 P15-7 检查。
7. **旗舰演示 3 的“新开 AI 会话”。** 由一个没有任何先前上下文的 AI 子会话，只得到仓库路径和一段玩法需求，从零写 `demos/ai-game`（时间预算 1 天，实际远少于此）；开发者（主会话）只在它完成初版后看截图给一轮反馈。过程和反馈记在 `demos/ai-game/README.md`。这与 §11.5 的 AI 任务不同，是单独的证据。

## 后果

- v1.0.0 的发布内容与计划书的差异集中在本 ADR 与 ADR 0007、0009、0010、0011、0012、0013、0014、0015、0016、0017。
- 预编译开源二进制不入库意味着没有网络且没有 `third_party/_downloads` 缓存时无法从零构建；哈希锁定保证拿到的是同一份二进制。

## 已知问题（1.0 带着发布，演示开发时发现）

1. **DLSS 光线重建 + 动态分辨率同时开启时，调试层报屏障错误**（资源 `nv.sl.tex2d.resource.dlssd.resource` 在 COPY_DEST 状态下被当作着色器资源读取，300 帧约 10 条）。资源是 Streamline 内部的，复现条件：窗口模式混合、`renderer.frameBudget > 0`、DLSS-RR。示例 32 等验收场景不同时开这两项，所以验收的“零错误”成立；`hero-combat` 演示因此保持 `frameBudget = 0`，用更轻的设置达到帧率。
2. **偶发的渲染线程访问冲突**（`buildTopLevelAccelStruct`，`d3d12-raytracing.cpp`）：演示 C 开发时在 GPU 被另一个引擎进程占用的情况下出现过两次，重跑不再复现。验收期间全部光追路径（B2/B4/B7、三个演示）多次运行没有再出现；如果再出现，崩溃报告（`nova crash symbolize`）会给出调用栈。
3. **打包版 `input=` 回放只从磁盘读**，打包游戏不能从档案里加载回放；演示用内置的 `view=` 脚本（`autoplay`、`tour`、`golden`、`cycle`）做黄金图和打包录像。
4. **`hero-combat` 的包着色器缓存只记录光栅与混合**，路径追踪模式在包里报“不在预编译缓存里”（`open-world` 三种模式都记录）。
5. 引擎缺口（演示作者反馈，不影响指标）：没有手柄/输入动作 API、没有鼠标锁定/隐藏、脚本没有退出游戏的调用、`BufferGeometry` 没有 `rotateX/Y`、渲染器忽略顶点色、`Destructible` 用 `Math.random`、人群代理没有速度/冲量接口、大尺寸 `lit` 粒子很贵。
