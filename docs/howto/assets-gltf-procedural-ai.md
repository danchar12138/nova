# 使用项目资产

`nova cook <项目>` 烘焙项目里的 glTF；显式文件列表可限定范围。检查每个文件的缓存状态和诊断。用 `GLTFLoader` 读取项目提供的资源，变换和动画由项目驱动。[烘焙格式与限制](../architecture/asset.md)。

程序生成时向 `bakeTexture` 传入项目采样函数，或组合几何与噪声；`Synth` 接收项目定义的节点图。音频支持 WAV、MP3、FLAC 和 Ogg Vorbis。`nova asset gen` 使用项目指定的外部程序或适配器；项目提供请求、工作流和输入，自己核实生成结果与许可。[接口协议](../architecture/procgen.md)。

`nova asset inspect 文件 --report .nova/structure.json` 输出各场景根节点数、网格节点数、按节点累计的三角形数和动画时间范围。报告保留节点、材质索引、骨架关节和包围盒。`largestAxisGapMeters` 是静态包围盒投影在各轴上最大的空白区间，零间隙不证明几何接触。范围来自文件声明和节点变换，缺失或归一化的范围记为 `null`。没有解码顶点、计算动画、蒙皮、变形或扩展实例。运行时还需观察实际姿态和空间关系。

`nova asset doctor 文件` 检查格式和几何。可选的 `<文件>.asset.json` 使用 `schema: "nova.asset-doctor/1"`，按需声明 `heightMeters`、`triangleBudget`、`baseTexelsPerMeter`、从细到粗的 `lods` 和 `rayTracing`。高度取场景静态包围盒，三角预算对场景引用的网格去重计数。来源和许可由项目核实，声明不证明授权。静音记录峰值，无法测量时为 `null`。

## 直接控制纹理采样

纹理数据、颜色空间、过滤与寻址由项目决定。 `buildMipChainRgba8` 可生成线性、sRGB 或 normal 链，采样设置按轴和用途分别生效。下面只演示公共接口，纹理内容由项目提供。

```ts
import { TextureLoader, createSampler } from "nova";
const texture = new TextureLoader().load("assets/surface.png");
texture.wrapS = "repeat";
texture.wrapT = "clamp";
texture.minFilter = "linear";
texture.magFilter = "nearest";
texture.mipFilter = "linear";
const sampler = createSampler({ addressU: "repeat", addressV: "clamp", filter: "linear", magFilter: "nearest" });
// Use sampler in a project pipeline, then release it when the project no longer needs it.
sampler.dispose();
```

各向异性上限只用于 min/mag/mip 全线性组合，显式最近点保留基础过滤。它不按显卡强弱改变配置。需要逐 texel 数据时也可在项目着色器中显式读取指定层。射线内置材质目前固定读 mip 0，此处不承诺消除所有移动闪烁。

## 检查 glTF 顶点色

`GLTFLoader` 为有 `COLOR_0` 的图元单独启用 `material.vertexColors`。颜色是线性乘数，不转换 sRGB，不把不带颜色的同材质图元染色。支持密集 VEC3、VEC4，分量为 `[0,1]` 的浮点或归一化无符号 8/16 位整数。无效颜色看验证报告中的 `vertex-color`。BLEND 模式及正裁切阈值 MASK 的顶点 alpha 自动参与覆盖，OPAQUE 不受影响。程序化材质的 `vertexColors` 仍只控制 RGB；如需透明覆盖，另设 `vertexAlpha: true` 和 `alphaTest` 或 `transparent`。`KHR_materials_unlit` 是无光照输出，不再套用反射率等 PBR 诊断。

```ts
import { GLTFLoader, Mesh, SkinnedMesh } from "nova";
const model = await new GLTFLoader().loadAsync("assets/model.glb");
model.scene.traverse(o => {
    if (!(o instanceof Mesh)) return;
    const source = o instanceof SkinnedMesh ? o.deformedGeometry.source : o.geometry;
    console.log(o.name, source.getAttribute("color")?.count, o.material.vertexColors, o.material.vertexAlpha);
});
```

模型更新后若共享材质拆成有色和无色两份，重新从对应网格获取材质。`BakedGeometry` 可以惰性展开为 `color` 属性供项目工具或虚拟网格再烘焙读取。对蒙皮使用绑定姿态源重烘焙不会自动附加当前动画。移除角色且不再使用其变形缓冲时显式释放 `deformedGeometry`，确认没有其他实例共用后再释放骨架等资源。
