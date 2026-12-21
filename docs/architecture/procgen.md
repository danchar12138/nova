# procgen：程序化库、程序化音频与素材管线（P13）

主要在 TS（`lib/nova/procgen/`、`lib/nova/synth.ts`、`lib/shaders/nova/{noise,procmat}.slang`）和 Python 工具（`tools/nova_tools/{cmd_asset,asset_validate}.py`、`tools/asset_gen/`）里实现。可编辑实体的网格布尔由静态链接的 Manifold C++ 库执行，项目无需安装外部创作软件。`import { ... } from "nova"` 即可。

## 噪声：CPU 与 GPU 一致

`noise.{value3,perlin3,worley3,fbm3,ridged3}`（以及 2D 版 `noise.perlin2` 等）。CPU（`procgen/noise.ts`）和 GPU（`import nova.noise;`：`noisePerlin3`、`noiseFbm3`…）用**同一个整数哈希（PCG3D）、同一套格点、梯度表和五次平滑**，所以同一点同一种子的结果只差 32 位浮点舍入。`compareNoise({ count, seed })`（`gpucheck.ts` + `noise_check.slang`）在 GPU 上算 `count` 个随机点并与 CPU 比较，返回各函数的最大误差（实测 1e-7…7e-7，验收要求 < 2e-3，P13-2）。种子混入格点的 z 坐标（`iz + seed*747796405`），分形的第 i 层种子是 `seed + i*31`。

```ts
const h = noise.fbm3(x * 0.01, 0, z * 0.01, { seed: 7, octaves: 5 });   // -1..1
// GPU: import nova.noise;   float h = noiseFbm3(p * 0.01, 7u, 5, 2.0, 0.5);
```

## SDF 建模

`sdf.{sphere,box,cylinder,torus,capsule,cone,plane,ellipsoid}` 是形状；`union/intersect/subtract` 和 `smoothUnion/smoothSubtract/smoothIntersect`（带融合半径）是组合；`translate/scale/rotateX/Y/Z/offset/shell/twist/repeat/displace` 是变换。`displace(shape, fn)` 把任意函数（通常是噪声）加到距离上。`sdfToGeometry(shape, { min, max, resolution, iso, flat })` 用 **surface nets** 在 CPU 提取网格（每个穿过表面的格子一个顶点，法线来自场梯度，UV 是盒投影），形状在盒内时网格是封闭的、面朝外。分辨率 56 的杯子约 20 ms。

## 网格构造器

`triangulate`（耳切法，凹多边形可用）、`extrude(轮廓, 深度)`（沿 +z 拉伸，侧面平直，带盖）、`lathe(剖面, 段数)`（绕 y 轴旋转，剖面点 `[半径, 高]` 由下到上）、`loft(环列表)`、`tube(路径, 半径, 边数)`、`lsystem(公理, 规则, 次数)` + `turtle`/`lsystemGeometry`（F 前进，`+ -` 偏航，`& ^` 俯仰，`\ /` 滚转，`[ ]` 入栈出栈，`L` 记录叶子位置；返回的几何带 `.leaves`）、`mergeGeometries`（合并几何；输入必须有 position，缺 normal/uv 补零）。

## 可编辑实体与碰撞

```ts
import { EditableMesh, Mesh, Physics } from "nova";
const plate = EditableMesh.extrude([[-2,-1],[2,-1],[2,1],[-2,1]], 0.3, {
    holes: [[[-0.5,-0.5],[0.5,-0.5],[0.5,0.5],[-0.5,0.5]]],
});
const slopes = plate.bevelFace(0, 0.06, 0.04);
plate.insetFace(0, 0.03);
plate.extrudeFace(0, 0.02);
const mesh = new Mesh(plate.toGeometry());
const world = new Physics({ autoStep: false });
world.addBody(plate.toStaticMesh());
world.dispose(); // 使用结束后
```

- 长度用米。XY 轮廓沿 +Z 挤出；首尾不重复，内孔不可相交、相切或嵌套。面 0 为前盖，1 为后盖，侧壁按外环、孔环顺序追加。`face(id).rings` 返回顶点 ID；`vertex(id)` 读坐标。相邻面按反向边配对，不焊接同位置顶点。编辑保留选中面的 ID，返回新增面 ID，可继续编辑或分组着色。
- `toGeometry()` 为每个面角拆点，给出平法线、局部平面 UV（1 次/米）、`faceId` 和 `vertexId`。用 `mesh.geometry.getAttribute("faceId")!.getX(hit.face.a)` 把 `Raycaster` 命中映射回多边形，不能把三角形序号当面 ID。`toStaticMesh()` 按共享顶点导出相同三角形。两者都是快照；修改后替换网格、移除旧静态刚体并添加新刚体，应用相同位姿。
- `a.boolean(b, "union" | "subtract" | "intersect")` 返回新快照，不修改输入。布尔输入必须是封闭、有效的三角网格。结果可直接送入 `toGeometry()` 与 `toStaticMesh()`；渲染几何附带 `sourceMesh`（0 为左输入，1 为右输入）和 `sourceFaceId`，项目可按自己的需要恢复材质。当前布尔结果以每个输出三角形作为一个可编辑面，面数和后续局部编辑成本随网格复杂度增长。错误使用 `NV-GEOMETRY-0001` 或 `NV-GEOMETRY-0002`。实现与适用边界见 [ADR 0156](../decisions/0156-native-mesh-booleans.md)。
- `insetFace` 同时向内收外环、向外扩孔；`bevelFace` 是向外加高并收边，不削切旧侧壁。仅支持不改变环拓扑的斜接偏移。向外挤出和倒角都要求原面直扫范围无遮挡。失败抛出 `NV-GEOMETRY-0001`（`face`、`reason`），不提交部分修改。[边界与精度](../decisions/0155-editable-solids.md)。

## 散布与放置

`poissonDisk(宽, 高, 最小距离, 种子)` 和 `scatter({ area, spacing, seed, height, rules, exclude })`：泊松圆盘点依次过规则（高度范围、坡度范围、`density(x,z)` 概率、`accept` 自定义判断、缩放范围、`alignToGround`），多条规则都接受时按 `weight` 抽签；`exclude` 是 `[x, z, 半径]` 的禁入圆。结果 `Placement{rule, position, yaw, scale, normal}`，同一种子完全确定。用 `InstancedMesh` 显示大量放置。**实例矩阵的变化不会进光追结构，大批实例设 `mesh.traced = false`**（见 pitfalls 72）。

## 程序化材质

- **GPU**：`lib/shaders/nova/procmat.slang`（`import nova.procmat;`）：`procTriplanarWeights`、`procNoiseLayers`（按噪声分层混合）、`procWear`（边缘磨损掩码）、`procChecker`、`procBricks`。
- **CPU 烘焙**：`bakeTexture(宽, 高, (u, v) => [r, g, b])` 得到 `DataTexture`；现成的无缝图案 `patterns.{bricks,planks,roofTiles,stone,grass,plaster,dirt}`；`tileable(fn, x, y, 周期)` 把任意 2D 函数变成可平铺；`wearMask`。贴图烘焙一次，之后就是普通材质（`MeshStandardMaterial({ map })`），所以程序化材质在四种渲染模式下一致。

## 程序化动画辅助

`springStep`/`Spring`/`SpringVec3`（临界阻尼弹簧，跟随、抖动、相机缓动）；`ProceduralGait`（四足/双足的程序化步态：脚的 `planted`、`progress`，`update(dt, position, yaw, ground)`）。

## 程序化音频与光线追踪声学

`new Synth()` 是一个节点图：`osc(波形, 频率)`、`noise("white"|"pink", 种子)`、`adsr({attack,decay,sustain,release,hold})`、`decay(秒)`、`ramp(a, b, 秒)`、`add/mul/mix`、`lowpass/highpass/bandpass`、`delay`、`reverb`、`softClip`、`custom(fn)`；`synth.render(节点, 秒)` 得到 `Float32Array`（`synth.sampleRate` 默认 48000）。每个节点每个样本只算一次（备忘），所以同一个节点接到几个地方不会重复计算。预设 `synthPresets.{footstep,explosion,laser,wind,bell}`。结果用 `new AudioSystem().createSound(samples, rate, 1, name)` 变成可播放的声音。

`roomImpulse(physics, 声源, 听者, { rays, bounces, absorption, seconds })`：从声源向各方向发射射线，在物理几何上镜面反弹，每次射线穿过听者球就把剩余能量按到达时间（路程 / 343 m/s）记进回声图；回声图再调制噪声得到脉冲响应（先直达声、早期反射、然后混响尾）。`rt60(ir, 采样率)` 用 Schroeder 反向积分求混响时间（跳过直达声）；`convolve(干声, ir)`（FFT）得到湿声。小石室 rt60 约 0.4–0.5 s，大厅约 1.5–2 s（吸收系数不变）。这是**离线**计算（几千条射线几十毫秒到几百毫秒），不是每帧实时的；偏离 PLAN 里的 Steam Audio 见 ADR 0016。物理世界是单例，建几个房间要依次建、`physics.dispose()`。

## 素材管线：`nova asset`

```
nova asset gen <生成器> <request.json> [--project <目录>] [--out <目录>] [--timeout 秒]
nova asset validate <文件|目录> ... [--report out.json]
```

**插件协议（PLAN §7.5）**：生成器是任何能运行的程序（`.py` 用当前 Python，其他直接执行；也可以写 `mock`、`comfyui`、`image3d` 这样的名字，对应 `tools/asset_gen/`）。

- 请求（`request.json`）：`{"id": "crate1", "type": "texture|model|audio", "prompt": "...", "seed": 3, "params": {...}}`；`id` 只能是字母数字、`-`、`_`，`prompt` 非空，否则 `bad-request`（退出码 1）。
- 引擎把请求加上 `output_dir`（绝对路径）从 **stdin** 交给生成器，生成器把文件写进 `output_dir`，并在 **stdout 的最后一行**打印清单：`{"ok": true, "generator": "...", "files": [{"path": "crate1.glb", "kind": "model"}], "meta": {...}}`，失败是 `{"ok": false, "error": "..."}`。其余输出忽略（日志写 stderr）。
- `nova asset gen` 检查清单里的每个路径都在 `output_dir` 里且是文件（防止越界写），然后导入到 `<项目>/assets/generated/<id>/`，写出来源记录 `<id>.meta.json`（请求、生成器、耗时、时间），有 glTF 且引擎已编译时运行 `nova cook`，最后对导入的每个文件做**验证**，写 `<id>.validation.json`。验证有错误时退出码 2，最后一行 JSON：`{"nova":"asset gen","result":"ok|failed-validation|generator-failed|...","errors":N,"warnings":N,...}`。
- 自带的生成器：`mock`（`mock_generator.py`：纯 Python 合成贴图/模型/声音，无模型无网络，是协议的参考实现和验收用）、`comfyui`（`comfyui_adapter.py`：把 `texture` 请求交给本地 ComfyUI 的 API 工作流）、`image3d`（`image_to_3d_adapter.py`：把图片 POST 给一个返回 GLB 的图生 3D 服务，`NOVA_IMAGE3D_URL`）。后两个需要外部服务，自动验收只测它们在服务不可用时给出 `{"ok": false}` 的干净失败；协议本身由 mock 覆盖。

### 验证规则

`tools/nova_tools/asset_validate.py`（`RULES` 表就是规则清单）。每条发现是 `{severity: error|warning|info, code, where, message}`，message 带实测数字。引擎烘焙时的报告（`nova cook`，见 asset.md）的代码名保持不变，这里是它的超集：

| 对象 | 规则代码 |
|---|---|
| 文件 | `unreadable`、`no-geometry` |
| 尺度和朝向 | `scale-large`、`scale-huge`、`scale-small`、`axis`、`pivot` |
| 几何 | `triangles`、`triangles-excessive`、`nan-position`、`degenerate-triangles`、`index-out-of-range`、`buffer-range` |
| 顶点属性 | `missing-normals`、`missing-uv`、`missing-tangents` |
| 材质 | `base-color-dark`、`base-color-bright`、`metalness-intermediate`、`roughness-zero`、`emissive-bright`、`material-count`、`joints` |
| 贴图 | `missing-texture`、`bad-texture`、`texture-format`、`texture-npot`、`texture-large`、`texture-small`、`texture-blank`、`texture-unused`、`normal-map-invalid` |
| 声音 | `audio-silent`、`audio-clipping`、`audio-dc-offset`、`audio-rate`、`audio-short` |

`python tools/nova.py asset validate <目录>` 逐个文件打印（stderr）并写 `--report` JSON。故意做错的素材集 `tools/nova_tools/asset_samples.py` 为每个错误写了一个文件（P13-4），并带干净的对照文件（不能有任何警告）。
