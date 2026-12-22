# 新建与迭代

在引擎目录用 `nova new ../work` 创建仓库外的空工作区，已有内容的目录会拒绝写入。`nova check ../work` 检查类型，`nova run ../work` 启动。空入口仅注册 `onFrame`，不渲染内容。移动引擎后请更新项目 `tsconfig.json` 的 `extends` 和指引路径。

1. 可选 `nova brief ../work "用户原话"`；`--check` 只校验[协议](../architecture/task-intent.md)。从 `nova capabilities` 或 [API 索引](../api/index.md) 找接口，不必从已有作品出发。
2. 在 `src/` 编写项目，修改后检查热重载和 JSONL 日志。运行中另开终端使用 `nova inspect graphics ../work`、`nova inspect scene ../work` 核实显示、资源和实际参数。
3. 在项目 `tests/` 写 `*.test.ts`，运行 `nova test ../work`。用[短回放与音画](record-video-mp4.md)及[项目机位](shots-and-look.md)确认结果，避免仅看启动帧。
4. [首轮留证](trial-evidence.md)和[发行验证](package-and-release.md)分开。开发自测不替代外部试玩。
