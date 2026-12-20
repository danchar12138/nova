# ADR 0149：区分照片来源登记与逐项授权核实

日期：2026-12-20  
状态：已采用  
版本：v3.33.0

## 背景

V1 自然照片语料含 6 张 calibration 与 2 张 holdout。此前登记均写作公共领域，但外链、来源页和署名需要分别核对。语料图像仅用于离线标定，照片本体不应进入仓库。

## 决策

- 保留旧授权文字作为原始登记，并在来源清单添加机器可读的逐图核实状态；NPS 项标为待逐图确认，USGS 项标为已由单图页核实。不把来源网站等同于逐图授权证明。NPS 官方规则说明，明确署名 NPS 且无版权标记的图像属于公共领域，但其他署名或版权标记需要另行确认。当前来源页没有为全部带个人署名的样本提供足够的逐图权利元数据，因此这些条目的具体授权状态仍待确认。
- USGS 的 `managed-forest-landscape` 页面明确标记 Public Domain，记录署名 Ed Arnett / CFER。
- 只保存来源、署名、授权依据、SHA-256 与统计特征，不保存下载图像。现有 calibration 与 holdout 划分不变，holdout 不参与阈值计算。
- 不基于本次复核更改阈值，也不把统计一致性解释为物理正确或照片级证明。

## 验证

- 8 张外部下载图像的 SHA-256 与清单逐项一致，原图位于忽略目录 `build/quality/v3-33-photo-source-audit`。
- 重新运行 `python -m tools.nova_tools.look_calibrate build/quality/v3-33-photo-source-audit --out build/quality/v3-33-photo-source-audit/reproduced-statistics.json`，与跟踪的 `v1-photo-statistics.json` 字节级一致，均为 5,578 字节。
- 标定实现只用 `split=calibration` 样本计算分位数，holdout 仅写入统计结果。look 与文档定向测试 8/8 通过，Python 工具全套 212/212 通过。
- NPS 通用免责声明与 NPS 媒体库版权说明、USGS 单图页面已在线复核。个别 NPS 图像的逐图权利仍未完全确认，未作超出证据的授权结论。

## 影响与边界

本次确认复现的是已有统计数据，不扩大语料代表性。两张 holdout 仍只是小样本观察，不构成跨题材泛化验证。授权未确认的图片不应被重新分发或提交；后续若需扩大校准，应优先选择来源页明确逐图授权的样本。