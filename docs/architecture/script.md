# script：V8 宿主与 TypeScript 运行时

层级 10。代码在 `engine/script/`，TypeScript 标准库在 `lib/nova/`，类型声明在 `types/nova-native.d.ts`（生成）。

## 加载与打包

1. `Host::load()` 调用 esbuild（`third_party/_downloads/esbuild`）把 `<项目>/src/main.ts` 打包成**单个 ES 模块** `<项目>/.nova/cache/main.js`，source map 用 `--sourcemap=linked`（文件 `main.js.map`，不内嵌源码）。`nova` 别名指向 `lib/nova`，`nova-native` 是外部模块，运行时由宿主提供。
2. 每次（重新）加载都新建一个 V8 上下文：先运行 `prelude.js`（`console`、定时器、`TextEncoder/Decoder`、`structuredClone`、`performance`、`import.meta.hot`、堆栈映射），再编译并执行打包后的模块。脚本名是 `file:///…/main.js`，调试器据此解析 source map。
3. V8 没有的全局（`setTimeout`、`TextEncoder`…）由 prelude 提供；定时器由游戏时间驱动（`__novaTick`）。

## 每帧

游戏线程每帧调用 `Host::tick(dt, frame)`：处理文件变化（热重载）→ `__novaTick(dt)`（定时器）→ `__nova.frame(dt, frame)`（`lib/nova/app.ts` 定义：读回结果投递、`onStart`、固定步长、`onFrame`）→ 微任务检查点 → 泵送 V8 平台任务（`FinalizationRegistry` 清理回调）。

## 热重载

文件监视器（efsw）监视项目目录和 `lib/`。`.ts/.js/.json` 变化：15 ms 静默后重新打包，成功则调用 `__novaRunDispose`（`import.meta.hot.dispose` 回调）、丢弃旧上下文、建新上下文并运行；打包失败保留旧脚本继续运行。`.slang/.slangh` 变化：转给 `Gpu::shadersChanged`，只重编译依赖集合包含该文件的管线，成功才替换（见 gpu.md）。脚本异常使宿主进入 faulted：回调暂停，下一次成功重载恢复，引擎不退出。`import.meta.hot.data` 在重载间保留。

重载前创建的 GPU 对象在**新脚本第一帧之后**才释放（`gpuReleaseBefore`），所以画面不闪；`persist()` 标记的对象不释放。

资源文件（图片、glTF、声音）的变化不重载脚本，交给 `__nova.assetsChanged` 原地重载（见 asset.md“资产热重载”）。

日志：`hot reload complete in N ms`，`data` 含 `changed_unix_ms`（首个文件事件）和 `unix_ms`（完成）；着色器重载记录 `shader … reloaded in N ms`，`data` 含 `unix_ms`。

## 错误与堆栈

`Error.prepareStackTrace` 经 `native.mapPosition` 把打包后的位置映射回 TS（`file:line:col`），日志的 `src` 取栈顶帧。库抛出的错误（`NovaError`，带 `code`，例如 `NV-HANDLE-0001`）设置 `userFrames`，堆栈从**调用者**那一行开始，不显示 `lib/nova` 内部帧。`FinalizationRegistry` 在对象未 `dispose()` 就被回收时记录 `NV-LEAK-0001`，`src` 是创建位置。

## 绑定

`engine/script/api/gpu_api.h` 中带 `// @fn` 的声明和 `engine/gpu/include/nova/gpu/gpu.h` 中带 `// @struct` 的结构由 `tools/bindgen/bindgen.py` 生成 `engine/script/generated/bindings.cpp`、`bind_structs.h` 和 `types/nova-native.d.ts`（`///` 注释变成 JSDoc）。`nova lint` 用 `bindgen.py --check` 保证它们和声明一致（P2-9）。支持的类型：bool、整数、float/double、`std::string`、`std::vector<T>`、`std::array<T,N>`、`std::span<const uint8_t>`（ArrayBuffer/类型化数组）、`@struct` 结构。JS 对象的未知属性直接报 TypeError 并列出合法字段，数值类型和范围都校验。`Result<T>` 失败转成带 `code` 的 JS 异常。

## Inspector

`inspect=<端口>` 在 `127.0.0.1:<端口>` 监听，提供 `/json/version`、`/json/list`，并在 `ws://127.0.0.1:<端口>/<id>` 上用 WebSocket 传 Chrome DevTools 协议。网络线程只搬字节，所有 V8 调用在游戏线程（`pump()`，或断点暂停期间的 `runMessageLoopOnPause`）。热重载后上下文重新登记，会话不断开。

VS Code 附加（`.vscode/launch.json`）：

```json
{ "type": "node", "request": "attach", "name": "nova", "port": 9229, "address": "127.0.0.1",
  "sourceMaps": true, "restart": true, "continueOnAttach": false }
```

验收（P2-10）用自带的 CDP 客户端（`tools/nova_tools/cdp.py`）验证了协议全链路：附加、解析 source map、在 TS 行设断点并命中、求值、继续。没有用 VS Code 界面实测。

## 版本与依赖

V8 13.0.245.25（NuGet `v8-v143-x64` + `v8.redist-v143-x64` 的 MSVC v143 预编译组件库，动态 CRT；见 ADR 0005）。必须定义 `V8_COMPRESS_POINTERS`、`V8_ENABLE_SANDBOX`、`V8_31BIT_SMIS_ON_64BIT_ARCH`。ICU 数据 `icudtl.dat` 放在 `nova.exe` 旁。
