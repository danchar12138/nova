# Nova 引擎指南

本指南只帮助你开始全新创作，不规定作品、风格、玩法或技术路线；需求和审美来自用户。其余帮助在代码、类型、命令、诊断与真实运行结果中按需出现。

## 先确认使用 Nova

- Windows 入口为仓库根目录 `nova.cmd`；维护副本可运行 `python tools/nova.py`。优先使用平台提供的干净工作区；`nova workspace <新目录>` 建独立副本和空项目，`nova new <目录>` 建空项目。workspace 不是 OS 权限沙箱；不要覆盖已有非空用户目录。
- 查看项目 `nova.json`、`tsconfig.json`、`src/main.ts`，确认版本、目标入口和活动进程。先对照用户原话，不复制旧项目，不把历史作品或引擎仓库当作示例。

## 快速得到真实反馈

1. 保留原始要求与限制，查实际入口、分辨率、设备和资源；未知处标未知。
2. 空入口只实现一项最小的任务可见结果，运行真实项目。编译成功不代表脚本加载，启动成功不代表帧推进或渲染提交。自定义 GPU 管线须经项目自己的路径生成输出。
3. 立即检查实际结果和项目自定的读回/断言。清屏、未提交、遮挡或资源未就绪时先定位，不继续堆功能。
4. 反复执行“最小修改 → 快速检查/运行 → 观察输出 → 对照用户原话”。从当前类型和诊断查接口，不猜 API，不因局部错误重写整套项目。

## 就地发现和接管

- 以当前 `nova` 导入、TypeScript 签名、重载、JSDoc、单位与诊断为准。`nova api Renderer.render` 精确查找，`nova api search words` 按词查询，`nova docs NV-…` 查看实际错误定义。命令参数先看对应 CLI 帮助。
- 从 `nova` 导入引擎能力；其他库由项目提供，不替换成引擎子集。可直接编写 Slang、GPU pass、材质和完整管线；检查其实际执行路径。项目对自动调度和资源层的显式接管优先。
- `script.entry` 是本次选择的入口，`entry_source` 区分默认、配置、覆盖或归档；覆盖时 `configured_entry` 保留原入口。有声录制的临时包装脚本不应拿来重跑。结合 `loads` 与 `faulted` 判断加载与故障，不能仅凭路径断言运行成功。
- `display.present` 报告实际 blit 的源/目标尺寸和缩放。`sdr`、`hdr` 分别保留最后有效 blit 的 `source_id`、`source_name` 和 `trace`，从最终纹理反查同包最近写入和直接绑定的输入纹理（`inputs` 是从 0 开始的步骤索引，最多 12 步、2048 次命令检查，`trace_truncated` 表示截断）。`unresolved` 不推断历史；`native-output` 仅沿处理器明确报告的输出和输入追踪，失败或方向未知时停止。`display.output.native` 按名称统计请求与实际调用（`handled = returned_ok + failed + unknown`）；`missing_handler`、`missing_texture` 未进入回调。首个异常附帧号和错误码，超过 32 个名称的未列请求另计。回调正常返回不证明算法生效或 GPU 完成。截图、自动截图或启用 GPU 验证时，`content.samples` 比较原生处理器声明输出的前后有效纹理字节（全程最多 8 对、含行对齐 128 MiB）。`changed` / `unchanged` 只表示字节差异，不证明算法或实屏效果；`pending`、`readback_failed`、`callback_failed` 不能判定。`unsupported` / `not_sampled` 分计不支持及超预算的输出；普通运行不探测。绑定和调度不证明着色器分支或像素覆盖。`display.upscaler` 是配置值，不保证自定义 GPU `present()` 使用该重建算法。 `display.output` 统计成功返回的非暂停渲染帧。`first_blit` 是首次含项目呈现命令的帧及其返回时距进程启动的毫秒数，`first_swapchain_blit` 只计匹配窗口目标的帧；空值表示未观察到。`last` 按帧列绘制、计算、纹理清屏、原生调用和呈现次数，不能证明实际显示或内容有效。`display.output.capture` 只统计本次 `shots` 或录制实际读回的 SDR PNG；`first_sdr_blit` 和 `first_without_sdr_blit` 是模拟帧号，不是图片序号。`hdr_only_frames` 表示只有 HDR 提交，不能当作 SDR 视频内容。

## 观察与验收

- 日志、类型检查、构建、帧数和回放通过只证明各自工程事实。报告请求值/生效值、设备、分辨率、帧时长、资源成本和未覆盖范围。
- 用 Nova 内部截图看真实构图与内容，再连续检查运动和关键交互。单张图不能代表完整玩法。
- `nova record` 默认保存 PNG 序列、联系图和无声 MP4。`media.video_timing_checked` 表示已解码核对帧数及逐帧时间戳（相对首帧允许 1 ms 误差）；仅有 FFmpeg、缺少原生校验器的静音录像标为未核对。`audio=auto` 在同一次运行中有 AudioSystem 就离线混音、保留 WAV 并嵌入 AAC，没有则明确报告 `no-mixer`。`audio=1` 或 `audio-checks` 要求存在混音器，`audio=0` 明确静音。混音要求 60 Hz、默认速度和项目入口。`mix_signal` 报告离线混音；完整有声录制还对照 WAV 量化后的 `pcm_signal` 与成片 `decoded_signal`，非零 WAV 变成全静音会拒绝发布。`audio_windows` 逐声道检查 WAV 绝对峰值 ≥256（PCM16）的帧：以对应视频帧时间戳加半帧为中心，±50 ms 内无非零解码块则拒绝发布，`first_missing` 标出首个帧号和声道。背景声可能掩盖事件缺失，不证明逐事件同步。默认漏录播放时可用返回的 `audio_recording_args` 重录；解码、采样率/声道和时长差是文件证据，不代表听过或声音正确。`probe=START:END:STEP` 只采 PNG 到独立目录，不编码视频、不覆盖完整录像。没有真正连续看完、听音或操作，就明确写未观察。 编码失败按 `retry_args` 执行 `nova record 项目 retry=目录名`，直接复用失败目录中的帧与可选音轨，将 MP4 写回该目录，不重跑模拟或重新判定回放。
- 工程断言由项目按需求定义；通过只表示对应范围。不存在通用审美分数或玩法门槛。工作模型自审与独立外评分开，未知、失败、未观察不得写成通过。

修改引擎本身时遵循 `AGENTS.md` 和唯一开发路线；不要把维护约束复制进游戏或让游戏模型加载维护路线。
