# platform：进程、窗口、适配器、文件监听

层级 1，依赖 core。头文件在 `engine/platform/include/nova/platform/`。

## 进程初始化与崩溃处理（`system.h`）

`initProcess()` 在 `main` 最早调用：

- 禁止所有系统对话框（`SetErrorMode`、关闭 CRT 报告对话框、abort 不弹 Watson），对应 PLAN D9「永不阻塞」。
- 安装 SEH 过滤器、`std::terminate`、`abort`、CRT 无效参数处理器。任一触发都会：用 StackWalk64 写 `<crashDir>/crash-<时间戳>.txt`，往 stdout 写一行 fatal JSON 摘要，最后 `TerminateProcess(1)`。
- `injectCrash(kind)` 仅用于验收测试（access-violation、abort、terminate、assert、fatal）。

## 窗口（`window.h`）

SDL3 窗口，模式：窗口 / 无边框 / 全屏。窗口和 OS 消息循环在窗口自己的线程里（`Window::create` 启动它，等窗口建好才返回）：驻留在进程里的第三方软件（音频增强、覆盖层、录屏）会挂钩窗口消息，让消息循环卡 100 ms 以上，放在游戏线程就是一次卡顿（P15 在装了 Nahimic 的参考机上遇到，见 ADR 0018）。游戏线程只读窗口线程收集的结果：`pumpEvents()` 返回“没有收到关闭请求”，`drainInput()` 取输入事件，`width()/height()` 是缓存的像素尺寸，`consumeResized()` 取尺寸变化， 取尺寸变化，`nativeHandle()` 返回 HWND 给交换链。无头模式不创建窗口。`setTextInput(bool)` 在窗口线程开关 `SDL_StartTextInput/StopTextInput`（默认关）。`provokeSdlError()` 用于验收注入。

## 适配器（`adapter.h`）

- `enumerateAdapters()` 按 DXGI 高性能顺序列出，**不探测能力**（探测要为每块 GPU 创建 D3D12 设备，约几百毫秒）。
- `selectAdapter()` 按需探测：Auto/Discrete 取第一块满足 PLAN §2.2 的非重复硬件适配器；`integrated` 或索引指定的适配器若不满足 §2.2 则返回 `NV-ENV-0001` 并列出缺失项，进程以退出码 4 结束（ADR 0002）。
- 同一块 GPU 在混合显卡笔记本上会枚举两次（不同 LUID），重复项被标记，永远不选（见 `pitfalls.md` 第 1 条）。

## 文件监听（`file_watch.h`）

efsw 封装，把变化事件转成统一回调，P2 起用于热重载。
