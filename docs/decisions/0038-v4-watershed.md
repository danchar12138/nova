# 0038：米制地形、水文与生态数据图

| 项 | 内容 |
|---|---|
| 状态 | 实施中 |
| 日期 | 2026-12-10 |
| 阶段 | V4 |
| 依据 | [画质路线 §5 L2–L6、§9.2、§13](../roadmap-look.md) |

## 实现

- `nova world bake` 读单波段高程 TIFF 或 NumPy 二维数组。指定米制采样间距，从边界做 Priority-Flood，沿更低的填洼表面选 D8 下游，平地按洪泛顺序保证无环。雨蚀按贡献面积和坡降下切，缓坡沉积，热侵蚀用守恒的邻域通量。每个方形 `NWM1` 文件保存 22 个 float32 通道。运行时地形、河湖、植被和碎屑共享同一个坐标原点。
- 植被密度按坡度、坡向、林线、土壤、湿度、遮罩和冠层透光分层；成簇种源和林缘由密度图表达。当前放置复用 `Vegetation` 瓦片与最小间隔的抖动栅格。输出包括凋落物密度，场景还没有单独绘制凋落物实例。土壤、日照和岩性使用近似字段；冠层也尚无物种竞争或按地域标定。
- 采用现有地形颜色烘焙路径表现受地表数据图控制的湿暗、苔藓、沉积和雪线；烘焙地形不启用程序化虚拟地表着色路径。河面由局部 D8 网格生成，湖面由填洼格网生成，保留河流 UV；泡沫、跨格岸线裁剪、可见的流速和瀑布仍需完成。道路磨损和曝露度遮罩也仍不完整。
- 三种半径的落石交给 Jolt 沉降，地形碰撞来自同一张栅格。离线函数返回位姿、休眠状态，供项目写入并在运行时加载；实测场景在启动时运行函数以重复验证。碰撞使用球形代理，在陡坡或粗分辨率下变换后的视觉网格还需要目检。

## 数据与门禁

- 使用 [USGS 3DEP](https://www.usgs.gov/3d-elevation-program/about-3dep-products-services) 公有领域裸地高程，通过动态服务以同样 10 m 输出分辨率取得四个窗口。只保留请求、来源、响应哈希和统计，见 [标定数据](../look/metrics/v4-dem-statistics.json)。三窗的逐指标最小和最大值用于比较，Hood 南侧窗口独立留出检查覆盖范围。
- 比较裁掉两格边界后的坡度与平面拉普拉斯曲率的直方图及相关分位数。三窗区间没有代表整个地形类别。植被用同样空间边界、同等样本数的均匀点集做配对比例分母，并记录两坡向密度的 98% 高程和超线格数；此处是密度图抽样，未核实最终绘制点位的生态统计。
- `nova accept V4` 运行固定地貌和生态门禁、引擎截图及物理位姿核验，单独记录 B7 盲评的可用证据。样本或画面未超过门禁时保留原测量和阈值。

## 用法

```powershell
$scene = 'bench/scenes/v4-watershed'
New-Item -ItemType Directory -Force -Path "$scene/.nova"
python "$scene/make_height.py" "$scene/.nova/height.npy"
nova world bake "$scene/.nova/height.npy" --cell 10 --out "$scene/.nova/watershed.nwm" --ecology-stats
nova run $scene view=establishing
nova run $scene view=ground
```
