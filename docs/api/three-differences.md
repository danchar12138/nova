# 与 Three.js 的差异

nova 的场景 API 沿用 Three.js 的名字和写法（PLAN §4.5）：`import * as THREE from "three"` 被映射到 `nova`（构建时的别名），`THREE.WebGLRenderer` 是 `Renderer` 的别名，`window`、`document`、`requestAnimationFrame` 有最小的兼容层（`lib/nova/webshim.ts`），`three/addons/controls/OrbitControls.js` 指向 nova 的 `OrbitControls`。`tests/projects/three-compat` 里有 24 个按 Three.js 教程写法写的脚本，不加修改就能运行（P4-4）。示例 12 是完整的教程程序。

下面列出行为不同或缺失的地方。

## 不同的行为

| 方面 | Three.js | nova |
|---|---|---|
| 默认色调映射 | `NoToneMapping` | `ACES2ToneMapping`（常量 8，nova 自己的）：ACES 2.0 输出变换（ADR 0034）；`ACESFilmicToneMapping` 是 Hill 拟合；`LinearToneMapping` 得到截断线性输出（HDR 输出下原样输出场景色），见 docs/architecture/post.md |
| 没有 `scene.background` | 透明/黑 | 黑色（天空只来自 `scene.environment` + `backgroundEnvironment`） |
| 灯光单位 | 取决于版本 | 一律物理单位：方向光、环境光、半球光是勒克斯（方向光默认 3），点光和聚光灯是坎德拉；`PointLight.power`（流明）可换算 |
| 灯光方向 | 方向光、聚光灯从位置照向 `target` | 相同；`target` 默认在原点，`light.lookAt()` 同时设置 `target`；位置与 `target` 重合时才用自身的 −Z |
| 半球光 | 天空色/地面色按法线 y 混合 | 相同（`ambient` 到 `ambientGround` 之间插值）|
| 投影 | 常规深度、有限远 | reverse-Z、无限远：`camera.projectionMatrix` 的数值不同，`far` 只用于剔除距离。直接读矩阵数值的脚本要注意 |
| 抗锯齿 | `antialias` 选项 | 选项被接受并忽略；默认 TAA（`renderer.antialiasing = "none"` 关闭）|
| 阴影 | 每个灯光都可以投射 | 只有方向光（级联阴影）；`renderer.shadowMap.enabled = true`、`light.castShadow = true`、`mesh.castShadow/receiveShadow`；`light.shadow.mapSize` 是 `Vector2`，用 `x`（每级联的分辨率）|
| 材质 | 各自独立的着色模型 | 全部映射到同一个 PBR 模型：`MeshLambertMaterial` = 粗糙度 1 的电介质；`MeshPhongMaterial` 的 `shininess` 换算成粗糙度（`sqrt(2 / (shininess + 2))`），`specular` 被忽略 → 外观相近但不一致 |
| `MeshPhysicalMaterial` | 全部层 | 渲染清漆、sheen、transmission（含 thickness/attenuation）、iridescence、anisotropy、specularIntensity/specularColor（映射到 OpenPBR 的 coat、fuzz、transmission、thin film、specular）；各层的贴图（`clearcoatMap` 等）不读取，只有因子；没有 dispersion |
| `GLTFLoader` 的材质扩展 | 全部 `KHR_materials_*` | 导入 clearcoat、transmission、volume、sheen、specular、anisotropy、iridescence、ior、emissive_strength、unlit，以及 `KHR_texture_transform` 的缩放、偏移和 180° 旋转（折成负缩放）；这些扩展自带的纹理只导入因子，其余旋转角度不渲染，`KHR_materials_dispersion` 等不认识的扩展在烘焙时给 `unsupported-extension` 警告 |
| 环境贴图 | `scene.environment` 用 PMREM 处理 | `scene.environment` 接受 `DataTexture`（`mapping = "equirectangular"`，RGBA32F/16F）；引擎预过滤（`createSkyTexture()` 生成程序化天空）|
| 透明 | 逐物体排序 | 逐物体按距离从远到近、在不透明之后画；同一物体内部不排序；透明物体不写运动向量（TAA 会有轻微拖影）|
| `renderer.domElement` | `<canvas>` | 占位对象（`appendChild` 什么也不做）；窗口由引擎创建 |
| `setPixelRatio` / `setSize` | 改变画布 | `setPixelRatio` 忽略；`setSize` 重建渲染目标 |
| `renderer.render` 在 `dispose()` 之后 | 继续工作 | 什么也不做（动画循环可以比渲染器活得久）|
| 渲染统计 | `renderer.info.render` | `renderer.info`：`drawCalls`、`triangles`、`instances`；GPU 剔除下 `culled` 恒为 0 |
| 资源释放 | 垃圾回收 | 与 Three.js 一样要调用 `dispose()`；忘记会在日志里出现 `NV-LEAK-0001`（GC 时会回收）|

## 缺失

- 浏览器环境：`fetch`、Canvas 2D、WebGL 上下文、事件对象（`addEventListener` 是空操作；输入请用 `nova` 的 `input`）。
- `ShaderMaterial`/`RawShaderMaterial` → 用 `SlangMaterial`（`import nova.forward`，示例 09）。后处理 `EffectComposer` → 用自己的 `RenderGraph`（示例 16）。
- 变形目标、骨骼动画（P6）、`Points`、`Line*`、`Sprite`、文字几何、`CSS2DRenderer`、`WebXR`。
- 没有的 Three.js 类（读演示时 AI 会找）：`InstancedMesh.setColorAt` / 实例颜色、`MeshDepthMaterial`、`MeshNormalMaterial`、`MeshToonMaterial`、`MeshMatcapMaterial`、`ShadowMaterial`、`scene.overrideMaterial`、`scene.fog`（用 `renderer.fog` 体积雾）、`Object3D.renderOrder`、`Layers`、`CanvasTexture`、`CubeTexture`、`EdgesGeometry`/`WireframeGeometry`、`Icosahedron/Octahedron/Tetrahedron/Dodecahedron/Extrude/Lathe/Tube/ShapeGeometry`（`lathe`、`extrude` 在 `nova` 的程序化工具箱里）、各种 `*Helper`、`AnimationMixer`（用 `Animator`）。（输入侧不是 Three.js 的范围，nova 自己有：`input.gamepad(i)`、`input.actions`、`input.lockMouse(bool)`、`input.showCursor(bool)`、`quit()`，见 `docs/architecture/input.md`。）
- 已补上：`Material.vertexColors`（`color` 顶点属性，四种渲染模式一致）、`BufferGeometry.rotateX/Y/Z`、`applyMatrix4`、`applyQuaternion`、`toNonIndexed`、`Box3.setFromObject`、`Object3D.getObjectByProperty`。
- 点光源和聚光灯阴影、`LightProbe`、`RectAreaLight`。
- `OrbitControls`：旋转、平移、缩放、阻尼、距离限制；没有触摸输入。

## 约定

右手系、+Y 向上、相机看向 −Z、列主序矩阵（与 Three.js 相同）；单位是米和弧度（`PerspectiveCamera.fov` 是角度，与 Three.js 相同）。
