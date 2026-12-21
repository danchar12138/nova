# Blender 无头建模适配器

Nova 可以调用项目自己的 Blender Python 脚本批量生成几何。Blender 是可选的开发端工具，不随 Nova 引擎、基础分发或游戏运行包携带。导出的模型由项目持有，后续沿用 Nova 的 glTF 校验、`nova cook` 与运行时加载。

## 运行

```powershell
$env:BLENDER_EXE = "D:\Tools\Blender\blender.exe"
nova blender tools\make_model.py --project . --out assets\generated\parts
nova asset validate assets\generated\parts
nova cook .
```

也可以指定 `--exe <blender.exe>`，或让 `blender` 位于 PATH。命令使用后台模式、干净启动文件和 Python 异常非零退出。输出目录不会被清空，失败产物也会保留以供检查。已有目录中同名文件可能被 Blender 脚本覆盖，脚本应使用自己明确的文件名或项目新建目录。

Nova 设置两个环境变量供脚本读取：`NOVA_OUTPUT_DIR` 始终存在，`NOVA_PROJECT_DIR` 仅在提供 `--project` 时存在。生成脚本应将交付文件写入输出目录。Nova 汇总文件数量并校验目录内的 `.gltf`／`.glb`。几何诊断有错误时命令返回 2，脚本异常返回 1，找不到 Blender 返回 4。

```python
# tools/make_model.py
import os
import bpy

out_dir = os.environ["NOVA_OUTPUT_DIR"]
bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.delete(use_global=False)
bpy.ops.mesh.primitive_cube_add(size=1.0)
bpy.ops.export_scene.gltf(
    filepath=os.path.join(out_dir, "part.glb"),
    export_format="GLB",
    export_apply=True,
)
```

运行脚本：

```powershell
nova blender tools\make_model.py --project . --out assets\generated\parts
```

Blender 可执行文件版本由项目／开发者选择，不在命令中固定。该命令目前只执行用户提供的 Python 脚本并验证导出的 glTF；它不提供自然语言到模型的生成器，也不会自动转换 Blender 特有材质、模拟器或程序节点。模型依赖的纹理等资源应一并导出到输出目录并检查 glTF 引用。

## 状态

Nova 命令契约和工具层测试已覆盖。当前会话环境里的 `BLENDER_EXE` 和 `BLENDER` 路径都不存在，因此 Blender 本体的进程启动、实际 GLB 导出和 Nova 烘焙尚未在该环境实测。接入不能据此宣称完整实机验证。
