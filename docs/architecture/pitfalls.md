# 已知坑

计划书附录 A 是来自以往项目的经验；这里记录本仓库开发中新发现的坑。新增条目写在最后。

1. **同一块 GPU 会被 DXGI 枚举两次**（不同 LUID，名称和 PCI ID 相同），在参考机的 RTX 5070 Ti Laptop 上出现。选适配器时用 `EnumAdapterByGpuPreference(HIGH_PERFORMANCE)` 取第一个，并按（厂商、设备、名称）去重。
2. **`subprocess` 调用 `cmd /c call "path with spaces" && set` 时必须传整条命令字符串**，传列表会转义内部引号，cmd 无法解析。
3. **`cl` 的查找不使用传给 subprocess 的 `env` 的 PATH**：先用 `shutil.which("cl", path=env["PATH"])` 取完整路径再运行。
4. **`_CL_` 环境变量会追加到每次 cl 调用**，包括 `/WX-` 之类，可以悄悄关闭零警告规则。`nova build` 会清除它。
5. **Git Bash 里写文件**：长 heredoc 偶尔因为引号解析失败而整段不执行，大文件用编辑器工具写入。
