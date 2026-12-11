# 0059：平面镜焦散的独立高位深能量校准

| 项 | 内容 |
|---|---|
| 状态 | 已决定 |
| 日期 | 2026-12-11 |
| 阶段 | P15 后维护 / V1–V9 路线 |
| 关联计划书章节 | `docs/roadmap-look.md` §9.0、§9.0.1；PLAN 正文保持冻结 |

## 背景

ADR 0058 的探索对照把 `nocaustic` 错当成“无焦散”基线。实际它关闭 photon map 后由 reference 暴力路径估计焦散，故差值不能代表 photon map 的焦散能量。另一个混淆项是 Nova 初始接收地面为含介质镜面瓣的 Standard PBR 材质，而独立 Mitsuba 接收体是 Lambertian。两项因素未分离前，ROI 差值不能判断 Nova 光子归一化是否正确。

## 选项

| 选项 | 优点 | 缺点 |
|---|---|---|
| 保留 `nocaustic` 作为直射基线并调整光子能量 | 不改测试场景 | 两条不同焦散估计相减，物理量错误，可能破坏正确实现 |
| 为固定平面镜建立无投射体直射控制，使用纯漫反射接收面和线性 EXR | 直接隔离太阳焦散增量，与独立 Lambertian 解和解析反射率对应 | 仅验证受限的无吸收平面镜场景 |
| 在现有不完整比较上更新正式 Q11 参考图 | 流程短 | 仍不能证明独立物理正确性或水体焦散真值 |

## 决定

采用第二项，不改焦散输运算法或 Q11 正式参考。`bench/scenes/q-mirror` 的 `caustic-flat` 现在用 `OpenPBRMaterial` 的 `specularWeight: 0` 作为纯漫反射接收面；`nomirror` 移除镜面投射体，产生真正的直射控制。`nocaustic` 保留原语义，并在夹具注释中明确它不是直射基线。

定义四态线性差分：

```text
caustic = (mirror_sun - mirror_sun0) - (nomirror_sun - nomirror_sun0)
ratio   = mean(caustic over receiver) / mean(nomirror_sun - nomirror_sun0 over receiver)
```

接收域固定为地面 `x ∈ [-1.5, 0] m`、`z ∈ [-3, 3] m`、`y = 0`；其范围位于镜面反射足迹内且不在镜体的直射阴影中。按相同相机投影反投影成 256×144 图像掩码，共 1683 个像素。Nova 使用 HDR EXR，不从 8-bit PNG 解码。

Nova `mode=reference`、4096 spp、种子 1 的同帧 `f0060` 四态差分得到直射均值 `[0.742538, 0.647110, 0.537155]`、隔离焦散增量 `[0.660438, 0.575903, 0.477794]`，逐通道比值 `[0.889434, 0.889962, 0.889489]`，总能量比 `0.889627`。镜面线性反射率为 `0.888`，Nova 对解析值绝对误差 `0.001627`。较早的采集混用了 `f0026/f0028`，复测固定相机和场景并等 reference 累积收敛后，在四态相同的帧号取图。脚本逐张报告文件、SHA-256 和接收域 RGB 均值。

独立 Mitsuba 3.9.0 `scalar_rgb` / `ptracer` 采用相同相机、入射方向、镜面反射率和世界空间接收域。Mitsuba 用白色方向光，Nova 使用夹具的太阳色。各自按直射控制归一化后比较能量比。16384 spp、四个独立种子得到 `0.886018`、`0.887865`、`0.884614`、`0.890992`，均值 `0.887372`，样本标准差 `0.002756`。Nova 与独立均值的绝对差为 `0.002254`，解析值与独立均值的差为 `0.000628`，均在既有线性辐照度比绝对误差门槛 `0.006` 内。

## 对验收的影响

- 本结果通过一个新的、限定为平面镜/纯漫反射面的独立焦散能量子夹具；不代表水体吸收、粗糙反射、介质组合或完整 reference 已验证。
- 不据此重出或覆盖 Q11 正式黄金图，不更改 Q11 全项状态、GPU 成本门槛或 V1–V9 状态。
- ADR 0058 中 `nocaustic` 差分和旧矩形 ROI 数值已明确撤销，不能再作为证据引用。
- 采集图像、日志及外部渲染器的环境放在忽略的 `build/quality/`。

## 复现

从仓库根目录用已构建的 Dev 版本依次抓取四态。

```powershell
$captures = 'build/quality/caustic-calibrated-f0060'
$views = [ordered]@{
    'mirror-sun' = 'caustic-flat-linear'
    'mirror-sun0' = 'caustic-flat-linear-sun0'
    'no-mirror-sun' = 'caustic-flat-linear-nomirror'
    'no-mirror-sun0' = 'caustic-flat-linear-sun0-nomirror'
}
foreach ($case in $views.GetEnumerator()) {
    .\build\dev\bin\nova.exe run bench/scenes/q-mirror headless=1 hot=0 ctl=0 hdr=on upscaler=off framegen=off seed=1 res=256x144 mode=reference spp=4096 frames=60 autoshot=60 "view=$($case.Value)" "run-dir=$captures/$($case.Key)"
    if ($LASTEXITCODE -ne 0) { throw "Capture failed for $($case.Key)" }
}
python -m venv build/quality/caustic-venv
.\build\quality\caustic-venv\Scripts\python.exe -m pip install numpy==2.4.6 mitsuba==3.9.0
.\build\quality\caustic-venv\Scripts\python.exe tools/caustic_ptracer_probe.py --nova-captures $captures --frame f0060
```

已有 NumPy 时可加 `--nova-only` 核对 Nova EXR，无需加载 Mitsuba。`autoshot` 可能因 reference 尚在累积而顺延，脚本在四态缺少请求帧时退出。

## 后果

该夹具验证了镜面太阳焦散的独立绝对能量比例，并同时修正了历史诊断基线。后续仍需为闭合吸收水体建立同等独立的太阳能量、吸收与阴影对照，再测试焦散与雾/行星大气组合；Q11 的配对 GPU 增量仍为 `+1.918 ms`，高于既有 `+1.0 ms` 门槛，必须独立优化和复测。任何 reference 或 Q11 质量状态变化都需以相应完整测试和独立证据为依据。
