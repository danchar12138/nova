# 示例、演示与模板索引

> 由 `nova docs` 生成，请勿手工修改。示例同时是黄金图测试，是写法的首选参考：`nova run examples/<名>`，`nova check examples/<名>`。

## 示例（`examples/`）

| 项目 | 内容 |
|---|---|
| `examples/00-clear` |  |
| `examples/01-compute-pattern` | a compute shader paints a pattern into a texture every frame and the engine shows it in the window. |
| `examples/02-mesh-shader-triangle` | a mesh shader draws a spinning triangle into an offscreen texture, which the engine presents. |
| `examples/03-hot-reload` | hot reload. Edit this file or shaders/wave.slang while the example runs. |
| `examples/04-ctl-closed-loop` | the AI closed loop. A square the game exposes to ctl: move it with `nova ctl eval`, watch it with |
| `examples/05-pbr-spheres` | a grid of spheres with metalness 0..1 (columns) and roughness 0.05..1 (rows), lit by a sun and a point light. |
| `examples/06-gltf-helmet` | loads a glTF model (DamagedHelmet from the Khronos sample assets; run `nova fetch --bench` once to download it), |
| `examples/07-shadows` | cascaded shadow maps. A sun with castShadow lights a field of boxes and spheres; the cascades follow the camera. |
| `examples/08-sponza` | Example 08 / bench scene B1: the Khronos Sponza atrium lit by a shadow-casting sun and a procedural sky. |
| `examples/09-slang-material` | SlangMaterial and sorted transparency. A hologram torus knot (custom Slang shader) stands between two panes of |
| `examples/10-city` | Example 10 / bench scene B2: a procedurally generated city used as the large-scene stress test (the Amazon Bistro is a multi-gigabyte |
| `examples/11-instancing` | 6,400 instanced boxes forming a rippling field. One InstancedMesh is one draw call; the GPU culls instances that are |
| `examples/12-three-tutorial` | a typical Three.js tutorial program, written exactly as it would be for the browser (import from "three", browser globals, |
| `examples/13-point-lights` | many local lights. Eight coloured point lights circle a pillar field while a spot light sweeps the floor. Lights use physical |
| `examples/14-material-gallery` | the built-in materials side by side: Basic (unlit), Lambert, Phong, Standard, Physical with clear coat, an emissive material |
| `examples/15-exposure-ramp` | emissive spheres of radiance 0.05 .. 50 (each step is 2x) under the default ACES tone mapping. Shows how highlights roll off |
| `examples/16-custom-pass` | a custom render pass written with the public API only. The built-in Renderer draws the scene (with `present: false`); then a |
| `examples/17-upscaling-hud` | upscaling and frame generation with a heads-up display. The scene is rendered below the output resolution and upscaled |
| `examples/18-dynamic-resolution` | dynamic resolution. Three layers of an expensive transparent material cover the screen; every 600 frames its cost changes |
| `examples/19-physics` | rigid-body physics. A pyramid of 21 boxes is hit by a ball at frame 60. The physics world steps itself at the fixed |
| `examples/20-navigation` | navigation. A crowd of 12 agents walks from one side of a wall to the other through a door; at frame 150 the door |
| `examples/21-animation` | skeletal animation. Four copies of one skinned character: (1) idle, (2) walk, (3) idle with a wave on the arm (a masked |
| `examples/22-ui` | the user interface. An RML document (ui/hud.rml: HTML/CSS-like) with Chinese, English and digits mixed, buttons that raise |
| `examples/23-audio` | spatial audio. A listener (blue) at the origin, three looping tones (cross markers: green = clear, red = occluded by the |
| `examples/24-third-person` | Third-person action starter: a character with idle / walk animation, jump and a sword swing, enemies that chase it over a |
| `examples/25-post-effects` | the post processing stack (PLAN P7-6). The built-in effects live in `renderer.post` (on the anti-aliased HDR image, before tone |
| `examples/26-atmosphere` | physically based atmosphere (Rayleigh + Mie + ozone, multiple scattering, aerial perspective) and a day/night cycle. |
| `examples/27-fog` | volumetric fog and light shafts with a static camera. A low sun shines through a colonnade: the cascaded shadow maps carve |
| `examples/28-area-lights` | area lights and light profiles. A rectangle light (luminance in nits), a spherical lamp (point light with a radius), a spot light |
| `examples/29-decals` | decals. Projected boxes paint textures onto the surfaces inside them: road markings on the floor, a dirt splat that spans the |
| `examples/30-refraction` | screen space refraction. MeshPhysicalMaterial with `transmission` bends the opaque scene behind it: clear glass, frosted glass |
| `examples/31-virtual-geometry` | virtualized geometry. Three procedural meshes (a terrain patch of 1.5 M triangles, a rock of 400 k, a torus knot of 400 k) are baked into |
| `examples/32-hybrid` | the hybrid renderer (`mode=hybrid`). The raster pipeline draws the visibility buffer; ray tracing adds sun and light shadows, |
| `examples/33-rt-reflections` | only ray traced reflections on the raster renderer. Every ray traced feature can be switched on by itself: here shadows come from |
| `examples/34-path-tracing` | real-time path tracing (`mode=pt`). Every pixel traces paths with several bounces: the red and green wall color the white ones, the |
| `examples/35-materials` | the OpenPBR material models on two rows of spheres, rendered with the path tracer: |
| `examples/36-character` | characters. Three procedural humanoids (no asset files): |
| `examples/37-particles` | GPU particles. A campfire (lit smoke + fire sparks that bounce off the ground), a fountain of streaked water drops that splash on |
| `examples/38-weather` | day-night and weather. A Weather controller drives the sun, the cloud layer, the fog, rain/snow particles and the wetness of every |
| `examples/39-ocean` | FFT ocean. Two spectrum cascades, foam, shore, caustics, sun glint and an underwater view. The camera drifts forward and, after |
| `examples/40-terrain` | terrain and vegetation. A 4 km island (level of detail chunks with runtime albedo, wind-swept forest, grass and rocks), the FFT ocean and |
| `examples/41-volumes` | GPU gas simulation. A campfire-like flame with smoke (left) and an explosion (right) in two 96^3 grids, ray marched with fire |
| `examples/42-destruction` | destruction. Walls fractured in advance into Voronoi pieces (convex hulls simulated by Jolt); a heavy ball hits the first wall, the |
| `examples/43-village` | a stylized village made only from code (no model, texture or sound file): noise terrain, houses extruded from outlines, a church spire |
| `examples/44-procgen` | the procedural toolbox on one table. From left to right: a mug modelled as a signed distance field (a cylinder minus a smaller one, a torus |
| `examples/45-procedural-audio` | procedural audio. A bell is synthesized from a graph of oscillators and envelopes (no sound file), then heard in two rooms: the room impulse |
| `examples/46-quality` | graphics quality presets. applyQuality() sets the renderer's quality settings from a preset: "low", "medium", "high" or |
| `examples/47-trails` | ribbon trails and mesh particles. A sword swing leaves an additive ribbon behind its tip (the trail follows an offset in the blade's space), |
| `examples/48-asset-reload` | asset hot reload. A texture (assets/paint.bmp) and a glTF model (assets/quad.gltf + quad.bin) are loaded from files. While the example runs, replace |
| `examples/49-ui-input` | typing into a UI text field. An `<input>` of an RML document gets the keyboard focus when it is clicked; while it has the focus the window |
| `examples/50-virtual-textures` | virtual textures and baked displacement. Four PBR materials of 4096 x 4096 texels (stone, moss, brick, sand: colour, normal and ORM maps, twelve |

## 演示（`demos/`）

| 项目 | 内容 |
|---|---|
| `demos/ai-game` | 一个完全由代码生成内容的 3D 俯视角生存射击小游戏，用 nova 引擎做成。项目里没有任何外部素材文件：地形、遗迹、树石、角色、特效、贴图、音效和音乐都是运行时用代码生成的。 |
| `demos/hero-combat` | 一个第三人称战斗演示：主角在黄昏的石柱竞技场里对付 7 个敌人（士兵、重甲兵、无人机），可以打碎箱子、石柱和砖墙。 |
| `demos/open-world` | 一座 16 km² 的程序化岛屿：地形、森林、草、灌木、岩石、两个湖、FFT 海洋、体积云、昼夜天空、天气（含暴风雨和雪）、环境音。**全部由代码生成**，没有任何贴图、模型、音频文件。三种实时渲染模式（光栅、混合光追、实时路径追踪）可以在运行中随时切换。 |

## 模板（`templates/`，`nova new <模板> <目录>`）

| 项目 | 内容 |
|---|---|
| `templates/2d` | 2D platformer starter: tiles, a running and jumping player, coins, enemies you can stomp, a flag. Orthographic camera, flat colours. |
| `templates/3d` | 3D starter: a sunlit stage with PBR materials, a spinning cube and an orbiting camera. It is set up for the best image the GPU can carry: |
| `templates/blank` | Blank starter: an empty scene that renders a background colour, and one parameter you can change while it runs. |
| `templates/fps` | First-person shooter starter: walk, jump, shoot boxes that get knocked about, reload, a HUD and spatial sound. |
| `templates/sim` | Simulation starter. Run it as a picture:      nova run <project> |
| `templates/third-person` | Third-person action starter: a character with idle / walk animation, jump and a sword swing, enemies that chase it over a |

