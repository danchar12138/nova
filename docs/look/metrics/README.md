# 指标与证据

[取证指南](../../howto/shots-and-look.md) 说明格式、单位和适用条件。先选机位与局部，后读阈值；不要用合成噪声补分，不把灰模当真实照片比。

| 证据 | 找什么 | 下一步 |
|---|---|---|
| 频谱和细节三尺度 | 空白或噪声从哪个频段、哪个区进入 | `nova explain spectrum_slope`、`nova explain detail_4px_p20` |
| 重复和克隆 | 纹理周期或几何轮廓，以及成片/灰模差异 | `nova explain repeat_score`、`nova explain cone_like_clone` |
| 材质熵、接触、尺度 | 近景同材质的结构差异、接收面稳定、投影尺寸 | `nova explain material_entropy` / `contact` / `scale` |
| 空气透视 | 同类表面按深度比较近远；避免不同材质冒充大气差 | `nova explain air_contrast` |
| 明暗、色彩与曝光 | 建立画面的注意力分配，检查端点和过饱和 | `nova explain luma_structure` / `palette` / `white_clip` |
| 运动 | 至少数秒、固定机位的光流频带和覆盖 | `nova explain motion` |

[V1 照片阈值](v1-photo-statistics.json) 来自 [公开语料](v1-photo-sources.json)，只用于描述户外自然的局部样本；未标定项不能从这里外推。室内、城市先做同机位比较和目检。更多修法见 [失败索引](../failures/README.md)。
