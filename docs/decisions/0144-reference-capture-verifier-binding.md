# ADR 0144：独立参考场景验证器绑定捕获来源

日期：2026-12-20
状态：已采用
版本：v3.28.0

## 背景

林下诊断暴露出复用 Nova 捕获时，只校验 Nova 源码、导出的 rig 与线性图像。若独立参考侧的 Mitsuba 场景构造代码被临时改动，仍可能沿用旧 Nova 捕获并生成不同几何之间的比较。验证器源码哈希虽然写入最终比较收据，却没有与 Nova 捕获 provenance 绑定，因此无法在复用入口阻止这种错配。

## 决策

1. 捕获 provenance 同时保存 Nova 源码哈希、导出数据哈希、两份参考验证器源码哈希和捕获时提交。
2. `--reuse-nova` 必须逐项验证上述哈希。任一参考验证器变化或旧 provenance 缺少验证器哈希时，拒绝复用并要求重新捕获。
3. 比较结果仍单独记录验证器哈希和 Nova 捕获数据哈希，以便离线审阅。哈希绑定能证明输入文件相同，不能单独证明参考模型物理正确，也不替代实拍或解析校准。

## 验证

- 新增 5 个 provenance 单元测试，覆盖完全匹配、参考场景构造器变化、旧收据拒绝、Nova 捕获变化和缺少提交标识。
- `python -m unittest tools.nova_tools.test_reference_capture_provenance tools.nova_tools.test_reference_controls -v`：9/9 通过；相关脚本 Python 编译通过。
- Mitsuba 3.9 CUDA 16,384 spp 新鲜捕获写入两份 verifier 哈希；相同 provenance 的 `--reuse-nova` 入口成功复用。对照最大误差 hero／shore／underleaf 为 0.01010／0.01191／0.00866，三者超过 0.006，且参考种子跨度最高 0.01519。该低采样收据是失败诊断，不是独立物理通过。
- 用匹配 Nova 源码及数据哈希构造的旧格式 provenance 经真实 CLI 拒绝，明确报告缺少／变化的参考验证器绑定。未执行正式 `accept`，未运行 clang。

## 影响与剩余缺口

旧林下 provenance 收据不能再用于 `--reuse-nova`，须重新捕获。这是为确保当前对照的 Nova 图像与参考场景构造器版本一致。该机制没有修复林下 underleaf 数值缺口，也没有建立普适场景语义等价证明。下一步应继续提高 rig 到独立求解器转换的可审计性，并保持全场景、材质和介质的实际适用验证。
