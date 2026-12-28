# ![Nova - AI-Native Game Engine](.github/assets/nova.svg)

**Let the model lead creation. Let the engine expose the truth.**

Nova is an AI-Native real-time game engine for Windows x64. It gives a working model an open creative surface, a precise technical contract, and a transparent path from intent to implementation and runtime evidence. The model can begin with a creative goal, inspect the available capability, compose systems, or take over any lower layer when the project needs it.

Nova is designed around **AI-Native open creation**.

- **Open creation** - gameplay, visual language, world structure, and assets are chosen by the project instead of being dictated by built-in templates.
- **Model-led production** - the working model can move from intent to implementation and deepen into TypeScript, shaders, native code, or project state when needed.
- **Transparent contracts** - capability declarations, source implementations, project usage, and runtime facts stay traceable through one technical path.
- **Progressive discovery** - one entry point gives the smallest useful answer first, then expands into the full map, constraints, source, and evidence on demand.
- **A strong foundation** - rendering, scene, asset, input, audio, and runtime infrastructure stay focused on reliable primitives so the creative ceiling belongs to the model and the project.

[Download the game SDK](https://github.com/danchar12138/nova/releases/latest) | [Engine guide](ENGINE-GUIDE.md) | [Development roadmap](DEVELOPMENT-ROADMAP.md) | [Report an issue](https://github.com/danchar12138/nova/issues/new/choose)

## Choose your entry point

| Goal | Start here | Includes |
| --- | --- | --- |
| Create a game with Nova | Download the `SDK.zip` asset from [Releases](https://github.com/danchar12138/nova/releases) | A ready-to-run engine, game development CLI, visible engine capabilities, and required runtime inputs |
| Change the engine itself | Clone this repository | Engine source, native implementation, shaders, tests, pinned dependencies, and development tools |
| Understand what is available | Run `nova api` inside a workspace | A progressive path from creative intent to contracts, source, and current project facts |

The SDK is for game creation. The source repository is for engine work. GitHub's automatically generated Source code archive is not an SDK and does not contain built runtimes.

## Start creating in five minutes

Extract the SDK and run this from its root directory:

```powershell
.\nova.cmd new --workspace ..\MyGame
Set-Location ..\MyGame
.\nova.cmd check
.\nova.cmd run
```

The workspace starts with a blank project. Game code lives in `project/`, while the engine is available under `nova/`. When a new model takes over, begin at the workspace `AGENTS.md` and `nova/ENGINE-GUIDE.md`. The workflow is designed to reveal more context when the task requires it instead of requiring the entire engine to be memorized first.

## One capability entry point

For a complex request, establish global awareness first and then inspect the relevant contract and implementation. The same command accepts a creative intent or an exact symbol and expands only as far as needed.

```powershell
.\nova.cmd api --all
.\nova.cmd api "third-person character movement with terrain following and camera collision"
.\nova.cmd api Physics.limitCamera
.\nova.cmd api Physics.limitCamera --source
```

A short result, a missing match, or an output limit does not establish that Nova lacks a capability. Check the complete map, neighboring modules, source implementation, and project constraints before deciding whether to reuse, compose, or extend a foundation.

## Engine development

```powershell
git clone https://github.com/danchar12138/nova.git
Set-Location nova
.\nova.cmd build
.\nova.cmd accept engineering
```

Engine developers can change TypeScript, shaders, or C++ and use the same engineering entry points to inspect contracts, build runtimes, and verify observable results. Nova keeps creative logic out of forced templates and preserves a path to deeper implementation when a project needs one.

## Design principle

Nova provides a clear, stable, observable foundation. Gameplay, style, camera language, asset choices, and final aesthetic belong to the project and its working model. The engine exposes real capabilities and real limits so the model can make informed technical choices while retaining freedom to compose systems or take over a local layer.

## Brand resources

The [NV icon](native/app/nova.ico), [banner source](.github/brand.py), and [SVG banner](.github/assets/nova.svg) are kept as editable brand sources. Regenerate the public assets with:

```powershell
python .github/brand.py
```

## Feedback and contribution

- [Report a runtime or engineering issue](https://github.com/danchar12138/nova/issues/new?template=bug.yml)
- [Describe a capability discovery or creation need](https://github.com/danchar12138/nova/issues/new?template=discovery.yml)
- [Read the current development roadmap](DEVELOPMENT-ROADMAP.md)

Include the Nova version, shortest reproduction, expected result, and actual result. Remove private paths, credentials, and unreleased assets before submitting.

## License and third-party components

This repository currently has no single project-wide open-source license. Before external redistribution, review the project authorization and the individual terms in the [third-party component inventory](third_party/components.json).
