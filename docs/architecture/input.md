# 输入事件、录制与回放

模块：`engine/input`（层级 9）。输入来源在 `engine/platform`（`Window::drainInput()` 把 SDL 事件转成 `InputEvent`），脚本侧在 `lib/nova/input.ts`。回放文件格式、ctl 注入、确定性模式的完整说明见 [ctl.md](ctl.md)。

相机沿局部 −Z 看向前方。`camera.getWorldDirection()` 返回世界方向，`Raycaster.setFromCamera({x: 0, y: 0}, camera)` 取中心射线，屏幕坐标用 NDC，Y 向上。嵌套节点移动后，投射射线、音频监听器跟随和调试投影在查询时刷新祖先变换。移动平面、模型正面和输入方向由项目声明。

## 数据流

1. 平台层每个循环迭代取出 SDL 键盘、鼠标事件，转成 `InputEvent`。
2. 主循环把事件、ctl `input.send` 注入的事件、回放文件里该模拟帧的事件合并，序列化成 JSON 字符串，作为第 3 个参数传给 `__nova.frame(dt, frame, inputJson)`。
3. `lib/nova/input.ts` 解析后维护 `isDown / wasPressed / wasReleased / mouse`、手柄状态和动作映射，并触发 `onEvent` 回调。
4. `record-input=<文件>` 时，`Recorder` 记下脚本实际看到的事件，格式与回放文件相同。

## 接口（`nova/input/replay.h`）

- `TimedEvent`、`ReplayCheck`、`Replay`：回放文件的内存表示（`version`、`seed`、`events`、`checks`）。
- `loadReplay(path)`：读取并校验，格式错误返回 NV-IO-0001 / NV-CTL-0002。
- `parseEvents(json)` / `toJson(events)`：ctl 与脚本之间的事件序列化。
- `Recorder`：按模拟帧累积事件，退出时写文件。

## 约定

- 帧号是**模拟帧**（暂停时不前进），从 1 开始。
- 键名使用 SDL 键名，不区分大小写。查询与动作支持 `Enter`/`Return`、`Esc`/`Escape` 别名。`Shift`、`Ctrl`/`Control`、`Alt` 聚合左右键，组首次按下产生 pressed，最后一侧松开产生 released。同帧完整按下再松开可同时产生两个边沿。`Left Shift` 等精确名称仍区分左右。录制和监听保留原始事件名称，拼写错误的未知名称仍返回 false，尚无未知键诊断。
- 回放的 `checks` 在该帧脚本回调之后求值，失败时退出码 2。
- 手柄事件 `gamepad_button {pad?, button, down}`、`gamepad_axis {pad?, axis, value}` 和键鼠事件一样可录制、回放、由 ctl `input.send` 注入；`pad` 缺省为 0。

## 手柄、动作映射、鼠标捕获、退出（`lib/nova/input.ts`、`lib/nova/app.ts`）

```ts
import { input, onFrame, quit } from "nova";
const pad = input.gamepad(0);                 // 按连接顺序；收到第一个事件后 pad.connected 为真
pad.isDown("a"); pad.wasPressed("start"); pad.axis("leftx");   // 按钮名和轴名是 SDL 的（a b x y back guide start leftstick rightstick leftshoulder rightshoulder dpad_*；leftx lefty rightx righty lefttrigger righttrigger）
input.actions.bind("jump", ["Space", "pad:a", "mouse:1"]);    // 键名、"mouse:1..3"、"pad:<按钮>"（任意手柄）或 "pad0:<按钮>"
input.actions.bindAxis("move.x", { negative: ["A", "Left"], positive: ["D", "Right"], pad: "leftx" });
if (input.actions.pressed("jump")) { /* ... */ }              // down(名) 是按住；axis(名) 是 -1..1，按键给 -1/0/+1，手柄摇杆的值加上去再截断
input.lockMouse(true);                        // 隐藏光标、限制在窗口内，input.mouse.dx/dy 照常给相对移动；false 还给光标。无窗口运行时忽略
input.showCursor(false);                      // 只隐藏或显示光标，不捕获
onFrame(() => { if (input.actions.pressed("quit")) quit(); });  // quit()：当前帧结束后以退出码 0 结束进程
```

- 摇杆有 0.15 的死区（其外重新缩放，仍能到 1）；扳机 0..1 没有死区；上方向的值是负的（SDL 的习惯）。
- **文字输入**：SDL3 在 `SDL_StartTextInput(window)` 之前不发文本事件（也没有输入法组合）。`UI` 的文本框获得焦点时自动开关；自己的文字输入（聊天、起名）用 `input.textInput(true|false)`，之后 `input.onEvent` 收到 `{ type: "text", text }`。引擎在窗口线程调用 SDL（`Window::setTextInput`，几毫秒内生效）；脚本重载后文本输入回到关闭。关闭时键盘事件不受影响，打开时输入法组合期间的按键被输入法接管。
- 动作读的是脚本看到的事件，所以回放和 `ctl input.send` 对动作同样有效，游戏逻辑不必区分设备。
