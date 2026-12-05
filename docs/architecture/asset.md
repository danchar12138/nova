# asset：烘焙（engine/asset）

层级 8，只依赖 core。`cookGltf(source, output, options)` 把 glTF 2.0（`.gltf`/`.glb`）烘焙成 `NBK1` 文件，TS 的 `GLTFLoader`（`lib/nova/assets`）直接读它并上传到 GPU。

## 格式

`"NBK1" | u32 jsonBytes | u32 blobOffset | json（UTF-8，补齐到 16）| blob`。JSON 描述网格（图元的顶点/索引偏移和包围盒）、材质、纹理、节点、场景、灯光和验证报告；blob 里是可直接上传的顶点（64 字节一个，布局见 `lib/shaders/nova/common.slang`）、uint32 索引、RGBA8 纹理的完整 mip 链。自己写 glTF 解析器，没有用 fastgltf/meshoptimizer。

## 缓存与增量

缓存文件在 `<项目>/.nova/cache/<名字>-<内容哈希>.nbake`，键是源文件内容的 FNV-1a 哈希加缩放、格式版本、`.gltf` 引用的外部缓冲/图片的名称、大小和修改时间；**不含引擎版本**（格式不兼容时才提高格式版本）。有缓存就直接返回，所以第二次 `nova cook` 只做哈希（Sponza 约 6 ms，P4-8 要求 ≤ 1 s）。`nova cook <项目> [资源...] [scale=<倍数>]` 烘焙命令行给出的资源，没给时烘焙项目里所有 glTF 加上 TS 源码里写到的 `bench:` / `engine:` 资源；最后一行 JSON 汇总包含每个文件的 `cooked`/`cached` 状态和验证发现。

## 验证报告（PLAN 7.2）

烘焙时检查作者常犯的错误，写进报告（日志里是 `NV-ASSET-0004` 警告，JSON 里有 code/where/message）：`scale-large`（> 2000 m，多半是厘米或毫米导出）、`scale-small`、`axis`（比宽度高得多，检查 Y 向上）、`base-color-dark/bright`、`metalness-intermediate`、`roughness-zero`、`emissive-bright`、`missing-texture`、`bad-texture`、`texture-rotation`、`sparse-accessor`、`primitive-mode`、`skin`。包围盒按节点的世界变换计算，所以层级里的缩放不会造成误报。

## 限制

纹理只有 RGBA8 + mip，BC7 压缩推迟（ADR 0007）；KHR_texture_basisu/webp/avif 不支持；蒙皮网格按静态网格导入（骨骼动画在 P6）。
