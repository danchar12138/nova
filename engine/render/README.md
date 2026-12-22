# 上采样与帧生成后端

封装 Streamline 和 FidelityFX，经 GPU 原生命令与服务公开给渲染库。接口单位、生命周期、线程与错误见公开头文件。

后端显式选择。DLL 缺失或不支持所请求能力时报告错误，不自动回退并回显原请求。自研 TAA 是独立选择。

公共渲染编排见 [渲染架构](../../docs/architecture/render.md)，锁定版本和许可见 [依赖说明](../../docs/third-party/README.md)。
