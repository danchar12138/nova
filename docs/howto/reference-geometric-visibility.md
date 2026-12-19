# reference 的几何可见性

从 v2.8.0 起，reference 通过实际几何和光路径求可见性，烘焙 aoMap 或 occlusionMap 不再额外乘入 reference 的直接光和环境估计。材质原有属性保留，可玩变体保持此前行为。

```ts
renderer.mode = "reference";
renderer.render(scene, camera);
const image = await renderer.reference.readRadiance();
console.log(image.visibility); // geometry
```

反射率、法线和实际遮挡体仍然参与光传输。项目可用真实几何表达微结构，也可以自行实现材质与 shader 扩展，工具没有要求预置资产或审美目标。

可运行用例为 tests/projects/p7-render/tests/reference-occlusion.test.ts，复验使用 python tools/verify_geometric_occlusion.py --output build/quality/自定新目录。包含点光、AO 值、几何遮挡、常量环境和延续路径的实际逐像素测量，解析回归与独立作品评估分别记账。

可玩路径的材质 AO、完整微结构几何、全图独立校准及照片级作品证据仍需各自验证，本项不会自动关闭这些缺口。
