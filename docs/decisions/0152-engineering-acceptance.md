# ADR 0152：单线开发，工程验收与创作评价分开

> 历史版本记录。作品、旧工具和资源入口已撤销；现行边界见 [ADR 0165](0165-creation-boundary.md)。

2026-12-21，采纳，v3.36.0。

只维护 `main` 与[一份动态路线](../roadmap-look.md)。原 `main` 快进至 `d694251`；其他 26 个分支、22 个标签的提交都已被覆盖，删除的是引用，不是提交。用 `VERSION`、中文提交和提交哈希定位版本。历史报告内的分支与标签是当时的名称，不保证还能按名检出。

## 工具安装与增量检查

两个工具仅用于开发，不随引擎或游戏打包。Windows PowerShell 可一次性安装到仓库外；若已有自定义 Git 钩子，应先合并逻辑而非覆盖：

```powershell
python -m venv "$HOME/tools/nova-clang"
& "$HOME/tools/nova-clang/Scripts/python.exe" -m pip install --only-binary=:all: clang-format==22.1.8 clang-tidy==22.1.8
git config --local core.hooksPath .githooks
.\nova.cmd build
.\nova.cmd lint
```

查找顺序：`NOVA_CLANG_FORMAT` 和 `NOVA_CLANG_TIDY` 指定的程序优先，否则查 PATH、上述虚拟环境。`doctor` 检查两者。`lint` 的默认范围为相对 HEAD 的工作树（含暂存和未跟踪），可指定 `--base REV`。只处理 `engine`、`tools` 和 `tests/unit` 自有 C++，跳过生成代码、第三方和构建目录。新增文件整份格式化，其他文件按新增行区间交给 clang-format，可能连带同一语句或 include 块。`--fix` 写回格式，不代改语义。`--all` 检查全部旧格式，仅供专项使用。

提交前钩子调用 `lint --staged --fix`，只做暂存 C++ 检查。遇到同一文件局部暂存先停止，不覆盖未暂存修改；自动格式化导致内容变化时中止提交，检查差异后重新暂存。钩子不代替完整验收，新克隆须自行启用。

clang-tidy 读取 Dev 编译数据库与 MSVC 环境。改源文件检查对应编译单元，改头文件或 `--full-tidy` 检查全部自有编译单元；未被编译引用的头文件不保证覆盖。缺数据库或新源未注册时显式失败。`.clang-tidy` 只将选定错误模式作为硬检查，不评判命名、复杂度或实现风格。分析进程单独适配 `/MP`、聚合初始化和静态第三方函数告警，实际 MSVC 构建仍为 `/W4 /WX`。测试中 doctest `REQUIRE` 的终止语义无法被可选值检查识别，改成显式失败并返回；另删除未使用的 DirectStorage 常量。

## 验收范围

`nova accept` 等价于 `nova accept engineering`。先确认 `docs/acceptance` 没有待保留修改，按规定执行 `git checkout -- docs/acceptance`。验收前后核对干净工作树和提交，现地增量构建 Dev、检查警告与版本、完整 lint（含 TS、绑定、模块和内容边界）、全量 Dev 静态分析、C++、公共库、固定画质及 Python 回归。空测试、必查项跳过和工具缺失不能通过。上次成功提交是本地增量格式基线；首次、同一提交重验或基线不可用时检查最近一次提交。报告 `build/accept/engineering.json` 不写入 Git；清理 build 会丢失本机报告与基线。Shipping、干净克隆、长期稳定性与专项能力按需另测。

工程通过仅表明上述契约成立。默认不恢复旧图、不要求黄金图相似度、指定机位、统一 FPS 或任何审美分数。旧阶段套件已撤销。独立物理对照、首轮作品、盲评和项目自行声明的目标另记证据，不修改旧失败。
