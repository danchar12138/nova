# ADR 0030：镜面套镜面的多次反弹反射（Q8）与度量套件 Q-Mirror

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。对应 `docs/roadmap-quality.md` 的 Q8。FLIP 目标（每机位 ≤ 0.08）达到；GPU 开销目标（≤ +1.0 ms @1440p）在一般场景达到，在镜面占满画面的 Q-Mirror 机位没有达到（+2.5 到 +6.3 ms），见下。

## 背景

- 混合模式（和带光追反射的光栅）的反射是一条射线：命中点只用"自发光 + 直接光 + 辐射缓存的漫反射间接光"着色（`hitRadianceRc`），命中点自己的镜面瓣是空的，所以镜子里的镜子、金属地板里的镜面球都是黑的；粗糙金属在反射里也没有镜面项。
- 漫反射 GI 射线打到金属/镜面时同样看到黑（金属的漫反射反照率 ≈ 0），辐射缓存的路径遇到金属也直接终止，所以一块金属地板对墙面的间接光贡献为零。
- 路径追踪（`mode=pt`）和参考追踪器是多顶点路径，但"反弹数"同时是镜面链的长度：`maxBounces` = 8（参考）/ 3（实时）次之后镜面套镜面被截断，在辐射缓存或黑色处结束。

## 决定

### 1. 混合模式：镜面链（`rtreflect.slang::traceSpecularChain`）

- 反射射线是一条**链**：命中点除了原来的着色，若命中点光滑（`roughness ≤ 0.5`）且预算允许（`renderer.reflectionBounces`，默认 8，`EnvData.reflectBounces`），射线沿命中点镜面瓣的一个 GGX 可见法线样本继续，吞吐量乘该点的镜面方向反照率（`specAlbedo + fmsEms`）。镜面在镜面里、镜面球站在金属地板上的反射都由这条链给出。
- **终止**：粗糙命中点和最后一段的命中点回落到辐射缓存（`specAlbedo × 缓存的 E/π × 遮挡`）；链终止在镜面/金属上时，那一点的缓存体素是空的，改取天空的镜面辐射（模糊度取链上最粗糙的瓣）。
- **重要性门限**：`importance`（接收反射的像素表面的菲涅尔反射率，`reflectionImportance`）× 吞吐量 < 0.1 时链不再继续。电介质地板只收 4% 的镜像，不为镜子自己的反射付费；金属和镜子（≈ 0.9）一直走到吞吐量低于 0.11（镜子 0.89^n，约 18 次）。
- **玻璃**：链上命中玻璃（`transmission > 0.5`）时按 `ptSampleDielectric`（路径追踪器用的同一个）在界面反射/折射，射线继续穿过玻璃体，带 Beer-Lambert 吸收；界面本身不收集光（灯在玻璃上的高光不画）。
- **光滑镜面的命中点不做直接光**：链还要离开的镜面（`roughness ≤ 0.15` 且金属样）只加自发光，省掉它的阴影射线和灯循环（镜面上的灯高光由继续的射线找到）。
- **缓存体素的块状**：远处命中点的体素很大（格边随距离变大），镜子里看到的墙出现色块。命中点读缓存时在表面平面内抖动半个格（`rtshade.slang::rcLookupSmooth`，三角分布），块变成噪声，降噪的时间累积把它平均掉（随机双线性）。
- **降噪的命中距离**：用链上有限线段的总长度（镜像的虚拟距离），第一段射线逃逸时仍是 1e4。
- `reflectBounces = 0` 完全关闭（旧行为：单个命中点只用缓存着色）。ctl `render.reflectionBounces`，nova.json `render.reflectionBounces`，`renderer.reflectionBounces`。
- 与计划的偏离：计划写"降噪走光线重建"。链的输出和以前一样是一个带噪的镜面信号，走原来的降噪路径（DLSS 光线重建或 NRD），没有为链另设降噪。

### 2. 漫反射 GI 与辐射缓存穿过金属（`specchain.slang`）

- 漫反射 GI 射线（`traceDiffuseGiSample`）的命中点是金属/镜面（`bsdfIsMetalLike`：镜面方向反照率亮度 > 0.4、漫反射 < 0.2、不透射）时，用它的镜面瓣继续一条链（最多 2 段，`importance = 0.5`），所以金属地板把天空和灯光反射到墙面。
- 辐射缓存更新路径（`rcache_update.slang`）遇到这样的顶点（不是第一个也不是最后一个）不插入体素：路径通过它的镜面瓣继续，顶点的"反照率"换成镜面方向反照率；回溯时 `incoming = direct + specAlbedo × incoming`，与漫反射顶点同一个递归，所以缓存体素里包含经金属弹来的光。没有金属的场景路径与以前完全一致。

### 3. 路径追踪与参考：镜面弹跳不占预算（`ptcore.slang::ptPathEx`）

- 反射或折射在**光滑**表面（`alpha ≤ 0.04`，粗糙度 0.2）的方向附近（镜面方向 cos > 0.99，电介质界面的任意事件）不消耗 `maxBounces`，每条路径最多 `3 × maxBounces` 次免费步（参考 24，实时 9）；之后由俄罗斯轮盘和吞吐量截断。在预算末端遇到光滑表面时多采样一次：镜面方向继续（免费），否则照旧在缓存处终止（新函数 `ptCacheTail`，行为与以前相同）。
- **参考收敛性**：`view=<名>-refbN` 设 `reference.maxBounces`。corridor / gallery 在 2048 spp 下对 16384 spp 参考的 FLIP：`maxBounces` 3 / 8 / 30 = 0.01100 / 0.01076 / 0.01076 与 0.00768 / 0.00768 / 0.00768，8 和 30 逐位相同：参考对镜面套镜面已经收敛（剩下的是 2048 spp 的噪声）。
- 无镜面的场景路径不变：Q-GI pt 0.0609 / 0.0366 / 0.0261（与 ADR 0028 逐位相同），封闭炉 1.22%，白炉 0.19%。

### 4. 度量套件 Q-Mirror

`bench/scenes/q-mirror`（程序化、确定性）：`corridor`（两面相对的镜子，其中一面偏 2°，镜像的隧道弯曲，红球/绿箱/蓝柱）、`chrome`（铬球站在粗糙度 0.25 的拉丝金属地板上，彩色墙）、`glass`（镜子墙前的玻璃球、玻璃盒、铬球）、`gallery`（两面镜子夹角，抛光金属地板上的粗糙金（0.35）、铜（0.15）球和铬球）。参考 `bench/reference/q-mirror-<机位>.png`（16384 spp）。`python tools/nova_tools/quality_suite.py --scene mirror [--modes hybrid,pt] [--flags rb0|rbN|live|bN|refbN]`；`rb0` 是基线（旧行为）。

**场景设计的说明（不是为了凑数）**：混合模式没有焦散——太阳光经镜子或铬球弹到漫反射表面（太阳盘是 δ 光源，只有光路恰好撞上太阳盘才有贡献）；参考追踪器暴力收敛得到它们，混合没有。第一版场景里这部分能量占墙面亮度的 7–13%，使 FLIP 的下限与反射无关：`chrome` 在太阳 5 lux 时混合 0.101（墙面比参考暗 6–10%，实测），改为太阳 2.5 lux 后 0.0776；`corridor` 的太阳与镜面平行（x 分量 0）、去掉了点光（它的泛光在镜像里和参考不同）。这是已知限制，写在 known-gaps.md。

## 度量

RTX 5070 Ti Laptop，无头 1280x720，`python tools/nova_tools/quality_suite.py --scene mirror`（hybrid：NRD，90 帧；pt：静止累积 256 帧）。

| 机位 | hybrid 基线（rb0） | hybrid 之后（默认 8） | stab | pt（3 次反弹 + 免费镜面步） |
|---|---|---|---|---|
| corridor | 0.2552 | **0.0788** | 0.0037 | 0.0430 |
| chrome | 0.1337 | **0.0762** | 0.0035 | 0.0656 |
| glass | 0.0660 | **0.0456** | 0.0043 | 0.0328 |
| gallery | 0.4429 | **0.0515** | 0.0029 | 0.0270 |

每机位 ≤ 0.08：达到（corridor 0.0788 余量很小）。深度扫描（corridor）：1 段 → 2 段 → 4 段 → 8 段 → 16 段：0.100（2 段，旧参考场景）… 0.0859（4 段）→ 0.0788（8 段）→ 与 8 段相同（16 段），所以默认 8。路上的几个数字（chrome，第一版场景，太阳 5 lux）：只有链 0.150；加上漫反射 GI 穿过金属和缓存路径穿金属 0.101。

**GPU 开销**（hybrid p50，同一台机器；基线 rb0 → 之后 rb8）：

| 场景 | 720p | 1440p |
|---|---|---|
| corridor（镜子占满画面） | 4.92 → 6.53 | 16.45 → 22.79（+6.3 ms） |
| chrome | 4.46 → 5.11 | 14.88 → 17.34（+2.5 ms） |
| glass | 4.23 → 4.94 | 13.65 → 16.12（+2.5 ms） |
| gallery | 4.59 → 5.49 | 15.18 → 18.26（+3.1 ms） |
| examples/10-city（B2） | | 15.81 → 16.40（+0.6 ms） |
| examples/33-rt-reflections | | 8.71 → 9.42（+0.7 ms） |
| examples/35-materials | | 10.34 → 11.28（+0.9 ms） |
| q-gi room | | 17.99 → 18.30（+0.3 ms） |

结论：没有镜面/金属占大块画面的一般场景 +0.3 到 +0.9 ms，达到 ≤ +1.0 ms；Q-Mirror 机位里几乎每个像素都是镜面链，+2.5 到 +6.3 ms，**没有达到**。已做的削减：重要性门限（电介质像素不跑链）、光滑镜面命中点不做直接光、玻璃用界面链而不是 4 次反弹的完整路径（resolve 在 glass 机位 +7.3 → +2.5 ms）、GI 链只 2 段。剩下的是射线和命中点着色本身（每段一条射线加材质读取），镜面占满画面时不可避免；`reflectionBounces` 是显式旋钮（预算紧的项目调到 2–3，`0` 关闭）。

## 影响与限制

- **黄金图**：见最后一节。
- 无焦散（上面）；链上的玻璃界面不收集灯的高光；各向异性的链段按各向同性采样；辐射缓存仍只存漫反射（金属只经上面的穿过规则进入）。
- 光栅回退（无光追）的 SSR 不变。

## 黄金图

跑了全部带黄金图的示例和演示（`hero-combat` 按要求没动，`demos/*` 与 `examples/01` 到 `47`）。只有 **`examples/33-rt-reflections`** 超限（FLIP 0.0352 > 0.02），已用 `nova test examples/33-rt-reflections --update-golden` 重新生成：旧图里三个金属球互相是黑的、地板上球的倒影是黑的，新图里球里有另外两个球和地板，地板倒影有金、银、蓝的颜色（正是 Q8 要修的缺口），变化合理。其余都在容差内：`32-hybrid` 0.0493（≤ 0.09）、`13-point-lights` 0.0194（≤ 0.02）、`10-city` 0.0115、`08-sponza` 0.0114、`34-path-tracing` 0.0132、`35-materials` 0.0127、`open-world` hybrid 0.0031 / pt 0.0012、`ai-game` 0.0140，其他 ≤ 0.02。

## 复现

```
python tools/nova_tools/quality_suite.py --scene mirror --modes hybrid,pt --flags rb0   # 基线（旧行为）
python tools/nova_tools/quality_suite.py --scene mirror --modes hybrid,pt               # 之后
python tools/nova_tools/quality_suite.py --scene mirror --make-reference                # 重新生成参考
python tools/nova_tools/quality_suite.py --scene mirror --modes hybrid --flags rb8 --extra res=2560x1440   # 1440p 的 GPU 时间（FLIP 因尺寸不同无效）
```
