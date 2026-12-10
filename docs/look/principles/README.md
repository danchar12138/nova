# 真实感的五个观察点

每点先核对画面证据，再决定要改设置还是内容。下表的练习用已有 nova 场景渲染；示例之间不是控制实验，最终仍要看同场、同机位、同曝光的修改前后。只保存本机产物。

| 原理 | 反例里看哪里 | 正例里看哪里 |
|---|---|---|
| 因果一致 | `v1-look` 的建立机位：树按格点排，不随坡脚、道路或湿边变化。 | `examples/43-village`：比较屋、路径、田块的功能关系及其边界。 |
| 多尺度细节 | `v1-look` 的 `tiles`：重复波形承担大部分地表信息。 | `examples/50-virtual-textures`：近处和远处检查同一表面尺寸的细节连续性。 |
| 不完美与变化 | `v1-look` 主机位：同形树冠重复；平铺即使色彩变暗仍是一种纹样。 | `examples/44-procgen`：比较程序化表面上的不同区域，观察变化是不是在主尺度以上。 |
| 光与空气 | `v1-look` 的逆光机位：检查贴地处和远处物体是否还可辨。 | `examples/26-atmosphere`：比较天空方向、阴影和远景层次随时间改变。 |
| 镜头与构图 | `v1-look` 的地面特写：不适合作主镜头，画面没有前中远。 | `examples/43-village`：找前景引导线、主物与背景的分组；切灰模检验。 |

```powershell
nova shots bench/scenes/v1-look --only tiles --only wide --only path --only backlit
nova run examples/43-village headless=1 seed=1 autoshot=30
```

其他正例同理替换项目。确认一条规律与一个可指出的屏幕区域对应，再读[分层施工](../procedures/README.md)、[度量](../metrics/README.md)和[失败修法](../failures/README.md)。
