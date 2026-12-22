# ADR 0022：新项目默认就是最佳画质与性能，以及 `nova review`

> 历史版本记录。作品、旧工具和资源入口已撤销；现行边界见 [ADR 0165](0165-creation-boundary.md)。

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。

## 背景

目标：一个只拿到仓库路径和一句游戏点子、没有任何上下文的 AI，默认就做出顶级画质和良好性能的游戏。v1.0.1 时模板的 `nova.json` 什么都没设，渲染器默认是原生分辨率的自研 TAA（ADR 0008，为了保持 P4 黄金图不变），场景是灰地板加一个方块，没有天空和后处理；而且没有任何东西告诉 AI 它正在做慢的或丑的事。

## 决定

1. **只改新项目和可选辅助，不改任何既有示例/演示的输出。** 旧内容目录 的 `nova.json` 与黄金图保持原样；引擎的默认值（TAA、`mode=raster`、`applyQuality` 的行为）不变。
2. **三维模板（`3d`、`third-person`、`fps`）的 `nova.json` 写 `"render": { "mode": "auto", "upscaler": "auto", "quality": "quality", "preset": "auto" }` 和 `"bench": { "gpu_ms_p95": 16.6 }`，窗口 1920x1080。** `upscaler: "auto"` 已有（NVIDIA 窗口用 DLSS，其他用 FSR，否则 TAA）。**`mode: "auto"` 不改 C++**：`nova.json` 的 `render.mode` 本来就原样传给脚本的 `renderConfig.mode`（`options.cpp` 不校验），渲染器构造时把不认识的值当 raster；`applyQuality` 在 `renderConfig.mode === "auto"` 时按档位设模式：`high`/`ultra` 且 `rayTracingSupported()` 用 `hybrid`，否则 `raster`。命令行 `mode=` 和 nova.json 写死的值永远优先；旧用例 46-quality 的 `preset` 变体不受影响（它的 mode 不是 `auto`）。
3. **选 hybrid 而不是 raster 作为强显卡的默认**：在 `3d` 模板上测得（RTX 5070 Ti Laptop，1080p 无头）hybrid GPU p50 4.7 ms、p95 6.2 ms，raster p50 5.2 ms、p95 10.1 ms（raster 的 DDGI 探针更贵），画面有光追漫反射反弹和更软的接触阴影；窗口里 DLSS + 光线重建的 GPU p50 7.6 ms。`medium` 及以下不用光追，回退光栅。
4. **接受的代价**：无头运行的 `upscaler=auto` 选 FSR 质量档（约 67% 渲染比例），无头截图比窗口里的 DLSS 略软，也不是同一条路径；文档里写明性能结论以 `nova bench windowed=1` 为准。没有为此改 `upscaling.cpp`（`auto` 在无头走 FSR 是 ADR 0008 的既有行为，改它会改变已有项目的无头输出）。
5. **二维和模拟模板（`2d`、`sim`）关掉 GI、AO、光追阴影与反射**（`nova.json` 的 `render.gi/ao.enabled=false`、`rtShadows/rtReflections=false`），保持原生 TAA：平面无光照的画面用不上，约省 1 ms。
6. **三维模板的场景**：`Atmosphere`（太阳高度和方位按镜头选，`groundAlbedo` 调到接近地面颜色，地平线没有接缝）+ 一盏投影的 `DirectionalLight` + 泛光和暗角（`renderer.post.get(...).enabled`）+ `applyQuality(renderer, "auto", scene)`；材质用 `MeshStandardMaterial`/`MeshPhysicalMaterial`（清漆）和 `bakeTexture`/`patterns` 的程序化贴图（石板、草地）。**不新增 API**：几行设置直接写在每个模板的 `main.ts` 里，读模板就是学习路径；没有 `createDefaultRenderer()` 这样的包装（它会把 AI 的注意力从"每个设置是什么"移开，而且模板之间的差别只有太阳角度）。
7. **`nova review <项目>`**（`tools/nova_tools/cmd_review.py`，在 `cli.py` 登记）：静态扫描（正则 + 括号匹配的启发式，剥掉注释和字符串）加无头运行（`RunningEngine`，开着 ctl，读运行摘要、`perf.get`、`__novaRenderer` 的设置、`accelStats` 连续 10 帧采样、遍历场景得到独立网格数/共享几何体/投影灯数/贴图显存、日志警告）。发现项 `NR-<类>NNN`：id、严重度、what、why、fix、doc；退出码恒为 0，`--strict` 才对 error/warn 返回 3；最后一行 JSON。场景遍历靠在 `renderer.render` 上挂一层包装取最近渲染的 `scene`（ctl `eval`，不加引擎 API）。二维项目（只有 `OrthographicCamera`）不收到超分/GI/AO 建议。贴图：BC7 已由另一项工作交付（`assets.compressTextures` 默认 true），评审只在它被关掉（NR-X006）或贴图仍然巨大时提示。
8. **文档**：`docs/howto/top-quality-and-performance.md` 是 AI 的清单，从 AGENTS.md 和 旧用例 AGENTS.md 的"先读这个"链接；`AGENTS.md` 的退出码说明改成与实际一致（`nova check` 的类型错误是 1）。

## 后果

- 新项目第一次运行（RTX 窗口）：DLSS 质量档 + 混合光追 + 物理天空 + 阴影，GPU 约 7.6 ms@1080p；弱显卡自动降到 `low`/`medium`。
- `nova.json` 的 `render.mode` 现在有第五个值 `"auto"`，只对调用了 `applyQuality` 的脚本有意义；没调用时渲染器保持 raster（`nova review` 的 NR-Q001 会指出）。
- `nova review` 的数值来自无头运行，没有 DLSS；它是筛查工具，不替代 `nova bench windowed=1`。

## 没做的

- 引擎里没有按"硬件支持的最高设置"自动设 `quality=dlaa` 的逻辑（模板用 `quality`；强显卡想要更锐利时手写 `dlaa`）。
- `nova review` 不检查着色器（自定义 Slang）的成本，也不检查音频。
