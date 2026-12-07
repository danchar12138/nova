# core：日志、错误、句柄、任务、图像输出

层级 0，不依赖任何其他引擎模块。所有头文件在 `engine/core/include/nova/core/`。

## 错误：`Result<T>` 与错误码

- 引擎代码不用异常。可失败的函数返回 `Result<T>`（`Result<void>`），错误是 `Error{code, message}`。
- 错误码在 `error_codes.def` 用 X 宏登记，生成 `nova::err::<类别>_<序号>`，文本形如 `NV-GPU-0002`。新增错误码后运行 `nova docs` 更新 `docs/errors.md`，`nova lint` 会检查两者同步。
- 每个错误码有说明和 hint（给 AI 的下一步建议）。日志里 warn 及以上总是带 `code` 和 `hint`。

## 日志（`log.h`）

JSONL，每行一个对象：`{"t","f","lvl","cat","code","msg","hint","src","data"}`。

- `t` 为启动后秒数，`f` 为当前帧号（`log::setFrame`），`lvl` 为 trace/debug/info/warn/error/fatal。
- 输出到 `<runDir>/logs/run-<时间戳>.jsonl` 和 `latest.jsonl`；warn 及以上总是同时回显到 stderr。
- 日志永远不弹窗、不抛异常；`init` 之前的日志只到 stderr。
- `jsonEscape` 保证任意字节串（含控制字符和 UTF-8）转成合法 JSON 字符串。

## 崩溃与断言（`fatal.h`）

`NOVA_ASSERT` 在 Debug 和 Dev 配置生效；失败时调用 `fatal`，写崩溃报告（见 platform）、在 stdout 输出 JSON 摘要，以退出码 1 终止进程。

## 句柄（`handle.h`）

`Handle<Tag>` 是 32 位槽位 + 32 位代数。`HandleTable<T, Tag>` 持有对象，销毁后递增代数，旧句柄的 `get` 返回 `nullptr`，重复销毁返回 `false`。脚本层只持有句柄，不持有指针。

## 任务系统（`tasks.h`）

enkiTS 的薄封装：`TaskSystem::init/shutdown`、`parallelFor`。默认线程数 = 逻辑核数 - 2（核数不超过 2 时为 1）。

## 其他

- `clock.h`：单调时钟（微秒/毫秒）。
- `profile.h`：Tracy 宏，仅 Profile 配置启用，其他配置展开为空。目前只有少量 `NOVA_ZONE` 打点（没有 `FrameMark`），要看全帧分解用 `nova ctl graph` 的逐 pass `gpu_ms`。
- `image_io.h`：PNG（stb）和自写的无压缩 half-float EXR 写入器（ADR 0003；P4 起换 OpenEXR）。
- `version.h`：版本与配置名。
