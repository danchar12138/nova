# 查询材质实现边界

`inspectMaterialSupport(material)` 返回当前内置渲染器对该对象的实现观察，`renderer.inspectMaterials(scene)` 按材质身份汇总可见对象。结果可序列化为 JSON，适合模型在决定是否复用、组合或替换实现前读取。

```ts
import { MeshPhysicalMaterial, inspectMaterialSupport } from "nova";

const material = new MeshPhysicalMaterial({ transmission: 1, dispersion: 0.5 });
console.log(JSON.stringify(inspectMaterialSupport(material)));
console.log(JSON.stringify(renderer.inspectMaterials(scene)));
```

`primary` 分别记录四个模式的主表面实现，`rayHit` 单独记录内置射线命中时的实现。`builtin` 只说明进入内置材质编码路径，不代表模型已经完整、物理正确或达到某种成品质量。`custom-forward` 表示自定义 Slang 前向着色器。`default-material` 表示使用默认打包材质值，不能据其渲染结果推断自定义着色器正确。

`custom-ray-surface` 表示显式选择了项目射线表面函数，不代表已编译或核实与前向外观一致。

目前可发现的损失包括自定义 Slang 未声明射线表面时使用默认材质、未知材质类使用默认编码、保留但未渲染的色散与独立清漆法线。v2.11 已停止产生旧版的 `shared-metal-roughness-texture` 和 `scalar-normal-scale` 提示，原有代码值为读取历史报告保留。报告列出属性、影响的渲染操作和实际行为，不规定题材、资产来源、审美或替换方案。

场景报告遍历 Mesh、InstancedMesh 和 VirtualMesh，排除不可见子树、不可见材质和空实例集。reference 排除 rayProxy。它没有执行视锥剔除、射线可见性或虚拟页加载，不能作为某像素实际使用了哪些材质的证明。它读取当前 CPU 对象，未设置 needsUpdate 的修改也会出现在报告里，实际上传仍遵守既有版本规则。

诊断不执行参数回调、不编译着色器、不改档位，也不构成阻止自定义扩展的门禁。未列出的属性仍可能有缺口，完整边界见已知缺口和公开源码。`SlangMaterial` 在前向路径可自由使用，最高 reference 路径目前不会执行它的像素着色器。

运行回归可用 `python tools/verify_material_support.py --output <新的本地证据目录>`。该开发自测包括真实打包字段对照和两张实际 DXR 辐亮度图，对比自定义材质回退与默认标准材质。图像不入库，不作成品范例或独立作品评估。


## 设置独立材质输入与着色器变体

`MeshStandardMaterial` 及派生类的 `roughnessMap` 取绿色通道，`metalnessMap` 取蓝色通道。即使只设置一张，也不会用其他通道改变缺失项。组合贴图请将两个属性指向同一纹理。不同纹理各自保留 UV 变换和采样器。`normalScale` 在内置四种模式的普通表面分别使用 x 和 y；薄叶的几何法线传输不是法线贴图替代的几何。

```ts
import { MeshStandardMaterial, SlangMaterial, BUILTIN_MATERIAL_DEFINES } from "nova";

const material = new MeshStandardMaterial({ roughnessMap: rough, metalnessMap: metal });
material.normalScale.set(1, -1);
material.needsUpdate = true;
const custom = new SlangMaterial({ file: "surface.slang", defines: ["LAYER=2"] });
console.log(BUILTIN_MATERIAL_DEFINES); // 仅在项目也消费内置材质记录时选择这些宏
```

`createGraphicsPipeline`、`SlangMaterial` 和 `createComputePipeline` 都可指定 `defines`，语法为 `NAME` 或 `NAME=value`。图形宏用于同一管线的全部阶段；前向材质颜色和运动管线使用同一宏列表。项目前向入口不会自动获得内置材质宏；射线表面模块随引擎的命中管线编译。项目自写管线若通过 `nova.common` 和 `nova.surface`、`nova.rtscene` 或 `nova.forward` 读取当前内置记录，可显式传入 `defines: [...BUILTIN_MATERIAL_DEFINES]`。不要直接把原粗糙度槽的 B 当成独立金属度。修改已上传的贴图或 UV 后需按既有规则更新材质版本，像素数据修改另需更新纹理版本。发布前让录制运行实际执行每个待用变体，否则无编译器的包内无法补编。

`python tools/verify_material_semantics.py --output <新的本地证据目录>` 从实际 GPU 探针和四模式图像对照重算差异。材质等价性不是整图物理正确或视觉质量认证。

## 给项目自己的 Slang 材质增加射线表面

在 `shaders/probeDiffuse.slang` 写一个不依赖前向入口的函数：

```slang
import nova.raysurface;
void probeReflectance(inout RaySurface hit)
{
    hit.s.baseColor = hit.params.rgb;
    hit.s.specularWeight = 0.0;
    hit.s.roughness = 1.0;
}
```

在已有项目前向材质上声明入口。这里的前向文件见 `tests/projects/p7-render/shaders/graphics-variant.slang`，只测宏隔离，不是与射线匹配的外观。

```ts
import { SlangMaterial, inspectMaterialSupport } from "nova";
const m = new SlangMaterial({
    file: "graphics-variant.slang", defines: ["LEVEL=9"],
    raySurface: { module: "probeDiffuse", entry: "probeReflectance", params: [0.125, 0.25, 0.5, 0] },
});
console.log(inspectMaterialSupport(m).rayHit); // custom-ray-surface
m.setRayParams([0.5, 0.25, 0.125, 0]); // 更新数据，自动使累积失效
```

- `module` 为点分 Slang 模块名，不带扩展名。入口名在同一场景须唯一指向一个模块，可供多材质共享。四个有限 float32 的单位由项目定义，默认全零。要换程序请换材质。声明后找不到模块或函数时编译失败，不改走默认材质。不要从项目射线模块反向导入 `nova.rtscene`。
- 在 `lib/shaders/nova/raysurface.slang` 看完整输入。`position` 是世界坐标（米），`viewDir` 指向上一个顶点，`uv` 是插值 UV0。可依据切线架、顶点色、图元及实例索引生成标准表面参数，写 `hit.s`。法线使用世界空间单位向量，`emission` 是线性辐亮度（亮度单位 nit），发光不会自动关闭反射。项目自行保证能量、采样适用性及前向一致性。前向 `params` 回调和宏不参与射线命中。
- `reference` 主射线和各模式实际调用 `shadeAt` 的命中可使用该程序。它不是透明候选、阴影覆盖、折射介质、独立 BSDF 采样或灯光注册入口。几何法线、模型、透明度和透射不可由此改变。可玩主表面仍使用前向代码，代理和 `traced` 的可见性规则不变。
- 项目后处理使用 `ctx.rayScene()` 的记录时，将 `...(rays.rayDefines ?? [])` 加入着色管线的 `defines` 和缓存键。自己打包时，用 `rayPrograms(materials)` 的 `tags.get(entry)` 作为 `packMaterial` 末参，使用同次生成的 `defines` 和 `BUILTIN_MATERIAL_DEFINES`。不能跨场景持久化数字标签。发布录制需覆盖实际使用的模块组合。
- `python tools/verify_material_support.py --output <新目录>` 还会重算主射线空间分区、参数更新、漫反射、镜面反弹和三种可玩模式的中心像素。无外部成品图片、评分或自动创作约束。
