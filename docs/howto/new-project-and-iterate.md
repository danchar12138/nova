# 新建与迭代

已构建的本机环境优先用 `nova workspace ../work` 创建仓库外的空项目与独立运行时副本，目标目录必须不存在。它包含本机 Dev/Shipping 可执行文件、项目创作所需公共 API、API 索引、错误码和必要工具，不包含维护构建入口、测试、第三方源码或阶段文档。Dev 与 Shipping 相同的运行库可在副本内部硬链接共享。工作区只减少默认上下文，未启用文件系统权限隔离。若只需在原仓库旁新建空项目，可用 `nova new ../work`。空入口仅注册 `onFrame`，不渲染内容。移动整个工作区时，相对路径仍有效。

1. 可选 `nova brief . "用户原话"`；`--check` 只校验[协议](../architecture/task-intent.md)。从 `nova capabilities` 或本地 [API 索引](../api/index.md) 找接口，不必从已有作品出发。
2. 在 `src/` 编写项目，修改后检查热重载和 JSONL 日志。运行中另开终端使用 `nova inspect graphics .`、`nova inspect scene .` 核实显示、资源和实际参数。
3. 在项目 `tests/` 写 `*.test.ts`，运行 `nova test .`。用[短回放与音画](record-video-mp4.md)及[项目机位](shots-and-look.md)确认结果，避免仅看启动帧。
4. [首轮留证](trial-evidence.md)和[发行验证](package-and-release.md)分开。开发自测不替代外部试玩。
