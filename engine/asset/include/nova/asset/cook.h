#pragma once

// Asset cooking (PLAN 7.2): glTF 2.0 -> the baked format read by lib/nova/assets (NBK1).
//
// File layout: "NBK1" | u32 jsonBytes | u32 blobOffset | json (UTF-8, padded to 16) | blob.
// The JSON describes meshes, materials, textures and nodes; the blob holds ready-to-upload vertex data (64 bytes per
// vertex, the layout of lib/shaders/nova/common.slang), uint32 indices and RGBA8 texture mip chains.

#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::asset {

struct CookFinding {
    std::string severity;   // "warning" or "error"
    std::string code;       // short id, e.g. "scale", "base-color-dark", "missing-texture"
    std::string where;      // mesh / material / texture name
    std::string message;
};

struct CookReport {
    uint64_t vertices = 0;
    uint64_t triangles = 0;
    uint32_t meshes = 0;
    uint32_t materials = 0;
    uint32_t textures = 0;
    uint64_t bytes = 0;
    float boundsMin[3] = {0, 0, 0};
    float boundsMax[3] = {0, 0, 0};
    std::vector<CookFinding> findings;
};

struct CookOptions {
    /// Uniform scale applied to the whole model (cooked meshes are in meters).
    float scale = 1.0f;
    /// Cook the textures of the model block-compressed (BC7 colour and data, BC5 normals, BC4 occlusion masks) when they qualify
    /// (docs/architecture/asset.md); false keeps RGBA8 + mips. nova.json: `assets.compressTextures`.
    bool compressTextures = true;
};

/// `assets.compressTextures` of `<projectDir>/nova.json` (true when the file or the key is absent).
bool projectCompressTextures(const std::filesystem::path& projectDir);

/// Cooks `source` (.gltf or .glb) into `output`. The report is also embedded in the baked file.
Result<CookReport> cookGltf(const std::filesystem::path& source, const std::filesystem::path& output, const CookOptions& options = {});

struct CachedGltf {
    std::filesystem::path path;
    CookReport report;
    bool cached = false;
};

/// Loads a local baked header or rebuilds from source. Both paths return the same findings and blob size in bytes.
/// Example: auto result = cookGltfCached("scene.gltf", ".nova/cache");
Result<CachedGltf> cookGltfCached(const std::filesystem::path& source, const std::filesystem::path& cacheDir, const CookOptions& options = {});

/// Content hash of a source file (including external buffers and images of both .gltf and .glb), used as the cache key.
std::string hashSourceFiles(const std::filesystem::path& source, const CookOptions& options);

}  // namespace nova::asset
