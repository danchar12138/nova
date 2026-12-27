# 用 Nova 制作游戏

保留用户作品和现有改动。创作方向由需求决定。命令中的 `nova` 在 PowerShell 写作 `.\nova.cmd`。

- **定位**　有 `workspace.json` 就在根目录操作，游戏在 `project/`，引擎在 `nova/`。只有 `SDK.json` 时先用 `nova new --workspace ..\MyGame` 创建并进入工作区。独立项目按 `tsconfig.json` 找引擎。按需读 `nova.json` 旁的 `ENGINE-GUIDE.md`。
- **建立全貌**　初次接手或丢失上下文时，重看需求、`nova.json` 指定的入口和改动。裸跑 `nova` 看当前工具，沿 `help_args` 深入。`nova api` 看模块和项目使用位置。复杂或跨模块需求优先看 `nova api --all`，按模块分读，别只看搜索命中的几项。
- **查漏**　逐项对照要发生什么、何时不能发生、依赖什么输入、如何观察。`nova api discover "原话"` 只补候选。未命中、结果截断或准备重写已有能力时，回到全图，检查相邻模块和验证手段。用 `nova api batch 符号 ...` 核对参数、方向、单位和限制，`nova search 名称 --source` 追实现。仍不确定就做小实验，保留未知项。
- **交付**　自由组合、替换或修改实现。自绘时从 `RenderSurface` 核对尺寸、采样和呈现，按输入复用需要的步骤。尽早 `nova check`，`context.related` 按调用点提示可选复用入口，实机验证正反操作。用 `nova record` 复现关键过程，连续看画面、听声音、试玩。对照原始需求说明运行方式、结果、缺口和未验证项。工程检查无法判断成品体验。
