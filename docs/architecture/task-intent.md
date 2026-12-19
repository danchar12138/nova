# 开放任务简报 v2

依据 [ADR 0074](../decisions/0074-open-engine-and-model-workflow.md)，`nova brief` 默认生成 v2 明文 JSON。生成器不调用模型、不访问网络、不读取领域词表，也不导入任何图片。字段语义以公共 Python 实现 `tools/nova_tools/task_brief.py` 和回归测试为准，模型适配器可以自行生成或修改相同格式。

## 核心字段

| 字段 | 语义 |
|---|---|
| `version` | 整数 2 |
| `request` | 用户原话，保留完整请求 |
| `requirements` | 用户明确要求，`id` 唯一，`origin` 为 `user`，`text` 为原话片段，至少一项保留完整请求 |
| `assumptions` | 可修改的模型决策，`id`、`text`、`reason`，与用户要求分开 |
| `capabilities` | `id`、`status`，可为 `unknown`、`available`、`unavailable`，后两者需要关联 `evidence` ID |
| `evidence` | `id`、`kind`、`source`、`status`，状态为 `unverified` 或 `observed`，记录不等于独立认证 |
| `shots` | 项目定义的机位，可暂时为空。实际截图至少一项，`id`、`view`、`role`，可选 `frame` |
| `assets` | 项目自选资源，`id` 与 `source`，许可和其他元数据由项目补充 |
| `references` | 可选的项目参考来源，`id` 与 `source`，不会自动导入或测量 |
| `performance` | 默认空对象，项目可以明确声明 `target_fps`，未声明时不补目标 |
| `extensions` | 开放对象，容纳模型、项目和适配器的任意扩展协议 |

`palette` 仅在项目主动指定时使用，格式为非空 `#RRGGBB` 数组。没有地理、季节、尺寸、艺术风格或主题角色的必填字段。初始简报的空记录表示未给出，不构成对引擎能力的正负判断。

## 校验与执行

`nova brief <项目> --check` 检查结构、来源链接及用户要求与原话的对应。它不会确认文件所述测量真的发生，不会验证一份报告的独立性，也不会证明作品完成、照片级或 AAA 级。

`nova shots <项目> --plan <项目>/brief.json` 要求实际非空的机位表。v2 角色由项目定义，镜头由公共 `renderConfig.view` 实现。捕获清单保留版本 2，`nova look` 支持没有配色或参考图的 v2 测量。测量报告仍需解读范围与限制。

## 兼容与边界

`--guidance domains` 或显式 `--domain` 生成旧 v1。v1 的领域规则、七机位和校验仍按原协议执行。未知题材可以直接使用默认 v2。

基础运行时、TS 库和模板不能捆绑图片，由 `nova lint` 的 `base-content` 检查约束。可选示例和历史技术回归资源单独记账，不进入 v2 默认简报。项目导入或生成的图像由项目自行选择，不受领域目录限制。

## 可选的本地玩法验证

先运行 `nova trial <项目> --replay replays/input.json` 留存首次可运行的候选。查看结果中的 `report`，修正后追加 `--final` 再运行同一回放。依据项目定义的输入与断言判定行为。记录范围、快照和限制见 [ADR 0076](../decisions/0076-local-gameplay-trials.md)。
