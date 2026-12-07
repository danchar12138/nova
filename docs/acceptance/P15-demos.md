# 旗舰演示验收报告（P15-5）

每个演示：`nova check`、三种实时模式（光栅、混合、实时路径追踪；AI 游戏为光栅与混合）带调试层与 GPU 验证运行、`nova test`、`nova package --verify`、确定性录像（`nova record`，240 帧拼图，没有 ffmpeg 所以不出 mp4，PNG 序列在运行时生成）。

## 开放世界环境演示（`demos/open-world`）

- 模式：raster、hybrid、pt
- 包：250.1 MB，26 个文件，自检 FLIP 0.015278
- 录像拼图：open-world-raster.png、open-world-hybrid.png、open-world-pt.png（`docs/acceptance/P15-demos/`）
- 说明：[`demos/open-world/README.md`](../../demos/open-world/README.md)

## 第三人称战斗演示（`demos/hero-combat`）

- 模式：raster、hybrid、pt
- 包：250.2 MB，26 个文件，自检 FLIP 0.009723
- 录像拼图：hero-combat-raster.png、hero-combat-hybrid.png、hero-combat-pt.png（`docs/acceptance/P15-demos/`）
- 说明：[`demos/hero-combat/README.md`](../../demos/hero-combat/README.md)

## AI 全程序化游戏（`demos/ai-game`）

- 模式：raster、hybrid
- 包：250.2 MB，26 个文件，自检 FLIP 0.000332
- 录像拼图：ai-game-raster.png、ai-game-hybrid.png（`docs/acceptance/P15-demos/`）
- 说明：[`demos/ai-game/README.md`](../../demos/ai-game/README.md)

