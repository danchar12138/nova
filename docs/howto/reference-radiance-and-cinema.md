# 场景线性测量与可恢复离线输出

项目自行选择内容、相机、材质与曝光。以下工具用于观察和保存结果，不提供成品目标或创作模板。

## 读取原始 reference 估计

```ts
renderer.mode = "reference";
renderer.reference.spp = 1024;
renderer.render(scene, camera);
const image = await renderer.reference.readRadiance();
console.log(image.width, image.height, image.samples, image.sampleOffset);
console.log(image.maxBounces, image.maxRadiance, image.pixels[0]);
```

返回 row-major、RGB 交错的 Float32Array，没有 alpha 或行填充，数值为曝光和色调映射前的场景线性均值。调用者等待 Promise 后再渲染或释放。可读取部分完成的估计，samples 表示本次读回的实际样本数，不能把它自动称为已经收敛。

从 v2.2.0 起 maxRadiance 默认 0。显式截断改变估计能量，记录中保留其设置。项目可以在代码里设定，也可以使用配置。

```json
"render": {
  "reference": { "maxRadiance": 0, "maxBounces": 12 }
}
```

无样本、累加器变化、非有限累计数据和被着色器清零的失效样本会报 NV-RENDER-0001。浮点累积、有限反弹和光传输模型仍有各自限制。sceneColor 是另一种含曝光的半浮点读取路径，两种数据的单位与处理阶段应在报告中明确。

## 保存或恢复离线序列

项目设置 cinema 为 true，并使用 CinemaSequence.requestedTime 固定相机和场景时刻。具体序列由项目编写。

```powershell
python tools/nova.py cinema D:/work/project --out D:/renders/job --frames 24 --spp 4096 --res 3840x2160
python tools/nova.py cinema D:/work/project --out D:/renders/job --frames 24 --spp 4096 --res 3840x2160 --resume
```

默认每帧没有工具层时间限制，也不附带 FPS 目标。需要主动限制时使用 --timeout 秒数，恢复时可以改变该值。--spf 控制每次调度的样本数量，0 使用现有自适应批次，不会改变目标样本、分辨率或画质档。长 GPU 调度仍受系统和设备约束。

默认保存 PNG 和 scRGB EXR，EXR 是显示侧线性 Rec.709，1.0 对应 80 nit，包含项目曝光和色调映射。需要只保留 PNG 时显式设置 --hdr off。场景线性定量测量使用上面的 readRadiance API。

cinema.json 的 result 为 complete 才表示这次捕获流程完成。失败帧的日志与执行摘要保留，恢复时只跳过核实过的帧。新画面参数、项目输入、引擎库或二进制需要新目录，损坏的保存文件也会拒绝恢复。v1 清单保留原状，不能直接按 v2 协议恢复。

输入清单涵盖项目自有普通文件、引擎 lib 和执行文件。根目录 .git、.nova、node_modules、saves 与当前输出目录排除，其他外部依赖、驱动和运行时环境没有完整封存。链接输入会明确报错。参考模式与收敛由项目实现，工具请求本身不能证明项目遵守了它，进行质量评估时应另存实际样本与配置观察。

## 复验工具

```powershell
python tools/verify_cinema_workflow.py --output build/quality/my-cinema-check
python tools/verify_trial_workflow.py --output build/quality/my-trial-check
```

输出目录必须是新目录。两者都使用真实引擎和仓库外临时项目，图片与日志仅留在本地输出，属于开发功能回归。独立模型任务、物理校准与作品评审仍分别进行。

快门内相机的转向、分段停顿与端点停留使用 [相机曝光轨迹](reference-camera-motion.md)。动态物体与完整场景时间变化仍待实现。


## 曝光前 FLOAT EXR

v2.4.0 新增 encodeExrFloat。项目可将 readRadiance 返回的曝光前 RGB 直接编码，无需经过场景显示纹理。它保留输入的 float32 位型，不进行色彩空间、单位、曝光或色调映射转换。结果为无压缩三通道文件，默认 cinema 的 PNG/scRGB EXR 继续保留原行为。

下面代码放在项目自己的相机与 renderer 初始化之后，spp 需要由项目设置为正数。项目可自行选择文件名和保存时机。

```ts
import { encodeExrFloat, holdExit, onFrame } from "nova";
import { writeFile } from "nova/fs";

let saved = false;
let saving = false;
let captureError: unknown = null;
onFrame(() => {
    if (captureError) throw captureError;
    if (saving || saved) return;
    holdExit(true);
    renderer.render(scene, camera);
    if (!renderer.reference.converged) return;
    saving = true;
    void renderer.reference.readRadiance().then((image) => {
        writeFile(".nova/radiance.exr", encodeExrFloat(image));
        const { pixels, ...settings } = image;
        writeFile(".nova/radiance.json", JSON.stringify(settings));
        saved = true;
        holdExit(false);
    }).catch((error) => {
        captureError = error;
        saving = false;
        holdExit(false);
    });
});
```

接口也可用于项目自有的行优先 Float32Array RGB。负值、负零和有限高亮保留，NaN 与无穷值明确拒绝。元数据由项目另存，编码器不会推断单位或色度。大图同时持有输入与完整编码输出，分块流式和压缩尚未实现，设备内存不足不会自动降精度。

运行开发回归可用 python tools/verify_reference_exr.py --output build/quality/自定新目录 --decoder-python 可选开发环境/python.exe，该解释器需要已有 Mitsuba 和 numpy。它核对外部解码后的逐像素位型，没有将外部解码成功视为物理正确或作品质量证据。
