#pragma once

// Block-compressed texture encoders (BC7, BC5, BC4) written for the asset pipeline: no third-party code, deterministic output
// (the same pixels always give the same bytes, whatever the thread count), multithreaded over block rows.
//
// Input is RGBA8, tightly packed. A level whose size is not a multiple of 4 is padded by replicating its edge texels. Output is the
// GPU layout of one mip level: ceil(w/4) x ceil(h/4) blocks, rows of blocks back to back (row pitch = ceil(w/4) * bytes per block).

#include <cstdint>
#include <string_view>
#include <vector>

namespace nova::asset {

enum class BcFormat : uint8_t {
    Bc7 = 0,   // 16 bytes per 4x4 block, RGBA (colour textures and data textures)
    Bc5 = 1,   // 16 bytes, two channels (R, G): tangent-space normals (z is rebuilt in the shader)
    Bc4 = 2,   // 8 bytes, one channel (R): masks, occlusion
};

struct BcOptions {
    /// 0: BC7 mode 6 only (fastest); 1: modes 6, 5 and 1 with an error gate (default); 2: more partitions and a lower gate.
    int quality = 1;
    /// Worker threads; 0 = hardware concurrency. The output does not depend on it.
    unsigned threads = 0;
};

const char* bcName(BcFormat format);                          // "bc7", "bc5", "bc4"
bool bcFromName(std::string_view name, BcFormat& format);
uint32_t bcBlockBytes(BcFormat format);
uint64_t bcLevelBytes(BcFormat format, uint32_t width, uint32_t height);
uint64_t bcChainBytes(BcFormat format, uint32_t width, uint32_t height, uint32_t levels);

/// Encodes one level (RGBA8 in, `bcLevelBytes` out). BC5 reads R and G, BC4 reads R.
void bcEncodeLevel(BcFormat format, const uint8_t* rgba, uint32_t width, uint32_t height, uint8_t* out, const BcOptions& options = {});

/// Encodes a whole RGBA8 mip chain (levels back to back, as `buildMipChainRgba8` writes it) into the chain of block data.
std::vector<uint8_t> bcEncodeChain(BcFormat format, const uint8_t* rgbaChain, uint32_t width, uint32_t height, uint32_t levels,
                                   const BcOptions& options = {});

/// Decodes one level back to RGBA8 the way the GPU reads it (BC5: r, g, 0, 255; BC4: r, 0, 0, 255). BC7 decodes the modes
/// the encoder writes (1, 5, 6); any other mode gives false and magenta texels.
bool bcDecodeLevel(BcFormat format, const uint8_t* blocks, uint32_t width, uint32_t height, uint8_t* rgba);

/// Decodes one 16-byte BC7 block (modes 1, 5, 6) to 16 RGBA8 texels in row-major order.
bool bc7DecodeBlock(const uint8_t* block, uint8_t rgba[64]);

}  // namespace nova::asset
