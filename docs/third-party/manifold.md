<!-- nova-third-party: row="Manifold" version="v3.5.5" -->
# Manifold

仓库固定 v3.5.5，源码来自 `third_party/manifold`，许可为 MIT。Nova 把它静态编入脚本运行时，只经 `EditableMesh.boolean()` 提供并集、差集与交集。用户运行游戏无需安装 Manifold 或额外建模程序。

## Nova 边界

两个输入都需为闭合、有效的三角网格。Manifold 负责其拓扑合法性与布尔构造。Nova 传递双精度位置和输入面号，结果回到 Nova 的拓扑快照、渲染几何与静态碰撞三角形。输出渲染属性中的 `sourceMesh` 和 `sourceFaceId` 可用于恢复项目自己的材质分配。布尔结果的每个三角形作为一个可编辑面，复杂结果应先评估拓扑编辑和材质处理成本。

当前公共 API 不暴露 Manifold 类型、容差设置或 CSG 表达式树。失败通过 `NV-GEOMETRY-0001` 或 `NV-GEOMETRY-0002` 报告。无效输入不会变成部分结果。

## 构建与升级

Manifold 的可选二维模块、测试、Python 绑定和构建期下载均关闭。依赖仅从锁定子模块源码编译。升级时核对 Manifold 错误枚举、`MeshGL64` 面来源记录、MSVC 静态库配置、闭合网格构造与三种布尔结果，再运行 Nova 项目测试、工程验收和发行回放。
