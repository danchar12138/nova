# 环境与特效

项目决定是否组合大气、体积、地形、水、粒子与灯光。物理参数、采样和预算是计算条件，不是场景生成指令。

- `Terrain` 接收 `size` 与 `heightAt`，或项目 `maps`，并要求 `albedo`。可按层提供 `material`，或使用项目 `virtualTexture`。高度、材质分布和覆盖由项目定义。
- `Weather` 在显式数值 `WeatherState` 间插值。项目把结果连接到需要的系统；没有天气演出、自动灯光或降水组合。
- 水面由项目传入材质。粒子更新、密度场和体积积分见 `lib/nova/fx` 以及 [大气](atmosphere.md)。

## 自有体数据与模拟（v3.16.1）

`GasSimulation` 接受立方体边长 `size`（米），`resolution` 为每边 16..160 的整数，默认 96。超界、非整数和非有限请求明确报 `NV-GPU-0007`，不会取整或暗改网格。`loadDensity` 接收 x 最快的 Float32Array，长度为格数的三次方，密度非负且可用有限 half 表示。替换密度时热量和燃料归零，已有速度场保留。置 `timeScale = 0` 可静止显示，仅上传时不创建求解网格。恢复后会按耗散、速度和边界条件演化。无体数据且静止时不采样未初始化纹理。`dispose()` 后再次使用从空状态开始，保留发射器定义。

```ts
import { GasSimulation } from "nova";
const gas = new GasSimulation({ size: 2, resolution: 32 });
gas.timeScale = 0;
gas.loadDensity(new Float32Array(32 ** 3).fill(0.25));
renderer.effects.add(gas);
```

这是可玩模式的体积效果，不是 `reference` 异质介质。上传语义见 [ADR 0129](../decisions/0129-half-and-volume-upload.md)。v3.20.1 同时支持透视和正交机位，后者按偏心投影的近裁面起算，气体到不透明接收面截止；正交着色器需单独录制。每段在消光不变假设下积分散射与发光，累积光学厚度而非连乘近 1 透过率；没有固定透过率下限。火色是经验函数而非光谱测温。发射器缓冲随源表增长，体素数乘活动源数影响成本；未实现稀疏调度。见 [ADR 0136](../decisions/0136-gas-ray-integration.md)。

## 高程计算与项目分布

`nova world bake <高程.npy> --cell <米> --out <文件.nwm>` 读取方形高程数据，`--steps 0` 保持原高程。NWM2 只存十一层：高程、坡度、坡向、曲率、汇流面积、填洼深度、项目道路与建筑遮罩（不传则为零）、沉积量和两个流向分量。旧 NWM1 不兼容。项目使用 `WorldMaps.load` 读取数据，按需提供 `VegetationSpecies.densityAt(x, z)`，返回 0–1 的概率乘数。引擎不推断地质、气候、生境或植被层次。
