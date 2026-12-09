# 怎么用虚拟纹理和烘焙位移

## 目标

让大量 4096² 以上的 PBR 材质只占一个固定大小的显存页池（`VirtualTextureSet`），给地形开 GPU 虚拟纹理（`Terrain({ virtualTexture: true })`），并把位移贴图/高度函数烘焙进虚拟几何（`VirtualGeometry.bakeDisplaced`）。

## 前置

- 容器文件写在 `<项目>/.nova/` 下（`.nova/vt/*.nvt`、`.nova/vg/*.nvg`）。
- 默认后端 DirectStorage（`dstorage.dll` 在 exe 旁，缺失自动走 CPU 线程）。
- 虚拟纹理是按需选用：不创建 `VirtualTextureSet` 的项目，没有任何开销，也没有改变任何画面。

## 步骤

1. 烘焙并用在材质上（程序化材质每个 3 张贴图：颜色、法线、ORM；图片用 `{ kind: "image", file, usage }`）：

   ```ts
   import { Mesh, MeshStandardMaterial, PlaneGeometry, Renderer, Scene, VirtualTextureSet } from "nova";
   const renderer = new Renderer();
   const scene = new Scene();
   renderer.virtualTextures.settings.poolMB = 192;   // 第一次用到虚拟纹理之前；文件虚拟纹理的总显存（2/3 颜色/ORM，1/3 法线）
   const set = VirtualTextureSet.bake(".nova/vt/materials.nvt", [{ kind: "stone", seed: 1 }, { kind: "wood", seed: 2 }]);
   const stone = set.material(0);
   scene.add(new Mesh(new PlaneGeometry(4, 4), new MeshStandardMaterial({
       map: stone.map, normalMap: stone.normalMap, roughnessMap: stone.ormMap, metalnessMap: stone.ormMap, aoMap: stone.ormMap, roughness: 1, metalness: 1,
   })));
   ```

   同一张虚拟纹理要在不同物体上用不同重复次数时，先 `texture.clone()`（`repeat`/`offset` 是纹理对象上的）。
2. 地形：`new Terrain({ size: 4000, virtualTexture: true })`。整块地形的反照率是一张 16384² 的虚拟纹理，页由 GPU 现算（`terrain_vt.slang`），地形块共用一个贴图对象；`renderer.generatedVirtualTextures.stats` 看页数和显存。
3. 位移：

   ```ts
   const rock = VirtualGeometry.bakeDisplaced(".nova/vg/wall.nvg", [{
       geometry: new PlaneGeometry(4, 3, 4, 3),
       displacement: { height: (u, v) => 0.5 + 0.5 * fbm3(u * 7, v * 5, 1.7, { seed: 5 }), scale: 0.3, maxEdge: 0.02 },
   }]);
   scene.add(new VirtualMesh(rock, 0, material));
   ```

   `maxEdge`（米）决定烘焙时的细分程度，三角形数由 `maxTriangles` 封顶。不用虚拟几何（比如要给普通 `Mesh`）时用 `displaceGeometry(geometry, options)`。
4. 示例 `examples/50-virtual-textures`，基准 `bench/scenes/{q-vt,q-vt-terrain,q-displace}`。

## 怎么确认成功

- `renderer.virtualTextures.stats`（以及 `.normals`、`.generated`）：`resident`/`poolPages` 页数，`coarse`（用了更粗 mip 的像素比例）和 `none`（只有尾部的比例）应在相机停下后几十帧内降到 0。
- `python tools/nova_tools/vt_suite.py`：200 张 4096² 材质对常驻 BC7 的 FLIP、帧时间差、显存和快速飞行的 pop-in 数据；`python tools/nova_tools/displace_suite.py`：位移虚拟网格对稠密网格/参考追踪器的 FLIP。

## 当前的限制（以代码为准）

- alpha 测试和混合材质不虚拟化；只有槽 0–4（颜色、金属/粗糙度、法线、遮挡、自发光）。
- 池满且全部在用时，最细的页拿不到，画面用更粗的 mip（不是黑块）；加大 `poolMB` 或降低相机速度。
- 位移是烘焙时的几何，运行时没有曲面细分。

## 失败时看哪里

- 材质没有贴图、日志有 `virtual textures: more than N textures in use`：加大 `settings.maxTextures`；`page table is full`：加大 `pageTableMillions`。
- 画面条纹或块状错位：DirectStorage 行距问题，用 `settings.backend = "cpu"` 对比。
- 法线像噪声：法线贴图必须是 BC5 的法线系统（`set.material(i).normalMap`，或图片源 `usage: "normal"`），不要把颜色纹理接到 `normalMap`。

## 相关文档

- `docs/architecture/vtex.md`、`docs/decisions/0032-virtual-textures-displacement.md`、`docs/howto/virtual-geometry.md`、`docs/howto/performance-and-vram.md`
