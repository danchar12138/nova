# 已知坑

计划书附录 A 是来自以往项目的经验；这里记录本仓库开发中新发现的坑。新增条目写在最后。

1. **同一块 GPU 会被 DXGI 枚举两次**（不同 LUID，名称和 PCI ID 相同），在参考机的 RTX 5070 Ti Laptop 上出现。选适配器时用 `EnumAdapterByGpuPreference(HIGH_PERFORMANCE)` 取第一个，并按（厂商、设备、名称）去重。
2. **`subprocess` 调用 `cmd /c call "path with spaces" && set` 时必须传整条命令字符串**，传列表会转义内部引号，cmd 无法解析。
3. **`cl` 的查找不使用传给 subprocess 的 `env` 的 PATH**：先用 `shutil.which("cl", path=env["PATH"])` 取完整路径再运行。
4. **`_CL_` 环境变量会追加到每次 cl 调用**，包括 `/WX-` 之类，可以悄悄关闭零警告规则。`nova build` 会清除它。
5. **Git Bash 里写文件**：长 heredoc 偶尔因为引号解析失败而整段不执行，大文件用编辑器工具写入。
6. **D3D12 调试层依赖 Windows 可选功能 Graphics Tools。** 即使用 Agility SDK 自带的 `d3d12SDKLayers.dll`，它运行时仍会加载系统的 `DXGIDebug.dll`（只随 Graphics Tools 安装）。缺失时 `D3D12GetDebugInterface` 返回 `0x887A002D`（`DXGI_ERROR_SDK_COMPONENT_MISSING`），从导入表里看不出来（它是 LoadLibrary 动态加载）。安装需要管理员权限：`Add-WindowsCapability -Online -Name Tools.Graphics.DirectX~~~~0.0.1.0`。
7. **测试里不要用"不存在的盘符"当失败路径**：参考机有 Z: 盘，测试曾在 `Z:\definitely\...` 真的创建了文件。要构造写入失败，用"普通文件当目录"。
8. **验证摘要必须报告实际生效的模式**，不能回显请求的模式；显式请求验证而调试层不可用时要硬失败，否则会产出"零错误"的假报告。
9. **创建描述符表后必须 `resizeDescriptorTable`。** NVRHI 的 `MutableSrvUavCbv`/`MutableSampler` 表创建时大小为 0，不调整就写描述符不会报错，但着色器读到未初始化的描述符（白图、GBV 报错）。
10. **push constants 大小必须等于着色器声明的大小。** NVRHI 断言 `byteSize == pushConstantByteSize`；引擎统一把参数块补齐到 128 字节再提交。
11. **Slang 的 `DescriptorHandle<T>` 在反射里是 `uint2`**，看不出具体资源类型；TS 侧用显式视图（如 `tex.uav`）表达读写意图。
12. **`FinalizationRegistry` 的清理回调需要宿主泵送 V8 平台任务**（`PumpMessageLoop`），否则泄漏检测永远不触发。
13. **`performance.timeOrigin` 必须固定为进程启动时刻**；每次热重载重算会让跨重载的耗时测量全部错误。
14. **把字符串 move 之后不要再用指向它的引用**（着色器重载日志曾因此文件名为空），先复制再 move。
15. **Python subprocess 里给 Windows 程序传带反斜杠的绝对路径**时，用原始字符串或 `pathlib`，避免转义被吞；bash heredoc 里的反斜杠和引号同理，复杂文本用编辑器工具写入。
16. **模板转换函数的 ADL 查找**：`toJs<T>` 的特化要在使用它的模板之前声明，生成的 `bind_structs.h` 因此先给出前置声明再包含模板。
17. **GPU 时间戳查询：相邻独立的 begin/end 对之间有约 4–5 微秒的间隙**，轻载帧里会占 20–40%，pass 之和对不上帧总时间。改成首尾相接（新 pass 的开始先于旧 pass 的结束写入），并取同一帧的 pass 与总时间配对。
18. **暂停时主循环仍要运行**：循环帧和模拟帧必须分开计数，暂停用 `hold` 包重新呈现上一幅画面；否则 GPU 围栏、截图等待、`time.step` 都会死锁或错帧。
19. **读写缓冲在参数块里必须传 `.uav`。** `DescriptorHandle<RWStructuredBuffer<T>>` 收到普通 `GpuBuffer` 会拿到 SRV 索引，在 NVIDIA 上"碰巧能跑"，但图的屏障不把它当作写入（相邻 dispatch 之间缺 UAV 屏障），表现为偶发的 `DXGI_ERROR_DEVICE_HUNG`。排查用 `nova run ... validation=gbv`：它会报 "Descriptor type doesn't match shader register type"。
20. **销毁资源后，描述符槽要等"正在录制的那一帧"完成才能复用。** 同一脚本帧里已录制的命令可能还带着旧索引；槽按 `currentFrame + 1` 退役，而不是 `currentFrame`。连续创建、销毁渲染器（测试套件）时，旧版本会偶发设备挂起。
21. **灯光方向以 `target` 为准（与 Three.js 一致）**：方向光和聚光灯从自身位置照向 `target`（默认在原点），旋转只在两点重合时使用；`light.lookAt()` 同时设置 `target`。
22. **没有 `scene.background` 时天空是黑色**（与 Three.js 一致）。以前显示环境光颜色，白色材质在纯环境光下会与背景融为一体。
23. **Streamline 的调用顺序有硬性要求**：`slInit` 之前不能创建 D3D12 设备（接口代理要在设备之前加载）；设备创建后第一个调用必须是 `slSetD3DDevice`（`DeviceDesc::onDeviceCreated` 钩子），否则日志出现 "D3D or VK API hook activated without device"；`slDLSSGGetState` 要在呈现线程上调用（呈现之后），放在渲染线程的别处会有警告。
24. **Streamline 和 FidelityFX 直接向命令列表写原生 D3D12 命令**，之后 NVRHI 的状态缓存失效：调用前用 `setTextureState` + `commitBarriers` 把资源放到给 Streamline/FFX 的状态，调用后 `clearState()`（GPU 层在原生命令之后做）。
25. **开发版 DLSS 模型会在画面上画水印**（"do not distribute"）：开发版 Streamline DLL 可以用，但 `nvngx_dlss.dll` / `nvngx_dlssg.dll` 必须是生产版。
26. **帧生成需要 Reflex 打点**，退出时要先关帧生成再多呈现几帧，再 `slShutdown`；Streamline 持有 `eValidUntilPresent` 标记资源的引用，所以交换链和设备必须在 `slShutdown` 之后释放，否则存活对象审计失败。
27. **`DXGI_FRAME_STATISTICS.PresentCount` 是独立的显示帧率来源**：Streamline 报告的 `numFramesActuallyPresented` 需要用它核对，两者一致才说明帧生成真的在出帧。
28. **着色器里的抖动噪声不能随帧变化**：逐帧不同的 ±0.5/255 噪声会让静态画面相邻帧的 FLIP 均值就达到 0.01。
29. **重新分配渲染目标（动态分辨率）要在录制任何本帧命令之前**，并且 GPU 层要让"已释放、命令已录制"的对象在退役窗口内仍可解析（`findRetired`），否则排队中的帧会报 `NV-HANDLE-0001`。
30. **`texture.write()` 的 `rowPitch: 0` 表示紧密排列**：GPU 层必须按 mip 的宽度换算，不能把 0 直接交给 NVRHI（调试层报 "rowPitch is 0 but dest has multiple rows"，一次 `validation=on` 的运行有 9 个错误）。
31. **Bash 工具里带多种引号的长 heredoc 会整段不执行**（报 "unexpected EOF while looking for matching"）：含中文、反引号和单引号的文档文本用 Write 工具写入。
32. **物理角色是世界里的刚体，射线会打中它**：射击、遮挡、视线都要用图层和 `layerMask`（角色放在自己的图层，射线掩码排除它），否则射线在距离 0 处命中射手自己。
33. **物理代价随"醒着的刚体数"增长，不是总数**：1.5k 醒着约 1 ms，12.5k 约 10 ms，5 万个全醒 250 ms 以上；连在一起的堆叠是一个岛，不能并行。性能场景要让大部分刚体睡着。
34. **测量性能必须带 `seed=1`**：不带种子的 `nova run` 用真实时间步长，一帧慢了下一帧的 dt 变大、模拟步数变多，越来越慢（死亡螺旋）；`nova bench` 总是带种子。
35. **`nova sim` 并行运行不能共享脚本打包缓存**：每个运行用自己的 `run-dir=`，否则一个进程在写 `main.js` 时另一个在读。
36. **`InstancedMesh.instanceMatrixNeedsUpdate = true` 而没有 `addUpdateRange` 表示整块重读**（5 万个实例每帧全部重打包）；只改了几个实例时用 `addUpdateRange(start, count)`。
37. **回放的断言表达式要返回布尔值**（`equals` 是 JSON 相等比较）；`sim.finish()` 只在 `nova sim`（`sim=1`）下结束运行，所以游戏要提供重开一局的办法（模板的 `restart()` 和 R 键），长回放才不会提前结束。
38. **导航群体的目标必须在网格 2 米以内**：玩家跳上物体或掉出边缘时 `setTarget` 抛异常；先 `nav.nearest(位置)` 再设目标。
39. **`templates/*/tsconfig.json` 含 `{{engine}}` 占位符**：直接对模板目录运行 `nova check` 必然失败；用 `nova new` 生成实例后再检查。
40. **测试里不要依赖墙钟时间（`performance.now`）**，也不要在热路径里 `console.log`；性能数字来自运行摘要的 `perf.game_ms_*`。
41. **DDGI 探针网格不能落在整数坐标上**：场景按整数搭建，y = 0 的地面会穿过探针，探针用自己的射线照亮地面，留下规则的星形亮斑。网格偏移 (0.31, 0.37, 0.43) 个格子（`kDdgiGridOffset`）。
42. **参考模式必须带 `frames=2 autoshot=2`**（例如 `mode=reference spp=N frames=2 autoshot=2`），否则引擎一直累积不退出；两次互相独立的估计用 `render.sampleOffset`（nova.json），不要把偏移加进 `firstSample`（会破坏累积平均）。
43. **EnvData 现在 80 字节、参数块已满**：新的绑定资源索引放进 EnvData 的保留字（`reserved2`），不要往根常量里加（≤128 字节）；改了 `// @struct` 后跑 `python tools/bindgen/bindgen.py`。
44. **轨道相机和会动的灯永远不会收敛**：DDGI 滞后、TAA 和光追反射都是时间累积；要测"静态画面稳定"（P7-5）必须让相机和光静止，并关闭会抖动的东西或用固定种子。
45. **纹理尺寸上限 16384**：参考图或截图的分辨率超过它会创建失败。
46. **读取 bindless 资源要在参数里绑定它**：只通过堆索引读的纹理或缓冲，GPU 层不知道它被用到，不会做状态转换（"touch" 技巧：把它作为一个不使用的参数绑定），否则调试层报资源状态错误。
47. **`active` 之类的变量名在 TS 里被遮蔽时不会报错，渲染只是静默地什么都不画**（P7 里 DDGI 的局部变量与成员重名）：新加的渲染 pass 要在 `nova bench` 之前先看一眼截图。
48. **mesh shader 管线没有隐式的 `SV_PrimitiveID`**：像素着色器要读它，mesh shader 必须把它当作图元属性写出（`out primitives PrimOut prims[]`，`prims[t].id = t`）；否则管线状态对象创建失败（"Failed to create a meshlet pipeline state object"）。`SetMeshOutputCounts` 只能调用一次，按算好的数量一次设置。
49. **DirectStorage 写入的缓冲要带 `BufferUsage.Streaming`**：它让缓冲在两个命令列表之间停在 COMMON 状态；否则 DirectStorage 写到处于其他状态的资源上，调试层报错或画面撕裂。
50. **虚拟几何的页池 ≤ 4 GB − 128 KB**（32767 页）：着色器里用 32 位地址。页池缩小时必须等在途加载写完再释放旧缓冲（`shrinkPool` 已处理）；一次性被其他进程挤掉 1 GB 以上显存时，重新分配约 0.4 秒的卡顿是系统换页造成的，分几次逐步施压则不会（见 vram-pressure）。
51. **按线程完成顺序写出的烘焙结果会把网格顺序打乱**：`vgBakeProcedural` 用顺序门（turnstile）按请求顺序写文件；在门里出错时先解锁再 `fail()`，否则死锁。
52. **`nova run` 不带 `headless=1` 会开窗口，管道输出时挂起**：脚本和验收里用 `headless=1`，或者 `nova bench`/`nova record`。
53. **bash 里写含引号的多行补丁会失败**：长补丁写成 `.py` 文件再运行，或者直接用编辑工具。
54. **DirectStorage 的 GDeflate 在 GPU 上解压，会和渲染抢 GPU**：每帧开始的页加载太多（128 页/帧、256 页在途）时，原生 1440p 无头运行在页池重建后帧时间从 8 ms 涨到 200 ms，最终设备超时（0x887a0006）；`maxLoadsPerFrame` 32、`maxPending` 64 是目前验证过的安全值。窗口 + DLSS 的帧更短，没有触发。
55. **NRD 的约定**：viewZ 向前为负、天空 1e30；`NRD_NORMAL_ENCODING 2`（法线+粗糙度打包）；运动矢量 `pixelUvPrev = pixelUv + mv`；漫反射命中距离在没有 GI 样本时固定 0.05，否则阴影会被糊开（有 GI 时 NRD 路径的阴影半影更软，已知）。
56. **DLSS RR 的缓冲类型**：法线+粗糙度打包成 ePacked 时标签是 `kBufferTypeNormalRoughness`，用 `kBufferTypeNormals` 会得到一张黑图；反照率、镜面反照率分别是 `kBufferTypeAlbedo`、`kBufferTypeSpecularAlbedo`。RR 只在窗口模式有，无头显式请求会被拒绝（ADR 0097）。
57. **`nova run` 的 `windowed=1` 无效**：只有 `nova bench` 接受；`nova run` 想开窗口就不要写 `headless=1`。
58. **ReSTIR 的结果不逐像素确定**：光源格网由 `InterlockedAdd` 填充，格内列表顺序随线程调度变化；混合模式的黄金图要留容差（FLIP 0.09），降噪稳定性用相邻帧测量。
59. **TLAS 原地更新要求实例布局不变**：实例数、网格、掩码变化就退回重建；蒙皮网格的 BLAS 必须以 allowUpdate 建立才能 refit，所以形变网格不能被"静态网格去重"。
60. **`renderer` 不是全局变量**：ctl `eval` 里用 `__novaRenderer`，或者像示例 05 那样自己写 `globalThis.renderer = renderer`。
61. **`mode=pt` 的累积键不能包含抖动**：TAA/DLSS 的抖动在帧常量的投影矩阵和 `jitter` 字段里，`computeReferenceKey` 会把它们混进去导致永远不收敛；路径追踪模式用 `computePtKey`（相机自己的视图/投影矩阵）。
62. **`rayOnly` 网格的实例标志是 0**：可见度缓冲的剔除看标志位 32、阴影级联看 16、前向 pass 看 `forward`；光追代理不能被任何光栅 pass 画到，但必须在 `slots` 里（TLAS 从 `slots` 来）。新加光栅 pass 时记得它们不是 `drawables` 的全部。
63. **ptcore 的 `bounces` 是“第一个表面之后的顶点数”**：传给 `ptPath` 的 `maxBounces` 是它减 1；`ptBounces` 必须 ≥ 1（无符号减法会下溢成 4294967295 次反弹）。
64. **`nova accept` 同时只能有一个实例**：它每次删除并重建 `build/_accept` 的克隆；用 `( … &)` 启动会被孤立，再开第二个就会互相破坏（P9 验收时发生过）。把它作为 `run_in_background` 的前台命令运行。

65. **`Animator.play` 对"已经在播的同一个片段"什么也不做**（只更新速度）；要从另一个时间点重新开始同一个片段，传 `{ restart: true, time }`（交叉淡化自正在播的那份）。运动匹配在同一片段内跳时间靠它。
66. **蒙皮顶点的关节序号只有 8 位**：一个 `Skin` 最多 256 个关节（权重也是 4 × 8 位，和为 255）。发丝的引导线骨架因此 ≤ 40 根 × 7 个关节；更大的骨架要拆成几个 Skin。
67. **脚的着地标注必须来自动画，不能来自 IK 之后的姿态**：脚锁定把脚钉在落点之后，IK 后的脚永远"不动"，用它判断着地会让脚永远不松开。`MotionDatabase` 在建库时从片段本身标注（脚高 + 地面速度）。交叉淡化期间要求两个片段都标注着地。
68. **蒙皮网格的 BLAS 只在这一帧蒙皮过时才 refit**：`GpuGeometry.skinStamp = frameIndex + 1`，`accel.ts` 比较它；新写的"隔帧更新"逻辑（`SkinnedMesh.updateInterval`）靠这一点省钱。`updateSkin` 现在返回是否真的写了顶点。
69. **Windows 上新文件要保存成 LF**：Python 的 `open(p, "w")`、某些编辑器写出 CRLF，`nova lint` 的文本规范会拒绝；脚本里写 `open(p, "w", encoding="utf-8", newline="\n")`，已经写出的用 `sed -i 's/\r$//'` 转换。
70. **脚锁定要在 `animator.update` 之后、写局部姿态之前读骨骼位置**：`readLocal`/`writeLocal` 会让蒙皮矩阵和模型矩阵失效重算，但 `boneMatrix` 读的是上一次写入之后的姿态；IK、物理混合、脚锁定按"动画 → 脚锁定 → 全身 IK → 物理混合 → 眼睛/头发/披风"的顺序叠加。
71. **MaterialX 的 `thin_film_thickness` 单位是微米，引擎的 `thinFilmThickness` 是纳米**；导入器已换算，手写 `.mtlx` 时别再乘。
72. **会变化的大批实例不要进光追结构**：`SceneAccel` 在实例数变化时整个重建 TLAS，35 000 个实例要 50 ms 以上（JS 桥上逐个实例传参）。植被、粒子网格这类每隔几帧就改变数量的实例集设 `mesh.traced = false`（只栅格化、投阴影贴图）；要让光线看到它们，另做一小批 `rayOnly` + `rayProxy` 的简化代理实例（有预算、限距离，`Vegetation` 就是这样做的，ADR 0031）。判断办法：`renderer.render` 耗时远大于 GPU 耗时时，先看 `renderer.accelStats.tlas` 是不是每帧都是 `build`。
73. **效果里的"自发光"不要按不透明度加权**：气体渲染最初把火的发光乘以 `sigmaFire / sigma`，烟一浓火就消失，画面是一团白烟；发光项独立于消光（`radiance += T · 发光 · dt`），散射项才按消光份额加权。
74. **`nova run` 与 `nova test` 的时间步长不同**：`run` 无头时每帧的 `time.delta` 是真实时间（几百 fps 时极小），`test`（黄金图）和验收用固定 60 Hz。按 `time.elapsed * 60` 触发事件的示例，在 `run` 里看到的和黄金图里的状态不一样；调画面时用 `nova test <示例> --update-golden` 再看 golden/default.png。
75. **缓冲/纹理在同一次 dispatch 里不能同时做 SRV 和 UAV**：气体模拟的 `spareR/spareW` 就是为了避免这个（D3D12 会静默地读到旧数据）。多遍的 ping-pong 要明确分出读和写的纹理。
76. **不要对同一个 `ParticleSystem` 以外的东西假设"池满"**：环形池满了之后最老的粒子被覆盖；`readback()` 里存活的判据是 `age < life`（每槽 12 个 float：posAge、velLife、attr）。
77. **房间声学要依次建、依次释放物理世界**：Jolt 的世界是单例，连续两次 `new Physics()` 会让两个房间的墙重叠在同一个世界里，`roomImpulse` 会同时碰到两个房间的几何。每个房间量完调用 `physics.dispose()` 再建下一个。
78. **`rt60` 要跳过直达声**：直达声的能量常常比整个混响尾还大，不跳过的话 Schroeder 曲线一开始就掉光，得到的混响时间只有几毫秒。`rt60` 从第一个非零样本之后 4 ms 开始积分。
79. **`lathe` 的剖面点必须由下到上**：绕轴旋转的三角形绕序由点序决定，从上到下写会得到面朝内的网格（光照全黑或反）。`extrude` 对轮廓方向不敏感（内部会统一成逆时针）。
80. **`sdfToGeometry` 只有在形状完全在采样盒内时才是封闭的**：盒边界切到形状时表面在边界处断开；盒要比形状大至少一个格子。多个 SDF 部件要先用 `union`/`smoothUnion` 合成一个场再提取，不要分别提取再合并（交叠处会穿插）。
81. **CPU 与 GPU 噪声一致的前提是整数运算一致**：JS 里的 32 位无符号运算要用 `Math.imul` 和 `>>> 0`，GPU 里是 `uint`；种子混入格点（`iz + seed*747796405`）两边必须同样做。改噪声算法时同时改 `noise.ts` 和 `noise.slang`，并跑 `compareNoise`。
82. **生成器清单的路径必须在输出目录里，且要是最后一行 stdout**：`nova asset gen` 拒绝越界路径（`bad-manifest`）并只读 stdout 最后一个以 `{` 开头的行；生成器的日志写 stderr，别在清单后面再打印东西。
83. **验证里的 PNG 内容检查只解码 8 位 RGB/RGBA、非交错、≤ 1024²**：其他布局只检查尺寸和压缩流是否完整（调色板和灰度图不会被误报成 `bad-texture`，但也不做空白和法线图检查）。
84. **打包版本里 `.nova/…` 和 `saves/…` 的写入被映射到用户数据目录**：`fs.write(".nova/x")` 在包里写到 `%LOCALAPPDATA%\<name>\x`，读取同样映射；所以档案里**不能**把要读的文件放在 `.nova/` 下（烘焙模型因此放在 `baked/`）。游戏自己的存档用 `saves/…`。
85. **着色器缓存的完整性取决于记录运行**：打包时只有记录运行里创建过的管线才在包里；游戏里“要按某个键才出现”的管线（切换渲染模式、画质、升采样器）必须靠 `package.record` 的参数组或更长的 `package.frames` 覆盖，否则包里运行到那里会得到一个脚本可见的错误（`is not in the packaged shader cache`），而不是卡顿。`nova package --verify` 只验证黄金帧用到的那些。
86. **打包版本的项目目录和引擎目录是同一个文件夹**：`engine:`/`bench:` 前缀的路径在包里解析到 exe 目录，档案按相对路径查；所以 `bakes.json` 的键去掉了 `@engine/`。想在包里读引擎仓库的文件（不是烘焙过的模型），要自己把它放进项目的数据目录。
87. **改完 Slang 着色器要重新记录**：开发缓存按依赖文件的内容哈希自动失效，打包缓存不会——`nova package` 每次默认重新记录（`--no-record` 只在确知着色器没变时用）。
88. **`nova.exe` 对 `slang.dll` 是延迟加载**：包里没有 slang*.dll，任何会创建 Slang 编译器的路径（缓存缺失时的回退）在包里都会失败；所有走 `Gpu::create` 的代码必须在 `packagedShaders` 时不创建编译器。新增依赖 Slang 的功能要先看 `engine/gpu/src/gpu.cpp` 的 `buildPipeline`。
89. **崩溃报告的符号化靠 PDB 的 GUID 和 age**：Shipping 的 PDB 每次链接都变；`nova package` 在打包时把当时的 PDB 复制到 `<name>.symbols/`，之后重新构建 Shipping 不会改动它。发布给玩家的每个版本都要留下对应的 `.symbols`，否则崩溃报告只能看到 `模块+偏移`。
90. **浸泡测试要用打好的包并且不要同时重新打包**：`--soak` 直接运行 `.nova/package/<name>/` 里的 exe；两小时里重新打包同一个项目会覆盖正在运行的文件。

91. **开发时往项目目录里写 `.json` 会触发热重载**：热重载监视项目里的文件，`saves/…` 下的存档写入会让游戏每次保存都重新加载脚本；开发时用 `.nova/saves/…`（不监视，打包版本同样映射到用户数据目录），或运行时加 `hot=0`。
92. **`dispose()` 要释放自己创建的计算管线**：`Atmosphere` 和 `HybridTargets` 曾经只释放纹理和缓冲，管线留给垃圾回收，切换渲染模式或销毁对象时日志里出现 `NV-LEAK-0001 ComputePipeline ... was garbage-collected without dispose()`。管线在第一次使用时懒创建，`dispose()` 要释放并置空，下次使用再创建。
93. **ASan 构建要用动态运行库 DLL**：`cmake --preset asan` 加 `/fsanitize=address`，可执行文件启动时需要 cl.exe 旁边的 `clang_rt.asan_dynamic-x86_64.dll`；`tests/CMakeLists.txt` 在构建后复制它，直接运行别的目标要自己把它放到 PATH。Windows 的 ASan 没有泄漏检测（`ASAN_OPTIONS=detect_leaks=0`）。
94. **子会话写的文件可能是 CRLF**：`nova lint` 对 CRLF 报错；演示项目由别的会话创建，提交前用脚本把 `.ts/.json/.rml/.md` 统一成 LF。
95. **窗口消息循环不能放在游戏线程**：装了会挂钩窗口消息的软件（Nahimic 等音频增强、覆盖层、录屏）的机器上，`PeekMessage` 里会有一次约 120 ms 的阻塞（栈在 USER32 的钩子回调里睡眠），游戏线程里的循环就卡一帧多。窗口现在由它自己的线程创建并跑消息循环，游戏线程不再碰 SDL 窗口调用；所有窗口相关的 SDL 调用（尺寸、销毁）必须留在窗口线程。排查方法：在 `PollEvent` 前后计时，卡住时对游戏线程做一次栈采样（挂起线程、`StackWalk64`）。
96. **计算 pass 的参数块上限是 128 字节（32 个 dword），句柄占 8 字节**：`resolve.slang` 的参数块已经满了，新缓冲不能再加句柄；辐射缓存的三个缓冲通过 EnvData 的 `rcache` 槽里的小表（堆序号）访问，只有它自己的 update pass 直接传句柄。新增功能先数字节，超限时报 `NV-GPU-0007`，之后脚本回调被暂停、渲染循环空转（帧计数飞涨而没有画面）。
97. **经堆序号访问的 UAV 缓冲要有栅栏**：只通过堆序号读的缓冲，GPU 层不知道上一个 pass 写过它，不会放 UAV 栏障；辐射缓存在写完之后派发 `rcache_touch.slang`（空着色器，缓冲作 UAV 参数）。注意 `nova run ... autoshot=N` 在 PT 模式遇到 `spp=` 保持退出时截图的帧号会晚于 N，取结果 JSON 里的 `shots` 路径，不要自己拼文件名。
98. **Slang 模块的 import 不会再导出**：`ptcore.slang` 引入了 `nova.rcache`，但用到 `NoCache`/`RcView` 的 `pathtrace.slang`、`rtreflect.slang` 仍要自己 `import nova.rcache;`，否则 `undefined identifier`，运行时参考路径追踪器整个失效（脚本故障，帧仍然输出）；改共用的着色器后要跑一次 `mode=reference`。
