# 已知坑

计划书附录 A 是来自以往项目的经验；这里记录本仓库开发中新发现的坑。新增条目写在最后。

1. **同一块 GPU 会被 DXGI 枚举两次**（不同 LUID，名称和 PCI ID 相同），在参考机的 RTX 5070 Ti Laptop 上出现。选适配器时用 `EnumAdapterByGpuPreference(HIGH_PERFORMANCE)` 取第一个，并按（厂商、设备、名称）去重。
2. **`subprocess` 调用 `cmd /c call "path with spaces" && set` 时必须传整条命令字符串**，传列表会转义内部引号，cmd 无法解析。
3. **`cl` 的查找不使用传给 subprocess 的 `env` 的 PATH**：先用 `shutil.which("cl", path=env["PATH"])` 取完整路径再运行。
4. **`_CL_` 环境变量会追加到每次 cl 调用**，包括 `/WX-` 之类，可以悄悄关闭零警告规则。`nova build` 会清除它。
5. **Git Bash 里写文件**：长 heredoc 偶尔因为引号解析失败而整段不执行，大文件用编辑器工具写入。
6. **D3D12 调试层依赖 Windows 可选功能 Graphics Tools。** 即使用 Agility SDK 自带的 `d3d12SDKLayers.dll`，它运行时仍会加载系统的 `DXGIDebug.dll`（只随 Graphics Tools 安装）。缺失时 `D3D12GetDebugInterface` 返回 `0x887A002D`（`DXGI_ERROR_SDK_COMPONENT_MISSING`），从导入表里看不出来（它是 LoadLibrary 动态加载）。安装需要管理员权限：`Add-WindowsCapability -Online -Name Tools.Graphics.DirectX~~~~0.0.1.0`。
7. **测试里不要用"不存在的盘符"当失败路径**：参考机有 Z: 盘，测试曾在 `Z:\definitely\...` 真的创建了文件。要构造写入失败，用"普通文件当目录"。
8. **验证摘要必须报告实际生效的模式**，不能回显请求的模式；显式请求验证而调试层不可用时要硬失败，否则会产出"零错误"的假报告。
