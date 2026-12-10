# nova 视觉工作台

画质由设置和内容共同决定。开启光线追踪会改善照明，但不会补上街道尺度、树种分布或材质的使用痕迹。先把一句需求变成可检查的简报，再用截图和测量判断下一处值得改的地方。

| 层 | 从这里开始 |
|---|---|
| [原理](principles/README.md) | 因果、细节、变化、光与空气、构图 |
| [施工](procedures/README.md) | 每层先做什么、怎么验收、常见失败，以及 [画质护栏](procedures/guardrails.md) |
| [算子](operators/README.md) | 当前公共 API、典型尺度与预算风险 |
| [测量](metrics/README.md) | 选证据、定域、理解阈值 |
| [失败模式](failures/README.md) | 由症状或报告 ID 找修法 |
| [领域](domains/README.md) | 自然、室内、城市 |
| [隐含需求](implicit/README.md) | 「必须有 / 通常有 / 可选」的规则源 |

```powershell
nova brief <项目> "清晨有薄雾的森林小镇"
nova brief <项目> --check
nova explain repeat_score
```

人工确认原话、尺度和机位意图，再实现项目的 `renderConfig.view` 分支。`nova shots <项目> --plan <项目>/brief.json` 负责截这些机位；真实画面还要用 `nova look <批次>/shots.json --brief <项目>/brief.json` 核对。详见 [简报和测量工作流](../howto/shots-and-look.md) 与 [路线图](../roadmap-look.md)。

交付前运行 `nova gate <项目> --shots <批次>/shots.json` 汇总原有门禁。开放式试题、固定采样和盲评独立性见 [V9 基准协议](benchmark/README.md)。
