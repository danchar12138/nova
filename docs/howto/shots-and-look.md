# 标准机位与画质测量

需要已构建的 nova 和 Python 的 NumPy、Pillow（`python -m pip install numpy Pillow`）。从仓库根目录执行：

```powershell
.\nova.cmd shots bench/scenes/v1-look --res 640x360
.\nova.cmd look <截图批次目录>/shots.json --ref <本地SDR照片> --out look.json --table look.md
```

## 机位约定

默认 `nova brief <项目> "用户原话"` 保存开放 v2 简报，不补领域、地域、配色、机位或 FPS。模型假设、能力调查和执行证据分开填写，`--check` 只验证结构。需要截图时自行实现 `shots[].view` 并填写 v2 机位，`id`、`view`、非空 `role` 必填，`frame` 可选。空机位仅是草稿，配色和参考图可选。

显式 `--guidance domains` 或 `--domain` 才选择旧领域编译器，生成 v1 并承担它的尺度、配色与构图假设。下文版本 1 的标准七机位仅适用于这种选择。覆盖已有简报需 `--force`。当前范围见 [唯一计划](../roadmap-look.md)。

在项目里放 `shots.json`，或使用 `--plan` 指定外部清单。可从 [V1 场景清单](../../bench/scenes/v1-look/shots.json) 和 [机位代码](../../bench/scenes/v1-look/src/main.ts) 起步。版本 1 固定角色：两个 `hero`，以及 `establishing`、`eye-level`、`detail`、`backlit`、`alternate-light`。每项含 `id`、`role`、`view`，可声明 `frame`（从 1 开始，默认 30）。项目用 `renderConfig.view` 实现机位和光照；不要在拍摄模式中修改渲染模式或动态分辨率。单镜头开发用 `--only <id>`；验收保留完整清单。可选标注：

- `subject: [left,top,right,bottom]`：亮度主体包围框，其余画面作为背景。
- `vertical_fov_deg` 和 `scale_checks: [{"name":"锚点","pick":[x,y],"expected_m":2.8}]`：在可见实例上选点，估计其投影高度。使用近水平透视相机、完整可见且直立的物体。
- `depth_edges_m`：至少四个递增的轴向深度边界。未给时用可见深度范围的对数分桶，少于三个有效桶则不计算该项。

结果 JSON 的 `manifest` 指向不可变的批次清单，默认位于 `.nova/look-shots/batch-*/`。`beauty` 和 `clay` 支持 `--mode raster|hybrid|pt`，诊断统一为全分辨率光栅；建议用光栅成片与诊断数据精确配对。`--reference-spp N` 为静态场景额外出累积图（DXR 1.1，帧号至少 2），它不是电影或动画模式。不要提交截图、拼图、报告产物或下载的照片。`--out <目录>` 可以把批次生成在仓库外。

默认诊断含法线、粗糙度、AO、实例伪彩和 `instance-density.png`（每 32×32 像素块的不同可见实例数，0 黑、16 以上为最热，不是世界空间密度）。`look-depth-ao`、`look-instance` 和 `look-material` 是数据 PNG，不用图片编辑器重存或缩放。几何证据只覆盖光栅可见度缓冲：透明前向物体不在内，虚拟几何簇不作为普通实例计数。换模式会改变部分可见性，此时诊断仅作参考。

## 读报告

| 项 | 怎么读 |
|---|---|
| 频谱、细节 | 长边统一到 512 像素，按显示域亮度计算。FFT 半径环平均幅度的对数拟合斜率附拟合度，1/4/12 像素尺度用块平均后的梯度 RMS。对照灰模和最低能量区域，不靠加噪声刷分。 |
| 平铺与克隆 | 3×3 块内高通自相关、重叠区域块匹配和位移；有实例 ID 时再按长宽比和轮廓 IoU 查近似克隆，标记圆锥状的候选对，返回两处坐标。 |
| 材质、空气透视 | 按材质 ID 给亮度和色差熵；不是反照率真值。对齐深度桶中比较亮度 P90−P10 和 HSV 饱和度中位数，报告单调性与近远差，不把材质差异直接归因于雾。 |
| 明暗、色彩、曝光 | 暗中亮占比、主体框与背景的亮度中位数差；Lab 聚类，可用 `--brief` 读 `palette`（`#RRGGBB` 数组）并报告加权最近 ΔE76。SDR 黑白端点与单通道高端截断分开。 |
| 尺度、接触 | 实例包围框高乘中位深度除焦距；接触是在同一接收面、相近深度上比较底部与侧边的 AO 和亮度，后者仅是阴影代用量。 |
| 运动 | `--frames <nova record 输出目录> --fps <实际帧率>` 测一个镜头的连续 PNG，至少 16 帧，推荐固定相机、数秒。局部块匹配的向量时间频谱给出低中高频带能量、频率分辨率和可信跟踪覆盖率。 |

`--ref` 只比共同统计，差值为测试减参考，比率分母为零时输出 `null`。同网格位置的细节差距不是相同物体，不做像素相似。自评表中的 `box` 以左上为原点，顺序左、上、右、下，坐标范围 0..1。`unavailable` 不是通过：单张照片没有深度、材质、接触或运动证据。

## 标定与门禁

`--cohort north-american-nature-sdr` 启用 [V1 标定](../look/metrics/v1-photo-statistics.json)；`--strict` 有超限或缺失的标定指标时退出 3（不启用严格模式仍保留全部发现）。当前样本只覆盖一部分户外自然场景，参考数据并非评分真值，不用于其他场景通用门禁。来源及公开授权见 [照片清单](../look/metrics/v1-photo-sources.json) 和 [NPS 使用条款](https://www.nps.gov/aboutus/disclaimer.htm)。用清单中的地址下载原字节至仓库外，文件名为 `<id>.image`，可用 `python -m tools.nova_tools.look_calibrate <外部目录> --out <统计 JSON>` 重建；发布前核对 SHA-256。

完整验收只在提交后运行：`git checkout -- docs/acceptance`，再单实例 `nova accept V1`。原 AI 实测的外部机位清单可通过 `--look-ai-baseline <shots.json>` 提供，必须保留所有标准机位；诊断坏例或单张黄金图不能替代原样本。
