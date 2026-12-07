# ADR 0024：块压缩纹理（BC7 / BC5 / BC4）

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。关闭 ADR 0007 推迟的“BC7 纹理压缩”。

## 背景

纹理是显存和带宽的大头：DamagedHelmet 的 5 张 2048² 贴图在 RGBA8 + mip 下占 113 MB。不允许新增依赖、不下载，所以编码器自己写。

## 决定

1. **自研编码器**（`engine/asset/src/bcn.cpp`）：BC7 用模式 6（主力）、5（带通道旋转，给互不相关的数据通道）、1（两个 RGB 子集，64 个分区挑 4 个）；模式 6 误差超过门限才试另两个。BC5/BC4 是 8 值/6 值模式的最小二乘端点。块行并行，输出与线程数无关（确定性，才能按内容哈希缓存）。BC7 的 64 个分区表和锚点表是从独立解码器（Pillow）读回来的，不是手抄；编码器输出用该解码器逐像素核对过。
2. **默认压缩**：不小于 256×256 且两边是 4 的倍数的贴图；不对齐的不填充（会改 UV 与 mip），保持 RGBA8。用途决定格式：颜色 BC7 sRGB，数据 BC7，只被 `normalTexture` 读的图 BC5，只被 `occlusionTexture` 读的灰度图 BC4；同一张图被多个槽读时取最保守的 BC7。
3. **BC5 法线**：材质标志位 8，着色器重建 z（`common.slang` 的 `matNormalFromSample`，三个着色器各改一行）；法线 mip 每级重新归一化。
4. **开关**：nova.json `assets.compressTextures`、`GLTFLoader.compress`、`TextureLoader.compress`、`nova cook compress=0`。烘焙格式版本 3 → 4，键混入 `kTextureCookVersion` 与开关；独立图片缓存 `.nbtex`，`nova package` 经 `bakes.json` 带走。
5. **GPU 层**：新增格式名 `bc1/bc3/bc4/bc5/bc7(srgb)`，仅可采样；`writeTexture` 数据过短时跳过并记 `NV-GPU-0007`。

## 测量

DamagedHelmet：显存 430 → 266 MB，烘焙文件 113 → 26 MB，对未压缩黄金图 FLIP 0.0042，GPU 帧时间不变（约 1.7–1.9 ms）。08-sponza 显存 1197 → 653 MB、GPU p50 10.63 → 10.58 ms、FLIP 0.011，14-material-gallery 0.0021（限值 0.02，未改任何黄金图）。Sponza 69 张 1024² 贴图 BC7 PSNR 29–54 dB（低的是被当 RGB 编码的法线图，实际走 BC5，约 41 dB）；1024² 的 BC7 约 20–100 ms。

## 后果与没做的

噪声大的数据贴图（ORM 打包）只有 BC7 模式 5/6 的精度，PSNR 约 33–40 dB；没有模式 0/2/3/4/7、没有 BC1/BC3、不读 KTX2/DDS、没有 BC6H（HDR）。需要在 CPU 读贴图像素（`mixMaterials`）时要 `compress = false`。

调试层与 GPU-based validation 下跑 08-sponza：压缩纹理上传没有新增错误；唯一的 GBV 报告是 `env level 0`（环境贴图的屏障布局，与本改动无关，未处理）。
