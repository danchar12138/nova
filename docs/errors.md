# 错误码表

> 由 `nova docs` 从 `engine/core/include/nova/core/error_codes.def` 生成，请勿手工修改。

| 错误码 | 含义 | 修复建议 |
|---|---|---|
| `NV-HANDLE-0001` | Invalid or stale object handle | The object was disposed or never created. Check that dispose() is not called before the last use; the log entry names the object type, its name and where it was created. |
| `NV-LEAK-0001` | Object garbage-collected without dispose() | Call dispose() on Geometry, Material, Texture and other GPU-backed objects when they are no longer needed. The log entry shows where the object was created. |
| `NV-SCRIPT-0003` | Uncaught script exception | The script is paused and the engine keeps running. Fix the TS source at the reported file and line; hot reload resumes the script automatically. |
| `NV-ENV-0001` | Environment or hardware requirement not met | Run `nova doctor` to see which requirement from PLAN section 2.2 or 2.4 is missing. |
