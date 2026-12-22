# Three 风格接口的范围

构建别名 `three` 指向 Nova 公共模块，`WebGLRenderer` 为 `Renderer` 的别名。`lib/nova/webshim.ts` 提供最小窗口与帧回调接口，不能理解成浏览器或 WebGL 实现。

场景对象与数学类型沿用常见名称，导入兼容不代表渲染语义一致。类型定义和实际 Nova 实现决定支持范围。

- 默认色调映射为 ACES2 风格变换，未知算子报错。不存在假的 Custom 支持。
- GPU 使用 D3D12、反向深度和各模式自身的传输路径，直接读投影矩阵时必须核对契约。
- 灯光、材质、透明、阴影、上采样、纹理压缩与时域处理按 Nova 实际路径执行，不能依照教程画面推定一致。
- 窗口、DOM、WebGL 扩展及外部 Three 插件没有完整兼容承诺。

工作树不附带教程场景或演示画廊。技术回归验证导入、数学、状态和实际输出，范围见 `tests/projects/lib-tests/` 与 `tests/projects/render/`。查看 [API 索引](index.md) 和 [当前限制](../known-gaps.md)。
