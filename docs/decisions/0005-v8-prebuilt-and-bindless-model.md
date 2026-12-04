# 0005：V8 预编译库、Slang/DXC 分发与 bindless 模型

| 项 | 内容 |
|---|---|
| 状态 | 采纳 |
| 日期 | 2026-12-04 |
| 阶段 | P2 |
| 关联计划书章节 | PLAN §3.5、§5.1、§10.1、§12.5 |

## 背景

P2 要在引擎里嵌入 V8、编译 Slang、并提供 TypeScript 可用的 L1 GPU API。计划书没有规定 V8 的获取方式、与引擎 CRT 的关系、描述符模型。

## 决定

1. **V8 用 NuGet 上的 MSVC v143 预编译组件库（13.0.245.25）。** 自己编译 V8 需要 depot_tools、数十 GB 和数小时，违反"一条命令构建"。预编译库是动态 CRT 的 DLL 组件；引擎静态链接 CRT，但两边只通过 V8 的 C++ API 交互、不跨边界传递 CRT 对象（分配器用 V8 提供的），实测 Debug 与 Dev 都正常。必须定义 `V8_COMPRESS_POINTERS`、`V8_ENABLE_SANDBOX`、`V8_31BIT_SMIS_ON_64BIT_ARCH` 才与库二进制一致。
2. **Slang v2026.23.1、DXC v1.10.2611 由 `nova fetch` 下载**（sha256 记录在 `third_party/downloads.json`），DXC 的两个 DLL 放在 exe 旁，用它把 DXIL 签名。esbuild 0.28.2、Node 24.15.0（便携）、TypeScript 6.0.3 同样显式下载，`nova check` 与 `nova lint` 用它们做类型检查。
3. **bindless 描述符模型。** NVRHI `enableHeapDirectlyIndexed` + `MutableSrvUavCbv`/`MutableSampler` 描述符表；着色器用 SM 6.6 的 `DescriptorHandle<T>` 通过 root constants（≤128 字节）取得下标。理由：脚本侧不需要关心绑定集和布局，资源的生命周期只和槽位有关，热重载替换管线时不需要重建绑定集。代价：必须自己给出 `reads/writes` 放屏障（TS 库从参数里推导）。
4. **绑定由生成器产生，不手写。** `// @fn` / `// @struct` 注解 → `tools/bindgen` → `bindings.cpp` 和 `nova-native.d.ts`，`nova lint` 检查一致（P2-9）。避免 C++ 与 TS 类型漂移，也让 AI 只需读 C++ 头文件和 d.ts。
5. **打包用 esbuild 子进程，不嵌入。** 一次重新打包约 30–50 ms（实测热重载总计 70–90 ms），远低于 1 秒的验收线，也保持构建简单。若以后需要更低延迟，可改成常驻 esbuild 服务进程。
6. **泄漏检测用 `FinalizationRegistry`，宿主每帧泵送 V8 平台任务**，否则清理回调永远不会运行。

## 对验收的影响

满足 P2-1…P2-10；P2-10 的 VS Code 界面附加没有实测（见 docs/acceptance/P02-notes.md）。

## 后果

- 升级 V8 需要同步升级预编译库和三个宏，并跑全部阶段的测试。
- 描述符表容量固定（32768 资源、512 采样器），超出时返回 `NV-GPU-0007`；后续阶段如需更多再调整。
