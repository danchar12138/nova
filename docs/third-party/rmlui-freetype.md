<!-- nova-third-party: row="RmlUi" version="6.3" -->
<!-- nova-third-party: row="FreeType" version="VER-2-14-3" -->
# RmlUi 与 FreeType（界面版面、字体栅格化；GPU 绘制在 TS 里）

| 项 | 内容 |
|---|---|
| 版本 | RmlUi 6.3 (ba95ffe8bfb6370efb2cdcca927eaad4710c5413)；FreeType VER-2-14-3 (0a0221a1347e2f1e07c395263540026e9a0aa7c7)，均与 `third_party/VERSIONS.md` 一致（FreeType 的 `docs/CHANGES` 首节为 2.14.3，2026-03-22） |
| 锁定位置 | git 子模块 `third_party/rmlui`、`third_party/freetype`；`third_party/VERSIONS.md` 的 "RmlUi"、"FreeType" 两行（引入阶段 P6，ADR 0009） |
| 本文依据 | `third_party/CMakeLists.txt`（FreeType 与 RmlUi 段）、`third_party/rmlui/changelog.md`（6.3 一节）、`third_party/rmlui/Source/Core/FontEngineDefault/FreeTypeInterface.cpp`、`FontFaceLayer.cpp`、`third_party/rmlui/Source/Core/ElementStyle.cpp`、`third_party/freetype/docs/CHANGES`；`engine/ui/include/nova/ui/ui.h`、`engine/ui/src/ui.cpp`、`engine/ui/CMakeLists.txt`、`engine/script/api/ui_api.h`、`engine/script/src/api_ui.cpp`、`lib/nova/ui.ts`、`engine/platform/src/window.cpp`、`lib/nova/input.ts` |
| 许可 | RmlUi：MIT（`third_party/rmlui/LICENSE.txt`）；FreeType：FTL（可选 GPL，`third_party/freetype/docs/FTL.TXT`），VERSIONS.md 记为 "FTL（可选 GPL）"；发行包需带 FreeType 的署名声明 |
| 引擎里的位置 | `engine/ui`（`nova_ui` 静态库，私有链接 `nova_rmlui`，公有依赖 `nova_core`、`nova_asset`）；脚本绑定 `engine/script/src/api_ui.cpp`；绘制 `lib/nova/ui.ts` + `lib/shaders/nova/ui.slang`、`uiresolve.slang` |

## 它在 nova 里做什么

RmlUi 只做 **版面、样式、事件和命令合并**，FreeType（经 RmlUi 的默认字体引擎 `FontEngineDefault`）只做 **字形栅格化**；C++ 里没有任何 GPU 代码。每帧 `Ui::render()` 把 RmlUi 的绘制命令合并成一份顶点（20 字节：x y u v float32 + RGBA8 预乘 alpha）、一份 `uint32` 索引、一串批次（贴图 + 剪裁矩形）；`lib/nova/ui.ts` 把它画进渲染器的界面层。设计文档：[docs/architecture/ui.md](../architecture/ui.md)，[ADR 0009](../decisions/0009-p6-gameplay.md)（没有 HarfBuzz、msdfgen；CJK 用系统字体）。

**没有集成**：HarfBuzz（`FT_DISABLE_HARFBUZZ`）、zlib/bzip2/PNG/Brotli（彩色位图表情不可用）、RmlUi 的 `Debugger`、`Lua`、`SVG`、`Lottie` 子目录、RmlUi 的 `Backends`；真实窗口的文字输入到界面（见下）。

## 引擎怎么接它

调用链：`new UI(renderer, {scale})` / `ui.loadFile` / `doc.element(id)`（`lib/nova/ui.ts`）→ `native.uiInit / uiLoadFont / uiLoadDocument / uiUpdate / uiRender / uiRead*`（`engine/script/api/ui_api.h`，实现 `engine/script/src/api_ui.cpp`）→ `nova::ui::Ui`（`ui.h`）→ `Rml::Context`。

| 层 | 真实名称 |
|---|---|
| TS | `UI`（`loadFont/loadDefaultFonts/load/loadFile/setScale/hovering/frame/update/draw`）、`UIDocument`（`element/on`…）、`UIOptions`（`width/height/scale/forwardInput`）、`FontOptions` |
| 引擎 | `Ui::loadFont/loadDocument/showDocument/closeDocument/update/render/readVertices/readIndices/newTextures/releasedTextures/readTexture/mouseMove/mouseButton/mouseWheel/key/text/pollEvents/setInnerRml/setProperty/setAttribute/setClass/getValue/setValue/box/hovering` |
| RmlUi 接口 | `Ui::Impl` 同时实现 `Rml::RenderInterface`（`CompileGeometry/RenderGeometry/GenerateTexture/LoadTexture/ReleaseTexture/EnableScissorRegion/SetScissorRegion/SetTransform`）、`Rml::SystemInterface`（`GetElapsedTime/LogMessage`）、`Rml::FileInterface`（`Open/Close/Read/Seek/Tell`）、`Rml::EventListener` |

- **文件**：`FileInterface` 经 `FileReader`（项目沙箱 `fsRead`）读 `.rml/.rcss/图片`；图片由 `asset::decodeImageMemory` 解码（HDR 拒绝），上传前预乘 alpha。
- **字体**：`Ui::loadFont(path, family, fallback, bold, italic)` → `Rml::LoadFontFace(Span, family, style, weight, fallback)`；字体文件字节存在 `Impl::fontData`（FreeType 保留指针）。**`system:` 前缀只在 `api_ui.cpp::readFile` 里处理**：`%WINDIR%\Fonts\<文件名>`（`WINDIR` 缺失时 `C:/Windows`），这是 UI 唯一能读项目沙箱之外的地方。`loadDefaultFonts()` 载入 `segoeui.ttf`/`segoeuib.ttf`/`segoeuii.ttf`（Segoe UI）和 `msyh.ttc`/`msyhbd.ttc`（微软雅黑，`fallback: true`）。
- **dp 比例与清晰度**：`UiDesc.dpRatio`（TS `scale`）→ `Context::SetDensityIndependentPixelRatio`。RmlUi 在 `ElementStyle::ComputeFontsize` 里把 `dp` 乘上比例得到像素字号，再按该像素字号向 FreeType 要字形，所以 4 倍缩放时字形是**重新栅格化**的，不是放大位图，字形图集（`FontFaceLayer`，单张最大 1024×1024）随缩放增长。`UI.setScale` → `uiResize` 重做版面和字形。
- **默认样式**：`withDefaultStyle` 往每个文档（`<head>` 之后，或 `<body`/`<rml>` 之前）注入块级布局、`body {width:100%; height:100%; font-family:"Segoe UI"; font-size:16dp; color:#fff}`、标题与表格样式。RmlUi 默认元素是 inline，不注入则 `position:absolute; right/bottom` 不按预期工作。
- **事件**：文档上监听 `click/dblclick/change/submit/keydown/focus/blur`，`ProcessEvent` 沿父链找最近带 `id` 的元素；`keydown` 的 `value` 是 RmlUi 的 `key_identifier` 数字。
- **输入转发**：`UI` 构造时（`forwardInput` 默认 true）订阅 `input.onEvent`，`mouse_move/mouse_button/wheel/key/text` 转 `uiMouse*/uiKey/uiText`；`Ui::key` 只认字母、数字、Space/Return/Escape/Tab/Backspace/Delete/方向键/Home/End/PageUp/PageDown/Shift/Ctrl/F1–F12，其余 `KI_UNKNOWN` 被丢弃。

## 开关与参数

| 位置 | 项 | 取值/默认 | 效果 |
|---|---|---|---|
| CMake | `FT_DISABLE_ZLIB/BZIP2/PNG/HARFBUZZ/BROTLI` | 全 ON | FreeType 不带可选依赖；没有 PNG 就没有彩色位图字体 |
| CMake | `nova_rmlui` 源码 | glob `Source/Core/*.cpp`、`Core/Elements`、`Core/Layout`、`Core/FontEngineDefault` | 不编 Debugger/Lua/SVG/Lottie |
| CMake | 宏 | `RMLUI_STATIC_LIB`（PUBLIC）、`RMLUI_FONT_ENGINE_FREETYPE`（PRIVATE） | 静态库 + FreeType 字体引擎；MSVC 下该库 `/w`（不受 `/WX`） |
| TS `UIOptions` | `width` / `height` | 渲染器宽高 | 上下文尺寸（像素） |
| TS `UIOptions` | `scale` | 1 | 每 dp 的像素数；通常 `renderer.height / 720` |
| TS `UIOptions` | `forwardInput` | true | 自动订阅输入事件 |
| TS `FontOptions` | `family`、`fallback`（默认 false）、`bold`、`italic`（默认 false） | — | 字体族和样式；`fallback: true` 用于补缺字（中文） |
| `UiDesc`（C++） | `width/height/dpRatio` | 1280 / 720 / 1.0 | 同上 |

## 关键 API 速查

- `Rml::Initialise/Shutdown/CreateContext/RemoveContext/SetSystemInterface/SetRenderInterface/SetFileInterface`：`ui.cpp` 的 `Ui::Ui/~Ui`（**一个进程一个上下文 "nova"**）。
- `Context::Update/Render/ProcessMouseMove/ProcessMouseButtonDown/ProcessKeyDown/ProcessTextInput/GetHoverElement`：`ui.cpp`。
- `Context::LoadDocumentFromMemory(rml, sourceUrl)`：`loadDocument`，文本来自内存或沙箱文件。
- `Element::SetInnerRML/SetProperty/RemoveProperty/SetAttribute/SetClass/GetAbsoluteLeft/GetOffsetWidth`、`ElementFormControl::GetValue/SetValue`：`ui.cpp` 的元素访问；`box()` 返回的是除以 `dpRatio` 的 dp 单位。
- `Rml::LoadFontFace`：`loadFont`。
- FreeType 调用在 RmlUi 里：`FT_Init_FreeType`、`FT_New_Memory_Face`、`FT_Load_Glyph(FT_LOAD_COLOR)`、`FT_Render_Glyph(FT_RENDER_MODE_NORMAL)`（`FreeTypeInterface.cpp`）。nova 自己不直接调 FreeType API。

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 输入框收不到真实键盘打的字 | 窗口层把 `SDL_EVENT_TEXT_INPUT` 转成 `Text` 输入事件、TS 也转给 `uiText`，但全仓 grep 没有 `SDL_StartTextInput` 调用；ADR 0009 第 5 条也记为"未接线"。SDL 默认是否发文本事件：未验证 | 要做输入框时先在窗口层开启文本输入再验证；回放里送 `text` 事件可以测 |
| 中文显示成方块 | 没载入雅黑回退字体，或 `system:msyh.ttc` 不存在 | `ui.loadDefaultFonts()`；`NV-UI-0001` 的消息会写 "system font ... not found" |
| 缩放到 4 倍后文字模糊 | 没设 `scale`（用了像素大小，没用 `dp`）；RML 里写了 `px` | 样式用 `dp`；`new UI(renderer, {scale})` 或 `setScale` |
| 界面元素没有按 `right/bottom` 定位 | 文档没有 `body`/`<head>`，默认样式没注入，元素是 inline | 文档写成 `<rml><head>…</head><body>…</body></rml>` |
| 点界面时游戏也响应了点击 | 没检查悬停 | 游戏输入里先看 `ui.hovering`（`body` 本身不算） |
| 表情符号/彩色字形不显示 | FreeType 无 PNG 支持（`FT_DISABLE_PNG`） | 用图片元素 `<img>` 或位图字体以外的方案；不要依赖彩色字体 |
| 文档加载报 `NV-UI-0001` | RML 解析错误或路径不在沙箱内 | 看日志里 RmlUi 的 `LogMessage`（经 `log::error("ui")`） |
| 打包后字体丢失 | `system:` 读 Windows 字体目录，目标机没有该字体 | 目标机上用 `system:` 只保证 Segoe UI 和雅黑存在（Windows 默认）；其余字体放项目内 |

## 版本相关事实

- RmlUi 6.3 新增 RCSS 自定义属性与 `var()`（`changelog.md` 6.3 一节）；渲染接口是 6.x 的 `CompiledGeometry` 版（`CompileGeometry/RenderGeometry` + `Span`），升级大版本要重写 `Ui::Impl` 的接口实现。
- `SetTransform` 只用 4×4 矩阵的 2D 部分和平移，**忽略透视**（`RenderGeometry` 里的注释）；3D 变换 CSS 不会按预期渲染。
- FreeType 2.14.3（2026-03-22）：发布说明称修复了一批潜在的安全问题；`FontEngineDefault` 不开 HarfBuzz，所以没有复杂文字整形（阿拉伯文、梵文）。
- 渲染接口不实现 `EnableClipMask`/`RenderToClipMask`/着色器/合成层等 6.x 可选接口：未验证 RmlUi 对这些缺省实现的行为（属性如 `filter`、`mask-image`、`backdrop-filter` 不应使用）。

## 升级检查清单

1. 读 `changelog.md` 新旧版本之间的 "Breaking changes"；对照 `Rml::RenderInterface`/`SystemInterface`/`FileInterface` 的虚函数是否增删。
2. 确认 `Source/Core` 目录结构未变（`third_party/CMakeLists.txt` 的 glob 依赖它）；新增源码目录要加入 glob。
3. FreeType 升级：确认 `FT_DISABLE_*` 选项名未变；`FT_LOAD_COLOR` 行为不变。
4. 更新 `third_party/VERSIONS.md` 的两行（版本 + 提交哈希），写 ADR。
5. 跑 `examples/22-ui` 的黄金图（含 4 倍缩放）和模板的 `ui/hud.rml`；中英数字混排要检查字距（字形度量随 FreeType 版本可能有 1 像素变化，需 FLIP 复核）。
6. 同步本文件两个 marker 与 [ui.md](../architecture/ui.md)。
