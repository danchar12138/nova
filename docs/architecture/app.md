# app：`nova run` 与主循环

层级 5，依赖 core、platform、rhi。入口在 `engine/app/src/main.cpp`，可执行文件 `nova.exe`。

## 命令行

`nova.exe version` 和 `nova.exe run <项目目录> key=value ...`。Python 的 `nova run [--config X] <项目> ...` 只是转发到 `build/<配置>/bin/nova.exe`。退出码和摘要规则见 PLAN §8.2：stdout 的最后一行永远是一行 JSON。

| 选项 | 含义 |
|---|---|
| `autoshot=N` | 第 N 帧截图并退出 |
| `frames=N` | 运行 N 帧后退出（0 = 直到窗口关闭） |
| `headless=1` | 不创建窗口 |
| `adapter=auto\|discrete\|integrated\|<索引>` | 适配器选择（见 platform.md） |
| `res=WxH`、`window=windowed\|borderless\|fullscreen` | 分辨率与窗口模式 |
| `validation=0\|1\|gbv` | 调试层模式；显式请求但不可用时退出码 4 |
| `hdr=auto\|on\|off`、`vsync=0\|1` | HDR 目标与垂直同步 |
| `clear=r,g,b,a` | 清屏颜色（覆盖 nova.json 的 `debug.clearColor`） |
| `inject=<kind>` | 故障注入，仅 Debug/Dev：sdl-error、d3d-error、device-removed、access-violation、abort、terminate、assert、fatal |

后续阶段的选项（如 `mode=`、`seed=`）在选项解析里被拒绝并提示它们所属的阶段，不会被悄悄忽略。

`nova.json` 在 P1 只解析 `name`、`window.width/height`、`debug.clearColor`；命令行覆盖它。

## 线程模型

- **游戏线程**：处理窗口事件，产出 `FramePacket`（帧号、清屏色、是否截图），放入 `PacketQueue`（1 帧容量，满了就阻塞，即 1 帧领先）。
- **渲染线程**：消费 packet，录制并提交命令，呈现，读回截图。最多 2 帧在飞，用围栏同步；NVRHI 定时查询给出每帧 GPU 时间。
- 退出：游戏线程关闭队列，渲染线程排空后 join，随后设备 `shutdown()` 审计，最后输出摘要。

## 摘要字段

`frames`、`shots`、`log`、`adapter`、`startup_ms`、`perf{cpu_ms_p50, gpu_ms_p50, vram_mb}`、`validation{enabled, errors, live_objects, audited}`、`window_closed`。`validation.enabled` 是**实际生效**的状态。

## 截图

`FrameRenderer` 把渲染目标拷到暂存缓冲读回，写 PNG；HDR 目标另写 EXR（RGBA16F）。PNG 永远是显示参考的 8 位图。
