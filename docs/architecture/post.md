# 后处理与输出变换

公共实现位于 `lib/nova/render/post/`，映射与合成着色器为 `lib/shaders/nova/tonemap.slang` 和 `uicomposite.slang`。项目按需组成效果栈，参数与顺序见各 `PostEffect` 的 JSDoc。

效果通过 `PostContext` 获取线性深度、帧数据、曝光和池化纹理。每次 acquire 必须对应 release，持有资源需在 dispose 释放。效果不能在缺资源时偷偷替换为另一算法，也不能吞掉明确请求。

## 曝光与映射

曝光乘数、显式物理相机曝光和可选自动曝光在色调映射之前处理。大气不再提供昼夜曝光编排。项目可自行给出曝光轨迹。

`Renderer.toneMapping` 接受支持的数字常量，配置与 ctl 接受 none、linear、reinhard、cineon、aces、aces2、agx、neutral。未知数字、错误拼写与继承属性名称均报错，当前状态保持。Reinhard 为逐通道 x/(1+x)，Cineon 的结果先转为显示线性，公共输出阶段只施加一次传递函数。ACES 为 Hill 拟合，ACES2 为仓库的 JMh 风格变换，命名不构成独立标准认证。

## 输出与证据

SDR 经映射、sRGB 传递与量化扰动。scRGB 使用线性 Rec.709，1 对应 80 nits。PQ 使用 BT.2020 与 ST.2084。纸白与峰值以 nits 输入，非线性算子的 HDR 肩部向显示峰值延伸。none 和 linear 在 HDR 传递场景值。

UI 独立合成，白色对应纸白。普通录像是 SDR，HDR 序列需相应编码工具。显示侧 EXR 含曝光和映射，定量辐亮度使用 `readRadiance`。

回归见 `tests/projects/lib-tests/tests/hdr.test.ts` 和 `tests/projects/render/tests/exact-graphics.test.ts`。GPU 回读必须使用 rowPitch 遍历有效像素，填充字节不参与断言。真实 HDR 面板仍需独立观感验证。
