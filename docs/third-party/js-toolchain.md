<!-- nova-third-party: row="esbuild" version="0.28.2" -->
<!-- nova-third-party: row="Node.js" version="24.15.0" -->
<!-- nova-third-party: row="TypeScript" version="6.0.3" -->
# JS 工具链（esbuild 打包、便携 Node 跑 tsc、TypeScript 做类型检查）

| 项 | 内容 |
|---|---|
| 版本 | esbuild 0.28.2；Node.js（便携）24.15.0；TypeScript 6.0.3（与 `third_party/VERSIONS.md` 三行一致） |
| 锁定位置 | `third_party/downloads.json` 条目 `esbuild`（npm `@esbuild/win32-x64-0.28.2.tgz`）、`node`（`node-v24.15.0-win-x64.zip`）、`typescript`（npm `typescript-6.0.3.tgz`），各有 `sha256` 和 `vendor_sha256`；压缩包 `third_party/vendor/{esbuild,node,typescript}.zip`；解压到 `third_party/_downloads/{esbuild/package/esbuild.exe, node/node-v24.15.0-win-x64/node.exe, typescript/package/bin/tsc}` |
| 本文依据 | `esbuild.exe --version`（0.28.2）与 `--help`、`node.exe --version`（v24.15.0）、`third_party/_downloads/typescript/package/{package.json,lib/_tsc.js}`（选项表与弃用检查）、`engine/script/src/host.cpp`（`bundleProject`）、`engine/app/src/run.cpp`、`tools/nova_tools/{cmd_check,cmd_lint,cmd_package,cmd_doctor,cmd_test}.py`、`tsconfig.base.json`、`lib/tsconfig*.json`、`lib/nova/env.d.ts`、`templates/*/tsconfig.json` |
| 许可 | esbuild MIT；Node.js MIT（只做开发工具，不进发行包）；TypeScript Apache-2.0 |
| 引擎里的位置 | 打包：`engine/script/src/host.cpp` 的 `bundleProject`（C++ 起子进程）与 `tools/nova_tools/cmd_package.py` 的 `bundle()`；类型检查：`tools/nova_tools/cmd_check.py` 的 `run_tsc`（`nova check`、`nova lint`、验收脚本共用）；配置：`lib/tsconfig.base.json`（项目 `extends` 它）、`lib/tsconfig.json`（`nova lint` 检查引擎库）、根 `tsconfig*.json` |

## 它在 nova 里做什么

- **esbuild 只负责把 TypeScript 变成 JS，不做类型检查。** 游戏线程的 V8 不能直接运行 `.ts`，宿主在加载和每次热重载时起 `esbuild.exe` 子进程，把 `<项目>/src/main.ts` 打包成单个 ES 模块（ADR 0005 第 5 条：一次重新打包约 30–50 ms）。
- **类型检查只在 `nova check`/`nova lint`（以及验收脚本）里跑**：便携 Node 运行 `tsc -p <tsconfig> --noEmit --pretty false`。运行时不依赖 Node，打包版本里没有这三样东西（`nova audit` 的“不在包里的开发工具”）。
- 所以“能跑”和“类型对”是两件事：esbuild 会放过类型错误，`nova check` 才抓得到（同样，在 `nova run` 里看不到 TS 错误，只有打包失败的语法错误会报 `NV-SCRIPT-0001`）。

## 引擎怎么接它（调用链）

1. `engine/app/src/run.cpp`：`hc.esbuildExe = <引擎>/third_party/_downloads/esbuild/package/esbuild.exe`，`hc.libDir = <引擎>/lib`，`hc.cacheDir = <项目>/.nova/cache`。
2. `bundleProject`（`host.cpp`）→ `platform::runProcess(esbuildExe, args, 项目目录, 30000 ms)`。参数（逐个照抄代码）：`<入口> --bundle --format=esm --target=es2023 --platform=neutral --main-fields=module,main --sourcemap=linked --sources-content=false --outfile=<cache>/main.js --external:nova-native --alias:nova=<lib>/nova --alias:three=<lib>/nova`（另有 `three/addons/...` 与 `three/examples/jsm/...` 的 OrbitControls、GLTFLoader 别名）`--log-level=error --color=false --log-limit=0 --tsconfig-raw={"compilerOptions":{"useDefineForClassFields":true}}`。退出码非 0 → `NV-SCRIPT-0001`，输出原样进日志。
3. 打包版本：`nova package` 用 `cmd_package.py` 的 `bundle()`，同样的参数加 `--minify`、去掉 source map，输出 `main.js` 进 `game.pak`；运行时不再起 esbuild（`pak::mounted()->exists("main.js")`）。
4. `nova check <项目>`（`cmd_check.py`）：先校验 `nova.json`（合法 JSON、`entry` 存在），再要求项目有 `tsconfig.json`，然后 `node.exe tsc -p <项目>/tsconfig.json --noEmit --pretty false`，用正则 `file(line,col): error TSnnnn: msg` 解析为 `file:line:col` 诊断。找不到便携 Node/TypeScript 时退出码 4（`nova fetch`）；有 TS 错误时代码返回 1（`cmd_check.py` 文档和 P2-5 验收都按 1；`AGENTS.md` 命令表写的是 2，以代码为准）；用法错误 5。
5. `nova lint` 的 `check_typescript`：对 `lib/tsconfig.json`（`include: ["nova"]`）跑同一个 `run_tsc`；工具链缺失时记入 skipped 而不是失败。lint 的 `third-party-docs` 规则还会核对本文 marker 与 `VERSIONS.md`、`downloads.json` 是否一致。
6. 项目的 `tsconfig.json` 是 `{"extends": "<引擎>/lib/tsconfig.base.json", "include": ["src"]}`（模板里的 `{{engine}}` 由 `nova new` 替换，pitfalls 39）；`lib/tsconfig.base.json` 里的 `paths` 把 `nova`、`nova/*`、`three`、`nova-native` 映射到 `lib/nova/*` 与 `types/nova-native.d.ts`，和 esbuild 的 `--alias` 对应。

## 开关与参数（nova.json / 命令行 / CMake 选项 / 宏）

| 名称 | 默认 | 效果 |
|---|---|---|
| `nova.json` 的 `entry` | `src/main.ts` | 打包入口（相对项目目录）；`nova check` 会检查存在性；命令行 `entry=` 也可覆盖 |
| `hot=0`（命令行） | 开发开、打包关 | 关闭文件监视；监视范围是项目目录和 `lib/`，扩展名 `.ts .tsx .js .mjs .json`，忽略路径含 `/.nova/`、`/.git/`、`/node_modules/`；15 ms 静默后重新打包 |
| `run-dir=<目录>` | 项目 `.nova` | 打包缓存目录的根；`nova sim` 并行必须各自不同（pitfalls 35） |
| `lib/tsconfig.base.json` | `target ES2023`、`lib ["ES2023"]`、`module ESNext`、`moduleResolution Bundler`、`strict`、`noEmit`、`types []`、`skipLibCheck true`、`isolatedModules true`、`verbatimModuleSyntax true` | 项目继承；`types: []` 意味着没有 Node/DOM 全局，`console/setTimeout/performance/ImportMeta.hot` 来自 `lib/nova/env.d.ts`（被 `lib/nova/index.ts` 的 `/// <reference path>` 引入） |
| 根 `tsconfig.base.json` | 另有 `noUncheckedIndexedAccess`、`noImplicitOverride`、`skipLibCheck false` | 只被根 `tsconfig.json` 使用（`references: lib`），与项目继承的 `lib/tsconfig.base.json` 不是一回事 |
| 超时 | esbuild 30 s（宿主）/ 120 s（打包脚本）；tsc 300 s | `host.cpp`、`cmd_package.py`、`cmd_check.py` |
| 系统 Node | 可选 | `nova doctor` 里 `node >= 20` 标记为非必需；nova 自己的命令只用便携版 |

## 关键 API 速查

- esbuild 命令行：本机 `--help` 可见 `--bundle --format --target --platform --main-fields --sourcemap(=linked/external/inline) --sources-content=false --minify --log-limit --tsconfig-raw --external:M`；`--tsconfig-raw` 的说明是 “Override all tsconfig.json files with this string”，所以**项目的 tsconfig 不影响打包**，类字段语义固定为 `useDefineForClassFields: true`。`--alias:` 在简短 `--help` 里没列，但 nova 在用且可工作。
- tsc：`node.exe third_party/_downloads/typescript/package/bin/tsc -p <tsconfig> --noEmit --pretty false`（`cmd_check.py` 的 `node_exe()`、`tsc_js()` 找路径；Node 目录用 `node-*/node.exe` 通配）。
- 手工只查一个项目：`python tools/nova.py check <项目>`；只要诊断 JSON 看最后一行 stdout 的 `diagnostics`。
- 诊断过滤：C++ 侧看不到类型错误；脚本运行时错误经 source map 回到 TS 行（`mapPosition`，见 script.md）。

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 办法 |
|---|---|---|
| `nova run` 正常但 `nova check` 报 TS 错误 | esbuild 不检查类型 | 以 `nova check` 为准；发布前和每次大改后跑一次 |
| `NV-SCRIPT-0001` TypeScript bundling failed | esbuild 语法错误或导入路径不存在，日志里是 esbuild 输出（file:line） | 改源码保存，热重载自动重试；旧脚本继续跑 |
| `nova check` 退出码 4 | 便携 Node 或 TypeScript 没解压到 `third_party/_downloads` | `nova fetch`（优先用 `third_party/vendor/*.zip`，无需网络） |
| 对 `templates/*` 直接 `nova check` 失败 | `tsconfig.json` 里有 `{{engine}}` 占位符（pitfalls 39） | 先 `nova new <模板> <目录>` 再检查 |
| 局部变量与成员重名，渲染什么也不画且没有任何报错 | TS 里变量遮蔽不是错误（pitfalls 47） | 新写的渲染 pass 先看截图，再跑 `nova bench` |
| `nova lint` 报换行/编码问题 | 工具写出了 CRLF（pitfalls 69、94） | 脚本用 `open(p, "w", encoding="utf-8", newline="\n")`，或 `sed -i 's/\r$//'` |
| 开发时保存存档导致游戏反复重载 | 项目里的 `.json` 变化触发热重载（pitfalls 91） | 存档写 `.nova/saves/…`，或 `hot=0` |
| 并行 `nova sim` 读到写了一半的 `main.js` | 多进程共用同一个打包缓存（pitfalls 35） | 每个运行给自己的 `run-dir=` |
| `import x from "./a.json" assert { type: "json" }` 在 TS 6 报 TS2880 | 6.0 起 `assert` 必须写成 `with`（见版本相关事实） | 改成 `with { type: "json" }` |

## 版本相关事实

- **esbuild 0.28.2**：Windows x64 单文件 `esbuild.exe`；`--version` 输出 `0.28.2`。目标是 `es2023`，V8 13.0 支持（语法降级由 esbuild 完成；V8 对 ES2023 以上语法的支持：未验证）。
- **Node 24.15.0**：只给 `tsc` 用。`nova check` 通过目录通配 `node-*/node.exe` 取排序最后一个，所以升级时旧目录必须清掉，否则可能取到旧版本。
- **TypeScript 6.0.3**（`package.json` 与 `_tsc.js` 核对）：
  - `strict` 默认 true；`noUncheckedSideEffectImports` 默认 true（找不到的副作用导入 `import "./x.css"` 会报错）；`moduleResolution` 默认值在 `module` 不是 node16/nodenext 时为 `bundler`；`target` 默认 `LatestStandard`。nova 的 tsconfig 都显式写了这些，升级前后差别不大。
  - 以下选项在 6.0 起弃用、7.0 移除，使用会得到 TS5101/TS5107，除非写 `"ignoreDeprecations": "6.0"`：`alwaysStrict: false`、`target: ES5`、`moduleResolution: node10/classic`、`baseUrl`、`esModuleInterop: false`、`allowSyntheticDefaultImports: false`、`outFile`、`module: none/amd/umd/system`、`downlevelIteration`。nova 的 tsconfig 没有用到它们（`lib/tsconfig.base.json` 用 `paths` 而不是 `baseUrl`）。
  - 导入断言 `assert { … }` 报 TS2880，必须用 `with`（同样可被 `ignoreDeprecations: "6.0"` 压住）。
  - `verbatimModuleSyntax: true`（`lib/tsconfig.base.json`，项目默认继承）：tsc 要求只当类型用的导入写 `import type`，否则 TS1484；esbuild 因为 `--tsconfig-raw` 不读项目 tsconfig，不受这个选项影响（它自己按默认规则丢弃未使用的导入）。
- `ImportMeta.hot` 的类型在 `lib/nova/env.d.ts`；Debug/Dev 构建里总存在（打包版本关热重载，类型上仍是可选的）。

## 升级检查清单

1. `third_party/downloads.json`：对应条目的 `url`（版本号在路径里）、`sha256`、`license` 字符串；`nova fetch --vendor` 重写 `third_party/vendor/*.zip` 并更新 `vendor_sha256`；**删掉旧的 `_downloads/node/node-<旧版本>` 目录**。
2. 同步 `third_party/VERSIONS.md` 的 esbuild、Node.js（便携）、TypeScript 三行，以及本文三个 marker 和版本行；`nova lint` 的 `third-party-docs` 规则会在版本不一致时失败。
3. esbuild 升级：对照 `--help` 确认 nova 用到的所有参数还在（尤其 `--alias`、`--tsconfig-raw`、`--sources-content`），重跑 `nova accept P2`（热重载 < 1 s、source map、断点），`nova package --verify`（`--minify` 产物）。
4. TypeScript 升级：对 `lib/` 跑 `nova lint`，对 `examples/*`、`demos/*`、各模板生成的项目跑 `nova check`；重点看新弃用选项（参考 `_tsc.js` 的 `verifyDeprecatedCompilerOptions`）和 `lib/nova/env.d.ts` 里手写的全局声明与新 `lib.*.d.ts` 是否冲突。
5. Node 升级：只需确认 `node.exe` 路径通配仍然匹配；tsc 对 Node 的最低版本要求以新 `package.json` 的 `engines` 为准。
6. 升级依赖必须写 ADR（`third_party/VERSIONS.md` 开头的规则）；ADR 0005 第 2 条列的是这三项的来源。
