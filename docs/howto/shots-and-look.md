# 按项目机位采集与测量

`nova shots <项目> --plan <项目>/brief.json` 使用[简报 v2](../architecture/task-intent.md)。`shots` 至少一项，`id` 唯一，`view` 对应项目实现的 `renderConfig.view`，`role` 是项目定义的测量目的，`frame` 为从 1 开始的帧号。不要通过桌面截屏取证。

`nova look <截图或捕获清单>` 测量 SDR 数据。按需追加 `--ref <参考图>`、`--brief <简报>` 或 `--frames <连续帧目录> --fps <实际帧率>`。`--cohort <文件>` 读取项目 JSON 的 `limits` 字段，每个指标是一对上下限，可将其中一端置为 `null`。`--strict` 要求提供该文件，越界或缺测返回 3。没有内置题材、风格目标或评分区间。

亮度、细节、重复度和时域统计只是诊断；先核查输入与遮挡，再检查原始连续帧和用户要求。
