# Nova 5.0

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

## 成品质量由工作模型自主审查

引擎所有检查、review、回放和验收均为技术与工程诊断，`ok`、`passed` 只描述对应执行范围。命令提供实际设置、测量和证据，不判断游戏是否好看、好玩或满足用户原始目标。工作模型需直接审查实际音画、动态交互与完整流程，披露缺失证据，并把自主审查与独立外部评审分开。持续最高优先级是提高真实陌生任务首次交付质量与有效迭代速度，具体排期只维护在现行路线中。

## 兼容边界

5.0 删除旧内容生成入口、固定质量组合和隐式界面样式。项目需显式提供内容与样式，缺失资源和不支持的请求应保留错误证据。当前工程检查与画质验证的范围分别记录，不能从版本号推断完成度。

自有代码使用 MIT 许可；第三方许可与版本见 [依赖说明](docs/third-party/README.md) 及 `third_party/VERSIONS.md`。
