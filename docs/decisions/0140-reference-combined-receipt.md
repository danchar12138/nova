# ADR 0140：独立整帧叶片、浅水与雾对照收据

日期：2026-12-20
状态：已采用
版本：v3.24.0

## 背景

v3.23.0 已保留逐次发行验证证据，但叶片、浅水与雾的独立整帧对照仍需要把高采样成功、低采样失败和 Nova 捕获复用关系写清楚。固定输出目录也容易让新的验证覆盖旧收据，降低审计可读性。

本批使用 Mitsuba 3.9 的 `cuda_ad_rgb` 变体，对两个机位和四种完整／消融状态分别以种子 7 与 41、每种子 131,072 spp 渲染。先复用了 `build/quality/v3-24-0-reference-audit-4/nova.json` 做来源审计，随后重新运行当前工作树的 Nova 夹具并完成独立对照。最终收据中的捕获提交为 `18536b7b73940e9920aadcf0208eba1abe17c4e8`，Nova 源码哈希与当前 `lib`、`engine` 和测试夹具哈希一致。

## 决策

1. `tools/verify_reference_combined.py` 接受显式 `--output` 目录。每次验证可以将完整收据、数组和 Nova 捕获元数据写入新的目录，避免覆盖历史输入。默认目录保持原有行为。
2. `--reuse-nova` 必须检查捕获提交、源哈希和图像记录存在，并在比较收据中写出 `nova_capture_reused`、`nova_capture_base_commit` 与 `nova_capture_source_sha256`。复用捕获不是本批重新运行 Nova 的声明。
3. 0.006 界限保持不变。16,384 spp 的诊断收据仍记录为失败，最大比较误差为 0.0142279267。131,072 spp 的高采样收据记录为通过，8 组状态的最大通道误差为 0.0048003197，最大 RMSE 为 0.0009566729。
4. 这项结果只证明受控 LWF 夹具的线性传输比较在当前实现下通过。它不证明旧林下整图、公开授权实拍照片、陌生任务首轮交付或独立盲评已经通过，也不调整这些未完成门槛。

## 验证

- 命令：`python tools/nova.py test tests/projects/p7-render --filter "reference combined"`，随后 `build/quality/caustic-venv/Scripts/python.exe tools/verify_reference_combined.py --variant cuda_ad_rgb --spp 131072 --output build/quality/v3-24-0-reference-audit-5`
- 结果：`ok`
- Mitsuba：3.9.0，`cuda_ad_rgb`
- 比较：front／oblique × full／noFog／noWater／opaque，共 8 组
- 最大通道误差：0.0048003197
- 最大 RMSE：0.0009566729
- 收据：`build/quality/v3-24-0-reference-audit-5/comparison.json`
- 低采样失败收据：`build/quality/v3-24-0-reference-audit-3/comparison.json`

## 影响与剩余缺口

收据的来源关系更明确，验证产物不会强制写入固定目录。受控场景的独立物理对照又增加了一批高采样证据，最终批次由当前工作树重新捕获 Nova 后完成，而不是只复用历史捕获。当前证据仍然没有覆盖大规模植被、真实相机与曝光标定、复杂材质组合、动态流送、跨设备稳定性、真实陌生任务首轮交付和外部盲评。后续应优先扩大独立整帧场景的几何与材质范围，并保持外部参考和整图证据独立。
