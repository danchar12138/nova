# API 索引（`lib/nova`）

> 由 `nova docs` 生成，请勿手工修改。`import { 名字 } from "nova"`；每一项的完整说明（含单位和示例）是源码里的 JSDoc，类型来自同一份源码。下表只列声明所在的文件和 JSDoc 的第一句。示例索引见 [examples.md](examples.md)，模块设计见 `docs/architecture/`。 共 588 个导出声明（`index.ts` 里的 `export ... from` 不重复列出，见声明所在的文件）。

## `anim.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Skeleton` | class | The node hierarchy of a model with its rest pose. |
| `AnimationClip` | class | A sampled animation of a skeleton. |
| `Skin` | class | A skin: which nodes are the joints of a mesh and their inverse bind matrices. |
| `PlayOptions` | interface | Options of `Animator.play`: looping, speed, crossfade time and start time. |
| `LayerOptions` | interface | Options of `Animator.setLayer`: blend mode (blend, override, additive), weight and the joint subtree the layer affects. |
| `IkOptions` | interface | Two-bone IK for `Animator.setIk`: the chain (root, mid, end), the target and the pole point, in model space. |
| `Animator` | class | Plays and blends clips of one skeleton and exposes the resulting pose. |
| `MorphData` | interface | What a SkinnedMesh needs from the baked file besides the bind-pose geometry. |
| `DeformedGeometry` | class | The geometry of a SkinnedMesh: the bind pose lives in `source`, the deformed result in a GPU buffer of its own that the renderer draws. |
| `SkinnedMesh` | class | A mesh deformed on the GPU by the pose of an Animator (skin) and/or by morph targets. |
| `PoseCorrective` | interface | An authored target index and its joint-local unit quaternion, with activation radius in radians. |
| `lerp` | const | Linear blend of two floats; handy for blend-tree style code (`anim.setLayer("lean", clip, { weight: lerp(a, b, t) })`). |

## `app.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `quit` | function | Ends the game after the current frame (the process exits with code 0). |
| `onStart` | function | Registers a callback that runs once, right before the first frame of this script version. |
| `onFrame` | function | Registers a per-frame callback. |
| `onFrameEnd` | function | Runs after all ordinary frame callbacks, before rendering. |
| `onFixedUpdate` | function | Registers a fixed-rate callback (`time.fixedDelta`, 60 Hz by default). |
| `setFixedRate` | function | Sets the fixed update rate in Hz (1..1000). |
| `onDispose` | function | Runs `callback` when this version of the script is replaced by a hot reload or the engine shuts down. |
| `isDeterministic` | const | True when the engine runs in deterministic mode (`seed=`, `deterministic=1` or an input replay). |
| `display` | const | The window the game runs in: client size in pixels, and whether the engine was asked to present HDR (`hdr=on`). |
| `WindowState` | interface | Current client and desktop sizes in pixels. |
| `windowState` | function | Reads actual window state, or null in a headless run. |
| `requestFullscreen` | function | Requests desktop fullscreen or restores the previous window. |
| `renderConfig` | const | What the engine resolved at startup from `upscaler=`, `quality=`, `framegen=`, `reflex=` (or nova.json "render") and from the GPU: `upscaler` is the… |
| `holdExit` | function | Asks the engine to wait: while held, the run does not end at `frames=N` and does not take the `autoshot=N` screenshot. |

## `assets/gltf.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `BakedGeometry` | class | A geometry whose interleaved vertex data (64 bytes per vertex) and indices come straight from a baked file. |
| `GLTF` | interface | What GLTFLoader returns (Three.js-compatible subset). |
| `GLTFLoader` | class | Loads glTF 2.0 files (`.gltf` and `.glb`). |

## `assets/hot.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `AssetKind` | type | What changed: a "texture", a glTF "model" or an "audio" clip. |
| `AssetReloadEvent` | interface | Result of one reload, for `onAssetReload`. |
| `trackAsset` | function | Engine internal: registers an asset that was loaded from `path` (and the extra files it depends on, `deps`) so that a change of any of those files ca… |
| `onAssetReload` | function | Calls `callback` after every reload of a texture, model or sound (also failed ones). |
| `reloadAsset` | function | Reloads every loaded asset that was read from `path` (or `"*"` for all of them), in place. |
| `assetsChanged` | function | Engine internal: called with the JSON list of changed project files. |
| `touchMaterialsUsing` | function | Engine internal: the materials that use `texture` get a new version, so the renderer packs their texture slots again (the texture's GPU copy is new). |
| `copyMaterialInto` | function | Engine internal: copies the parameters of `src` into `dst` (same class) so references to `dst` stay valid. |

## `assets/materialx.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `MaterialXDocument` | interface | The result of `MaterialXLoader.load`. |
| `MaterialXLoader` | class | Imports MaterialX (.mtlx) documents into OpenPBRMaterial objects: `load(path)` reads a file, `parse(text, baseDir)` takes the XML text. |

## `assets/mips.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `buildMipChainRgba8` | function | Builds a tightly packed RGBA8 chain including the original level. |

## `assets/textures.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `CompressOption` | type | Block compression request of a loader: true = by policy (BC7 for images of at least 256 x 256 texels with sides that are multiples of 4), false = nev… |
| `TextureLoader` | class | Loads an 8-bit image file as a Texture (sRGB by default, like Three.js `colorSpace = SRGBColorSpace` for color maps). |
| `CompressTextureOptions` | interface | Options of {@link compressTexture}. |
| `compressTexture` | function | Block-compresses an rgba8 texture you made yourself (`DataTexture`, `bakeTexture`, a canvas readback) in place: the texture gets its whole mip chain… |
| `HDRLoader` | class | Loads a Radiance `.hdr` image as an equirectangular environment map (RGBA32F, linear). |
| `RGBELoader` | const | Three.js name of {@link HDRLoader}. |

## `assets/virtualtextures.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `residentMaterial` | function | The same procedural material as `VirtualTextureSet.bake` makes, as ordinary resident textures (BC7 colour and ORM, BC5 normal, full mip chain): the f… |

## `audio.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `AudioOptions` | interface | Options of `AudioSystem`: sound device, physics world used for occlusion, occluding layers. |
| `SoundPlayOptions` | interface | Options of `AudioSystem.play`: volume, pitch, looping, position (makes it spatial), distance range, rolloff and a name for the log. |
| `ReverbSettings` | interface | Reverb settings of a bus or zone. |
| `DuckOptions` | interface | Options of `AudioSystem.duck`: which bus is lowered, which bus triggers it and how fast. |
| `ReverbZoneOptions` | interface | Options of `AudioSystem.reverbZone`: a sphere (`radius`) or box (`size`) around `center` in which the listener hears the reverb on `bus`. |
| `AudioBus` | class | A mixer bus: a group of sources with a shared volume, mute and reverb. |
| `ReverbZone` | class | A reverb zone created by `AudioSystem.reverbZone`. |
| `Sound` | class | A decoded or synthesized sound. |
| `AudioSource` | class | A playing sound. |
| `AudioSystem` | class | The audio engine of an application: one per process. |
| `stereoLevels` | function | Root-mean-square level of the left and right channel of interleaved stereo samples (tests and tools). |

## `character/animationgraph.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `AnimationBlend` | type | A clip name or a two-way blend of child nodes. |
| `AnimationState` | interface | Ordered outgoing transitions. |
| `AnimationStateMachine` | class | Controls the locomotion blends of an animator. |

## `character/cloth.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `SphereCollider` | interface | A sphere the cloth is pushed out of: `center` in world space and `radius`, both in m. |
| `ClothOptions` | interface | Options of a {@link Cloth}: size, grid resolution, material and where it hangs. |
| `Cloth` | class | A position based dynamics cloth on a `columns` x `rows` particle grid; add `mesh` to the scene, pin some particles and call `update(dt)` every frame. |
| `createCape` | function | A cape hanging from the shoulders of a humanoid: it is pinned along the line between the shoulders, collides with the torso and the head, and follows… |

## `character/face.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Expression` | type | Named facial expressions for `FaceRig.setExpression`. |
| `Viseme` | type | Mouth shapes of speech sounds for `FaceRig.say`; `rest` is the closed neutral mouth. |
| `FaceRig` | class | Weights of the face morph targets of a humanoid, with expression blending, visemes, blinks and eye movement. |

## `character/hair.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `HairStyle` | type | Hairstyle presets of {@link Hair}; they differ in strand length (about 0.07, 0.17 and 0.3 m). |
| `HairOptions` | interface | Options of a {@link Hair}: style, color and the strand, guide and segment counts. |
| `Hair` | class | Strand hair on a humanoid's head with a guide simulation and three LODs. |

## `character/humanoid.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `HUMANOID_JOINTS` | const | Names of the joints (the order of the skeleton nodes). |
| `FACE_SHAPES` | const | The face: morph target names of the head (see FaceRig). |
| `FaceShape` | type | Name of one face morph target of the humanoid head, weight 0..1 (see FaceRig). |
| `HEAD_CENTER` | const | Center of the head ellipsoid in the humanoid's rest pose, model space (m). |
| `HEAD_RADII` | const | Semi-axes (x, y, z) in m of the head ellipsoid centered at {@link HEAD_CENTER}. |
| `ClipInfo` | interface | Forward speed (m/s along +z, the character's facing) of the clips `createHumanoid` builds; the controller moves the character at this speed. |
| `createLocomotionClips` | function | The locomotion clips (and their speed profiles) built for `skeleton`. |
| `HumanoidOptions` | interface | Options of {@link createHumanoid}: body materials, crowd mode, clips and eyes. |
| `Humanoid` | interface | A humanoid and what is needed to drive it. |
| `humanoidRest` | function | Rest pose of the humanoid skeleton as 10 numbers per joint (translation xyz, rotation quaternion xyzw, scale xyz), joints in skeleton order. |
| `createHumanoid` | function | Builds a humanoid with its own deformed mesh buffers. |
| `HUMANOID_LOCAL` | const | Local rest translations of the joints (parents precede children) and their parent indices: the data of the humanoid skeleton. |
| `HUMANOID_PARENT` | const | Parent joint index of every humanoid joint (-1 for the root); parents precede their children. |
| `humanoidJoint` | function | Index of a joint of the humanoid by name. |
| `HUMANOID_REST_HEAD` | const | Rest (bind) position of the head joint, model space. |

## `character/ik.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `EffectorName` | type | The end effectors of {@link FullBodyIK}: the hands and feet, named after the joints they move. |
| `FullBodyIK` | class | Full-body IK for a humanoid: `reach` sets hand and foot targets, `look` sets a head target and `solve()` poses the limbs, pelvis and spine. |

## `character/motionmatching.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `MotionClipSource` | interface | A clip with the root motion it contains. |
| `MotionDatabaseOptions` | interface | Options of a {@link MotionDatabase}: foot joint names, sampling rate and trajectory horizon. |
| `MotionDatabase` | class | The pose features of every frame of a set of clips. |
| `MatchQuery` | interface | What a query asks for: the speed and yaw rate of the character now and as the input wants it to be. |
| `MatchResult` | interface | Result of `MotionMatcher.search`: the best database `frame` with its `cost`, and the cost of staying on the running clip (`stayCost`, Infinity when t… |
| `MotionMatcher` | class | Searches a MotionDatabase for the frame that best continues the current pose toward the wanted motion. |
| `FootLock` | class | Pins the feet that stand on the ground at the place they touched down, so crossfades, speed changes and curves do not slide them: the pelvis drops wh… |
| `CharacterControllerOptions` | interface | Options of a {@link CharacterController}: steering, search and crossfade timing, speed scaling, foot lock and start pose. |
| `CharacterController` | class | Drives a humanoid with motion matching: you give it the wanted velocity, it picks the clips, moves the character and locks the feet. |
| `humanoidMotionDatabase` | function | The motion database of a procedural humanoid's own locomotion clips (idle, walks, run, stops). |

## `character/physical.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `PhysicalAnimation` | class | Spring driven reactions laid over the animation: `hit` kicks a joint chain, `setRootAcceleration` feeds in the body's motion and `update(dt)` applies… |

## `character/proctex.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `createIrisTexture` | function | Iris, pupil and sclera in planar uv: the iris is centered at (0.5, 0.5) with radius 0.22 (the EyeMaterial default `irisRadius`). |
| `createEyeballGeometry` | function | An eyeball sphere (looks along +z) with planar uv: the iris texture is projected along z, so `EyeMaterial` finds the iris at the front. |
| `createPoreNormalMap` | function | A tiling skin pore detail normal map (tangent space). |
| `TearMeniscusOptions` | interface | Options of {@link createTearMeniscus}. |
| `createTearMeniscus` | function | The tear meniscus of an eye: the wet line of liquid where the lids meet the eyeball, a thin tube (thicker at the lower lid) along the almond shaped o… |

## `character/qmath.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `V3` | type | A vector [x, y, z]. |
| `Q4` | type | A unit quaternion [x, y, z, w]. |
| `add` | const | Sum of two vectors. |
| `sub` | const | Difference `a - b` of two vectors. |
| `mul` | const | Vector `a` scaled by the number `k`. |
| `dot` | const | Dot product of two vectors. |
| `cross` | const | Cross product `a x b` (right handed). |
| `len` | const | Length of a vector. |
| `norm` | const | Unit vector in the direction of `a` ([0, 1, 0] when `a` is too short). |
| `qmul` | const | Quaternion product `a * b`: applies `b` first, then `a`. |
| `qinv` | const | Inverse of a unit quaternion (its conjugate). |
| `qaxis` | const | Quaternion for a rotation of `angle` radians about the unit vector `axis`. |
| `qrot` | const | Rotates the vector `v` by the quaternion `q`. |
| `qfromTo` | const | Shortest rotation that turns the direction `a` into the direction `b` (inputs are normalized; for opposite directions a half turn about a perpendicul… |
| `smooth` | const | Smoothstep: 0 at or below `a`, 1 at or above `b`, a smooth cubic ramp between. |

## `clock.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `time` | const | The game clock. |

## `controls.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `OrbitControls` | class | Orbit, pan and dolly a camera around `target` with the mouse (Three.js `OrbitControls`; angles in radians, distances in meters). |

## `debug.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ParamOptions` | interface | Limits and documentation of a parameter. |
| `Param` | class | A named value that `nova ctl param.set` can change while the game runs. |
| `param` | function | Registers a parameter that ctl (and later the editor UI) can read and write. |
| `DebugObject` | interface | An object the game makes visible to `ctl scene.dump` and `scene.query`. |
| `debugScene` | const | Registry of observable objects. |
| `toPlain` | function | Converts any value to plain JSON-compatible data; cycles and functions become strings. |
| `registerState` | function | Registers the simulation state that `ctl state.hash` covers. |
| `stateHash` | function | Hash of the registered states, the frame number and the state of `nova.random` (same build, machine, seed and input: same hash). |
| `registerGraph` | function | Engine internal: lets `ctl graph.get` list a render graph. |

## `debugdraw.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Point` | type | A point in world space (metres) or, without a camera, `[x, y]` in pixels. |
| `Rgba` | type | Linear RGBA, each 0..1. |
| `DebugDraw` | class | Collects debug lines and draws them with a compute shader. |

## `debugview.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `DebugView` | class | Draws debug lines in world space into the renderer's UI layer. |

## `errors.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `NovaError` | class | An error raised by the nova library. |
| `callerLocation` | function | Returns "file:line:col" of the first stack frame outside the nova library: where user code made the call. |

## `fs.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `readFile` | function | Reads a whole file. |
| `readText` | function | Reads a UTF-8 text file. |
| `readJson` | function | Reads and parses a JSON file. |
| `exists` | function | True when the file or directory exists. |
| `writeFile` | function | Writes a file (strings are UTF-8) under `.nova/` or `saves/`. |
| `list` | function | Names of the entries in a directory; sub-directories end with "/". |

## `fx/clouds.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `VolumetricClouds` | class | Cloud layer settings; every field can be changed at any time (a {@link Weather} controller animates them). |

## `fx/destruction.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `FracturePiece` | interface | One convex piece of a fractured box, in coordinates relative to its own center. |
| `voronoiFracture` | function | Fractures a box (half extents `halfExtents`, centered at the origin) into about `count` convex pieces. |
| `DestructibleOptions` | interface | Options of a {@link Destructible}. |
| `Destructible` | class | A box that breaks into Voronoi pieces. |

## `fx/gas.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `GasEmitter` | interface | A source of smoke, heat and fuel in a {@link GasSimulation}. |
| `GasOptions` | interface | Options of a {@link GasSimulation}. |
| `GasSimulation` | class | A gas simulation (smoke / fire / explosion) with its renderer. |

## `fx/ocean.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Ocean` | class | Ocean settings. |

## `fx/particles.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `SETTINGS_FLOATS` | const |  |
| `ParticleOptions` | interface | Options of a {@link ParticleSystem}. |
| `dummyMeshBuffer` | function |  |
| `acquireAccum` | function |  |
| `releaseAccum` | function |  |
| `ParticleSystem` | class | A GPU particle system. |

## `fx/terrain.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `TerrainOptions` | interface | Options of {@link TerrainHeight} and {@link Terrain}. |
| `TerrainHeight` | class | The height of the terrain as a function of x and z: a heightmap of continents and mountains sampled at 4 m (computed once, bilinear) plus fine detail… |
| `terrainColor` | function | The terrain layer blend (height, slope = 1 - normal.y, position): returns an sRGB color. |
| `Terrain` | class | The terrain object. |

## `fx/terrainvt.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `TerrainPageGenerator` | class | Generates the pages of a terrain colour virtual texture of `texels` x `texels` (a power of two from 128) covering the whole terrain. |

## `fx/trails.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `TrailOptions` | interface | Options of a {@link RibbonTrails} set. |
| `RibbonTrail` | class | One ribbon of a {@link RibbonTrails}: call `setPosition` every frame (or give it a `target` object to follow) and the ribbon grows behind it. |
| `RibbonTrails` | class | A set of ribbon trails sharing one look. |

## `fx/vegetation.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `WindField` | class | A wind field: a steady wind plus travelling gusts. |
| `VegetationPart` | interface | One part of a species: detailed and simplified geometry with a material. |
| `VegetationSpecies` | interface | Placement and drawing rules of one kind of plant. |
| `VegetationGround` | interface | What {@link Vegetation} needs of the ground: its size, heights and normals. |
| `VegetationPlant` | interface | One plant placed by hand with {@link VegetationOptions.plants}: always there while it is within the species' distance, whatever the placement rules s… |
| `VegetationOptions` | interface | Options of {@link Vegetation}. |
| `Vegetation` | class | Plants on a terrain. |

## `fx/weather.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `WeatherState` | interface | The numbers a weather type consists of. |
| `WEATHER_PRESETS` | const | Built-in weather types for {@link Weather.setWeather} and {@link Weather.transitionTo}. |
| `WeatherName` | type | Name of a built-in weather in {@link WEATHER_PRESETS}. |
| `WeatherOptions` | interface | Options of a {@link Weather}. |
| `Weather` | class | Day-night and weather controller. |

## `fx/worlddebris.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `DebrisRock` | interface | A debris rock for offline settling. |
| `SettledRock` | interface | Settled rock pose, with an awake flag to identify a bake that needs more steps. |
| `settleWorldDebris` | function | Drops sphere collision proxies onto the baked terrain in Jolt and returns their positions and rotations. |

## `fx/worldmaps.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `WorldMapField` | type | Baked map channel. |
| `WorldMaps` | class | Metric square raster read from `nova world bake`. |

## `fx/worldwater.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `createWorldWater` | function | Extracts lake cells and river reaches from an offline drainage raster. |

## `gpu.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `BufferUsage` | const | Buffer usage bits. |
| `TextureUsage` | const | Texture usage bits. |
| `GpuObject` | class | Anything backed by a native GPU object. |
| `UavRef` | class | Shader-visible view selection: pass `texture.uav` for a `RWTexture2D<...>` field, plain `texture` for `Texture2D<...>`. |
| `BufferDesc` | interface | Creation parameters of a {@link GpuBuffer}. |
| `GpuBuffer` | class | A GPU buffer. |
| `TextureDesc` | interface | Creation parameters of a {@link GpuTexture}. |
| `GpuTexture` | class | A GPU texture (2D, array or 3D). |
| `TextureReadback` | interface | The result of {@link GpuTexture.read}: raw texels with their layout. |
| `SamplerDesc` | interface | Creation parameters of a {@link GpuSampler}. |
| `GpuSampler` | class | A texture sampler, bindless like textures. |
| `pollReadbacks` | function | Called once per frame by nova/app: delivers finished readbacks. |
| `ParamValues` | type | Values for a shader's parameter block, keyed by field name. |
| `rayTracingSupported` | function | True when the GPU supports DXR 1.1 (acceleration structures and inline ray queries from compute shaders). |
| `BlasDesc` | interface | Creation parameters of a bottom level {@link GpuAccelStruct}: one triangle mesh. |
| `TlasInstance` | interface | One instance of a BLAS in a top level structure. |
| `GpuAccelStruct` | class | A ray tracing acceleration structure: a BLAS holds a triangle mesh, a TLAS holds instances of BLASes. |
| `ComputePipelineDesc` | interface | Creation parameters of a {@link ComputePipeline}. |
| `ComputePipeline` | class | A compiled Slang compute shader. |
| `GraphicsPipelineDesc` | interface | Creation parameters of a {@link GraphicsPipeline}. |
| `DrawOptions` | interface | Where and how a {@link GraphicsPipeline.draw} call renders. |
| `GraphicsPipeline` | class | A compiled Slang raster pipeline: vertex + pixel, or mesh (+ amplification) + pixel. |
| `copyBuffer` | function | Copies bytes between buffers (executed in recording order at the start of the next frame). |
| `copyTexture` | function | Copies a whole texture to another of the same size and format. |
| `present` | function | Shows a texture in the window: at the end of the frame it is drawn over the whole render target. |
| `createBuffer` | const | Creates a {@link GpuBuffer}. |
| `createTexture` | const | Creates a {@link GpuTexture}. |
| `createSampler` | const | Creates a {@link GpuSampler}. |
| `createComputePipeline` | const | Compiles a Slang compute shader. |
| `createGraphicsPipeline` | const | Compiles a Slang raster pipeline. |
| `nativePass` | function | Runs a native pass registered by the engine (for example "streamline.frame", which feeds DLSS and frame generation) at this point of the frame. |
| `nativeService` | function | Calls a synchronous native service (for example "upscaler") with a JSON-compatible request and returns its reply. |
| `videoMemory` | function | Video memory of the primary adapter as the OS reports it: what this process uses, what it may use (the budget) and the adapter's total, in MB. |

## `graph.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `RenderGraph` | class | An ordered list of compute, raster and present passes that is recorded every frame with execute(). |

## `image.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `FloatRgbImage` | interface | A row-major, tightly packed float32 RGB image. |
| `encodeExrFloat` | function | Encode finite RGB values as an uncompressed, single-part scanline OpenEXR with FLOAT channels. |

## `input.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `InputEvent` | type | One input event, as recorded in replay files and sent with ctl `input.send`. |
| `Gamepad` | class | State of one game controller (see `input.gamepad`). |
| `setUiTextFocus` | function | Engine internal: `UI` reports whether one of its text fields has the focus; text input of the window follows (together with `input.textInput`). |
| `input` | const | Input state of the current frame. |
| `beginInputFrame` | function | Engine internal: applies the events of a new frame (JSON array text) and resets the per-frame state. |

## `math/color.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Color` | class | An RGB color; `r`, `g`, `b` are linear floats (not clamped to 1, so HDR emissive colors work). |

## `math/half.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `packFiniteHalf` | function | Encode a finite float32 value as binary16 bits, nearest with ties to even, saturating overflow at ±65504. |

## `math/index.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `MathUtils` | const | Scalar helpers (Three.js `MathUtils`). |

## `math/matrix.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Matrix3` | class | A 3x3 matrix (normal matrices, UV transforms). |
| `Matrix4` | class | A 4x4 transform matrix. |

## `math/quaternion.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `EulerOrder` | type | Order in which the three Euler rotations are applied (Three.js naming); "XYZ" is the default. |
| `Quaternion` | class | A unit quaternion (x, y, z, w). |
| `Euler` | class | Euler angles in radians with a rotation order. |

## `math/shapes.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Box3` | class | An axis-aligned bounding box. |
| `Sphere` | class | A bounding sphere. |
| `Plane` | class | A plane `normal . |
| `Ray` | class | A ray with a unit `direction`. |
| `Frustum` | class | The six planes of a view frustum (normals point inward). |

## `math/spherical.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Spherical` | class | Spherical coordinates: `radius`, polar angle `phi` from +Y (0..pi) and azimuth `theta` around Y from +Z (Three.js convention). |

## `math/vector.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Vector2` | class | A 2D vector. |
| `Vector3` | class | A 3D vector (+X right, +Y up, -Z forward). |
| `Vector4` | class | A 4D vector. |

## `nav.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `TriangleSoup` | interface | Triangles in world space: `vertices` has x y z per vertex, `indices` three per triangle. |
| `NavOptions` | type | Options of `NavMesh.build` (besides the geometry). |
| `collectTriangles` | function | Collects the triangles of every Mesh under `objects` in world space. |
| `NavObstacle` | type | A dynamic obstacle of a navigation mesh: a box (half extents, optional yaw) or a vertical cylinder; `center` is the middle of the shape in metres. |
| `Path` | interface | Result of `NavMesh.findPath`. |
| `NavMesh` | class | A baked navigation mesh. |
| `CrowdOptions` | interface | Options of the `Crowd` constructor. |
| `AgentState` | type | What `Crowd.agent` returns. |
| `Crowd` | class | Agents that walk over a navigation mesh with local avoidance (DetourCrowd). |

## `physics.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Vec3` | type | A 3-vector as `[x, y, z]`. |
| `Quat` | type | A quaternion as `[x, y, z, w]`. |
| `BodyShape` | type | Collision shape kinds of a body. |
| `MotionType` | type | How a body moves: never (static), by script (kinematic) or by the simulation (dynamic). |
| `BodyOptions` | interface | Options of `Physics.addBody`. |
| `Contact` | interface | What `Physics.onContact` listeners receive. |
| `Hit` | interface | Result of a ray or sweep: the body that was hit (if any) and where. |
| `RigidBody` | class | A body in the world. |
| `Character` | class | A character controller (capsule). |
| `PhysicsOptions` | interface | Options of the `Physics` constructor. |
| `Physics` | class | The physics world. |

## `procgen/animation.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `SpringOptions` | interface | Options of springs. |
| `springStep` | function | Advances a damped harmonic oscillator exactly: returns [position, velocity] after `dt` toward `target`. |
| `Spring` | class | A scalar spring. |
| `SpringVec3` | class | A spring on three numbers (a position, a color ...). |
| `GaitOptions` | interface | Options of {@link ProceduralGait}. |
| `Foot` | interface | State of one foot. |
| `ProceduralGait` | class | A procedural gait: feet stay where they land; when the body leaves a foot's rest position by more than `stepDistance` and the neighbouring leg is pla… |

## `procgen/editable.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `EditableMesh` | class | Editable polygon solid in local metres. |

## `procgen/gpucheck.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `NoiseComparison` | interface | Result of {@link compareNoise}: the largest absolute CPU-GPU difference per function and the largest value seen (to judge the scale). |
| `compareNoise` | function | Evaluates the noise functions on the GPU at `count` pseudo random points (coordinates in -64..64) and compares with the CPU results. |

## `procgen/meshes.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `triangulate` | function | Ear clipping triangulation of a simple polygon (counter-clockwise); returns index triples into `poly`. |
| `extrude` | function | Extrudes a closed 2D outline (x, y) along +z for `depth` meters, with flat caps (ear clipping, so concave outlines work) and flat side faces. |
| `lathe` | function | Revolves a profile of (radius, height) points around the y axis (`segments` around). |
| `loft` | function | Lofts a surface through rings of the same number of points (each ring is a list of 3D points around the cross section, all in the same direction). |
| `tube` | function | Sweeps a circle along a polyline: `radius` is a number or a function of the position along the path (0..1). |
| `lsystem` | function | Rewrites `axiom` `iterations` times with the production `rules` (a character without a rule stays as it is). |
| `TurtleOptions` | interface | Options of {@link lsystemGeometry}. |
| `TurtleResult` | interface | Result of interpreting an L-system string: the branch segments and the places where a leaf symbol `L` was found. |
| `turtle` | function | Interprets an L-system string with a 3D turtle: F draws, f moves, + - turn (yaw), & ^ pitch, \ / roll, [ ] push and pop, L marks a leaf. |
| `lsystemGeometry` | function | Builds the branches of an L-system string as one geometry (tubes) and returns the leaf placements. |
| `mergeGeometries` | function | Concatenates geometries (position, normal and uv are copied; all inputs need those attributes). |

## `procgen/noise.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `pcg3d` | function | PCG3D hash (Jarzynski and Olano): three unsigned 32-bit lattice coordinates in, three hashed values out. |
| `value3` | function | Value noise: hashed values on the lattice, smoothly interpolated. |
| `perlin3` | function | Gradient (Perlin) noise. |
| `worley3` | function | Worley (cellular) noise: distance to the nearest of one hashed feature point per cell (F1) and to the second nearest (F2). |
| `FractalOptions` | interface | Options of the fractal sums. |
| `fbm3` | function | Fractal Brownian motion of Perlin noise, normalized by the sum of the amplitudes (about -1..1). |
| `ridged3` | function | Ridged multifractal: sharp crests (0..1). |
| `noise` | const | The noise functions in one object: `noise.fbm3(...)`. |

## `procgen/scatter.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Point2` | type | A point set sample from {@link poissonDisk}. |
| `poissonDisk` | function | Bridson's Poisson disk sampling in the rectangle [0, width] x [0, height]: no two points closer than `minDistance`. |
| `ScatterRule` | interface | One placement rule of {@link scatter}. |
| `Placement` | interface | A placement produced by {@link scatter}. |
| `ScatterOptions` | interface | Options of {@link scatter}. |
| `scatter` | function | Places things on a height field: Poisson disk points are tested against the rules (height, slope, density, custom) and given scale and yaw. |

## `procgen/sdf.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Sdf` | type | A signed distance function: negative inside, positive outside, roughly the distance to the surface. |
| `sdf` | const | Shapes and operators. |
| `SdfMeshOptions` | interface | Options of {@link sdfToGeometry}. |
| `sdfToGeometry` | function | Extracts the surface of an SDF as a mesh (surface nets: one vertex per cell the surface crosses, placed at the mean of the edge crossings; normals fr… |

## `procgen/textures.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `RGB` | type | A color 0..1 (linear or sRGB depending on how the texture is tagged). |
| `TexelFn` | type | What {@link bakeTexture} calls for every texel; u and v run 0..1. |
| `BakeOptions` | interface | Options of {@link bakeTexture}. |
| `bakeTexture` | function | Evaluates `fn` at the center of every texel and returns the texture. |
| `tileable` | function | Makes a 2D function periodic with period `p` in u and v (the blend of four shifted samples): the texture tiles without a seam. |
| `wearMask` | function | Wear mask 0..1: high on edges-like noise ridges, for scuffed paint and worn stone. |
| `patterns` | const | Ready made seamless patterns: each returns a color for (u, v) in 0..1 that tiles. |

## `quality.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `QualityPreset` | type | The four fixed quality tiers. |
| `QualitySettings` | interface | What a preset sets. |
| `qualityPresets` | const | The fixed preset table. |
| `QualityDetection` | interface | Stable default tier result. |
| `detectQuality` | function | Returns the stable default tier. |
| `applyQuality` | function | Applies a fixed preset to a renderer (and, when `scene` is given, to the shadow settings of its sun lights). |

## `random.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `deterministic` | const | True when the engine runs in deterministic mode: fixed 1/60 s steps and seeded randomness. |
| `simulating` | const | True under `nova sim`. |
| `Random` | class | A xoshiro128** generator. |
| `random` | const | The shared generator. |

## `render/accel.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ReferenceMesh` | interface | What the ray tracers need to know about the packed instances of the raster renderer (one entry per mesh; instanced meshes span `count` records). |
| `PackHints` | interface | What the renderer knows about the packing of its instance records this frame (see {@link SceneAccel.update}). |
| `SceneAccel` | class | The BLASes and the TLAS of the scene, shared by every ray traced feature of one renderer. |

## `render/ao.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `AmbientOcclusion` | class | Settings of the ambient occlusion (`renderer.ao`). |

## `render/atmosphere.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ReferenceAtmosphereInputs` | interface |  |
| `TimeOfDayOptions` | interface | Options of {@link Atmosphere.setTimeOfDay}. |
| `MoonLightOptions` | interface | Moonlight of an {@link Atmosphere} (`atmosphere.moon = {...}`). |
| `SkyInputs` | interface | What the renderer gives the atmosphere for drawing the sky. |
| `Atmosphere` | class | Physically based atmosphere: sky, sun disc, stars, moon, aerial perspective and sky lighting. |
| `AerialPerspective` | class | The post effect that applies the aerial perspective of an {@link Atmosphere} (named "aerial-perspective" in `renderer.effects`). |

## `render/camera-motion.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ReferenceCameraKey` | interface | A perspective camera pose. |
| `ReferenceCameraMotion` | interface | A uniformly exposed camera trajectory for a static reference scene. |
| `ReferenceCameraExposure` | interface | Settings actually used by a camera-motion exposure. |
| `PackedReferenceCameraMotion` | interface |  |
| `packReferenceCameraMotion` | function |  |

## `render/caustics.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `CAUSTIC_MAX_ROUGHNESS` | const | Roughness up to which a metal is a caster (a smoother one is lit by photons; a rougher one by the sun's next event estimate); equals `kCausticMaxRoug… |
| `CausticBox` | interface | An axis aligned box (meters, world space) of a caster. |
| `CausticLight` | interface | A point or spot light as the photon sources see it (the index is the light's place in the renderer's light buffer). |
| `CausticSun` | interface |  |
| `CausticScene` | interface | What `Caustics.update` needs of the scene. |
| `CausticStats` | interface | The statistics of the caustic map (`renderer.caustics.stats`). |
| `isCausticCaster` | function | Whether a material makes a mesh a caster: a mirror like metal (`metalness` > 0.5, `roughness` ≤ 0.15) or a transmissive material (`transmission` > 0.… |
| `Caustics` | class | The photon map of caustics (`renderer.caustics`): active in `mode=hybrid`, in `mode=raster` with ray tracing and in the path tracers (`pt`, `referenc… |

## `render/cinema.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `CinemaKey` | interface | A sequencer key: seconds, world metres, and vertical field of view in degrees. |
| `CinemaSequence` | class | Fixed-time camera sequence for `nova cinema`. |

## `render/ddgi.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `DdgiInputs` | interface | GPU resources the probe update reads (all owned by the renderer). |
| `GlobalIllumination` | class | Settings of the probe grid (`renderer.gi`). |

## `render/decals.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `MAX_DECALS` | const | Decals the renderer draws per frame (the nearest ones in `order` are kept). |
| `DecalSystem` | class | Packs the decals of the scene for the resolve pass. |

## `render/environment.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ENV_LEVELS` | const | Number of roughness levels; level i holds roughness i / (LEVELS - 1). |
| `ENV_DATA_BYTES` | const | Bytes of one EnvData element (shaders/nova/envlight.slang). |
| `EnvironmentGpu` | interface | An environment ready for shading. |
| `ReferenceEnvironmentInputs` | interface | Resources for unbiased, high-resolution environment sampling in the offline reference integrator. |
| `EnvironmentCache` | class | Owns the environment GPU resources of a Renderer. |
| `SkyOptions` | interface | Options of {@link createSkyTexture}. |
| `createSkyTexture` | function | A procedural equirectangular sky (rgba32f): a gradient from horizon to zenith, a ground color below the horizon and a sun glow. |

## `render/exposure.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ExposureUpdate` | interface | Settings of one auto exposure update (see {@link HistogramExposure.run}). |
| `HistogramExposure` | class | Auto exposure from a 256 bin histogram of log2 luminance (-9 .. |

## `render/fog.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `MAX_FOG_VOLUMES` | const | Largest number of local fog volumes. |
| `FogVolumeOptions` | interface | Options of a {@link FogVolume}. |
| `FogVolume` | class | A local region of fog: a box or an ellipsoid that adds density and color to the volumetric fog. |
| `FogInputs` | interface | GPU buffers of the scene the fog lights itself with (set by the renderer every frame). |
| `VolumetricFog` | class | Volumetric fog and light shafts. |

## `render/fogpack.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `FOG_VOLUME_FLOATS` | const | Size of one shared fog record in float32 elements. |
| `packFogVolume` | function | Pack a volume at float offset o for the froxel grid and offline integrator. |
| `FogDensityGrid` | class | Immutable, cell-centered relative extinction in [0,1], X fastest then Y then Z. |
| `FogStorage` | class |  |

## `render/gpuscene.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `FRAME_DATA_FLOATS` | const | Size in floats of the per-frame constants (FrameData in nova/common.slang). |
| `INSTANCE_FLOATS` | const | Size in floats of one packed instance (InstanceData in nova/common.slang). |
| `isRefractive` | function | True for materials that need the forward pass because they refract the opaque scene (MeshPhysicalMaterial with transmission). |
| `MATERIAL_FLOATS` | const | Size in floats of one packed material (MaterialData in nova/common.slang). |
| `LIGHT_FLOATS` | const | Size in floats of one packed light (LightData in nova/common.slang). |
| `VERTEX_FLOATS` | const | Size in floats of one packed vertex (Vertex in nova/common.slang). |
| `TEX_BASE_COLOR` | const | Texture slot numbers of a material (the order of its texture table); the table has 10 slots. |
| `GpuGeometry` | interface | GPU copy of a BufferGeometry. |
| `GpuSceneResources` | class | Per-frame cache of GPU geometry, textures, samplers and materials. |
| `packInstance` | function | Packs per-instance data for one mesh into `out`/`outU` at `index`. |

## `render/hairtrace.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `HairTracing` | class | Settings and the accumulation texture of the traced hair and skin of the rasterizer and the hybrid renderer (`renderer.hairTracing`). |

## `render/haze.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ForwardHaze` | class | The table of shader resources the forward pass reads to apply fog and aerial perspective (layout: nova/forward.slang `applyHaze`). |

## `render/hdr.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Rgb` | type | A linear RGB triple. |
| `pqEncode` | function | The ST.2084 (PQ) inverse EOTF: absolute luminance to the code value of an HDR10 signal. |
| `pqDecode` | function | The ST.2084 (PQ) EOTF: the code value of an HDR10 signal to absolute luminance. |
| `rec709ToRec2020` | function | Linear Rec.709 (sRGB primaries) to linear Rec.2020 (ITU-R BT.2087 matrix); white stays white, saturated Rec.709 colours land inside the Rec.2020 gamu… |
| `rec2020ToRec709` | function | Linear Rec.2020 to linear Rec.709; the inverse of {@link rec709ToRec2020}. |
| `ToneMode` | type | Tone mapping mode numbers of tonemap.slang (`mode`), in the order of the shader: 0 none, 1 ACES (Hill fit), 2 AgX, 3 Khronos PBR Neutral, 4 ACES 2.0. |
| `neutralCurve` | function | The neutral axis of the SDR tone operator: the display fraction (1 = the display's white, which HDR shows at paper white) of a grey of scene luminanc… |
| `HDR_KNEE` | const | The scene luminance below which the HDR output is the SDR picture unchanged (`knee` of tonemap.slang). |
| `hdrToneCurve` | function | The HDR tone curve on the neutral axis: display fraction (1 = paper white) of a grey of scene luminance `y` for a display that reaches `headroom` tim… |

## `render/hybrid.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `HybridCamera` | interface | Camera state NRD needs from the renderer (matrices column-major, as three.js stores them; the projections are not jittered). |
| `HybridTargets` | class | The textures and compute passes of the hybrid renderer: the diffuse and specular signals, their guide buffers, the NRD denoise and the recombination;… |

## `render/ies.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `IesProfile` | class | A parsed IES profile; assign it to `light.ies`. |
| `parseIes` | function | Parses the text of an IES file (LM-63-1995/2002, photometric type C, TILT=NONE) into a texture. |

## `render/lights.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `MAX_CULLED_LIGHTS` | const |  |
| `LightCullingMode` | type | How the lighting loops find the local lights of a pixel. |
| `LightGrid` | class | The clustered light lists of one renderer: the buffer the culling pass fills and the lighting shaders read (EnvData.lightGrid). |

## `render/material-defines.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `BUILTIN_MATERIAL_DEFINES` | const | Compile-time material features for public pipelines that consume GpuSceneResources records. |
| `rayPrograms` | function | Assemble the scene's ray variant without compiling it. |

## `render/material-support.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `MaterialImplementation` | type | A selected shading implementation, without a claim of completeness or physical accuracy. |
| `MaterialLimitation` | interface | A currently observed loss or semantic difference in the built-in renderer. |
| `MaterialSupport` | interface | A fresh, JSON-serializable observation of one material. |
| `inspectMaterialSupport` | function | Observe current built-in material handling without compiling shaders, invoking parameter callbacks, rendering, mutating the material, or claiming tha… |
| `SceneMaterialSupport` | interface | Material observations grouped by visible scene objects. |
| `inspectSceneMaterials` | function | Inspect visible Mesh, InstancedMesh and VirtualMesh materials in traversal order, grouped by identity. |

## `render/post.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `PostContext` | interface | What an effect can read besides its input image. |
| `PhysicalCameraSettings` | interface | Physical camera: exposure, depth of field and motion blur follow from real lens and sensor numbers. |
| `PostEffect` | class | One post processing pass. |
| `PostStack` | class | An ordered list of effects. |
| `PostResources` | class | Pool of scratch textures and the per-frame helper textures of a stack. |

## `render/post/bloom.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Bloom` | class | Physically motivated bloom: a fraction `intensity` of the light of every pixel is scattered over the neighbourhood (lens and eye glare), the rest sta… |

## `render/post/chromatic.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ChromaticAberration` | class | Lateral chromatic aberration of a simple lens: red and blue are magnified differently, so colored fringes appear that grow toward the image edges. |

## `render/post/colorgrade.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ColorGrade` | class | Color grading of the linear HDR image before tone mapping: `exposure` (stops), `contrast` about mid grey 0.18, `saturation`, then a lookup table. |

## `render/post/dof.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `DepthOfField` | class | Depth of field from the physical camera (`renderer.physicalCamera`): the circle of confusion of a point at distance S2 is `c = f^2 / (N (S1 - f)) * \… |

## `render/post/grading.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `SHAPER_MID_GREY` | const | Mid grey of the shaper (scene linear 0.18). |
| `SHAPER_MIN_EV` | const | Bottom of the shaper range in stops relative to mid grey. |
| `SHAPER_MAX_EV` | const | Top of the shaper range in stops relative to mid grey. |
| `shaperEncode` | function | Log2 shaper: scene linear (0.18 = mid grey) to 0..1 over -10 .. |
| `shaperDecode` | function | Inverse of {@link shaperEncode}. |
| `CubeLut` | interface | A parsed `.cube` file. |
| `parseCube` | function | Parses the text of an Adobe/Resolve `.cube` file (1D or 3D): `TITLE`, `DOMAIN_MIN`, `DOMAIN_MAX`, `LUT_1D_SIZE`, `LUT_3D_SIZE` and the table rows. |
| `ColorOp` | type | One step of a grading chain, applied to scene linear Rec.709 RGB. |
| `applyColorOp` | function | Applies one operation to `rgb` (scene linear), in place. |
| `applyColorChain` | function | Applies a chain of operations in order to one linear RGB value and returns it. |
| `floatToHalf` | function | Encodes finite float32 values as binary16, nearest with ties to even and saturating overflow at ±65504. |
| `bakeColorChain` | function | Bakes a chain into the strip layout the grading shader reads: `size` slices of `size` x `size` texels (x = blue * size + red, y = green), RGBA half f… |
| `OcioChain` | interface | Result of {@link parseOcio}. |
| `parseOcio` | function | Reads the color transforms of a minimal OpenColorIO (`.ocio`) config and returns them as one chain in document order. |

## `render/post/grain.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `FilmGrain` | class | Film grain: noise that is multiplicative in stops (exposure), so it is invisible in pure black and scales with brightness, with a response that peaks… |

## `render/post/index.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `installDefaultPostEffects` | function | Adds the built-in effects to `renderer.post`, all disabled, in this order: "motion-blur", "depth-of-field", "bloom", "lens-flare", "chromatic-aberrat… |

## `render/post/lensflare.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `LensFlare` | class | Lens flare in image space: the radiance above `threshold` is extracted at quarter resolution, then copies of it ("ghosts", the reflections between le… |

## `render/post/motionblur.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `MotionBlur` | class | Motion blur of moving objects and of camera motion, using the per-pixel motion vectors of the scene. |

## `render/post/vignette.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Vignette` | class | Darkening toward the image corners. |

## `render/pt.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `PtSettings` | class | Settings of the real-time path tracer (`renderer.pt`). |
| `PtAccumulator` | class | Static accumulation of the real-time path tracer. |

## `render/radiance_cache.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `RadianceCache` | class | The radiance cache of the path tracer (`renderer.radianceCache`): a hash of voxels, each holding the radiance that arrives at a surface from its hemi… |

## `render/reference.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ReferenceRadiance` | interface | Scene-linear RGB radiance before exposure, tone mapping or binary16 display conversion. |
| `ReferenceInputs` | interface | GPU resources the path tracer reads (all owned by the renderer). |
| `ReferenceFogInputs` | interface |  |
| `ReferenceTracer` | class | Settings and state of the reference path tracer (`renderer.reference`). |

## `render/refraction.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `REFRACTION_LEVELS` | const | Number of blur levels (level 0 is the sharp copy). |
| `RefractionSource` | class | The chain of progressively blurred copies of the opaque scene color that refractive materials sample; `ensure` allocates it and `capture` fills it ea… |

## `render/renderer.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `NoToneMapping` | const | Three.js tone mapping constants 0 to 4 (values match Three.js; modes nova does not have render as the ACES Hill fit); assign one to `Renderer.toneMap… |
| `CustomToneMapping` | const | Three.js tone mapping constants 5 to 7 (Custom, AgX, Neutral); Custom is not implemented and renders as ACES. |
| `ACES2ToneMapping` | const | nova's own tone mapping constant 8: the ACES 2.0 output transform (Hellwig JMh appearance model, tone scale on lightness, chroma compression and gamu… |
| `ToneMapping` | type | A tone mapping mode: one of the Three.js constants such as {@link ACESFilmicToneMapping}, assigned to `Renderer.toneMapping`. |
| `Upscaler` | type | The upscaler that turns the render-resolution frame into the output image: DLSS (NVIDIA RTX), FSR (any GPU), the engine's own TAA, or none. |
| `UpscalerQuality` | type | Quality preset of the upscaler: `dlaa` renders at the output resolution; the others render at a fraction of it (see {@link Renderer.renderScale}). |
| `RendererOptions` | interface | Constructor options of {@link Renderer}. |
| `RenderMode` | type | Raster visibility ("raster"), raster with ray tracing ("hybrid" or "pt"), or the accumulating camera path tracer ("reference"). |
| `RendererInfo` | interface | Per-frame statistics, like Three.js `renderer.info.render`. |
| `Renderer` | class | Draws a Scene as seen by a Camera into an image that is presented in the window. |

## `render/renderparams.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `RenderParamBinding` | interface | One renderer setting exposed as a parameter: how to read it, how to apply a value, and its limits. |
| `registerRenderParams` | function | Registers `bindings` as parameters and keeps them in step with the renderer: a `param.set` calls `set`, and a change made by script code (`renderer.m… |

## `render/restir.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `EmissiveMaterial` | type | The emissive part of the standard / physical materials (the base `Material` has none). |
| `RestirSettings` | class | Settings of ReSTIR DI (`renderer.restir`). |
| `RestirDI` | class | ReSTIR direct lighting for very many small lights: `update` gathers the lights, `run` resamples them with ray traced shadows and `outputs` gives the… |

## `render/restirgi.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `RestirGi` | class | Settings and resources of ReSTIR GI (`renderer.restirGi`): the reservoirs of the indirect bounce, resampled over time and over neighbouring pixels wi… |

## `render/shadows.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `CASCADES` | const | Number of shadow cascades of the sun. |
| `CascadedShadows` | class | Cascaded shadow maps of the sun: `update` fits the cascades to the camera frustum, `render` draws the casters of one cascade and `dataBuffer` is what… |

## `render/ssr.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ScreenSpaceReflections` | class | Settings of the screen space reflections (`renderer.ssr`). |

## `render/sss.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `SSS_WEIGHTS` | const | Weights of the unblurred irradiance and of the four Gaussian levels of the profile (sums to 1; fit of the Christensen-Burley diffusion profile, see s… |
| `SubsurfaceScattering` | class | The textures and passes of the screen space subsurface scattering: `ensure` allocates the two targets the resolve pass writes the skin pixels into, `… |

## `render/vgeo.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `VirtualGeometrySettings` | class | Settings and statistics of the virtualized geometry (`renderer.virtualGeometry`). |
| `VirtualGeometryStats` | interface | What the last completed frame did (read back about two frames late). |
| `VirtualGeometrySystem` | class | Runtime of virtualized geometry: streams cluster pages into a GPU pool, culls and selects clusters on the GPU and rasterizes them into the visibility… |

## `render/vtex.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `VirtualTextureSettings` | class | Settings of the virtual texture system (`renderer.virtualTextures.settings`). |
| `VirtualTextureStats` | interface | What the system did (about three frames late, see `feedback`). |
| `VirtualTextureSystem` | class | The virtual texture runtime: one per process (`VirtualTextureSystem.shared`, also `renderer.virtualTextures`). |

## `save.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `SaveOptions` | interface | Options of `SaveGames`: data version, migrations between versions and the save directory. |
| `SaveGames` | class | Save slots on disk (JSON with a version number and checksum); old versions are migrated on load. |

## `scene/camera.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Camera` | class | Base class of cameras. |
| `PerspectiveCamera` | class | A perspective camera. |
| `OrthographicCamera` | class | An orthographic camera; `left/right/top/bottom` are view-space extents in meters. |
| `cameraPosition` | function | World-space position of a camera. |

## `scene/clock.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Clock` | class | Three.js `Clock` on nova's game clock (deterministic runs and `time.scale` apply). |

## `scene/decal.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Decal` | class | A decal: the box `width` x `height` x `depth` meters around the object's position projects `map` along its local -Z axis onto every opaque surface in… |

## `scene/displace.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `HeightImage` | interface | A height field as an image: `data` holds `width * height * channels` values, 0..255 for a Uint8Array and 0..1 for anything else. |
| `HeightFunction` | type | Height 0..1 (or any number: the displacement is `(height - bias) * scale`) at a uv and at the position the vertex had before it moved. |
| `DisplaceOptions` | interface | Options of {@link displaceGeometry}. |
| `DisplaceStats` | interface | What {@link displaceGeometry} did (`stats` of the result, for tests and logs). |
| `displaceGeometry` | function | Subdivides `source` until no edge is longer than `options.maxEdge` (a split edge gets the same new vertex in both triangles that share it, so there a… |

## `scene/geometries.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `BoxGeometry` | class | An axis-aligned box centered at the origin. |
| `PlaneGeometry` | class | An XY rectangle facing +Z, top edge V=1. |
| `SphereGeometry` | class | A UV sphere (poles on the Y axis). |
| `CylinderGeometry` | class | A cylinder along the Y axis (different top and bottom radii give a cone frustum). |
| `ConeGeometry` | class | A cone along the Y axis (apex up). |
| `TorusGeometry` | class | A torus in the XY plane. |
| `CapsuleGeometry` | class | A capsule along the Y axis: a cylinder of `length` with hemispherical caps of `radius`. |
| `CircleGeometry` | class | A flat disc in the XY plane facing +Z. |
| `RingGeometry` | class | A flat ring (annulus) in the XY plane facing +Z. |
| `TorusKnotGeometry` | class | A (p, q) torus knot: the tube follows a curve that winds `p` times around its axis and `q` times through the hole (Three.js constructor). |

## `scene/geometry-audit.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `GeometryAudit` | interface | Counts and first zero-based locations in source data. |
| `geometrySource` | function |  |
| `auditGeometry` | function | Inspect local triangle data without mutation, GPU readback or materializing baked attributes. |

## `scene/geometry.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `TypedArray` | type | The array types a BufferAttribute can hold. |
| `BufferAttribute` | class | A typed array interpreted as items of `itemSize` numbers. |
| `BufferGeometry` | class | Vertex and index data of a mesh. |

## `scene/layered.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `MixOptions` | interface | Options of {@link mixMaterials}: an optional mask image for a coverage that varies over the surface. |
| `mixMaterials` | function | Blends two OpenPBR materials: numbers, colors and vectors are interpolated by `t` (0 = `a`, 1 = `b`); textures and the shading model come from the ne… |
| `layerMaterials` | function | Stacks `layers` over `base`: each layer replaces the material below it by its `coverage` (0..1), applied from the first to the last. |

## `scene/light.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Light` | class | Base class of lights. |
| `DirectionalLight` | class | Light from infinitely far away (the sun). |
| `PointLight` | class | A point light. |
| `SpotLight` | class | A spot light: `intensity` in candela (e.g. |
| `AmbientLight` | class | Uniform ambient light; `intensity` is the illuminance in lux of a uniform sky (use an environment map for realistic ambient). |
| `HemisphereLight` | class | Sky/ground ambient light: surfaces facing up receive `color`, facing down `groundColor`. |
| `RectAreaLight` | class | A rectangular area light that emits from one side (or both with `twoSided`): `intensity` is the luminance of the surface in nits (cd/m2, like Three.j… |

## `scene/lightcloud.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `LightCloudOptions` | interface | Constructor options of {@link LightCloud}. |
| `LightCloud` | class | Many point lights in one object. |

## `scene/material.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `FrontSide` | const | Face culling sides (Three.js values): 0 draws the front faces, 1 the back faces, 2 both. |
| `Side` | type | A face side: {@link FrontSide} (0), {@link BackSide} (1) or {@link DoubleSide} (2). |
| `MaterialParameters` | type | Constructor parameters: any public property of the material class. |
| `ShadingModel` | type | The shading models of the engine (MaterialData.model): `standard` is OpenPBR; the others add what a body part needs. |
| `Material` | class | Base class of materials. |
| `liveMaterials` | function | Engine internal: the materials that are alive right now (asset hot reload uses it to find the users of a texture). |
| `MeshBasicMaterial` | class | Unlit color (and optional texture). |
| `MeshStandardMaterial` | class | Metallic-roughness PBR material (Three.js names). |
| `LeafMaterial` | class | A two-sided diffuse sheet for leaves. |
| `MeshLambertMaterial` | class | Diffuse-only material (Three.js `MeshLambertMaterial`): a rough dielectric of the PBR model. |
| `MeshPhongMaterial` | class | Blinn-Phong style material (Three.js `MeshPhongMaterial`) mapped onto the PBR model: `shininess` (default 30) sets the roughness (roughness = sqrt(2… |
| `MeshPhysicalMaterial` | class | MeshStandardMaterial plus the extended layers (clear coat, sheen, transmission, iridescence, anisotropy); all of them are rendered (OpenPBR coat, fuz… |
| `OpenPBRMaterial` | class | OpenPBR (names follow the OpenPBR 1.1 specification, camelCased): base (diffuse + metal), specular with anisotropy, coat, fuzz, thin film, subsurface… |
| `SkinMaterial` | class | Human skin: subsurface scattering (red scatters farthest), a glossier oily coat, and optional pore-sized detail normals. |
| `HairMaterial` | class | Hair fibre (shading model hair): Marschner style R, TT and TRT lobes. |
| `EyeMaterial` | class | Eye (shading model eye) for the mesh of `createEyeball`: planar uv with the iris at the center of the texture. |
| `ClothMaterial` | class | Cloth: a fuzz layer (velvet, cotton, wool) on a rough dielectric base. |
| `RaySurfaceOptions` | interface | An explicit opaque ray-hit program. |
| `SlangMaterialOptions` | interface | Parameters of the shader entry points of a SlangMaterial. |
| `SlangMaterial` | class | A material written in Slang, drawn in the forward pass with your pixel shader. |

## `scene/mesh.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `GroundContact` | interface | Ground material at a mesh's known point of contact. |
| `Mesh` | class | A geometry drawn with a material. |
| `InstancedMesh` | class | `count` copies of one geometry/material with per-instance matrices (`setMatrixAt`). |

## `scene/object3d.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Object3D` | class | Base class of everything in the scene graph: a node with a local transform, a parent and children. |
| `Group` | class | A container for grouping objects. |
| `Scene` | class | The root of a scene graph, plus scene-wide environment settings. |

## `scene/photometric.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `PhotometricPresetName` | type | Lighting conditions with representative photometric starting points, not site or fixture specifications. |
| `PhotometricPreset` | interface | Key light and exposure for a new scene using physical light values throughout. |
| `createPhotometricPreset` | function | Builds a light rig using lux for directional/ambient, cd/m2 for a window emitter, and candela for a street lamp. |

## `scene/raycaster.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `Intersection` | interface | One hit of {@link Raycaster.intersectObject}. |
| `Raycaster` | class | Casts a ray (from `origin` and `direction`, or from a camera through a point) and returns the meshes it hits, nearest first, between `near` and `far`. |

## `scene/texture.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `WrapMode` | type | How texture coordinates outside 0..1 are handled. |
| `FilterMode` | type | How texels are interpolated when a texture is sampled. |
| `ColorSpace` | type | How the texel values are interpreted: "srgb" textures are decoded to linear on sampling (baseColor, emissive). |
| `TextureFormat` | type | Texel layout of the data. |
| `Texture` | class | A 2D image with sampling settings. |
| `DataTexture` | class | A texture made from raw texel data: `new DataTexture(new Uint8Array(w * h * 4), w, h)`. |

## `scene/virtualmesh.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `ProceduralMeshSource` | interface | Description of a procedural mesh baked by {@link VirtualGeometry.bake}. |
| `VirtualMeshInfo` | interface | Summary of one mesh of a container. |
| `VirtualGeometry` | class | A container (`.nvg`) of meshes stored as cluster hierarchies: every mesh is a DAG of clusters of up to 128 triangles whose coarser levels are simplif… |
| `VirtualMesh` | class | Instances of one mesh of a {@link VirtualGeometry}. |

## `scene/virtualtexture.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `VirtualTextureGenerator` | interface | Produces the pages of a runtime generated virtual texture (the terrain colour, see `Terrain.virtualTexture`) instead of reading them from a baked con… |
| `VirtualTextureSource` | interface | One procedural PBR material to bake (or a source image): see {@link VirtualTextureSet.bake}. |
| `VirtualMaterialMaps` | interface | The three maps of a procedural material of a set (see {@link VirtualTextureSet.material}). |
| `VirtualTexture` | class | A texture whose pages are streamed in on demand: assign it to `material.map`, `normalMap`, `roughnessMap`/`metalnessMap`, `aoMap` or `emissiveMap` li… |
| `VtHandle` | class |  |
| `VirtualTextureSet` | class | A container of virtual textures (a `.nvt` file under `.nova/`): BC7 pages of 128 x 128 texels with the whole mip pyramid, baked once and streamed by… |
| `isVirtualTexture` | function | True for a {@link VirtualTexture}. |

## `scene/worldpages.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `WorldPageBatch` | interface | A static batch in cell-local coordinates: contiguous column-major matrices (16 floats per instance). |
| `WorldPagesOptions` | interface | Grid and data suppliers for `WorldPages`. |
| `WorldPages` | class | A budgeted page cache of edge-matched terrain and contiguous static instance payloads. |

## `scene/worldpartition.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `WorldCell` | interface | One cell of a {@link WorldPartition}. |
| `CellLoader` | type | Builds a cell: either a plain function or a generator function (`function*`) that yields wherever the work can be split between frames. |
| `WorldPartitionOptions` | interface | Options of a {@link WorldPartition}: cell size, load and unload radii in m, the per-frame time budget and the cell loader. |
| `WorldPartitionStats` | interface | Counters of the partition. |
| `WorldPartition` | class | A grid of cells around the camera. |

## `sim.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `sim` | const | Batch simulation interface: `report` the result of a run, `finish` it (only under `nova sim`), `active`, `seeded`. |

## `synth.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `SynthInput` | type | A value that is constant (a number) or comes from another node. |
| `SynthNode` | class | One node of the synthesis graph. |
| `Synth` | class | The synthesis graph and its clock. |
| `synthPresets` | const | Ready made sound effects built from the nodes (each returns mono samples at 48 kHz). |
| `RoomImpulseOptions` | interface | Options of {@link roomImpulse}. |
| `roomImpulse` | function | Ray traced room acoustics: rays leave the source in all directions and bounce specularly off the physics geometry; every time a ray passes through th… |
| `rt60` | function | Reverberation time (seconds for the energy to fall by 60 dB) of an impulse response, from Schroeder backward integration (-5 to -25 dB, extrapolated). |
| `convolve` | function | Convolves a dry signal with an impulse response (FFT based); the result has `dry.length + ir.length - 1` samples. |

## `test.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `describe` | function | Groups tests. |
| `it` | function | Defines a test. |
| `test` | const | Alias of {@link it}. |
| `beforeEach` | function | Runs `fn` before every test of the enclosing describe. |
| `afterEach` | function | Runs `fn` after every test of the enclosing describe. |
| `nextFrame` | function | Resolves after the engine ran one more frame (callbacks of that frame have run). |
| `waitFrames` | function | Resolves after `count` more frames. |
| `Matchers` | interface | The matchers of {@link expect}. |
| `expect` | function | Starts an assertion: `expect(value).toBe(3)`. |
| `TestResult` | interface | Result of one test. |
| `TestReport` | interface | Result of a whole run; published on `globalThis.__novaTests` for `nova test`. |
| `runAll` | function | Runs every registered test in order (engine internal: `nova test` calls it from the generated entry module). |

## `ui.ts`

| 名字 | 种类 | 说明 |
|---|---|---|
| `UIOptions` | interface | Options of `UI`: render size, dp scale (pixels per dp) and input forwarding. |
| `FontOptions` | interface | Options of `UI.loadFont`: font family, fallback for missing glyphs, bold and italic. |
| `UIEvent` | interface | An event raised by a UI document (click, change, submit, key, focus) for `on(...)` handlers. |
| `UIElement` | class | An element of a document, addressed by id. |
| `UIDocument` | class | A loaded RML document. |
| `UI` | class | The user interface of an application: one per process. |

