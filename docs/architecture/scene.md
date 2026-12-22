# 场景对象与几何数据

实际实现为 `lib/nova/scene/`。场景是项目可操作的 TypeScript 对象树，渲染器按帧收集可见对象、变换和材质。不存在原生 scene 占位模块，也不强制 ECS。

Object3D 提供局部与世界变换、层级、可见性和遍历。Mesh、InstancedMesh、SkinnedMesh 与 VirtualMesh 的几何和更新路径不同，不能把属性存在理解成所有路径均支持同样语义。

顶点颜色采用线性 RGB 或 RGBA。Material.vertexColors 控制 RGB 乘色，vertexAlpha 独立控制 alpha 参与。导入、蒙皮、形态与虚拟页各有属性传递路径，修改后需按相应版本或 needsUpdate 协议通知。

二进制顶点打包、半精度转换、透明裁切和 UV 通道须用实际回读验证。普通几何与虚拟几何的范围见 [资源说明](asset.md)、[虚拟几何](vgeo.md) 与 [当前限制](../known-gaps.md)。
