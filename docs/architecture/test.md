# 测试（engine/test）

## 现状

`engine/test` 在 1.0 里是**保留的接缝，没有 C++ 实现**。测试运行器、黄金图和基准测试都已交付，但分布在下面这些位置：

| 内容 | 位置 |
|---|---|
| TS 测试框架（`describe`/`it`/`expect`，在引擎里运行，可使用全部 API） | `lib/nova/test.ts` |
| `nova test`（C++ 单元测试 + 每个项目的 TS 测试 + 黄金图） | `tools/nova_tools/cmd_test.py` |
| 黄金图与 FLIP 比较 | `tools/flip/`（C++，NVIDIA FLIP）与 `tools/nova_tools/engine_run.py` 的 `flip_compare` |
| 基准（`nova bench`，固定相机路径，3 次中位数） | `tools/nova_tools/cmd_bench.py`，场景定义在 `bench/scenes/` |
| C++ 单元测试（doctest） | `tests/unit/*.cpp`，目标 `nova_tests` |
| ASan 构建的单元测试 | `nova build --config asan --target nova_tests` 后运行 `build/asan/bin/nova_tests.exe`（见 `docs/decisions/0018-p15-release.md`） |
| 验收套件 | `tools/nova_tools/accept_p*.py` |

测试与引擎本体分开，是因为它们要启动引擎进程、比较图像、统计性能，更适合在引擎外用 Python 编排。
