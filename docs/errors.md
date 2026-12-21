# 错误码表

> 由 `nova docs` 从 `engine/core/include/nova/core/error_codes.def` 生成，请勿手工修改。

| 错误码 | 含义 | 修复建议 |
|---|---|---|
| `NV-HANDLE-0001` | Invalid or stale object handle | The object was disposed or never created. Check that dispose() is not called before the last use; the log entry names the object type, its name and where it was created. |
| `NV-LEAK-0001` | Object garbage-collected without dispose() | Call dispose() on Geometry, Material, Texture and other GPU-backed objects when they are no longer needed. The log entry shows where the object was created. |
| `NV-SCRIPT-0003` | Uncaught script exception | The script is paused and the engine keeps running. Fix the TS source at the reported file and line; hot reload resumes the script automatically. |
| `NV-ENV-0001` | Environment or hardware requirement not met | Run `nova doctor` to see which requirement from PLAN section 2.2 or 2.4 is missing. The log entry names the adapter and the missing capabilities. |
| `NV-APP-0001` | Invalid command line | Run `nova run` with a project directory followed by key=value options; the error message lists the valid keys. |
| `NV-APP-0002` | Project not found or nova.json invalid | Check that the project directory exists and that nova.json is valid JSON with the documented fields. |
| `NV-ASSERT-0001` | Assertion failed | An engine invariant was violated. The crash report in .nova/crash/ contains the expression, location and call stack. |
| `NV-CRASH-0001` | Unhandled native exception | The process hit an access violation or similar fault. The crash report in .nova/crash/ contains the exception code and call stack. |
| `NV-PLATFORM-0001` | SDL or operating system call failed | The message contains the SDL or Win32 error text. Check display availability, or run with headless=1. |
| `NV-PLATFORM-0002` | Window creation failed | Check the res= and window= options and that a display is available, or run with headless=1. |
| `NV-IO-0001` | File operation failed | Check that the path exists and is writable. All engine output goes under <project>/.nova/. |
| `NV-GPU-0001` | D3D12 device creation failed | Update the GPU driver, run `nova doctor`, or choose another adapter with adapter=. |
| `NV-GPU-0002` | D3D12 validation error | The D3D12 debug layer reported an error. The log entry contains the message ID and text; fix the API usage it describes. |
| `NV-GPU-0003` | GPU device removed | The GPU hung, crashed or was reset (TDR). A DRED report with the last GPU operations is written to .nova/crash/. |
| `NV-GPU-0004` | Swap chain operation failed | Check the window state and display mode; the HRESULT is in the log entry. |
| `NV-GPU-0005` | Screenshot or readback failed | Check that .nova/shots/ is writable and that the render target format is supported. |
| `NV-GPU-0006` | D3D12 debug layer unavailable | Install the Windows optional feature 'Graphics Tools' (it provides DXGIDebug.dll, which d3d12SDKLayers.dll loads), or run with validation=0. The HRESULT is in the log entry. |
| `NV-LOG-0001` | Log record written without an error code | Pass an ErrorCode from error_codes.def when logging at warn level or above. |
| `NV-SCRIPT-0001` | TypeScript bundling failed | esbuild could not bundle the project. The log entry contains the esbuild output with file and line; fix the syntax or the import path and save: hot reload retries automatically. |
| `NV-SCRIPT-0002` | Script module failed to load | A module threw while loading or an import could not be resolved. The log entry names the module and the TS source position. |
| `NV-SCRIPT-0004` | Unhandled promise rejection | A promise was rejected and nobody handled it. Add a catch, or await the promise inside try/catch; the log entry has the TS stack. |
| `NV-SHADER-0001` | Shader compilation failed | Slang reported errors; the log entry lists file, line and message of each. The previous working shader keeps running until the file compiles again. |
| `NV-SHADER-0002` | Shader file or entry point not found | Check the path (relative to the project's shaders/ directory) and that the entry point name matches a [shader(...)] function in the file. |
| `NV-GPU-0007` | Invalid argument to a GPU API call | The message names the parameter and the allowed values; check the JSDoc of the function for units and ranges. |
| `NV-SCRIPT-0005` | Script warning (console.warn) | Raised by console.warn in script code; the log entry's src field points at the TS line that called it. |
| `NV-SCRIPT-0006` | Script error (console.error) | Raised by console.error in script code; the log entry's src field points at the TS line that called it. |
| `NV-CTL-0001` | Control request failed | The JSON-RPC error object names the method and the reason; `nova ctl` prints it. Check the method name and parameters against PLAN section 8.3. |
| `NV-CTL-0002` | Input replay file invalid or a replay check failed | Check the replay JSON against docs/architecture/ctl.md: events need a frame and a type, checks need frame, eval and equals. The log entry shows the first failing check. |
| `NV-TEST-0001` | Test failed | A nova/test assertion failed; the report names the test, the expectation and the TS line. |
| `NV-TEST-0002` | Golden image differs from the reference | The FLIP score is above the limit. Open the heat map written next to the screenshot; if the change is intended, rerun with --update-golden. |
| `NV-ASSET-0001` | Asset import failed | The source file could not be parsed or references missing data. The message names the file and the glTF element; fix the file or re-export it. |
| `NV-ASSET-0002` | File access outside the project sandbox | Scripts may read the project directory, the engine library and the cache, and write under the project's .nova/ or saves/ directories. Use a path inside those. |
| `NV-ASSET-0003` | Baked asset is invalid or from another version | Delete the .nova/cache directory (it is rebuilt automatically) or run `nova cook` again. |
| `NV-ASSET-0004` | Asset validation warning | The model has a likely authoring problem (scale, PBR values, missing textures). The report in .nova/cache lists each finding; fix the source or add an override in the .meta.json file. |
| `NV-UPSCALE-0001` | Streamline could not be initialised or a feature is unavailable | Run `nova doctor` to see which Streamline features this GPU and driver support (DLSS needs an RTX GPU, frame generation needs hardware-accelerated GPU scheduling). Explicit feature requests fail rather than switching backends. |
| `NV-UPSCALE-0002` | A Streamline call failed | The log entry names the Streamline function and result code; check the Streamline log in .nova/logs/ for the details (missing resource tags, wrong state or invalid constants). |
| `NV-UPSCALE-0003` | The requested upscaler or frame generation mode is not available | Check `nova doctor` and explicitly request an available backend or multiplier. auto always means TAA. |
| `NV-PHYSICS-0001` | Invalid argument to a physics call | The message names the parameter and the allowed values; check the JSDoc of the function. Shapes need positive sizes, ids must come from the same world, hulls and meshes need valid vertex data. |
| `NV-PHYSICS-0002` | Physics world is not available | Call physics.create() (the Physics class in nova/physics does this) before bodies, queries or steps; the world is destroyed on hot reload and has to be rebuilt by the script. |
| `NV-NAV-0001` | Navigation mesh could not be built or queried | The message names the Recast/Detour step. Check that the input geometry has triangles and that agent radius/height are smaller than the walkable area. |
| `NV-ANIM-0001` | Animation data invalid | The skeleton, clip or skin could not be built from the glTF file. Re-export the model with a single skeleton and sampled animations. |
| `NV-AUDIO-0001` | Audio device or sound could not be opened | The log entry has the miniaudio result. Without an audio device the engine keeps running in silent mode and still logs the 3D mix values; check the file path and format (wav, mp3, flac). |
| `NV-UI-0001` | UI document or font could not be loaded | The message names the file; the markup is RML/RCSS (see docs/architecture/ui.md). Fonts are TTF/OTF/TTC files in the project or the system font directory. |
| `NV-SAVE-0001` | Save game could not be read | The message names the slot. The file is damaged (fails its checksum or is not valid JSON), was written by a newer version of the game, or no migration covers its version. Delete the slot or add a migration to SaveGames. |
| `NV-SIM-0001` | Invalid simulation result | sim.report takes a plain object whose values are numbers, strings, booleans or nested objects of them; nova sim reads the statistics from these members. |
| `NV-RENDER-0001` | Render mode or feature not supported on this GPU | renderer.mode = \"reference\" and the ray traced features need DXR 1.1 ray queries (run `nova doctor`); use mode=raster on other GPUs. The message names the missing capability. |
| `NV-RENDER-0002` | Unsupported or malformed IES file | parseIes reads IESNA LM-63 photometric type C files with TILT=NONE; the message names the problem (missing header, short candela table, unsupported type). |
| `NV-RENDER-0003` | Virtual geometry cannot be used this way | A renderer draws virtual meshes of one VirtualGeometry container only, and a VirtualMesh needs a mesh index inside its container. |
| `NV-RENDER-0004` | A denoiser (NRD or DLSS Ray Reconstruction) failed | The log entry names the call and result. The request or run fails; check that the GPU supports the feature (`nova doctor`) and that normal, depth and motion guides are valid. |
| `NV-RENDER-0005` | Video memory budget exceeded without quality reduction | Inspect renderer.videoMemory and streaming residency; choose a scene, pool size, resolution, or tier explicitly. Nova will not change them automatically. |
| `NV-GEOMETRY-0001` | Invalid polygon or unsupported mesh operation | Check the face id, ordered loops, winding, offset width and distances in metres. Keep holes strictly inside the face and clear of other loops. |
| `NV-GEOMETRY-0002` | Robust mesh Boolean failed | Check that both inputs are closed, finite manifold triangle meshes and inspect the logged Manifold status. |
