# 虚拟几何：项目网格

`const geometry = VirtualGeometry.bakeMeshes(path, meshes, { compress: true });` 接收有序的 `BufferGeometry[]`。检查顶点、索引、UV、法线和可选流，再使用返回的 `geometry.path`。位移输入用 `VirtualGeometry.bakeDisplaced(path, items)`。实例化 `VirtualMesh` 时由项目选择网格与材质。

固定相机和预算，对比普通几何与虚拟化后的可见性、属性和阴影，分别检查页缺失与稳定帧。[容器、DAG 和限制](../architecture/vgeo.md)。
