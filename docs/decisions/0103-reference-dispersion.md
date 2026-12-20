# 0103 reference 透射介质的三通道色散

2026-12-20，采纳，v3.3.0。

`MeshPhysicalMaterial.dispersion` 此前导入后未进 GPU。复用 `MaterialData.transmission.w`，不扩大记录。按 Khronos glTF `KHR_materials_dispersion` 的 RGB 近似：给定基准折射率 n，红蓝相对绿色的偏移分别为负、正的 `(n-1) × dispersion / 40`，最低折射率为 1。单位为无量纲，`dispersion = 20 / 阿贝数`。

仅 reference 有符合条件的透射材质时编译 `NOVA_REFERENCE_DISPERSION`。同一相机样本共享像素抖动、镜头、快门和初始随机序列。整条路径固定通道，命中时调整介质折射率供菲涅耳、进出折射和全反射判定使用。合成 RGB 后再审计、限幅与累积，样本数仍以完整 RGB 计。即便只占小部分画面，这个变体也追三遍；默认无色散没有此循环。没有按显卡或帧率改变请求。

`reference-dispersion.test.ts` 对一米厚的平行板按斯涅尔定律预报黑白边缘位置。每像素 1 毫米、64 个相机样本，正负 45 度、正入射、关停恢复和多档强度，直接测曝光前 float32。测试只证明所选 RGB 模型在这一几何下的位移，不是连续光谱或整图独立验证。材质诊断保留旧标识，范围缩为可玩模式。独立光子图和嵌套介质没有由此得到验证。
