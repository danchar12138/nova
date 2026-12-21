> 根目录 `brief.json` 默认不随游戏分发。如确有运行需要，由项目通过 `package.include` 指定。`package.version` 表示游戏版本，独立于引擎版本。

# 打包与发布：package、verify、崩溃符号化、审计

## 目标

把项目做成一个可以直接发给别人的文件夹（在没有编译器、Node、Slang 的电脑上双击就能运行），自检它，留下符号文件以便还原玩家的崩溃报告，并在发行前做依赖审计和许可核对。

## 前置

- 项目 `nova check` 通过，`nova.json` 里有 `name`（决定 exe 名和文件夹名），无需提供成品图；项目已有像素回归时可选用 `golden` 参数和自己的基线。
- Shipping 配置没构建时 `nova package` 会先构建（`nova build --config shipping`）。
- 不要在 `--soak` 期间重新打包同一个项目（会覆盖正在跑的 exe，坑 90）。

## 先验证实际显示与设置

要求桌面全屏时，在项目 `nova.json` 配置 `"window": {"mode":"fullscreen", "width":1280, "height":720}`。不要把无边框窗口当作全屏。窗口尺寸是请求，不是验收结果。`display` 仍是启动值；运行时用 `windowState()` 读取客户区和桌面像素，或核对摘要 `display.window` 与 `graphics` 的输出／内部尺寸。无窗口时返回 `null`，不能用无窗口回放证明全屏正常。

```
nova run examples/46-quality view=settings window=fullscreen
nova run examples/46-quality window=windowed res=800x600 view=settings input=replays/fullscreen.json frames=60
nova package examples/46-quality --verify-replay replays/settings.json
```

[示例源码](../../examples/46-quality/src/main.ts)：F10 开关菜单、F11 切换桌面全屏、菜单内 1–4 调 `applyQuality`、S 保存。普通有窗口启动读取上次保存的设置；`view=reset window=windowed` 忽略已保存偏好，确定性回放不读写偏好。示例选择的键位、UI 比例和偏好优先级不是引擎默认。高档位有硬件要求；为实际交付的菜单、档位与路径配置 `package.record` 并用发行副本复查。

- `requestFullscreen(on)` 只表示受理，切换中或无窗口返回 `false`。后续帧检查 `pending`、`error`、`fullscreen` 与实际尺寸，确认后再保存。出错时显示原因并允许重新选择，不能把请求值当作已生效。
- 非零客户区改变后，按项目需要调用 `renderer.resize(w.width, w.height)`，更新相机宽高比和投影，调用 `ui.resize(width, height, scale)`，再 `ui.frame(dt)` 和渲染。UI 文档和事件保留，尺寸变化后重新读取 `ui.texture`。`element.box` 单位是 dp，模拟鼠标像素坐标需乘 `ui.scale`。
- 示例的 `fullscreen.json` 要求真实桌面、800×600 初始窗口、设置菜单打开，检查全屏和恢复。`settings.json` 检查菜单与低画质切换，可用于无窗口发行验证。两者不能互相替代。

## 步骤

最短配方：

```
nova package D:/work/mygame --verify
# → D:/work/mygame/.nova/package/mygame/mygame.exe   （发这个文件夹）
```

1. **（可选）填 `nova.json` 的 `package` 段**，全部可选：
   ```json
   "package": { "version": "0.3.0", "company": "Orbit Studio", "description": "...", "copyright": "...",
                "icon": "assets/icon.ico", "frames": 120,
                "record": [["mode=hybrid"], ["upscaler=dlss"]],
                "include": ["data/**"], "exclude": ["notes/**"] }
   ```
   - `frames`：每次记录运行的帧数（默认 90）；游戏里较晚才出现的东西要更长。
   - **`record` 参数组**：打包时用 Shipping 引擎从源码把游戏跑若干次（默认参数一次，加上 `record` 的每一组，加上 `golden` 的参数/变体），**只有跑到过的着色器管线才进包**。游戏里有"渲染模式/画质/升采样器"开关或"按某键才出现"的效果，就把各种组合写进 `record`（例子：`demos/hero-combat/nova.json` 写了 `mode=raster`、`mode=pt`、`view=autoplay`、`input=replays/showcase.json`）。漏了的组合在包里会报脚本可见的错误 `is not in the packaged shader cache`，不会静默卡顿（坑 85）。
   - `include`/`exclude` 是 fnmatch，相对项目目录。默认不进档案：`.ts`、`.slang`、`.md`、`tsconfig.json`、`golden/`、`tests/`、`.nova/`。
2. **打包**：`nova package <项目> [--out 目录] [--name 名字] [--frames N] [--no-record] [--verify] [--verify-replay 文件]`。`--no-record` 复用上次的着色器缓存，**改过 Slang 着色器后不要用**（坑 87）。
3. **`--verify`**：把包复制到临时目录，PATH 只含系统目录，按可选 `golden` 参数运行、截图。要求正常退出、有截图、预热完成、无运行时编译、编译器 DLL、错误日志、脚本故障、GPU 指令或验证错误，回放调度完整。有 `golden/default.png` 时还必须成功计算 FLIP 并在限值内。
4. **包里有什么**（实测 3d 模板，约 250 MB，26 个文件）：`<name>.exe`、`data/game.pak`（脚本、数据、着色器缓存、V8 代码缓存）、`v8*.dll`/`icudtl.dat` 等、`D3D12/D3D12Core.dll`、`sl.*.dll`、`nvngx_dlss*.dll`、`amd_fidelityfx_*.dll`、`dstorage*.dll`、`licenses/THIRD_PARTY.txt`。**不会有** `.ts`/`.slang`/`.pdb`/`slang*.dll`/`dxcompiler.dll`/`d3d12SDKLayers.dll`。包外同级：`<name>.symbols/<name>.pdb`（**不要发给玩家，要自己留存**）、`<name>.package.json`（打包报告）。
5. **崩溃报告**：包里的游戏崩溃时写 `%LOCALAPPDATA%\<name>\crash\crash-<时间>.txt` 和同名 `.dmp`（minidump，可用 Visual Studio/WinDbg + PDB 打开）。包里没有 PDB，调用栈只有 `模块+偏移`，用保留的符号文件还原：
   ```
   nova crash symbolize <crash-*.txt> --pdb <name>.symbols [--out FILE]
   ```
   会核对报告头里的 `pdb-guid` 和 `age`，不匹配就拒绝。**发出的每个版本都要留住对应的 `.symbols`**（坑 89）。想演练：`nova run <项目> headless=1 frames=30 crash-test=abort`（还有 `access-violation|terminate|assert|fatal`），报告在 `<项目>/.nova/crash/`。
6. **审计**：`nova audit --package <包目录> --out D:/work/audit.md`。**一定要带 `--out`**，否则默认覆盖仓库里的 `docs/acceptance/P15-audit.md`。每个文件归类 built/prebuilt/closed/data，检查子模块源码都在；有未分类文件、空子模块或开发专用文件（`slang*`、`dxc*`、`*.pdb`）混入就退出码 1。
7. **许可核对（发行前必做）**：包里的闭源再分发件是 DLSS 模型（`nvngx_dlss*.dll`）、D3D12 Agility SDK（`D3D12Core.dll`）、DirectStorage（`dstorage*.dll`，`dstoragecore.dll`）。`third_party/VERSIONS.md` 明确警告：这些以及 `third_party/vendor/` 里的压缩包**在仓库公开发布前必须先核对许可**；Streamline 的 `sl.*.dll` 是 NVIDIA 许可，NRD 是 NVIDIA RTX SDK 许可，FreeType 是 FTL。`licenses/THIRD_PARTY.txt` 会随包带出（含 DLSS/Reflex 的许可文本），不要删。
8. **浸泡测试（只在发布前、人工决定时做）**：`nova package <项目> --soak 7300 [--also <另一个项目>] [--segment 1200]`，运行 2 小时以上，结果写 `docs/acceptance/P14-soak.json`。通过标准：无崩溃、内存/显存增长 < 2%。**会话里不要跑**。

## 怎么确认成功

- 最后一行 JSON `{"nova":"package","result":"ok","exit":0,...,"verify":{"ok":true,"slang_free":true,"compiled_pipelines":0,"warm_up":true,"errors":0,"flip_mean":...,"flip_limit":...}}`（本文流程在 3d 模板的临时副本上实测：`--frames 10 --verify`，约 47 秒，`flip_mean` 0.0）。
- 在包目录里直接运行 `mygame.exe headless=1 seed=1 frames=20` 退出码 0（实测）；注意它把日志写到 `%LOCALAPPDATA%\<name>\`，不是项目目录。
- `nova audit` 摘要 `"result":"ok"`、`unclassified: []`、`forbidden: []`。
- 崩溃演练：`nova crash symbolize` 输出 `resolved: N`，调用栈里出现函数名和 `engine\...cpp:行`（实测 dev 构建 9 帧全部还原）。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| `verify.ok:false`，`compiled_pipelines` > 0 | 黄金帧用到了记录运行没走到的管线 | 把对应参数写进 `package.record` 或加大 `package.frames`，重新打包 |
| 运行包时报 `is not in the packaged shader cache` | 同上，玩家路径上有没记录的组合 | 补 `record` 组合；普通 `--verify` 不覆盖其他操作（坑 85），另用 `--verify-replay` 复验 |
| `verify` 的 FLIP 超限 | 打包版画面与基线不同 | 先 `nova test <项目> --golden` 看开发版是否也失败；见 [screenshots-goldens-and-flip.md](screenshots-goldens-and-flip.md) |
| 包里读不到 `.nova/…` 下的数据 | 打包版把 `.nova/`、`saves/` 的读写映射到用户数据目录 | 只读资源别放 `.nova/` 下（坑 84） |
| 包里 `inspect=`/`ctl=` 报错 | Shipping 没有这些选项 | 调试用开发构建；包里只有 `input=`、`seed=`、`frames=` 等 |
| 报 `slang.dll` 之类找不到 | 新功能在包里走了 Slang 回退（坑 88） | 让该管线进记录运行，或不要在包里创建新管线 |
| `nova crash symbolize` 拒绝 | PDB 的 GUID/age 与报告不符 | 用打包当时留下的 `.symbols`，不是重新构建后的 PDB |
| 报告只有 `模块+偏移` | 没传 `--pdb` | 加 `--pdb <name>.symbols` |
| `nova audit` 失败 | 未分类文件、子模块未检出 | 看摘要的 `unclassified`/`empty_submodules`，`nova fetch` |
| 打包很久/反复重打 | 每次默认重新记录 | 只改了脚本且未改着色器才用 `--no-record` |

## 相关文档

- [docs/architecture/package.md](../architecture/package.md)（NPK1 档案、着色器缓存与预热、崩溃报告、浸泡、画质预设）、[pitfalls.md](../architecture/pitfalls.md)（84–90）
- [docs/decisions/0017-p14-packaging.md](../decisions/0017-p14-packaging.md)（偏离：zlib 档案、无加密、无 V8 快照）、[0019-post-1.0-fixes.md](../decisions/0019-post-1.0-fixes.md)（预编译二进制入库、许可提醒）、`third_party/VERSIONS.md`
- 示例：`demos/*/nova.json`（`package` 段）、`examples/46-quality`（画质预设 `preset=`）
- 第三方：[streamline](../third-party/streamline.md)、[fidelityfx](../third-party/fidelityfx.md)、[nrd](../third-party/nrd.md)、[agility-sdk](../third-party/agility-sdk.md)、[directstorage](../third-party/directstorage.md)、[v8](../third-party/v8.md)、[dxc](../third-party/dxc.md)、[slang](../third-party/slang.md)、[small-libs](../third-party/small-libs.md)

## 复查实际发行版操作（v3.20.0）

```powershell
nova package D:/work/mygame --verify-replay tests/press.json --verify-replay tests/release.json
```

- 文件名由项目选择。用项目内、`.nova` 外的相对路径，格式与 [trial](trial-evidence.md) 的 v1 回放相同。每个文件至少一个事件和一个断言，最后一次检查不早于最后一次操作。不要只测“程序没退出”，应检查用户能观察到的实际状态。可使用项目自己的 `seed`。不需要 `brief.json` 或参考图。
- 参数可重复，隐含 `--verify`，不与 `--soak` 合用。先做普通启动检查，再逐个从全新临时副本、独立用户目录启动，按回放末帧截取引擎内部图像。使用无窗口路径，不能视作窗口、手柄硬件或其他设备实测。不会向项目补写 `trial` 尝试，不能把发行复验当成首次候选。
- 回放验证不代替着色器录制。若操作触发了额外变体，项目可在 `package.record` 添加 `["input=tests/press.json"]` 并给足 `--frames`。录制时未执行完输入或检查，即使预览进程退出 0 也会停止打包。验证用的临时输入不注入 `game.pak`；原有文件仍按常规打包规则处理，私有断言建议放在默认排除的 `tests/` 下，检查 `include` 没把它们重新加入。
- 读取命令最后一行 JSON 的 `verify.smoke_ok` 和按命令顺序的 `verify.replays[]`。逐条核对 `replay_sha256`、`replay_receipt`、`findings`、`screenshot` 与 `capture_sha256`。`shot` 是引擎临时路径。v3.23 起按 `verify.evidence_dir` 查包外独立运行目录，其中 `screenshot` 指向保留的截图，重复执行保留旧证据。断言或程序检查失败返回 2，其他回放仍会执行。诊断中可能含项目内部信息，不要把报告当成公开盲评包。

## 重复生成与可追溯验证（v3.23.0）

`--out` 可以选择项目内或项目外的新目录。已有空目录和含同名可执行文件、NPK1 档案的发行目录允许重新生成。普通非空目录会被拒绝，错误发生在构建与录制之前。输出不能覆盖项目根、入口源文件、仓库、Shipping 运行库或临时录制目录，名字需为合法 Windows 文件名。符号链接和重解析输出明确报错。旧发行目录内额外放入的文件仍会随重打包删除，资料应放在输出目录之外。

- 验证结果同时写入最新 `<name>.package.json`，`verification_status` 区分 `not_run`、`passed`、`failed`。未执行验证的打包成功不等于发行验证通过。
- 每次验证在包外 `<name>.verify/run-*/` 创建新目录。顶层 `report.json` 是本次验证结论，`package-files.json` 记录本次包内全部文件的字节数与 SHA-256。每个临时运行副本在启动前与清单比对，最后检查原包是否改变。清单不能证明作者身份、驱动或机器环境可信，也不记录期间改变后又恢复的文件。
- `smoke/` 与每个 `replay-N/` 留下完整 `engine.json`、`arguments.json`、`stdout.txt`、`stderr.txt`、引擎 `logs/`、截图与该次报告，回放另保留执行的 `input.json`。失败也留下记录。进程未启动或证据 I/O 出错时可能只有异常报告，不能描述为完整运行证据。
- 输出包、符号、验证目录和最新报告不会被下一次打包重新收进档案，即使 `include` 范围命中这些路径。反复验证会增加开发机证据占用，用户可按项目需求归档或删除。引擎不把这些图像与断言加入基础分发或新项目。
- 本地记录可含用户需求、路径、内部断言和源码信息，不能直接作为公开评审材料。它们不证明独立评审、首轮作品质量或照片级画质。复核首轮候选与交付继续使用 [trial](trial-evidence.md)。

## 打包已经记录的交付

`nova package <项目> --trial-delivery` 自动追加最新成功交付的回放，重新录制并在无编译器发行副本中复验。使用默认输出目录，不与 `--out`、`--no-record`、`--soak` 合用。普通打包无需试运行历史。如何核对可玩版本和独立收集评分见[回放证据](trial-evidence.md#可玩交付的分项反馈)。
