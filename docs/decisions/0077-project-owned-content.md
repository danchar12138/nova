# 0077 项目拥有内容，默认实现只说明省略参数时的行为

2026-12-19，采纳。接续 [ADR 0074](0074-open-engine-and-model-workflow.md) 和 [版本规则](0075-version-and-optional-history.md)。

旧版项目说明把固定配置写成最佳画面，连空项目也声称已启用天空和阴影。植被接口在没有输入时生成五种物件，按英文名字决定密度图和根部染色。模型沿这些入口能得到可运行的占位场景，无法由此判断用户要求的完成度。

## 决策与迁移

- v2.0.0 的 `nova new <目录>` 和 `nova new blank <目录>` 生成空帧循环，无预选画面、玩法、相机、机位表或质量档。先按需求决定表达方式，实际运行后检查项目的关键体验，说明剩余占位。技术示例仅说明接口，模型可改写全部实现。项目选择简洁造型也应受尊重。
- 原 `3d`、`fps`、`third-person`、`sim`、`2d` 移至 `tests/fixtures/templates`。历史回归显式用 `nova new --legacy-fixture <名称> <目录>`，保留原测试和测量条件，旧普通调用会明确失败。历史源码仍在完整仓库，基础工作流不载入它们。
- `createSpecies` 移出公共库。将 `new Vegetation({ terrain })` 迁移为 `new Vegetation({ terrain, species })`，由项目提供 `VegetationSpecies` 的近远几何、材质、尺度、分布和需要的代理。空数组不生成物件，缺少输入报错。显式选择 `densityLayer`、`variation`、`contactColor` 和每物种的 `contactDepth`（米）。不再按物种名字猜测外观。历史输入与旧风格仅在测试代码中定义。
- 专用 `GPUForest` 和着色器归入 `bench/scenes/v5-forest`，继续使用公开 GPU 接口。项目可独立实现生成、剔除和间接绘制。检查器只认可含 `nova.json` 的基准或演示项目自己的 `shaders/`，不为单个着色器提供特例。

## 证据边界

见[唯一计划](../roadmap-look.md)第 13 节。这是破坏兼容性的工具和内容边界调整。用户项目需要主动迁移，既有独立质量与旧协议失败继续保留。后续审查其他默认效果时用实际故障判断，不为移除题材内容删除通用能力。
