# 素材：glTF 导入、程序化生成、AI 生成插件与音频

## 目标

三条路得到可用素材：导入现成 glTF（并知道哪些扩展会被支持、哪些被丢掉）；只用代码生成网格/贴图/声音；通过 `nova asset gen` 的插件协议让外部生成器（含自带的 mock）出素材，并自动验证。

## 前置

- 引擎已构建；`nova asset` 是 Python 工具，mock 生成器需要 numpy（本机实测可用）。
- 资源放在项目目录里（`assets/`、`sounds/` 等），脚本里用**相对项目目录**的路径。

## 步骤

最短配方（导入 glTF 并确认）：

```
nova cook D:/work/mygame            # 烘焙项目里所有 glTF，最后一行 JSON 含每个文件的状态和验证发现
```
```ts
import { GLTFLoader } from "nova";
const gltf = await new GLTFLoader().loadAsync("assets/crate.glb");   // 带骨骼的还有 gltf.animator（见 tests/fixtures/templates/third-person/src/main.ts）
scene.add(gltf.scene);
```

1. **导入 glTF 2.0**（`.gltf`/`.glb`）。`GLTFLoader.loadAsync(路径)` 会按需烘焙；`loader.scale = 0.01`（厘米转米，烘焙缩放，默认 1）。**贴图默认块压缩**：不小于 256×256 且边长是 4 的倍数的贴图烘焙成 BC7（颜色/数据）、BC5（只被法线槽用的法线图）、BC4（只被遮挡槽用的灰度图），带完整 mip 链，显存约为 RGBA8 的 1/4；更小或不对齐的仍是 RGBA8 + mip。要关：`loader.compress = false`（单个模型）、`nova cook <项目> compress=0`、nova.json `"assets": { "compressTextures": false }`（整个项目）。需要在 CPU 上读/混合 `texture.data`（`mixMaterials`）时先关掉。自己的图片：`new TextureLoader()` 默认同样压缩（`loader.compress = "bc5"` 给法线图），`DataTexture`/`bakeTexture` 的结果调 `compressTexture(tex)`。
2. **预烘焙与检查**：`nova cook <项目> [资源...] [scale=x]`。结果缓存在 `<项目>/.nova/cache/<名>-<内容哈希>.nbake`（`NBK1` 格式，**当前格式版本 4**；无改动时只做哈希，几毫秒，状态 `cached`，首次是 `cooked`）。烘焙时的验证发现（`NV-ASSET-0004` 警告，如 `scale-large`、`axis`、`missing-texture`、`unsupported-extension`）在摘要 `findings` 和日志里。
3. **当前支持的 glTF 扩展**：`KHR_materials_clearcoat`、`_ior`、`_emissive_strength`、`_unlit`、`_transmission`、`_volume`、`_sheen`、`_specular`、`_anisotropy`、`_iridescence`、`KHR_texture_transform`、`KHR_lights_punctual`、`KHR_mesh_quantization`。**扩展自带的贴图**（`transmissionTexture`、`thicknessTexture`、`sheenColorTexture` 等）只导入因子，并有警告。`KHR_texture_transform` 的旋转只支持 0° 和 180°。**不支持**（给 `unsupported-extension` 警告，不会静默丢）：`KHR_materials_dispersion`、`_diffuse_transmission`、`_volume_scatter`、`_pbrSpecularGlossiness`、`_variants`、`KHR_draco_mesh_compression`、`EXT_meshopt_compression`、`KHR_texture_basisu`/webp/avif。导出时关掉 Draco/meshopt 压缩。
4. **只验证不烘焙**：`nova asset validate <文件|目录> [--report out.json]`。每个文件一行 `N errors, M warnings, K notes`，下面是 `[error|warning] 规则码 @ 位置: 消息`（带实测数字）。有 error 退出码 2。规则表在 `tools/nova_tools/asset_validate.py` 的 `RULES`（尺度、朝向、NaN、越界索引、缺法线/UV/切线、贴图空白/非 2 的幂/假法线图、声音静音/削波/直流偏移…）；PNG/JPEG/WAV/glTF 都能验证。
5. **程序化生成（零外部文件）**，全部 `import { ... } from "nova"`，写法取自 `examples/44-procgen/src/main.ts`、`examples/43-village/src/main.ts`：
   ```ts
   const table = bakeTexture(256, 256, (u, v) => patterns.planks(u, v, { seed: 3 }));               // CPU 烘焙贴图
   const body = sdf.subtract(sdf.cylinder(0.8, 0.95), sdf.translate(sdf.cylinder(0.68, 0.95), 0, 0.15, 0));
   const mug = sdfToGeometry(sdf.smoothUnion(body, handle, 0.08), { min: [-1.2, -1.1, -1.2], max: [1.8, 1.1, 1.2], resolution: 56 });
   const h = noise.fbm2(x * 0.012, z * 0.012, { seed: 1, octaves: 5 });                            // CPU/GPU 一致
   const tree = lsystemGeometry(lsystem("A", { A: "F[&+FA][&-FA][&/FA]" }, 3), { angle: 30, length: 0.7, radius: 0.1, taper: 0.7, shrink: 0.82, jitter: 0.3, seed: 5, sides: 5 });
   const spots = scatter({ area: [-48, -48, 48, 48], spacing: 17, seed: 1, height: heightAt, exclude: [[0, 0, 11]],
       rules: [{ name: "house", maxSlope: 0.12, scale: [0.85, 1.25] }] });                         // 泊松圆盘 + 规则
   ```
   要点：SDF 的采样盒要比形状大至少一个格子才封闭（坑 80）；`lathe` 剖面点从下到上（坑 79）；大批实例用 `InstancedMesh`，会变的实例集设 `mesh.traced = false`（坑 72）。GPU 噪声：着色器里 `import nova.noise;`，`compareNoise({ count, seed })` 自检。
6. **AI/外部生成器**：
   ```
   echo {"id":"crate1","type":"model","prompt":"wooden crate","seed":3} > req.json
   nova asset gen mock req.json --project D:/work/mygame
   ```
   - 请求：`id`（字母数字、`-`、`_`）、`type`（`texture|model|audio`）、`prompt`（非空）、`seed`、`params`；否则 `bad-request`（退出码 1）。
   - 生成器 = 任何可执行程序（`.py` 用当前 Python）或名字 `mock`/`comfyui`/`image3d`（`tools/asset_gen/`）。引擎把请求 + `output_dir` 从 **stdin** 交给它；它把文件写进 `output_dir`，并在 **stdout 最后一行**打印清单 `{"ok": true, "generator": "...", "files": [{"path": "crate1.glb", "kind": "model"}], "meta": {}}`（失败 `{"ok": false, "error": "..."}`），日志写 stderr。路径越出 `output_dir` 会被拒绝。
   - 引擎导入到 `<项目>/assets/generated/<id>/`，写 `<id>.meta.json`（来源记录）和 `<id>.validation.json`，对 glTF 自动 `nova cook`，对每个文件做验证；有 error 退出码 2。`mock` 纯 Python 合成：贴图（砖/木板/石/草/噪声）、模型（crate/barrel/ball/tower，1 m 尺度）、声音（beep/hit/noise），种子决定结果。`comfyui`、`image3d` 需要外部服务（未验证，自动验收只测"服务不可用时干净失败"）。
7. **音频格式**：`audio.load("sounds/step.wav")` 支持 **wav、mp3、flac、ogg（Vorbis）**（miniaudio 解码，OGG 用 stb_vorbis）；不支持的格式报 `NV-AUDIO-0001`。程序化音频：`new Synth()` + `synthPresets.{footstep,explosion,laser,wind,bell}`，`audio.createSound(samples, rate, 1, name)`；`roomImpulse`/`convolve`/`rt60` 见 `examples/45-procedural-audio`。`nova asset validate` 的声音规则只检查 WAV。

## 怎么确认成功

- `nova cook` 摘要 `"failed":0`，目标文件状态 `cooked`/`cached`；`findings` 为 0 或你认可的警告。
- `nova asset gen` 摘要 `"result":"ok","errors":0,"cooked":true`，`assets/generated/<id>/` 下有素材（实测：mock 出 `crate1.glb` + 贴图，0 errors 0 warnings，随后 `nova cook` 返回 `cached`）。
- `nova asset validate` 退出码 0。对故意做坏的素材集（`tools/nova_tools/asset_samples.py`）实测会点名 `index-out-of-range`、`texture-blank`、`audio-clipping`、`degenerate-triangles` 等并退出码 2。
- 代码生成：`nova run <项目> headless=1 frames=30 autoshot=30` 后看截图；`ctl perf.get`/摘要 `perf` 确认帧耗时没爆。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| 贴图在远处/暗处有块状色带、法线图高光发散 | BC7/BC5 是有损的（PSNR 约 40–50 dB，噪声很大的数据贴图更低） | 对比 `compress = false` 确认；个别贴图关压缩，或在 DCC 里改成更平滑的内容 |
| `unsupported-extension` 警告，材质缺效果 | 用了不支持的扩展（Draco、色散…） | 导出时去掉；或在代码里用 `OpenPBRMaterial` 手工补 |
| 模型巨大/极小、倒着 | `scale-large`/`scale-small`/`axis`：单位是厘米，或 Z 向上 | `loader.scale`/`nova cook scale=0.01`；DCC 里改 Y 向上 |
| 模型黑/白，贴图缺 | `missing-texture`/`bad-texture`，外部贴图路径错 | 用 `.glb`（内嵌）或保证 `.gltf` 旁的贴图在 |
| 蒙皮模型不动 | 没取 `gltf.animator` 或没每帧 `animator.update(dt)` | 见 [gameplay-recipes.md](gameplay-recipes.md) 的动画配方 |
| `nova asset gen` 退出码 1，`bad-request` | id 含非法字符或 prompt 为空 | 改请求 |
| `bad-manifest` | 清单路径越界，或最后一行 stdout 不是 JSON | 生成器日志写 stderr，清单必须最后一个 `{` 开头的行（坑 82） |
| `generator-failed` / 超时 | 外部服务不可用；默认超时 600 s | 看 stderr；`--timeout 秒` |
| `failed-validation`，退出码 2 | 生成的素材有 error（NaN、越界索引、损坏文件） | 读 `<id>.validation.json`，改 prompt/种子或生成器 |
| `NV-AUDIO-0001` cannot decode | 非 wav/mp3/flac/OGG Vorbis，或文件损坏 | 转成 wav/ogg |
| `lathe`/`sdfToGeometry` 网格面朝内/断开 | 剖面点顺序反，或采样盒切到了形状 | 见步骤 5 要点 |

## 相关文档

- [docs/architecture/asset.md](../architecture/asset.md)（格式、纹理压缩策略、扩展表、验证报告）、[procgen.md](../architecture/procgen.md)（程序化库、插件协议、验证规则全表）、[audio.md](../architecture/audio.md)、[pitfalls.md](../architecture/pitfalls.md)（72、79–83）
- [docs/decisions/0016-p13-procedural-assets.md](../decisions/0016-p13-procedural-assets.md)、[0019-post-1.0-fixes.md](../decisions/0019-post-1.0-fixes.md)（OGG、glTF 扩展）、[0024-block-compressed-textures.md](../decisions/0024-block-compressed-textures.md)（BC7/BC5/BC4）
- 示例：`examples/06-gltf-helmet`、`43-village`、`44-procgen`、`45-procedural-audio`、`tools/asset_gen/mock_generator.py`（协议参考实现）
- 第三方：[meshoptimizer](../third-party/meshoptimizer.md)、[audio-libs](../third-party/audio-libs.md)、[small-libs](../third-party/small-libs.md)、[js-toolchain](../third-party/js-toolchain.md)

## 直接控制纹理采样

纹理数据、颜色空间、过滤与寻址由项目决定。v3.6 的 `buildMipChainRgba8` 可生成线性、sRGB 或 normal 链，v3.7 的采样设置按轴和用途分别生效。下面只演示公共接口，纹理内容由项目提供。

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
