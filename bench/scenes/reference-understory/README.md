# Metre-scale reference transport calibration

This maintained scientific fixture covers a 3.2 m terrain patch, a closed absorbing water mesh with a wavy surface, four stems with 32 curved leaves, and a separate bounded mist layer. All geometry uses public Nova APIs and deterministic metric inputs. It contains no downloaded assets.

The three fixed cameras are `hero`, `shore` and `underleaf`. The default entry displays `hero`. Select another camera with `view=shore` or `view=underleaf`. Unknown cameras fail explicitly. This fixture has no frame-rate target and always requests reference rendering without automatic quality changes.

## Measurement

Run `build/quality/caustic-venv/Scripts/python.exe tools/verify_reference_understory.py` from the repository root. The optional independent renderer environment follows ADR 0060. Run `nova check bench/scenes/reference-understory` for the project type check.

The TS test exports exact geometry, normals, material inputs and camera inputs to ignored `.nova` JSON files. It captures every linear RGB pixel at 64 by 64 resolution for 8192 samples and two nonoverlapping ranges of 131072 samples each. Independent-range agreement checks convergence only.

The Python verifier uses Mitsuba volpath, its own rough dielectric and volume implementations, and an independently sampled diffuse leaf sheet. Two independent seeds are compared over every pixel and channel. All three cameras and both Nova fine sample ranges must meet the existing 0.006 maximum absolute channel error. No contact pixels or silhouettes are excluded. The verifier rejects duplicate captures, invalid dimensions, nonfinite data, unexpected sample counts, overlapping ranges and changed render inputs.

Run `--reuse-nova --world-scale 1000` only after a complete fresh run with identical renderer and fixture sources. This changes independent solver units while preserving physical optical depth. It does not alter Nova geometry or the acceptance limit.

Reports, PLY meshes, linear arrays and the comparison image remain in ignored `build/quality/reference-understory`. They are local diagnostic evidence and are not distributed as assets. A failed comparison remains a failure.

## Scope

This is an optical calibration fixture with three scientific cameras. It does not implement the seven-camera visual benchmark, a playable forest, or a photo-quality acceptance scene. The automatically generated nature brief described a 1200 m game and a 60 fps target, so it was discarded during review. Natural-domain content and the full shots/look workflow remain later work in roadmap section 9.0.1.

ADR 0073 records the surface-origin fix and the remaining independent image differences. Internal convergence and a small RMSE cannot substitute for passing the full-image maximum-error limit.
