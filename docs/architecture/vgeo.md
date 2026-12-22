# 虚拟几何

`lib/nova/render/vgeo.ts`、`lib/nova/scene/virtualmesh.ts` 与 `engine/asset/src/vgeo_*.cpp` 负责项目网格烘焙、页流送、簇层级和绘制。项目提供网格，不使用内置几何作品或恢复清单。

烘焙使用 meshoptimizer 分簇、分组与带误差的简化，建立 LOD DAG。页按依赖组织并提供常驻粗层。容器目录、版本与编码以原生头文件为准，旧文件不会自动获得新属性。

光栅页可存 UV1、顶点颜色和切线，但不存完整原始射线源。Reference 与可玩路径对射线源、代理和池的支持范围不同。文件 open 不能恢复会话中未写入文件的原始数据。选择简化代理会改变实际几何与传输，属性回归不能证明成像等价。

`VirtualMesh` 实例与普通网格共同参与渲染。屏幕误差、驻留、请求、页故障和实际可见簇应分别观测。读取失败、短页与粗层不足必须可见，不允许假装驻留或静默漏绘。显存预算报告不能成为自动降画质的依据。

完整格式细节见 `engine/asset/include/nova/asset/vgeo.h`。调用单位与接口见 JSDoc，回归位于 `tests/projects/lib-tests/tests/` 和 `tests/projects/render/tests/`。多容器光栅、排序透明、阴影、代理误差、并发与跨设备的 [限制](../known-gaps.md) 保持开放。
