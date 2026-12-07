# 第三方组件速查

这里是 nova 依赖的每个第三方库的"怎么用、怎么接、哪里会坏"的摘要，写给要在引擎里使用、调试、升级这些组件的 AI 和人。目标是不用去读 V8、Slang、Streamline 之类庞大的上游资料，就能在正确的版本上做对事。

**版本与二进制同步。** 每篇文档写的是 `third_party/VERSIONS.md` 锁定的那个版本，依据是仓库里同版本的头文件、文档和引擎集成代码（`third_party/_downloads/…` 与 `third_party/<子模块>/`），不是网上最新的资料。`nova lint` 的 `third-party-docs` 规则强制这件事：

| 检查 | 失败的含义 |
|---|---|
| 每篇文档开头的 `<!-- nova-third-party: row="…" version="…" -->` 必须匹配 `third_party/VERSIONS.md` 里的一行 | 依赖升级了但文档没改（或文档写错了版本） |
| `third_party/VERSIONS.md` 的每一行都要被某篇文档的标记覆盖 | 新增依赖没有写速查 |
| 预编译二进制（V8、Slang、DXC、Agility、DirectStorage、Streamline、FidelityFX、Node/esbuild/TypeScript）的版本必须在 `third_party/downloads.json` 对应条目里出现 | VERSIONS.md 与实际锁定的文件不一致 |

## 升级一个依赖时

1. 改 `third_party/downloads.json`（预编译件：新 URL、`sha256`；`nova fetch --vendor` 把新压缩包收进 `third_party/vendor/` 并写 `vendor_sha256`）或子模块指针。
2. 改 `third_party/VERSIONS.md` 对应的行，并写 ADR（`docs/decisions/NNNN-…md`，升级必须有）。
3. 打开对应的 `docs/third-party/<名>.md`，按"升级检查清单"一节逐项处理；把"版本相关事实"、"常见现象"里已经不成立的删掉，把新版本的变化补上；最后改文档开头的 `version="…"`、表里的"版本"和"本文依据"。
4. `python tools/nova.py lint` 通过后，再跑受影响阶段的验收（文档里的清单会说明是哪些）。

文档里"未验证"的条目表示作者没有在这个版本上实际确认；确认之后把"未验证"改成事实。

## 目录

| 文档 | 覆盖的组件 |
|---|---|
| [streamline.md](streamline.md) | NVIDIA Streamline：DLSS 超分、DLAA、光线重建、帧生成、Reflex |
| [fidelityfx.md](fidelityfx.md) | AMD FidelityFX ffx-api：FSR 3.1 超分 |
| [nrd.md](nrd.md) | NRD 降噪器、ShaderMake、MathLib |
| [agility-sdk.md](agility-sdk.md) | D3D12 Agility SDK、DirectX-Headers、调试层与 DRED |
| [directstorage.md](directstorage.md) | DirectStorage、GDeflate |
| [dxc.md](dxc.md) | DirectX Shader Compiler |
| [v8.md](v8.md) | V8 |
| [slang.md](slang.md) | Slang |
| [js-toolchain.md](js-toolchain.md) | esbuild、Node.js、TypeScript |
| [nvrhi.md](nvrhi.md) | NVRHI |
| [sdl3.md](sdl3.md) | SDL3 |
| [jolt.md](jolt.md) | Jolt Physics |
| [recast-detour.md](recast-detour.md) | Recast & Detour |
| [rmlui-freetype.md](rmlui-freetype.md) | RmlUi、FreeType |
| [meshoptimizer.md](meshoptimizer.md) | meshoptimizer |
| [audio-libs.md](audio-libs.md) | miniaudio、stb（含 stb_vorbis） |
| [tracy.md](tracy.md) | Tracy |
| [small-libs.md](small-libs.md) | enkiTS、efsw、nlohmann/json、doctest、NVIDIA FLIP |

任务向的做法见 [docs/howto/](../howto/README.md)。
