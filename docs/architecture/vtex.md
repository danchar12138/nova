# vtex：虚拟纹理与烘焙位移（lib/nova/render/vtex.ts、lib/nova/scene/virtualtexture.ts、lib/nova/scene/displace.ts、lib/shaders/nova/vtex.slang）

虚拟纹理（VT）让场景里的大纹理（4096² 到 32768²）只占固定大小的显存页池：屏幕需要哪些 128×128 的页，就把哪些页从烘焙文件（颜色/ORM 是 BC7，法线是 BC5）流进池里，没到的页用更粗的 mip 顶上，不会出现黑块。材质像用普通纹理一样用它（`material.map = set.texture(0)`）。示例：`examples/50-virtual-textures`；基准：`bench/scenes/q-vt`（`python tools/nova_tools/vt_suite.py`）。决策与实测数据：ADR 0032。

```ts
const set = VirtualTextureSet.bake(".nova/vt/materials.nvt", [{ kind: "brick", seed: 1 }, { kind: "wood", seed: 2 }]);   // 程序化 PBR 材质，每个 3 张 4096² 贴图
const brick = set.material(0);                                                                                              // { map, normalMap, ormMap }
scene.add(new Mesh(geometry, new MeshStandardMaterial({ map: brick.map, normalMap: brick.normalMap, roughnessMap: brick.ormMap, metalnessMap: brick.ormMap, aoMap: brick.ormMap })));
```

## 容器（NVT1，engine/asset/include/nova/asset/vtex.h）

`header(64 B) | 目录（每张纹理 64 B）| 每张纹理：尾部 5488 B + 页数据`（版本 3）。页 = 144×144 texel 的 BC7 或 BC5（128 内部 + 每边 8 texel 边框，边框从相邻页复制，`wrap` 纹理绕回；BC5 的块也是 16 B，布局与 BC7 相同），36×36 个块，每个块行存 **768 B**（576 B 补到 256 B 对齐）——DirectStorage 的 texture region 请求和 D3D12 拷贝都要求 256 B 行距，不补会让每行错位（第一版踩过：横向条纹）。每页 27648 B；法线贴图烘成 BC5（目录标志位 4）：BC7 编码的法线在 FLIP 里比常驻 BC5 差得多；级别从细到粗、每级行优先。小于一页的层级（< 128 texel）不分页：每张纹理一个 64×64 的 BC7 **尾部**（7 级 mip，5488 B）永远常驻。纹理边长必须是 2 的幂（128–32768）。

烘焙（`vtBake`，多线程）：生成/读入图像 → 整个 mip 链（法线用重归一化的链）→ 每级整张 BC7 编码（`bcEncodeLevel`）→ 切成 36×36 块的页（边框来自整级编码后的相邻块，所以相邻页边界的双线性/各向异性采样是连续的）。文件名带内容哈希，源没变就跳过。程序化材质（石头、砖、木头、金属、苔藓、沙、瓷砖、熔岩、雪）是可平铺的 fbm 噪声：颜色（sRGB）、法线、ORM。

## 运行时（`VirtualTextureSystem`，`renderer.virtualTextures`）

- **三个系统**（`VirtualTextureSystem.of(tex)` 选，渲染器对 `VirtualTextureSystem.all` 逐个跑 feedback/流送）：`shared`（BC7：颜色、ORM，占 `poolMB` 的 2/3）、`normals`（BC5：法线贴图，占 1/3，共用同一份 `settings`）、`generated`（RGBA8，页由 GPU 生成器现算，见下，有自己的 `settings`，默认 64 MB）。每个系统有自己的页池、页表、反馈缓冲和加载器（同一个 `.nvt` 文件打开两次：BC7 句柄和 BC5 句柄各配一个 DirectStorage 队列）。着色器的 feedback 用 `table` 参数按槽的 `sampler[slot]` 过滤，每个系统只收自己的页。
- **物理池**：方形纹理（边 = 每行格数 × 144），拼 144×144 的页格（最多 113×113 格，约 253 MB）；`poolMB` 默认 192：shared 128 MB（6472 页）+ normals 64 MB。这是文件虚拟纹理的总显存预算，和场景里有多少张纹理无关。
- **页表**：`ByteAddressBuffer`，每张纹理每个页一个 uint：`格号 | 实际常驻级别 << 24`，`0xffffffff` = 没有。没常驻的页的表项指向最近的常驻**粗祖先**，所以着色器永远查到某个页：粗一点，不是洞。每张纹理最粗的分页级别钉住（不淘汰）。
- **材质槽编码**：`material.tex[slot] = 0xC0000000 | 纹理号`（`kInvalid` 是 0xffffffff，所以用 `(w & 0xF0000000) == 0xC0000000` 判断），`sampler[slot]` = VT 表的堆索引。只有槽 0–4（baseColor、金属/粗糙度、法线、遮挡、自发光）；alpha 测试材质不虚拟化（采样器 LOD 偏移会让镂空边缘闪）。
- **采样**（`vtex.slang`）：着色器按硬件的规则算 LOD（各向异性比率上限 `maxAniso`，N = ceil），在 1 级池上用 `SampleGrad`（梯度乘 2^-级别 / 池边长），相邻两级手动三线性，超出最后分页级别就和尾部混合；sRGB 在过滤后转线性。这样 VT 的结果和常驻 BC7 纹理的硬件各向异性采样相当（FLIP 数据见 ADR）。`surface.slang` 的 `sampleSlot`、`forward.slang` 的 `sampleSlotPs`、`rtscene.slang` 的 `sampleSlot0` 各有一个 VT 分支。
- **反馈**（自己的 compute pass，没有用 D3D12 Sampler Feedback：NVRHI 没有暴露它，而且我们的 VT 没有"每张纹理一个 D3D12 资源"可以绑 feedback map）：`vt_feedback.slang` 在可见度缓冲之后，每 4×4 像素取 1 个（每帧换抖动位置），重建三角形/uv/导数，对槽 0–4 的每个 VT 调 `vtRequest`，把需要的页在 feedback 缓冲里标 1，并统计总采样/用更粗级别的/只靠尾部的比例；`vt_compact.slang` 把标记收成列表（上限 8192）；`GpuBuffer.read` 异步读回（一轮在途，约 3 帧后到）。CPU 端 `update()` 收到列表后：触碰常驻页（LRU）、把缺的页和缺的祖先按"粗到细"排进**持久队列**（每帧开始 ≤ `maxLoadsPerFrame` 个，直到队列空或被新一轮替换）。
- **流送**：LRU 淘汰 `evictAfterFrames` 帧没用的页，淘汰前先把它和依赖它的细页的表项回退到父级。后端 `auto`：DirectStorage（texture region 请求直接写进池纹理，池用 `TextureUsage.Streaming` 创建，保持 COMMON 状态）或 CPU（3 个工作线程读页，`CmdWriteTexture` 写到 144² 暂存纹理再区域拷贝进池）。页表用脏块（64 项）上传。
- **回退**：页没到 → 更粗的祖先（最粗的一级钉住）→ 尾部（永远在）。统计 `coarse`（用了更粗级别的像素比例）和 `none`（只有尾部的比例）。

## 地形的 GPU 虚拟纹理

`new Terrain({ virtualTexture: true })`：整块地形的反照率是一张 16384²（0.25 m/texel，4 km 地形）的虚拟纹理，页**由 GPU 现算**（`terrain_vt.slang`：`terrainColor` 的 Slang 移植，同一个整数哈希噪声，高度 = 4 m 高度图缓冲 + 细节噪声），写进 RGBA8 池（第三个系统，`VirtualTextureSystem.generated`，页由 `VirtualTextureGenerator` 生成而不是从文件读）。页表、钉住、粗祖先回退、反馈、LRU 与文件 VT 完全相同；区别只是"加载"= 一次 144² 的 compute dispatch，同一帧内完成。地形块的 uv 改成世界坐标（`(x+half)/size`），所有块共用一个材质贴图对象，不再每块生成 128² 的 CPU 纹理。默认关闭，`examples/40-terrain` 不变。

## 位移（烘焙进虚拟几何）

`displaceGeometry(geometry, { height, scale, bias, maxEdge })` 沿法线位移：先按边长自适应细分（长于 `maxEdge` 的边在共享它的两个三角形里取同一个中点，所以没有裂缝；一条边 → 2 个三角形，两条 → 3 个，三条 → 4 个，最多 24 轮、`maxTriangles` 封顶），再按高度函数或高度图（双线性，可平铺）移动顶点，最后按新表面重算平滑法线（uv 接缝处的重合顶点共用法线和）。`VirtualGeometry.bakeDisplaced(path, [{ geometry, displacement }])` 一步做完并烘进簇层级（簇 DAG、流送、剔除都是 vgeo 现成的）。位移是**烘焙时**的几何，运行时没有曲面细分；细节程度由 `maxEdge` 决定，三角形数由虚拟几何的 LOD 负责在屏幕上收敛。细小的起伏要把 `renderer.virtualGeometry.settings.errorPixels` 降到 0.25（默认 1 会简化掉一个像素大小的起伏：q-displace 的 FLIP 0.065 → 0.014）。

## 已知限制

- VT 材质不能 alpha 测试/混合；只有槽 0–4 虚拟化（细节法线、清漆、置换等槽仍要用普通纹理）。
- 反馈每 4×4 像素采样一次：细于 4 像素的几何（草叶、细线）可能漏掉自己的页，会显示更粗的 mip，直到被别的像素带进来（`feedbackStep=1` 精确，代价是 4 倍的 feedback 开销）。
- 光线追踪里（`rtscene.slang` 的 `sampleSlot0`）VT 用零梯度，即最细级别的页（命中点的页没有常驻时用尾部/祖先），反射里的 VT 材质偏锐一点点。
- 软件采样与硬件采样核不完全等价（带法线贴图的近景比硬件锐约 27%，对常驻 BC 的 FLIP 0.03）；`settings.lodBias`（默认 0）可以整体偏糊，但对 FLIP 帮助很小（ADR 0032）。
- 一张纹理最多 9 个分页级别（32768² 到 128²）；页表默认 200 万项（法线一半）（共 4096² 的纹理 1365 项/张）。
- Sampler Feedback（D3D12 硬件）没有用：见 ADR 0032。
