# 可执行的视觉算子

下面是起步量纲和预算检查，不是通用默认值。参数以 [API/JSDoc](../../api/index.md) 为准，开销以目标机实测为准；V4–V8 的高级能力未默认提供。

| 算子 ID | 当前入口与常见尺度 | 开销和组合 |
|---|---|---|
| `camera` | `PerspectiveCamera` 的 `fov` 是垂直角度；简报用毫米焦距和 24 mm 传感器高度换算。常规人眼机位可从 1.65 m 起测。 | 先验证灰盒，再复用机位调色。见 [shots](../../howto/shots-and-look.md)。 |
| `terrain` | `Terrain` 高度场、坡度与材质，输入用米；山脊与谷地先做百米级轮廓，再约束局部地形。 | 看 [40-terrain](../../../examples/40-terrain)，避免在帧循环重复建块；不要把现有噪声预设称为侵蚀。 |
| `drainage` | 先在高度场上画汇水线或路缘样条，标水位与出口；水体可看 [39-ocean](../../../examples/39-ocean)。 | 当前不自动烘焙复杂河网；近处水面与表面湿润一起核对，波浪按真实米/秒。 |
| `vegetation` | `Vegetation`、`createSpecies`；间距、`minHeight`、`maxHeight` 用米。依据资产冠幅，不用内置米值代替物种标定。 | 用 [地形示例](../../../examples/40-terrain) 和 `nova bench` 看瓦片、光追代理及最大帧时。先分带再散布。 |
| `scatter` | 复用 `InstancedMesh`，为地被、石块、倒木使用不同数量级几何。 | 按静态/动态拆批，别每帧重写所有实例；对照 [44-procgen](../../../examples/44-procgen)。 |
| `materials` | `MeshStandardMaterial` 的粗糙度、金属度用 0–1，纹理颜色注明色域；厘米级污渍与毫米级微法线分开。粗糙不透明介质默认有弱世界空间细节，可设 `surfaceDetail: false` 保留严格的手工外观。 | 对比 `renderer.surfaceDetail = false` 的同机位，测像素和帧时；已有法线与粗糙度贴图优先。见 [材质示例](../../../examples/35-materials)。 |
| `architecture` | `BoxGeometry`/导入 glTF 做开间、墙厚、连贯门窗。门高可用约 2 m 锚点，具体规范由项目确定。 | 共享重复几何，按转角、楼层和朝向改变材料与模块；参考 [43-village](../../../examples/43-village)。 |
| `lighting` | `Atmosphere.setSunElevation(高度角, 方位角)` 用度。先设相机和光源单位，`DirectionalLight.shadow.contactLength` 用米。 | 阴影、体积散射和采样昂贵，先量最大主机位；[26-atmosphere](../../../examples/26-atmosphere) 与 [27-fog](../../../examples/27-fog)。 |
| `motion` | 固定 `time.delta` 和相位，用秒描述风、动画与声迹。 | 对层级与相位取录像，不逐帧创建资源；[21-animation](../../../examples/21-animation)、[45-procedural-audio](../../../examples/45-procedural-audio)。 |

回到[工作台](../README.md)或[分层施工](../procedures/README.md)。
资产入库前使用 [资产体检](asset-doctor.md) 核对用途、尺度、预算、LOD 和来源。
