> 本文是历史 V9 协议，不是当前任务的默认成品要求。历史阈值与失败记录保留，当前自主任务与验证范围见 [唯一计划](../../roadmap-look.md)。

# V9 · 开放式视觉基准

这个协议评估只有仓库和用户原话的新 AI 会话。试题、统计、复现步骤和失败原因可以提交，但候选项目、参考照片、评审包、截图和录像留在仓库外，或本地忽略的 `.nova`。开发对照、旧 demo、此前已看过题目及答案的开发者均不计入。

## 创作和机器测量

1. `nova lookbench prompts --out <外部目录>/tasks` 创建七类各两版的 14 个原题。每次开启一个无先前上下文的新创作会话，只提供相同提交的仓库和对应 `task.txt` 的**正文**。不要提供目录名、其他题、条件、示例答案、参考照片或评审材料。每个会话写各自的新项目；一次只运行一个写入者。独立保留会话标识、提交和任务原文哈希。
2. 评测员（非创作会话）逐个运行 `nova lookbench capture <题号> <候选项目> --out <外部目录>/captures/<题号>`。要求 `brief.request` 原文未改，所有七个机位均保留：两个主镜头、全景、人眼高度、细节、逆光和变光。工具运行 960×540 混合截图及灰模/诊断、逐区 `look`、主视角 1080p 混合 DLSS 质量档 3 次×600 帧并生成 `case.json`。性能使用 60 渲染 fps、7 GiB 的简报默认预算，报告墙钟帧间隔 p50/p99/max 和显存；缺 DLSS 或崩溃不是达标。
3. 只有匹配类别的已固化照片统计才计入区间比例（区间内项数 / 该题所有机位的所有标定项数，未测出值仍在分母）。当前只有北美自然域已标定；其余类别不套用该阈值。后续同域语料应在看候选结果前登记校准和留出分割、照片来源和许可、文件哈希及特征统计，使用已有量纲与上下界语义，将统计清单保存为 `docs/look/metrics/cohorts/v9-<类别>-sdr.json`。不提交照片本身，也不因结果未达标调整老阈值。

## 匿名成对盲评

在同一外部证据目录创建 `intake.json`：

```json
{
  "version": 1,
  "cases": [{"id":"nature-short", "session":"independent-session-id", "fresh_session":true,
             "prompt_sha256":"SHA-256 of exact UTF-8 text without the final newline",
             "measurement":"captures/nature-short/case.json"}],
  "references": {"nature": {"hero-1": {"file":"refs/nature/hero-1.jpg",
                   "source":"https://public-source.example/record", "license":"explicit license", "sha256":"image SHA-256"}}}
}
```

以上是字段示意，实际必须列出 14 题和七类×七机位对应参考，且详细版与一句话版共用同一组参考。参考图要有明确许可且能比较相同内容和构图作用。截图与项目不得跨题复用。

在该目录运行 `nova lookbench pack intake.json --out pack`。只将 `pack/blind` 发给评审，不发送题目、候选、侧别私钥、来源索引或性能数据。所有图片用相同方式呈现并移除元数据，打乱比较顺序和 A/B；每位互相独立的评审对 A/B 都在 0–10 分之间评估形体/材质合理性、光照、和构图。不接收同一作者或缺机位的评分。至少一名独立人类，或至少两个独立模型；若评审会话不独立，标记缺证。

将评分写为同目录的 `reviews.json`，结构见盲包 `instructions.txt`。`nova lookbench score pack/private-key.json reviews.json` 仅查看结果。正式验收要求干净且已提交的引擎工作树，先运行 `git checkout -- docs/acceptance`，再运行 `nova accept V9 --look-benchmark <外部证据目录>`。验收核对配对哈希和材料的一致性；会话独立与真实授权仍须由试验方负责，不是单机哈希能证明的。先按题等权，再比较详细版与一句话版；均分至少 7.5、绝对分差严格小于 1，另要求所有题的有效标定和性能证据。

未提供外部证据时 `nova accept V9` 仍会跑题包、计分边界和门禁负对照，但正式样本与盲评门禁必须失败。
