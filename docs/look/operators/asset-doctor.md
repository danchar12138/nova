# 资产体检

`nova asset doctor <文件或目录> [--report out.json]` 保留 `nova asset validate` 的格式、几何和材质检查，并按实际用途增加尺度、三角形预算、LOD 与来源检查。错误退出码为 2；警告和说明不计作错误。报告给出测量位置、修法与文档入口。

例如在 `door.gltf` 同目录声明 `door.gltf.asset.json`：

```json
{
  "schema": "nova.asset-doctor/1",
  "source": "项目内自制，道具组",
  "license": "本项目资产授权记录 #10",
  "use": "人行门",
  "heightMeters": [1.9, 2.2],
  "baseTexelsPerMeter": [256, 512],
  "triangleBudget": 5000,
  "lods": ["door-lod1.gltf", "door-lod2.gltf"],
  "rayTracing": "full"
}
```

- 高度使用 glTF 场景沿 Y 的米制包围盒。预算按资产本身的三角形数计算，不是场景乘实例后的预算。LOD 文件使用相对路径，必须可验证，且三角形数严格递减；单级资产填空数组并解释 `lodExemption`。
- `rayTracing` 可为 `full`、`proxy` 或 `excluded`，排除时写 `rayExemption`。该字段仅声明意图；体检不会把文本声明当成实际进 TLAS 的证据。在运行中的混合或参考追踪机位核验影子、反射或代理轮廓。
- 许可证仍须核对原始来源和使用权。对目录里单独验收的纹理或音频，也提供同名 `.asset.json` 的来源和许可信息；支持逐个检查便于与配套缓冲、贴图或 LOD 分开管理。
- 支持检查可读取的顶点法线长度、三个顶点法线均与面绕行方向相反的三角形、贴图所用 UV 通道及塌陷面。外置底色图可从世界表面积和 UV 面积估计每米纹素数，用可选的 `baseTexelsPerMeter` 对照同一机位事先选定的区间。镜头实际可见内容、嵌入贴图、超出审查大小的网格和运行态光追仍需补充证据。
