# 截图与项目图像回归

用 `nova record <项目> frames=60 probe=1:60:5` 获取引擎内部帧。若要验证时间连续性，去掉抽帧选项。参见[音画回放](record-video-mp4.md)。

项目在 `nova.json` 中声明 `golden.frame`、`golden.flip_max` 与必要的 `variants`，自备 `golden/default.png` 等基线。使用 `nova test <项目> --golden`，锁定驱动、分辨率、种子、渲染条件与机位。差异退出码为 2。先检查原图、差异和行为断言，再定位偏差。

只有项目确认预期发生变化时才使用 `nova test <项目> --update-golden`，记录原因与前后结果。不能更新图片或放宽阈值来消除未解释的失败。FLIP 不验证输入响应、动作方向或审美。
