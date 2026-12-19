# 查询材质实现边界

`inspectMaterialSupport(material)` 返回当前内置渲染器对该对象的实现观察，`renderer.inspectMaterials(scene)` 按材质身份汇总可见对象。结果可序列化为 JSON，适合模型在决定是否复用、组合或替换实现前读取。

```ts
import { MeshPhysicalMaterial, inspectMaterialSupport } from "nova";

const material = new MeshPhysicalMaterial({ transmission: 1, dispersion: 0.5 });
console.log(JSON.stringify(inspectMaterialSupport(material)));
console.log(JSON.stringify(renderer.inspectMaterials(scene)));
```

`primary` 分别记录四个模式的主表面实现，`rayHit` 单独记录内置射线命中时的实现。`builtin` 只说明进入内置材质编码路径，不代表模型已经完整、物理正确或达到某种成品质量。`custom-forward` 表示自定义 Slang 前向着色器。`default-material` 表示使用默认打包材质值，不能据其渲染结果推断自定义着色器正确。

目前可发现的损失包括自定义 Slang 没有射线 BSDF、未知材质类使用默认编码、保留但未渲染的色散与独立清漆法线、两张不同粗糙度与金属度纹理共用一个打包槽，以及可玩路径中法线贴图两个缩放轴共用 x 标量。v2.10 的 reference 已支持独立双轴，normalMapping 为 independent-xy，限制报告的 affects 明确为 playable-builtin-surfaces。报告列出属性、影响的渲染操作和实际行为，不规定题材、资产来源、审美或替换方案。

场景报告遍历 Mesh、InstancedMesh 和 VirtualMesh，排除不可见子树、不可见材质和空实例集。reference 排除 rayProxy。它没有执行视锥剔除、射线可见性或虚拟页加载，不能作为某像素实际使用了哪些材质的证明。它读取当前 CPU 对象，未设置 needsUpdate 的修改也会出现在报告里，实际上传仍遵守既有版本规则。

诊断不执行参数回调、不编译着色器、不改档位，也不构成阻止自定义扩展的门禁。未列出的属性仍可能有缺口，完整边界见已知缺口和公开源码。`SlangMaterial` 在前向路径可自由使用，最高 reference 路径目前不会执行它的像素着色器。

运行回归可用 `python tools/verify_material_support.py --output <新的本地证据目录>`。该开发自测包括真实打包字段对照和两张实际 DXR 辐亮度图，对比自定义材质回退与默认标准材质。图像不入库，不作成品范例或独立作品评估。
