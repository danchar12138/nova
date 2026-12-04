# nova

nova 是一个只面向 Windows PC 的高性能游戏引擎：

- **画质与性能**：实时路径追踪、混合光追、光栅三种模式，虚拟化几何，DLSS 4（超分、光线重建、多帧生成、Reflex）。
- **AI 易用性**：纯 CLI；Three.js 风格的 TypeScript API；AI 可以运行、截图、实时操作和验证游戏。
- **透明与自由**：C++ 核心 + 明文 TS / Slang 主体；除厂商闭源组件外全部源码可读；浅框架、无特权接口。

技术栈：C++20 · NVRHI（D3D12）· Streamline · Slang · V8 + TypeScript · Jolt · SDL3 等，完整列表见计划书 §10。

## 文档

- [定版计划书](docs/PLAN.md)：目标、架构、技术栈、阶段与验收标准
- [AI 开发指南](AGENTS.md)
- [架构决策记录](docs/decisions/)
- [阶段验收报告](docs/acceptance/)

## 状态

尚未开始开发，下一步是 P0（仓库与工具链）。

## 许可

引擎自有代码使用 MIT 许可；第三方依赖的许可见计划书 §10。
