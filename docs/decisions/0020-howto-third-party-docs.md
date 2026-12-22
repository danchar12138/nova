# ADR 0020：任务向指南、第三方组件速查与缺口登记

> 历史版本记录。作品、旧工具和资源入口已撤销；现行边界见 [ADR 0165](0165-creation-boundary.md)。

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。

## 背景

v1.0.1 把 V8、Streamline、FidelityFX、Slang、DXC、Agility SDK、DirectStorage 等预编译二进制放进了仓库，但 AI 在引擎里排查问题或写功能时，仍要自己去读这些组件庞大的上游资料，而且上游资料常常不是仓库里这个版本的。架构文档讲"是什么"，没有"怎么做"；ADR 里"推迟/不做/未验证"的条目散在十几篇里，哪些后来做了、哪些还开着没有一处能查。

## 决定

1. **`docs/third-party/` 第三方组件速查**：每个组件一篇（小库合并），格式固定：版本与依据、引擎集成位置、开关与参数、关键 API、常见现象→原因→怎么办、版本相关事实、升级检查清单。内容依据仓库里同版本的头文件、文档和引擎代码，不依据网上最新资料；没核实的写"未验证"。不把上游源码贴进仓库：V8 等的源码对 AI 没有帮助（体积大、搜索被淹没），Streamline 本来就没有源码，需要的是"nova 怎么用它"。
2. **版本同步由 `nova lint` 强制**（`tools/nova_tools/cmd_lint.py` 的 `check_third_party_docs`，规则名 `third-party-docs`）：文档开头的 `<!-- nova-third-party: row="…" version="…" -->` 必须匹配 `third_party/VERSIONS.md`；VERSIONS.md 每一行都要有文档覆盖；预编译二进制的版本必须出现在 `third_party/downloads.json` 对应条目里。升级依赖因此必须同时改文档（流程见 `docs/third-party/README.md`）。这个检查证明版本一致，不证明正文正确，所以升级时要走文档里的清单。
3. **`docs/howto/` 任务向指南**：12 篇，覆盖开发流程（新建与迭代、黄金图、录像、打包、素材、玩法配方）和渲染与 GPU（超分、渲染模式、Slang、虚拟几何体、性能、设备被移除）。写作时对照了选项解析、`--help` 和示例，开发流程类的命令实际运行过（见各篇"未验证"清单）。
4. **`docs/known-gaps.md` 缺口登记**：把 ADR 0002–0019 的推迟项对照当前代码重新分类（已完成、开放、有意不做、需要外部条件）。ADR 正文是历史记录不改，这里是现状。
5. `third_party/VERSIONS.md` 补上 NVIDIA Streamline 与 AMD FidelityFX 两行（之前只有 DLSS-RR 一行），让所有预编译件都有行可锁。

## 写文档时发现并改正的不一致

- AGENTS.md、`docs/architecture/vgeo.md` 写"虚拟网格不进光追"，实际上光追模式经 `rayProxy()` 看到粗代理；`app.md` 写阶段选项会被拒绝、`nova.json` 只解析少数键、运行摘要的脚本字段，都与代码不符；`core.md` 对 Tracy 打点的描述过满；AGENTS.md 与 旧用例 AGENTS.md 写 `nova check` 退出码 2，实际是 1。均已按代码改正。
- ADR 0009 第 5 条写"UI 文字输入没有接到界面"：事件链其实已接好，但全仓没有调用 `SDL_StartTextInput`，SDL3 默认不发文本事件，所以真实窗口里仍然收不到文字。这是缺口登记里的开放项。
- Tracy 只有 6 处 `NOVA_ZONE`，没有 `FrameMark`，抓取看不到帧边界。
- DirectStorage 的许可在 VERSIONS.md（微软可再分发）和 downloads.json（MIT）里写法不一致，公开发布前一并核对。

## 后果

- 依赖升级多了一步文档维护，换来 AI 不必重新研究上游。
- 文档与代码仍可能漂移（lint 只管版本）；指南里每个"未验证"都是待确认项。
- 没有改动任何引擎代码，没有重跑验收。
