# 测量性能与显存

质量参数、输出分辨率和预算由项目声明。优化前保存输入与设置，优化后复查同样的输出断言。调整采样、代理、分辨率或渲染路径会改变测量条件，需要分别报告。

## 运行与定位

```powershell
python tools/nova.py bench D:/work/game runs=3 frames=300
python tools/nova.py ctl perf.get
python tools/nova.py ctl graph.get
```

`nova bench` 使用固定种子，记录帧时间分位数、逐 pass GPU 时间、显存和运行配置。结果保存在项目 `.nova/bench/history.jsonl`。nova.json 的 `bench` 预算超限返回退出码 3，未声明预算不由工具补造目标帧率。

`perf.get` 的 `cpu_ms` 区分脚本与渲染线程。`gpu_ms` 是独立的整帧 GPU 时间，`passes_available` 表示逐 pass 数据是否完整。可用时 `passes_frame` 标记对应帧。查询池耗尽时继续完整渲染，`passes` 为空，`passes_frame` 与 `passes_gpu_ms_sum` 为 null，并报告 `NV-GPU-0007`。不能将缺失读数当成零或据此计算比例。

用 `Renderer.graphicsSnapshot()` 核对实际渲染尺寸和路径。用 `sceneSnapshot()`、`info`、`accelStats` 与 `videoMemory` 定位资源数量、上传、加速结构重建和驻留压力。只有测量证据可以支持瓶颈结论，源码中的循环或逐帧分配本身不能证明泄漏。

## 资源与观测边界

- 相同几何与材质可共享，适合相同几何的实例可用 `InstancedMesh`。只有变更的矩阵需要 `addUpdateRange(i)`。是否合并与使用代理取决于项目输入及实际成本。
- `traced=false` 会改变光线可见性，不能作为保持输出不变的通用优化。代理误差、纹理压缩和细节裁剪均需要单独验图。
- `renderer.vramBudget` 是诊断预算，`videoMemory` 的 `usageMB`、`budgetMB` 与 `degraded` 记录压力。超预算不自动缩池、降分辨率或更换模式。degraded 字段表示超预算。
- 物理成本随活动刚体、接触和约束拓扑变化。缓存、流送、首次编译和重建可能产生长尾，短时均值不足以证明长期稳定。
- CPU 函数级分析使用 `nova build --config profile` 与匹配的 Tracy 分析器。Profile 的控制接口只读。分析器连接和采样环境的未验范围见 [Tracy](../third-party/tracy.md)。

设备移除、验证层与流送问题见 [GPU 排查](gpu-device-removed-and-validation.md)。计时资源的具体协议见 [GPU 计时](gpu-timing.md)，实现和未验范围见 [渲染结构](../architecture/render.md) 与 [已知限制](../known-gaps.md)。
