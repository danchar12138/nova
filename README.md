# nova

nova 是一个只面向 Windows PC 的高性能游戏引擎：

- **画质与性能**：实时路径追踪、混合光追、光栅与离线 reference，虚拟化几何，DLSS 4（超分、光线重建、多帧生成、Reflex）。
- **AI 易用性**：纯 CLI；Three.js 风格的 TypeScript API；AI 可以运行、截图、实时操作和验证游戏。
- **透明与自由**：C++ 核心 + 明文 TS / Slang 主体；除厂商闭源组件外全部源码可读；浅框架、无特权接口。

技术栈：C++20 · NVRHI（D3D12）· Streamline · Slang · V8 + TypeScript · Jolt · SDL3 等，完整列表见计划书 §10。

## 文档

- [唯一现行计划](docs/roadmap-look.md)，轻量、透明、开放创作与最高画质
- [历史定版计划书](docs/PLAN.md)，P0–P15 的设计与验收记录
- [AI 开发指南](AGENTS.md)
- [任务指南：怎么做某件事](docs/howto/README.md)
- [第三方组件速查（与锁定版本同步）](docs/third-party/README.md)
- [已知缺口登记](docs/known-gaps.md)
- [架构决策记录](docs/decisions/)
- [阶段验收报告](docs/acceptance/)

## 状态

只在 `main` 开发，版本以 [VERSION](VERSION) 与提交为准，不使用发布标签。`nova lint --fix` 增量格式化并检查自有 C++；`nova accept` 核验干净提交的工程正确性，不对创作方向打分。工具安装、提交钩子和历史专项入口见 [ADR 0152](docs/decisions/0152-engineering-acceptance.md)。

`nova new <目录>` 生成空入口。v3 的 `upscaler=auto` 固定 TAA、`denoiser=auto` 固定 NRD，明确请求不可用的后端将失败，见 [迁移说明](docs/decisions/0097-exact-graphics-requests.md)。旧项目的模板、植被和 GPUForest 接口变更见 [迁移说明](docs/decisions/0077-project-owned-content.md)。`nova --version` 读取源码版本，`build/dev/bin/nova.exe version` 查询构建版本。版本号与正式验收分开记录。

默认源码树不带图片。旧黄金图回归先运行 `nova fetch --test-data golden`，历史技术对照用 `reference`，验收图用 `evidence`，示例 48 用 `assets`。需要包含固定修订的本地 Git 历史，默认构建无需恢复。详见 [版本与可选资源](docs/decisions/0075-version-and-optional-history.md)。

当前开发采用 [ADR 0074](docs/decisions/0074-open-engine-and-model-workflow.md)。默认 AI 工作流不要求题材、参考图、统一机位或成品预期，首轮完成度与照片级上限仍待真实独立验证。下面版本记录只说明历史交付。

v1.2.1：P0–P15 全部验收（`docs/acceptance/`），三个旗舰演示在 `demos/`。v1.1.0 起加了画质路线图 Q1–Q11（辐射缓存、体积雾、无上限带阴影灯、皮肤与发丝、多次反弹反射、植被进光追、虚拟纹理、焦散、默认 ACES 2.0 与 HDR10），实测与未达标项见 [docs/roadmap-quality.md](docs/roadmap-quality.md)。还没做到的功能见 [docs/known-gaps.md](docs/known-gaps.md)，与计划的偏离见 [docs/decisions/](docs/decisions/)。

## 上手（Windows，NVIDIA RTX 显卡）

需要 Git、Python 3、Visual Studio 2022 的 C++ 工具链和 CMake。

```
git clone --recurse-submodules <仓库地址>
cd nova
nova.cmd fetch    # 从 third_party/vendor/ 解压预编译依赖（V8、Streamline、Slang……），不需要联网
nova.cmd build    # 构建引擎
nova.cmd capabilities           # 查公共工具和源码，不是设备探测
nova.cmd new my-game           # 空白项目，自主创作
nova.cmd check my-game
nova.cmd run my-game
nova.cmd blender tools\make_model.py --project my-game --out my-game\assets\generated\parts  # 可选 Blender 无头建模，需本机安装 Blender
```

项目呈现画面后，另开终端运行 `nova.cmd inspect graphics my-game` 和 `nova.cmd inspect scene my-game`。多模式发行声明、厂商运行库裁剪和诊断范围见 [ADR 0153](docs/decisions/0153-observable-graphics-delivery.md)。

只写 TypeScript 的游戏不需要装 Visual Studio，但需要有人给你编译好的 `nova.exe`。

## 许可

引擎自有代码使用 MIT 许可；第三方依赖的许可见计划书 §10。
