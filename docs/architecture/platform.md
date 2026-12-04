# platform：进程、窗口、适配器、文件监听

层级 1，依赖 core。头文件在 `engine/platform/include/nova/platform/`。

## 进程初始化与崩溃处理（`system.h`）

`initProcess()` 在 `main` 最早调用：

- 禁止所有系统对话框（`SetErrorMode`、关闭 CRT 报告对话框、abort 不弹 Watson），对应 PLAN D9「永不阻塞」。
- 安装 SEH 过滤器、`std::terminate`、`abort`、CRT 无效参数处理器。任一触发都会：用 StackWalk64 写 `<crashDir>/crash-<时间戳>.txt`，往 stdout 写一行 fatal JSON 摘要，最后 `TerminateProcess(1)`。
- `injectCrash(kind)` 仅用于验收测试（access-violation、abort、terminate、assert、fatal）。

## 窗口（`window.h`）

SDL3 窗口，模式：窗口 / 无边框 / 全屏。`pumpEvents()` 处理事件，`consumeResized()` 取尺寸变化，`nativeHandle()` 返回 HWND 给交换链。无头模式不创建窗口。`provokeSdlError()` 用于验收注入。

## 适配器（`adapter.h`）

- `enumerateAdapters()` 按 DXGI 高性能顺序列出，**不探测能力**（探测要为每块 GPU 创建 D3D12 设备，约几百毫秒）。
- `selectAdapter()` 按需探测：Auto/Discrete 取第一块满足 PLAN §2.2 的非重复硬件适配器；`integrated` 或索引指定的适配器若不满足 §2.2 则返回 `NV-ENV-0001` 并列出缺失项，进程以退出码 4 结束（ADR 0002）。
- 同一块 GPU 在混合显卡笔记本上会枚举两次（不同 LUID），重复项被标记，永远不选（见 `pitfalls.md` 第 1 条）。

## 文件监听（`file_watch.h`）

efsw 封装，把变化事件转成统一回调，P2 起用于热重载。
