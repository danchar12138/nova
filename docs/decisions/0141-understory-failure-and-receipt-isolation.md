# ADR 0141：metre-scale understory 对照失败保持为门禁并隔离收据

日期：2026-12-20
状态：已采用
版本：v3.25.0

## 背景

v3.24.0 的 32×32 叶片、浅水与雾夹具通过了独立整帧比较。现有 64×64、三机位的 metre-scale understory 夹具包含地形、32 片弯曲叶片、封闭吸收水体和局部薄雾，适合检验从小夹具扩展到林下结构时是否出现边缘或介质误差。

本批重新捕获当前工作树的 Nova 图像，再使用 Mitsuba 3.9 CUDA、种子 7 与 41、每种子 131,072 spp 对 `hero`、`shore` 和 `underleaf` 三个机位比较。Nova 捕获测试通过，但独立整帧比较失败。

## 决策

1. `tools/verify_reference_understory.py` 接受显式 `--output` 目录，并在 `provenance.json` 和 `comparison.json` 中写入 Nova 捕获是否复用及捕获提交。历史失败收据不再被固定输出目录覆盖。
2. 0.006 最大通道误差门槛保持不变。失败必须保留为失败，不能用 RMSE 较小或提高采样后种子差异下降来替代最大误差门槛。
3. 当前失败先按水面边缘／闭合介质路径调查。最坏像素均命中水体或水体附近，`hero` 最大通道误差为 0.0102206767，`shore` 为 0.0099025518，`underleaf` 为 0.0067310035。三机位 RMSE 分别为 0.0006389301、0.0005290900 和 0.0005076165。
4. 额外的 524,288 spp 独立 Mitsuba 复核、world scale 1000 复核，以及把 Mitsuba 水体强制改为面法线的临时诊断均不构成修复。world scale 没有消除失败，面法线诊断使误差变大，因此这些方案不合入，也不放宽标准。

## 验证

- Nova 捕获：`python tools/nova.py test bench/scenes/reference-understory --filter "reference understory"`
- 独立对照：`build/quality/caustic-venv/Scripts/python.exe tools/verify_reference_understory.py --spp 131072 --world-scale 100 --output build/quality/v3-25-0-understory-audit-1`
- Nova 测试：1 通过，0 失败，约 45.7 秒
- 独立结果：`failed`
- 收据：`build/quality/v3-25-0-understory-audit-1/comparison.json`
- 失败机位：3 个，均保留全图和独立样本范围比较

## 影响与剩余缺口

验证器现在可以安全地并行保存不同采样、尺度和捕获来源的收据。受控小夹具仍通过，metre-scale understory 仍未通过。当前不能宣称大规模林下光传输已经独立校准，也不能把这一失败归因于单纯浮点尺度问题。下一步应做受控水体拆分实验，分别隔离平滑水面、闭合侧壁、底面吸收和相邻地形的射线路径，再决定是否修改 Nova 的介质边界或路径采样。
