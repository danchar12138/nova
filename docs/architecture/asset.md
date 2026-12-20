# asset：烘焙（engine/asset）

层级 8，只依赖 core。`cookGltf(source, output, options)` 把 glTF 2.0（`.gltf`/`.glb`）烘焙成 `NBK1` 文件，TS 的 `GLTFLoader`（`lib/nova/assets`）直接读它并上传到 GPU。

## 格式

`"NBK1" | u32 jsonBytes | u32 blobOffset | json（UTF-8，补齐到 16）| blob`。JSON 描述网格（图元的顶点/索引偏移和包围盒）、材质、纹理、节点、场景、灯光和验证报告；blob 里是可直接上传的顶点（64 字节一个，布局见 `lib/shaders/nova/common.slang`）、uint32 索引、纹理的完整 mip 链（RGBA8，或块压缩的 BC7/BC5/BC4，见下面「纹理压缩」；每张纹理在 JSON 里有 `format` 字段）。自己写 glTF 解析器，没有用 fastgltf；顶点和索引的顺序用 meshoptimizer 优化（见下）。

### 顶点色（ADR 0125）

图元有有效的密集 COLOR_0 才写 `vertexColors: true`。RGB 补 alpha=1，四个分量以 binary16 就近舍入，显式全零用 alpha 的负零位区别于无色。普通网格及纯形态目标在原 64 字节顶点的第 14、15 两字存放颜色。蒙皮占用同样位置存四个关节索引和权重；只有同时带颜色的蒙皮额外保存 `colorOffset` 指向的 8 字节/顶点，跟随同一顶点重排。导入时先保留关节数据，再把颜色装入渲染顶点。旧文件不合成颜色。稀疏、无效类型或范围不符的颜色报告 `vertex-color`，不把它画成有效颜色。

v3.16 起导入带颜色的 BLEND 或有正阈值的 MASK 图元时，在独立材质变体启用 `vertexAlpha`。内置透明路径将插值的顶点 alpha 与材质不透明度和基础色贴图 alpha 相乘。OPAQUE 不因顶点透明而漏光；未带颜色的同材质图元不改。见 [ADR 0128](../decisions/0128-vertex-coverage.md)。

## 缓存与增量

缓存文件在 `<项目>/.nova/cache/<名字>-<内容哈希>.nbake`。本地 FNV-1a 风格缓存键纳入源文件字节、缩放、烘焙键版本、纹理编码版本与压缩开关，不含引擎版本。版本 9 增加 COLOR_0，版本 10 同时解析 `.gltf` 和 `.glb` 的外部缓冲与图片，按去重排序后的 URI 读取实际内容，每次使用 64 KiB 分块，区分空文件与缺失。NBK1 文件头仍为 1，可选 `externalUris` 供热更新使用。只改时间不失效；等长、同时间的改动也重新烘焙。旧 Sponza 约 6 ms 属于旧协议，不适用于现行全内容读取。详见 [ADR 0126](../decisions/0126-gltf-external-dependencies.md)。

[ADR 0127](../decisions/0127-cached-model-report.md) 将键升至 11，报告增加 `blobBytes`。CLI 与开发运行时通过 `cookGltfCached` 读取本地 NBK1 的前缀、描述和验证报告，核对文件总长，不重复读二进制载荷。无效或截断时从源重建，重建失败不返回旧条目。此检查不覆盖等长载荷损坏。发行包不依赖源文件，不执行本地修复。

`nova cook <项目> [资源...] [scale=<倍数>]` 烘焙命令行给出的资源，没给时烘焙项目里所有 glTF 加上 TS 源码里写到的 `bench:` / `engine:` 资源；最后一行 JSON 汇总包含每个文件的 `cooked`/`cached` 状态和验证发现。

## 纹理压缩（BC7 / BC5 / BC4）

自研编码器，不依赖第三方（`engine/asset/src/bcn.cpp`，接口 `bcn.h`；策略 `texture_cook.cpp`）。烘焙时先生成完整 mip 链（颜色贴图在线性光里滤波，法线贴图每级平均后重新归一化），再逐级压缩，输出 GPU 直接可用的块数据（每级 `ceil(w/4)×ceil(h/4)` 块，行紧密排列，各级首尾相接）。输出是确定性的：块行之间互相独立，线程数和调度不影响任何一个字节（单元测试断言 1 线程与 7 线程逐字节相同），所以按内容哈希缓存是安全的。

**格式策略**（`chooseTextureFormat`）：

| 贴图用途 | 格式 | 说明 |
|---|---|---|
| baseColor、emissive | BC7 `UNORM_SRGB` | 在 sRGB 编码值上做误差度量；GPU 采样时再转线性 |
| metalRough、与别的槽共用的贴图 | BC7 `UNORM` | 四个通道一起编码 |
| 只被 `normalTexture` 用的贴图 | BC5 `UNORM` | 只存 x、y，着色器重建 z（见下） |
| 只被 `occlusionTexture` 用、且逐像素 r=g=b 的灰度图 | BC4 `UNORM` | 一个通道（着色器读 `.r`） |
| 小于 256×256，或任一边不是 4 的倍数，或 HDR | RGBA8 + mip（原路径） | 小贴图省不了多少；不对齐的贴图不压缩（不填充，不改 UV） |

glTF 里**同一张图被多个槽读**时（常见的 ORM 打包、同一张图当颜色又当法线）按最保守的用途处理：BC5/BC4 只在所有读它的槽都能用时才选，否则 BC7（选择由烘焙前扫描材质决定）。

**编码器**：BC7 用三个模式。模式 6（一条 RGBA 线，4 位索引，主力）；模式 5（RGB 一条线 + 单独的 alpha 线，带通道旋转，处理 ORM 这类互不相关的通道）；模式 1（64 种分区里按子集紧致度挑 4 个，两个 RGB 子集，用于两种颜色之间的边缘，只用于不透明块）。模式 6 的块误差超过门限（64，四通道平方误差和）才尝试 5 和 1，平滑内容保持便宜。每个模式：主轴（幂迭代）定线 → 最小二乘细化 → 端点量化（含 p-bit 四种组合）→ 重新分配索引，重复 3 轮。BC4 在 8 值和 6 值（含 0、255）两种模式里选误差小的，端点用最小二乘迭代；BC5 是两个 BC4。编码结果用独立实现的解码器（Pillow 的 BC7 解码）逐像素核对过：模式 1/5/6 的位布局一致；64 个分区和锚点表是从那个解码器读回来的，不是手抄（ADR 0024）。`bc7DecodeBlock`/`bcDecodeLevel` 只解码编码器会写的模式（用于测试和度量）。

**BC5 法线**：材质标志位 8（`kMatNormalRG`，`lib/shaders/nova/common.slang` 的 `matNormalFromSample`）告诉着色器 z 要用 `sqrt(1 - x² - y²)` 重建，在乘 `normalScale` 之前。只有材质的 `normalMap` 槽支持 BC5（贴花和细节法线贴图读的是 RGB，不支持）。法线 mip 每级重新归一化，所以 BC5 路径得到的方向与 RGBA8 路径在着色器里归一化后的方向一致。

**开关**：`nova.json` 的 `assets.compressTextures: false` 关闭整个项目；`new GLTFLoader().compress = false` 或 `nova cook <项目> compress=0` 只关一次。`TextureLoader.compress` 默认 true（同样的策略；`"bc7"`/`"bc5"`/`"bc4"` 强制格式，边长不是 4 的倍数时仍回到 RGBA8）；自己做的 `DataTexture` 调 `compressTexture(tex)`（不缓存，CPU 多线程编码）。独立图片的烘焙结果缓存在 `.nova/cache/<名>-<哈希>.nbtex`（`NTX1`，键含文件内容、用途、格式、`kTextureCookVersion`），`nova package` 的录制运行把它们记进 `bakes.json` 一并打包。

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
| `KHR_texture_transform` | 槽的 `uv`（缩放、偏移）和 `rotation`（弧度） | 独立 UV 变换与任意角度旋转 |
| `KHR_lights_punctual` | 灯光列表 | `DirectionalLight`、`PointLight`、`SpotLight` |
| `KHR_mesh_quantization` | 访问器解码（归一化整数） | — |

**方向贴图**：`KHR_materials_anisotropy.anisotropyTexture` 作为独立线性数据贴图导入 `MeshPhysicalMaterial.anisotropyMap`。RG 从 [0,1] 映射到 [-1,1] 后在网格切线平面内叠加 `anisotropyRotation`（弧度），B 乘 `anisotropy`。`OpenPBRMaterial.anisotropyMap` 对应 `anisotropyAngle` 和 `specularRoughnessAnisotropy`。UV 变换只改变采样位置，不旋转网格切线。见 [ADR 0150](../decisions/0150-anisotropy-texture.md)。

**扩展贴图**：贴图槽之外多三个打包槽，烘焙时把几张扩展贴图的通道拼成一张 RGBA8 再走 BC7（数据贴图线性，`sheen` 槽 sRGB，alpha 线性）：`coat`（r 清漆权重、g 清漆粗糙度）→ `MeshPhysicalMaterial.clearcoatMap`；`layer`（r 透射、b 虹彩、a 镜面强度）→ `layerMap`；`sheen`（rgb 光泽色、a 光泽粗糙度）→ `sheenMap`。着色器槽 `kTexCoat/kTexLayer/kTexSheen`（`MaterialData.tex[5/8/9]`），在 `pbr.slang` 的 `applyMaterialLayerTextures` 里把因子逐像素相乘（光栅 resolve、混合/路径追踪命中、前向遍都调用）。同一组里 uv 集或变换不同的贴图放不进一个槽，丢掉并警告。贴图尺寸不同时按最近邻取样到最大尺寸。**`KHR_materials_dispersion`** 导入为 `MeshPhysicalMaterial.dispersion`（reference 支持三通道色散，见 ADR 0103，可玩路径尚未对等）。**`KHR_texture_transform`** 任意角度的旋转都渲染：`MaterialData.uvRot`（每槽一个弧度）与缩放、偏移一起按 glTF 的顺序 `offset + R(rotation) * (scale * uv)` 应用（`common.slang` 的 `matSlotUv/matSlotDuv`，所有采样处共用），`Texture.rotation` 就是这个角度；不再有 `texture-rotation` 警告。烘焙格式版本 4→5。
**不支持的部分**，烘焙时都给 `unsupported-extension` 警告（每个扩展一条，写明材质名）而不是静默丢弃：`KHR_materials_diffuse_transmission`、`KHR_materials_volume_scatter`、`KHR_materials_pbrSpecularGlossiness`、`KHR_materials_variants`、`KHR_draco_mesh_compression`、`EXT_meshopt_compression` 等任何不在上表里的扩展；以及没有槽的扩展贴图（`thicknessTexture`、`specularColorTexture`、`iridescenceThicknessTexture`）：只导入因子，警告里写明是哪张贴图。

## 网格顺序优化

每个图元在写出前用 meshoptimizer 重排：`optimizeVertexCache`（三角形按顶点缓存顺序）、`optimizeOverdraw`（阈值 1.05）、`optimizeVertexFetch`（顶点按首次使用顺序，未被引用的顶点丢掉）。只改变三角形和顶点的顺序，每个三角形仍是同样的三个顶点，所以画面不变。限制：`alphaMode: BLEND` 的图元不动（透明物体内部按索引顺序画、不排序，三角形顺序是结果的一部分）；蒙皮和带形变目标的图元跳过 overdraw 这一步（它用绑定姿势的位置），顶点重排时关节/权重（在顶点的 14、15 号槽里）随顶点移动，形变目标的增量用同一张重映射表重排。包围盒仍按全部顶点计算。

## 验证报告（PLAN 7.2）

烘焙时检查作者常犯的错误，写进报告（日志里是 `NV-ASSET-0004` 警告，JSON 里有 code/where/message）：`scale-large`（> 2000 m，多半是厘米或毫米导出）、`scale-small`、`axis`（比宽度高得多，检查 Y 向上）、`base-color-dark/bright`、`metalness-intermediate`、`roughness-zero`、`emissive-bright`、`missing-texture`、`bad-texture`、`texture-rotation`、`unsupported-extension`、`sparse-accessor`、`primitive-mode`、`skin`。包围盒按节点的世界变换计算，所以层级里的缩放不会造成误报。

## 限制

KHR_texture_basisu/webp/avif 不支持（BCn 用自带编码器压缩，见上；不读已压缩的 KTX2/DDS）；蒙皮网格按静态网格导入（骨骼动画在 P6）。

## 资产热重载（lib/nova/assets/hot.ts，post-1.0）

glTF 的依赖来自烘焙头，按模型目录解析百分号和相对路径。成功重载后替换监听集合，失败保留先前集合；修正只在失败版本中新增的路径时需再触发模型重载。

项目目录里的图片（png/jpg/tga/bmp/hdr）、glTF（gltf/glb 及其 `.bin`、贴图）和声音（wav/mp3/flac/ogg）在运行中被改写时，引擎的文件监视器（efsw，同脚本热重载那一个，`hot=1` 时）等写入者安静 100 ms 后，用 `__nova.assetsChanged(json)` 把相对路径交给脚本运行时，脚本**原地**重新加载，游戏手里的句柄不失效：

- `TextureLoader`/`HDRLoader` 的 `Texture`：换像素和尺寸、`needsUpdate`，并给用到它的材质升版本（渲染器按材质版本重新打包纹理槽；`liveMaterials()` 在 `scene/material.ts`，弱引用）。
- `GLTFLoader` 的 `GLTF`：节点树形状（名字、顺序）不变时，已有的 `Mesh`、`BakedGeometry`（`replaceWith`）和 `Material`（同类时复制参数）原地更新，非根节点的变换跟文件；形状变了或有蒙皮网格时，替换场景 `Group` 的子节点（`Group` 本身和它在场景里的位置、你对它的变换保留）。`animator`/`skeleton`/`animations` 是新对象，要重新读；`instantiate()` 出来的副本不更新。
- `AudioSystem.load` 的 `Sound`：`audioReplaceSound` 重新解码，句柄不变，正在播放的声源用旧采样播完。
- 写到一半或损坏的文件：保留旧内容，记 `[assets] could not reload` 警告并回调 `ok: false`，最多每 300 ms 重试 5 次；之后再保存会再试。
- `onAssetReload(cb)` 通知游戏；`reloadAsset(path)` 手动触发（测试、游戏自己写文件后；`"*"` 全部）；`nova ctl reload what=assets` 现在是原地重载全部已加载资产（不再重跑脚本）。
- 限制：`.nova/` 下的文件不被监视（测试用 `reloadAsset`）；glTF 先改 `.gltf` 再改 `.bin` 会连续重载两次；材质上被游戏换过的贴图/网格不保留。示例 `examples/48-asset-reload`（改 `assets/paint.bmp`、`quad.gltf`/`quad.bin`），已用运行中的窗口和截图验证贴图与模型都变；测试 `tests/projects/lib-tests/tests/asset-reload.test.ts`。

### 公共 mip 工具（v3.6）

从 `nova/assets` 或 `nova` 导入 `buildMipChainRgba8`。长度单位为 texel，源为 RGBA8 单层，结果含原始层及到 1×1 的连续字节。可选 `linear`、`srgb`、`normal`，每级宽高各向下折半且至少为 1。运行时 RGBA8 自动链与资产烘焙共用它的原生实现，奇数边缘按 box 面积纳入。显式 mip 不改写，压缩链截短会报错并保留旧资源以便重试。详见 [ADR 0107](../decisions/0107-shared-linear-light-mips.md)。

### 逐轴采样与体积上传（v3.7）

Texture 的 `wrapS`、`wrapT`、`minFilter`、`magFilter` 和 `mipFilter` 分别参与缓存和实际采样。GpuSampler 的描述还可以独立指定 U/V/W，省略时继承 `address`，各过滤项省略时继承 `filter`。两者的默认过滤均为线性，原有简写仍有效。glTF 的 T 地址随导入生效，六种 minFilter 的导入在 v3.8 补齐。

GpuTexture.write 可上传三维 mip 的全部深度片，切片按行距乘本级行数紧密排列。非法 mip、层、行距和不足的体积数据会在记录命令前抛错。详见 [ADR 0108](../decisions/0108-independent-texture-samplers.md)。

### glTF 采样导入（v3.8）

minFilter 的 9728、9729 分别为最近点和线性 texel 过滤，均只保存基级。9984、9985、9986、9987 分别为最近点/最近 mip、线性/最近 mip、最近点/线性 mip、线性/线性 mip，均保存完整链。magFilter 独立保存，省略字段沿用全线性默认。GLTFLoader 禁止对烘焙纹理再次自动生成 mip。格式版本在 v3.8.1 升至 8，旧缓存重烘一次。

扩展贴图组合同时比较实际采样器设置，不兼容时给出诊断。独立清漆法线已有单独槽位，参见 ADR 0104。v3.8.1 对无效 sampler 索引、错误表项及非法过滤与地址数值给出 bad-texture，拒绝错误贴图并保留其他有效贴图。仅省略 sampler 才使用默认值。扩展打包先排除无效采样读取，再选择兼容通道。详见 [ADR 0109](../decisions/0109-gltf-sampler-import.md)。

### 按材质槽选择 UV（v3.9）

GLTFLoader 将烘焙的 texCoord 恢复到 Texture.channel，KHR_texture_transform 的 texCoord 可覆盖原值。不同材质槽独立保存，clone 保留。普通几何的 uv 与 uv1 分别对应 0 和 1，非法值在材质打包时失败。新增 NOVA_MATERIAL_UV1 变体，项目管线可使用公共 BUILTIN_MATERIAL_DEFINES。更新配置后沿用 material.needsUpdate 刷新。实现和范围见 [ADR 0112](../decisions/0112-independent-material-uv-sets.md)。

透明裁切、太阳阴影、光栅与射线表面使用同一选择。基底法线与独立清漆法线各自使用对应 UV 的切线。射线仍无自动纹理 LOD，虚拟几何 v1 仅携带 UV0（v3.13 起可选 v2 扩展流），不能把普通几何的双 UV 通过结论外推到该格式。

### 无光照贴图颜色（v3.10）

MeshBasicMaterial.map 与 glTF KHR_materials_unlit 的基础颜色贴图参与无光照输出，再乘颜色因子与可选顶点色。此前贴图 alpha 可裁切，但 RGB 被遗漏。修复位于 NOVA_UNLIT_COLOR_MAP 编译期变体，公共 BUILTIN_MATERIAL_DEFINES 已包含，项目自定义管线可以采用它。普通表面、标准前向和射线命中分别用数值颜色验证，见 ADR 0113。
