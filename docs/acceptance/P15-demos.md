# 旗舰演示验收报告（P15-5）

每个演示：`nova check`、三种实时模式（光栅、混合、实时路径追踪；AI 游戏为光栅与混合）带调试层与 GPU 验证运行、`nova test`、`nova package --verify`、确定性录像（`nova record`，240 帧：拼图给 AI 看，H.264 mp4 给人看，由 Windows Media Foundation 编码，不需要 ffmpeg）。

## 开放世界环境演示（`demos/open-world`）

- 模式：raster、hybrid、pt
- 包：250.8 MB，26 个文件，自检 FLIP 0.009346
- 录像（拼图与 mp4）：open-world-raster.png、open-world-raster.mp4、open-world-hybrid.png、open-world-hybrid.mp4、open-world-pt.png、open-world-pt.mp4（`docs/acceptance/P15-demos/`）
- 说明：[`demos/open-world/README.md`](../../demos/open-world/README.md)

## 第三人称战斗演示（`demos/hero-combat`）

- 模式：raster、hybrid、pt
- 包：251.3 MB，26 个文件，自检 FLIP 0.001907
- 录像（拼图与 mp4）：hero-combat-raster.png、hero-combat-raster.mp4、hero-combat-hybrid.png、hero-combat-hybrid.mp4、hero-combat-pt.png、hero-combat-pt.mp4（`docs/acceptance/P15-demos/`）
- 说明：[`demos/hero-combat/README.md`](../../demos/hero-combat/README.md)

## AI 全程序化游戏（`demos/ai-game`）

- 模式：raster、hybrid
- 包：250.6 MB，26 个文件，自检 FLIP 0.000102
- 录像（拼图与 mp4）：ai-game-raster.png、ai-game-raster.mp4、ai-game-hybrid.png、ai-game-hybrid.mp4（`docs/acceptance/P15-demos/`）
- 说明：[`demos/ai-game/README.md`](../../demos/ai-game/README.md)

