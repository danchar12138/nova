# 虚拟纹理：项目图像

`const set = VirtualTextureSet.bake(path, [{ file, usage: "color", wrap: true }]);` 每项对应一张图片，按输入顺序用 `set.texture(0)` 取出。输入为项目相对路径，PNG、JPG、TGA 或 BMP；边长为 128–32768 范围内的二次幂。颜色使用 `color`，线性数据用 `data`，切线空间法线用 `normal`。

运行时生成时由项目实现 `VirtualTextureGenerator`。对照项目原图检查边界、尾部与缓存命中，不把低 mip 回退误判为完整分辨率。[分页与已知限制](../architecture/vtex.md)。
