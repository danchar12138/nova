# 怎么烘焙和使用虚拟化几何

## 目标

把高面数网格（程序化的或自己的 `BufferGeometry`）烘焙成 `.nvg` 簇层级容器，用 `VirtualMesh` 画出来，并控制流送后端、页池大小和显存预算。

## 前置

- 需要 mesh shader（`nova doctor` 的 `Mesh Shader Tier 1`）。
- 容器文件必须写在 `<项目>/.nova/` 下，否则抛 `NV-ASSET-0002`（`virtual geometry containers are written under <project>/.nova/`）。
- raster、hybrid 和 pt 共用光栅页池，每个渲染器只能绑定一个光栅容器（`NV-RENDER-0003`）。需要一起光栅绘制的网格可烘焙进同一个容器，用网格序号区分。
- v3.13.1 起，reference 可以同时追踪多个有完整内存源的容器，不启动光栅页池。它没有放宽光追显存或加速结构要求。`open` 仍只有光栅数据，不能拿来替代完整源。
- 默认流送后端是 DirectStorage（`dstorage.dll` 在 exe 旁，缺失自动走 CPU）。

## 步骤

1. 程序化网格（`kind`: `"rock" | "knot" | "terrain"`）。按有序输入与压缩选项复用烘焙结果。传入路径是缓存基名，实际文件路径读 `geo.path`，不再按网格数量猜测缓存有效性：

   ```ts
   import { Matrix4, MeshStandardMaterial, Renderer, Scene, VirtualGeometry, VirtualMesh } from "nova";
   const renderer = new Renderer();
   const scene = new Scene();
   const geo = VirtualGeometry.bake(".nova/vg/rocks.nvg", [
       { kind: "terrain", seed: 3, triangles: 1_500_000 },
       { kind: "rock", seed: 5, triangles: 400_000 },
   ]);
   scene.add(new VirtualMesh(geo, 0, new MeshStandardMaterial({ color: 0x7c8a55 })));          // 网格序号 0
   const rocks = new VirtualMesh(geo, 1, new MeshStandardMaterial({ color: 0x8a8378 }), 24);   // 24 个实例
   rocks.setMatrixAt(0, new Matrix4().makeTranslation(3, 0, 0));
   scene.add(rocks);
   ```

2. 自己的网格（glTF 导入的、生成的）用 `bakeMeshes`。`uv1`、`color` 与 `tangent` 可按网格独立选用；见下方扩展属性。每个几何要有 `position`（float3），无索引时按顶点顺序组成三角形。`normal`、`uv` 按网格独立保留，缺少时分别计算法线和填零。UV0 必须为有限的二分量数据，范围为 −65504 到 65504。文件名标记光栅数据、分组和压缩选择，改动后会烘焙新文件，旧文件不主动删除：

   ```ts
   import { TorusKnotGeometry } from "nova";
   const geo = VirtualGeometry.bakeMeshes(".nova/vg/torus.nvg", [new TorusKnotGeometry(1, 0.3, 400, 64)]);
   scene.add(new VirtualMesh(geo, 0, new MeshStandardMaterial()));
   ```

   也可以 `VirtualGeometry.open(路径)` 打开已有容器（没有光追代理，见下）。烘焙选项 `{ compress?: boolean; threads?: number }`，压缩默认开（GDeflate）。
3. 调整运行时设置（`renderer.virtualGeometry.settings`，也可写 nova.json 的 `"render": { "virtualGeometry": { "poolMB": 2048 } }`）：

   | 设置 | 默认 | 含义 |
   |---|---|---|
   | `errorPixels` | 1 | 簇的简化误差投影到这么多像素以内就画；调大更快更粗 |
   | `poolMB` | 0 | 页池大小（MB），0 = 显存预算 − 当前使用 − 1 GB 余量，上限 4 GB − 128 KB 和容器大小 |
   | `backend` | `"auto"` | `"auto"｜"directstorage"｜"cpu"`，nova.json 键 `render.vgBackend` |
   | `maxLoadsPerFrame` / `maxPending` | 32 / 64 | 每帧开始和在途的页加载数，别调大（pitfalls 54） |
   | `maxUploadsPerFrame` | 96 | 非阻塞时每帧处理的完成记录上限，含失败和 DirectStorage；0 暂停消费 |
   | `evictAfterFrames` | 8 | 细节请求的淘汰等待帧数。当前网格必需粗页可优先复用非必需页 |
   | `blocking` | false | 每帧等所有请求的页，用于确定性截图和黄金图（示例 31）；很慢 |
   | `occlusionCulling` | true | 两遍 HZB 遮挡剔除 |

4. 显存预算：nova.json `"render": { "vramBudget": 6144 }`（MB；0 或不写 = OS 允许的 80%），脚本 `renderer.vramBudget = 6144`。每 16 帧查询 DXGI；仅用于初始页池估算，运行中超预算会报告 `NV-RENDER-0005`，不自动缩池、降分辨率或改档。`renderer.videoMemory.degraded` 是表示超预算的历史字段。需跨机器比较时，显式设定相同 `poolMB`、`errorPixels` 和采样条件，记录实际驻留与失败。
5. 世界很大时用 `WorldPartition` 分块加载（每帧加载预算 `budgetMs` 2 ms），用法见基准场景 `bench/scenes/world-stream`。

## 怎么确认成功

- 烘焙日志：`virtual geometry: baked 3 meshes, 2.3M triangles, ... MB in ... s`（已存在时没有这行）。示例 31 还打印 `container: N meshes, P pages, ...`。
- `renderer.virtualGeometry.stats`（读回晚两帧）：`clusters`、`triangles` 大于 0；`backend` 是 `"directstorage"` 或 `"cpu"`；镜头停下后 `stableFrames` 持续增长、`pendingLoads` 归零说明流送稳定；`blocked` 持续为大数说明想要的页没进来；`overflow` 应为 false。
- `nova ctl eval code="JSON.stringify(__novaRenderer.virtualGeometry.stats)"`，以及 `__novaRenderer.videoMemory`。
- 调用者显式缩池时日志：`virtual geometry: the page pool shrank from A MB to B MB (video memory budget)`；池小于容器时：`... MB of pages stream through a ... MB pool`。
- 压测：`python tools/nova.py bench bench/scenes/vram-pressure runs=1 frames=1500 windowed=1 upscaler=dlss quality=quality`（场景注释里的命令）。

## 当前的限制（以代码为准）

- **光栅模式**：普通簇页只做不透明和裁切可见性。v3.17 起，开启 `castShadow` 且存在启用投影的透视太阳时，额外用完整源做投影，也可进入该模式的光追结构。只加载簇页不代表已具备完整光追可见性。
- **前向**：透明混合、项目 `SlangMaterial` 及需要前向折射的网格使用完整源，不再让前景当成不透明簇挡住背景。排序单位是实例，并非三角形。前向与太阳阴影都可能占用页池之外的几何内存；需要完整源却只用 `open` 时明确报 `NV-RENDER-0003`。详见 [ADR 0130](../decisions/0130-virtual-forward-and-shadow.md)。
- **hybrid 和 pt 模式**：非前向网格经 `VirtualMesh.rayProxies(x, y, z)` 的代理进入加速结构（`rayOnly`，只被光线看到；DDGI 探针光线、辐射缓存、局部灯阴影都追踪这个 TLAS）。**每个实例按视角大小（包围球半径 / 到相机的距离，`rayLodAngles` 0.02 和 0.09，15% 滞后）选一级**：`rayLodTriangles` 默认 2048 / 16384 / 131072 个三角形（不超过容器里该网格的三角形数），每级一个实例化网格，首次用到才生成。`mesh.rayLodTriangles = [8192]` 回到单级。**`bake` 和 `bakeMeshes` 烘焙的容器有代理，`open` 打开的没有**。代理与簇层级仍有几何差（最近一级 13 万面对 26 万面的网格）；参考追踪器（`mode=reference`）用完整的源网格（`referenceMesh()`）。代理是封闭不透明体，射线剔除它的背面（`rayCullBack`），所以代理比绘制表面略高的地方不会投自阴影；透射、双面、裁切或透明材质不作该背面剔除。
- 运动的实例有自己的运动矢量（保留上一次打包的世界矩阵）；实例每次改动整体重新打包；没有软光栅、虚拟纹理、VRS。
- 一次性被其他进程挤走 1 GB 以上显存会有约 0.4 秒卡顿（系统换页），逐步施压则没有（ADR 0011 第 10 条）。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| `NV-ASSET-0002` | 容器路径不在 `.nova/` 下 | 改成 `.nova/vg/x.nvg` |
| `NV-RENDER-0003` | 光栅使用第二个容器、光追、前向或投影缺源，或网格序号越界 | 合并光栅容器；光追使用带源的烘焙返回对象；序号小于 `geo.meshCount` |
| `NV-ASSET-0001` | `bakeMeshes` 的几何没有 `position` 或为空数组 | 检查几何 |
| `NV-RENDER-0003` 提示缺少光追源 | 用 `open` 打开，只有光栅页 | 需要追踪时从项目原始输入 `bake`/`bakeMeshes` |
| `NV-RENDER-0003` 提示 coarse pages | 同时提交的网格所需粗页超过池容量 | 启动前明确分配足够 `poolMB`，或由项目分批提交 |
| `NV-IO-0001` / `NV-ASSET-0003` | 页短读、读取失败、解压失败或表范围异常 | 查看页号、槽号和 `stats.pagesFailed`；同布局原文件恢复后重新渲染，布局改变时重新打开 |
| 画面很粗不变细 | 页池太小、`backend` 慢、`blocked` 大 | 调 `poolMB`，看 `stats.pendingLoads`；DirectStorage 约 9 GB/s，CPU 约 0.7 GB/s |
| 显存预算告警或细页未就绪 | 显存压力或流送未完成，不代表档位改变 | 记录 `videoMemory` 和页池统计；对照测试显式固定 `poolMB` 并检查驻留 |
| 设备被移除，DRED 停在操作类型 36 | DirectStorage GDeflate 间歇挂起 | `"vgBackend": "cpu"`，见 gpu-device-removed-and-validation.md |
| 改了 `nova.json` 的 `virtualGeometry` 无效 | 键必须在 `render` 段内 | `"render": { "virtualGeometry": { ... } }` |

## 相关文档

- 位移烘焙（`VirtualGeometry.bakeDisplaced`）和虚拟纹理：`docs/howto/virtual-textures.md`
- `docs/architecture/vgeo.md`、`docs/architecture/render.md`（虚拟化几何、EnvData 槽 19）
- `docs/decisions/0011-p8-virtual-geometry.md`、`0013-p10-path-tracing.md`（代理）、`0019-post-1.0-fixes.md`
- `docs/errors.md`（`NV-RENDER-0003`、`NV-ASSET-0001`、`NV-ASSET-0002`）、`docs/architecture/pitfalls.md`（48 到 51、54）
- `docs/third-party/directstorage.md`、`docs/third-party/agility-sdk.md`
- 示例 `examples/31-virtual-geometry`；基准 `bench/scenes/{b3-geometry,world-stream,stream-bench,vram-pressure}`

## 保留项目材质数据

v3.10 起，bakeMeshes 的内存源快照会把 UV0、UV1、颜色、切线和自定义逐顶点属性带到 referenceMesh 与 rayProxy、rayProxies。调用者之后修改原几何不会改写已烘焙的快照。每个属性的顶点数须与 position 相同，normal 为三个分量。基础容器没有新增预置内容。

版本 1 的光栅容器只存 UV0，v3.13 可按需写入扩展属性。两种格式从磁盘直接 open 都不会恢复原始光追源快照。简化代理未保证材质缝、轮廓或近似间接光与源网格一致，极低目标可能无法构建代理，v3.10.2 起会明确报错。边界详见 ADR 0113 和 ADR 0115。

## 运行中改变光追代理

```ts
mesh.rayLodTriangles = [256, 2048];
mesh.rayLodAngles = [0.05]; // 世界包围球半径与相机距离的比值，无量纲
mesh.rayLodTriangles[1] = 4096; // 下一次计算生效，不修改完整 reference 源
const proxies = mesh.rayProxies(0, 0, 5);
```

目标为正整数，实际三角形数取决于几何和简化器。阈值非负且按顺序排列。代理为空、配置非法或追踪时缺少原始来源会收到 NV-RENDER-0003。需要光追时请保留项目的原始输入，从 bakeMeshes 或 bake 取得容器，不要只用 open 载入光栅数据。无效配置可修改后重试，原档位不会被替换。

## 一次获取一致的射线属性

一般项目直接使用 VirtualMesh。v3.11 起，程序化源和简化代理均保留生成时的 UV0。自定义实现可以按需组合原始流：

```ts
import { native } from "nova-native";
const source = native.vgRaySource("terrain", 3, 512);
const uv = new Float32Array(source.uvs!); // 每顶点两个无量纲分量
const reduced = native.vgRayRemap(source.positions!, source.indices!, 128);
const original = new Uint32Array(reduced.sourceVertices!);
const indices = new Uint32Array(reduced.indices!); // 三角形引用压紧后的顶点
const u = Float32Array.from(original, (i) => uv[2 * i]); // 同一映射适用于其他项目属性
```

位置为米，目标为三角形数而非精确保证。单项读取仍可用。回归见 tests/projects/lib-tests/tests/virtual-ray-sources.test.ts。

## 自定义页流送（v3.12）

普通项目让渲染器管理页池即可。独立实现可用下面的原生接口；一个容器只配一个消费方。不要同时轮询渲染器使用的容器。页与槽从 0 编号，槽长为 `geo.pageBytes` 字节。以下为测试式阻塞读，实时项目应在每帧轮询一批。

```ts
import { native } from "nova-native";
import { BufferUsage, createBuffer } from "nova";
const pool = createBuffer({ size: geo.pageBytes, usage: BufferUsage.Storage | BufferUsage.CopyDst });
try {
    native.vgSetBackend(geo.id, "cpu", pool.id);
    native.vgLoadOrdered(geo.id, pool.id, [0], [0]); // 复用刚用过的槽，上传按图形命令排序
    while (native.vgPending(geo.id)) {
        for (const row of native.vgPollResults(geo.id, 1)) {
            if (row.errorCode) console.warn(row.errorCode, row.message);
            else console.log("page", row.page, "slot", row.slot);
        }
    }
} finally { pool.dispose(); }
```

仅成功页可发布。保留页池到待处理数归零；此时才可切换后端。旧 `vgPoll` 仍返回成功的页槽对，失败时单独抛错，不能在同一调用中丢失成功项。完整复验见 tests/projects/p7-render/tests/virtual-page-failure.test.ts。

## 扩展属性和透明裁切（v3.13）

`VirtualGeometry.bakeMeshes` 自动从项目的 `BufferGeometry` 读取 `uv1`（两个分量）、`color`（RGB 或 RGBA）和 `tangent`（xyz 或 xyzw），各属性须有限。三分量颜色和切线的第四分量补 1，Uint8、Uint16 颜色分别除以 255、65535。未提供扩展属性时保留原始版本 1；提供时按网格写入版本 2，旧引擎需升级才能读。不要把项目自定义属性或完整源快照当作已经存盘。`open` 可用于光栅绘制，完整光追仍需要源数据。

```ts
// geometry 和 texture 由项目提供。选择第二套坐标前先检查输入；引擎不代拟材质语义。
if (!geometry.hasAttribute("uv1")) throw new Error("missing authored UV1");
texture.channel = 1;
const material = new MeshBasicMaterial({ map: texture });
material.alphaTest = 0.5; // 项目自己定义裁切阈值，等于阈值时保留
const container = VirtualGeometry.bakeMeshes(".nova/vg/project.nvg", [geometry]);
scene.add(new VirtualMesh(container, 0, material));
```

裁切使用材质不透明度和基础贴图 alpha 的乘积，支持纹理变换；`vertexAlpha` 可再乘顶点 alpha，独立于 `vertexColors`。裁切不等于透明混合。材质变动后设 `material.needsUpdate = true`。打包时让项目走到每个实际使用的变体（包括是否启用裁切）。`native.vgBakeMeshStreams` 的底层用例见 tests/projects/lib-tests/tests/virtual-raster-streams.test.ts。线性读回和材质槽变化检查见 tests/projects/p7-render/tests/virtual-material-streams.test.ts。

### 切换离线与交互模式（v3.13.1）

退出 reference 后释放累积纹理和相应管线，清零 samples；同一个渲染器的采样目标、偏移、反弹次数、介质和快门轨迹等显式配置会保留。回到 reference 从所设偏移重新采样。如需改用其他设置，请显式赋值。`converged` 只表示采样数达到目标，不表示噪声或物理误差达标。

纯 reference 下 `virtualGeometry.active` 为 false。此前光栅模式建立的池和累计加载数可以保留，`stats.instances` 是当前光栅实例数，不统计完整光追实例。不要把 `poolBytes` 读作整张图的显存需求。回到光栅时仍检查光栅页是否可用，缺页不自动改成其他模式。
