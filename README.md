# Nova

**Windows x64 · Direct3D 12 · TypeScript · C++ · Slang**

Nova 是一套可直接编辑源码的实时游戏引擎。从空白项目开始，用 TypeScript 编写交互和场景，按需选用渲染、几何、物理与声音工具。你也可以直接编写 GPU 计算和绘制过程，逐帧检查它们如何改变最终画面。

[下载 SDK](https://github.com/danchar12138/nova/releases/latest) · [引擎指南](ENGINE-GUIDE.md) · [开发路线](DEVELOPMENT-ROADMAP.md) · [维护约定](AGENTS.md)

## 制作游戏

在支持 Direct3D 12 的 Windows x64 电脑上解压 Release 中的 SDK，用 PowerShell 在解压目录运行以下命令。目标目录应为空或尚未创建。

```powershell
.\nova.cmd new --workspace ..\MyGame
Set-Location ..\MyGame
.\nova.cmd check
.\nova.cmd run
```

从 `project/src/main.ts` 开始。初始入口只有一个空的帧回调。根目录 `AGENTS.md` 提供游戏开发规则。工作区里的引擎源码可以就地阅读和修改，项目内的 `ENGINE-GUIDE.md` 对应你下载的版本。先看当前引擎提供哪些操作，再按需核对声明和源码。

```powershell
.\nova.cmd api
.\nova.cmd api Physics Camera
.\nova.cmd api Physics.limitCamera
.\nova.cmd search Physics.limitCamera --source
```

## 开发引擎

克隆仓库后，在仓库根目录执行 `nova.cmd`。首次构建会校验并展开 Git 中锁定的工具和依赖，预留足够的本地磁盘空间。发行 SDK 使用预编译的原生程序。修改 C++ 需要仓库中的构建工具。

```powershell
.\nova.cmd build
.\nova.cmd api
.\nova.cmd accept engineering
```

| 从哪里读起 | 负责什么 |
| --- | --- |
| [engine/index.ts](engine/index.ts) | TypeScript 公共入口和可组合的高层实现 |
| [native](native) · [shaders](shaders) | 平台、GPU、实时计算与着色器 |
| [tools](tools) · [tests](tests) | 命令入口、诊断、回放与工程验证 |
| [third_party](third_party) | 依赖源码、锁定输入及[组件来源](third_party/components.json) |

工程检查能复现输入、报告测量值和定位错误。请在真实运行中另行审看连续画面、声音与交互。对外分发前请逐项核对所用组件、模型与运行库的授权范围。
