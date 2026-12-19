# Nova 可选视觉方法与测量

现行目标见 [唯一计划](../roadmap-look.md)。这里是按需查询的技术资料，不规定模型必须创作的题材、风格、构图、参考图或内容。领域推断和 L0–L9 仅属于可选方法包。

## 开放工作流

```powershell
nova new blank <项目>
nova brief <项目> "用户原话"
nova brief <项目> --check
nova check <项目>
nova run <项目>
```

默认 v2 简报原样保存请求，不自动编造要求。模型可以在 `assumptions` 里记录可修改的判断，在 `capabilities` 和 `evidence` 里记录能力调查与来源。`extensions` 开放给项目自定义协议。验证结构通过不代表已完成作品或已验证证据。字段与扩展协议见 [开放任务简报](../architecture/task-intent.md)。

项目需要重复截图时自行实现 `view=` 分支，并添加 v2 `shots` 项目机位，`id`、`view`、`role` 必填，`frame` 可选。角色由项目命名，没有标准七机位要求。然后用 `nova shots <项目> --plan <项目>/brief.json` 截图，`nova look <批次>/shots.json --brief <项目>/brief.json` 做测量。参考图与配色可选，未声明的风格不应由测量工具补上。

## 可选方法

| 资料 | 用途 |
|---|---|
| [原理](principles/README.md) | 需要时分析因果、细节、光与空气等问题 |
| [施工](procedures/README.md) | 可拆用的方法和 [画质护栏](procedures/guardrails.md) |
| [算子](operators/README.md) | 查询公共 API、尺度与成本 |
| [测量](metrics/README.md) | 明确范围与阈值，区分测量和质量结论 |
| [失败模式](failures/README.md) | 按已观察症状找修法 |
| [领域](domains/README.md) | 自然、室内、城市的可选建议 |
| [隐含需求](implicit/README.md) | 历史领域编译器的规则源，仅显式选择时启用 |

如果项目选择旧领域方法，可执行 `nova brief <项目> "需求" --guidance domains`，生成 v1 并承担其原有构图、尺度、必做项与预算假设。v1 的标准七机位与历史门槛保持不变，不用于限制其他项目。

真实完成度需要执行与交付证据。独立物理校验和真实盲评各有用途，图像统计不能替代它们。技术夹具和历史黄金图不作为模型成品预期。
