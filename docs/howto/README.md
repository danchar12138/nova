# 怎么做：任务向指南

每篇是一个任务的最短可用做法：目标、前置、步骤（命令可直接复制）、怎么确认成功、失败时看哪里。命令、选项和 API 名都对照过代码；文中标"未验证"的是没有实际确认过的。设计原因看 `docs/architecture/` 和 `docs/decisions/`；依赖库本身的行为看 [docs/third-party/](../third-party/README.md)。

## 先读这个

| 指南 | 什么时候看 |
|---|---|
| [top-quality-and-performance.md](top-quality-and-performance.md) | 按项目需要查询固定档位、渲染参数与可选性能测量，不规定创作方向 |

## 开发流程

| 指南 | 什么时候看 |
|---|---|
| [reference-camera-motion.md](reference-camera-motion.md) | 相机快门内的位置、转向、滚转和 FOV 轨迹，以及薄透镜组合 |
| [reference-radiance-and-cinema.md](reference-radiance-and-cinema.md) | 原始场景线性读回、HDR 离线输出、失败保留与恢复 |
| [trial-evidence.md](trial-evidence.md) | 查询本地失败断言、保留回放修订和首次候选、记录交付 |
| [new-project-and-iterate.md](new-project-and-iterate.md) | 新建项目、热重载、用 `nova ctl` 实时操作和验证 |
| [screenshots-goldens-and-flip.md](screenshots-goldens-and-flip.md) | 截图、黄金图、FLIP 阈值，什么时候可以重新生成黄金图 |
| [shots-and-look.md](shots-and-look.md) | 标准机位、灰模、按区域画质测量、照片统计对比 |
| [record-video-mp4.md](record-video-mp4.md) | 录像（PNG 序列、拼图、mp4）和确定性回放 |
| [package-and-release.md](package-and-release.md) | 打包、自检、崩溃符号化、依赖审计、再分发许可 |
| [assets-gltf-procedural-ai.md](assets-gltf-procedural-ai.md) | glTF 导入与烘焙、程序化素材、AI 素材生成插件、音频格式 |
| [blender-headless.md](blender-headless.md) | 用项目可选的 Blender 后台脚本生成模型，输出后由 Nova 校验和烘焙 |
| [gameplay-recipes.md](gameplay-recipes.md) | 输入、物理、导航、动画、音频、界面、存档、确定性的短配方 |

## 渲染与 GPU

| 指南 | 什么时候看 |
|---|---|
| [upscaling-framegen-reflex.md](upscaling-framegen-reflex.md) | DLSS、FSR、帧生成、Reflex、动态分辨率、界面层 |
| [render-modes-and-denoisers.md](render-modes-and-denoisers.md) | 光栅、混合、路径追踪的选择；降噪器与调试视图 |
| [slang-shaders-and-materials.md](slang-shaders-and-materials.md) | 写 Slang 材质、自定义后处理、计算管线 |
| [virtual-geometry.md](virtual-geometry.md) | 虚拟化几何体的烘焙、流送与显存预算 |
| [virtual-textures.md](virtual-textures.md) | 虚拟纹理（文件和地形）、烘焙位移进虚拟几何 |
| [performance-and-vram.md](performance-and-vram.md) | 测性能、找瓶颈、控制显存 |
| [gpu-device-removed-and-validation.md](gpu-device-removed-and-validation.md) | 验证层报错、设备被移除（DRED）怎么查 |

## 维护

- 改了命令、选项或 API，就改对应的指南；指南和代码矛盾时以代码为准，并修指南。
- 新任务写成新文件并加到这里。
- 已知没做到的功能见 [docs/known-gaps.md](../known-gaps.md)。

GPU 测量与缺失数据的处理见 [查询 GPU 计时](gpu-timing.md)。

独立求解器的解析接触标定见 [参考接触诊断](reference-contact.md)。

曝光前 float32 EXR 导出见 [reference 辐亮度与离线交付](reference-radiance-and-cinema.md#曝光前-float-exr)，项目通过公共接口自主保存。

透射率、路径长度与零通道语义见 [体积吸收](volume-absorption.md)，包含真实数值复验入口。

reference 的 AO 语义与实际几何可见性见 [几何可见性](reference-geometric-visibility.md)。

- [材质实现边界观察](material-support.md)提供可选、无评分的公开诊断。
