# Nova 4.0

Windows PC 游戏引擎。C++ 负责平台、GPU 与高频运算，TypeScript 和 Slang 负责可组合的公共表达。**引擎提供工具，项目决定作品。** [长期设计边界](docs/decisions/0165-creation-boundary.md) · [唯一现行路线](docs/roadmap-look.md) · [已知限制](docs/known-gaps.md)

## 从仓库外的空目录开始

构建需要 Git、Python 3、Visual Studio 2022 C++ 工具链、CMake、子模块与依赖。使用 Windows 和支持所选渲染模式的 GPU。以下在引擎根目录执行：

```powershell
.\nova.cmd fetch
.\nova.cmd build
.\nova.cmd new ..\work
.\nova.cmd check ..\work
.\nova.cmd run ..\work
```

`new` 不复制文件树，只写 `nova.json`、`tsconfig.json`、空的 `src/main.ts` 帧回调和 `AGENTS.md` 技术指引。不会创建相机、灯光、材质、角色、界面、玩法、机位表或审美目标。启动后没有作品是正常的。

用 `nova capabilities` 定位源码与单位，按需查 [公共 API](docs/api/index.md)、[操作指南](docs/howto/README.md) 和 [错误码](docs/errors.md)。项目可用 `brief` 保留原话，`inspect` 检查实际显示与场景，`test`、`record` 验证行为与音画，`trial` 分开首轮和交付证据，`package --verify` 验证发行。所有内容都由项目输入。

## 兼容边界

4.0 是破坏兼容版本，不是画质认证。停止分发作品、模板、历史素材恢复和旧阶段验收。角色、环境、合成音与材质不再提供成套造型或演出；虚拟几何接收项目网格，虚拟纹理接收项目图片或生成回调。旧调用需迁移到显式输入，不自动替换。简报和镜头计划只使用 v2。`nova accept` 仅验证[工程范围](docs/acceptance/README.md)。

自有代码使用 MIT 许可；第三方许可与版本见 [依赖说明](docs/third-party/README.md) 及 `third_party/VERSIONS.md`。
