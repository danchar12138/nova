# 打包发布、PSO 缓存、崩溃报告与画质预设（P14）

`nova package <项目>` 把项目做成一个**可以直接发给别人的文件夹**：在没有开发工具（编译器、Node、Slang、DXC、调试层）的电脑上双击就能运行。

```
python tools\nova.py package <项目> [--out 目录] [--name 名字] [--frames N] [--no-record] [--verify] [--verify-replay 文件]
python tools\nova.py package <项目> --soak 7300 [--also <另一个项目>] [--segment 1200]   # 浸泡测试
python tools\nova.py crash symbolize <crash-*.txt> --pdb <PDB 文件或目录>               # 崩溃报告符号化
```

默认输出 `<项目>\.nova\package\<name>\`（`name` 取自 nova.json），同级还有 `<name>.symbols\<name>.pdb`（**不在包里**，只用来符号化崩溃报告）和 `<name>.package.json`（打包报告）。

## 包里有什么

```
<name>.exe                      改名后的 Shipping 引擎（图标、版本信息、公司、描述来自 nova.json 的 package 段）
data\game.pak                   游戏档案（见下）
v8.dll、icudtl.dat 等            运行库（没有 slang*、dxcompiler、dxil、d3d12SDKLayers、*.pdb）
D3D12\D3D12Core.dll             Agility SDK（引擎启动时按 SDKVersion 找这个目录）
sl.*.dll、nvngx_dlss*.dll、amd_fidelityfx_*.dll、dstorage*.dll   超分/帧生成/流送（Shipping 用 Streamline 正式版文件）
licenses\THIRD_PARTY.txt        第三方许可声明（名称、版本、许可证原文；DLSS/Reflex 许可文件也在里面）
```

Shipping 配置：`ctl` 服务器、`inspect=`（V8 Inspector）和 `ctl=` 选项在编译期就不存在（给了这两个选项会报错）；`/O2 /GL`，链接 `/LTCG`，PDB 单独生成。

## nova.json 的 `package` 段（全部可选）

```json
"package": {
  "version": "0.3.0", "company": "Orbit Studio", "description": "A tiny collecting game", "copyright": "...",
  "icon": "assets/icon.ico",          // 不写则按项目名生成一个默认图标
  "frames": 120,                      // 记录运行的帧数（默认 90）；游戏里较晚才出现的东西要更长
  "record": [["mode=hybrid"], ["upscaler=dlss"]],   // 额外的记录运行参数组（见“着色器缓存”）
  "include": ["data/**"], "exclude": ["notes/**"]   // 额外加入/排除的文件（fnmatch，相对项目目录）
}
```

## 打包步骤

1. 没有 Shipping 构建就先构建。
2. **脚本**：esbuild 打成一个压缩的 `main.js`（同开发时的参数，加 `--minify`，无 source map）。
3. **记录运行**：用 Shipping 引擎从源码运行游戏若干次（默认参数；`package.record` 的每一组；nova.json 里 `golden` 的参数与各变体，无头）。每次运行：
   - 引擎把用到的每个管线（着色器程序 + 状态）编译一次，写进 `shadercache/<哈希>.nsc` 和 `pipelines.txt`（每行一个管线描述）；
   - 引擎把游戏烘焙的每个 glTF 模型记在 `NOVA_RECORD_BAKES` 指向的文件里。
4. **档案**：项目数据文件（除 `.ts`/`.slang`/`.md`/`tsconfig.json`/`golden`/`tests`/`.nova`）、`main.js`、`bakes.json`（`源文件|缩放` 到 `baked/<名>.nbake` 的映射）、已烘焙模型、着色器缓存、`nova.json`，写成 `data\game.pak`。
5. **V8 代码缓存**：运行一次打好的包（`NOVA_CODE_CACHE_OUT`），把 V8 编译缓存 `main.jscache` 放回档案（启动时不再解析编译脚本）。
6. 复制运行库、写许可声明、写图标和版本信息（`UpdateResource`），复制 PDB 到包外。

`--verify`：把包复制到临时目录，**PATH 只含系统目录**，运行 nova.json 的 `golden` 参数、截取黄金帧：要求退出码 0、预热完成、没有编译任何管线（日志里没有 `(compiled)`）、没有 error/fatal 日志、无脚本、验证或 GPU 指令错误及编译器 DLL，调度完整。有项目自己的 `golden/default.png` 才比较 FLIP，无法测量不算通过。另可重复 `--verify-replay` 在各自新副本执行项目自己的操作回放与断言，复用 trial 的调度、类型与结果诊断，见 [ADR 0135](../decisions/0135-release-replay-proof.md)。

## 档案格式 NPK1（`engine/core/src/pak.cpp`，`tools/nova_tools/pak_writer.py`）

32 字节文件头（`NPK1`、版本、索引偏移与大小、条目数）+ 数据 + 索引（路径、偏移、原始大小、存储大小、标志位、CRC-32）。已压缩的格式（png/ogg/nbake…）原样存储，其余 zlib 压缩（`stb` 的解压）；每次读取校验 CRC。路径用 `/`，`normalize` 去掉 `.` `..`，**查找不区分大小写**（和开发机的文件系统一致，开发时大小写写错能跑的游戏打包后也能跑）。

引擎在 `data\game.pak` 存在时进入“打包模式”：档案挂载成虚拟项目目录和引擎目录；`fs.read/exists/list`、图片解码、`assetCook` 都先查档案；**写入只能写到用户数据目录**（`%LOCALAPPDATA%\<name>`，`run-dir=` 可改）——脚本里写 `.nova/…` 和 `saves/…` 自动映射过去；热重载关闭；脚本和着色器不从磁盘读。

与计划文字的偏离（ADR 0017）：没有 DirectStorage + GDeflate 的 `.pak`（档案是 zlib，用 CPU 解压；DirectStorage 仍用于虚拟几何流送）、没有加密（档案本来就不是秘密保护，见 ADR）、没有混淆（只压缩；V8 代码缓存代替快照）。

## 着色器/PSO 缓存与预热

- 开发时也有缓存：`<项目>\.nova\shadercache\<哈希>.nsc`，键是着色器文件（相对项目 `shaders/` 或 `engine:` 相对 `lib/shaders`）+ 入口 + 宏；有效性由依赖文件内容哈希保证，改着色器自动重编。第二次启动明显更快（B2 城市首帧 4.7 s → 1.0 s）。
- 打包版本启动时**不加载 Slang**：直接读档案里的 DXIL；**后台线程**按 `pipelines.txt` 预先创建全部管线（日志：`shader warm-up finished: N of M pipelines built in X ms`，每个管线 `pipeline <名> ready in X ms (prebuilt|cache|compiled)`）；脚本创建管线时拿到预建好的（`prebuilt`，0 ms）。
- 进程退出时预热线程在建完当前这条后停止（玩家关窗口不用等）；环境变量 `NOVA_WARM_WAIT=1` 让它先做完全部再退出，`nova package --verify` 的自检运行用它（粘性变体多的游戏有好几个大的 resolve 变体，冷驱动缓存下预热比 200 帧的自检运行还长）。
- **完整性取决于记录运行**：记录运行没有走到的管线在打包版本里会报错（脚本可见的错误，不会静默卡顿）。游戏里有“模式/画质”开关时，把各种组合加进 `package.record`。
- 第一次在一台新机器上，显卡驱动自己还要把 DXIL 编成机器码（可能几秒，驱动有自己的磁盘缓存，之后很快）；引擎的缓存省掉的是 Slang 编译和反射。

## 命令行与回放

打包版本的 exe 把每个参数都当作 `key=value` 运行选项，所以和开发时一样可以重放输入：`<游戏>.exe input=replays/x.json seed=1 frames=600`（回放从 `game.pak` 里读，路径相对项目文件夹；`replays/*.json` 不在打包排除之列）。手柄和鼠标事件也能录进回放，见 [input.md](input.md)。

## 崩溃报告

任何崩溃（访问违例、`abort`、未捕获异常、`NOVA_ASSERT`、致命日志）写 `<run-dir>\crash\crash-<时间>.txt` 和同名 `.dmp`（minidump，用 Visual Studio / WinDbg 配 PDB 打开）。文字报告头：

```
module: <name> base=0x… pdb-guid=<GUID> age=N
call stack:
  #0 0x…  <name>+0x4d02c7  [符号  (文件:行) —— 有 PDB 时]
```

打包版本没有 PDB，帧只有 `模块+偏移`；用 `nova crash symbolize 报告 --pdb <name>.symbols` 加载 PDB（核对 GUID 和 age，不匹配就拒绝）输出带函数名和源码行的报告。`crash-test=<access-violation|abort|terminate|assert|fatal>` 选项（所有配置）让游戏在第一帧后故意崩溃，用来检查这条流程。

## 浸泡测试

`nova package <B2> --also <B7> --soak 7300 --segment 1200`：打好的包交替运行（每段 20 分钟，关窗口结束，进程必须以 0 退出），引擎每 30 秒在日志里写 `stats:` 行（私有内存、工作集、显存）；运行时限制 60 fps（`fps=60`，和玩家的垂直同步一致；不限帧率时窗口被遮挡的机器上会跑到上万帧每秒，那不是真实负载）；每段前 10 分钟是缓存填充期（地形、植被、管线、流送池，B7 要 4–5 分钟才稳定），增长 = 之后样本的最后四分之一的中位数相对第一个四分之一的中位数。日志里还有 V8 堆和 GPU 对象数，用来判断增长来自哪里。结果写 `docs/acceptance/P14-soak.json`（总时长、段数、崩溃数、内存/显存最大增长百分比）；通过标准：总时长 ≥ 2 小时、无崩溃、增长 < 2%。

## 固定画质预设（`lib/nova/quality.ts`）

```ts
import { applyQuality, detectQuality, qualityPresets } from "nova";
const preset = applyQuality(renderer, "auto", scene);   // "low" | "medium" | "high" | "ultra"; auto resolves to high
```

- 四档预设表 `qualityPresets` 是固定参数，不因 GPU/显存改变；帧预算为 0，不从 preset 开启动态分辨率。其他分辨率和性能策略独立设置。
- `detectQuality()` 为旧 API 兼容保留，固定返回 `high`，不检测硬件、不做自动降档。
- `"auto"` 先看命令行 `preset=<名>` 或 nova.json `render.preset`，没有则固定为 `high`。玩家的选择由游戏自己用 `nova/save` 保存。
- 示例 `examples/46-quality`（`preset=low|medium|high|ultra` 看区别）。

## 没有交付的可选模块（ADR 0017）

XeSS、dav1d 视频播放、GameNetworkingSockets、OpenUSD 导入是计划里的**可选**模块；P14 没有交付，原因和重启办法见 ADR 0017。

## 重复输出与验证记录

v3.23.0 按 [ADR 0139](../decisions/0139-package-evidence-and-destinations.md) 在构建前检查输出路径，删除已有发行目录前再次检查。项目入口、录制目录、仓库和运行库不得被覆盖，普通非空目录拒绝删除。输出、符号、报告与逐次证据从下一次项目文件收集及显式 `include` 中排除。

发行验证在包外 `<name>.verify/run-*/` 留下文件清单、完整运行输出、回放与截图，独立目录保留历次成功和失败。每份副本启动前检查文件清单，全部运行后检查原包变化。最新包报告持久保存验证状态与证据路径。运行副本与项目临时输入仍删除。证据增加开发机磁盘使用，不增加玩家档案或基础引擎内容，不构成独立质量评价。详见 [操作说明](../howto/package-and-release.md)。
