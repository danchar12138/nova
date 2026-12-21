# ADR 0153：让模型查到真实渲染路径，让发行声明可验证

2026-12-21，采纳，v3.37.0。对应[唯一计划 §4](../roadmap-look.md#4-唯一开发顺序)。

## 决策与边界

丛林越野与魂系地牢暴露了中文路径、运行退出状态、画质可见性和发行覆盖问题。两者都用 raster + TAA，但实际阴影、反射路径不同。它们是诊断输入，不是内容起点、独立委托或盲评样本。只测试仓库外副本，不替项目改造玩法、风格或素材。

- Windows 主程序和测试程序显式启用 UTF-8 进程代码页。esbuild 的源 URL 转本地路径时解码一次。`tools/verify_script_startup.py --output <新目录>` 复验中文路径、异常和恢复。
- 发行、有限帧、截图、回放、模拟和非监听执行失败时退出 1；入口或未恢复回调异常是 `script-error`，不再能被当成成功。Promise 以微任务检查点后仍无处理者为准。持续热更新（含无头 ctl）允许保存恢复，`lastCallbackFailure` 保留最近一次回调错误；修好后退出可为 0。没有呈现帧或脚本故障时 `graphics` 可为 null，不能推断画质。
- `nova capabilities [主题]` 是部分公共入口和源码索引，不是设备探测、推荐或白名单。使用 `nova doctor` 查环境。运行中用 `nova inspect graphics <项目>`、`nova inspect scene <项目> offset=0 limit=100`（1–500），沿用 `ctl graphics.get`、`ctl scene.render`。同一游戏的控制管道按客户端串行使用，持有连接时直接调用对应方法。看成本用 `ctl graph.get`、`ctl perf.get`。
- `Renderer.graphicsSnapshot()` 记录上次图执行后的配置与提交量；退出摘要取最后提交呈现的渲染器。`requestedMode` 是启动请求，`mode` 是该帧路径；`quality` 是重建质量，不是整机画质档。`rayTracedShadows` 指太阳，雾的太阳和局部射线分开列出；不适用的开关为 null。实例和 drawCalls 是引擎提交统计，不是硬件计数。控制接口不是 GPU 完成证明，仍要核对退出状态、验证层和截图。
- `sceneSnapshot()` 给出上次打包的 Mesh 列表、实例区间、材质限制、源属性、贴图槽及射线资格，不是假定最终像素可见。`await renderer.inspectPixel(x, y)` 在绘制之后按内部渲染像素读取可玩模式的不透明可见性；异步整缓冲读回，保持帧循环，仅用于诊断。虚拟几何返回原始标识；透明、后处理、UI 和 reference 不作为普通命中报告。

## 发行契约

`nova.json` 可选字段，以下仅展示格式，不指定项目必须支持的档位：

```json
{
  "render": {"mode": "raster"},
  "graphics": {"modes": ["raster", "pt"]},
  "package": {"runtime": []}
}
```

- `graphics.modes` 非空、不重复，须包含 `render.mode`（省略时 raster）。允许 raster、hybrid、pt、reference。显式声明时，`nova package <项目>` 为默认和其他模式各启动一次录制，不覆盖 `package.record` 或交付回放。无编译器干净副本**必须**按模式通过截图、预热、无新增编译、无故障及实际模式核对；`--no-record` 不免验证。未打包模式从命令行或 TS 切换均报错。看包外 `<名称>.package.json` 的 `graphics`、`recording`、`verify.modes` 和 `verification_status`；失败输出不能分发。
- 没有声明模式的旧项目保留原有录制行为，不追认全模式支持。`package.runtime` 省略保留原有 Streamline 和 FSR；可选 `streamline`、`fsr` 或 `[]`。被移除的后端不能再请求。检查声明与真实执行，不按设备替换档位。验证覆盖实际运行过的路径，不保证未来所有交互、相机、着色器和驱动；为延迟出现的功能补项目录制与回放。需要交互窗口的厂商功能仍需实机专项，不能用无头测试冒充。

## 公共表达而非预制

- 叶片复用原有材质记录和编译期变体。可玩不透明主表面太阳和理想点光使用双面漫反射／透射，线性逐通道 `T ≤ 1 − R`，背光阴影从受光侧发射；共用路径追踪命中分支。保留项目 `receiveShadow` 语义。有限面光、透明前向、间接照明与 reference 不保证等价。
- `Vegetation` 按映射同步近景风动实例与光追代理，停风保留项目自己的静态形变；不生成植物。`Ocean.disturb(x,z,amplitude,width,speed,lifetime)` 单位 m、m/s、s，在已有折射、吸收表面叠加最多 16 个局部环形波，编译期变体，未修改 FFT 光子焦散或物理。`Ocean.wetnessAt(y,dryHeight)` 是平均水位遮罩，由项目决定接收物与材质响应，不等于泥水模拟。
- `Animator.onMarker` 按活动层报告跨过时间点的次数（反向为负），一次更新多圈合并，在求姿后通知。`socketPosition` 从局部挂点变换至世界坐标。`Physics.sweepPath` 用相邻采样点做连续球扫掠，返回首击和段内位置；`limitCamera` 从无穿透支点约束相机。旋转轨迹应在固定子步采样；不是任意体积的精确 CCD。可把挂点、标记和命中记录进项目回放，用 `DebugView`、`ctl` 核对时间与位置。无固定动作库、战斗判定、镜头控制器或参考画面。
