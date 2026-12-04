# 0003：P1 依赖与实现选择

| 项 | 内容 |
|---|---|
| 状态 | 采纳 |
| 日期 | 2026-12-04 |
| 阶段 | P1 |
| 关联计划书章节 | PLAN §10.1、§12.4（P1 交付物与 P1-5） |

## 背景

计划书 §10.1 列出 P1 的依赖，并要求 Aftermath 做 GPU 崩溃转储、EXR 截图。实际落地时有三处需要具体决定。

## 决定

1. **DirectX-Headers 作为源码子模块（v1.717.0-preview）。** NVRHI 的 D3D12 后端默认在配置阶段用 FetchContent 从网络拉取它，这是隐藏的下载，违反 D2（全部明文、依赖显式）。改为子模块，并在 CMake 里先定义 `Microsoft::DirectX-Headers` 和 `Microsoft::DirectX-Guids` 目标，NVRHI 检测到后不再联网。
2. **GPU 崩溃报告使用 D3D12 DRED（设备移除扩展数据），Aftermath 推迟。** P1-5 的原文是"Aftermath 或 DRED 的文字报告"。Nsight Aftermath SDK 需要登录 NVIDIA 开发者站点下载，无法由 `nova fetch` 无人值守获取，且只覆盖 NVIDIA。DRED 是厂商无关的系统功能，满足 P1-5。Aftermath 在拿到可自动下载的分发方式后作为可选增强加入（不晚于 P14）。
3. **EXR 写出：P1 自带无压缩半精度 EXR 写出器（`core/image_io`），P4 用 OpenEXR 替换。** 候选的 tinyexr 仓库约 80 MB 且带大量无关依赖；P1 只需要把一张 RGBA16F 图写成标准 EXR。写出器只实现单部件、扫描线、无压缩、HALF 通道，并有单元测试校验文件头与像素。OpenEXR 在 P4 随资源管线引入，届时本写出器退役。

## 对验收的影响

- P1-5：DRED 报告满足原文。
- "HDR 时同时输出 EXR"：满足。
- 依赖全部显式，`nova fetch` 之外没有隐藏的网络访问。

## 后果

- NVRHI 通过 `add_subdirectory` 构建，关闭 Vulkan、验证层之外的可选项。
- 自带的 EXR 写出器只用于输出，不用于读取。
