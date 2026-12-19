# reference 相机曝光轨迹

从 v2.3.0 起，离线 reference 可以在每条相机射线的快门时刻采样位置、目标方向、up 和垂直 FOV。场景内容与表现方向由项目定义。

## 使用项目序列

```ts
const seconds = CinemaSequence.requestedTime ?? 0;
sequence.apply(camera, seconds);
sequence.lens(renderer, camera, seconds, { depthOfField: true, motionBlur: true });
```

sequence 由项目提供 CinemaKey。lens 继续应用 physicalCamera 的曝光、焦距、光圈、焦点和快门设置。其 shutter 单位为秒，曝光区间以 seconds 为中心。相机必须没有父节点，场景在累计期间保持固定。快门跨越序列端点时保留停留时间，停顿、转向和视场变化也进入相机曝光。

## 自行定义完整轨迹

```ts
renderer.reference.cameraMotion = {
    shutterOpen: 10,
    shutterClose: 10.02,
    aspect: camera.aspect,
    keys: [
        { seconds: 10, position: [-1, 1, 4], target: [0, 1, 0], up: [0, 1, 0], fov: 45 },
        { seconds: 10.01, position: [0, 1, 4], target: [0.2, 1, 0], up: [0.1, 1, 0], fov: 42 },
        { seconds: 10.02, position: [1, 1, 4], target: [0.4, 1, 0], up: [0, 1, 0], fov: 40 },
    ],
};
renderer.render(scene, camera);
const image = await renderer.reference.readRadiance();
console.log(image.cameraMotion, image.samples);
```

position 和 target 以世界米计，up 是世界方向，fov 是垂直角度。每个 key 的 up 先归一化，再对位置、目标、方向与 FOV 分段线性插值，以 look-at 语义重建相机。区间外保持端点。没有四元数最短弧插值的隐含承诺。

shutterOpen 与 shutterClose 是项目秒数，采样采用均匀快门响应，相等时为固定姿态。时间在 GPU 上映射到 0..1，绝对项目时钟不直接进入 float32。关键时间合并或姿态无法表示会报 NV-RENDER-0001。轨迹变更会重置累加。

薄透镜参数仍由 cinemaLens 提供，提供 cameraMotion 时使用采样时刻的右、上、前向基，忽略旧 travel 平移。直接修改 cameraMotion 不会自动更改曝光。禁用序列 motionBlur 会清除轨迹。静态相机可直接设 cameraMotion=null。

## 边界和测量

- 当前支持透视相机，正交与 motion 组合明确报错。原静态正交相机继续可用。
- 仅相机在快门内变化，几何、形变、材质、灯光、介质场、焦点和光圈保持固定。
- cameraMedium 必须在整个轨迹内有效。轨迹跨越介质边界且初始介质发生变化时尚需其他实现。
- 尚无滚动快门、非均匀快门曲线或完整场景时间维度光传输。
- readRadiance 的 cameraMotion 描述本次估计的时间区间、编码 key 数和宽高比，不代表物理或作品质量验收通过。

可运行回归在 tests/projects/p7-render/tests/reference-camera-motion.test.ts，使用解析覆盖概率、吸收与 GPU 方向探针，不需要预置图片。设计和具体容差依据见 ADR 0087。
