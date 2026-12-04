# AI 任务基准（PLAN §11.5）

衡量"一个新会话中的 AI 仅依靠仓库就能完成多少事"。每个任务一个目录：

- `task.md`：交给 AI 的任务说明（不提示 API 细节，AI 要自己读 AGENTS.md、docs、examples）。
- `check.py <工作目录>`：自动判定，退出码 0 = 通过，最后一行 stdout 是 JSON。

运行方式（由开发者或编排脚本执行）：

1. `python tools/ai_task.py prompt <任务> <工作目录>` 打印给 AI 的完整提示。
2. 在**全新的会话**（没有本仓库开发历史的上下文）里把提示交给 AI；AI 只能读仓库，在工作目录里创建游戏项目。
3. `python tools/ai_task.py check <任务> <工作目录>` 运行判定，并把结果写入 `results.json`。

任务数量随阶段增长（P3 起每阶段至少新增 2 个，P15 时 ≥ 20 个）；通过率门槛见 PLAN §11.5。
`results.json` 记录每个任务最近一次的结果、运行日期和被测提交，作为 `nova accept` 的证据。
