# app：`nova run` 与主循环

模块依赖与层级以 `engine/modules.json` 和 CMake 为准。入口在 `engine/app/src/main.cpp`，可执行文件 `nova.exe`。

## 命令行

`nova.exe version` 和 `nova.exe run <项目目录> key=value ...`。Python 的 `nova run [--config X] <项目> ...` 只是转发到 `build/<配置>/bin/nova.exe`。stdout 的最后一行是一行 JSON 摘要，退出码见 `tools/nova.py`。

| 选项 | 含义 |
|---|---|
| `autoshot=N` | 第 N 帧截图并退出 |
| `frames=N` | 运行 N 帧后退出（0 = 直到窗口关闭） |
| `headless=1` | 不创建窗口 |
| `adapter=auto\|discrete\|integrated\|<索引>` | 适配器选择（见 platform.md） |
| `res=WxH`、`window=windowed\|borderless\|fullscreen` | 分辨率与窗口模式 |
| `validation=0\|1\|gbv` | 调试层模式；显式请求但不可用时退出码 4 |
| `hdr=auto\|on\|pq\|off`、`vsync=0\|1` | HDR 目标与垂直同步；`on` = scRGB，`pq` = HDR10（R10G10B10A2，ST.2084，Rec.2020，截图是 16 位 `.pq.png`），见 post.md |
| `tonemap=aces\|aces2\|agx\|neutral\|linear\|none`、`paper-white=N`、`peak-nits=N` | 只覆盖这一次运行的色调映射和 HDR 亮度（nova.json 的 `render.toneMapping/paperWhiteNits/peakNits`，工具用） |
| `clear=r,g,b,a` | 清屏颜色（覆盖 nova.json 的 `debug.clearColor`） |
| `entry=<文件>` | 脚本入口（默认取 nova.json 的 `entry`，再默认 `src/main.ts`） |
| `inspect=<端口>` | 在 127.0.0.1:<端口> 开启 V8 Inspector（见 script.md） |
| `hot=0\|1` | 热重载开关（默认开） |
| `fps=N` | 游戏线程帧率上限（0 = 不限） |
| `inject=<kind>` | 故障注入，仅 Debug/Dev：sdl-error、d3d-error、device-removed、access-violation、abort、terminate、assert、fatal |

未知选项在选项解析里被拒绝并报错，不会被悄悄忽略（`mode=`、`seed=` 等阶段选项已在对应阶段接受，完整列表见 `engine/app/src/options.cpp`）。

`nova.json` 解析 `name`、`entry`、`window.width/height`、`debug.clearColor`、`render`（渲染设置，同名的命令行选项覆盖它）以及 `package`、`bench` 等工具段，以及 `assets.compressTextures`（默认 true；false 时 glTF 和 `TextureLoader` 一律不做块压缩，见 asset.md「纹理压缩」）；命令行覆盖 `nova.json`。

## 线程模型

- **游戏线程**：处理窗口事件，产出 `FramePacket`（帧号、清屏色、是否截图），放入 `PacketQueue`（1 帧容量，满了就阻塞，即 1 帧领先）。
- **渲染线程**：消费 packet，录制并提交命令，呈现，读回截图。最多 2 帧在飞，用围栏同步；NVRHI 定时查询给出每帧 GPU 时间。
- 脚本：游戏线程每帧运行 `script::Host::tick`（TS 回调），脚本录制的 GPU 命令随 `FramePacket.commands` 交给渲染线程，在清屏之后、拷贝到交换链之前执行；渲染线程等 `frame-2` 的围栏后调用 `Gpu::frameCompleted`。
- 退出：先关闭脚本宿主，再关闭渲染器，最后 `Gpu` 和设备；游戏线程关闭队列，渲染线程排空后 join，随后设备 `shutdown()` 审计，最后输出摘要。

## 摘要字段

`frames`、`shots`、`log`、`adapter`、`startup_ms`、`perf{cpu_ms_p50, gpu_ms_p50, vram_mb}`、`validation{enabled, errors, live_objects, audited}`、`window_closed`、`script{loads, faulted}`（有脚本入口时）。`validation.enabled` 是**实际生效**的状态。

## 截图

`FrameRenderer` 把渲染目标拷到暂存缓冲读回，写 PNG；HDR 目标另写 EXR（RGBA16F）。PNG 永远是显示参考的 8 位图。
