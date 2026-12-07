<!-- nova-third-party: row="SDL3" version="release-3.4.22" -->
# SDL3（窗口、OS 消息循环、键鼠和手柄事件）

| 项 | 内容 |
|---|---|
| 版本 | release-3.4.22（`third_party/sdl/include/SDL3/SDL_version.h`：3.4.22），提交 `4efb4a0d95e8187a77f2574d197e6843e483c5bf`（`git log -1` 显示提交日期 2026-11-30） |
| 锁定位置 | git 子模块 `third_party/sdl`（`.gitmodules`）；`third_party/VERSIONS.md` 的 SDL3 行；没有压缩包，随源码静态构建 |
| 本文依据 | `third_party/sdl/include/SDL3/{SDL_version.h,SDL_init.h,SDL_events.h,SDL_keyboard.h,SDL_mouse.h,SDL_gamepad.h,SDL_hints.h}`、`third_party/sdl/src/video/windows/SDL_windowsevents.c`、`third_party/CMakeLists.txt`（SDL 段）、`engine/platform/CMakeLists.txt`、`engine/platform/{include/nova/platform/window.h,src/window.cpp}`、`engine/app/src/{run.cpp,options.cpp}`、`lib/nova/input.ts`、`docs/architecture/{input,platform}.md`、ADR 0009 第 5 条、ADR 0018 第 8 条、ADR 0019 第 5 条、pitfalls 95 |
| 许可 | zlib |
| 引擎里的位置 | 只有 `engine/platform/src/window.cpp`（`platform::Window`）直接调用 SDL；其他模块只看 `InputEvent`、`nativeHandle()`、`width()/height()`。`engine/app/src/run.cpp` 创建窗口并每帧取事件；`lib/nova/input.ts` 在脚本侧解释事件 |

## 它在 nova 里做什么

SDL3 只负责三件事：创建窗口并给出 HWND（交换链用）、把键盘/鼠标/手柄/关闭/尺寸变化事件收集起来、鼠标捕获（相对模式）和光标显隐。**没有**使用 SDL 的渲染器、音频（用 miniaudio）、文件、定时器、`SDL_main`。无头运行（`headless=1`）不初始化 SDL 视频，也不创建窗口。

## 引擎怎么接它（调用链）

- **窗口线程**（ADR 0018 第 8 条，[platform.md](../architecture/platform.md)）：`Window::create` 起 `std::thread` 运行 `threadMain`，等窗口建好才返回。线程里依次 `SDL_InitSubSystem(SDL_INIT_VIDEO)` → `SDL_CreateWindow(title, w, h, SDL_WINDOW_RESIZABLE | SDL_WINDOW_HIGH_PIXEL_DENSITY [| SDL_WINDOW_BORDERLESS | SDL_WINDOW_FULLSCREEN])` → `SDL_InitSubSystem(SDL_INIT_GAMEPAD)`（失败不算错）→ `SDL_GetWindowProperties` 取 `SDL_PROP_WINDOW_WIN32_HWND_POINTER` → `SDL_GetWindowSizeInPixels`。失败分别返回 `NV-PLATFORM-0001`（SDL_Init）和 `NV-PLATFORM-0002`（SDL_CreateWindow），永不弹对话框。
- **消息循环**：`while (!stop_)`：先应用 `setMouseMode` 的待处理请求（`SDL_SetWindowRelativeMouseMode`、`SDL_ShowCursor/HideCursor`），再 `SDL_WaitEventTimeout(&event, 5)`，有事件就 `handleEvent` 并 `SDL_PollEvent` 抽干。所有 SDL 窗口调用（尺寸查询、销毁）都在这条线程；析构时设 `stop_`、`join`，然后关手柄、`SDL_DestroyWindow`、`SDL_QuitSubSystem`。
- **事件翻译**（`handleEvent`，写入加锁队列 `input_`）：`SDL_EVENT_QUIT`/`WINDOW_CLOSE_REQUESTED` → `closeRequested_`；`WINDOW_PIXEL_SIZE_CHANGED` → 缓存像素尺寸（原子）并置 `resized_`；`KEY_DOWN/UP`（跳过 `repeat`）→ `Key`，名字用 `SDL_GetKeyName(event.key.key)`；`MOUSE_MOTION` → `MouseMove{x,y,dx,dy}`；`MOUSE_BUTTON_*` → `MouseButton`（1 左、2 中、3 右）；`MOUSE_WHEEL` → `Wheel`；`TEXT_INPUT` → `Text`；`GAMEPAD_ADDED/REMOVED` → 打开/关闭手柄；`GAMEPAD_BUTTON_*`、`GAMEPAD_AXIS_MOTION` → `GamepadButton/GamepadAxis`（名字 `SDL_GetGamepadStringForButton/Axis`，轴值 `<0` 除以 32768、否则除以 32767，范围 -1..1）。
- **游戏线程**：`run.cpp` 每个循环迭代调 `window->pumpEvents()`（只返回“没有收到关闭请求”）、`window->drainInput()`（取走队列）、`takeMouseRequest` → `setMouseMode(relative, visible)`、`consumeResized()` + `width()/height()` 重建交换链。游戏线程不碰 SDL 窗口函数。
- 脚本侧：`lib/nova/input.ts` 把 JSON 事件解析成 `isDown/wasPressed/mouse/gamepad/actions`；摇杆死区 `STICK_DEAD_ZONE = 0.15`（见 [input.md](../architecture/input.md)）。

## 开关与参数（nova.json / 命令行 / CMake 选项 / 宏）

| 名称 | 默认 | 效果 |
|---|---|---|
| `headless=1` | 0 | 不创建窗口，不初始化 SDL；`input.lockMouse` 等被忽略 |
| `res=WxH`、`window=windowed|borderless|fullscreen` | 1280x720、windowed | 窗口大小和模式；`nova.json` 的 `window` 段（`mode` 等）同义 |
| `vsync=0|1` | 见 options | 交换链呈现间隔，与 SDL 无关 |
| `inject=sdl-error`（仅 Debug/Dev） | 无 | 调用 `Window::provokeSdlError`（`SDL_SetWindowFullscreen(nullptr, true)`），验收 P1-4 用它检查“SDL 错误写日志、非零退出、不弹窗” |
| CMake `SDL_SHARED=OFF`、`SDL_STATIC=ON`、`SDL_TESTS=OFF`、`SDL_INSTALL=OFF` | 强制 | 静态链接 `SDL3::SDL3-static`（`engine/platform`，PRIVATE）；其余 SDL 选项保持默认（含 HIDAPI、XInput，Windows 手柄走 SDL 默认驱动选择） |
| SDL hint | 全部不设 | `grep SDL_SetHint` 在引擎里无结果；可用的相关 hint：`SDL_HINT_WINDOWS_ENABLE_MESSAGELOOP`（默认 1，在 `SDL_PumpEvents` 里跑消息循环）、`SDL_HINT_MOUSE_RELATIVE_MODE_CENTER`（默认 1：相对模式把鼠标锁在窗口中心）、`SDL_HINT_JOYSTICK_ALLOW_BACKGROUND_EVENTS`（默认关：窗口在后台时不给手柄事件）。是否需要改：未验证 |
| 文本输入 | 按需开启 | `Window::setTextInput` → 窗口线程 `SDL_StartTextInput/StopTextInput`；`UI` 文本框有焦点时自动开，`input.textInput()` 手动开。已在 Windows 真实窗口验证（窗口线程调用有效，虽然头文件称“主线程”） |

## 关键 API 速查

- `SDL_InitSubSystem(SDL_INIT_VIDEO | SDL_INIT_GAMEPAD)`、`SDL_QuitSubSystem`：`SDL_init.h`（`INIT_GAMEPAD` 隐含 `INIT_JOYSTICK`；`INIT_VIDEO` 隐含事件子系统，头文件注明“应在主线程初始化”）。
- `SDL_CreateWindow`、`SDL_GetWindowProperties` + `SDL_PROP_WINDOW_WIN32_HWND_POINTER`、`SDL_GetWindowSizeInPixels`、`SDL_DestroyWindow`：`window.cpp`。
- `SDL_WaitEventTimeout`、`SDL_PollEvent`：`SDL_events.h`；文档要求“只能在初始化了视频子系统的线程里调用”——这正是窗口线程自己 `SDL_InitSubSystem` 的原因。
- `SDL_SetWindowRelativeMouseMode`、`SDL_ShowCursor`、`SDL_HideCursor`：`SDL_mouse.h`。
- `SDL_OpenGamepad/CloseGamepad/GetGamepadID`、`SDL_GetGamepadStringForButton/Axis`：`SDL_gamepad.h`。
- `SDL_GetKeyName`：返回按键码（随键盘布局变化）的名字，脚本里的 `"Space"`、`"Left Shift"`、`"W"` 都是它的输出；回放文件里用同样的名字，不区分大小写。

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 办法 |
|---|---|---|
| 游戏线程偶发一帧卡约 120 ms，渲染线程每帧只用 2–4 ms | 机器上装了会挂钩窗口消息的软件（Nahimic/A-Volute 的 `AudioDevProps2.dll` 注入、覆盖层、录屏）；`PeekMessage` 在 USER32 钩子回调里睡眠（ADR 0018 第 8 条、pitfalls 95）。SDL 的 `WIN_PumpEvents`（`SDL_windowsevents.c`）里 `PeekMessage(&msg, NULL, 0, 0, PM_REMOVE)` 就是被卡住的调用 | 消息循环必须留在窗口线程，游戏线程不调用 SDL 窗口函数；排查办法：在 `SDL_PollEvent` 前后计时，卡住时对游戏线程做一次栈采样（挂起线程、`StackWalk64`）。不要靠调阈值掩盖 |
| 在游戏线程调用 `SDL_SetWindowFullscreen`、`SDL_GetWindowSize` 之类出错或卡顿 | 这些窗口调用必须在创建窗口的线程（pitfalls 95） | 加到窗口线程的待处理请求里（参考 `setMouseMode` 的 `mouseDirty_` 模式） |
| `NV-PLATFORM-0001/0002` | SDL 初始化或建窗口失败（无显示器、远程会话） | 日志里有 SDL 错误文本；脚本/验收里用 `headless=1` |
| 手柄 `connected` 一直是 false | `pad.connected` 在收到第一个事件后才为真；Windows 上手柄可能在启动之后才出现（`SDL_gamepad.h` 文档） | 按一次键；游戏要支持热插拔；`input.gamepad(i)` 按连接顺序编号，拔掉的位置保留（`pad = nullptr`），不重新排号 |
| 鼠标捕获后 `dx/dy` 不动或光标仍可见 | 无窗口运行（`headless`）时忽略；或请求还没被窗口线程应用（最多几毫秒） | 窗口模式下 `input.lockMouse(true)`；`showCursor(bool)` 只显隐不捕获 |
| `ctl input.send` 能输入文字，真键盘却没有文字事件 | 引擎没有调用 `SDL_StartTextInput`，SDL3 默认不发 `SDL_EVENT_TEXT_INPUT`（`SDL_keyboard.h`：“Text input events are not received by default”）（ADR 0009 第 5 条） | 已修复：现在按需调用 `SDL_StartTextInput(window)`。若仍没有文字：确认文本框有焦点（`ui.wantsTextInput`）或调用了 `input.textInput(true)`；用 `PostMessage(WM_CHAR)` 伪造的字符不会被 SDL3 接受，测试要用 `SendInput` 的 Unicode 按键 |
| 按键名在不同键盘布局上不一样 | 用的是 `SDL_GetKeyName(key)`（按键码），不是扫描码 | 游戏里用动作映射（`input.actions.bind`），不要硬编码字母；默认 WASD 在 AZERTY 上会变位置 |
| 窗口缩放后画面一帧黑或尺寸错 | `SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED` 更新缓存尺寸并置 `resized_`，游戏线程在下一次 `consumeResized()` 才重建交换链 | 保持游戏线程每帧检查 `consumeResized()`；`width()/height()` 是像素尺寸（`HIGH_PIXEL_DENSITY`） |

## 排查清单（窗口和输入问题）

1. 先区分是哪条线程卡：`nova bench <项目> windowed=1` 报告 `frame_ms.p99/max`（墙钟帧间隔）和 `game_ms`（游戏线程每帧耗时）；渲染线程耗时正常而 `frame_ms.max` 突刺，说明卡在游戏线程或窗口线程之外的等待上。
2. 怀疑消息循环被第三方软件拖慢时，在 `Window::threadMain` 的 `SDL_PollEvent` 前后计时（窗口线程现在自己承担这个停顿，不会再传到游戏线程，所以这只是诊断，不是修复）。
3. 输入事件是否到达脚本：`nova run <项目> record-input=<文件>` 记下脚本实际看到的事件（`docs/architecture/input.md`），再对照回放文件格式 `gamepad_button`、`gamepad_axis`、`mouse_move`；真设备问题和脚本问题可以这样分开。
4. 没有窗口的环境（CI、管道输出）一律 `headless=1`；`nova run` 不带它会开窗口，管道输出时会挂起（pitfalls 52）。

## 版本相关事实

- 3.4.22：`SDL_StartTextInput` 的文档写明默认不收文本事件，并且“只应在主线程调用”；`SDL_WaitEventTimeout`/`SDL_PollEvent` 只能在初始化视频子系统的线程里调用；`SDL_INIT_VIDEO` 应该在主线程初始化。nova 把它们全放在非主线程的窗口线程上，在 Windows 上实测正常（验收 P15 的 B7/显存预算场景），但这与头文件的“主线程”建议不一致，在其他平台上不保证。
- 手柄：`SDL_GetGamepadStringForButton` 给出的名字是 `a b x y back guide start leftstick rightstick leftshoulder rightshoulder dpad_up/down/left/right ...`，轴名 `leftx lefty rightx righty lefttrigger righttrigger`；扳机值 0..1，摇杆 -1..1，上方向为负（SDL 习惯）。
- 相对鼠标模式在本版本默认把鼠标限制在窗口中心（`SDL_HINT_MOUSE_RELATIVE_MODE_CENTER` 默认 1）。
- `SDL_EVENT_GAMEPAD_ADDED` 在 Windows 上可能在启动之后才到来（`SDL_gamepad.h` 的热插拔说明）；启动时已插着的手柄是否也会收到 ADDED：未验证。
- SDL 的 Windows 消息循环入口是 `WIN_PumpEvents`（`src/video/windows/SDL_windowsevents.c`）；`SDL_HINT_WINDOWS_ENABLE_MESSAGELOOP=0` 可以让 SDL 不跑它，nova 没用。
- 引擎没有使用 `SDL_Quit`（用 `SDL_QuitSubSystem`）、`SDL_main`，也没有设置任何 SDL hint。

## 升级检查清单

1. `git -C third_party/sdl fetch --tags && git checkout <新标签>`，提交子模块指针；同步 `third_party/VERSIONS.md` 的 SDL3 行（版本、提交哈希）、本文 marker 与“版本”行、提交日期。
2. 核对 `SDL_version.h` 的 `SDL_MAJOR/MINOR/MICRO_VERSION`。重新读 `SDL_keyboard.h`（文本输入线程要求）、`SDL_events.h`（`SDL_WaitEventTimeout` 线程要求）、`SDL_hints.h`（默认值是否变了：相对鼠标、后台手柄事件、消息循环）。
3. 编译 `engine/platform`（`/W4 /WX`，SDL 事件结构体字段改名会直接报错）；检查 `SDL_EVENT_*` 枚举、`SDL_GetKeyName`、`SDL_SetWindowRelativeMouseMode` 签名。
4. 验收：`nova accept P1`（窗口、`inject=sdl-error`、无对话框）、`nova test`、在装有钩子类软件的机器上跑 B7（最长帧 ≤ 33 ms）确认窗口线程仍然隔离消息循环卡顿（ADR 0018 第 8 条）；手柄、鼠标捕获用 `examples/` 或 `demos/` 实机各试一次（手柄/鼠标捕获没有自动化验收：未验证）。
5. 写 ADR（升级依赖必须）；若新版本改变了线程要求，同步更新 `window.h` 顶部注释、`docs/architecture/platform.md` 和 pitfalls 95。
