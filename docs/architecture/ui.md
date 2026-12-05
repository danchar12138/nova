# 界面（engine/ui，lib/nova/ui.ts，lib/shaders/nova/ui.slang、uiresolve.slang）

RmlUi 6.3（HTML/CSS 风格的 `.rml` 文档）+ FreeType 2.14.3。示例 `examples/22-ui`（含 4 倍缩放的黄金图），模板的 `ui/hud.rml`。

```ts
const ui = new UI(renderer, { scale: renderer.height / 720 });   // scale = 每 dp 多少像素
ui.loadDefaultFonts();                                           // 系统的 Segoe UI 和微软雅黑（system: 前缀可载入其他系统字体）
const hud = ui.loadFile("ui/hud.rml");
hud.element("score").text = 120;                                 // 元素 id；也有 style(name, value)、on("click", id, cb)
onFrame(() => { ui.frame(time.delta); renderer.render(scene, camera); });   // 画进 renderer.ui（界面层）
```

- **C++ 没有 GPU 代码**：只做版面、字体栅格化和命令合并，把每帧的绘制命令合并成一份顶点、索引、批次列表；`ui.ts` 把它画进渲染器的界面层（RGBA8 sRGB 直通 alpha，帧生成会把界面层单独处理）。
- **清晰度**：文字按 `大小 × dp 比例` 的像素尺寸重新栅格化，所以 4 倍缩放仍然清晰（22-ui 的 `4x` 黄金图）。中文、英文、数字混排使用系统字体回退（雅黑）。
- **默认样式表**：每个文档自动注入：`body { width:100%; height:100% }`、块级布局，所以 `position:absolute; right:...; bottom:...` 能按预期工作。
- **输入**：`ui.update` 转发鼠标和键盘事件，`ui.hovering` 告诉游戏鼠标是否在界面上；**来自真实窗口的文字输入（SDL 文本事件）没有接到界面上**（输入事件有文本类型，回放可以送文字；窗口的接线留到需要输入框的阶段）。
- **没有 HarfBuzz / msdfgen**（见 ADR 0009）：不做复杂文字整形（阿拉伯文、梵文连字等），不用距离场字体；中日韩、拉丁文、数字没有问题。
- 一个进程一个界面上下文，只在游戏线程使用。headless 测试可以不创建渲染器的界面：`UI` 构造函数需要 `renderer` 的宽高，测试里传 `{ width, height }`。
