# 输入事件、录制与回放

模块：`engine/input`（层级 9）。输入来源在 `engine/platform`（`Window::drainInput()` 把 SDL 事件转成 `InputEvent`），脚本侧在 `lib/nova/input.ts`。回放文件格式、ctl 注入、确定性模式的完整说明见 [ctl.md](ctl.md)。

## 数据流

1. 平台层每个循环迭代取出 SDL 键盘、鼠标事件，转成 `InputEvent`。
2. 主循环把事件、ctl `input.send` 注入的事件、回放文件里该模拟帧的事件合并，序列化成 JSON 字符串，作为第 3 个参数传给 `__nova.frame(dt, frame, inputJson)`。
3. `lib/nova/input.ts` 解析后维护 `isDown / wasPressed / wasReleased / mouse`，并触发 `onEvent` 回调。
4. `record-input=<文件>` 时，`Recorder` 记下脚本实际看到的事件，格式与回放文件相同。

## 接口（`nova/input/replay.h`）

- `TimedEvent`、`ReplayCheck`、`Replay`：回放文件的内存表示（`version`、`seed`、`events`、`checks`）。
- `loadReplay(path)`：读取并校验，格式错误返回 NV-IO-0001 / NV-CTL-0002。
- `parseEvents(json)` / `toJson(events)`：ctl 与脚本之间的事件序列化。
- `Recorder`：按模拟帧累积事件，退出时写文件。

## 约定

- 帧号是**模拟帧**（暂停时不前进），从 1 开始。
- 键名使用 SDL 键名，不区分大小写。
- 回放的 `checks` 在该帧脚本回调之后求值，失败时退出码 2。
- 手柄和动作映射在 P6 加入。
