# asset：烘焙（engine/asset）

层级 8，只依赖 core。`cookGltf(source, output, options)` 把 glTF 2.0（`.gltf`/`.glb`）烘焙成 `NBK1` 文件，TS 的 `GLTFLoader`（`lib/nova/assets`）直接读它并上传到 GPU。

## 格式

`"NBK1" | u32 jsonBytes | u32 blobOffset | json（UTF-8，补齐到 16）| blob`。JSON 描述网格（图元的顶点/索引偏移和包围盒）、材质、纹理、节点、场景、灯光和验证报告；blob 里是可直接上传的顶点（64 字节一个，布局见 `lib/shaders/nova/common.slang`）、uint32 索引、RGBA8 纹理的完整 mip 链。自己写 glTF 解析器，没有用 fastgltf；顶点和索引的顺序用 meshoptimizer 优化（见下）。

## 缓存与增量

缓存文件在 `<项目>/.nova/cache/<名字>-<内容哈希>.nbake`，键是源文件内容的 FNV-1a 哈希加缩放、格式版本、`.gltf` 引用的外部缓冲/图片的名称、大小和修改时间；**不含引擎版本**（烘焙结果变化时才提高格式版本，旧缓存因此被重新烘焙；当前是 3：材质层扩展、纹理 180° 旋转、meshoptimizer 重排）。有缓存就直接返回，所以第二次 `nova cook` 只做哈希（Sponza 约 6 ms，P4-8 要求 ≤ 1 s）。`nova cook <项目> [资源...] [scale=<倍数>]` 烘焙命令行给出的资源，没给时烘焙项目里所有 glTF 加上 TS 源码里写到的 `bench:` / `engine:` 资源；最后一行 JSON 汇总包含每个文件的 `cooked`/`cached` 状态和验证发现。

## 支持的 glTF 扩展

材质扩展的因子写进烘焙 JSON 的材质对象（可选子对象），`GLTFLoader` 把它们设到 `MeshPhysicalMaterial`，渲染器再映射到 OpenPBR（`lib/nova/render/gpuscene.ts`）：

| 扩展 | 烘焙字段 | `MeshPhysicalMaterial` / OpenPBR |
|---|---|---|
| `KHR_materials_clearcoat` | `coatWeight`、`coatRoughness` | `clearcoat`、`clearcoatRoughness` / `coatWeight`、`coatRoughness` |
| `KHR_materials_ior` | `ior` | `ior` / `specularIor` |
| `KHR_materials_emissive_strength` | `emissiveStrength` | `emissiveIntensity` |
| `KHR_materials_unlit` | `unlit` | `MeshBasicMaterial` |
| `KHR_materials_transmission` | `transmission.factor` | `transmission` / `transmissionWeight` |
| `KHR_materials_volume` | `volume`：`thickness`、`attenuationDistance`（0 = 无穷）、`attenuationColor`；长度按烘焙缩放换算 | `thickness`、`attenuationDistance`、`attenuationColor` / `transmissionThickness`、`transmissionDepth`、`transmissionColor` |
| `KHR_materials_sheen` | `sheen`：`color`、`roughness`（存在即权重 1） | `sheen`、`sheenColor`、`sheenRoughness` / `fuzzWeight`、`fuzzColor`、`fuzzRoughness` |
| `KHR_materials_specular` | `specular`：`factor`、`color` | `specularIntensity`、`specularColor` / `specularWeight`、`specularColor` |
| `KHR_materials_anisotropy` | `anisotropy`：`strength`、`rotation` | `anisotropy`、`anisotropyRotation` / `specularRoughnessAnisotropy`、`anisotropyAngle` |
| `KHR_materials_iridescence` | `iridescence`：`factor`、`ior`、`thicknessMin/Max`（nm） | `iridescence`、`iridescenceIOR`、`iridescenceThicknessRange` / `thinFilm*` |
| `KHR_texture_transform` | 槽的 `uv`（缩放、偏移）；旋转 180° 折成负缩放 | 渲染器的 uv 变换只有缩放加偏移 |
| `KHR_lights_punctual` | 灯光列表 | `DirectionalLight`、`PointLight`、`SpotLight` |
| `KHR_mesh_quantization` | 访问器解码（归一化整数） | — |

**不支持的部分**，烘焙时都给 `unsupported-extension` 警告（每个扩展一条，写明材质名）而不是静默丢弃：`KHR_materials_dispersion`（OpenPBR 没有色散）、`KHR_materials_diffuse_transmission`、`KHR_materials_volume_scatter`、`KHR_materials_pbrSpecularGlossiness`、`KHR_materials_variants`、`KHR_draco_mesh_compression`、`EXT_meshopt_compression` 等任何不在上表里的扩展；以及上表扩展自带的纹理（`transmissionTexture`、`thicknessTexture`、`sheenColorTexture`、`specularTexture`、`iridescenceTexture`、`anisotropyTexture`、`clearcoatTexture` 等）：只导入因子，警告里写明是哪张贴图。`KHR_texture_transform` 的旋转除 0° 和 180° 之外不渲染（`texture-rotation` 警告；角度记在槽的 `rotation` 并设到 `Texture.rotation` 供自己的代码读取），因为材质的 uv 变换只有缩放和偏移两组 float4，改它要动着色器。

## 网格顺序优化

每个图元在写出前用 meshoptimizer 重排：`optimizeVertexCache`（三角形按顶点缓存顺序）、`optimizeOverdraw`（阈值 1.05）、`optimizeVertexFetch`（顶点按首次使用顺序，未被引用的顶点丢掉）。只改变三角形和顶点的顺序，每个三角形仍是同样的三个顶点，所以画面不变。限制：`alphaMode: BLEND` 的图元不动（透明物体内部按索引顺序画、不排序，三角形顺序是结果的一部分）；蒙皮和带形变目标的图元跳过 overdraw 这一步（它用绑定姿势的位置），顶点重排时关节/权重（在顶点的 14、15 号槽里）随顶点移动，形变目标的增量用同一张重映射表重排。包围盒仍按全部顶点计算。

## 验证报告（PLAN 7.2）

烘焙时检查作者常犯的错误，写进报告（日志里是 `NV-ASSET-0004` 警告，JSON 里有 code/where/message）：`scale-large`（> 2000 m，多半是厘米或毫米导出）、`scale-small`、`axis`（比宽度高得多，检查 Y 向上）、`base-color-dark/bright`、`metalness-intermediate`、`roughness-zero`、`emissive-bright`、`missing-texture`、`bad-texture`、`texture-rotation`、`unsupported-extension`、`sparse-accessor`、`primitive-mode`、`skin`。包围盒按节点的世界变换计算，所以层级里的缩放不会造成误报。

## 限制

纹理只有 RGBA8 + mip，BC7 压缩推迟（ADR 0007）；KHR_texture_basisu/webp/avif 不支持；蒙皮网格按静态网格导入（骨骼动画在 P6）。
