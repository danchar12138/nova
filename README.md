# ![Nova — AI-Native Game Engine](.github/assets/nova.svg)

**从空白的一帧，到能回放的每一次操作。**

Nova 是一款 Windows x64 实时游戏引擎。用 TypeScript 编写交互，用 Slang 定义 GPU 计算，或深入 C++ 修改底层。游戏与可编辑的引擎源码处在同一个工作区。

**AI-Native** 意味着编程助手能从当前源码找能力、从项目恢复调用位置，再用实际回放检验选择。你决定游戏的玩法和风格，可以接管任意一步。无需绑定特定的 AI 服务。

[下载游戏 SDK](https://github.com/danchar12138/nova/releases/latest) · [引擎指南](ENGINE-GUIDE.md) · [开发路线](DEVELOPMENT-ROADMAP.md) · [反馈问题](https://github.com/danchar12138/nova/issues/new/choose)

## 选择起点

需要支持 Direct3D 12 的 Windows x64 电脑。以下命令在 PowerShell 中执行。

| 你的目标 | 从哪里开始 | 包含什么 |
| --- | --- | --- |
| 制作游戏 | [Releases](https://github.com/danchar12138/nova/releases) 中以 `SDK.zip` 结尾的附件 | 可运行的引擎、可编辑源码和游戏开发工具 |
| 使用主分支新能力或修改 C++ | [克隆仓库](#从源码构建) | 引擎源码、锁定的依赖和原生构建工具 |

**主分支可能领先于发行版。** 使用 SDK 时请以对应版本的发布说明和包内指南为准。GitHub 自动生成的 Source code 压缩包没有 Git 历史，不能代替完整克隆。

### 创建游戏工作区

在解压后的 SDK 根目录运行以下命令。选择一个空目录或尚未创建的目录。

```powershell
.\nova.cmd new --workspace ..\MyGame
Set-Location ..\MyGame
.\nova.cmd check
.\nova.cmd run
```

首次运行时场景为空。打开 `project/src/main.ts` 写下第一帧。游戏代码在 `project/`，引擎实现在 `nova/`。让 AI 接手时，打开整个 `MyGame` 工作区，根目录的 `AGENTS.md` 会指向游戏开发入口。

### 从源码构建

```powershell
git clone https://github.com/danchar12138/nova.git
Set-Location nova
.\nova.cmd build
```

首次构建会校验并展开依赖。构建成功后可以在干净的源码提交上执行上面的工作区创建命令。

## 跟拍镜头靠近墙壁时，怎样避免穿墙？

从源码或工作区根目录开始。裸跑 `.\nova.cmd` 能看到当前环境的工具，沿 `help_args` 展开子命令。`.\nova.cmd api` 查看模块和静态调用。复杂任务优先用 `api --all` [分读全图](ENGINE-GUIDE.md)，再用需求原话补候选。

```powershell
.\nova.cmd api "第三人称视角靠近墙壁"
.\nova.cmd api Physics.limitCamera
.\nova.cmd api Physics.limitCamera --source
```

三个调用沿同一入口从需求展开到契约和证据。需求匹配提供候选，源码展开自动补充可用的运行观测。没找到或输出被截断时，回到全图检查相邻模块。打开 [Physics.limitCamera](engine/physics.ts) 可以看到它从支点向期望机位做球形扫掠。

```ts
const { position, hit } = physics.limitCamera(pivot, desired, 0.12, { ignore: player })
```

这里的 `0.12` 是探测半径，单位为米。用 `position` 设置机位，用 `hit` 检查遮挡物。**如果支点已经在墙里，这个方法无法把它推出去。** 这也是为什么值得在接入前看一眼实现。

## 深入引擎

| 想了解什么 | 从这里读起 |
| --- | --- |
| TypeScript 暴露了哪些能力，如何组合 | [公共入口](engine/index.ts) · [物理](engine/physics.ts) · [相机](engine/scene/camera.ts) |
| 一帧怎样从场景走到 GPU | [渲染模块](engine/render) · [原生实现](native) · [Slang 着色器](shaders) |
| 怎样复现一次操作并核对画面与声音 | [引擎指南](ENGINE-GUIDE.md) · [命令实现](tools/nova_tools) · [测试](tests) |

`record` 可以保留回放输入和连续画面，混音器启用时还会采集声音。工程检查能定位偏差。镜头是否舒服、音效是否及时、操作是否顺手，仍需亲自看、听和试玩。

## 反馈与贡献

- **运行结果异常**　[报告缺陷](https://github.com/danchar12138/nova/issues/new?template=bug.yml)，附版本、最短复现步骤和预期结果。提交前请移除个人路径、凭据和未公开素材。
- **知道想做什么，却找不到合适的操作**　[描述创作需求](https://github.com/danchar12138/nova/issues/new?template=discovery.yml)。保留最初的问法和尝试过的入口，有助于判断是检索遗漏、接口难用还是能力缺失。
- **准备改代码**　先看[当前路线](DEVELOPMENT-ROADMAP.md)和[维护约定](AGENTS.md)。提交时说明改动前后的可观察差异、复现方法和未验证范围。完整工程检查可运行 `.\nova.cmd accept engineering`。

## Nova 品牌资源

[Windows 图标](native/app/nova.ico) · [矢量横幅](.github/assets/nova.svg) · [分享封面](.github/assets/social.png)

在 Windows 上用 `python .github/brand.py` 从[同一份绘制源码](.github/brand.py)生成三种素材。需要本机 Edge，追加 `--check` 可只比较文件。

开发版窗口使用 NV 图标。打包游戏时可用 `package.icon` 设置自己的图标，游戏画面没有强制品牌标识。

本仓库未声明开源许可证。对外分发前请核对项目授权及[第三方组件](third_party/components.json)、模型和运行库的各自条款。
